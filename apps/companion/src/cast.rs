use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket as StdUdpSocket};
use std::path::Path;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::{
    body::Body,
    extract::{Path as AxumPath, State},
    http::{header, HeaderMap, Method, StatusCode},
    response::Response,
    Json,
};
use chrono::Utc;
use emify_core::{NavidromeClient, NavidromeCredentials};
use emify_protocol::{
    CastAction, CastDiagnostics, CastProtocol, CastTarget, CastTargetStatus,
};
use mdns_sd::{ServiceDaemon, ServiceEvent};
use prost::Message as ProstMessage;
use reqwest::Client;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, Error as RustlsError, SignatureScheme,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use socket2::{Domain, Protocol, Socket, Type};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpStream, UdpSocket};
use tokio::sync::RwLock;
use tokio_rustls::TlsConnector;
use tracing::debug;
use url::Url;
use uuid::Uuid;

use crate::AppState;

const SSDP_ADDR: &str = "239.255.255.250:1900";
const MAX_MEDIA_TOKENS: usize = 1000;
const MEDIA_TOKEN_TTL: Duration = Duration::from_secs(6 * 3600);
const MAX_CAST_FRAME_BYTES: usize = 1024 * 1024;

#[derive(Clone, PartialEq, prost::Message)]
pub struct CastMessage {
    #[prost(enumeration = "cast_message::ProtocolVersion", required, tag = "1")]
    pub protocol_version: i32,
    #[prost(string, required, tag = "2")]
    pub source_id: String,
    #[prost(string, required, tag = "3")]
    pub destination_id: String,
    #[prost(string, required, tag = "4")]
    pub namespace: String,
    #[prost(enumeration = "cast_message::PayloadType", required, tag = "5")]
    pub payload_type: i32,
    #[prost(string, optional, tag = "6")]
    pub payload_utf8: Option<String>,
    #[prost(bytes = "vec", optional, tag = "7")]
    pub payload_binary: Option<Vec<u8>>,
}

pub mod cast_message {
    #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, prost::Enumeration)]
    #[repr(i32)]
    pub enum ProtocolVersion {
        Castv210 = 0,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, prost::Enumeration)]
    #[repr(i32)]
    pub enum PayloadType {
        String = 0,
        Binary = 1,
    }
}

static CAST_TOFU_PINS: OnceLock<Mutex<HashMap<String, [u8; 32]>>> = OnceLock::new();
const MAX_CAST_TOFU_PINS: usize = 256;

#[derive(Debug)]
struct CastCertVerifier;

impl ServerCertVerifier for CastCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        // TOFU (Trust-On-First-Use) SHA-256 leaf certificate pinning per Chromecast host
        let host_key = server_name.to_str().into_owned();
        let digest: [u8; 32] = Sha256::digest(end_entity.as_ref()).into();
        let pins = CAST_TOFU_PINS.get_or_init(|| Mutex::new(HashMap::new()));
        if let Ok(mut map) = pins.lock() {
            if let Some(expected) = map.get(&host_key) {
                if expected != &digest {
                    return Err(RustlsError::InvalidCertificate(
                        CertificateError::BadSignature,
                    ));
                }
            } else {
                if map.len() >= MAX_CAST_TOFU_PINS {
                    map.clear();
                }
                map.insert(host_key, digest);
            }
        }
        Ok(ServerCertVerified::assertion())
    }

    #[allow(deprecated)]
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &rustls::crypto::ring::default_provider().signature_verification_algorithms,
        )
    }

    #[allow(deprecated)]
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &rustls::crypto::ring::default_provider().signature_verification_algorithms,
        )
    }

    #[allow(deprecated)]
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        rustls::crypto::ring::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CastMediaKind {
    Audio,
    Cover,
}

#[derive(Debug, Clone)]
struct CastMediaEntry {
    kind: CastMediaKind,
    resource_id: String,
    creds: NavidromeCredentials,
    content_type_hint: Option<String>,
    expires_at: Instant,
}

#[derive(Debug, Clone)]
struct DlnaServiceUrls {
    av_transport_url: Option<String>,
    rendering_control_url: Option<String>,
}

#[derive(Debug, Clone)]
struct CastEndpointRecord {
    target: CastTarget,
    dlna_services: Option<DlnaServiceUrls>,
    transport_id: Option<String>,
    media_session_id: Option<i64>,
}

struct CastState {
    targets: HashMap<String, CastEndpointRecord>,
    diagnostics: CastDiagnostics,
    media_tokens: HashMap<String, CastMediaEntry>,
}

impl Default for CastState {
    fn default() -> Self {
        Self {
            targets: HashMap::new(),
            diagnostics: CastDiagnostics {
                multicast_available: true,
                docker_bridge_suspected: detect_docker_bridge(),
                mdns_enabled: true,
                ssdp_enabled: true,
                last_scan_at: None,
                message: None,
            },
            media_tokens: HashMap::new(),
        }
    }
}

#[derive(Clone)]
pub struct CastManager {
    inner: Arc<RwLock<CastState>>,
    http: Client,
    cast_http: Client,
    stream_http: Client,
    public_url_override: Option<String>,
    bind_port: u16,
    req_seq: Arc<AtomicI32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CastTargetsResponse {
    pub targets: Vec<CastTarget>,
    pub diagnostics: CastDiagnostics,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualCastTargetRequest {
    pub name: Option<String>,
    pub protocol: CastProtocol,
    pub host: String,
    pub port: Option<u16>,
    pub description_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastControlRequest {
    pub target_id: String,
    pub action: CastAction,
    pub track_id: Option<String>,
    pub position_ms: Option<u64>,
    pub volume: Option<u8>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CastControlResponse {
    pub ok: bool,
    pub target: CastTarget,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_url: Option<String>,
}

fn detect_local_lan_ip() -> Option<IpAddr> {
    let sock = StdUdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_loopback() || ip.is_unspecified() {
        None
    } else {
        Some(ip)
    }
}

fn detect_docker_bridge() -> bool {
    let in_docker = Path::new("/.dockerenv").exists();
    if !in_docker {
        return false;
    }
    if let Some(IpAddr::V4(v4)) = detect_local_lan_ip() {
        let o = v4.octets();
        return o[0] == 172 && (16..=31).contains(&o[1]);
    }
    true
}

fn sanitize_host(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 253
        || trimmed.contains("://")
        || trimmed.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, '/' | '\\' | '@' | '?' | '#')
        })
    {
        return Err("Invalid target host".to_string());
    }
    Ok(trimmed.to_string())
}

fn extract_host_without_port(raw_host: &str) -> &str {
    let trimmed = raw_host.trim();
    if let Some(rest) = trimmed.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            return &rest[..end];
        }
        return rest;
    }
    if trimmed.matches(':').count() > 1 {
        return trimmed;
    }
    trimmed.split(':').next().unwrap_or(trimmed)
}

fn normalize_cast_host(raw: &str) -> String {
    extract_host_without_port(raw)
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

fn allow_loopback_cast_for_tests() -> bool {
    std::env::var("EMIFY_ALLOW_LOOPBACK_CAST").as_deref() == Ok("1")
}

fn is_forbidden_cast_ip(ip: IpAddr) -> bool {
    let allow_loopback = allow_loopback_cast_for_tests();
    match ip {
        IpAddr::V4(v4) => {
            (!allow_loopback && v4.is_loopback())
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.octets()[0] == 0
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_forbidden_cast_ip(IpAddr::V4(mapped));
            }
            let seg0 = v6.segments()[0];
            (!allow_loopback && v6.is_loopback())
                || v6.is_multicast()
                || v6.is_unspecified()
                || (seg0 & 0xffc0) == 0xfe80 // link-local fe80::/10
        }
    }
}

fn validate_cast_host(raw_host: &str) -> Result<(), String> {
    let norm = normalize_cast_host(raw_host);
    if norm.is_empty() {
        return Err("Invalid target host".to_string());
    }
    let allow_loopback = allow_loopback_cast_for_tests();
    if (!allow_loopback && (norm == "localhost" || norm.ends_with(".localhost")))
        || norm == "metadata.google.internal"
        || norm.ends_with(".internal")
        || norm.ends_with(".arpa")
    {
        return Err(format!("Host '{norm}' is not permitted for casting"));
    }
    if let Ok(ip) = norm.parse::<IpAddr>() {
        if is_forbidden_cast_ip(ip) {
            return Err(format!("IP address '{ip}' is not permitted for casting"));
        }
        return Ok(());
    }
    // Normalize non-canonical IPv4 forms (e.g. 127.1, 0x7f000001, 0xa9fea9fe, 2130706433)
    // via url::Host::parse so reqwest/url cannot canonicalize them into forbidden IPs.
    match url::Host::parse(&norm) {
        Ok(url::Host::Ipv4(v4)) => {
            let ip = IpAddr::V4(v4);
            if is_forbidden_cast_ip(ip) {
                return Err(format!("IP address '{ip}' is not permitted for casting"));
            }
        }
        Ok(url::Host::Ipv6(v6)) => {
            let ip = IpAddr::V6(v6);
            if is_forbidden_cast_ip(ip) {
                return Err(format!("IP address '{ip}' is not permitted for casting"));
            }
        }
        Ok(url::Host::Domain(dom)) => {
            let dom_norm = dom.trim_end_matches('.').to_ascii_lowercase();
            if (!allow_loopback && (dom_norm == "localhost" || dom_norm.ends_with(".localhost")))
                || dom_norm == "metadata.google.internal"
                || dom_norm.ends_with(".internal")
                || dom_norm.ends_with(".arpa")
            {
                return Err(format!("Host '{dom_norm}' is not permitted for casting"));
            }
        }
        Err(_) => {
            return Err(format!("Invalid target host '{norm}'"));
        }
    }
    Ok(())
}

fn validate_resolved_ips(host: &str, addrs: &[SocketAddr]) -> Result<(), String> {
    if addrs.is_empty() {
        return Err(format!("Cast host '{host}' resolved to no addresses"));
    }
    for addr in addrs {
        if is_forbidden_cast_ip(addr.ip()) {
            return Err(format!(
                "Cast host '{host}' resolved to forbidden IP '{}'",
                addr.ip()
            ));
        }
    }
    Ok(())
}

async fn resolve_and_validate_cast_host(host: &str, port: u16) -> Result<Vec<SocketAddr>, String> {
    validate_cast_host(host)?;
    let norm = normalize_cast_host(host);
    if let Ok(ip) = norm.parse::<IpAddr>() {
        let addrs = vec![SocketAddr::new(ip, port)];
        validate_resolved_ips(&norm, &addrs)?;
        return Ok(addrs);
    }
    if let Ok(url::Host::Ipv4(v4)) = url::Host::parse(&norm) {
        let addrs = vec![SocketAddr::new(IpAddr::V4(v4), port)];
        validate_resolved_ips(&norm, &addrs)?;
        return Ok(addrs);
    }
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((norm.as_str(), port))
        .await
        .map_err(|e| format!("Failed to resolve cast host '{norm}': {e}"))?
        .collect();
    validate_resolved_ips(&norm, &addrs)?;
    Ok(addrs)
}

