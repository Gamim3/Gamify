mod common;

use common::{connect_ws_auth, recv_until, send_rt, spawn_companion, MockNavidromeServer};
use emify_protocol::{DevicePlatform, RealtimeMessage, RemoteCommandKind};

#[tokio::test]
async fn connect_multi_client_auth_device_list_and_user_isolation() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;

    let (sink_a1, mut src_a1) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "dev-1".into(),
            device_name: "Desktop".into(),
            platform: DevicePlatform::Web,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: None,
        },
    )
    .await;

    let list1 = recv_until(&mut src_a1, |m| matches!(m, RealtimeMessage::DeviceList { .. })).await;
    match list1 {
        RealtimeMessage::DeviceList { devices } => assert_eq!(devices.len(), 1),
        _ => unreachable!(),
    }

    let (sink_a2, mut src_a2) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "dev-2".into(),
            device_name: "Phone".into(),
            platform: DevicePlatform::Android,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: None,
        },
    )
    .await;

    for src in [&mut src_a1, &mut src_a2] {
        let msg = recv_until(src, |m| {
            matches!(m, RealtimeMessage::DeviceList { devices } if devices.len() == 2)
        })
        .await;
        match msg {
            RealtimeMessage::DeviceList { devices } => {
                assert!(devices.iter().any(|d| d.device_id == "dev-1"));
                assert!(devices.iter().any(|d| d.device_id == "dev-2"));
            }
            _ => unreachable!(),
        }
    }

    // Bob connects -> must only see dev-bob, never alice's devices
    let (sink_b, mut src_b) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "dev-bob".into(),
            device_name: "Bob Laptop".into(),
            platform: DevicePlatform::Linux,
            user: Some("bob".into()),
            password: Some("bobpass".into()),
            session_token: None,
            guest_token: None,
            room_code: None,
        },
    )
    .await;

    let bob_list = recv_until(&mut src_b, |m| matches!(m, RealtimeMessage::DeviceList { .. })).await;
    match bob_list {
        RealtimeMessage::DeviceList { devices } => {
            assert_eq!(devices.len(), 1);
            assert_eq!(devices[0].device_id, "dev-bob");
        }
        _ => unreachable!(),
    }

    // Disconnect dev-2 -> dev-1 receives updated DeviceList with 1 device
    drop(sink_a2);
    drop(src_a2);
    let after_dc = recv_until(&mut src_a1, |m| {
        matches!(m, RealtimeMessage::DeviceList { devices } if devices.len() == 1)
    })
    .await;
    match after_dc {
        RealtimeMessage::DeviceList { devices } => {
            assert_eq!(devices[0].device_id, "dev-1");
        }
        _ => unreachable!(),
    }

    let _ = sink_a1;
    let _ = sink_b;
}

#[tokio::test]
async fn connect_remote_command_and_live_playback_transfer() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;

    let (sink_1, mut src_1) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "dev-1".into(),
            device_name: "Desktop".into(),
            platform: DevicePlatform::Web,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: None,
        },
    )
    .await;

    let (mut sink_2, mut src_2) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "dev-2".into(),
            device_name: "Phone".into(),
            platform: DevicePlatform::Android,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: None,
        },
    )
    .await;

    // Wait for both devices to see 2 devices
    let _ = recv_until(&mut src_1, |m| {
        matches!(m, RealtimeMessage::DeviceList { devices } if devices.len() == 2)
    })
    .await;
    let _ = recv_until(&mut src_2, |m| {
        matches!(m, RealtimeMessage::DeviceList { devices } if devices.len() == 2)
    })
    .await;

    // dev-2 sends remote_command (seek) targeting dev-1
    send_rt(
        &mut sink_2,
        &RealtimeMessage::RemoteCommand {
            target_device_id: "dev-1".into(),
            command: RemoteCommandKind::Seek,
            position_ms: Some(15_000),
            volume: None,
            track_id: None,
        },
    )
    .await;

    let cmd = recv_until(&mut src_1, |m| matches!(m, RealtimeMessage::RemoteCommand { .. })).await;
    match cmd {
        RealtimeMessage::RemoteCommand {
            target_device_id,
            command,
            position_ms,
            ..
        } => {
            assert_eq!(target_device_id, "dev-1");
            assert_eq!(command, RemoteCommandKind::Seek);
            assert_eq!(position_ms, Some(15_000));
        }
        _ => unreachable!(),
    }

    // dev-2 initiates live playback_transfer from dev-1 -> dev-2
    send_rt(
        &mut sink_2,
        &RealtimeMessage::PlaybackTransfer {
            from_device_id: "dev-1".into(),
            target_device_id: "dev-2".into(),
            track_id: Some("trk-1".into()),
            position_ms: 42_500,
            is_playing: true,
            queue_track_ids: vec!["trk-1".into(), "trk-2".into()],
        },
    )
    .await;

    let transfer = recv_until(&mut src_2, |m| matches!(m, RealtimeMessage::PlaybackTransfer { .. })).await;
    match transfer {
        RealtimeMessage::PlaybackTransfer {
            target_device_id,
            track_id,
            position_ms,
            is_playing,
            ..
        } => {
            assert_eq!(target_device_id, "dev-2");
            assert_eq!(track_id.as_deref(), Some("trk-1"));
            assert_eq!(position_ms, 42_500);
            assert!(is_playing);
        }
        _ => unreachable!(),
    }

    // dev-1 should be paused via RemoteCommand and DeviceList should mark dev-2 active
    let pause_cmd = recv_until(&mut src_1, |m| {
        matches!(m, RealtimeMessage::RemoteCommand { command: RemoteCommandKind::Pause, .. })
    })
    .await;
    assert!(matches!(pause_cmd, RealtimeMessage::RemoteCommand { .. }));

    let active_list = recv_until(&mut src_1, |m| {
        matches!(m, RealtimeMessage::DeviceList { devices } if devices.iter().any(|d| d.device_id == "dev-2" && d.is_active))
    })
    .await;
    assert!(matches!(active_list, RealtimeMessage::DeviceList { .. }));

    let pb = recv_until(&mut src_2, |m| {
        matches!(m, RealtimeMessage::PlaybackState { active_device_id, .. } if active_device_id == "dev-2")
    })
    .await;
    assert!(matches!(pb, RealtimeMessage::PlaybackState { .. }));

    let _ = sink_1;
}

