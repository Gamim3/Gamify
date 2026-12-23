use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use axum::{
    body::Body,
    extract::{Path, RawQuery, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    response::Response,
};
use reqwest::redirect::Policy;
use reqwest::Client;
use url::{Host, Url};

use crate::AppState;

/// Known cloud metadata hostnames that must NEVER be contacted via the proxy.
const BLOCKED_METADATA_HOSTS: &[&str] = &[
    "metadata.google.internal",
    "metadata.goog",
    "metadata",
    "instance-data",
    "instance-data.ec2.internal",
    "metadata.azure.com",
    "metadata.packet.net",
];

/// Read an explicit server-side allowlisted Plex server URL from `PLEX_URL`.
pub fn plex_url_from_env() -> Option<String> {
    std::env::var("PLEX_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
}

/// Returns true if an IPv4 address is a cloud metadata / link-local / unspecified / multicast address
/// that must always be blocked, even when private LAN targets are explicitly allowlisted.
fn is_always_blocked_v4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    // 169.254.0.0/16 (link-local + AWS/GCP/Azure IMDS 169.254.169.254)
    if ip.is_link_local() {
        return true;
    }
    // 0.0.0.0/8 (unspecified / "this network")
    if octets[0] == 0 {
        return true;
    }
    // 100.64.0.0/10 (CGNAT, includes Alibaba Cloud metadata 100.100.100.200)
    if octets[0] == 100 && (octets[1] & 0b1100_0000) == 64 {
        return true;
    }
    // Broadcast / multicast
    if ip.is_broadcast() || ip.is_multicast() {
        return true;
    }
    false
}

/// Returns true if an IP address is private, loopback, link-local, or cloud metadata.
/// When `allow_private_lan` is `true` (explicit `PLEX_URL` env allowlist), RFC1918/loopback/ULA
/// are permitted while cloud metadata, link-local, unspecified, and multicast remain blocked.
pub fn is_blocked_ip(ip: IpAddr, allow_private_lan: bool) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            if is_always_blocked_v4(v4) {
                return true;
            }
            if !allow_private_lan && (v4.is_private() || v4.is_loopback()) {
                return true;
            }
            false
        }
        IpAddr::V6(v6) => {
            // Unwrap IPv4-mapped IPv6 (e.g. ::ffff:169.254.169.254 or ::ffff:127.0.0.1)
            if let Some(mapped_v4) = v6.to_ipv4_mapped() {
                return is_blocked_ip(IpAddr::V4(mapped_v4), allow_private_lan);
            }
            if v6.is_unspecified() || v6.is_multicast() {
                return true;
            }
            let segs = v6.segments();
            // Link-local fe80::/10
            if (segs[0] & 0xffc0) == 0xfe80 {
                return true;
            }
            // AWS IPv6 IMDS fd00:ec2::254
            if v6 == Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254) {
                return true;
            }
            if !allow_private_lan {
                // Loopback ::1
                if v6.is_loopback() {
                    return true;
                }
                // Unique local fc00::/7
                if (segs[0] & 0xfe00) == 0xfc00 {
                    return true;
                }
            }
            false
        }
    }
}

/// Validate a target Plex base URL against SSRF rules.
///
/// - Only `http://` and `https://` schemes are allowed.
/// - Embedded URL credentials (`user:pass@host`) are rejected.
/// - Cloud metadata hostnames & link-local/metadata IP ranges are always blocked.
/// - When `allow_private_lan` is `false` (dynamic `X-Plex-Target` header without `PLEX_URL`),
///   loopback (`localhost`, `127.0.0.0/8`, `::1`), RFC1918 private networks, and IPv6 ULA are also blocked.
pub fn validate_plex_target_url(raw: &str, allow_private_lan: bool) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Target Plex URL is empty".to_string());
    }

    let parsed = Url::parse(trimmed).map_err(|_| "Invalid target Plex URL".to_string())?;
    match parsed.scheme() {
        "http" | "https" => {}
        scheme => {
            return Err(format!(
                "Unsupported Plex proxy scheme '{scheme}': only http and https are allowed"
            ));
        }
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Embedded credentials in Plex target URL are not allowed".to_string());
    }

    let host = parsed
        .host()
        .ok_or_else(|| "Target Plex URL is missing a host".to_string())?;

    match host {
        Host::Ipv4(v4) => {
            if is_blocked_ip(IpAddr::V4(v4), allow_private_lan) {
                return Err(format!("Blocked Plex proxy target IP: {v4}"));
            }
        }
        Host::Ipv6(v6) => {
            if is_blocked_ip(IpAddr::V6(v6), allow_private_lan) {
                return Err(format!("Blocked Plex proxy target IP: {v6}"));
            }
        }
        Host::Domain(domain) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            if BLOCKED_METADATA_HOSTS.contains(&lower.as_str()) {
                return Err(format!("Blocked metadata host: {domain}"));
            }
            if !allow_private_lan
                && (lower == "localhost"
                    || lower.ends_with(".localhost")
                    || lower.ends_with(".local")
                    || lower.ends_with(".internal"))
            {
                return Err(format!(
                    "Blocked private/local hostname for unallowlisted Plex target: {domain}"
                ));
            }
        }
    }

    Ok(parsed)
}