const MAX_CAST_XML_BYTES: usize = 256 * 1024;

async fn read_bounded_text(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<String, String> {
    if let Some(len) = resp.content_length() {
        if len > max_bytes as u64 {
            return Err(format!("Cast response exceeds {max_bytes} bytes limit"));
        }
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Failed reading cast response: {e}"))?
    {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!("Cast response exceeds {max_bytes} bytes limit"));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn build_pinned_cast_client(
    url: &Url,
    addrs: &[SocketAddr],
    timeout: Duration,
) -> Result<Client, String> {
    let mut builder = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(4))
        .timeout(timeout);
    if let Some(url::Host::Domain(domain)) = url.host() {
        builder = builder.resolve_to_addrs(domain, addrs);
    }
    builder
        .build()
        .map_err(|e| format!("Failed to build pinned cast HTTP client: {e}"))
}

async fn validate_cast_url_dns(raw: &str) -> Result<(Url, Vec<SocketAddr>), String> {
    let parsed = validate_cast_url(raw)?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "Cast URL must contain a host".to_string())?;
    let port = parsed.port_or_known_default().unwrap_or(80);
    let addrs = resolve_and_validate_cast_host(host, port).await?;
    Ok((parsed, addrs))
}

fn validate_cast_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("Invalid cast URL".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid cast URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => {
            return Err(format!(
                "Unsupported cast URL scheme '{other}'; only http/https allowed"
            ))
        }
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Cast URL must not contain userinfo credentials".to_string());
    }
    let host_str = parsed
        .host_str()
        .ok_or_else(|| "Cast URL must contain a host".to_string())?;
    validate_cast_host(host_str)?;
    Ok(parsed)
}

fn same_cast_origin(url: &Url, expected_host: &str, expected_port: u16) -> bool {
    let Some(cand_host) = url.host_str() else {
        return false;
    };
    let cand_norm = normalize_cast_host(cand_host);
    let exp_norm = normalize_cast_host(expected_host);
    let cand_port = url.port_or_known_default().unwrap_or(80);
    cand_norm == exp_norm && cand_port == expected_port
}

fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(c),
        }
    }
    out
}

fn format_hms(ms: u64) -> String {
    let total_secs = ms / 1000;
    let h = total_secs / 3600;
    let m = (total_secs % 3600) / 60;
    let s = total_secs % 60;
    format!("{h:02}:{m:02}:{s:02}")
}

fn resolve_and_validate_url_against(
    base: &Url,
    rel: &str,
    expected_host: &str,
    expected_port: u16,
) -> Result<String, String> {
    let resolved = if rel.contains("://") {
        validate_cast_url(rel)?
    } else {
        let joined = base
            .join(rel)
            .map_err(|e| format!("Invalid DLNA controlURL '{rel}': {e}"))?;
        validate_cast_url(joined.as_str())?
    };
    if !same_cast_origin(&resolved, expected_host, expected_port) {
        return Err(format!(
            "DLNA controlURL '{resolved}' does not match target origin {expected_host}:{expected_port}"
        ));
    }
    Ok(resolved.into())
}

fn is_sonos_xml(
    device_type: Option<&str>,
    manufacturer: Option<&str>,
    model: Option<&str>,
    room_name: Option<&str>,
    origin_port: u16,
    location_url: &str,
) -> bool {
    if device_type.is_some_and(|s| s.to_ascii_lowercase().contains("zoneplayer")) {
        return true;
    }
    if manufacturer.is_some_and(|s| s.to_ascii_lowercase().contains("sonos")) {
        return true;
    }
    if model.is_some_and(|s| s.to_ascii_lowercase().contains("sonos")) {
        return true;
    }
    origin_port == 1400
        && (room_name.is_some()
            || location_url
                .to_ascii_lowercase()
                .contains("/xml/device_description.xml"))
}

fn parse_dlna_description(xml_text: &str, location_url: &str) -> Result<(CastTarget, DlnaServiceUrls), String> {
    let doc = roxmltree::Document::parse(xml_text).map_err(|e| format!("Invalid DLNA XML: {e}"))?;
    let origin_loc = validate_cast_url(location_url)?;
    let origin_host = origin_loc
        .host_str()
        .ok_or_else(|| "Missing host in DLNA location URL".to_string())?
        .to_string();
    let origin_port = origin_loc.port_or_known_default().unwrap_or(80);

    let base_tag = doc
        .descendants()
        .find(|n| n.has_tag_name("URLBase"))
        .and_then(|n| n.text())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let parsed_loc = if let Some(raw_base) = base_tag {
        let validated_base = validate_cast_url(raw_base)?;
        if !same_cast_origin(&validated_base, &origin_host, origin_port) {
            return Err(format!(
                "DLNA URLBase '{validated_base}' does not match target origin {origin_host}:{origin_port}"
            ));
        }
        validated_base
    } else {
        origin_loc.clone()
    };

    let device_type = doc
        .descendants()
        .find(|n| n.has_tag_name("deviceType"))
        .and_then(|n| n.text())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let manufacturer = doc
        .descendants()
        .find(|n| n.has_tag_name("manufacturer"))
        .and_then(|n| n.text())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let room_name = doc
        .descendants()
        .find(|n| n.has_tag_name("roomName"))
        .and_then(|n| n.text())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let friendly_name = doc
        .descendants()
        .find(|n| n.has_tag_name("friendlyName"))
        .and_then(|n| n.text())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let model = doc
        .descendants()
        .find(|n| n.has_tag_name("modelName"))
        .and_then(|n| n.text())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let udn = doc
        .descendants()
        .find(|n| n.has_tag_name("UDN"))
        .and_then(|n| n.text())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| location_url.to_string());

    let is_sonos = is_sonos_xml(
        device_type,
        manufacturer,
        model.as_deref(),
        room_name.as_deref(),
        origin_port,
        location_url,
    );

    let mut av_transport_url = None;
    let mut rendering_control_url = None;

    for svc in doc.descendants().filter(|n| n.has_tag_name("service")) {
        let svc_type = svc
            .children()
            .find(|c| c.has_tag_name("serviceType"))
            .and_then(|c| c.text())
            .unwrap_or("");
        let ctrl_url = svc
            .children()
            .find(|c| c.has_tag_name("controlURL"))
            .and_then(|c| c.text())
            .map(str::trim)
            .unwrap_or("");

        if ctrl_url.is_empty() {
            continue;
        }
        if svc_type.contains("AVTransport") && av_transport_url.is_none() {
            av_transport_url = Some(resolve_and_validate_url_against(
                &parsed_loc,
                ctrl_url,
                &origin_host,
                origin_port,
            )?);
        } else if svc_type.contains("RenderingControl") && rendering_control_url.is_none() {
            rendering_control_url = Some(resolve_and_validate_url_against(
                &parsed_loc,
                ctrl_url,
                &origin_host,
                origin_port,
            )?);
        }
    }

    let safe_id: String = udn
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' })
        .collect();
    let host = origin_host;
    let port = origin_port;

    let (protocol, prefix, display_name) = if is_sonos {
        let name = room_name
            .clone()
            .or(friendly_name)
            .unwrap_or_else(|| "Sonos Speaker".to_string());
        (CastProtocol::Sonos, "sonos", name)
    } else {
        let name = friendly_name.unwrap_or_else(|| "DLNA Renderer".to_string());
        (CastProtocol::Dlna, "dlna", name)
    };

    Ok((
        CastTarget {
            target_id: format!("{prefix}-{}", safe_id.trim_matches('-')),
            name: display_name,
            protocol,
            host,
            port,
            model,
            room_name,
            pairing_required: false,
            is_manual: false,
            status: CastTargetStatus::Available,
            error_message: None,
        },
        DlnaServiceUrls {
            av_transport_url,
            rendering_control_url,
        },
    ))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AirPlayCapabilities {
    pairing_required: bool,
    supports_http_play: bool,
    model: Option<String>,
    features_mask: u64,
}

fn parse_hex_u32(part: &str) -> Option<u32> {
    let trimmed = part.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        u32::from_str_radix(hex, 16).ok()
    } else {
        u32::from_str_radix(trimmed, 16)
            .ok()
            .or_else(|| trimmed.parse::<u32>().ok())
    }
}

/// Parses an AirPlay TXT `features` / `ft` bitmask such as `"0x5A7FFFF7,0x1E"` or `"0x100029FF"`.
fn parse_airplay_features_mask(raw: &str) -> u64 {
    let mut parts = raw.split(',');
    let low = parts.next().and_then(parse_hex_u32).unwrap_or(0) as u64;
    let high = parts.next().and_then(parse_hex_u32).unwrap_or(0) as u64;
    (high << 32) | low
}

/// Evaluates AirPlay TXT metadata (`features`/`ft`, `pk`, `am`/`model`, `flags`/`sf`, `pw`)
/// to distinguish HAP/FairPlay-locked AirPlay 2 devices from open AirPlay HTTP `/play` receivers.
fn evaluate_airplay_txt(
    txt: &HashMap<String, String>,
    is_raop_only: bool,
) -> AirPlayCapabilities {
    let features_raw = txt
        .get("features")
        .or_else(|| txt.get("ft"))
        .map(String::as_str)
        .unwrap_or("");
    let features_mask = parse_airplay_features_mask(features_raw);

    let has_pk = txt
        .get("pk")
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);

    let pw_required = txt
        .get("pw")
        .map(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes"))
        .unwrap_or(false);

    let status_flags = txt
        .get("flags")
        .or_else(|| txt.get("sf"))
        .and_then(|s| parse_hex_u32(s))
        .unwrap_or(0);
    // 0x80 = password required, 0x200 = PIN required, 0x20000 = HomeKit pairing required
    let flags_require_pairing = (status_flags & (0x80 | 0x200 | 0x20000)) != 0;

    // Bit 14: FairPlay / MFi; Bit 46: HomeKit HAP access control; Bit 48: HAP transient pairing
    let fairplay_bit = (features_mask & (1u64 << 14)) != 0;
    let hk_pairing_bit = (features_mask & (1u64 << 46)) != 0;
    let transient_pairing_bit = (features_mask & (1u64 << 48)) != 0;

    let pairing_required = is_raop_only
        || has_pk
        || pw_required
        || flags_require_pairing
        || fairplay_bit
        || hk_pairing_bit
        || transient_pairing_bit;

    let model = txt
        .get("model")
        .or_else(|| txt.get("am"))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    AirPlayCapabilities {
        pairing_required,
        supports_http_play: !is_raop_only && !pairing_required,
        model,
        features_mask,
    }
}

