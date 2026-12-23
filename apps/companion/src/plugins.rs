use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::time::Duration;

use axum::{
    extract::{Path as AxumPath, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::net::lookup_host;
use url::{Host, Url};

use crate::AppState;

/// Maximum allowed size of a custom plugin manifest JSON fetched over HTTPS (2 MiB).
pub const MAX_CUSTOM_MANIFEST_BYTES: usize = 2 * 1024 * 1024;
/// Maximum serialized JSON byte size for `uiSlots` in a custom plugin manifest (16 KiB).
pub const MAX_UI_SLOTS_JSON_BYTES: usize = 16 * 1024;

/// Core built-in Companion plugin IDs that cannot be overwritten or deleted.
pub const CORE_BUILTIN_PLUGIN_IDS: &[&str] = &[
    "cast-dlna",
    "rich-scrobble",
    "local-updater",
];

/// Declarative permissions permitted for Companion plugins.
pub const ALLOWED_PLUGIN_PERMISSIONS: &[&str] = &["events", "ui-slots", "companion-proxy"];

/// Serializable manifest describing a built-in or installed Companion capability plugin.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompanionPluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_enabled_true")]
    pub enabled: bool,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub endpoints: Vec<String>,
    #[serde(default = "default_official_origin")]
    pub origin: String,
    #[serde(default = "default_builtin_source")]
    pub source: String,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default = "default_builtin_install_state")]
    pub install_state: String,
    #[serde(default)]
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_service: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings_schema: Option<Vec<serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actions: Option<Vec<serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_view: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<serde_json::Value>,
}

fn default_enabled_true() -> bool {
    true
}

fn default_official_origin() -> String {
    "official".to_string()
}

fn default_builtin_source() -> String {
    "builtin".to_string()
}

fn default_builtin_install_state() -> String {
    "builtin".to_string()
}

/// Envelope returned by `GET /api/v1/plugins`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompanionPluginsResponse {
    pub service: String,
    pub version: String,
    pub gci_mode: bool,
    pub plugins: Vec<CompanionPluginManifest>,
}

/// Curated entry returned by `GET /api/v1/plugins/catalog`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPluginEntry {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub origin: String,
    pub source: String,
    pub permissions: Vec<String>,
    pub capabilities: Vec<String>,
    pub endpoints: Vec<String>,
    pub sha256: String,
    pub install_state: String,
}

/// Envelope returned by `GET /api/v1/plugins/catalog`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogResponse {
    pub service: String,
    pub version: String,
    pub gci_mode: bool,
    pub plugins: Vec<CatalogPluginEntry>,
}

/// Canonical manifest pack hashed to produce the deterministic `sha256` digest.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct CanonicalPluginPack {
    id: String,
    name: String,
    version: String,
    description: String,
    origin: String,
    source: String,
    permissions: Vec<String>,
    capabilities: Vec<String>,
    endpoints: Vec<String>,
    ui_slots: Vec<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    external_service: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    settings_schema: Option<Vec<serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    actions: Option<Vec<serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ui_view: Option<serde_json::Value>,
}

/// Declarative bundle served by `GET /api/v1/plugins/{id}/bundle`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginBundle {
    pub manifest: CompanionPluginManifest,
    pub ui_slots: Vec<serde_json::Value>,
    pub capabilities: Vec<String>,
    pub endpoints: Vec<String>,
    pub sha256: String,
}

/// Request payload for `POST /api/v1/plugins/install`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallPluginRequest {
    #[serde(default)]
    pub catalog_id: Option<String>,
    #[serde(default)]
    pub manifest_url: Option<String>,
    #[serde(default)]
    pub manifest: Option<CustomManifestInput>,
    #[serde(default)]
    pub accept_permissions: bool,
}

/// Response payload for `POST /api/v1/plugins/install`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallPluginResponse {
    pub installed: bool,
    pub already_builtin: bool,
    pub plugin: CompanionPluginManifest,
    pub sha256: String,
}

/// Response payload for `DELETE /api/v1/plugins/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeletePluginResponse {
    pub deleted: bool,
    pub id: String,
    pub message: String,
}

/// Declarative JSON schema accepted from a custom HTTPS `manifestUrl`.
/// No executable JS/WASM/native code is ever parsed or executed.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomManifestInput {
    id: String,
    name: String,
    version: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    permissions: Vec<String>,
    #[serde(default)]
    capabilities: Vec<String>,
    #[serde(default)]
    endpoints: Vec<String>,
    #[serde(default)]
    ui_slots: Vec<serde_json::Value>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    external_service: Option<serde_json::Value>,
    #[serde(default)]
    settings_schema: Option<Vec<serde_json::Value>>,
    #[serde(default)]
    actions: Option<Vec<serde_json::Value>>,
    #[serde(default)]
    ui_view: Option<serde_json::Value>,
}

/// Request payload for `POST /api/v1/plugins/{id}/invoke`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvokeExternalPluginRequest {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub body: Option<serde_json::Value>,
    #[serde(default)]
    pub auth_header_name: Option<String>,
    #[serde(default)]
    pub auth_header_value: Option<String>,
}

/// Response payload for `POST /api/v1/plugins/{id}/invoke`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InvokeExternalPluginResponse {
    pub plugin_id: String,
    pub ok: bool,
    pub status: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// Resolve the persistent plugin store directory (`EMIFY_PLUGINS_DIR` or `<data_dir>/plugins`).
pub fn resolve_plugins_dir(data_dir: &Path) -> PathBuf {
    std::env::var("EMIFY_PLUGINS_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| data_dir.join("plugins"))
}

/// Validate a plugin ID is strictly safe lowercase `[a-z0-9-]`, 1..=64 chars,
/// starting and ending with ASCII alphanumeric (prevents path traversal).
pub fn validate_plugin_id(id: &str) -> Result<String, String> {
    if id.is_empty() || id.len() > 64 {
        return Err("Plugin id must be between 1 and 64 characters".to_string());
    }
    let bytes = id.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err("Plugin id must start with a lowercase letter or digit".to_string());
    }
    let last = bytes[bytes.len() - 1];
    if !last.is_ascii_lowercase() && !last.is_ascii_digit() {
        return Err("Plugin id must end with a lowercase letter or digit".to_string());
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return Err(
            "Plugin id may contain only lowercase ASCII letters, digits, and hyphens".to_string(),
        );
    }
    Ok(id.to_string())
}

/// Returns `true` if `id` is a core built-in plugin that cannot be deleted/overwritten.
pub fn is_core_builtin_id(id: &str) -> bool {
    CORE_BUILTIN_PLUGIN_IDS.contains(&id)
}

/// Returns `true` if a persisted plugin manifest exists under `<plugins_dir>/<id>/manifest.json`.
pub fn is_plugin_installed(plugins_dir: &Path, id: &str) -> bool {
    if validate_plugin_id(id).is_err() {
        return false;
    }
    plugins_dir.join(id).join("manifest.json").is_file()
}

/// Compute lowercase hex SHA-256 digest of arbitrary bytes.
pub fn compute_sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn compute_canonical_pack_sha256(pack: &CanonicalPluginPack) -> Result<String, String> {
    let bytes = serde_json::to_vec(pack)
        .map_err(|e| format!("Failed to serialize canonical plugin pack: {e}"))?;
    Ok(compute_sha256_hex(&bytes))
}

/// Strict SSRF IP check: blocks loopback, private RFC1918, link-local (incl. cloud metadata),
/// CGNAT, multicast, unspecified, broadcast, 0.0.0.0/8, IPv6 ULA/link-local, and IPv4-mapped IPv6.
pub fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.octets()[0] == 0
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 0b0100_0000)
                || (v4.octets()[0] == 192 && v4.octets()[1] == 0 && v4.octets()[2] == 2)
                || (v4.octets()[0] == 198 && (v4.octets()[1] == 18 || v4.octets()[1] == 19))
                || (v4.octets()[0] == 198 && v4.octets()[1] == 51 && v4.octets()[2] == 100)
                || (v4.octets()[0] == 203 && v4.octets()[1] == 0 && v4.octets()[2] == 113)
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_forbidden_ip(IpAddr::V4(mapped));
            }
            let seg0 = v6.segments()[0];
            v6.is_loopback()
                || v6.is_multicast()
                || v6.is_unspecified()
                || (seg0 & 0xfe00) == 0xfc00 // ULA fc00::/7
                || (seg0 & 0xffc0) == 0xfe80 // link-local fe80::/10
        }
    }
}

/// Validate an external URL against scheme and SSRF rules (static checks, no DNS).
pub fn validate_external_url_static(raw: &str, require_https: bool) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("URL must not be empty".to_string());
    }
    if trimmed.len() > 2048 {
        return Err("URL exceeds maximum length of 2048 characters".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("URL must not start with '-'".to_string());
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("URL contains invalid whitespace or control characters".to_string());
    }

    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid URL: {e}"))?;
    match parsed.scheme() {
        "https" => {}
        "http" if !require_https => {}
        other => {
            let allowed = if require_https { "https" } else { "http/https" };
            return Err(format!(
                "Unsupported URL scheme '{other}'; only {allowed} allowed"
            ));
        }
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URL must not contain embedded credentials".to_string());
    }

    let host = parsed
        .host()
        .ok_or_else(|| "URL must contain a valid host".to_string())?;
    match host {
        Host::Domain(domain) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            if lower.is_empty() {
                return Err("URL must contain a valid host".to_string());
            }
            if lower == "localhost"
                || lower.ends_with(".localhost")
                || lower.ends_with(".local")
                || lower.ends_with(".localdomain")
                || lower.ends_with(".internal")
                || lower.ends_with(".arpa")
                || lower == "metadata.google.internal"
                || !lower.contains('.')
            {
                return Err(format!("Blocked by SSRF guard: host '{lower}' is forbidden"));
            }
            // Catch non-canonical IPv4 literals (e.g., 0x7f000001, 2130706433, 127.1)
            if let Ok(ip) = lower.parse::<IpAddr>() {
                if is_forbidden_ip(ip) {
                    return Err(format!("Blocked by SSRF guard: IP '{ip}' is forbidden"));
                }
            }
            if let Ok(Host::Ipv4(v4)) = Host::parse(&lower) {
                if is_forbidden_ip(IpAddr::V4(v4)) {
                    return Err(format!("Blocked by SSRF guard: IP '{v4}' is forbidden"));
                }
            }
        }
        Host::Ipv4(v4) => {
            if is_forbidden_ip(IpAddr::V4(v4)) {
                return Err(format!("Blocked by SSRF guard: IP '{v4}' is forbidden"));
            }
        }
        Host::Ipv6(v6) => {
            if is_forbidden_ip(IpAddr::V6(v6)) {
                return Err(format!("Blocked by SSRF guard: IP '{v6}' is forbidden"));
            }
        }
    }

    Ok(parsed)
}