/// Sanitize and validate the `{*path}` tail forwarded to the upstream Plex server.
pub fn validate_proxy_path(raw_path: &str) -> Result<String, String> {
    let trimmed = raw_path.trim_start_matches('/');
    if trimmed.is_empty() {
        return Err("Proxy path must not be empty".to_string());
    }
    if trimmed.contains('\\')
        || trimmed.contains("://")
        || trimmed.contains('@')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("Invalid characters in Plex proxy path".to_string());
    }
    for segment in trimmed.split('/') {
        if segment == ".." || segment == "." {
            return Err("Path traversal segments are not allowed in Plex proxy path".to_string());
        }
    }
    Ok(trimmed.to_string())
}

/// Resolve the validated upstream Plex base URL from `AppState::plex_url` (`PLEX_URL`)
/// or from an explicit `X-Plex-Target` header when `PLEX_URL` is not configured.
fn resolve_plex_base_url(
    configured_plex_url: Option<&str>,
    headers: &HeaderMap,
) -> Result<(Url, bool), (StatusCode, String)> {
    let header_target = headers
        .get("x-plex-target")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(allowlisted) = configured_plex_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let base = validate_plex_target_url(allowlisted, true)
            .map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
        // If caller also sent X-Plex-Target, enforce it matches the configured allowlisted origin.
        if let Some(req_target) = header_target {
            let parsed_req = validate_plex_target_url(req_target, true)
                .map_err(|e| (StatusCode::FORBIDDEN, e))?;
            if parsed_req.origin() != base.origin() {
                return Err((
                    StatusCode::FORBIDDEN,
                    "X-Plex-Target does not match configured PLEX_URL allowlist".to_string(),
                ));
            }
        }
        return Ok((base, true));
    }

    let raw_target = header_target.ok_or_else(|| {
        (
            StatusCode::BAD_REQUEST,
            "Plex proxy requires PLEX_URL env var or X-Plex-Target header".to_string(),
        )
    })?;

    let validated =
        validate_plex_target_url(raw_target, false).map_err(|e| (StatusCode::FORBIDDEN, e))?;
    Ok((validated, false))
}

/// Verify DNS-resolved IP addresses for a hostname target against the SSRF IP blocklist,
/// returning the validated `(domain, SocketAddr list)` so the HTTP client can pin them
/// via `.resolve_to_addrs()` and prevent DNS-rebinding TOCTOU.
async fn verify_resolved_host_ips(
    url: &Url,
    allow_private_lan: bool,
) -> Result<Option<(String, Vec<SocketAddr>)>, (StatusCode, String)> {
    if let Some(Host::Domain(domain)) = url.host() {
        let port = url.port_or_known_default().unwrap_or(80);
        let addrs: Vec<SocketAddr> = tokio::net::lookup_host((domain, port))
            .await
            .map_err(|e| {
                (
                    StatusCode::BAD_GATEWAY,
                    format!("Failed to resolve Plex target host '{domain}': {e}"),
                )
            })?
            .collect();
        if addrs.is_empty() {
            return Err((
                StatusCode::BAD_GATEWAY,
                format!("Plex target host '{domain}' resolved to no addresses"),
            ));
        }
        for addr in &addrs {
            if is_blocked_ip(addr.ip(), allow_private_lan) {
                return Err((
                    StatusCode::FORBIDDEN,
                    format!(
                        "Plex target host '{domain}' resolved to blocked IP {}",
                        addr.ip()
                    ),
                ));
            }
        }
        return Ok(Some((domain.to_string(), addrs)));
    }
    Ok(None)
}