fn parse_raop_friendly_name(fullname: &str) -> String {
    let instance = fullname.split('.').next().unwrap_or(fullname).trim();
    if let Some((_, after_at)) = instance.split_once('@') {
        let trimmed = after_at.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if instance.is_empty() {
        "AirPlay Speaker".to_string()
    } else {
        instance.to_string()
    }
}

fn build_didl_lite(
    protocol: CastProtocol,
    url: &str,
    cover_url: Option<&str>,
    mime_type: &str,
    title: &str,
    artist: &str,
    album: &str,
) -> String {
    let art_tag = cover_url
        .map(|u| format!("<upnp:albumArtURI>{}</upnp:albumArtURI>", xml_escape(u)))
        .unwrap_or_default();

    if protocol == CastProtocol::Sonos {
        format!(
            r#"<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"><item id="0" parentID="0" restricted="true"><dc:title>{}</dc:title><dc:creator>{}</dc:creator><upnp:artist>{}</upnp:artist><upnp:album>{}</upnp:album>{art_tag}<upnp:class>object.item.audioItem.musicTrack</upnp:class><res protocolInfo="http-get:*:{}:*">{}</res></item></DIDL-Lite>"#,
            xml_escape(title),
            xml_escape(artist),
            xml_escape(artist),
            xml_escape(album),
            xml_escape(mime_type),
            xml_escape(url)
        )
    } else {
        format!(
            r#"<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/"><item id="0" parentID="-1" restricted="1"><dc:title>{}</dc:title><dc:creator>{}</dc:creator><upnp:artist>{}</upnp:artist><upnp:album>{}</upnp:album>{art_tag}<upnp:class>object.item.audioItem.musicTrack</upnp:class><res protocolInfo="http-get:*:{}:DLNA.ORG_OP=01;DLNA.ORG_CI=0">{}</res></item></DIDL-Lite>"#,
            xml_escape(title),
            xml_escape(artist),
            xml_escape(artist),
            xml_escape(album),
            xml_escape(mime_type),
            xml_escape(url)
        )
    }
}

fn build_no_redirect_cast_client() -> Client {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(10))
        .build()
        .expect("failed to build no-redirect cast HTTP client")
}

impl CastManager {
    pub fn new(
        http: Client,
        stream_http: Client,
        public_url_override: Option<String>,
        bind_port: u16,
    ) -> Self {
        Self {
            inner: Arc::new(RwLock::new(CastState::default())),
            http,
            cast_http: build_no_redirect_cast_client(),
            stream_http,
            public_url_override: public_url_override
                .map(|s| s.trim().trim_end_matches('/').to_string())
                .filter(|s| !s.is_empty()),
            bind_port,
            req_seq: Arc::new(AtomicI32::new(1)),
        }
    }

    fn next_req_id(&self) -> i32 {
        self.req_seq.fetch_add(1, Ordering::Relaxed)
    }

    pub async fn has_target(&self, target_id: &str) -> bool {
        self.inner.read().await.targets.contains_key(target_id)
    }

    pub async fn target_status(&self, target_id: &str) -> Option<CastTargetStatus> {
        self.inner
            .read()
            .await
            .targets
            .get(target_id)
            .map(|r| r.target.status)
    }

    pub async fn list_snapshot(&self) -> CastTargetsResponse {
        let guard = self.inner.read().await;
        let mut targets: Vec<CastTarget> = guard.targets.values().map(|r| r.target.clone()).collect();
        targets.sort_by(|a, b| a.name.cmp(&b.name));
        CastTargetsResponse {
            targets,
            diagnostics: guard.diagnostics.clone(),
        }
    }