/// Validate an external URL statically AND resolve DNS to reject forbidden target IPs.
/// Returns the parsed `Url` and verified `SocketAddr`s so callers can pin connections.
pub async fn validate_external_url_with_dns(
    raw: &str,
    require_https: bool,
) -> Result<(Url, Vec<SocketAddr>), String> {
    let parsed = validate_external_url_static(raw, require_https)?;
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "URL must have a valid port".to_string())?;

    let addrs: Vec<SocketAddr> = match parsed.host() {
        Some(Host::Ipv4(v4)) => {
            let ip = IpAddr::V4(v4);
            if is_forbidden_ip(ip) {
                return Err(format!("Blocked by SSRF guard: IP '{ip}' is forbidden"));
            }
            vec![SocketAddr::new(ip, port)]
        }
        Some(Host::Ipv6(v6)) => {
            let ip = IpAddr::V6(v6);
            if is_forbidden_ip(ip) {
                return Err(format!("Blocked by SSRF guard: IP '{ip}' is forbidden"));
            }
            vec![SocketAddr::new(ip, port)]
        }
        Some(Host::Domain(domain)) => {
            let resolved = lookup_host((domain, port))
                .await
                .map_err(|e| format!("Failed to resolve host '{domain}': {e}"))?;
            let mut out = Vec::new();
            for addr in resolved {
                if is_forbidden_ip(addr.ip()) {
                    return Err(format!(
                        "Blocked by SSRF guard: host '{domain}' resolves to forbidden IP '{}'",
                        addr.ip()
                    ));
                }
                out.push(addr);
            }
            if out.is_empty() {
                return Err(format!("Host '{domain}' resolved to no addresses"));
            }
            out
        }
        None => return Err("URL must contain a valid host".to_string()),
    };

    Ok((parsed, addrs))
}

/// Always-forbidden IPs for external plugin sidecar proxying:
/// link-local (including cloud metadata 169.254.169.254, AWS IPv6 IMDS fd00:ec2::254,
/// and IPv6 fe80::/10), unspecified, broadcast, multicast, 0.0.0.0/8, CGNAT, and
/// documentation/benchmark ranges.
/// Unlike `is_forbidden_ip`, loopback and RFC1918 LAN IPs are permitted for operator-provisioned sidecars.
pub fn is_always_forbidden_external_plugin_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_link_local()
                || v4.is_multicast()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.octets()[0] == 0
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 0b0100_0000)
                || (v4.octets()[0] == 192 && v4.octets()[1] == 0 && v4.octets()[2] == 2)
                || (v4.octets()[0] == 198 && (v4.octets()[1] == 18 || v4.octets()[1] == 19))
                || (v4.octets()[0] == 198 && v4.octets()[1] == 51 && v4.octets()[2] == 100)
                || (v4.octets()[0] == 203 && v4.octets()[1] == 0 && v4.octets()[2] == 113)
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_always_forbidden_external_plugin_ip(IpAddr::V4(mapped));
            }
            let seg0 = v6.segments()[0];
            let aws_ipv6_imds = std::net::Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254);
            v6 == aws_ipv6_imds
                || v6.is_multicast()
                || v6.is_unspecified()
                || (seg0 & 0xffc0) == 0xfe80 // link-local fe80::/10
        }
    }
}

/// Returns `true` for loopback or RFC1918 private LAN IPs (plus IPv6 loopback/ULA).
pub fn is_loopback_or_lan_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private(),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_loopback_or_lan_ip(IpAddr::V4(mapped));
            }
            let seg0 = v6.segments()[0];
            v6.is_loopback() || (seg0 & 0xfe00) == 0xfc00
        }
    }
}

fn is_forbidden_metadata_domain(lower: &str) -> bool {
    lower == "metadata.google.internal"
        || lower.ends_with(".metadata.google.internal")
        || lower == "metadata.goog"
        || lower == "metadata"
        || lower == "metadata.azure.com"
        || lower.ends_with(".metadata.azure.com")
        || lower == "instance-data"
        || lower == "instance-data.ec2.internal"
        || lower.ends_with(".instance-data.ec2.internal")
        || lower.ends_with(".arpa")
}

/// Prefix required for `externalService.authTokenEnv` on operator-provisioned manifests on disk.
const OPERATOR_PLUGIN_TOKEN_ENV_PREFIX: &str = "EMIFY_PLUGIN_TOKEN_";

fn resolve_operator_plugin_token(ext: &serde_json::Value) -> Option<String> {
    ext.get("authToken")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            ext.get("authTokenEnv")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| s.starts_with(OPERATOR_PLUGIN_TOKEN_ENV_PREFIX))
                .and_then(|env_name| std::env::var(env_name).ok())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
}

fn is_host_allowlisted_in_str(host: &str, allowlist_raw: Option<&str>) -> bool {
    let Some(raw) = allowlist_raw else {
        return false;
    };
    let normalized = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if normalized.is_empty() {
        return false;
    }
    raw.split(',')
        .map(|entry| {
            entry
                .trim()
                .trim_start_matches('[')
                .trim_end_matches(']')
                .trim_end_matches('.')
                .to_ascii_lowercase()
        })
        .filter(|s| !s.is_empty())
        .any(|allowed| allowed == normalized)
}

fn is_host_allowlisted_for_custom_plugin(host: &str) -> bool {
    let env_val = std::env::var("EMIFY_PLUGIN_ALLOWED_HOSTS").ok();
    is_host_allowlisted_in_str(host, env_val.as_deref())
}

fn is_local_or_lan_domain(lower: &str) -> bool {
    lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".localdomain")
        || lower.ends_with(".lan")
        || lower.ends_with(".home")
        || lower.ends_with(".internal")
        || !lower.contains('.')
}

/// Validate an external plugin `externalService.baseUrl` (static checks, no DNS):
/// - `http://` is allowed ONLY for loopback / RFC1918 LAN hosts.
/// - `https://` is allowed for public hosts (and loopback/LAN).
/// - ALWAYS blocks `169.254.169.254`, link-local, metadata domains, embedded credentials,
///   and non-http(s) schemes (e.g. `file://`, `javascript:`).
pub fn validate_external_plugin_url_static(raw: &str) -> Result<Url, String> {
    validate_external_plugin_url_static_with_policy(raw, true)
}

/// Validate an external plugin `externalService.baseUrl` with an explicit private/loopback policy.
/// When `allow_private_lan` is `false` (API-installed custom plugins without an explicit
/// `EMIFY_PLUGIN_ALLOWED_HOSTS` entry), loopback/RFC1918/ULA targets and local domains are rejected.
pub fn validate_external_plugin_url_static_with_policy(
    raw: &str,
    allow_private_lan: bool,
) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("External plugin URL must not be empty".to_string());
    }
    if trimmed.len() > 2048 {
        return Err("External plugin URL exceeds maximum length of 2048 characters".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("External plugin URL must not start with '-'".to_string());
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("External plugin URL contains invalid whitespace or control characters".to_string());
    }

    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid external plugin URL: {e}"))?;
    let is_http = match parsed.scheme() {
        "https" => false,
        "http" => true,
        other => {
            return Err(format!(
                "Unsupported external plugin URL scheme '{other}'; only http/https allowed"
            ));
        }
    };

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("External plugin URL must not contain embedded credentials".to_string());
    }

    let host = parsed
        .host()
        .ok_or_else(|| "External plugin URL must contain a valid host".to_string())?;
    match host {
        Host::Domain(domain) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            if lower.is_empty() {
                return Err("External plugin URL must contain a valid host".to_string());
            }
            if is_forbidden_metadata_domain(&lower) {
                return Err(format!(
                    "Blocked by SSRF guard: metadata host '{lower}' is forbidden"
                ));
            }
            // Catch non-canonical IPv4 literals (e.g., 0xa9fea9fe, 2852039166, 127.1)
            if let Ok(ip) = lower.parse::<IpAddr>() {
                if is_always_forbidden_external_plugin_ip(ip) {
                    return Err(format!("Blocked by SSRF guard: IP '{ip}' is forbidden"));
                }
                if !allow_private_lan && is_loopback_or_lan_ip(ip) {
                    return Err(format!(
                        "Blocked by SSRF guard: private/loopback IP '{ip}' is not allowlisted"
                    ));
                }
                if is_http && !is_loopback_or_lan_ip(ip) {
                    return Err(format!(
                        "Plain HTTP is only allowed for loopback/LAN hosts; use HTTPS for '{ip}'"
                    ));
                }
                return Ok(parsed);
            }
            if let Ok(Host::Ipv4(v4)) = Host::parse(&lower) {
                let ip = IpAddr::V4(v4);
                if is_always_forbidden_external_plugin_ip(ip) {
                    return Err(format!("Blocked by SSRF guard: IP '{v4}' is forbidden"));
                }
                if !allow_private_lan && is_loopback_or_lan_ip(ip) {
                    return Err(format!(
                        "Blocked by SSRF guard: private/loopback IP '{v4}' is not allowlisted"
                    ));
                }
                if is_http && !is_loopback_or_lan_ip(ip) {
                    return Err(format!(
                        "Plain HTTP is only allowed for loopback/LAN hosts; use HTTPS for '{v4}'"
                    ));
                }
                return Ok(parsed);
            }
            if !allow_private_lan && is_local_or_lan_domain(&lower) {
                return Err(format!(
                    "Blocked by SSRF guard: local/LAN host '{lower}' is not allowlisted"
                ));
            }
            if is_http && !is_local_or_lan_domain(&lower) {
                return Err(format!(
                    "Plain HTTP is only allowed for loopback/LAN hosts; use HTTPS for '{lower}'"
                ));
            }
        }
        Host::Ipv4(v4) => {
            let ip = IpAddr::V4(v4);
            if is_always_forbidden_external_plugin_ip(ip) {
                return Err(format!("Blocked by SSRF guard: IP '{v4}' is forbidden"));
            }
            if !allow_private_lan && is_loopback_or_lan_ip(ip) {
                return Err(format!(
                    "Blocked by SSRF guard: private/loopback IP '{v4}' is not allowlisted"
                ));
            }
            if is_http && !is_loopback_or_lan_ip(ip) {
                return Err(format!(
                    "Plain HTTP is only allowed for loopback/LAN hosts; use HTTPS for '{v4}'"
                ));
            }
        }
        Host::Ipv6(v6) => {
            let ip = IpAddr::V6(v6);
            if is_always_forbidden_external_plugin_ip(ip) {
                return Err(format!("Blocked by SSRF guard: IP '{v6}' is forbidden"));
            }
            if !allow_private_lan && is_loopback_or_lan_ip(ip) {
                return Err(format!(
                    "Blocked by SSRF guard: private/loopback IP '{v6}' is not allowlisted"
                ));
            }
            if is_http && !is_loopback_or_lan_ip(ip) {
                return Err(format!(
                    "Plain HTTP is only allowed for loopback/LAN hosts; use HTTPS for '{v6}'"
                ));
            }
        }
    }

    Ok(parsed)
}