fn build_no_redirect_proxy_client(
    pinned: Option<(&str, &[SocketAddr])>,
) -> Result<Client, (StatusCode, String)> {
    let mut builder = Client::builder()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(10));
    if let Some((domain, addrs)) = pinned {
        builder = builder.resolve_to_addrs(domain, addrs);
    }
    builder.build().map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to build proxy HTTP client: {e}"),
        )
    })
}

/// `GET` (and `POST`/`PUT`/`DELETE`/`HEAD`) `/api/v1/proxy/plex/{*path}`
///
/// SSRF-hardened reverse proxy for Web CORS fallback to a Plex Media Server.
/// Only proxies to the explicitly allowlisted `PLEX_URL` env var, or (when `PLEX_URL` is unset)
/// a validated public HTTP/HTTPS `X-Plex-Target` header verified against private/link-local/metadata blocklists.
pub async fn proxy_plex(
    State(state): State<AppState>,
    method: Method,
    Path(raw_path): Path<String>,
    RawQuery(raw_query): RawQuery,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, String)> {
    if !matches!(
        method,
        Method::GET | Method::HEAD | Method::POST | Method::PUT | Method::DELETE
    ) {
        return Err((
            StatusCode::METHOD_NOT_ALLOWED,
            "Unsupported HTTP method for Plex proxy".to_string(),
        ));
    }

    // H3: Always require Companion user authentication on the Plex proxy, even when PLEX_URL is set.
    state.auth.verify_navidrome_user(&headers).await?;

    let safe_path = validate_proxy_path(&raw_path).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    let (base_url, allow_private_lan) =
        resolve_plex_base_url(state.plex_url.as_deref(), &headers)?;

    let pinned_addrs = verify_resolved_host_ips(&base_url, allow_private_lan).await?;

    let base_trimmed = base_url.as_str().trim_end_matches('/');
    let mut upstream_url = format!("{base_trimmed}/{safe_path}");
    if let Some(q) = raw_query.as_deref().filter(|q| !q.is_empty()) {
        upstream_url.push('?');
        upstream_url.push_str(q);
    }

    // Re-parse final URL and confirm origin did not change
    let parsed_final =
        Url::parse(&upstream_url).map_err(|_| (StatusCode::BAD_REQUEST, "Invalid proxy URL".into()))?;
    if parsed_final.origin() != base_url.origin() {
        return Err((
            StatusCode::FORBIDDEN,
            "Upstream URL origin mismatch".to_string(),
        ));
    }

    let client = build_no_redirect_proxy_client(
        pinned_addrs
            .as_ref()
            .map(|(domain, addrs)| (domain.as_str(), addrs.as_slice())),
    )?;
    let mut upstream_req = client.request(method, parsed_final);

    // Forward Accept (defaulting to application/json for Plex JSON API)
    if let Some(accept) = headers.get(header::ACCEPT) {
        upstream_req = upstream_req.header(header::ACCEPT, accept);
    } else {
        upstream_req = upstream_req.header(header::ACCEPT, "application/json");
    }

    // Forward Range for audio streaming seek support
    if let Some(range) = headers.get(header::RANGE) {
        upstream_req = upstream_req.header(header::RANGE, range);
    }

    // Forward X-Plex-* headers (token + client identity)
    for name in [
        "x-plex-token",
        "x-plex-client-identifier",
        "x-plex-product",
        "x-plex-version",
    ] {
        if let Some(val) = headers.get(name) {
            upstream_req = upstream_req.header(name, val);
        }
    }

    let upstream_res = upstream_req.send().await.map_err(|e| {
        (
            StatusCode::BAD_GATEWAY,
            format!("Upstream Plex request failed: {e}"),
        )
    })?;

    let status = StatusCode::from_u16(upstream_res.status().as_u16())
        .unwrap_or(StatusCode::BAD_GATEWAY);

    let mut resp_builder = Response::builder().status(status);
    let forward_headers: &[HeaderName] = &[
        header::CONTENT_TYPE,
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
        header::ETAG,
        header::CACHE_CONTROL,
    ];
    for h_name in forward_headers {
        if let Some(val) = upstream_res.headers().get(h_name) {
            if let Ok(hv) = HeaderValue::from_bytes(val.as_bytes()) {
                resp_builder = resp_builder.header(h_name, hv);
            }
        }
    }

    let body = Body::from_stream(upstream_res.bytes_stream());
    resp_builder.body(body).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to construct proxy response: {e}"),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{build_router, init_state, jam::JamConfig, CompanionConfig};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn blocks_metadata_and_private_targets_when_unallowlisted() {
        // Cloud metadata IPs & hostnames must ALWAYS be blocked
        assert!(validate_plex_target_url("http://169.254.169.254", false).is_err());
        assert!(validate_plex_target_url("http://169.254.169.254", true).is_err());
        assert!(validate_plex_target_url("http://metadata.google.internal", false).is_err());
        assert!(validate_plex_target_url("http://metadata.google.internal", true).is_err());
        assert!(validate_plex_target_url("http://100.100.100.200", false).is_err());
        assert!(validate_plex_target_url("http://100.100.100.200", true).is_err());
        assert!(validate_plex_target_url("http://[::ffff:169.254.169.254]", true).is_err());
        assert!(validate_plex_target_url("http://[fd00:ec2::254]", true).is_err());

        // Non-HTTP(S) schemes & embedded creds must be blocked
        assert!(validate_plex_target_url("file:///etc/passwd", true).is_err());
        assert!(validate_plex_target_url("gopher://127.0.0.1:6379", true).is_err());
        assert!(validate_plex_target_url("http://user:pass@plex.example.com:32400", false).is_err());

        // Private / loopback blocked when allow_private_lan == false
        assert!(validate_plex_target_url("http://127.0.0.1:32400", false).is_err());
        assert!(validate_plex_target_url("http://localhost:32400", false).is_err());
        assert!(validate_plex_target_url("http://10.0.0.5:32400", false).is_err());
        assert!(validate_plex_target_url("http://192.168.1.50:32400", false).is_err());
        assert!(validate_plex_target_url("http://172.16.0.10:32400", false).is_err());
        assert!(validate_plex_target_url("http://[::1]:32400", false).is_err());

        // Private LAN allowed ONLY when explicitly allowlisted via PLEX_URL (allow_private_lan == true)
        assert!(validate_plex_target_url("http://192.168.1.50:32400", true).is_ok());
        assert!(validate_plex_target_url("http://127.0.0.1:32400", true).is_ok());

        // Public HTTPS Plex server allowed in both modes
        assert!(validate_plex_target_url("https://plex.example.com:32400", false).is_ok());
    }

    #[test]
    fn rejects_path_traversal_and_scheme_injection() {
        assert!(validate_proxy_path("library/sections").is_ok());
        assert!(validate_proxy_path("/library/metadata/42/children").is_ok());
        assert!(validate_proxy_path("").is_err());
        assert!(validate_proxy_path("../etc/passwd").is_err());
        assert!(validate_proxy_path("library/../../secret").is_err());
        assert!(validate_proxy_path("http://169.254.169.254/latest").is_err());
        assert!(validate_proxy_path("user@evil.com/path").is_err());
    }

    async fn spawn_mock_plex_server() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                if let Ok((mut stream, _)) = listener.accept().await {
                    tokio::spawn(async move {
                        let mut buf = [0u8; 4096];
                        let n = stream.read(&mut buf).await.unwrap_or(0);
                        let req_text = String::from_utf8_lossy(&buf[..n]);
                        let has_token = req_text
                            .to_ascii_lowercase()
                            .contains("x-plex-token: secret-plex-token");
                        let body = if has_token {
                            r#"{"MediaContainer":{"machineIdentifier":"mock-plex-123","version":"1.40.0"}}"#
                        } else {
                            r#"{"error":"missing token"}"#
                        };
                        let status = if has_token { "200 OK" } else { "401 Unauthorized" };
                        let resp = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    });
                }
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn proxy_plex_forwards_token_to_allowlisted_plex_url_and_blocks_ssrf() {
        let mock_plex = spawn_mock_plex_server().await;
        let tmp = tempfile::tempdir().unwrap();
        let music_dir = tmp.path().join("music");
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::create_dir_all(&data_dir).unwrap();

        let cfg = CompanionConfig {
            bind_addr: "127.0.0.1:0".to_string(),
            navidrome_url: "http://127.0.0.1:4533".to_string(),
            audiomuse_url: "http://127.0.0.1:8000".to_string(),
            music_dir,
            data_dir,
            allowed_users: None,
            public_url: None,
            max_concurrent_ingests: 1,
            jam: JamConfig::default(),
        };

        let mut state = init_state(cfg).await.unwrap();
        state.plex_url = Some(mock_plex.clone());

        // 0. H3: Unauthenticated request MUST be rejected with 401 even when PLEX_URL is set.
        let unauth_app = build_router(state.clone());
        let unauth_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let unauth_addr = unauth_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(unauth_listener, unauth_app).await;
        });
        let client = Client::new();
        let unauth_resp = client
            .get(format!("http://{unauth_addr}/api/v1/proxy/plex/identity"))
            .header("X-Plex-Token", "secret-plex-token")
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_resp.status(), reqwest::StatusCode::UNAUTHORIZED);

        // Authenticated / local GCI mode: allowlisted PLEX_URL works and mismatched target is 403.
        state.auth = state.auth.with_local_gci_mode(true);
        let app = build_router(state);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base = format!("http://{addr}");

        // 1. Valid request to allowlisted PLEX_URL forwards X-Plex-Token and returns 200
        let ok_resp = client
            .get(format!("{base}/api/v1/proxy/plex/identity"))
            .header("X-Plex-Token", "secret-plex-token")
            .send()
            .await
            .unwrap();
        assert_eq!(ok_resp.status(), reqwest::StatusCode::OK);
        let body: serde_json::Value = ok_resp.json().await.unwrap();
        assert_eq!(
            body["MediaContainer"]["machineIdentifier"],
            "mock-plex-123"
        );

        // 2. Mismatched X-Plex-Target when PLEX_URL is set -> 403 Forbidden
        let ssrf_resp = client
            .get(format!("{base}/api/v1/proxy/plex/identity"))
            .header("X-Plex-Token", "secret-plex-token")
            .header("X-Plex-Target", "http://169.254.169.254")
            .send()
            .await
            .unwrap();
        assert_eq!(ssrf_resp.status(), reqwest::StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn proxy_plex_blocks_private_ip_without_plex_url_allowlist() {
        let mock_plex = spawn_mock_plex_server().await;
        let tmp = tempfile::tempdir().unwrap();
        let music_dir = tmp.path().join("music");
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::create_dir_all(&data_dir).unwrap();

        let cfg = CompanionConfig {
            bind_addr: "127.0.0.1:0".to_string(),
            navidrome_url: "http://127.0.0.1:4533".to_string(),
            audiomuse_url: "http://127.0.0.1:8000".to_string(),
            music_dir,
            data_dir,
            allowed_users: None,
            public_url: None,
            max_concurrent_ingests: 1,
            jam: JamConfig::default(),
        };

        let mut state = init_state(cfg).await.unwrap();
        state.plex_url = None;

        let app = build_router(state.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = Client::new();
        let base = format!("http://{addr}");

        // Without PLEX_URL env var and without Navidrome auth, proxy_plex must reject (401)
        let unauth_resp = client
            .get(format!("{base}/api/v1/proxy/plex/identity"))
            .header("X-Plex-Target", "https://plex.example.com:32400")
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_resp.status(), reqwest::StatusCode::UNAUTHORIZED);

        // In loopback GCI mode (or authenticated), SSRF & missing-header checks still enforce 403/400
        let mut gci_state = state;
        gci_state.auth = gci_state.auth.with_local_gci_mode(true);
        let gci_app = build_router(gci_state);
        let gci_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let gci_addr = gci_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(gci_listener, gci_app).await;
        });
        let gci_base = format!("http://{gci_addr}");

        // Without PLEX_URL env var, loopback target via X-Plex-Target must be rejected (403)
        let resp = client
            .get(format!("{gci_base}/api/v1/proxy/plex/identity"))
            .header("X-Plex-Target", &mock_plex)
            .header("X-Plex-Token", "secret-plex-token")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::FORBIDDEN);

        // Missing both PLEX_URL and X-Plex-Target -> 400 Bad Request
        let missing = client
            .get(format!("{gci_base}/api/v1/proxy/plex/identity"))
            .send()
            .await
            .unwrap();
        assert_eq!(missing.status(), reqwest::StatusCode::BAD_REQUEST);
    }
}
