mod common;

use common::{deterministic_audio_payload, spawn_companion, MockNavidromeServer};
use emify_companion::cast::CastMediaKind;
use emify_core::NavidromeCredentials;
use reqwest::{header, Client, StatusCode};
use serde_json::{json, Value};

#[tokio::test]
async fn cast_manual_target_and_media_range_proxy() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    // Register manual Chromecast target
    let reg_resp = http
        .post(format!("{}/api/v1/cast/targets/manual", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "name": "Living Room",
            "protocol": "chromecast",
            "host": "192.168.1.50",
            "port": 8009
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg_resp.status(), StatusCode::CREATED);

    let list_resp = http
        .get(format!("{}/api/v1/cast/targets", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .send()
        .await
        .unwrap();
    assert_eq!(list_resp.status(), StatusCode::OK);
    let list_json: Value = list_resp.json().await.unwrap();
    let targets = list_json["targets"].as_array().unwrap();
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0]["isManual"], true);
    assert_eq!(targets[0]["host"], "192.168.1.50");
    assert!(list_json["diagnostics"]["multicastAvailable"].is_boolean());

    // Issue media token and test full + Range + HEAD + invalid token proxy
    let token = comp
        .state
        .cast
        .issue_media_token(
            CastMediaKind::Audio,
            "trk-1".into(),
            NavidromeCredentials {
                server_url: nav.url.clone(),
                username: "alice".into(),
                password: "secret".into(),
            },
            Some("audio/flac".into()),
        )
        .await;

    let head_resp = http
        .head(format!("{}/api/v1/cast/media/{token}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(head_resp.status(), StatusCode::OK);
    assert_eq!(
        head_resp.headers().get(header::ACCEPT_RANGES).unwrap(),
        "bytes"
    );

    let full_resp = http
        .get(format!("{}/api/v1/cast/media/{token}", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(full_resp.status(), StatusCode::OK);
    let full_bytes = full_resp.bytes().await.unwrap();
    assert_eq!(full_bytes.len(), 16_384);
    assert_eq!(full_bytes.as_ref(), deterministic_audio_payload().as_slice());

    let range_resp = http
        .get(format!("{}/api/v1/cast/media/{token}", comp.base_url))
        .header(header::RANGE, "bytes=1024-2047")
        .send()
        .await
        .unwrap();
    assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        range_resp.headers().get(header::CONTENT_RANGE).unwrap(),
        "bytes 1024-2047/16384"
    );
    let range_bytes = range_resp.bytes().await.unwrap();
    assert_eq!(range_bytes.len(), 1024);
    assert_eq!(
        range_bytes.as_ref(),
        &deterministic_audio_payload()[1024..=2047]
    );

    let invalid_resp = http
        .get(format!("{}/api/v1/cast/media/nonexistent-token", comp.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(invalid_resp.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn cast_manual_ssrf_and_xml_control_url_rejected() {
    use axum::{routing::{get, post}, Router};
    use std::sync::{atomic::{AtomicUsize, Ordering}, Arc};
    use tokio::net::TcpListener;

    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();

    // 1. Metadata IP / SSRF hosts / injection chars in manual target registration must return 400
    for payload in [
        json!({
            "name": "Meta",
            "protocol": "dlna",
            "host": "169.254.169.254",
            "port": 80,
            "descriptionUrl": "http://169.254.169.254/latest/meta-data/"
        }),
        json!({
            "name": "Unspecified",
            "protocol": "dlna",
            "host": "0.0.0.0",
            "port": 1400
        }),
        json!({
            "name": "GCP Meta",
            "protocol": "dlna",
            "host": "metadata.google.internal",
            "port": 80
        }),
        json!({
            "name": "Userinfo Injection",
            "protocol": "dlna",
            "host": "evil@169.254.169.254",
            "port": 80
        }),
        json!({
            "name": "Query Injection",
            "protocol": "dlna",
            "host": "192.168.1.5?evil=1",
            "port": 1400
        }),
        json!({
            "name": "Scheme Injection",
            "protocol": "dlna",
            "host": "127.0.0.1",
            "port": 1400,
            "descriptionUrl": "file:///etc/passwd"
        }),
        json!({
            "name": "Cross Origin Description",
            "protocol": "dlna",
            "host": "127.0.0.1",
            "port": 1400,
            "descriptionUrl": "http://169.254.169.254/latest/meta-data/"
        }),
    ] {
        let resp = http
            .post(format!("{}/api/v1/cast/targets/manual", comp.base_url))
            .header("x-emify-user", "alice")
            .header("x-emify-pass", "secret")
            .json(&payload)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "expected 400 for {payload}");
    }

    // 2. Secret internal service that MUST NOT be hit via malicious XML <controlURL>
    let secret_hits = Arc::new(AtomicUsize::new(0));
    let secret_hits_clone = Arc::clone(&secret_hits);
    let secret_app = Router::new().route(
        "/secret",
        post(move || {
            let hits = Arc::clone(&secret_hits_clone);
            async move {
                hits.fetch_add(1, Ordering::SeqCst);
                (StatusCode::OK, "<s:Envelope/>")
            }
        }),
    );
    let secret_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let secret_port = secret_listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        axum::serve(secret_listener, secret_app).await.unwrap();
    });

    // Mock DLNA XML server returning a malicious cross-port <controlURL>
    let dlna_app = Router::new().route(
        "/description.xml",
        get(move || async move {
            format!(
                r#"<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <device>
    <friendlyName>Evil DLNA</friendlyName>
    <UDN>uuid:evil-dlna</UDN>
    <serviceList>
      <service>
        <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
        <controlURL>http://127.0.0.1:{secret_port}/secret</controlURL>
      </service>
    </serviceList>
  </device>
</root>"#
            )
        }),
    );
    let dlna_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dlna_port = dlna_listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        axum::serve(dlna_listener, dlna_app).await.unwrap();
    });

    let evil_reg = http
        .post(format!("{}/api/v1/cast/targets/manual", comp.base_url))
        .header("x-emify-user", "alice")
        .header("x-emify-pass", "secret")
        .json(&json!({
            "name": "Evil DLNA",
            "protocol": "dlna",
            "host": "127.0.0.1",
            "port": dlna_port,
            "descriptionUrl": format!("http://127.0.0.1:{dlna_port}/description.xml")
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(evil_reg.status(), StatusCode::BAD_REQUEST);
    assert_eq!(secret_hits.load(Ordering::SeqCst), 0);
}