/// Validate an external plugin URL statically AND resolve DNS to reject forbidden IPs
/// (including link-local/metadata IPs or public IPs accessed over plain `http://`).
pub async fn validate_external_plugin_url_with_dns(
    raw: &str,
) -> Result<(Url, Vec<SocketAddr>), String> {
    validate_external_plugin_url_with_dns_policy(raw, true).await
}

pub async fn validate_external_plugin_url_with_dns_policy(
    raw: &str,
    allow_private_lan: bool,
) -> Result<(Url, Vec<SocketAddr>), String> {
    let parsed = validate_external_plugin_url_static_with_policy(raw, allow_private_lan)?;
    let is_http = parsed.scheme() == "http";
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "External plugin URL must have a valid port".to_string())?;

    let addrs: Vec<SocketAddr> = match parsed.host() {
        Some(Host::Ipv4(v4)) => {
            let ip = IpAddr::V4(v4);
            if is_always_forbidden_external_plugin_ip(ip) {
                return Err(format!("Blocked by SSRF guard: IP '{ip}' is forbidden"));
            }
            if !allow_private_lan && is_loopback_or_lan_ip(ip) {
                return Err(format!(
                    "Blocked by SSRF guard: private/loopback IP '{ip}' is not allowlisted"
                ));
            }
            if is_http && !is_loopback_or_lan_ip(ip) {
                return Err(format!(
                    "Plain HTTP is only allowed for loopback/LAN hosts; use HTTPS for '{ip}'"
                ));
            }
            vec![SocketAddr::new(ip, port)]
        }
        Some(Host::Ipv6(v6)) => {
            let ip = IpAddr::V6(v6);
            if is_always_forbidden_external_plugin_ip(ip) {
                return Err(format!("Blocked by SSRF guard: IP '{ip}' is forbidden"));
            }
            if !allow_private_lan && is_loopback_or_lan_ip(ip) {
                return Err(format!(
                    "Blocked by SSRF guard: private/loopback IP '{ip}' is not allowlisted"
                ));
            }
            if is_http && !is_loopback_or_lan_ip(ip) {
                return Err(format!(
                    "Plain HTTP is only allowed for loopback/LAN hosts; use HTTPS for '{ip}'"
                ));
            }
            vec![SocketAddr::new(ip, port)]
        }
        Some(Host::Domain(domain)) => {
            let resolved = lookup_host((domain, port))
                .await
                .map_err(|e| format!("Failed to resolve host '{domain}': {e}"))?;
            let mut out = Vec::new();
            for addr in resolved {
                let ip = addr.ip();
                if is_always_forbidden_external_plugin_ip(ip) {
                    return Err(format!(
                        "Blocked by SSRF guard: host '{domain}' resolves to forbidden IP '{ip}'"
                    ));
                }
                if !allow_private_lan && is_loopback_or_lan_ip(ip) {
                    return Err(format!(
                        "Blocked by SSRF guard: host '{domain}' resolves to non-allowlisted private/loopback IP '{ip}'"
                    ));
                }
                if is_http && !is_loopback_or_lan_ip(ip) {
                    return Err(format!(
                        "Blocked by SSRF guard: plain HTTP host '{domain}' resolves to non-LAN IP '{ip}'"
                    ));
                }
                out.push(addr);
            }
            if out.is_empty() {
                return Err(format!("Host '{domain}' resolved to no addresses"));
            }
            out
        }
        None => return Err("External plugin URL must contain a valid host".to_string()),
    };

    Ok((parsed, addrs))
}

fn build_pack_and_bundle(
    id: &str,
    name: &str,
    version: &str,
    description: &str,
    origin: &str,
    source: &str,
    permissions: Vec<String>,
    capabilities: Vec<String>,
    endpoints: Vec<String>,
    ui_slots: Vec<serde_json::Value>,
    enabled: bool,
    install_state: &str,
) -> PluginBundle {
    let pack = CanonicalPluginPack {
        id: id.to_string(),
        name: name.to_string(),
        version: version.to_string(),
        description: description.to_string(),
        origin: origin.to_string(),
        source: source.to_string(),
        permissions: permissions.clone(),
        capabilities: capabilities.clone(),
        endpoints: endpoints.clone(),
        ui_slots: ui_slots.clone(),
        external_service: None,
        settings_schema: None,
        actions: None,
        ui_view: None,
    };
    let sha256 = compute_canonical_pack_sha256(&pack).unwrap_or_default();
    let manifest = CompanionPluginManifest {
        id: id.to_string(),
        name: name.to_string(),
        version: version.to_string(),
        description: description.to_string(),
        enabled,
        capabilities: capabilities.clone(),
        endpoints: endpoints.clone(),
        origin: origin.to_string(),
        source: source.to_string(),
        permissions,
        install_state: install_state.to_string(),
        sha256: sha256.clone(),
        external_service: None,
        settings_schema: None,
        actions: None,
        ui_view: None,
        config: None,
    };
    PluginBundle {
        manifest,
        ui_slots,
        capabilities,
        endpoints,
        sha256,
    }
}

fn official_catalog_bundles() -> Vec<PluginBundle> {
    let version = env!("CARGO_PKG_VERSION").to_string();
    vec![
        build_pack_and_bundle(
            "sendspin",
            "SendSpin Multi-Room Audio",
            &version,
            "Opt-in multi-room speaker discovery, Noise/CPace pairing metadata, and lossless FLAC/PCM stream handoff.",
            "official",
            "companion",
            vec![
                "events".to_string(),
                "ui-slots".to_string(),
                "companion-proxy".to_string(),
            ],
            vec![
                "multi-room-audio".to_string(),
                "speaker-discovery".to_string(),
                "lossless-pcm-flac".to_string(),
                "noise-cpace-pairing".to_string(),
            ],
            vec![
                "/api/v1/sendspin/devices".to_string(),
                "/api/v1/sendspin/pair".to_string(),
                "/api/v1/sendspin/stream".to_string(),
            ],
            vec![serde_json::json!({
                "id": "sendspin-speakers",
                "slot": "player-bar-right",
                "label": "SendSpin Speakers",
                "order": 35
            })],
            false,
            "available",
        ),
        build_pack_and_bundle(
            "picard-tagger",
            "Picard MusicBrainz Tagger",
            &version,
            "Match local albums against MusicBrainz, embed high-res cover art, write audio tags, and scan ReplayGain.",
            "official",
            "companion",
            vec!["companion-proxy".to_string(), "ui-slots".to_string()],
            vec![
                "musicbrainz-lookup".to_string(),
                "acoustid-tagging".to_string(),
                "cover-art-embed".to_string(),
                "replaygain-scan".to_string(),
            ],
            vec![
                "/api/v1/library/picard-lookup".to_string(),
                "/api/v1/library/tag-tracks".to_string(),
                "/api/v1/library/write-tags".to_string(),
                "/api/v1/library/cover-lookup".to_string(),
                "/api/v1/library/embed-cover".to_string(),
                "/api/v1/library/scan-replaygain".to_string(),
            ],
            vec![serde_json::json!({
                "id": "picard-tagger-panel",
                "slot": "settings-tabs",
                "label": "Picard Tagger",
                "order": 40
            })],
            false,
            "available",
        ),
    ]
}