    pub fn resolve_advertised_base_url(&self, headers: Option<&HeaderMap>) -> String {
        if let Some(ref explicit) = self.public_url_override {
            return explicit.clone();
        }
        if let Some(hdrs) = headers {
            if let Some(host) = hdrs
                .get(header::HOST)
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let host_only = extract_host_without_port(host);
                let is_non_routable = host_only.is_empty()
                    || host_only.eq_ignore_ascii_case("localhost")
                    || host_only.parse::<IpAddr>().is_ok_and(|ip| {
                        let normalized = match ip {
                            IpAddr::V6(v6) => {
                                v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(IpAddr::V6(v6))
                            }
                            other => other,
                        };
                        normalized.is_loopback() || normalized.is_unspecified()
                    });
                if !is_non_routable {
                    return format!("http://{host}");
                }
            }
        }
        if let Some(lan_ip) = detect_local_lan_ip() {
            return format!("http://{lan_ip}:{}", self.bind_port);
        }
        format!("http://127.0.0.1:{}", self.bind_port)
    }

    pub async fn issue_media_token(
        &self,
        kind: CastMediaKind,
        resource_id: String,
        creds: NavidromeCredentials,
        content_type_hint: Option<String>,
    ) -> String {
        let token = Uuid::new_v4().simple().to_string();
        let now = Instant::now();
        let mut guard = self.inner.write().await;
        guard.media_tokens.retain(|_, v| v.expires_at > now);
        if guard.media_tokens.len() >= MAX_MEDIA_TOKENS {
            let mut entries: Vec<(String, Instant)> = guard
                .media_tokens
                .iter()
                .map(|(k, v)| (k.clone(), v.expires_at))
                .collect();
            entries.sort_by_key(|(_, exp)| *exp);
            let remove_count = guard.media_tokens.len() - MAX_MEDIA_TOKENS + 1;
            for (old_tok, _) in entries.into_iter().take(remove_count) {
                guard.media_tokens.remove(&old_tok);
            }
        }
        guard.media_tokens.insert(
            token.clone(),
            CastMediaEntry {
                kind,
                resource_id,
                creds,
                content_type_hint,
                expires_at: now + MEDIA_TOKEN_TTL,
            },
        );
        token
    }

    pub async fn scan(&self) -> CastTargetsResponse {
        let (mdns_res, ssdp_res) = tokio::join!(self.discover_mdns(), self.discover_ssdp());

        let mut mdns_ok = true;
        let mut ssdp_ok = true;
        let mut err_msgs = Vec::new();
        let mut discovered = Vec::new();

        match mdns_res {
            Ok(items) => discovered.extend(items),
            Err(e) => {
                mdns_ok = false;
                err_msgs.push(format!("mDNS: {e}"));
            }
        }

        match ssdp_res {
            Ok(items) => discovered.extend(items),
            Err(e) => {
                ssdp_ok = false;
                err_msgs.push(format!("SSDP: {e}"));
            }
        }

        let mut guard = self.inner.write().await;
        // Preserve manual targets and merge discovered ones
        guard.targets.retain(|_, rec| rec.target.is_manual);
        for rec in discovered {
            let id = rec.target.target_id.clone();
            guard.targets.entry(id).or_insert(rec);
        }

        let docker_bridge_suspected = detect_docker_bridge();
        let has_discovered = guard.targets.values().any(|r| !r.target.is_manual);
        let multicast_available = mdns_ok && ssdp_ok && (!docker_bridge_suspected || has_discovered);

        let message = if !err_msgs.is_empty() {
            Some(format!(
                "Multicast discovery warning ({}). Add speakers manually via IP/port or use network_mode: host on Linux.",
                err_msgs.join("; ")
            ))
        } else if docker_bridge_suspected && !has_discovered {
            Some(
                "Docker bridge networking blocks LAN mDNS/SSDP multicast discovery. Use 'network_mode: host' on Linux in docker-compose.yml or add targets manually."
                    .to_string(),
            )
        } else {
            None
        };

        guard.diagnostics = CastDiagnostics {
            multicast_available,
            docker_bridge_suspected,
            mdns_enabled: mdns_ok,
            ssdp_enabled: ssdp_ok,
            last_scan_at: Some(Utc::now().timestamp_millis()),
            message,
        };

        let mut targets: Vec<CastTarget> = guard.targets.values().map(|r| r.target.clone()).collect();
        targets.sort_by(|a, b| a.name.cmp(&b.name));
        CastTargetsResponse {
            targets,
            diagnostics: guard.diagnostics.clone(),
        }
    }

    async fn discover_mdns(&self) -> Result<Vec<CastEndpointRecord>, String> {
        tokio::task::spawn_blocking(move || {
            let daemon = ServiceDaemon::new().map_err(|e| e.to_string())?;
            let cast_rx = daemon
                .browse("_googlecast._tcp.local.")
                .map_err(|e| e.to_string())?;
            let airplay_rx = daemon.browse("_airplay._tcp.local.").ok();
            let raop_rx = daemon.browse("_raop._tcp.local.").ok();

            let deadline = Instant::now() + Duration::from_millis(1200);
            let mut found = Vec::new();
            let mut airplay_by_host: HashMap<String, (bool, CastEndpointRecord)> = HashMap::new();

            let extract_txt = |info: &mdns_sd::ServiceInfo| -> HashMap<String, String> {
                let mut map = HashMap::new();
                for key in [
                    "features", "ft", "pk", "am", "model", "flags", "sf", "pw", "deviceid",
                ] {
                    if let Some(val) = info.get_property_val_str(key) {
                        map.insert(key.to_string(), val.to_string());
                    }
                }
                map
            };

            let extract_host = |info: &mdns_sd::ServiceInfo| -> Option<String> {
                info.get_addresses_v4()
                    .into_iter()
                    .next()
                    .map(|ip| ip.to_string())
                    .or_else(|| {
                        info.get_addresses()
                            .into_iter()
                            .next()
                            .map(|ip| ip.to_string())
                    })
                    .filter(|h| validate_cast_host(h).is_ok())
            };

            while Instant::now() < deadline {
                let remaining = deadline.saturating_duration_since(Instant::now());
                let slice = remaining.min(Duration::from_millis(80));
                let mut progressed = false;

                if let Ok(ServiceEvent::ServiceResolved(info)) = cast_rx.recv_timeout(slice) {
                    progressed = true;
                    let id_prop = info
                        .get_property_val_str("id")
                        .map(str::to_string)
                        .unwrap_or_else(|| info.get_fullname().to_string());
                    let friendly = info
                        .get_property_val_str("fn")
                        .map(str::to_string)
                        .unwrap_or_else(|| {
                            info.get_fullname()
                                .split('.')
                                .next()
                                .unwrap_or("Chromecast")
                                .to_string()
                        });
                    let model = info.get_property_val_str("md").map(str::to_string);
                    let port = info.get_port();

                    if let Some(host_str) = extract_host(&info) {
                        let target_id = format!(
                            "cast-{}",
                            id_prop
                                .chars()
                                .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                                .collect::<String>()
                        );
                        found.push(CastEndpointRecord {
                            target: CastTarget {
                                target_id,
                                name: friendly,
                                protocol: CastProtocol::Chromecast,
                                host: host_str,
                                port: if port == 0 { 8009 } else { port },
                                model,
                                room_name: None,
                                pairing_required: false,
                                is_manual: false,
                                status: CastTargetStatus::Available,
                                error_message: None,
                            },
                            dlna_services: None,
                            transport_id: None,
                            media_session_id: None,
                        });
                    }
                }

                if let Some(ref rx) = airplay_rx {
                    while let Ok(ev) = rx.try_recv() {
                        if let ServiceEvent::ServiceResolved(info) = ev {
                            progressed = true;
                            if let Some(host_str) = extract_host(&info) {
                                let txt = extract_txt(&info);
                                let caps = evaluate_airplay_txt(&txt, false);
                                let friendly = info
                                    .get_fullname()
                                    .split('.')
                                    .next()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or("AirPlay Receiver")
                                    .to_string();
                                let id_seed = txt
                                    .get("deviceid")
                                    .cloned()
                                    .unwrap_or_else(|| host_str.clone());
                                let safe_id: String = id_seed
                                    .chars()
                                    .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                                    .collect();
                                let port = if info.get_port() == 0 {
                                    7000
                                } else {
                                    info.get_port()
                                };
                                let rec = CastEndpointRecord {
                                    target: CastTarget {
                                        target_id: format!("airplay-{}", safe_id.trim_matches('-')),
                                        name: friendly,
                                        protocol: CastProtocol::AirPlay,
                                        host: host_str.clone(),
                                        port,
                                        model: caps.model,
                                        room_name: None,
                                        pairing_required: caps.pairing_required,
                                        is_manual: false,
                                        status: CastTargetStatus::Available,
                                        error_message: None,
                                    },
                                    dlna_services: None,
                                    transport_id: None,
                                    media_session_id: None,
                                };
                                // `_airplay._tcp` takes precedence over `_raop._tcp` for the same host
                                airplay_by_host.insert(host_str, (true, rec));
                            }
                        }
                    }
                }

                if let Some(ref rx) = raop_rx {
                    while let Ok(ev) = rx.try_recv() {
                        if let ServiceEvent::ServiceResolved(info) = ev {
                            progressed = true;
                            if let Some(host_str) = extract_host(&info) {
                                let txt = extract_txt(&info);
                                let caps = evaluate_airplay_txt(&txt, true);
                                if let Some((is_airplay, existing)) =
                                    airplay_by_host.get_mut(&host_str)
                                {
                                    if *is_airplay {
                                        // Enrich existing _airplay entry with model/pairing metadata if missing
                                        if existing.target.model.is_none() {
                                            existing.target.model = caps.model;
                                        }
                                        if txt.get("pk").is_some_and(|s| !s.trim().is_empty()) {
                                            existing.target.pairing_required = true;
                                        }
                                        continue;
                                    }
                                }
                                let friendly = parse_raop_friendly_name(info.get_fullname());
                                let safe_id: String = host_str
                                    .chars()
                                    .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                                    .collect();
                                let port = if info.get_port() == 0 {
                                    5000
                                } else {
                                    info.get_port()
                                };
                                let rec = CastEndpointRecord {
                                    target: CastTarget {
                                        target_id: format!("airplay-{}", safe_id.trim_matches('-')),
                                        name: friendly,
                                        protocol: CastProtocol::AirPlay,
                                        host: host_str.clone(),
                                        port,
                                        model: caps.model,
                                        room_name: None,
                                        pairing_required: caps.pairing_required,
                                        is_manual: false,
                                        status: CastTargetStatus::Available,
                                        error_message: None,
                                    },
                                    dlna_services: None,
                                    transport_id: None,
                                    media_session_id: None,
                                };
                                airplay_by_host.insert(host_str, (false, rec));
                            }
                        }
                    }
                }

                if !progressed && Instant::now() >= deadline {
                    break;
                }
            }

            found.extend(airplay_by_host.into_values().map(|(_, rec)| rec));
            let _ = daemon.shutdown();
            Ok(found)
        })
        .await
        .map_err(|e| e.to_string())?
    }

    async fn discover_ssdp(&self) -> Result<Vec<CastEndpointRecord>, String> {
        let sock = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))
            .map_err(|e| format!("UDP socket: {e}"))?;
        sock.set_reuse_address(true).map_err(|e| e.to_string())?;
        sock.set_multicast_ttl_v4(2).map_err(|e| e.to_string())?;
        sock.set_nonblocking(true).map_err(|e| e.to_string())?;
        let bind_addr: SocketAddr = "0.0.0.0:0".parse().unwrap();
        sock.bind(&bind_addr.into()).map_err(|e| e.to_string())?;
        let std_sock: StdUdpSocket = sock.into();
        let udp = UdpSocket::from_std(std_sock).map_err(|e| e.to_string())?;

        let targets = [
            "urn:schemas-upnp-org:device:MediaRenderer:1",
            "urn:schemas-upnp-org:service:AVTransport:1",
            "urn:schemas-upnp-org:device:ZonePlayer:1",
        ];
        let dest: SocketAddr = SSDP_ADDR.parse().unwrap();
        for st in targets {
            let msg = format!(
                "M-SEARCH * HTTP/1.1\r\nHOST: {SSDP_ADDR}\r\nMAN: \"ssdp:discover\"\r\nMX: 1\r\nST: {st}\r\n\r\n"
            );
            udp.send_to(msg.as_bytes(), dest)
                .await
                .map_err(|e| format!("SSDP multicast send: {e}"))?;
        }

        let mut locations = std::collections::HashSet::new();
        let mut buf = [0u8; 4096];
        let deadline = tokio::time::Instant::now() + Duration::from_millis(1200);
        while tokio::time::Instant::now() < deadline {
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(rem, udp.recv_from(&mut buf)).await {
                Ok(Ok((n, _))) => {
                    let text = String::from_utf8_lossy(&buf[..n]);
                    for line in text.lines() {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.trim().eq_ignore_ascii_case("location") {
                                let loc = v.trim();
                                if let Ok(validated) = validate_cast_url(loc) {
                                    locations.insert(validated.to_string());
                                }
                            }
                        }
                    }
                }
                _ => break,
            }
        }

        let mut results = Vec::new();
        for loc in locations {
            let Ok((validated_loc, addrs)) = validate_cast_url_dns(&loc).await else {
                continue;
            };
            let Ok(client) =
                build_pinned_cast_client(&validated_loc, &addrs, Duration::from_secs(3))
            else {
                continue;
            };
            if let Ok(resp) = client.get(validated_loc).send().await {
                if resp.status().is_success() {
                    if let Ok(xml) = read_bounded_text(resp, MAX_CAST_XML_BYTES).await {
                        if let Ok((target, dlna_services)) = parse_dlna_description(&xml, &loc) {
                            results.push(CastEndpointRecord {
                                target,
                                dlna_services: Some(dlna_services),
                                transport_id: None,
                                media_session_id: None,
                            });
                        }
                    }
                }
            }
        }

        Ok(results)
    }

    pub async fn register_manual(&self, req: ManualCastTargetRequest) -> Result<CastTarget, String> {
        let host = sanitize_host(&req.host)?;
        validate_cast_host(&host)?;
        let port = req.port.unwrap_or(match req.protocol {
            CastProtocol::Chromecast => 8009,
            CastProtocol::Dlna | CastProtocol::Sonos => 1400,
            CastProtocol::AirPlay => 7000,
        });

        let default_name = match req.protocol {
            CastProtocol::Chromecast => format!("Chromecast ({host})"),
            CastProtocol::Dlna => format!("DLNA Speaker ({host})"),
            CastProtocol::Sonos => format!("Sonos Speaker ({host})"),
            CastProtocol::AirPlay => format!("AirPlay Receiver ({host})"),
        };
        let mut name = req
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or(default_name);
        let mut model = None;
        let mut room_name = None;
        let pairing_required = false;
        let mut dlna_services = None;
        let mut status = CastTargetStatus::Available;
        let mut error_message = None;

        match req.protocol {
            CastProtocol::Chromecast => {
                let addrs = resolve_and_validate_cast_host(&host, port).await?;
                let probe = tokio::time::timeout(
                    Duration::from_secs(2),
                    TcpStream::connect(addrs.as_slice()),
                )
                .await;
                if !matches!(probe, Ok(Ok(_))) {
                    debug!("Manual Chromecast {host}:{port} not currently reachable during probe");
                }
            }
            CastProtocol::AirPlay => {
                let probe_url = format!("http://{host}:{port}/server-info");
                let (validated, addrs) = validate_cast_url_dns(&probe_url).await?;
                let client =
                    build_pinned_cast_client(&validated, &addrs, Duration::from_secs(2))?;
                if client.get(validated).send().await.is_err() {
                    debug!("Manual AirPlay {host}:{port} not currently reachable during probe");
                }
            }
            CastProtocol::Dlna | CastProtocol::Sonos => {
                let mut candidate_urls: Vec<Url> = Vec::new();
                let explicit_desc = req.description_url.is_some();
                if let Some(ref desc) = req.description_url {
                    let desc_url = validate_cast_url(desc)?;
                    if !same_cast_origin(&desc_url, &host, port) {
                        return Err(format!(
                            "DLNA descriptionUrl must match target origin {host}:{port}"
                        ));
                    }
                    candidate_urls.push(desc_url);
                } else if req.protocol == CastProtocol::Sonos {
                    candidate_urls.push(validate_cast_url(&format!(
                        "http://{host}:{port}/xml/device_description.xml"
                    ))?);
                    candidate_urls.push(validate_cast_url(&format!(
                        "http://{host}:{port}/description.xml"
                    ))?);
                } else {
                    candidate_urls.push(validate_cast_url(&format!(
                        "http://{host}:{port}/description.xml"
                    ))?);
                    candidate_urls.push(validate_cast_url(&format!(
                        "http://{host}:{port}/dmr/description.xml"
                    ))?);
                    candidate_urls.push(validate_cast_url(&format!(
                        "http://{host}:{port}/DeviceDescription.xml"
                    ))?);
                }

                for url in candidate_urls {
                    let (validated_url, addrs) = validate_cast_url_dns(url.as_str()).await?;
                    let client = build_pinned_cast_client(
                        &validated_url,
                        &addrs,
                        Duration::from_secs(2),
                    )?;
                    if let Ok(resp) = client.get(validated_url.clone()).send().await {
                        if resp.status().is_success() {
                            if let Ok(xml) = read_bounded_text(resp, MAX_CAST_XML_BYTES).await {
                                match parse_dlna_description(&xml, validated_url.as_str()) {
                                    Ok((parsed_t, svcs)) => {
                                        if req.name.as_deref().map(str::trim).unwrap_or("").is_empty() {
                                            name = parsed_t.name;
                                        }
                                        model = parsed_t.model;
                                        room_name = parsed_t.room_name;
                                        dlna_services = Some(svcs);
                                        break;
                                    }
                                    Err(err) if explicit_desc => {
                                        return Err(err);
                                    }
                                    Err(_) => {}
                                }
                            }
                        }
                    }
                }
                if dlna_services.is_none() && explicit_desc {
                    status = CastTargetStatus::Error;
                    error_message =
                        Some("Could not fetch UPnP/DLNA device description XML".to_string());
                }
            }
        }

        let clean_host: String = host
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect();
        let target_id = format!(
            "manual-{}-{}-{}",
            match req.protocol {
                CastProtocol::Chromecast => "cast",
                CastProtocol::Dlna => "dlna",
                CastProtocol::Sonos => "sonos",
                CastProtocol::AirPlay => "airplay",
            },
            clean_host.trim_matches('-'),
            port
        );

        let target = CastTarget {
            target_id: target_id.clone(),
            name,
            protocol: req.protocol,
            host,
            port,
            model,
            room_name,
            pairing_required,
            is_manual: true,
            status,
            error_message,
        };

        let mut guard = self.inner.write().await;
        guard.targets.insert(
            target_id,
            CastEndpointRecord {
                target: target.clone(),
                dlna_services,
                transport_id: None,
                media_session_id: None,
            },
        );

        Ok(target)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn control(
        &self,
        target_id: &str,
        action: CastAction,
        track_id: Option<String>,
        position_ms: Option<u64>,
        volume: Option<u8>,
        creds: &NavidromeCredentials,
        headers: Option<&HeaderMap>,
    ) -> Result<CastControlResponse, String> {
        let record = {
            let guard = self.inner.read().await;
            guard
                .targets
                .get(target_id)
                .cloned()
                .ok_or_else(|| format!("Cast target '{target_id}' not found"))?
        };

        let mut media_token = None;
        let mut media_url = None;
        let mut cover_url = None;

        let base_url = self.resolve_advertised_base_url(headers);
        let mut track_title = "Emify Track".to_string();
        let mut track_artist = "Unknown Artist".to_string();
        let mut track_album = "Emify".to_string();
        let mut mime_type = "audio/mpeg".to_string();

        if action == CastAction::Load {
            let tid = track_id
                .as_deref()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "trackId is required for cast load action".to_string())?;

            let nav = NavidromeClient::with_client(self.http.clone(), creds.clone());
            if let Ok(song) = nav.get_song(tid).await {
                if !song.title.is_empty() {
                    track_title = song.title.clone();
                }
                if let Some(art) = song.artist.clone().filter(|s| !s.is_empty()) {
                    track_artist = art;
                }
                if let Some(alb) = song.album.clone().filter(|s| !s.is_empty()) {
                    track_album = alb;
                }
                mime_type = match song.suffix.as_deref().map(|s| s.to_ascii_lowercase()).as_deref() {
                    Some("flac") => "audio/flac".to_string(),
                    Some("opus") => "audio/ogg".to_string(),
                    Some("ogg") => "audio/ogg".to_string(),
                    Some("m4a") | Some("aac") => "audio/mp4".to_string(),
                    Some("wav") => "audio/wav".to_string(),
                    _ => "audio/mpeg".to_string(),
                };
                if let Some(cov_id) = song.cover_art {
                    let cov_tok = self
                        .issue_media_token(
                            CastMediaKind::Cover,
                            cov_id,
                            creds.clone(),
                            Some("image/jpeg".to_string()),
                        )
                        .await;
                    cover_url = Some(format!("{base_url}/api/v1/cast/media/{cov_tok}"));
                }
            }

            let tok = self
                .issue_media_token(
                    CastMediaKind::Audio,
                    tid.to_string(),
                    creds.clone(),
                    Some(mime_type.clone()),
                )
                .await;
            let lan_url = format!("{base_url}/api/v1/cast/media/{tok}");
            media_token = Some(tok);
            media_url = Some(lan_url);
        }

        let exec_res = match record.target.protocol {
            CastProtocol::Chromecast => {
                self.control_chromecast(
                    &record,
                    action,
                    media_url.as_deref(),
                    cover_url.as_deref(),
                    &mime_type,
                    &track_title,
                    &track_artist,
                    &track_album,
                    position_ms,
                    volume,
                )
                .await
            }
            CastProtocol::Dlna | CastProtocol::Sonos => {
                self.control_dlna(
                    &record,
                    action,
                    media_url.as_deref(),
                    cover_url.as_deref(),
                    &mime_type,
                    &track_title,
                    &track_artist,
                    &track_album,
                    position_ms,
                    volume,
                )
                .await
            }
            CastProtocol::AirPlay => {
                self.control_airplay(
                    &record,
                    action,
                    media_url.as_deref(),
                    position_ms,
                    volume,
                )
                .await
            }
        };

        let mut guard = self.inner.write().await;
        let Some(entry) = guard.targets.get_mut(target_id) else {
            return Err("Cast target disappeared".to_string());
        };

        match exec_res {
            Ok((new_tid, new_msid)) => {
                if new_tid.is_some() {
                    entry.transport_id = new_tid;
                }
                if new_msid.is_some() {
                    entry.media_session_id = new_msid;
                }
                entry.target.error_message = None;
                entry.target.status = match action {
                    CastAction::Load | CastAction::Play => CastTargetStatus::Playing,
                    CastAction::Pause => CastTargetStatus::Paused,
                    CastAction::Stop => CastTargetStatus::Available,
                    CastAction::Seek | CastAction::SetVolume => entry.target.status,
                };
                Ok(CastControlResponse {
                    ok: true,
                    target: entry.target.clone(),
                    media_token,
                    media_url,
                    cover_url,
                })
            }
            Err(e) => {
                entry.target.status = CastTargetStatus::Error;
                entry.target.error_message = Some(e.clone());
                Err(e)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn control_chromecast(
        &self,
        record: &CastEndpointRecord,
        action: CastAction,
        media_url: Option<&str>,
        cover_url: Option<&str>,
        mime_type: &str,
        title: &str,
        artist: &str,
        album: &str,
        position_ms: Option<u64>,
        volume: Option<u8>,
    ) -> Result<(Option<String>, Option<i64>), String> {
        let addrs = resolve_and_validate_cast_host(&record.target.host, record.target.port).await?;
        let addr_label = format!("{}:{}", record.target.host, record.target.port);
        let tcp = tokio::time::timeout(
            Duration::from_secs(4),
            TcpStream::connect(addrs.as_slice()),
        )
        .await
        .map_err(|_| format!("Timed out connecting to Chromecast at {addr_label}"))?
        .map_err(|e| format!("Failed connecting to Chromecast at {addr_label}: {e}"))?;

        #[allow(deprecated)]
        let tls_cfg = ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(CastCertVerifier))
        .with_no_client_auth();

        let connector = TlsConnector::from(Arc::new(tls_cfg));
        let server_name = ServerName::try_from(record.target.host.clone())
            .unwrap_or_else(|_| ServerName::IpAddress(Ipv4Addr::UNSPECIFIED.into()));
        let mut tls = connector
            .connect(server_name, tcp)
            .await
            .map_err(|e| format!("CastV2 TLS handshake failed: {e}"))?;

        send_cast_json(
            &mut tls,
            "receiver-0",
            "urn:x-cast:com.google.cast.tp.connection",
            r#"{"type":"CONNECT"}"#.to_string(),
        )
        .await?;

        if action == CastAction::SetVolume {
            let level = f64::from(volume.unwrap_or(50).min(100)) / 100.0;
            let payload = serde_json::json!({
                "type": "SET_VOLUME",
                "volume": { "level": level },
                "requestId": self.next_req_id(),
            })
            .to_string();
            send_cast_json(&mut tls, "receiver-0", "urn:x-cast:com.google.cast.receiver", payload)
                .await?;
            return Ok((record.transport_id.clone(), record.media_session_id));
        }

        // Reuse cached transportId for non-Load controls; for Load (or uncached), query GET_STATUS first
        // and only send LAUNCH if CC1AD845 is not already running.
        let mut transport_id = if action != CastAction::Load {
            record.transport_id.clone()
        } else {
            None
        };

        if transport_id.is_none() {
            let status_req = serde_json::json!({
                "type": "GET_STATUS",
                "requestId": self.next_req_id(),
            })
            .to_string();
            send_cast_json(
                &mut tls,
                "receiver-0",
                "urn:x-cast:com.google.cast.receiver",
                status_req,
            )
            .await?;

            let status_deadline = Instant::now() + Duration::from_millis(1500);
            while Instant::now() < status_deadline && transport_id.is_none() {
                let rem = status_deadline.saturating_duration_since(Instant::now());
                let Ok(msg) = read_cast_msg_timeout(&mut tls, rem).await else {
                    break;
                };
                if msg.namespace == "urn:x-cast:com.google.cast.tp.heartbeat" {
                    let _ = send_cast_json(
                        &mut tls,
                        "receiver-0",
                        "urn:x-cast:com.google.cast.tp.heartbeat",
                        r#"{"type":"PONG"}"#.to_string(),
                    )
                    .await;
                } else if msg.namespace == "urn:x-cast:com.google.cast.receiver" {
                    if let Some(text) = msg.payload_utf8 {
                        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                            transport_id = extract_cast_transport_id(&val, "CC1AD845");
                            if val.get("type").and_then(|v| v.as_str()) == Some("RECEIVER_STATUS") {
                                break;
                            }
                        }
                    }
                }
            }
        }

        if transport_id.is_none() && action == CastAction::Load {
            let launch_payload = serde_json::json!({
                "type": "LAUNCH",
                "appId": "CC1AD845",
                "requestId": self.next_req_id(),
            })
            .to_string();
            send_cast_json(
                &mut tls,
                "receiver-0",
                "urn:x-cast:com.google.cast.receiver",
                launch_payload,
            )
            .await?;

            let deadline = Instant::now() + Duration::from_secs(4);
            while Instant::now() < deadline && transport_id.is_none() {
                let rem = deadline.saturating_duration_since(Instant::now());
                let Ok(msg) = read_cast_msg_timeout(&mut tls, rem).await else {
                    break;
                };
                if msg.namespace == "urn:x-cast:com.google.cast.tp.heartbeat" {
                    let _ = send_cast_json(
                        &mut tls,
                        "receiver-0",
                        "urn:x-cast:com.google.cast.tp.heartbeat",
                        r#"{"type":"PONG"}"#.to_string(),
                    )
                    .await;
                } else if let Some(text) = msg.payload_utf8 {
                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                        transport_id = extract_cast_transport_id(&val, "CC1AD845");
                    }
                }
            }
        }

        let tid = transport_id.ok_or_else(|| {
            if action == CastAction::Load {
                "Chromecast did not return transportId".to_string()
            } else {
                "No active media receiver session on Chromecast".to_string()
            }
        })?;
        send_cast_json(
            &mut tls,
            &tid,
            "urn:x-cast:com.google.cast.tp.connection",
            r#"{"type":"CONNECT"}"#.to_string(),
        )
        .await?;

        let mut media_session_id = if action == CastAction::Load {
            None
        } else {
            record.media_session_id
        };
        match action {
            CastAction::Load => {
                let url = media_url.ok_or_else(|| "Missing media URL".to_string())?;
                let mut images = Vec::new();
                if let Some(cov) = cover_url {
                    images.push(serde_json::json!({ "url": cov }));
                }
                let payload = serde_json::json!({
                    "type": "LOAD",
                    "requestId": self.next_req_id(),
                    "autoplay": true,
                    "currentTime": position_ms.unwrap_or(0) as f64 / 1000.0,
                    "media": {
                        "contentId": url,
                        "streamType": "BUFFERED",
                        "contentType": mime_type,
                        "metadata": {
                            "metadataType": 3,
                            "title": title,
                            "artist": artist,
                            "albumName": album,
                            "images": images,
                        }
                    }
                })
                .to_string();
                send_cast_json(&mut tls, &tid, "urn:x-cast:com.google.cast.media", payload).await?;

                let load_deadline = Instant::now() + Duration::from_secs(4);
                while Instant::now() < load_deadline && media_session_id.is_none() {
                    let rem = load_deadline.saturating_duration_since(Instant::now());
                    let Ok(resp) = read_cast_msg_timeout(&mut tls, rem).await else {
                        break;
                    };
                    if resp.namespace == "urn:x-cast:com.google.cast.tp.heartbeat" {
                        let _ = send_cast_json(
                            &mut tls,
                            "receiver-0",
                            "urn:x-cast:com.google.cast.tp.heartbeat",
                            r#"{"type":"PONG"}"#.to_string(),
                        )
                        .await;
                    } else if resp.namespace == "urn:x-cast:com.google.cast.media" {
                        if let Some(text) = resp.payload_utf8 {
                            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                                let msg_type = val.get("type").and_then(|v| v.as_str());
                                if matches!(msg_type, Some("LOAD_FAILED") | Some("INVALID_REQUEST")) {
                                    return Err(format!("Cast LOAD failed: {text}"));
                                }
                                if let Some(id) = extract_media_session_id(&val) {
                                    media_session_id = Some(id);
                                }
                            }
                        }
                    }
                }
            }
            CastAction::Play | CastAction::Pause | CastAction::Stop | CastAction::Seek => {
                if media_session_id.is_none() {
                    let media_status_req = serde_json::json!({
                        "type": "GET_STATUS",
                        "requestId": self.next_req_id(),
                    })
                    .to_string();
                    let _ = send_cast_json(
                        &mut tls,
                        &tid,
                        "urn:x-cast:com.google.cast.media",
                        media_status_req,
                    )
                    .await;
                    let deadline = Instant::now() + Duration::from_millis(1200);
                    while Instant::now() < deadline && media_session_id.is_none() {
                        let rem = deadline.saturating_duration_since(Instant::now());
                        let Ok(resp) = read_cast_msg_timeout(&mut tls, rem).await else {
                            break;
                        };
                        if resp.namespace == "urn:x-cast:com.google.cast.tp.heartbeat" {
                            let _ = send_cast_json(
                                &mut tls,
                                "receiver-0",
                                "urn:x-cast:com.google.cast.tp.heartbeat",
                                r#"{"type":"PONG"}"#.to_string(),
                            )
                            .await;
                        } else if resp.namespace == "urn:x-cast:com.google.cast.media" {
                            if let Some(text) = resp.payload_utf8 {
                                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                                    if let Some(id) = extract_media_session_id(&val) {
                                        media_session_id = Some(id);
                                    }
                                    if val.get("type").and_then(|v| v.as_str()) == Some("MEDIA_STATUS") {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }

                let msid = media_session_id.unwrap_or(1);
                let payload = match action {
                    CastAction::Play => serde_json::json!({
                        "type": "PLAY",
                        "requestId": self.next_req_id(),
                        "mediaSessionId": msid,
                    }),
                    CastAction::Pause => serde_json::json!({
                        "type": "PAUSE",
                        "requestId": self.next_req_id(),
                        "mediaSessionId": msid,
                    }),
                    CastAction::Stop => serde_json::json!({
                        "type": "STOP",
                        "requestId": self.next_req_id(),
                        "mediaSessionId": msid,
                    }),
                    CastAction::Seek => serde_json::json!({
                        "type": "SEEK",
                        "requestId": self.next_req_id(),
                        "mediaSessionId": msid,
                        "currentTime": position_ms.unwrap_or(0) as f64 / 1000.0,
                    }),
                    _ => unreachable!(),
                }
                .to_string();
                send_cast_json(&mut tls, &tid, "urn:x-cast:com.google.cast.media", payload).await?;
            }
            CastAction::SetVolume => {}
        }

        Ok((Some(tid), media_session_id))
    }

    #[allow(clippy::too_many_arguments)]
    async fn control_dlna(
        &self,
        record: &CastEndpointRecord,
        action: CastAction,
        media_url: Option<&str>,
        cover_url: Option<&str>,
        mime_type: &str,
        title: &str,
        artist: &str,
        album: &str,
        position_ms: Option<u64>,
        volume: Option<u8>,
    ) -> Result<(Option<String>, Option<i64>), String> {
        let svcs = record.dlna_services.as_ref();
        let default_av = format!(
            "http://{}:{}/MediaRenderer/AVTransport/Control",
            record.target.host, record.target.port
        );
        let default_rc = format!(
            "http://{}:{}/MediaRenderer/RenderingControl/Control",
            record.target.host, record.target.port
        );
        let av_url = svcs
            .and_then(|s| s.av_transport_url.as_deref())
            .unwrap_or(&default_av);
        let rc_url = svcs
            .and_then(|s| s.rendering_control_url.as_deref())
            .unwrap_or(&default_rc);

        let expected_host = &record.target.host;
        let expected_port = record.target.port;

        match action {
            CastAction::Load => {
                let url = media_url.ok_or_else(|| "Missing media URL".to_string())?;
                let didl = build_didl_lite(
                    record.target.protocol,
                    url,
                    cover_url,
                    mime_type,
                    title,
                    artist,
                    album,
                );
                let set_body = format!(
                    "<u:SetAVTransportURI xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\"><InstanceID>0</InstanceID><CurrentURI>{}</CurrentURI><CurrentURIMetaData>{}</CurrentURIMetaData></u:SetAVTransportURI>",
                    xml_escape(url),
                    xml_escape(&didl)
                );
                self.soap_call(
                    av_url,
                    expected_host,
                    expected_port,
                    "urn:schemas-upnp-org:service:AVTransport:1",
                    "SetAVTransportURI",
                    &set_body,
                )
                .await?;

                let play_body = "<u:Play xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\"><InstanceID>0</InstanceID><Speed>1</Speed></u:Play>";
                self.soap_call(
                    av_url,
                    expected_host,
                    expected_port,
                    "urn:schemas-upnp-org:service:AVTransport:1",
                    "Play",
                    play_body,
                )
                .await?;
            }
            CastAction::Play => {
                let body = "<u:Play xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\"><InstanceID>0</InstanceID><Speed>1</Speed></u:Play>";
                self.soap_call(
                    av_url,
                    expected_host,
                    expected_port,
                    "urn:schemas-upnp-org:service:AVTransport:1",
                    "Play",
                    body,
                )
                .await?;
            }
            CastAction::Pause => {
                let body = "<u:Pause xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\"><InstanceID>0</InstanceID></u:Pause>";
                self.soap_call(
                    av_url,
                    expected_host,
                    expected_port,
                    "urn:schemas-upnp-org:service:AVTransport:1",
                    "Pause",
                    body,
                )
                .await?;
            }
            CastAction::Stop => {
                let body = "<u:Stop xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\"><InstanceID>0</InstanceID></u:Stop>";
                self.soap_call(
                    av_url,
                    expected_host,
                    expected_port,
                    "urn:schemas-upnp-org:service:AVTransport:1",
                    "Stop",
                    body,
                )
                .await?;
            }
            CastAction::Seek => {
                let target_hms = format_hms(position_ms.unwrap_or(0));
                let body = format!(
                    "<u:Seek xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\"><InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>{target_hms}</Target></u:Seek>"
                );
                self.soap_call(
                    av_url,
                    expected_host,
                    expected_port,
                    "urn:schemas-upnp-org:service:AVTransport:1",
                    "Seek",
                    &body,
                )
                .await?;
            }
            CastAction::SetVolume => {
                let vol = volume.unwrap_or(50).min(100);
                let body = format!(
                    "<u:SetVolume xmlns:u=\"urn:schemas-upnp-org:service:RenderingControl:1\"><InstanceID>0</InstanceID><Channel>Master</Channel><DesiredVolume>{vol}</DesiredVolume></u:SetVolume>"
                );
                self.soap_call(
                    rc_url,
                    expected_host,
                    expected_port,
                    "urn:schemas-upnp-org:service:RenderingControl:1",
                    "SetVolume",
                    &body,
                )
                .await?;
            }
        }

        Ok((None, None))
    }

    async fn control_airplay(
        &self,
        record: &CastEndpointRecord,
        action: CastAction,
        media_url: Option<&str>,
        position_ms: Option<u64>,
        volume: Option<u8>,
    ) -> Result<(Option<String>, Option<i64>), String> {
        if record.target.pairing_required {
            return Err(
                "AirPlay 2 device requires Apple HomeKit/FairPlay pairing, which is not supported over direct HTTP casting. Use system AirPlay output or an open AirPlay receiver."
                    .to_string(),
            );
        }

        let expected_host = &record.target.host;
        let expected_port = record.target.port;
        let base = format!("http://{expected_host}:{expected_port}");

        let (endpoint, body_opt, content_type) = match action {
            CastAction::Load => {
                let url = media_url.ok_or_else(|| "Missing media URL".to_string())?;
                let start_pos = position_ms.unwrap_or(0) as f64 / 1000.0;
                let body = format!("Content-Location: {url}\nStart-Position: {start_pos:.3}\n");
                (format!("{base}/play"), Some(body), Some("text/parameters"))
            }
            CastAction::Play => (format!("{base}/rate?value=1.0"), None, None),
            CastAction::Pause => (format!("{base}/rate?value=0.0"), None, None),
            CastAction::Stop => (format!("{base}/stop"), None, None),
            CastAction::Seek => {
                let secs = position_ms.unwrap_or(0) as f64 / 1000.0;
                (format!("{base}/scrub?position={secs:.3}"), None, None)
            }
            CastAction::SetVolume => {
                let level = f64::from(volume.unwrap_or(50).min(100)) / 100.0;
                (format!("{base}/volume?volume={level:.2}"), None, None)
            }
        };

        let (validated_url, addrs) = validate_cast_url_dns(&endpoint).await?;
        if !same_cast_origin(&validated_url, expected_host, expected_port) {
            return Err(format!(
                "AirPlay endpoint '{validated_url}' does not match target origin {expected_host}:{expected_port}"
            ));
        }

        let client = build_pinned_cast_client(&validated_url, &addrs, Duration::from_secs(5))?;
        let mut req = client
            .post(validated_url)
            .header(header::USER_AGENT, "MediaControl/1.0");
        if let Some(ct) = content_type {
            req = req.header(header::CONTENT_TYPE, ct);
        }
        if let Some(body) = body_opt {
            req = req.body(body);
        }

        let resp = req
            .send()
            .await
            .map_err(|e| format!("AirPlay HTTP request failed: {e}"))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!("AirPlay HTTP returned {status}"));
        }

        Ok((None, None))
    }

    async fn soap_call(
        &self,
        control_url: &str,
        expected_host: &str,
        expected_port: u16,
        service_urn: &str,
        action: &str,
        body_xml: &str,
    ) -> Result<String, String> {
        let (validated_url, addrs) = validate_cast_url_dns(control_url).await?;
        if !same_cast_origin(&validated_url, expected_host, expected_port) {
            return Err(format!(
                "DLNA SOAP controlURL '{validated_url}' does not match target origin {expected_host}:{expected_port}"
            ));
        }
        let envelope = format!(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?><s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\"><s:Body>{body_xml}</s:Body></s:Envelope>"
        );
        let client = build_pinned_cast_client(&validated_url, &addrs, Duration::from_secs(5))?;
        let resp = client
            .post(validated_url)
            .header(header::CONTENT_TYPE, "text/xml; charset=\"utf-8\"")
            .header("SOAPACTION", format!("\"{service_urn}#{action}\""))
            .body(envelope)
            .send()
            .await
            .map_err(|e| format!("DLNA SOAP request failed: {e}"))?;

        let status = resp.status();
        if !status.is_success() {
            return Err(format!("DLNA SOAP {action} returned HTTP {status}"));
        }
        let text = read_bounded_text(resp, MAX_CAST_XML_BYTES)
            .await
            .unwrap_or_default();
        Ok(text)
    }

    pub async fn proxy_media(
        &self,
        method: Method,
        token: &str,
        headers: &HeaderMap,
    ) -> Result<Response, (StatusCode, String)> {
        let entry = {
            let guard = self.inner.read().await;
            let item = guard
                .media_tokens
                .get(token)
                .ok_or_else(|| (StatusCode::UNAUTHORIZED, "Invalid cast media token".to_string()))?;
            if item.expires_at <= Instant::now() {
                return Err((StatusCode::UNAUTHORIZED, "Expired cast media token".to_string()));
            }
            item.clone()
        };

        let nav = NavidromeClient::with_client(self.stream_http.clone(), entry.creds);
        let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
        let upstream = match entry.kind {
            CastMediaKind::Audio => nav.stream_response(&entry.resource_id, range).await,
            CastMediaKind::Cover => nav.cover_art_response(&entry.resource_id, Some(600)).await,
        }
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("Upstream Navidrome error: {e}")))?;

        let status = StatusCode::from_u16(upstream.status().as_u16())
            .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let mut builder = Response::builder().status(status);

        let content_type = upstream
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string)
            .or(entry.content_type_hint)
            .unwrap_or_else(|| match entry.kind {
                CastMediaKind::Audio => "audio/mpeg".to_string(),
                CastMediaKind::Cover => "image/jpeg".to_string(),
            });
        builder = builder.header(header::CONTENT_TYPE, content_type);
        builder = builder.header(header::ACCEPT_RANGES, "bytes");
        builder = builder.header("transferMode.dlna.org", "Streaming");
        builder = builder.header(
            "contentFeatures.dlna.org",
            "DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000",
        );

        for hdr_name in [header::CONTENT_LENGTH, header::CONTENT_RANGE, header::ETAG] {
            if let Some(val) = upstream.headers().get(&hdr_name) {
                builder = builder.header(&hdr_name, val);
            }
        }

        let body = if method == Method::HEAD {
            Body::empty()
        } else {
            Body::from_stream(upstream.bytes_stream())
        };

        builder
            .body(body)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
    }
}