#[tokio::test]
async fn connect_cast_toggle_and_transfer_error_propagation() {
    use axum::{extract::State, http::HeaderMap, routing::{get, post}, Router};
    use emify_protocol::CastProtocol;
    use reqwest::{Client, StatusCode};
    use serde_json::json;
    use std::sync::Arc;
    use tokio::net::TcpListener;
    use tokio::sync::Mutex;

    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    // Start local mock DLNA HTTP server recording SOAP actions
    let actions: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let actions_clone = Arc::clone(&actions);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dlna_addr = listener.local_addr().unwrap();
    let dlna_base = format!("http://{dlna_addr}");
    let dlna_base_xml = dlna_base.clone();

    let dlna_app = Router::new()
        .route(
            "/description.xml",
            get(move || {
                let base = dlna_base_xml.clone();
                async move {
                    format!(
                        r#"<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <URLBase>{base}</URLBase>
  <device>
    <friendlyName>Mock DLNA</friendlyName>
    <modelName>TestRenderer</modelName>
    <UDN>uuid:mock-dlna-1</UDN>
    <serviceList>
      <service>
        <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
        <controlURL>/AVTransport/Control</controlURL>
      </service>
    </serviceList>
  </device>
</root>"#
                    )
                }
            }),
        )
        .route(
            "/AVTransport/Control",
            post(move |State(log): State<Arc<Mutex<Vec<String>>>>, headers: HeaderMap| async move {
                let soap_action = headers
                    .get("SOAPACTION")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                if let Some((_, act)) = soap_action.trim_matches('"').split_once('#') {
                    log.lock().await.push(act.to_string());
                }
                (StatusCode::OK, "<s:Envelope/>")
            }),
        )
        .with_state(actions_clone);

    tokio::spawn(async move {
        axum::serve(listener, dlna_app).await.unwrap();
    });

    // Register working manual DLNA target and an unreachable DLNA target (loopback allowed in mock test)
    std::env::set_var("EMIFY_ALLOW_LOOPBACK_CAST", "1");
    let dlna_reg = http
        .post(format!("{}/api/v1/cast/targets/manual", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "name": "Living Room DLNA",
            "protocol": CastProtocol::Dlna,
            "host": dlna_addr.ip().to_string(),
            "port": dlna_addr.port(),
            "descriptionUrl": format!("{dlna_base}/description.xml"),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(dlna_reg.status(), StatusCode::CREATED);
    let dlna_target: emify_protocol::CastTarget = dlna_reg.json().await.unwrap();

    // Closed local port for guaranteed failure on Load
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_port = dead_listener.local_addr().unwrap().port();
    drop(dead_listener);
    let dead_reg = http
        .post(format!("{}/api/v1/cast/targets/manual", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "name": "Dead DLNA",
            "protocol": CastProtocol::Dlna,
            "host": "127.0.0.1",
            "port": dead_port,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(dead_reg.status(), StatusCode::CREATED);
    let dead_target: emify_protocol::CastTarget = dead_reg.json().await.unwrap();

    let (mut sink_1, mut src_1) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "dev-1".into(),
            device_name: "Desktop".into(),
            platform: DevicePlatform::Web,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: None,
        },
    )
    .await;
    let _ = recv_until(&mut src_1, |m| matches!(m, RealtimeMessage::DeviceList { .. })).await;

    // 1. Transfer to unreachable Cast target -> must return cast_error and NOT mark dead target active
    send_rt(
        &mut sink_1,
        &RealtimeMessage::PlaybackTransfer {
            from_device_id: "dev-1".into(),
            target_device_id: dead_target.target_id.clone(),
            track_id: Some("trk-1".into()),
            position_ms: 0,
            is_playing: true,
            queue_track_ids: vec!["trk-1".into()],
        },
    )
    .await;
    let cast_err = recv_until(&mut src_1, |m| {
        matches!(m, RealtimeMessage::Error { code, .. } if code == "cast_error")
    })
    .await;
    assert!(matches!(cast_err, RealtimeMessage::Error { .. }));

    // 2. Transfer to working DLNA target -> Playing; then Toggle -> Pause; Toggle -> Play
    send_rt(
        &mut sink_1,
        &RealtimeMessage::PlaybackTransfer {
            from_device_id: "dev-1".into(),
            target_device_id: dlna_target.target_id.clone(),
            track_id: Some("trk-1".into()),
            position_ms: 1_000,
            is_playing: true,
            queue_track_ids: vec!["trk-1".into()],
        },
    )
    .await;
    let _ = recv_until(&mut src_1, |m| {
        matches!(m, RealtimeMessage::PlaybackState { active_device_id, .. } if *active_device_id == dlna_target.target_id)
    })
    .await;

    send_rt(
        &mut sink_1,
        &RealtimeMessage::RemoteCommand {
            target_device_id: dlna_target.target_id.clone(),
            command: RemoteCommandKind::Toggle,
            position_ms: None,
            volume: None,
            track_id: None,
        },
    )
    .await;
    // Ping-pong barrier to ensure Toggle finished on server
    send_rt(&mut sink_1, &RealtimeMessage::Ping { client_ts_ms: 1 }).await;
    let _ = recv_until(&mut src_1, |m| matches!(m, RealtimeMessage::Pong { .. })).await;

    send_rt(
        &mut sink_1,
        &RealtimeMessage::RemoteCommand {
            target_device_id: dlna_target.target_id.clone(),
            command: RemoteCommandKind::Toggle,
            position_ms: None,
            volume: None,
            track_id: None,
        },
    )
    .await;
    send_rt(&mut sink_1, &RealtimeMessage::Ping { client_ts_ms: 2 }).await;
    let _ = recv_until(&mut src_1, |m| matches!(m, RealtimeMessage::Pong { client_ts_ms: 2, .. })).await;

    // 3. Transfer from DLNA target back to dev-1 -> DLNA receives Stop
    send_rt(
        &mut sink_1,
        &RealtimeMessage::PlaybackTransfer {
            from_device_id: dlna_target.target_id.clone(),
            target_device_id: "dev-1".into(),
            track_id: Some("trk-1".into()),
            position_ms: 5_000,
            is_playing: true,
            queue_track_ids: vec!["trk-1".into()],
        },
    )
    .await;
    let _ = recv_until(&mut src_1, |m| {
        matches!(m, RealtimeMessage::PlaybackState { active_device_id, .. } if active_device_id == "dev-1")
    })
    .await;

    let recorded = actions.lock().await.clone();
    assert_eq!(
        recorded,
        vec![
            "SetAVTransportURI".to_string(),
            "Play".to_string(),
            "Pause".to_string(),
            "Play".to_string(),
            "Stop".to_string(),
        ]
    );
}

#[tokio::test]
async fn session_token_works_across_http_and_ws_auth_hello() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = reqwest::Client::new();

    // 1. Exchange Navidrome credentials once for a signed session token
    let sess_resp = http
        .post(format!("{}/api/v1/auth/session", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .send()
        .await
        .unwrap();
    assert_eq!(sess_resp.status(), reqwest::StatusCode::OK);
    let sess: serde_json::Value = sess_resp.json().await.unwrap();
    let token = sess["token"].as_str().expect("token string").to_string();
    assert_eq!(sess["user"].as_str(), Some("alice"));
    assert_eq!(sess["canMutate"].as_bool(), Some(true));
    assert!(sess["expiresAt"].as_i64().unwrap_or(0) > 0);

    // 2. Use Authorization: Bearer <token> on protected HTTP route without X-Emify-Pass
    let jobs_resp = http
        .get(format!("{}/api/v1/ingest/jobs", comp.base_url))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(jobs_resp.status(), reqwest::StatusCode::OK);

    // 3. Use sessionToken in WebSocket auth_hello without user/password
    let (mut sink, mut src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "sess-dev-1".into(),
            device_name: "Session Device".into(),
            platform: DevicePlatform::Web,
            user: None,
            password: None,
            session_token: Some(token),
            guest_token: None,
            room_code: None,
        },
    )
    .await;

    let dev_list = recv_until(&mut src, |m| matches!(m, RealtimeMessage::DeviceList { .. })).await;
    match dev_list {
        RealtimeMessage::DeviceList { devices } => {
            assert!(devices.iter().any(|d| d.device_id == "sess-dev-1"));
        }
        other => panic!("expected DeviceList, got {other:?}"),
    }

    send_rt(&mut sink, &RealtimeMessage::Ping { client_ts_ms: 42 }).await;
    let pong = recv_until(&mut src, |m| {
        matches!(m, RealtimeMessage::Pong { client_ts_ms: 42, .. })
    })
    .await;
    assert!(matches!(pong, RealtimeMessage::Pong { .. }));
}