fn build_builtin_bundles(
    _music_dir: &Path,
    releases_dir: &Path,
    github_repo: &str,
) -> Vec<PluginBundle> {
    let version = env!("CARGO_PKG_VERSION").to_string();
    let updater_enabled = releases_dir.is_dir() || !github_repo.trim().is_empty();

    vec![
        build_pack_and_bundle(
            "cast-dlna",
            "Cast & DLNA",
            &version,
            "Discover and stream audio to Chromecast, DLNA/UPnP renderers, and LAN targets.",
            "official",
            "builtin",
            vec!["companion-proxy".to_string(), "ui-slots".to_string()],
            vec![
                "chromecast".to_string(),
                "dlna-upnp".to_string(),
                "media-proxy".to_string(),
                "lan-discovery".to_string(),
            ],
            vec![
                "/api/v1/cast/targets".to_string(),
                "/api/v1/cast/scan".to_string(),
                "/api/v1/cast/targets/manual".to_string(),
                "/api/v1/cast/control".to_string(),
            ],
            vec![],
            true,
            "builtin",
        ),
        build_pack_and_bundle(
            "rich-scrobble",
            "Rich Scrobbling",
            &version,
            "ListenBrainz and Last.fm scrobbling, now-playing updates, and weekly discovery playlists.",
            "official",
            "builtin",
            vec!["events".to_string(), "companion-proxy".to_string()],
            vec![
                "listenbrainz".to_string(),
                "lastfm".to_string(),
                "now-playing".to_string(),
                "weekly-playlists".to_string(),
            ],
            vec![
                "/api/v1/scrobble/status".to_string(),
                "/api/v1/scrobble/now-playing".to_string(),
                "/api/v1/scrobble/submit".to_string(),
                "/api/v1/scrobble/listenbrainz/connect".to_string(),
                "/api/v1/scrobble/lastfm/connect".to_string(),
                "/api/v1/scrobble/listenbrainz/weekly-playlists".to_string(),
            ],
            vec![],
            true,
            "builtin",
        ),
        build_pack_and_bundle(
            "local-updater",
            "Local Update Distributor",
            &version,
            "Serve authenticated desktop, mobile, and companion release updates from local releases or GitHub.",
            "official",
            "builtin",
            vec!["companion-proxy".to_string()],
            vec![
                "release-discovery".to_string(),
                "signed-download-tokens".to_string(),
                "local-mirror".to_string(),
            ],
            vec![
                "/api/v1/updates/latest".to_string(),
                "/api/v1/updates/download-token".to_string(),
                "/api/v1/updates/download/{filename}".to_string(),
            ],
            vec![],
            updater_enabled,
            "builtin",
        ),
    ]
}

/// Build the live list of built-in Companion plugin manifests for the current runtime state.
pub fn build_plugin_manifests(
    music_dir: &Path,
    releases_dir: &Path,
    github_repo: &str,
) -> Vec<CompanionPluginManifest> {
    build_builtin_bundles(music_dir, releases_dir, github_repo)
        .into_iter()
        .map(|b| b.manifest)
        .collect()
}

fn load_installed_manifests(plugins_dir: &Path) -> Vec<CompanionPluginManifest> {
    let Ok(entries) = std::fs::read_dir(plugins_dir) else {
        return Vec::new();
    };
    let mut manifests = Vec::new();
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let dir_name = entry.file_name();
        let Some(id_str) = dir_name.to_str() else {
            continue;
        };
        if validate_plugin_id(id_str).is_err() || is_core_builtin_id(id_str) {
            continue;
        }
        let manifest_path = entry.path().join("manifest.json");
        let Ok(raw) = std::fs::read_to_string(&manifest_path) else {
            continue;
        };
        let Ok(mut manifest) = serde_json::from_str::<CompanionPluginManifest>(&raw) else {
            continue;
        };
        if manifest.id != id_str {
            continue;
        }
        manifest.install_state = "installed".to_string();
        manifest.enabled = true;
        manifests.push(manifest);
    }
    manifests.sort_by(|a, b| a.id.cmp(&b.id));
    manifests
}

async fn write_bundle_atomic(plugins_dir: &Path, bundle: &PluginBundle) -> Result<(), String> {
    let safe_id = validate_plugin_id(&bundle.manifest.id)?;
    let target_dir = plugins_dir.join(&safe_id);
    tokio::fs::create_dir_all(&target_dir)
        .await
        .map_err(|e| format!("Failed to create plugin directory: {e}"))?;

    let manifest_bytes = serde_json::to_vec_pretty(&bundle.manifest)
        .map_err(|e| format!("Failed to serialize manifest: {e}"))?;
    let bundle_bytes = serde_json::to_vec_pretty(bundle)
        .map_err(|e| format!("Failed to serialize bundle: {e}"))?;

    let manifest_tmp = target_dir.join("manifest.json.tmp");
    let manifest_final = target_dir.join("manifest.json");
    tokio::fs::write(&manifest_tmp, &manifest_bytes)
        .await
        .map_err(|e| format!("Failed to write manifest temp file: {e}"))?;
    tokio::fs::rename(&manifest_tmp, &manifest_final)
        .await
        .map_err(|e| format!("Failed to commit manifest file: {e}"))?;

    let bundle_tmp = target_dir.join("bundle.json.tmp");
    let bundle_final = target_dir.join("bundle.json");
    tokio::fs::write(&bundle_tmp, &bundle_bytes)
        .await
        .map_err(|e| format!("Failed to write bundle temp file: {e}"))?;
    tokio::fs::rename(&bundle_tmp, &bundle_final)
        .await
        .map_err(|e| format!("Failed to commit bundle file: {e}"))?;

    Ok(())
}

pub fn compute_bundle_sha256(bundle: &PluginBundle) -> Result<String, String> {
    let pack = CanonicalPluginPack {
        id: bundle.manifest.id.clone(),
        name: bundle.manifest.name.clone(),
        version: bundle.manifest.version.clone(),
        description: bundle.manifest.description.clone(),
        origin: bundle.manifest.origin.clone(),
        source: bundle.manifest.source.clone(),
        permissions: bundle.manifest.permissions.clone(),
        capabilities: bundle.capabilities.clone(),
        endpoints: bundle.endpoints.clone(),
        ui_slots: bundle.ui_slots.clone(),
        external_service: bundle.manifest.external_service.clone(),
        settings_schema: bundle.manifest.settings_schema.clone(),
        actions: bundle.manifest.actions.clone(),
        ui_view: bundle.manifest.ui_view.clone(),
    };
    compute_canonical_pack_sha256(&pack)
}

fn verify_bundle_integrity(bundle: &PluginBundle) -> Result<(), String> {
    let expected = compute_bundle_sha256(bundle)?;
    if !bundle.sha256.eq_ignore_ascii_case(&expected) {
        return Err("Plugin bundle SHA-256 integrity check failed".to_string());
    }
    Ok(())
}

fn load_installed_bundle(plugins_dir: &Path, id: &str) -> Result<Option<PluginBundle>, String> {
    let safe_id = validate_plugin_id(id)?;
    let bundle_path = plugins_dir.join(&safe_id).join("bundle.json");
    if !bundle_path.is_file() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(&bundle_path)
        .map_err(|e| format!("Failed to read plugin bundle: {e}"))?;
    let mut bundle: PluginBundle =
        serde_json::from_str(&raw).map_err(|e| format!("Corrupt plugin bundle JSON: {e}"))?;
    if bundle.manifest.id != safe_id {
        return Err("Plugin bundle ID mismatch".to_string());
    }
    verify_bundle_integrity(&bundle)?;
    bundle.manifest.install_state = "installed".to_string();
    bundle.manifest.enabled = true;
    Ok(Some(bundle))
}

fn etag_matches(if_none_match: &str, strong_etag: &str) -> bool {
    let trimmed = if_none_match.trim();
    if trimmed == "*" {
        return true;
    }
    let normalized_target = strong_etag.trim().trim_start_matches("W/");
    trimmed.split(',').any(|candidate| {
        let cand = candidate.trim().trim_start_matches("W/");
        cand == normalized_target
    })
}

async fn fetch_custom_manifest_https(raw_url: &str) -> Result<Vec<u8>, (StatusCode, String)> {
    let (parsed, resolved_addrs) = validate_external_url_with_dns(raw_url, true)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;

    let host = parsed
        .host_str()
        .ok_or_else(|| (StatusCode::BAD_REQUEST, "URL must contain a valid host".to_string()))?
        .to_string();

    // Disable redirects so a public HTTPS endpoint cannot 302 to an internal/metadata IP.
    // Pin resolved public IPs to mitigate DNS rebinding between check and connect.
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .resolve_to_addrs(&host, &resolved_addrs)
        .build()
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("HTTP client error: {e}")))?;

    let resp = client
        .get(parsed)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("Failed to fetch manifestUrl: {e}")))?;

    if !resp.status().is_success() {
        return Err((
            StatusCode::BAD_GATEWAY,
            format!("manifestUrl returned HTTP {}", resp.status()),
        ));
    }

    if let Some(len) = resp.content_length() {
        if len > MAX_CUSTOM_MANIFEST_BYTES as u64 {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                format!("Custom manifest exceeds {MAX_CUSTOM_MANIFEST_BYTES} bytes limit"),
            ));
        }
    }

    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| {
            (
                StatusCode::BAD_GATEWAY,
                format!("Failed reading manifestUrl response: {e}"),
            )
        })?;
        if buf.len().saturating_add(chunk.len()) > MAX_CUSTOM_MANIFEST_BYTES {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                format!("Custom manifest exceeds {MAX_CUSTOM_MANIFEST_BYTES} bytes limit"),
            ));
        }
        buf.extend_from_slice(&chunk);
    }

    Ok(buf)
}