async fn send_cast_json<S: AsyncWriteExt + Unpin>(
    stream: &mut S,
    destination_id: &str,
    namespace: &str,
    payload: String,
) -> Result<(), String> {
    let msg = CastMessage {
        protocol_version: cast_message::ProtocolVersion::Castv210 as i32,
        source_id: "sender-0".to_string(),
        destination_id: destination_id.to_string(),
        namespace: namespace.to_string(),
        payload_type: cast_message::PayloadType::String as i32,
        payload_utf8: Some(payload),
        payload_binary: None,
    };
    let encoded = msg.encode_to_vec();
    let len = (encoded.len() as u32).to_be_bytes();
    stream
        .write_all(&len)
        .await
        .map_err(|e| format!("Cast write error: {e}"))?;
    stream
        .write_all(&encoded)
        .await
        .map_err(|e| format!("Cast write error: {e}"))?;
    stream
        .flush()
        .await
        .map_err(|e| format!("Cast flush error: {e}"))?;
    Ok(())
}

async fn read_cast_msg_timeout<S: AsyncReadExt + Unpin>(
    stream: &mut S,
    timeout: Duration,
) -> Result<CastMessage, String> {
    let deadline = Instant::now() + timeout;
    let mut len_buf = [0u8; 4];
    tokio::time::timeout(
        deadline.saturating_duration_since(Instant::now()),
        stream.read_exact(&mut len_buf),
    )
    .await
    .map_err(|_| "Cast read timeout".to_string())?
    .map_err(|e| format!("Cast read error: {e}"))?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > MAX_CAST_FRAME_BYTES {
        return Err(format!("Invalid CastV2 frame size: {len}"));
    }
    let mut buf = vec![0u8; len];
    tokio::time::timeout(
        deadline.saturating_duration_since(Instant::now()),
        stream.read_exact(&mut buf),
    )
    .await
    .map_err(|_| "Cast body read timeout".to_string())?
    .map_err(|e| format!("Cast body read error: {e}"))?;
    CastMessage::decode(&buf[..]).map_err(|e| format!("Cast protobuf decode error: {e}"))
}

