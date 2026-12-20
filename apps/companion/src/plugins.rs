use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::time::Duration;

use axum::{
    extract::{Path as AxumPath, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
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
    pub description: String,
    pub enabled: bool,
    pub capabilities: Vec<String>,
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

fn verify_bundle_integrity(bundle: &PluginBundle) -> Result<(), String> {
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
    };
    let expected = compute_canonical_pack_sha256(&pack)?;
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

fn validate_custom_manifest(input: CustomManifestInput) -> Result<PluginBundle, String> {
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

    let bundle = build_pack_and_bundle(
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
    for inst in installed {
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

    let bundle = match load_installed_bundle(&state.plugins_dir, &safe_id)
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
        assert!(ready.iter().all(|p| p.id != "yubal-ingest"));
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
}