fn validate_custom_manifest(mut input: CustomManifestInput) -> Result<PluginBundle, String> {
    let safe_id = validate_plugin_id(input.id.trim())?;
    if is_core_builtin_id(&safe_id) {
        return Err(format!(
            "Custom plugin id '{safe_id}' conflicts with a core built-in plugin"
        ));
    }

    let name = input.name.trim().to_string();
    if name.is_empty() || name.len() > 120 {
        return Err("Custom plugin name must be between 1 and 120 characters".to_string());
    }
    let version = input.version.trim().to_string();
    if version.is_empty() || version.len() > 40 {
        return Err("Custom plugin version must be between 1 and 40 characters".to_string());
    }
    let description = input.description.trim().to_string();
    if description.len() > 1000 {
        return Err("Custom plugin description exceeds 1000 characters".to_string());
    }

    if input.permissions.is_empty() {
        return Err("Custom plugin manifest must declare at least one permission".to_string());
    }
    let mut permissions = Vec::with_capacity(input.permissions.len());
    for perm in &input.permissions {
        let p = perm.trim();
        if !ALLOWED_PLUGIN_PERMISSIONS.contains(&p) {
            return Err(format!(
                "Unsupported permission '{p}'; allowed: {}",
                ALLOWED_PLUGIN_PERMISSIONS.join(", ")
            ));
        }
        if !permissions.iter().any(|existing: &String| existing == p) {
            permissions.push(p.to_string());
        }
    }

    if input.capabilities.len() > 32 {
        return Err("Custom plugin manifest declares too many capabilities (max 32)".to_string());
    }
    let mut capabilities = Vec::new();
    for cap in &input.capabilities {
        let c = cap.trim();
        if c.is_empty() || c.len() > 64 || c.chars().any(|ch| ch.is_control()) {
            return Err(format!("Invalid capability '{c}'"));
        }
        capabilities.push(c.to_string());
    }

    if input.endpoints.len() > 32 {
        return Err("Custom plugin manifest declares too many endpoints (max 32)".to_string());
    }
    let mut endpoints = Vec::new();
    for ep in &input.endpoints {
        let e = ep.trim();
        if !e.starts_with('/') || e.len() > 256 || e.chars().any(|ch| ch.is_whitespace() || ch.is_control()) {
            return Err(format!("Invalid endpoint path '{e}'; must start with '/'"));
        }
        endpoints.push(e.to_string());
    }

    if input.ui_slots.len() > 16 {
        return Err("Custom plugin manifest declares too many UI slots (max 16)".to_string());
    }
    let ui_slots_bytes = serde_json::to_vec(&input.ui_slots)
        .map_err(|e| format!("Invalid uiSlots JSON: {e}"))?;
    if ui_slots_bytes.len() > MAX_UI_SLOTS_JSON_BYTES {
        return Err(format!(
            "Custom plugin manifest uiSlots exceeds {} bytes limit",
            MAX_UI_SLOTS_JSON_BYTES
        ));
    }

    if let Some(ref mut ext) = input.external_service {
        // C1: Strip server-side secret directives from all user-submitted / remote custom manifests.
        if let serde_json::Value::Object(map) = ext {
            map.remove("authToken");
            map.remove("authTokenEnv");
            // H2: Validate baseUrl and disallow loopback/RFC1918/ULA unless allowlisted via EMIFY_PLUGIN_ALLOWED_HOSTS.
            if let Some(base_url) = map
                .get("baseUrl")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let allow_private = Url::parse(base_url)
                    .ok()
                    .and_then(|u| u.host_str().map(is_host_allowlisted_for_custom_plugin))
                    .unwrap_or(false);
                validate_external_plugin_url_static_with_policy(base_url, allow_private)?;
            }
        }
        let ext_bytes = serde_json::to_vec(ext)
            .map_err(|e| format!("Invalid externalService JSON: {e}"))?;
        if ext_bytes.len() > MAX_UI_SLOTS_JSON_BYTES {
            return Err(format!(
                "Custom plugin manifest externalService exceeds {} bytes limit",
                MAX_UI_SLOTS_JSON_BYTES
            ));
        }
    }
    if let Some(ref schema) = input.settings_schema {
        if schema.len() > 32 {
            return Err("Custom plugin manifest declares too many settingsSchema fields (max 32)".to_string());
        }
        let schema_bytes = serde_json::to_vec(schema)
            .map_err(|e| format!("Invalid settingsSchema JSON: {e}"))?;
        if schema_bytes.len() > MAX_UI_SLOTS_JSON_BYTES {
            return Err(format!(
                "Custom plugin manifest settingsSchema exceeds {} bytes limit",
                MAX_UI_SLOTS_JSON_BYTES
            ));
        }
    }
    if let Some(ref actions) = input.actions {
        if actions.len() > 32 {
            return Err("Custom plugin manifest declares too many actions (max 32)".to_string());
        }
        let actions_bytes = serde_json::to_vec(actions)
            .map_err(|e| format!("Invalid actions JSON: {e}"))?;
        if actions_bytes.len() > MAX_UI_SLOTS_JSON_BYTES {
            return Err(format!(
                "Custom plugin manifest actions exceeds {} bytes limit",
                MAX_UI_SLOTS_JSON_BYTES
            ));
        }
    }
    if let Some(ref ui_view) = input.ui_view {
        let ui_view_bytes = serde_json::to_vec(ui_view)
            .map_err(|e| format!("Invalid uiView JSON: {e}"))?;
        if ui_view_bytes.len() > MAX_UI_SLOTS_JSON_BYTES * 2 {
            return Err(format!(
                "Custom plugin manifest uiView exceeds {} bytes limit",
                MAX_UI_SLOTS_JSON_BYTES * 2
            ));
        }
    }

    let mut bundle = build_pack_and_bundle(
        &safe_id,
        &name,
        &version,
        &description,
        "custom",
        "companion",
        permissions,
        capabilities,
        endpoints,
        input.ui_slots,
        true,
        "installed",
    );
    if input.external_service.is_some()
        || input.settings_schema.is_some()
        || input.actions.is_some()
        || input.ui_view.is_some()
    {
        bundle.manifest.external_service = input.external_service;
        bundle.manifest.settings_schema = input.settings_schema;
        bundle.manifest.actions = input.actions;
        bundle.manifest.ui_view = input.ui_view;
        let pack = CanonicalPluginPack {
            id: bundle.manifest.id.clone(),
            name: bundle.manifest.name.clone(),
            version: bundle.manifest.version.clone(),
            description: bundle.manifest.description.clone(),
            origin: bundle.manifest.origin.clone(),
            source: bundle.manifest.source.clone(),
            permissions: bundle.manifest.permissions.clone(),
            capabilities: bundle.capabilities.clone(),
            endpoints: bundle.endpoints.clone(),
            ui_slots: bundle.ui_slots.clone(),
            external_service: bundle.manifest.external_service.clone(),
            settings_schema: bundle.manifest.settings_schema.clone(),
            actions: bundle.manifest.actions.clone(),
            ui_view: bundle.manifest.ui_view.clone(),
        };
        let sha256 = compute_canonical_pack_sha256(&pack)?;
        bundle.manifest.sha256 = sha256.clone();
        bundle.sha256 = sha256;
    }

    if let Some(expected_sha) = input.sha256.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if !expected_sha.eq_ignore_ascii_case(&bundle.sha256) {
            return Err(format!(
                "Manifest sha256 mismatch: expected {expected_sha}, computed {}",
                bundle.sha256
            ));
        }
    }

    Ok(bundle)
}

/// `GET /api/v1/plugins` — returns live manifests for built-in + installed Companion plugins.
/// Accessible with valid Navidrome credentials or in loopback GCI mode.
pub async fn list_plugins(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<CompanionPluginsResponse>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;

    let mut plugins = build_plugin_manifests(
        &state.music_dir,
        &state.updates.releases_dir,
        &state.updates.github_repo,
    );

    let installed = load_installed_manifests(&state.plugins_dir);
    for mut inst in installed {
        redact_manifest_for_client(&mut inst);
        if !plugins.iter().any(|p| p.id == inst.id) {
            plugins.push(inst);
        }
    }

    Ok(Json(CompanionPluginsResponse {
        service: "emify-companion".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        gci_mode: state.auth.is_local_gci_mode(),
        plugins,
    }))
}

/// `GET /api/v1/plugins/catalog` — returns curated official plugin catalog with computed SHA-256
/// and live `installState` (`"builtin" | "installed" | "available"`).
pub async fn get_plugin_catalog(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<CatalogResponse>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;

    let plugins = official_catalog_bundles()
        .into_iter()
        .map(|bundle| {
            let install_state = if bundle.manifest.source == "builtin" {
                "builtin".to_string()
            } else if is_plugin_installed(&state.plugins_dir, &bundle.manifest.id) {
                "installed".to_string()
            } else {
                "available".to_string()
            };
            CatalogPluginEntry {
                id: bundle.manifest.id,
                name: bundle.manifest.name,
                version: bundle.manifest.version,
                description: bundle.manifest.description,
                origin: bundle.manifest.origin,
                source: bundle.manifest.source,
                permissions: bundle.manifest.permissions,
                capabilities: bundle.capabilities,
                endpoints: bundle.endpoints,
                sha256: bundle.sha256,
                install_state,
            }
        })
        .collect();

    Ok(Json(CatalogResponse {
        service: "emify-companion".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        gci_mode: state.auth.is_local_gci_mode(),
        plugins,
    }))
}