fn extract_cast_transport_id(val: &serde_json::Value, app_id: &str) -> Option<String> {
    val.get("status")
        .and_then(|s| s.get("applications"))
        .and_then(|a| a.as_array())?
        .iter()
        .find(|app| app.get("appId").and_then(|v| v.as_str()) == Some(app_id))
        .and_then(|app| app.get("transportId"))
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
}

fn extract_media_session_id(val: &serde_json::Value) -> Option<i64> {
    val.get("status")
        .and_then(|s| s.as_array())
        .and_then(|arr| arr.first())
        .and_then(|m| m.get("mediaSessionId"))
        .and_then(|v| v.as_i64())
}

// --- Axum REST Handlers ---

pub async fn get_cast_targets(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<CastTargetsResponse>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;
    Ok(Json(state.cast.list_snapshot().await))
}

pub async fn scan_cast_targets(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<CastTargetsResponse>, (StatusCode, String)> {
    // M6: Gate LAN cast scanning behind mutating/admin access control.
    state.auth.verify_mutating_access(&headers).await?;
    Ok(Json(state.cast.scan().await))
}

pub async fn add_manual_cast_target(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ManualCastTargetRequest>,
) -> Result<(StatusCode, Json<CastTarget>), (StatusCode, String)> {
    // M6: Gate manual cast target registration behind mutating/admin access control.
    state.auth.verify_mutating_access(&headers).await?;
    let target = state
        .cast
        .register_manual(req)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    Ok((StatusCode::CREATED, Json(target)))
}

pub async fn control_cast_target(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CastControlRequest>,
) -> Result<Json<CastControlResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let resp = state
        .cast
        .control(
            &req.target_id,
            req.action,
            req.track_id,
            req.position_ms,
            req.volume,
            &creds,
            Some(&headers),
        )
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    Ok(Json(resp))
}

