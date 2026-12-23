mod common;

use common::{
    connect_ws_auth, connect_ws_auth_with_ip, recv_until, send_rt, spawn_companion,
    MockNavidromeServer,
};
use chrono::Utc;
use emify_protocol::{DevicePlatform, IngestJob, IngestKind, IngestStatus, RealtimeMessage};
use futures_util::SinkExt;
use reqwest::{header, Client, StatusCode};
use serde_json::json;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

#[tokio::test]
async fn ws_disconnect_reconnect_storm_stability() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    for wave in 0..3 {
        let mut handles = Vec::new();
        for i in 0..10 {
            let ws_url = comp.ws_url.clone();
            handles.push(tokio::spawn(async move {
                let ip = format!("198.51.100.{}", 10 + i);
                let (mut sink, _src) = connect_ws_auth_with_ip(
                    &ws_url,
                    &ip,
                    RealtimeMessage::AuthHello {
                        device_id: format!("storm-{wave}-{i}"),
                        device_name: format!("Storm {i}"),
                        platform: DevicePlatform::Web,
                        user: Some("alice".into()),
                        password: Some("secret".into()),
                        session_token: None,
                        guest_token: None,
                        room_code: None,
                    },
                )
                .await;
                send_rt(&mut sink, &RealtimeMessage::Ping { client_ts_ms: 1234 }).await;
                // Abruptly drop socket
                drop(sink);
            }));
        }
        for h in handles {
            h.await.unwrap();
        }
    }

    // Server remains healthy and responsive
    let health = http
        .get(format!("{}/health", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(health.status(), StatusCode::OK);

    let (_sink, mut src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "survivor".into(),
            device_name: "Survivor".into(),
            platform: DevicePlatform::Web,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: None,
        },
    )
    .await;
    let list = recv_until(&mut src, |m| matches!(m, RealtimeMessage::DeviceList { .. })).await;
    match list {
        RealtimeMessage::DeviceList { devices } => {
            assert!(devices.iter().any(|d| d.device_id == "survivor"));
        }
        _ => unreachable!(),
    }
}

#[tokio::test]
async fn ws_malformed_json_and_unknown_type_resilience() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;

    let (mut bad_sink, mut bad_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "bad-dev".into(),
            device_name: "Bad".into(),
            platform: DevicePlatform::Web,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: None,
        },
    )
    .await;

    let (mut good_sink, mut good_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "good-dev".into(),
            device_name: "Good".into(),
            platform: DevicePlatform::Web,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: None,
        },
    )
    .await;

    for raw in ["{not valid json", r#"{"type":"unknown_msg"}"#, ""] {
        bad_sink
            .send(WsMessage::Text(raw.into()))
            .await
            .unwrap();
        let err = recv_until(&mut bad_src, |m| {
            matches!(m, RealtimeMessage::Error { code, .. } if code == "invalid_message")
        })
        .await;
        assert!(matches!(err, RealtimeMessage::Error { .. }));
    }

    // Healthy client continues working normally
    send_rt(&mut good_sink, &RealtimeMessage::Ping { client_ts_ms: 999 }).await;
    let pong = recv_until(&mut good_src, |m| matches!(m, RealtimeMessage::Pong { .. })).await;
    assert!(matches!(
        pong,
        RealtimeMessage::Pong {
            client_ts_ms: 999,
            ..
        }
    ));
}