/// `POST /api/v1/plugins/install` — installs an official catalog plugin or a validated
/// declarative custom HTTPS manifest into `EMIFY_PLUGINS_DIR/<id>/`.
pub async fn install_plugin(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<InstallPluginRequest>,
) -> Result<(StatusCode, Json<InstallPluginResponse>), (StatusCode, String)> {
    state.auth.verify_mutating_access(&headers).await?;

    if !payload.accept_permissions {
        return Err((
            StatusCode::BAD_REQUEST,
            "Permissions must be explicitly accepted before installing a plugin".to_string(),
        ));
    }

    let catalog_id = payload
        .catalog_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let manifest_url = payload
        .manifest_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let inline_manifest = payload.manifest;

    match (catalog_id, manifest_url, inline_manifest) {
        (Some(id), None, None) => {
            let safe_id = validate_plugin_id(id).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
            let Some(mut bundle) = official_catalog_bundles()
                .into_iter()
                .find(|b| b.manifest.id == safe_id)
            else {
                return Err((
                    StatusCode::NOT_FOUND,
                    format!("Unknown catalog plugin '{safe_id}'"),
                ));
            };

            if bundle.manifest.source == "builtin" {
                bundle.manifest.install_state = "builtin".to_string();
                bundle.manifest.enabled = true;
                let sha256 = bundle.sha256.clone();
                return Ok((
                    StatusCode::OK,
                    Json(InstallPluginResponse {
                        installed: true,
                        already_builtin: true,
                        plugin: bundle.manifest,
                        sha256,
                    }),
                ));
            }

            bundle.manifest.install_state = "installed".to_string();
            bundle.manifest.enabled = true;
            write_bundle_atomic(&state.plugins_dir, &bundle)
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;

            let sha256 = bundle.sha256.clone();
            Ok((
                StatusCode::CREATED,
                Json(InstallPluginResponse {
                    installed: true,
                    already_builtin: false,
                    plugin: bundle.manifest,
                    sha256,
                }),
            ))
        }
        (None, Some(url), None) => {
            let body_bytes = fetch_custom_manifest_https(url).await?;
            let input: CustomManifestInput = serde_json::from_slice(&body_bytes).map_err(|e| {
                (
                    StatusCode::BAD_REQUEST,
                    format!("Invalid custom manifest JSON: {e}"),
                )
            })?;
            let bundle =
                validate_custom_manifest(input).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
            write_bundle_atomic(&state.plugins_dir, &bundle)
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;

            let sha256 = bundle.sha256.clone();
            Ok((
                StatusCode::CREATED,
                Json(InstallPluginResponse {
                    installed: true,
                    already_builtin: false,
                    plugin: bundle.manifest,
                    sha256,
                }),
            ))
        }
        (None, None, Some(input)) => {
            let bundle =
                validate_custom_manifest(input).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
            write_bundle_atomic(&state.plugins_dir, &bundle)
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;

            let sha256 = bundle.sha256.clone();
            Ok((
                StatusCode::CREATED,
                Json(InstallPluginResponse {
                    installed: true,
                    already_builtin: false,
                    plugin: bundle.manifest,
                    sha256,
                }),
            ))
        }
        (None, None, None) => Err((
            StatusCode::BAD_REQUEST,
            "One of catalogId, manifestUrl, or manifest is required".to_string(),
        )),
        _ => Err((
            StatusCode::BAD_REQUEST,
            "Specify only one of catalogId, manifestUrl, or manifest".to_string(),
        )),
    }
}

/// `DELETE /api/v1/plugins/{id}` — removes an installed plugin directory from `EMIFY_PLUGINS_DIR`.
pub async fn delete_plugin(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(raw_id): AxumPath<String>,
) -> Result<Json<DeletePluginResponse>, (StatusCode, String)> {
    state.auth.verify_mutating_access(&headers).await?;

    let safe_id = validate_plugin_id(&raw_id).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    let target_dir = state.plugins_dir.join(&safe_id);

    if !target_dir.exists() {
        if is_core_builtin_id(&safe_id) {
            return Err((
                StatusCode::CONFLICT,
                format!("Cannot delete core built-in plugin '{safe_id}'"),
            ));
        }
        return Err((
            StatusCode::NOT_FOUND,
            format!("Plugin '{safe_id}' is not installed"),
        ));
    }

    // Belt-and-suspenders canonical jail check to prevent symlink escape.
    let canonical_root = tokio::fs::canonicalize(&state.plugins_dir)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("Plugin store error: {e}")))?;
    let canonical_target = tokio::fs::canonicalize(&target_dir)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("Invalid plugin path: {e}")))?;
    if canonical_target.parent() != Some(canonical_root.as_path()) {
        return Err((
            StatusCode::BAD_REQUEST,
            "Plugin path escapes plugin store directory".to_string(),
        ));
    }

    if is_core_builtin_id(&safe_id) {
        return Err((
            StatusCode::CONFLICT,
            format!("Cannot delete core built-in plugin '{safe_id}'"),
        ));
    }

    tokio::fs::remove_dir_all(&canonical_target)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("Failed to remove plugin: {e}")))?;

    if safe_id == "sendspin" {
        state.sendspin.reset().await;
    }

    Ok(Json(DeletePluginResponse {
        deleted: true,
        id: safe_id.clone(),
        message: format!("Plugin '{safe_id}' uninstalled"),
    }))
}

/// `GET /api/v1/plugins/{id}/bundle` — serves the SHA-256 verified declarative JSON bundle
/// with strong `ETag` (`"sha256-..."`) and `304 Not Modified` handling.
pub async fn get_plugin_bundle(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(raw_id): AxumPath<String>,
) -> Result<Response, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;

    let safe_id = validate_plugin_id(&raw_id).map_err(|e| (StatusCode::BAD_REQUEST, e))?;

    let mut bundle = match load_installed_bundle(&state.plugins_dir, &safe_id)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?
    {
        Some(installed) => installed,
        None => {
            let builtin = build_builtin_bundles(
                &state.music_dir,
                &state.updates.releases_dir,
                &state.updates.github_repo,
            )
            .into_iter()
            .find(|b| b.manifest.id == safe_id);

            if let Some(b) = builtin {
                b
            } else if let Some(cat) = official_catalog_bundles()
                .into_iter()
                .find(|b| b.manifest.id == safe_id)
            {
                cat
            } else {
                return Err((
                    StatusCode::NOT_FOUND,
                    format!("Plugin bundle '{safe_id}' not found"),
                ));
            }
        }
    };

    // H1: Always redact server-side secret fields before returning bundle JSON to clients.
    redact_manifest_for_client(&mut bundle.manifest);

    let etag_value = format!("\"sha256-{}\"", bundle.sha256);
    let etag_header = HeaderValue::from_str(&etag_value)
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Invalid ETag".to_string()))?;

    if let Some(inm) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    {
        if etag_matches(inm, &etag_value) {
            let mut resp = StatusCode::NOT_MODIFIED.into_response();
            resp.headers_mut().insert(header::ETAG, etag_header);
            return Ok(resp);
        }
    }

    let mut resp = Json(bundle).into_response();
    let hdrs = resp.headers_mut();
    hdrs.insert(header::ETAG, etag_header);
    hdrs.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, must-revalidate"),
    );
    Ok(resp)
}

fn load_installed_manifest_by_id(
    plugins_dir: &Path,
    id: &str,
) -> Result<Option<CompanionPluginManifest>, String> {
    let safe_id = validate_plugin_id(id)?;
    if is_core_builtin_id(&safe_id) {
        return Ok(None);
    }
    let manifest_path = plugins_dir.join(&safe_id).join("manifest.json");
    if !manifest_path.is_file() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(&manifest_path)
        .map_err(|e| format!("Failed to read plugin manifest: {e}"))?;
    let mut manifest: CompanionPluginManifest =
        serde_json::from_str(&raw).map_err(|e| format!("Corrupt plugin manifest JSON: {e}"))?;
    if manifest.id != safe_id {
        return Err("Plugin manifest ID mismatch".to_string());
    }
    manifest.install_state = "installed".to_string();
    manifest.enabled = true;
    Ok(Some(manifest))
}

fn validate_plugin_invoke_header_name(raw_name: &str) -> Result<HeaderName, String> {
    let trimmed = raw_name.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("Plugin auth header name must be between 1 and 64 characters".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "cookie"
            | "set-cookie"
            | "host"
            | "content-length"
            | "transfer-encoding"
            | "connection"
            | "x-emify-user"
            | "x-emify-pass"
            | "x-forwarded-for"
            | "x-real-ip"
            | "x-plex-token"
            | "x-jam-token"
            | "x-jam-host-token"
    ) {
        return Err(format!("Header '{trimmed}' is not permitted for plugin invocation"));
    }
    HeaderName::from_bytes(lower.as_bytes())
        .map_err(|e| format!("Invalid plugin auth header name '{trimmed}': {e}"))
}

fn join_external_plugin_path(base: &Url, raw_path: Option<&str>) -> Result<Url, String> {
    let Some(path) = raw_path.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(base.clone());
    };
    if !path.starts_with('/') || path.starts_with("//") {
        return Err("Invoke path must start with a single '/'".to_string());
    }
    if path.len() > 1024 || path.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("Invoke path contains invalid characters or exceeds 1024 chars".to_string());
    }
    if path.split('/').any(|seg| seg == "..") {
        return Err("Invoke path must not contain '..' traversal segments".to_string());
    }

    let mut target = base.clone();
    let base_path = base.path().trim_end_matches('/');
    let (path_only, query_opt) = match path.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (path, None),
    };
    let combined_path = format!("{base_path}{path_only}");
    target.set_path(&combined_path);
    target.set_query(query_opt);
    target.set_fragment(None);

    if target.origin() != base.origin() {
        return Err("Invoke path attempted to change target origin".to_string());
    }
    Ok(target)
}