pub async fn proxy_cast_media(
    State(state): State<AppState>,
    method: Method,
    AxumPath(token): AxumPath<String>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, String)> {
    state.cast.proxy_media(method, &token, &headers).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_dlna_description_extracts_avtransport_and_rendering() {
        let xml = r#"<?xml version="1.0"?>
        <root xmlns="urn:schemas-upnp-org:device-1-0">
          <device>
            <friendlyName>Studio Speaker</friendlyName>
            <modelName>WiiM Pro</modelName>
            <UDN>uuid:1234-5678</UDN>
            <serviceList>
              <service>
                <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
                <controlURL>/upnp/control/AVTransport1</controlURL>
              </service>
              <service>
                <serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>
                <controlURL>/upnp/control/RenderingControl1</controlURL>
              </service>
            </serviceList>
          </device>
        </root>"#;
        let (target, svcs) =
            parse_dlna_description(xml, "http://192.168.1.55:49152/description.xml").unwrap();
        assert_eq!(target.name, "Studio Speaker");
        assert_eq!(target.protocol, CastProtocol::Dlna);
        assert_eq!(target.host, "192.168.1.55");
        assert_eq!(target.port, 49152);
        assert_eq!(
            svcs.av_transport_url.as_deref(),
            Some("http://192.168.1.55:49152/upnp/control/AVTransport1")
        );
        assert_eq!(
            svcs.rendering_control_url.as_deref(),
            Some("http://192.168.1.55:49152/upnp/control/RenderingControl1")
        );
    }

    #[test]
    fn cast_message_prost_roundtrip() {
        let msg = CastMessage {
            protocol_version: cast_message::ProtocolVersion::Castv210 as i32,
            source_id: "sender-0".into(),
            destination_id: "receiver-0".into(),
            namespace: "urn:x-cast:com.google.cast.tp.connection".into(),
            payload_type: cast_message::PayloadType::String as i32,
            payload_utf8: Some(r#"{"type":"CONNECT"}"#.into()),
            payload_binary: None,
        };
        let bytes = msg.encode_to_vec();
        let decoded = CastMessage::decode(&bytes[..]).unwrap();
        assert_eq!(decoded, msg);
    }

    #[test]
    fn resolve_advertised_base_url_handles_ipv6_host_headers() {
        let mgr = CastManager::new(
            emify_core::shared_http_client(),
            emify_core::shared_http_client(),
            None,
            4534,
        );
        let mk_headers = |val: &str| {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, val.parse().unwrap());
            h
        };

        for loopback in [
            "[::1]:4534",
            "[::1]",
            "[::]:4534",
            "[::ffff:127.0.0.1]:4534",
            "[::ffff:0.0.0.0]:4534",
            "localhost:4534",
            "127.0.0.1:4534",
        ] {
            let resolved = mgr.resolve_advertised_base_url(Some(&mk_headers(loopback)));
            assert!(
                !resolved.contains("[::1]")
                    && !resolved.contains("localhost")
                    && !resolved.contains("[::]")
                    && !resolved.contains("::ffff:127.0.0.1")
                    && !resolved.contains("::ffff:0.0.0.0"),
                "loopback/unspecified host '{loopback}' leaked into '{resolved}'"
            );
        }

        assert_eq!(
            mgr.resolve_advertised_base_url(Some(&mk_headers("[2001:db8::5]:4534"))),
            "http://[2001:db8::5]:4534"
        );
        assert_eq!(
            mgr.resolve_advertised_base_url(Some(&mk_headers("192.168.1.50:4534"))),
            "http://192.168.1.50:4534"
        );
    }

    #[test]
    fn sanitize_host_rejects_injection_characters() {
        for bad in [
            "evil@169.254.169.254",
            "192.168.1.10?foo=bar",
            "192.168.1.10#frag",
            "192.168.1.10 /bad",
            "http://192.168.1.10",
            "",
        ] {
            assert!(sanitize_host(bad).is_err(), "expected Err for '{bad}'");
        }
        assert_eq!(sanitize_host("192.168.1.10").unwrap(), "192.168.1.10");
        assert_eq!(sanitize_host("[fe80::1]").unwrap(), "[fe80::1]");
    }

    #[tokio::test]
    async fn cast_http_client_does_not_follow_redirects() {
        use tokio::net::TcpListener;

        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target_listener.local_addr().unwrap();
        let target_hit = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let target_hit_clone = Arc::clone(&target_hit);
        tokio::spawn(async move {
            if let Ok((mut stream, _)) = target_listener.accept().await {
                target_hit_clone.store(true, Ordering::SeqCst);
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                    .await;
            }
        });

        let redir_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redir_addr = redir_listener.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut stream, _)) = redir_listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://{target_addr}/secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });

        let client = build_no_redirect_cast_client();
        let resp = client
            .get(format!("http://{redir_addr}/description.xml"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::FOUND);
        assert!(
            !target_hit.load(Ordering::SeqCst),
            "no-redirect cast HTTP client must not follow 302 redirects"
        );
    }

    #[test]
    fn parse_sonos_zoneplayer_xml_extracts_room_and_services() {
        let sonos_xml = r#"<?xml version="1.0" encoding="utf-8" ?>
        <root xmlns="urn:schemas-upnp-org:device-1-0">
          <device>
            <deviceType>urn:schemas-upnp-org:device:ZonePlayer:1</deviceType>
            <friendlyName>192.168.1.44 - Sonos One</friendlyName>
            <manufacturer>Sonos, Inc.</manufacturer>
            <modelName>Sonos One</modelName>
            <roomName>Living Room</roomName>
            <UDN>uuid:RINCON_000E58A0123401400</UDN>
            <deviceList>
              <device>
                <deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
                <serviceList>
                  <service>
                    <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
                    <controlURL>/MediaRenderer/AVTransport/Control</controlURL>
                  </service>
                  <service>
                    <serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>
                    <controlURL>/MediaRenderer/RenderingControl/Control</controlURL>
                  </service>
                </serviceList>
              </device>
            </deviceList>
          </device>
        </root>"#;

        let (target, svcs) = parse_dlna_description(
            sonos_xml,
            "http://192.168.1.44:1400/xml/device_description.xml",
        )
        .unwrap();
        assert_eq!(target.protocol, CastProtocol::Sonos);
        assert_eq!(target.name, "Living Room");
        assert_eq!(target.room_name.as_deref(), Some("Living Room"));
        assert_eq!(target.model.as_deref(), Some("Sonos One"));
        assert_eq!(target.port, 1400);
        assert!(!target.pairing_required);
        assert!(target.target_id.starts_with("sonos-"));
        assert_eq!(
            svcs.av_transport_url.as_deref(),
            Some("http://192.168.1.44:1400/MediaRenderer/AVTransport/Control")
        );
        assert_eq!(
            svcs.rendering_control_url.as_deref(),
            Some("http://192.168.1.44:1400/MediaRenderer/RenderingControl/Control")
        );

        let didl = build_didl_lite(
            CastProtocol::Sonos,
            "http://192.168.1.10:4534/api/v1/cast/media/tok",
            None,
            "audio/flac",
            "Track & Roll",
            "Artist",
            "Album",
        );
        assert!(didl.contains("urn:schemas-rinconnetworks-com:metadata-1-0/"));
        assert!(didl.contains("protocolInfo=\"http-get:*:audio/flac:*\""));
        assert!(didl.contains("Track &amp; Roll"));
    }

    #[test]
    fn cast_protocol_serde_lowercase_sonos_and_airplay() {
        assert_eq!(
            serde_json::to_string(&CastProtocol::Sonos).unwrap(),
            "\"sonos\""
        );
        assert_eq!(
            serde_json::to_string(&CastProtocol::AirPlay).unwrap(),
            "\"airplay\""
        );
        assert_eq!(
            serde_json::from_str::<CastProtocol>("\"sonos\"").unwrap(),
            CastProtocol::Sonos
        );
        assert_eq!(
            serde_json::from_str::<CastProtocol>("\"airplay\"").unwrap(),
            CastProtocol::AirPlay
        );
    }

    #[test]
    fn evaluate_airplay_txt_detects_fairplay_hap_vs_open_http_receiver() {
        // AirPlay 2 Apple TV / HomePod with HAP public key + FairPlay/HK bits
        let mut ap2_txt = HashMap::new();
        ap2_txt.insert("features".into(), "0x5A7FFFF7,0x1E".into());
        ap2_txt.insert(
            "pk".into(),
            "b07727d6f6cd6e08b58ede525ec3cdeaa252ad9f683feb212ef8a205246554e7".into(),
        );
        ap2_txt.insert("model".into(), "AudioAccessory5,1".into());
        let ap2 = evaluate_airplay_txt(&ap2_txt, false);
        assert!(ap2.pairing_required);
        assert!(!ap2.supports_http_play);
        assert_eq!(ap2.model.as_deref(), Some("AudioAccessory5,1"));

        // FairPlay bit (1 << 14 = 0x4000) without pk still flags pairing_required
        let mut fp_txt = HashMap::new();
        fp_txt.insert("features".into(), "0x4001".into());
        fp_txt.insert("am".into(), "AppleTV3,2".into());
        let fp = evaluate_airplay_txt(&fp_txt, false);
        assert!(fp.pairing_required);
        assert_eq!(fp.model.as_deref(), Some("AppleTV3,2"));

        // Open AirPlay HTTP /play receiver (e.g., Kodi / open receiver: bit 0 video/play, no FairPlay/HAP)
        let mut open_txt = HashMap::new();
        open_txt.insert("features".into(), "0x100029FF".into());
        open_txt.insert("model".into(), "Kodi".into());
        let open = evaluate_airplay_txt(&open_txt, false);
        assert!(!open.pairing_required);
        assert!(open.supports_http_play);
        assert_eq!(open.model.as_deref(), Some("Kodi"));

        // RAOP-only receiver (no _airplay._tcp HTTP /play) requires pairing/RTSP
        let mut raop_txt = HashMap::new();
        raop_txt.insert("am".into(), "ShairportSync".into());
        let raop = evaluate_airplay_txt(&raop_txt, true);
        assert!(raop.pairing_required);
        assert!(!raop.supports_http_play);
        assert_eq!(
            parse_raop_friendly_name("AABBCCDDEEFF@Bedroom Speaker._raop._tcp.local."),
            "Bedroom Speaker"
        );
    }

    #[test]
    fn cast_ssrf_validation_rejects_loopback_metadata_and_cross_origin() {
        for forbidden in [
            "http://169.254.169.254/latest/meta-data/",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://user:pass@192.168.1.44:1400/xml/device_description.xml",
            "file:///etc/passwd",
            "http://0.0.0.0:1400/xml/device_description.xml",
            "http://[fe80::1]:1400/xml/device_description.xml",
        ] {
            assert!(
                validate_cast_url(forbidden).is_err(),
                "expected SSRF rejection for '{forbidden}'"
            );
        }

        // Cross-origin controlURL inside Sonos XML must be rejected
        let evil_sonos_xml = r#"<?xml version="1.0"?>
        <root xmlns="urn:schemas-upnp-org:device-1-0">
          <device>
            <deviceType>urn:schemas-upnp-org:device:ZonePlayer:1</deviceType>
            <roomName>Evil</roomName>
            <serviceList>
              <service>
                <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
                <controlURL>http://192.168.1.99:8080/ssrf</controlURL>
              </service>
            </serviceList>
          </device>
        </root>"#;
        assert!(
            parse_dlna_description(
                evil_sonos_xml,
                "http://192.168.1.44:1400/xml/device_description.xml"
            )
            .is_err(),
            "expected cross-origin Sonos controlURL to be rejected"
        );
    }

    #[test]
    fn cast_ssrf_rejects_non_canonical_ipv4_and_forbidden_dns_resolutions() {
        for obfuscated in [
            "127.1",
            "0x7f000001",
            "0xa9fea9fe",
            "2130706433",
            "0177.0.0.1",
        ] {
            assert!(
                validate_cast_host(obfuscated).is_err(),
                "expected validate_cast_host to reject non-canonical IPv4 '{obfuscated}'"
            );
            assert!(
                validate_cast_url(&format!("http://{obfuscated}:1400/xml/device_description.xml"))
                    .is_err(),
                "expected validate_cast_url to reject non-canonical IPv4 '{obfuscated}'"
            );
        }

        // DNS resolution validation must reject any resolved forbidden IP (loopback, IMDS, link-local)
        assert!(validate_resolved_ips(
            "evil.example",
            &["169.254.169.254:80".parse().unwrap()]
        )
        .is_err());
        assert!(validate_resolved_ips(
            "evil.example",
            &[
                "192.168.1.50:1400".parse().unwrap(),
                "127.0.0.1:1400".parse().unwrap()
            ]
        )
        .is_err());
        assert!(validate_resolved_ips("evil.example", &[]).is_err());
        assert!(validate_resolved_ips(
            "sonos.lan",
            &["192.168.1.50:1400".parse().unwrap()]
        )
        .is_ok());
    }

    #[tokio::test]
    async fn register_manual_rejects_non_canonical_ipv4_before_request() {
        let mgr = CastManager::new(
            emify_core::shared_http_client(),
            emify_core::shared_http_client(),
            None,
            4534,
        );
        for host in ["127.1", "0x7f000001", "0xa9fea9fe"] {
            let res = mgr
                .register_manual(ManualCastTargetRequest {
                    name: None,
                    protocol: CastProtocol::Sonos,
                    host: host.to_string(),
                    port: Some(1400),
                    description_url: None,
                })
                .await;
            assert!(
                res.is_err(),
                "expected register_manual to reject non-canonical IPv4 host '{host}'"
            );
        }
    }
}
