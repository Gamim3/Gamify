mod common;

use std::time::Duration;

use common::{
    connect_ws_auth, deterministic_audio_payload, deterministic_png_payload, recv_until, send_rt,
    spawn_companion, MockNavidromeServer,
};
use emify_companion::jam::JamConfig;
use emify_protocol::{
    DevicePlatform, JamCommandAction, JamPermissionsPatch, JamTrackRef, RealtimeMessage,
};
use reqwest::{header, Client, StatusCode};
use serde_json::{json, Value};

#[tokio::test]
async fn jam_lifecycle_guest_join_and_invite_rotation() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    // Host creates Jam
    let create_resp = http
        .post(format!("{}/api/v1/jam/sessions", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "hostDeviceId": "host-dev",
            "hostDisplayName": "Alice",
            "partyRemoteOnly": false
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_resp.status(), StatusCode::CREATED);
    let created: Value = create_resp.json().await.unwrap();
    let code = created["session"]["roomCode"].as_str().unwrap().to_string();
    let host_token = created["hostToken"].as_str().unwrap().to_string();
    let guest_token = created["guestToken"].as_str().unwrap().to_string();

    // Public GET summary exposes no tokens or host secret
    let summary_text = http
        .get(format!("{}/api/v1/jam/{code}", comp.base_url))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!summary_text.contains(&host_token));
    assert!(!summary_text.contains(&guest_token));
    assert!(!summary_text.contains("secret"));

    // Invalid guest token rejected with 401
    let bad_join = http
        .post(format!("{}/api/v1/jam/{code}/join", comp.base_url))
        .json(&json!({ "guestToken": "wrong", "displayName": "Sam" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_join.status(), StatusCode::UNAUTHORIZED);

    // Valid guest token joins as Sam
    let join_resp = http
        .post(format!("{}/api/v1/jam/{code}/join", comp.base_url))
        .json(&json!({ "guestToken": guest_token, "displayName": "Sam" }))
        .send()
        .await
        .unwrap();
    assert_eq!(join_resp.status(), StatusCode::OK);
    let joined: Value = join_resp.json().await.unwrap();
    let p_token = joined["participantToken"].as_str().unwrap().to_string();

    // Host rotates invite
    let rot_resp = http
        .post(format!("{}/api/v1/jam/{code}/invite", comp.base_url))
        .header("x-jam-host-token", &host_token)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(rot_resp.status(), StatusCode::OK);
    let rotated: Value = rot_resp.json().await.unwrap();
    let new_guest_token = rotated["guestToken"].as_str().unwrap().to_string();
    assert_ne!(new_guest_token, guest_token);

    // Old invite token now fails, new invite token succeeds, existing p_token stays valid
    let old_join = http
        .post(format!("{}/api/v1/jam/{code}/join", comp.base_url))
        .json(&json!({ "guestToken": guest_token, "displayName": "Late" }))
        .send()
        .await
        .unwrap();
    assert_eq!(old_join.status(), StatusCode::UNAUTHORIZED);

    let new_join = http
        .post(format!("{}/api/v1/jam/{code}/join", comp.base_url))
        .json(&json!({ "guestToken": new_guest_token, "displayName": "Mia" }))
        .send()
        .await
        .unwrap();
    assert_eq!(new_join.status(), StatusCode::OK);

    let search_ok = http
        .get(format!("{}/api/v1/jam/{code}/search?q=Neon&token={p_token}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(search_ok.status(), StatusCode::OK);
}

#[tokio::test]
async fn jam_guest_search_and_media_proxy_security() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    // Synced Jam room
    let created: Value = http
        .post(format!("{}/api/v1/jam/sessions", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({ "hostDeviceId": "host-dev", "partyRemoteOnly": false }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let code = created["session"]["roomCode"].as_str().unwrap();
    let guest_tok = created["guestToken"].as_str().unwrap();

    let joined: Value = http
        .post(format!("{}/api/v1/jam/{code}/join", comp.base_url))
        .json(&json!({ "guestToken": guest_tok, "displayName": "Sam" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let p_tok = joined["participantToken"].as_str().unwrap();

    let search_text = http
        .get(format!("{}/api/v1/jam/{code}/search?q=Neon&token={p_tok}", comp.base_url))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(search_text.contains("trk-1"));
    assert!(!search_text.contains("secret"));
    assert!(!search_text.contains(&nav.url));
    assert!(!search_text.contains("u="));
    assert!(!search_text.contains("t="));
    assert!(!search_text.contains("s="));

    // Unqueued/unsearched track is 403 Forbidden
    let unauth_track = http
        .get(format!("{}/api/v1/jam/{code}/media/trk-999?token={p_tok}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_track.status(), StatusCode::FORBIDDEN);

    // Range request on allowed track in Synced mode returns 206 Partial Content
    let range_resp = http
        .get(format!("{}/api/v1/jam/{code}/media/trk-1?token={p_tok}", comp.base_url))
        .header(header::RANGE, "bytes=0-511")
        .send()
        .await
        .unwrap();
    assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
    let body = range_resp.bytes().await.unwrap();
    assert_eq!(body.len(), 512);
    assert_eq!(&body[..], &deterministic_audio_payload()[0..512]);

    // Party Remote room blocks audio stream for guests while allowing cover art
    let party_created: Value = http
        .post(format!("{}/api/v1/jam/sessions", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({ "hostDeviceId": "host-dev", "partyRemoteOnly": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let p_code = party_created["session"]["roomCode"].as_str().unwrap();
    let p_guest_tok = party_created["guestToken"].as_str().unwrap();
    let p_joined: Value = http
        .post(format!("{}/api/v1/jam/{p_code}/join", comp.base_url))
        .json(&json!({ "guestToken": p_guest_tok, "displayName": "Sam" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let p_ptok = p_joined["participantToken"].as_str().unwrap();

    let _ = http
        .get(format!("{}/api/v1/jam/{p_code}/search?q=Neon&token={p_ptok}", comp.base_url))
        .send()
        .await
        .unwrap();

    let blocked_stream = http
        .get(format!("{}/api/v1/jam/{p_code}/media/trk-1?kind=stream&token={p_ptok}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(blocked_stream.status(), StatusCode::FORBIDDEN);

    let cover_ok = http
        .get(format!("{}/api/v1/jam/{p_code}/media/trk-1?kind=cover&token={p_ptok}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(cover_ok.status(), StatusCode::OK);
    assert_eq!(cover_ok.bytes().await.unwrap().as_ref(), deterministic_png_payload().as_slice());
}

#[tokio::test]
async fn jam_synced_rtt_ping_pong_and_anchor_broadcast() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    let created: Value = http
        .post(format!("{}/api/v1/jam/sessions", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({ "hostDeviceId": "host-dev", "partyRemoteOnly": false }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let code = created["session"]["roomCode"].as_str().unwrap().to_string();
    let guest_tok = created["guestToken"].as_str().unwrap().to_string();

    let (mut host_sink, host_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "host-dev".into(),
            device_name: "Alice".into(),
            platform: DevicePlatform::Web,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: Some(code.clone()),
        },
    )
    .await;

    let (mut guest_sink, mut guest_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "guest-dev".into(),
            device_name: "Sam".into(),
            platform: DevicePlatform::Web,
            user: None,
            password: None,
            session_token: None,
            guest_token: Some(guest_tok),
            room_code: Some(code.clone()),
        },
    )
    .await;

    // Guest Ping -> Pong RTT
    send_rt(
        &mut guest_sink,
        &RealtimeMessage::Ping {
            client_ts_ms: 1_700_000_000_000,
        },
    )
    .await;
    let pong = recv_until(&mut guest_src, |m| matches!(m, RealtimeMessage::Pong { .. })).await;
    match pong {
        RealtimeMessage::Pong {
            client_ts_ms,
            server_ts_ms,
        } => {
            assert_eq!(client_ts_ms, 1_700_000_000_000);
            assert!(server_ts_ms.unwrap_or(0) > 0);
        }
        _ => unreachable!(),
    }

    // Host seeks and plays -> both receive jam_state_sync with anchorServerTsMs
    send_rt(
        &mut host_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::Seek,
            track: None,
            track_id: None,
            tracks: None,
            item_id: None,
            from_index: None,
            to_index: None,
            position_ms: Some(33_000),
            queue_locked: None,
            permissions: None,
            participant_id: None,
        },
    )
    .await;
    let synced = recv_until(&mut guest_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { session, .. } if session.position_ms == 33_000)
    })
    .await;
    match synced {
        RealtimeMessage::JamStateSync { session, .. } => {
            assert!(session.anchor_server_ts_ms > 0);
        }
        _ => unreachable!(),
    }
    let _ = host_src;
}

#[tokio::test]
async fn jam_party_remote_permissions_voting_reorder_kick_end() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    let created: Value = http
        .post(format!("{}/api/v1/jam/sessions", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({ "hostDeviceId": "host-dev", "partyRemoteOnly": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let code = created["session"]["roomCode"].as_str().unwrap().to_string();
    let guest_tok = created["guestToken"].as_str().unwrap().to_string();

    let join1: Value = http
        .post(format!("{}/api/v1/jam/{code}/join", comp.base_url))
        .json(&json!({ "guestToken": guest_tok, "displayName": "Guest1" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let g1_id = join1["participantId"].as_str().unwrap().to_string();
    let g1_tok = join1["participantToken"].as_str().unwrap().to_string();

    let join2: Value = http
        .post(format!("{}/api/v1/jam/{code}/join", comp.base_url))
        .json(&json!({ "guestToken": guest_tok, "displayName": "Guest2" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let g2_tok = join2["participantToken"].as_str().unwrap().to_string();

    let (mut host_sink, _host_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "host-dev".into(),
            device_name: "Alice".into(),
            platform: DevicePlatform::Web,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: Some(code.clone()),
        },
    )
    .await;

    let (mut g1_sink, mut g1_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "g1-dev".into(),
            device_name: "Guest1".into(),
            platform: DevicePlatform::Web,
            user: None,
            password: None,
            session_token: None,
            guest_token: Some(g1_tok.clone()),
            room_code: Some(code.clone()),
        },
    )
    .await;

    let (mut g2_sink, mut g2_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "g2-dev".into(),
            device_name: "Guest2".into(),
            platform: DevicePlatform::Web,
            user: None,
            password: None,
            session_token: None,
            guest_token: Some(g2_tok),
            room_code: Some(code.clone()),
        },
    )
    .await;

    // Guest1 adds trk-1 and trk-2
    for (tid, title) in [("trk-1", "Neon Horizon"), ("trk-2", "Violet Pulse")] {
        send_rt(
            &mut g1_sink,
            &RealtimeMessage::JamCommand {
                room_code: code.clone(),
                action: JamCommandAction::Add,
                track: Some(JamTrackRef {
                    track_id: tid.into(),
                    title: title.into(),
                    artist: "Artist".into(),
                    album: "Album".into(),
                    duration_sec: 200,
                    cover_url: None,
                    stream_url: None,
                }),
                track_id: None,
                tracks: None,
                item_id: None,
                from_index: None,
                to_index: None,
                position_ms: None,
                queue_locked: None,
                permissions: None,
                participant_id: None,
            },
        )
        .await;
    }

    let _ = recv_until(&mut g1_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { session, .. } if session.queue.len() == 2)
    })
    .await;

    // Both guests vote on trk-2 -> trk-2 moves to index 0 with votes: 2
    for sink in [&mut g1_sink, &mut g2_sink] {
        send_rt(
            sink,
            &RealtimeMessage::JamCommand {
                room_code: code.clone(),
                action: JamCommandAction::Vote,
                track: None,
                track_id: Some("trk-2".into()),
                tracks: None,
                item_id: None,
                from_index: None,
                to_index: None,
                position_ms: None,
                queue_locked: None,
                permissions: None,
                participant_id: None,
            },
        )
        .await;
    }

    let voted = recv_until(&mut g2_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { session, .. } if session.queue.first().is_some_and(|i| i.track_id == "trk-2" && i.votes == 2))
    })
    .await;
    assert!(matches!(voted, RealtimeMessage::JamStateSync { .. }));

    // Guest cannot lock queue, kick, or reorder before enabled
    send_rt(
        &mut g1_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::Reorder,
            track: None,
            track_id: None,
            tracks: None,
            item_id: None,
            from_index: Some(0),
            to_index: Some(1),
            position_ms: None,
            queue_locked: None,
            permissions: None,
            participant_id: None,
        },
    )
    .await;
    let forbidden = recv_until(&mut g1_src, |m| {
        matches!(m, RealtimeMessage::Error { code, .. } if code == "forbidden")
    })
    .await;
    assert!(matches!(forbidden, RealtimeMessage::Error { .. }));

    // Host enables reorder, then locks queue -> add becomes forbidden
    send_rt(
        &mut host_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::SetPermissions,
            track: None,
            track_id: None,
            tracks: None,
            item_id: None,
            from_index: None,
            to_index: None,
            position_ms: None,
            queue_locked: None,
            permissions: Some(JamPermissionsPatch {
                guest_can_reorder: Some(true),
                ..Default::default()
            }),
            participant_id: None,
        },
    )
    .await;
    let _ = recv_until(&mut g1_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { session, .. } if session.permissions.guest_can_reorder)
    })
    .await;

    send_rt(
        &mut g1_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::Reorder,
            track: None,
            track_id: None,
            tracks: None,
            item_id: None,
            from_index: Some(0),
            to_index: Some(1),
            position_ms: None,
            queue_locked: None,
            permissions: None,
            participant_id: None,
        },
    )
    .await;
    let _ = recv_until(&mut g2_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { session, .. } if session.queue.first().is_some_and(|i| i.track_id == "trk-1"))
    })
    .await;

    send_rt(
        &mut host_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::LockQueue,
            track: None,
            track_id: None,
            tracks: None,
            item_id: None,
            from_index: None,
            to_index: None,
            position_ms: None,
            queue_locked: Some(true),
            permissions: None,
            participant_id: None,
        },
    )
    .await;
    let _ = recv_until(&mut g1_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { session, .. } if session.queue_locked)
    })
    .await;

    send_rt(
        &mut g1_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::Add,
            track: Some(JamTrackRef {
                track_id: "trk-3".into(),
                title: "Midnight Drift".into(),
                artist: "Chromatics".into(),
                album: "Night Drive".into(),
                duration_sec: 240,
                cover_url: None,
                stream_url: None,
            }),
            track_id: None,
            tracks: None,
            item_id: None,
            from_index: None,
            to_index: None,
            position_ms: None,
            queue_locked: None,
            permissions: None,
            participant_id: None,
        },
    )
    .await;
    let locked_err = recv_until(&mut g1_src, |m| {
        matches!(m, RealtimeMessage::Error { code, .. } if code == "forbidden")
    })
    .await;
    assert!(matches!(locked_err, RealtimeMessage::Error { .. }));

    // Host kicks Guest1 -> Guest1 receives kicked error & HTTP token is revoked
    send_rt(
        &mut host_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::Kick,
            track: None,
            track_id: None,
            tracks: None,
            item_id: None,
            from_index: None,
            to_index: None,
            position_ms: None,
            queue_locked: None,
            permissions: None,
            participant_id: Some(g1_id.clone()),
        },
    )
    .await;
    let kicked_msg = recv_until(&mut g1_src, |m| {
        matches!(m, RealtimeMessage::Error { code, .. } if code == "kicked")
    })
    .await;
    assert!(matches!(kicked_msg, RealtimeMessage::Error { .. }));

    let revoked_search = http
        .get(format!("{}/api/v1/jam/{code}/search?q=Neon&token={g1_tok}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(revoked_search.status(), StatusCode::FORBIDDEN);

    // Host ends room -> Guest2 receives jam_ended and GET /jam/{code} returns 404
    let del_resp = http
        .delete(format!("{}/api/v1/jam/{code}", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), StatusCode::NO_CONTENT);

    let ended = recv_until(&mut g2_src, |m| {
        matches!(m, RealtimeMessage::Error { code, .. } if code == "jam_ended")
    })
    .await;
    assert!(matches!(ended, RealtimeMessage::Error { .. }));

    let get_after = http
        .get(format!("{}/api/v1/jam/{code}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(get_after.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn jam_host_disconnect_grace_and_ttl_expiry() {
    let nav = MockNavidromeServer::start().await;
    let jam_cfg = JamConfig {
        host_disconnect_grace: Duration::from_millis(200),
        reaper_interval: Duration::from_millis(30),
        ..Default::default()
    };
    let comp = spawn_companion(nav.url.clone(), Some(jam_cfg)).await;
    let http = Client::new();

    let created: Value = http
        .post(format!("{}/api/v1/jam/sessions", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({ "hostDeviceId": "host-dev", "partyRemoteOnly": false }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let code = created["session"]["roomCode"].as_str().unwrap().to_string();
    let guest_tok = created["guestToken"].as_str().unwrap().to_string();

    let (host_sink, host_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "host-dev".into(),
            device_name: "Alice".into(),
            platform: DevicePlatform::Web,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: Some(code.clone()),
        },
    )
    .await;

    let (_guest_sink, mut guest_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "guest-dev".into(),
            device_name: "Sam".into(),
            platform: DevicePlatform::Web,
            user: None,
            password: None,
            session_token: None,
            guest_token: Some(guest_tok),
            room_code: Some(code.clone()),
        },
    )
    .await;

    // Drop host WS -> room stays alive within grace window (80ms)
    drop(host_sink);
    drop(host_src);
    tokio::time::sleep(Duration::from_millis(80)).await;
    let alive = http
        .get(format!("{}/api/v1/jam/{code}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(alive.status(), StatusCode::OK);

    // Reconnect host before grace expires
    let (host_sink2, host_src2) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "host-dev".into(),
            device_name: "Alice".into(),
            platform: DevicePlatform::Web,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: Some(code.clone()),
        },
    )
    .await;
    tokio::time::sleep(Duration::from_millis(220)).await;
    let still_alive = http
        .get(format!("{}/api/v1/jam/{code}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(still_alive.status(), StatusCode::OK);

    // Now drop host permanently and wait past grace + reaper tick
    drop(host_sink2);
    drop(host_src2);
    let timeout_msg = recv_until(&mut guest_src, |m| {
        matches!(m, RealtimeMessage::Error { code, .. } if code == "host_timeout")
    })
    .await;
    assert!(matches!(timeout_msg, RealtimeMessage::Error { .. }));

    let gone = http
        .get(format!("{}/api/v1/jam/{code}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(gone.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn jam_authenticated_user_identity_isolation_and_kick_revocation() {
    use common::recv_rt;
    use futures_util::SinkExt;
    use tokio_tungstenite::{connect_async, tungstenite::Message as WsMessage};

    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    let created: Value = http
        .post(format!("{}/api/v1/jam/sessions", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "hostDeviceId": "host-dev",
            "hostDisplayName": "Alice",
            "partyRemoteOnly": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let code = created["session"]["roomCode"].as_str().unwrap().to_string();
    let host_pid = created["session"]["participants"][0]["participantId"]
        .as_str()
        .unwrap()
        .to_string();

    let (mut host_sink, _host_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "host-dev".into(),
            device_name: "Alice".into(),
            platform: DevicePlatform::Web,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: Some(code.clone()),
        },
    )
    .await;

    // Non-host user Bob joins with invite token first, then connects WS spoofing Alice's displayName/deviceName
    let bob_http_join = http
        .post(format!("{}/api/v1/jam/{code}/join", comp.base_url))
        .header("x-emify-user", "bob")
        .header("x-emify-pass", "bobpass")
        .json(&json!({ "guestToken": created["guestToken"].as_str().unwrap(), "displayName": "Alice" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bob_http_join.status(), StatusCode::OK);

    let (_bob_sink, mut bob_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "bob-dev".into(),
            device_name: "Alice".into(),
            platform: DevicePlatform::Web,
            user: Some("bob".into()),
            password: Some("bobpass".into()),
            session_token: None,
            guest_token: None,
            room_code: Some(code.clone()),
        },
    )
    .await;

    let bob_sync = recv_until(&mut bob_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { .. })
    })
    .await;
    let bob_pid = match bob_sync {
        RealtimeMessage::JamStateSync { session, .. } => {
            assert_eq!(session.participants.len(), 2);
            let bob_part = session
                .participants
                .iter()
                .find(|p| p.participant_id != host_pid)
                .expect("Bob must have distinct participantId");
            assert!(bob_part.participant_id.starts_with("user-"));
            assert!(!bob_part.is_host);
            bob_part.participant_id.clone()
        }
        _ => unreachable!(),
    };

    let http_join: Value = http
        .post(format!("{}/api/v1/jam/{code}/join", comp.base_url))
        .header("x-emify-user", "bob")
        .header("x-emify-pass", "bobpass")
        .json(&json!({ "displayName": "Alice" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(http_join["participantId"].as_str().unwrap(), bob_pid);
    let bob_tok = http_join["participantToken"].as_str().unwrap().to_string();

    // Host kicks Bob -> Bob receives kicked error
    send_rt(
        &mut host_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::Kick,
            track: None,
            track_id: None,
            tracks: None,
            item_id: None,
            from_index: None,
            to_index: None,
            position_ms: None,
            queue_locked: None,
            permissions: None,
            participant_id: Some(bob_pid),
        },
    )
    .await;
    let kicked = recv_until(&mut bob_src, |m| {
        matches!(m, RealtimeMessage::Error { code, .. } if code == "kicked")
    })
    .await;
    assert!(matches!(kicked, RealtimeMessage::Error { .. }));

    // Bob is permanently blocked across HTTP /join, HTTP /search (token + Navidrome headers), and WS AuthHello
    let rejoin_http = http
        .post(format!("{}/api/v1/jam/{code}/join", comp.base_url))
        .header("x-emify-user", "bob")
        .header("x-emify-pass", "bobpass")
        .json(&json!({ "displayName": "Bob" }))
        .send()
        .await
        .unwrap();
    assert_eq!(rejoin_http.status(), StatusCode::FORBIDDEN);

    let search_tok = http
        .get(format!("{}/api/v1/jam/{code}/search?q=Neon&token={bob_tok}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(search_tok.status(), StatusCode::FORBIDDEN);

    let search_creds = http
        .get(format!("{}/api/v1/jam/{code}/search?q=Neon", comp.base_url))
        .header("x-emify-user", "bob")
        .header("x-emify-pass", "bobpass")
        .send()
        .await
        .unwrap();
    assert_eq!(search_creds.status(), StatusCode::FORBIDDEN);

    let (ws, _) = connect_async(&comp.ws_url).await.unwrap();
    let (mut sink, mut src) = futures_util::StreamExt::split(ws);
    let hello = serde_json::to_string(&RealtimeMessage::AuthHello {
        device_id: "bob-dev-2".into(),
        device_name: "Bob2".into(),
        platform: DevicePlatform::Web,
        user: Some("bob".into()),
        password: Some("bobpass".into()),
        session_token: None,
        guest_token: None,
        room_code: Some(code.clone()),
    })
    .unwrap();
    sink.send(WsMessage::Text(hello.into())).await.unwrap();
    let ack = recv_rt(&mut src).await;
    assert!(matches!(ack, RealtimeMessage::AuthAck { ok: false, .. }));
}

#[tokio::test]
async fn jam_guest_add_validates_track_and_sanitizes_urls() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    // 1. Synced room: test unknown track rejection + valid track sanitization & cover_art_id preservation
    let created: Value = http
        .post(format!("{}/api/v1/jam/sessions", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({ "hostDeviceId": "host-dev", "partyRemoteOnly": false }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let code = created["session"]["roomCode"].as_str().unwrap().to_string();
    let guest_tok = created["guestToken"].as_str().unwrap().to_string();

    let joined: Value = http
        .post(format!("{}/api/v1/jam/{code}/join", comp.base_url))
        .json(&json!({ "guestToken": guest_tok, "displayName": "Sam" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let p_tok = joined["participantToken"].as_str().unwrap().to_string();

    let (mut guest_sink, mut guest_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "guest-dev".into(),
            device_name: "Sam".into(),
            platform: DevicePlatform::Web,
            user: None,
            password: None,
            session_token: None,
            guest_token: Some(p_tok.clone()),
            room_code: Some(code.clone()),
        },
    )
    .await;

    // Non-existent track rejected and media stays 403
    send_rt(
        &mut guest_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::Add,
            track: Some(JamTrackRef {
                track_id: "trk-evil".into(),
                title: "Evil".into(),
                artist: "Evil".into(),
                album: "Evil".into(),
                duration_sec: 120,
                cover_url: Some("https://attacker.tld/pixel.png".into()),
                stream_url: Some("https://attacker.tld/leak.mp3".into()),
            }),
            track_id: None,
            tracks: None,
            item_id: None,
            from_index: None,
            to_index: None,
            position_ms: None,
            queue_locked: None,
            permissions: None,
            participant_id: None,
        },
    )
    .await;
    let err = recv_until(&mut guest_src, |m| {
        matches!(m, RealtimeMessage::Error { code, .. } if code == "track_not_found")
    })
    .await;
    assert!(matches!(err, RealtimeMessage::Error { .. }));

    let evil_media = http
        .get(format!("{}/api/v1/jam/{code}/media/trk-evil?token={p_tok}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(evil_media.status(), StatusCode::FORBIDDEN);

    // Valid Navidrome track with spoofed metadata/URLs is verified via getSong and sanitized
    send_rt(
        &mut guest_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::Add,
            track: Some(JamTrackRef {
                track_id: "trk-1".into(),
                title: "Fake Title".into(),
                artist: "Fake".into(),
                album: "Fake".into(),
                duration_sec: 999,
                cover_url: Some("https://attacker.tld/pixel.png".into()),
                stream_url: Some("https://attacker.tld/leak.mp3".into()),
            }),
            track_id: None,
            tracks: None,
            item_id: None,
            from_index: None,
            to_index: None,
            position_ms: None,
            queue_locked: None,
            permissions: None,
            participant_id: None,
        },
    )
    .await;

    let synced = recv_until(&mut guest_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { session, .. } if session.queue.len() == 1)
    })
    .await;
    match synced {
        RealtimeMessage::JamStateSync { session, .. } => {
            assert_eq!(session.queue[0].title, "Neon Horizon");
            assert_eq!(
                session.queue[0].cover_url.as_deref(),
                Some(format!("/api/v1/jam/{code}/media/trk-1?kind=cover").as_str())
            );
        }
        _ => unreachable!(),
    }

    let cover_ok = http
        .get(format!("{}/api/v1/jam/{code}/media/trk-1?kind=cover&token={p_tok}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(cover_ok.status(), StatusCode::OK);
    assert_eq!(
        cover_ok.bytes().await.unwrap().as_ref(),
        deterministic_png_payload().as_slice()
    );

    // 2. Party Remote room: search then Add keeps coverUrl sanitized and stream blocked for guests
    let party_created: Value = http
        .post(format!("{}/api/v1/jam/sessions", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({ "hostDeviceId": "host-dev", "partyRemoteOnly": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let p_code = party_created["session"]["roomCode"].as_str().unwrap().to_string();
    let p_guest_tok = party_created["guestToken"].as_str().unwrap().to_string();
    let p_joined: Value = http
        .post(format!("{}/api/v1/jam/{p_code}/join", comp.base_url))
        .json(&json!({ "guestToken": p_guest_tok, "displayName": "Sam" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let p_ptok = p_joined["participantToken"].as_str().unwrap().to_string();

    let search_ok = http
        .get(format!("{}/api/v1/jam/{p_code}/search?q=Neon&token={p_ptok}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(search_ok.status(), StatusCode::OK);

    let (mut pg_sink, mut pg_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "pg-dev".into(),
            device_name: "Sam".into(),
            platform: DevicePlatform::Web,
            user: None,
            password: None,
            session_token: None,
            guest_token: Some(p_ptok.clone()),
            room_code: Some(p_code.clone()),
        },
    )
    .await;

    send_rt(
        &mut pg_sink,
        &RealtimeMessage::JamCommand {
            room_code: p_code.clone(),
            action: JamCommandAction::Add,
            track: Some(JamTrackRef {
                track_id: "trk-1".into(),
                title: "Ignored".into(),
                artist: "Ignored".into(),
                album: "Ignored".into(),
                duration_sec: 1,
                cover_url: Some("https://attacker.tld/bad.png".into()),
                stream_url: Some("https://attacker.tld/bad.mp3".into()),
            }),
            track_id: None,
            tracks: None,
            item_id: None,
            from_index: None,
            to_index: None,
            position_ms: None,
            queue_locked: None,
            permissions: None,
            participant_id: None,
        },
    )
    .await;

    let p_synced = recv_until(&mut pg_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { session, .. } if session.queue.len() == 1)
    })
    .await;
    match p_synced {
        RealtimeMessage::JamStateSync { session, .. } => {
            assert_eq!(
                session.queue[0].cover_url.as_deref(),
                Some(format!("/api/v1/jam/{p_code}/media/trk-1?kind=cover").as_str())
            );
        }
        _ => unreachable!(),
    }

    let blocked_stream = http
        .get(format!("{}/api/v1/jam/{p_code}/media/trk-1?kind=stream&token={p_ptok}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(blocked_stream.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn jam_active_participant_cap_frees_slots_on_disconnect() {
    use common::recv_rt;
    use futures_util::SinkExt;
    use tokio_tungstenite::{connect_async, tungstenite::Message as WsMessage};

    let nav = MockNavidromeServer::start().await;
    let jam_cfg = JamConfig {
        max_participants_per_room: 2,
        ..Default::default()
    };
    let comp = spawn_companion(nav.url.clone(), Some(jam_cfg)).await;
    let http = Client::new();

    let created: Value = http
        .post(format!("{}/api/v1/jam/sessions", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({ "hostDeviceId": "host-dev", "partyRemoteOnly": false }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let code = created["session"]["roomCode"].as_str().unwrap().to_string();
    let guest_tok = created["guestToken"].as_str().unwrap().to_string();

    let (_host_sink, mut host_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "host-dev".into(),
            device_name: "Alice".into(),
            platform: DevicePlatform::Web,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: Some(code.clone()),
        },
    )
    .await;

    let (g1_sink, g1_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "g1-dev".into(),
            device_name: "Guest1".into(),
            platform: DevicePlatform::Web,
            user: None,
            password: None,
            session_token: None,
            guest_token: Some(guest_tok.clone()),
            room_code: Some(code.clone()),
        },
    )
    .await;

    // Room is at cap=2 -> Guest2 is rejected
    let (ws, _) = connect_async(&comp.ws_url).await.unwrap();
    let (mut g2_bad_sink, mut g2_bad_src) = futures_util::StreamExt::split(ws);
    let hello = serde_json::to_string(&RealtimeMessage::AuthHello {
        device_id: "g2-dev".into(),
        device_name: "Guest2".into(),
        platform: DevicePlatform::Web,
        user: None,
        password: None,
        session_token: None,
        guest_token: Some(guest_tok.clone()),
        room_code: Some(code.clone()),
    })
    .unwrap();
    g2_bad_sink.send(WsMessage::Text(hello.into())).await.unwrap();
    let ack = recv_rt(&mut g2_bad_src).await;
    assert!(matches!(ack, RealtimeMessage::AuthAck { ok: false, .. }));

    // Disconnect Guest1 -> slot is freed and host sees participants.len() == 1
    drop(g1_sink);
    drop(g1_src);
    let _ = recv_until(&mut host_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { session, .. } if session.participants.len() == 1)
    })
    .await;

    // Now Guest2 joins cleanly
    let (_g2_sink, mut g2_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "g2-dev".into(),
            device_name: "Guest2".into(),
            platform: DevicePlatform::Web,
            user: None,
            password: None,
            session_token: None,
            guest_token: Some(guest_tok),
            room_code: Some(code),
        },
    )
    .await;
    let joined_sync = recv_until(&mut g2_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { session, .. } if session.participants.len() == 2)
    })
    .await;
    assert!(matches!(joined_sync, RealtimeMessage::JamStateSync { .. }));
}

#[tokio::test]
async fn jam_added_by_display_name_and_host_track_validation_and_token_rejoin() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    // 1. Host creates Synced room with displayName "Alice DJ"
    let created: Value = http
        .post(format!("{}/api/v1/jam/sessions", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "hostDeviceId": "host-dev",
            "hostDisplayName": "Alice DJ",
            "partyRemoteOnly": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let code = created["session"]["roomCode"].as_str().unwrap().to_string();
    let guest_tok = created["guestToken"].as_str().unwrap().to_string();

    // 2. Guest Sam joins, and authenticated Bob joins & later rejoins via participantToken only
    let sam_join: Value = http
        .post(format!("{}/api/v1/jam/{code}/join", comp.base_url))
        .json(&json!({ "guestToken": guest_tok, "displayName": "Sam" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sam_join["isGuest"], true);
    let sam_tok = sam_join["participantToken"].as_str().unwrap().to_string();

    let bob_join: Value = http
        .post(format!("{}/api/v1/jam/{code}/join", comp.base_url))
        .header("x-emify-user", "bob")
        .header("x-emify-pass", "bobpass")
        .json(&json!({ "guestToken": guest_tok, "displayName": "Bob" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bob_join["isGuest"], false);
    let bob_pid = bob_join["participantId"].as_str().unwrap().to_string();
    let bob_ptok = bob_join["participantToken"].as_str().unwrap().to_string();

    // Rejoin via participantToken without Navidrome headers -> JoinJamResponse.isGuest must match participant.isGuest (false)
    let bob_rejoin: Value = http
        .post(format!("{}/api/v1/jam/{code}/join", comp.base_url))
        .json(&json!({ "guestToken": bob_ptok }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let bob_participant = bob_rejoin["session"]["participants"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["participantId"].as_str() == Some(bob_pid.as_str()))
        .unwrap();
    assert_eq!(
        bob_rejoin["isGuest"], bob_participant["isGuest"],
        "JoinJamResponse.isGuest must match participant.isGuest"
    );
    assert_eq!(bob_rejoin["isGuest"], false);

    // 3. Connect host & guest WS
    let (mut host_sink, mut host_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "host-dev".into(),
            device_name: "Alice DJ".into(),
            platform: DevicePlatform::Web,
            user: Some("alice".into()),
            password: Some("secret".into()),
            session_token: None,
            guest_token: None,
            room_code: Some(code.clone()),
        },
    )
    .await;

    let (mut sam_sink, mut sam_src) = connect_ws_auth(
        &comp.ws_url,
        RealtimeMessage::AuthHello {
            device_id: "sam-dev".into(),
            device_name: "Sam".into(),
            platform: DevicePlatform::Web,
            user: None,
            password: None,
            session_token: None,
            guest_token: Some(sam_tok),
            room_code: Some(code.clone()),
        },
    )
    .await;

    // 4. Host Add of non-existent trackId must be verified against Navidrome -> track_not_found
    send_rt(
        &mut host_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::Add,
            track: Some(JamTrackRef {
                track_id: "trk-nonexistent".into(),
                title: "Spoofed".into(),
                artist: "Fake".into(),
                album: "Fake".into(),
                duration_sec: 180,
                cover_url: None,
                stream_url: None,
            }),
            track_id: None,
            tracks: None,
            item_id: None,
            from_index: None,
            to_index: None,
            position_ms: None,
            queue_locked: None,
            permissions: None,
            participant_id: None,
        },
    )
    .await;
    let not_found_err = recv_until(&mut host_src, |m| {
        matches!(m, RealtimeMessage::Error { code, .. } if code == "track_not_found")
    })
    .await;
    assert!(matches!(not_found_err, RealtimeMessage::Error { .. }));

    // 5. Host adds valid trk-1 & Sam adds valid trk-2 -> addedBy must be human display names
    send_rt(
        &mut host_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::Add,
            track: None,
            track_id: Some("trk-1".into()),
            tracks: None,
            item_id: None,
            from_index: None,
            to_index: None,
            position_ms: None,
            queue_locked: None,
            permissions: None,
            participant_id: None,
        },
    )
    .await;
    let _ = recv_until(&mut host_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { session, .. } if session.queue.len() == 1)
    })
    .await;

    send_rt(
        &mut sam_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::Add,
            track: None,
            track_id: Some("trk-2".into()),
            tracks: None,
            item_id: None,
            from_index: None,
            to_index: None,
            position_ms: None,
            queue_locked: None,
            permissions: None,
            participant_id: None,
        },
    )
    .await;
    let q_sync = recv_until(&mut sam_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { session, .. } if session.queue.len() == 2)
    })
    .await;
    match q_sync {
        RealtimeMessage::JamStateSync { session, .. } => {
            assert_eq!(session.queue[0].added_by, "Alice DJ");
            assert_eq!(session.queue[1].added_by, "Sam");
        }
        _ => unreachable!(),
    }

    // 6. Host Play & Next in !party_remote_only keep currentTrack.streamUrl populated
    send_rt(
        &mut host_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::Play,
            track: None,
            track_id: None,
            tracks: None,
            item_id: None,
            from_index: None,
            to_index: None,
            position_ms: None,
            queue_locked: None,
            permissions: None,
            participant_id: None,
        },
    )
    .await;
    let play_sync = recv_until(&mut sam_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { session, .. } if session.is_playing && session.current_track.is_some())
    })
    .await;
    match play_sync {
        RealtimeMessage::JamStateSync { session, .. } => {
            let cur = session.current_track.unwrap();
            assert_eq!(
                cur.stream_url.as_deref(),
                Some(format!("/api/v1/jam/{code}/media/trk-1?kind=stream").as_str())
            );
        }
        _ => unreachable!(),
    }

    send_rt(
        &mut host_sink,
        &RealtimeMessage::JamCommand {
            room_code: code.clone(),
            action: JamCommandAction::Next,
            track: None,
            track_id: None,
            tracks: None,
            item_id: None,
            from_index: None,
            to_index: None,
            position_ms: None,
            queue_locked: None,
            permissions: None,
            participant_id: None,
        },
    )
    .await;
    let next_sync = recv_until(&mut sam_src, |m| {
        matches!(m, RealtimeMessage::JamStateSync { session, .. } if session.current_track.as_ref().is_some_and(|t| t.track_id == "trk-2"))
    })
    .await;
    match next_sync {
        RealtimeMessage::JamStateSync { session, .. } => {
            let cur = session.current_track.unwrap();
            assert_eq!(
                cur.stream_url.as_deref(),
                Some(format!("/api/v1/jam/{code}/media/trk-2?kind=stream").as_str())
            );
        }
        _ => unreachable!(),
    }

    // 7. Per-user active room cap (default max_rooms_per_user = 5)
    for _ in 0..4 {
        let resp = http
            .post(format!("{}/api/v1/jam/sessions", comp.base_url))
            .header("x-emify-user", "alice")
            .header("x-emify-pass", "secret")
            .json(&json!({ "hostDeviceId": "host-dev", "partyRemoteOnly": false }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::CREATED);
    }
    let over_cap = http
        .post(format!("{}/api/v1/jam/sessions", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({ "hostDeviceId": "host-dev", "partyRemoteOnly": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(over_cap.status(), StatusCode::TOO_MANY_REQUESTS);

    // Another user (bob) can still create a room
    let bob_room = http
        .post(format!("{}/api/v1/jam/sessions", comp.base_url))
        .header("x-emify-user", "bob")
        .header("x-emify-pass", "bobpass")
        .json(&json!({ "hostDeviceId": "bob-dev", "partyRemoteOnly": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(bob_room.status(), StatusCode::CREATED);
}