/// `POST /api/v1/plugins/{id}/invoke` — authenticated sidecar proxy for installed
/// GamifyAPI v2 external plugins.
///
/// Security invariants:
/// - Requires `verify_mutating_access` (Navidrome user or loopback GCI mode).
/// - Loads installed manifest by validated plugin ID and validates `externalService.baseUrl`
///   with SSRF + DNS checks (`http://` only for loopback/RFC1918 LAN; `https://` for public;
///   always blocks cloud metadata `169.254.169.254`, link-local, and non-http(s) schemes).
/// - Uses a no-redirect reqwest client with 15s timeout and DNS-pinned addresses.
/// - Forwards ONLY the requested JSON body and optional explicit plugin-specific header;
///   NEVER forwards Navidrome/Companion auth headers or cookies.
pub async fn invoke_external_plugin(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(raw_id): AxumPath<String>,
    Json(payload): Json<InvokeExternalPluginRequest>,
) -> Result<(StatusCode, Json<InvokeExternalPluginResponse>), (StatusCode, String)> {
    state.auth.verify_mutating_access(&headers).await?;

    let safe_id = validate_plugin_id(&raw_id).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    let manifest = load_installed_manifest_by_id(&state.plugins_dir, &safe_id)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                format!("Installed plugin '{safe_id}' not found"),
            )
        })?;

    let ext = manifest.external_service.as_ref().ok_or_else(|| {
        (
            StatusCode::BAD_REQUEST,
            format!("Plugin '{safe_id}' does not declare an externalService"),
        )
    })?;
    let base_url_raw = ext
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            (
                StatusCode::BAD_REQUEST,
                format!("Plugin '{safe_id}' externalService.baseUrl is missing"),
            )
        })?;

    let allow_private = if manifest.origin == "custom" {
        Url::parse(base_url_raw)
            .ok()
            .and_then(|u| u.host_str().map(is_host_allowlisted_for_custom_plugin))
            .unwrap_or(false)
    } else {
        true
    };
    let (base_url, resolved_addrs) =
        validate_external_plugin_url_with_dns_policy(base_url_raw, allow_private)
            .await
            .map_err(|e| (StatusCode::BAD_REQUEST, e))?;

    let target_url = join_external_plugin_path(&base_url, payload.path.as_deref())
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;

    let method_str = payload
        .method
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("POST")
        .to_ascii_uppercase();
    let req_method = match method_str.as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "DELETE" => reqwest::Method::DELETE,
        other => {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("Unsupported invoke method '{other}'; only GET, POST, and DELETE are allowed"),
            ));
        }
    };

    // Resolve optional explicit plugin-specific header, or inject server-configured sidecar token
    // from operator-provisioned externalService.authToken / EMIFY_PLUGIN_TOKEN_* authTokenEnv
    // (NEVER reads Navidrome auth headers or arbitrary process env vars).
    let server_token_fallback: Option<String> = resolve_operator_plugin_token(ext);
    let explicit_val = payload
        .auth_header_value
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let effective_auth_val = explicit_val.or(server_token_fallback);

    let plugin_header: Option<(HeaderName, HeaderValue)> = match effective_auth_val.as_deref() {
        Some(val_str) => {
            let raw_name = payload
                .auth_header_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    ext.get("authHeader")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or("X-Sidecar-Token");
            let h_name = validate_plugin_invoke_header_name(raw_name)
                .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
            let h_val = HeaderValue::from_str(val_str).map_err(|_| {
                (
                    StatusCode::BAD_REQUEST,
                    "Invalid characters in authHeaderValue".to_string(),
                )
            })?;
            Some((h_name, h_val))
        }
        None => None,
    };

    let host = base_url
        .host_str()
        .ok_or_else(|| (StatusCode::BAD_REQUEST, "URL must contain a valid host".to_string()))?
        .to_string();

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .resolve_to_addrs(&host, &resolved_addrs)
        .build()
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("HTTP client error: {e}"),
            )
        })?;

    let mut req_builder = client
        .request(req_method.clone(), target_url)
        .header(header::ACCEPT, "application/json, text/plain;q=0.9");

    if let Some((h_name, h_val)) = plugin_header {
        req_builder = req_builder.header(h_name, h_val);
    }

    if req_method == reqwest::Method::POST {
        if let Some(ref body_json) = payload.body {
            req_builder = req_builder.json(body_json);
        }
    }

    let resp = req_builder.send().await.map_err(|e| {
        (
            StatusCode::BAD_GATEWAY,
            format!("External plugin request failed: {e}"),
        )
    })?;

    let upstream_status = resp.status();
    if let Some(len) = resp.content_length() {
        if len > MAX_CUSTOM_MANIFEST_BYTES as u64 {
            return Err((
                StatusCode::BAD_GATEWAY,
                format!("External plugin response exceeds {MAX_CUSTOM_MANIFEST_BYTES} bytes limit"),
            ));
        }
    }

    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| {
            (
                StatusCode::BAD_GATEWAY,
                format!("Failed reading external plugin response: {e}"),
            )
        })?;
        if buf.len().saturating_add(chunk.len()) > MAX_CUSTOM_MANIFEST_BYTES {
            return Err((
                StatusCode::BAD_GATEWAY,
                format!("External plugin response exceeds {MAX_CUSTOM_MANIFEST_BYTES} bytes limit"),
            ));
        }
        buf.extend_from_slice(&chunk);
    }

    let (data, text) = if buf.is_empty() {
        (None, None)
    } else if let Ok(json_val) = serde_json::from_slice::<serde_json::Value>(&buf) {
        (Some(json_val), None)
    } else {
        (None, Some(String::from_utf8_lossy(&buf).into_owned()))
    };

    let response_status = if upstream_status == StatusCode::NO_CONTENT {
        StatusCode::OK
    } else {
        StatusCode::from_u16(upstream_status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY)
    };

    Ok((
        response_status,
        Json(InvokeExternalPluginResponse {
            plugin_id: safe_id,
            ok: upstream_status.is_success(),
            status: upstream_status.as_u16(),
            data,
            text,
        }),
    ))
}

/// Strips server-only secret fields (`authToken`, `authTokenEnv`) from `externalService`
/// before returning a manifest to browser clients.
pub(crate) fn redact_manifest_for_client(manifest: &mut CompanionPluginManifest) {
    if let Some(serde_json::Value::Object(map)) = manifest.external_service.as_mut() {
        let had_secret =
            map.remove("authToken").is_some() | map.remove("authTokenEnv").is_some();
        if had_secret {
            map.insert("hasServerAuth".to_string(), serde_json::Value::Bool(true));
        }
    }
}