#[tokio::test]
async fn upload_path_traversal_and_ingest_ssrf_rejection() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    // Multipart upload with ../../evil.flac must return 400 Bad Request
    let boundary = "----emifytestboundary12345";
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"../../evil.flac\"\r\nContent-Type: audio/flac\r\n\r\nfake flac payload\r\n--{boundary}--\r\n"
    );
    let resp = http
        .post(format!("{}/api/v1/ingest/upload", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    assert!(!comp.data_dir.join("evil.flac").exists());
    assert!(!comp.music_dir.join("evil.flac").exists());

    // Public build removes /api/v1/ingest/youtube completely (must return 404 Not Found)
    let yt_resp = http
        .post(format!("{}/api/v1/ingest/youtube", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({ "url": "https://example.com/test", "autoSync": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(yt_resp.status(), StatusCode::NOT_FOUND);
    assert!(comp.state.db.list_jobs(50).await.unwrap().is_empty());
}

#[tokio::test]
async fn upload_long_filename_does_not_500() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    let long_filename = format!("{}.flac", "a".repeat(300));
    let boundary = "----emifylongfilenameboundary";
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{long_filename}\"\r\nContent-Type: audio/flac\r\n\r\nfake flac payload\r\n--{boundary}--\r\n"
    );
    let resp = http
        .post(format!("{}/api/v1/ingest/upload", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    let job: IngestJob = resp.json().await.unwrap();
    assert!(job.source_label.len() <= 145);
}

#[tokio::test]
async fn upload_skips_non_file_fields_and_requires_file() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    // Non-file field preceding file field must be skipped so real.flac is accepted
    let boundary = "----emifymultipartfields1";
    let body_with_file = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"artist\"\r\n\r\nSomeArtist\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"real.flac\"\r\nContent-Type: audio/flac\r\n\r\nfake flac payload\r\n--{boundary}--\r\n"
    );
    let resp = http
        .post(format!("{}/api/v1/ingest/upload", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body_with_file)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    let job: IngestJob = resp.json().await.unwrap();
    assert_eq!(job.source_label, "real.flac");
    assert!(matches!(
        job.kind,
        IngestKind::DirectUpload { ref filename } if filename == "real.flac"
    ));

    // Only non-file fields must return 400 Bad Request
    let body_no_file = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"artist\"\r\n\r\nSomeArtist\r\n--{boundary}--\r\n"
    );
    let resp_bad = http
        .post(format!("{}/api/v1/ingest/upload", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body_no_file)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_bad.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn ws_slow_consumer_evicted_and_removed_from_device_list() {
    use futures_util::StreamExt;
    use std::net::SocketAddr;
    use std::time::Duration;
    use tokio::net::TcpSocket;

    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;

    // 1. Connect slow-dev with a small SO_RCVBUF and stop reading after auth
    let addr: SocketAddr = comp
        .ws_url
        .strip_prefix("ws://")
        .unwrap()
        .strip_suffix("/ws/realtime")
        .unwrap()
        .parse()
        .unwrap();
    let sock = TcpSocket::new_v4().unwrap();
    sock.set_recv_buffer_size(4096).unwrap();
    let tcp = sock.connect(addr).await.unwrap();
    let (ws_stream, _) = tokio_tungstenite::client_async(&comp.ws_url, tcp)
        .await
        .unwrap();
    let (mut slow_sink, mut slow_src) = ws_stream.split();

    let hello_txt = serde_json::to_string(&RealtimeMessage::AuthHello {
        device_id: "slow-dev".into(),
        device_name: "Slow Device".into(),
        platform: DevicePlatform::Web,
        user: Some("alice".into()),
        password: Some("secret".into()),
        session_token: None,
        guest_token: None,
        room_code: None,
    })
    .unwrap();
    slow_sink.send(WsMessage::Text(hello_txt.into())).await.unwrap();
    let ack_frame = tokio::time::timeout(Duration::from_secs(3), slow_src.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let ack: RealtimeMessage = serde_json::from_str(ack_frame.to_text().unwrap()).unwrap();
    assert!(matches!(ack, RealtimeMessage::AuthAck { ok: true, .. }));
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(3), slow_src.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if let WsMessage::Text(t) = frame {
            let msg: RealtimeMessage = serde_json::from_str(&t).unwrap();
            if matches!(msg, RealtimeMessage::DeviceList { .. }) {
                break;
            }
        }
    }

    // 2. Connect healthy fast-dev and verify both devices appear
    let (mut fast_sink, mut fast_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "fast-dev".into(),
            device_name: "Fast Device".into(),
            platform: DevicePlatform::Web,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: None,
        },
    )
    .await;
    let _ = recv_until(&mut fast_src, |m| {
        matches!(
            m,
            RealtimeMessage::DeviceList { devices }
                if devices.iter().any(|d| d.device_id == "slow-dev")
                && devices.iter().any(|d| d.device_id == "fast-dev")
        )
    })
    .await;

    // Drain fast_src continuously in background while flooding so fast-dev stays healthy
    let fast_evicted_slow = tokio::spawn(async move {
        let mut saw_slow_removed = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(rem, fast_src.next()).await {
                Ok(Some(Ok(WsMessage::Text(txt)))) => {
                    if let Ok(RealtimeMessage::DeviceList { devices }) =
                        serde_json::from_str::<RealtimeMessage>(&txt)
                    {
                        if devices.iter().any(|d| d.device_id == "fast-dev")
                            && !devices.iter().any(|d| d.device_id == "slow-dev")
                        {
                            saw_slow_removed = true;
                            break;
                        }
                    }
                }
                Ok(Some(Ok(_))) => continue,
                _ => break,
            }
        }
        (saw_slow_removed, fast_src)
    });

    // 3. Connect 4 senders (35 frames * ~33 KiB each = 140 frames, < 40/conn burst limit)
    let large_queue: Vec<String> = (0..1000).map(|i| format!("track-padding-{i:016}")).collect();
    let mut senders = Vec::new();
    for s in 0..4 {
        let (sink, mut src) = connect_ws_auth(
            &comp.ws_url,
            RealtimeMessage::AuthHello {
                device_id: format!("flood-sender-{s}"),
                device_name: format!("Sender {s}"),
                platform: DevicePlatform::Linux,
                user: Some("alice".into()),
                password: Some("secret".into()),
                session_token: None,
                guest_token: None,
                room_code: None,
            },
        )
        .await;
        tokio::spawn(async move {
            while src.next().await.is_some() {}
        });
        senders.push(sink);
    }

    for i in 0..35u64 {
        for (s, sink) in senders.iter_mut().enumerate() {
            send_rt(
                sink,
                &RealtimeMessage::PlaybackState {
                    source_device_id: format!("flood-sender-{s}"),
                    active_device_id: format!("flood-sender-{s}"),
                    track_id: Some(format!("trk-{i}")),
                    title: Some("Load".into()),
                    artist: Some("Load".into()),
                    album: Some("Load".into()),
                    duration_sec: Some(200),
                    position_ms: i * 1000,
                    is_playing: true,
                    volume: 100,
                    shuffle: false,
                    repeat_mode: emify_protocol::RepeatMode::Off,
                    queue_track_ids: large_queue.clone(),
                    server_ts_ms: Utc::now().timestamp_millis(),
                },
            )
            .await;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    let (saw_slow_removed, mut fast_src) = fast_evicted_slow.await.unwrap();
    assert!(saw_slow_removed, "slow-dev must be evicted from device_list");

    // 4. Verify fast-dev remains responsive
    send_rt(&mut fast_sink, &RealtimeMessage::Ping { client_ts_ms: 4242 }).await;
    let pong = recv_until(&mut fast_src, |m| {
        matches!(m, RealtimeMessage::Pong { client_ts_ms: 4242, .. })
    })
    .await;
    assert!(matches!(pong, RealtimeMessage::Pong { client_ts_ms: 4242, .. }));

    // 5. Resume reading slow_src and verify server closed the slow connection
    let mut slow_closed = false;
    let close_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < close_deadline {
        let rem = close_deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(rem, slow_src.next()).await {
            Ok(Some(Ok(WsMessage::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => {
                slow_closed = true;
                break;
            }
            Ok(Some(Ok(_))) => continue,
            Err(_) => break,
        }
    }
    assert!(slow_closed, "slow-dev TCP/WS connection must be closed by server");
    let _ = slow_sink;
}

#[tokio::test]
async fn ws_upgrade_50_simultaneous_connections_allowed() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;

    let mut handles = Vec::with_capacity(50);
    for i in 0..50 {
        let ws_url = comp.ws_url.clone();
        handles.push(tokio::spawn(async move {
            let ip = format!("198.51.100.{}", 100 + i);
            connect_ws_auth_with_ip(
                &ws_url,
                &ip,
                RealtimeMessage::AuthHello {
                    device_id: format!("burst-dev-{i}"),
                    device_name: format!("Burst {i}"),
                    platform: DevicePlatform::Web,
                    user: Some("alice".into()),
                    password: Some("secret".into()),
                    session_token: None,
                    guest_token: None,
                    room_code: None,
                },
            )
            .await
        }));
    }

    let mut conns = Vec::with_capacity(50);
    for h in handles {
        conns.push(h.await.unwrap());
    }
    assert_eq!(conns.len(), 50);
}

#[tokio::test]
async fn sqlite_concurrent_job_queries() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;

    let mut handles = Vec::new();
    let mut expected_ids = Vec::new();
    for i in 0..20 {
        let id = Uuid::new_v4();
        expected_ids.push(id);
        let db = comp.state.db.clone();
        handles.push(tokio::spawn(async move {
            let job = IngestJob {
                id,
                kind: IngestKind::DirectUpload {
                    filename: format!("track-{i}.flac"),
                },
                status: IngestStatus::Queued,
                source_label: format!("track-{i}.flac"),
                progress_pct: 0,
                created_at: Utc::now(),
                error: None,
            };
            db.insert_job(&job).await.unwrap();
            db.update_job_status(id, IngestStatus::Completed, 100, None)
                .await
                .unwrap();
            let _ = db.list_jobs(50).await.unwrap();
        }));
    }

    for h in handles {
        h.await.unwrap();
    }

    let jobs = comp.state.db.list_jobs(50).await.unwrap();
    for id in expected_ids {
        assert!(jobs.iter().any(|j| j.id == id && j.status == IngestStatus::Completed));
    }
}

#[tokio::test]
async fn youtube_downloader_endpoints_are_removed_in_public_build() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    for path in ["/api/v1/ingest/youtube", "/api/v1/library/complete-album"] {
        let resp = http
            .post(format!("{}{path}", comp.base_url))
            .header("x-emify-user", "alice")
            .header("x-emify-pass", "secret")
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::NOT_FOUND,
            "downloader endpoint {path} must not be exposed in public builds"
        );
    }

    assert!(comp.state.db.list_jobs(50).await.unwrap().is_empty());
    assert!(comp.state.db.list_subscriptions().await.unwrap().is_empty());
}

#[tokio::test]
async fn localize_endpoints_require_auth_and_block_ssrf_and_oversized_body() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    // 1. All 5 /api/v1/localize/* endpoints must return 401 Unauthorized without credentials
    let get_cache = http
        .get(format!("{}/api/v1/localize/cache?targetLang=en", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(get_cache.status(), StatusCode::UNAUTHORIZED);

    let get_status = http
        .get(format!("{}/api/v1/localize/index-library/status", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(get_status.status(), StatusCode::UNAUTHORIZED);

    let post_meta = http
        .post(format!("{}/api/v1/localize/metadata", comp.base_url))
        .json(&json!({ "targetLang": "en", "items": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(post_meta.status(), StatusCode::UNAUTHORIZED);

    let post_lyrics = http
        .post(format!("{}/api/v1/localize/lyrics", comp.base_url))
        .json(&json!({ "trackId": "t1", "targetLang": "en", "lines": ["hello"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(post_lyrics.status(), StatusCode::UNAUTHORIZED);

    let post_index = http
        .post(format!("{}/api/v1/localize/index-library", comp.base_url))
        .json(&json!({ "targetLang": "en", "items": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(post_index.status(), StatusCode::UNAUTHORIZED);

    // 2. Authenticated requests with SSRF customEndpoint targets must be rejected with 400 Bad Request
    for ssrf_endpoint in [
        "http://169.254.169.254/latest/meta-data/",
        "http://127.0.0.1:5000",
        "http://localhost:5000",
        "http://10.0.0.1:5000",
        "http://[::1]:5000",
        "file:///etc/passwd",
    ] {
        let resp = http
            .post(format!("{}/api/v1/localize/metadata", comp.base_url))
            .header("x-emify-user", "alice")
            .header("x-emify-pass", "secret")
            .json(&json!({
                "targetLang": "en",
                "provider": "libretranslate",
                "customEndpoint": ssrf_endpoint,
                "items": [{ "kind": "track", "text": "紅蓮華" }]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::BAD_REQUEST,
            "SSRF customEndpoint '{ssrf_endpoint}' must be rejected on /api/v1/localize/metadata"
        );

        let resp_lyrics = http
            .post(format!("{}/api/v1/localize/lyrics", comp.base_url))
            .header("x-emify-user", "alice")
            .header("x-emify-pass", "secret")
            .json(&json!({
                "trackId": "trk-ssrf",
                "targetLang": "en",
                "provider": "deepl",
                "customEndpoint": ssrf_endpoint,
                "customApiKey": "dummy-key",
                "lines": ["紅蓮華"]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp_lyrics.status(),
            StatusCode::BAD_REQUEST,
            "SSRF customEndpoint '{ssrf_endpoint}' must be rejected on /api/v1/localize/lyrics"
        );
    }

    // 3. Direct helper test: local GCI mode permits loopback 127.0.0.1/localhost while still blocking link-local/private
    assert!(
        emify_companion::localize::validate_translate_endpoint("http://127.0.0.1:5000/translate", true)
            .await
            .is_ok()
    );
    assert!(
        emify_companion::localize::validate_translate_endpoint("http://localhost:5000/translate", true)
            .await
            .is_ok()
    );
    assert!(
        emify_companion::localize::validate_translate_endpoint("http://169.254.169.254/latest", true)
            .await
            .is_err()
    );
    assert!(
        emify_companion::localize::validate_translate_endpoint("http://127.0.0.1:5000/translate", false)
            .await
            .is_err()
    );

    // 4. Oversized body (> 256 KiB) on /api/v1/localize/lyrics returns 413 Payload Too Large
    let huge_line = "a".repeat(300 * 1024);
    let oversized = http
        .post(format!("{}/api/v1/localize/lyrics", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "trackId": "trk-big",
            "targetLang": "en",
            "lines": [huge_line]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(oversized.status(), StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn share_rate_limiter_and_security_headers_enforced() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    // 1. Security response headers must be present on Companion responses
    let health = http
        .get(format!("{}/health", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(health.status(), StatusCode::OK);
    assert_eq!(
        health
            .headers()
            .get("x-content-type-options")
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        health
            .headers()
            .get("referrer-policy")
            .and_then(|v| v.to_str().ok()),
        Some("no-referrer")
    );
    assert_eq!(
        health
            .headers()
            .get("x-frame-options")
            .and_then(|v| v.to_str().ok()),
        Some("SAMEORIGIN")
    );

    // 2. Per-IP sliding-window rate limiter on /api/v1/shares/{id} enforces 60 req/min
    for _ in 0..emify_companion::SHARE_RATE_LIMIT_MAX_REQUESTS {
        let resp = http
            .get(format!("{}/api/v1/shares/nonexistenttoken1234", comp.base_url))
            .header("x-forwarded-for", "203.0.113.42")
            .send()
            .await
            .unwrap();
        assert_ne!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
    }

    let limited = http
        .get(format!("{}/api/v1/shares/nonexistenttoken1234", comp.base_url))
        .header("x-forwarded-for", "203.0.113.42")
        .send()
        .await
        .unwrap();
    assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);

    // Different IP is not affected by the first IP's window
    let other_ip = http
        .get(format!("{}/api/v1/shares/nonexistenttoken1234", comp.base_url))
        .header("x-forwarded-for", "203.0.113.99")
        .send()
        .await
        .unwrap();
    assert_ne!(other_ip.status(), StatusCode::TOO_MANY_REQUESTS);
}