/// Internal helper allowing Companion modules (e.g. `localize.rs`) to invoke an installed
/// Gamify API v2 external sidecar plugin with full SSRF protection and server-side token injection.
pub async fn invoke_installed_plugin_json(
    plugins_dir: &Path,
    plugin_id: &str,
    method: &str,
    path: &str,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let safe_id = validate_plugin_id(plugin_id)?;
    let manifest = load_installed_manifest_by_id(plugins_dir, &safe_id)?
        .ok_or_else(|| format!("Installed plugin '{safe_id}' not found"))?;
    let ext = manifest
        .external_service
        .as_ref()
        .ok_or_else(|| format!("Plugin '{safe_id}' does not declare externalService"))?;
    let base_url_raw = ext
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("Plugin '{safe_id}' externalService.baseUrl is missing"))?;

    let (base_url, resolved_addrs) = validate_external_plugin_url_with_dns(base_url_raw).await?;
    let target_url = join_external_plugin_path(&base_url, Some(path))?;

    let req_method = match method.trim().to_ascii_uppercase().as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "DELETE" => reqwest::Method::DELETE,
        other => return Err(format!("Unsupported method '{other}'")),
    };

    let host = base_url
        .host_str()
        .ok_or_else(|| "URL must contain a valid host".to_string())?
        .to_string();

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .resolve_to_addrs(&host, &resolved_addrs)
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let mut req_builder = client
        .request(req_method.clone(), target_url)
        .header(header::ACCEPT, "application/json");

    let server_token: Option<String> = resolve_operator_plugin_token(ext);
    if let Some(tok) = server_token {
        let raw_name = ext
            .get("authHeader")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("X-Sidecar-Token");
        if let (Ok(h_name), Ok(h_val)) = (
            validate_plugin_invoke_header_name(raw_name),
            HeaderValue::from_str(&tok),
        ) {
            req_builder = req_builder.header(h_name, h_val);
        }
    }

    if req_method == reqwest::Method::POST {
        if let Some(ref b) = body {
            req_builder = req_builder.json(b);
        }
    }

    let resp = req_builder
        .send()
        .await
        .map_err(|e| format!("Sidecar request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Sidecar returned HTTP {}", resp.status()));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| format!("Invalid sidecar JSON: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_plugin_manifests_exposes_core_builtins_without_downloader() {
        let existing_dir = tempfile::tempdir().unwrap();

        let ready = build_plugin_manifests(
            existing_dir.path(),
            existing_dir.path(),
            "owner/repo",
        );
        assert_eq!(ready.len(), 3);
        assert!(ready.iter().any(|p| p.id == "cast-dlna"));
        assert!(ready.iter().any(|p| p.id == "rich-scrobble"));
        assert!(ready.iter().any(|p| p.id == "local-updater"));
    }

    #[test]
    fn validate_plugin_id_rejects_traversal_and_invalid_chars() {
        assert!(validate_plugin_id("sendspin").is_ok());
        assert!(validate_plugin_id("picard-tagger").is_ok());
        assert!(validate_plugin_id("plugin123").is_ok());
        assert!(validate_plugin_id("").is_err());
        assert!(validate_plugin_id("../etc").is_err());
        assert!(validate_plugin_id("a/b").is_err());
        assert!(validate_plugin_id("a\\b").is_err());
        assert!(validate_plugin_id("Upper").is_err());
        assert!(validate_plugin_id("-leading").is_err());
        assert!(validate_plugin_id("trailing-").is_err());
        assert!(validate_plugin_id("has_underscore").is_err());
        assert!(validate_plugin_id("has.dot").is_err());
    }

    #[test]
    fn ssrf_guard_blocks_non_https_and_private_targets() {
        assert!(validate_external_url_static("https://example.com/plugin.json", true).is_ok());
        assert!(validate_external_url_static("http://example.com/plugin.json", true).is_err());
        assert!(validate_external_url_static("file:///etc/passwd", true).is_err());
        assert!(validate_external_url_static("https://localhost/p.json", true).is_err());
        assert!(validate_external_url_static("https://127.0.0.1/p.json", true).is_err());
        assert!(validate_external_url_static("https://169.254.169.254/latest/meta-data", true).is_err());
        assert!(validate_external_url_static("https://192.168.1.10/p.json", true).is_err());
        assert!(validate_external_url_static("https://10.0.0.5/p.json", true).is_err());
        assert!(validate_external_url_static("https://172.16.0.1/p.json", true).is_err());
        assert!(validate_external_url_static("https://[::1]/p.json", true).is_err());
        assert!(validate_external_url_static("https://0x7f000001/p.json", true).is_err());
        assert!(validate_external_url_static("https://metadata.google.internal/x", true).is_err());
        assert!(validate_external_url_static("https://user:pass@example.com/p.json", true).is_err());
    }

    #[test]
    fn external_plugin_url_guard_blocks_metadata_and_schemes_allows_loopback_and_public_https() {
        // Blocked: cloud metadata & link-local (both http and https)
        assert!(validate_external_plugin_url_static("http://169.254.169.254/latest/meta-data").is_err());
        assert!(validate_external_plugin_url_static("https://169.254.169.254/latest/meta-data").is_err());
        assert!(validate_external_plugin_url_static("http://169.254.0.1/").is_err());
        assert!(validate_external_plugin_url_static("http://[fe80::1]/").is_err());
        assert!(validate_external_plugin_url_static("https://metadata.google.internal/computeMetadata/v1/").is_err());

        // Blocked: non-http(s) schemes and embedded credentials
        assert!(validate_external_plugin_url_static("file:///etc/passwd").is_err());
        assert!(validate_external_plugin_url_static("javascript:alert(1)").is_err());
        assert!(validate_external_plugin_url_static("ftp://127.0.0.1/file").is_err());
        assert!(validate_external_plugin_url_static("https://user:pass@api.example.com").is_err());

        // Blocked: plain http:// to public host / public IP
        assert!(validate_external_plugin_url_static("http://api.example.com/v1").is_err());
        assert!(validate_external_plugin_url_static("http://8.8.8.8/v1").is_err());

        // Allowed: loopback and RFC1918 LAN over http://
        assert!(validate_external_plugin_url_static("http://127.0.0.1:8123").is_ok());
        assert!(validate_external_plugin_url_static("http://localhost:8123/api").is_ok());
        assert!(validate_external_plugin_url_static("http://[::1]:8123").is_ok());
        assert!(validate_external_plugin_url_static("http://192.168.1.42:9000").is_ok());
        assert!(validate_external_plugin_url_static("http://10.0.0.15:9000").is_ok());
        assert!(validate_external_plugin_url_static("http://172.16.4.2:9000").is_ok());

        // Allowed: public https://
        assert!(validate_external_plugin_url_static("https://api.example.com/v2").is_ok());
    }

    #[test]
    fn extended_companion_plugin_manifest_serde_round_trip() {
        let manifest = CompanionPluginManifest {
            id: "lyrics-sidecar".to_string(),
            name: "Lyrics Sidecar".to_string(),
            version: "2.0.0".to_string(),
            description: "External lyrics enrichment sidecar".to_string(),
            enabled: true,
            capabilities: vec!["external-actions".to_string()],
            endpoints: vec!["/api/v1/plugins/lyrics-sidecar/invoke".to_string()],
            origin: "custom".to_string(),
            source: "companion".to_string(),
            permissions: vec!["companion-proxy".to_string()],
            install_state: "installed".to_string(),
            sha256: "abc123".to_string(),
            external_service: Some(serde_json::json!({
                "baseUrl": "http://127.0.0.1:8123",
                "healthPath": "/health",
                "authHeader": "X-Plugin-Key"
            })),
            settings_schema: Some(vec![serde_json::json!({
                "key": "apiKey",
                "label": "API Key",
                "type": "secret",
                "placeholder": "Enter key"
            })]),
            actions: Some(vec![serde_json::json!({
                "id": "fetch-lyrics",
                "label": "Fetch Lyrics",
                "slot": "track-menu",
                "method": "POST",
                "path": "/lyrics",
                "payloadTemplate": {
                    "title": "{{track.title}}",
                    "artist": "{{track.artist}}"
                }
            })]),
            ui_view: None,
            config: Some(serde_json::json!({ "mirrors": ["https://example.invalid"] })),
        };
        let mut redacted = manifest.clone();
        redacted.external_service = Some(serde_json::json!({
            "baseUrl": "http://127.0.0.1:4535",
            "authHeader": "X-Sidecar-Token",
            "authToken": "super-secret-token",
            "authTokenEnv": "EMIFY_SIDECAR_TOKEN"
        }));
        redact_manifest_for_client(&mut redacted);
        let ext = redacted.external_service.as_ref().unwrap();
        assert!(ext.get("authToken").is_none());
        assert!(ext.get("authTokenEnv").is_none());
        assert_eq!(ext.get("hasServerAuth").and_then(|v| v.as_bool()), Some(true));

        let json_str = serde_json::to_string(&manifest).expect("serialize extended manifest");
        assert!(json_str.contains("\"externalService\""));
        assert!(json_str.contains("\"settingsSchema\""));
        assert!(json_str.contains("\"actions\""));

        let decoded: CompanionPluginManifest =
            serde_json::from_str(&json_str).expect("deserialize extended manifest");
        assert_eq!(decoded, manifest);

        // Backwards-compatible deserialization when v2 optional fields are omitted
        let minimal_json = serde_json::json!({
            "id": "legacy-plugin",
            "name": "Legacy",
            "version": "1.0.0",
            "description": "Old manifest",
            "enabled": true,
            "capabilities": [],
            "endpoints": []
        });
        let legacy: CompanionPluginManifest =
            serde_json::from_value(minimal_json).expect("deserialize legacy manifest");
        assert!(legacy.external_service.is_none());
        assert!(legacy.settings_schema.is_none());
        assert!(legacy.actions.is_none());
    }

    #[test]
    fn invoke_header_and_path_guards_block_auth_leaks_and_traversal() {
        assert!(validate_plugin_invoke_header_name("X-Plugin-Key").is_ok());
        assert!(validate_plugin_invoke_header_name("Authorization").is_ok());
        assert!(validate_plugin_invoke_header_name("Cookie").is_err());
        assert!(validate_plugin_invoke_header_name("X-Emify-User").is_err());
        assert!(validate_plugin_invoke_header_name("X-Emify-Pass").is_err());
        assert!(validate_plugin_invoke_header_name("Host").is_err());

        let base = Url::parse("http://127.0.0.1:8123/base").unwrap();
        let joined = join_external_plugin_path(&base, Some("/enrich?mode=fast")).unwrap();
        assert_eq!(joined.as_str(), "http://127.0.0.1:8123/base/enrich?mode=fast");
        assert!(join_external_plugin_path(&base, Some("//169.254.169.254/latest")).is_err());
        assert!(join_external_plugin_path(&base, Some("/../secret")).is_err());
        assert!(join_external_plugin_path(&base, Some("relative")).is_err());
    }

    #[test]
    fn c1_h2_custom_manifest_strips_secrets_and_blocks_imds_and_private_targets() {
        // H2: AWS IPv6 IMDS & Azure/EC2 metadata domains always blocked
        assert!(validate_external_plugin_url_static("http://[fd00:ec2::254]/latest/meta-data").is_err());
        assert!(validate_external_plugin_url_static("https://[fd00:ec2::254]/latest/meta-data").is_err());
        assert!(validate_external_plugin_url_static("https://metadata.azure.com/metadata/instance").is_err());
        assert!(validate_external_plugin_url_static("https://instance-data.ec2.internal/latest").is_err());

        // H2: Custom plugin policy (allow_private_lan = false) blocks loopback/RFC1918/ULA
        assert!(validate_external_plugin_url_static_with_policy("http://127.0.0.1:8123", false).is_err());
        assert!(validate_external_plugin_url_static_with_policy("https://192.168.1.10:8443", false).is_err());
        assert!(validate_external_plugin_url_static_with_policy("https://[fd12:3456::1]:8443", false).is_err());
        assert!(validate_external_plugin_url_static_with_policy("https://api.example.com/v2", false).is_ok());

        // Host allowlist matching helper
        assert!(is_host_allowlisted_in_str("127.0.0.1", Some("127.0.0.1, sidecar.local")));
        assert!(is_host_allowlisted_in_str("SIDECAR.LOCAL.", Some("127.0.0.1, sidecar.local")));
        assert!(!is_host_allowlisted_in_str("10.0.0.5", Some("127.0.0.1, sidecar.local")));

        // C1: validate_custom_manifest strips authToken and authTokenEnv
        let input = CustomManifestInput {
            id: "ext-test".to_string(),
            name: "Ext Test".to_string(),
            version: "1.0.0".to_string(),
            description: "Test custom plugin".to_string(),
            permissions: vec!["companion-proxy".to_string()],
            capabilities: vec![],
            endpoints: vec![],
            ui_slots: vec![],
            external_service: Some(serde_json::json!({
                "baseUrl": "https://api.example.com/v2",
                "authToken": "leaked-token",
                "authTokenEnv": "EMIFY_SHARE_SECRET"
            })),
            settings_schema: None,
            actions: None,
            ui_view: None,
            sha256: None,
        };
        let bundle = validate_custom_manifest(input).expect("valid public https custom manifest");
        let ext = bundle.manifest.external_service.as_ref().unwrap();
        assert!(ext.get("authToken").is_none());
        assert!(ext.get("authTokenEnv").is_none());

        // C1: resolve_operator_plugin_token rejects non-EMIFY_PLUGIN_TOKEN_ env vars
        let forbidden_env = serde_json::json!({
            "baseUrl": "https://api.example.com",
            "authTokenEnv": "PATH"
        });
        assert!(resolve_operator_plugin_token(&forbidden_env).is_none());
    }
}
