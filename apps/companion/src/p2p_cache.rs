use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;
use url::{Host, Url};

use crate::AppState;

/// Maximum offline manifest items accepted per peer device.
pub const MAX_MANIFEST_ITEMS: usize = 5_000;
/// Maximum active peers retained simultaneously in memory.
pub const MAX_PEERS: usize = 256;
/// Stale peer eviction TTL (10 minutes).
pub const PEER_TTL: Duration = Duration::from_secs(600);

const MAX_DEVICE_ID_LEN: usize = 128;
const MAX_DEVICE_NAME_LEN: usize = 128;
const MAX_ENDPOINT_LEN: usize = 512;
const MAX_TRACK_ID_LEN: usize = 256;
const MAX_CODEC_LEN: usize = 32;

/// Single offline-cached track advertised by a LAN peer device.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct P2pManifestItem {
    pub track_id: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub codec: String,
}

/// Request body for `POST /api/v1/p2p/manifest`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct P2pManifestRequest {
    pub device_id: String,
    pub device_name: String,
    pub lan_endpoint: String,
    pub items: Vec<P2pManifestItem>,
}

/// Response body for `POST /api/v1/p2p/manifest`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct P2pManifestResponse {
    pub device_id: String,
    pub accepted_items: usize,
    pub updated_at: String,
}

/// Query string for `GET /api/v1/p2p/peers`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct P2pPeersQuery {
    #[serde(default)]
    pub track_id: Option<String>,
}

/// Peer descriptor returned by `GET /api/v1/p2p/peers`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct P2pPeerEntry {
    pub device_id: String,
    pub device_name: String,
    pub lan_endpoint: String,
    pub item_count: usize,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_item: Option<P2pManifestItem>,
}

/// Response body for `GET /api/v1/p2p/peers`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct P2pPeersResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_id: Option<String>,
    pub peers: Vec<P2pPeerEntry>,
    pub count: usize,
}

#[derive(Debug, Clone)]
struct StoredPeer {
    device_id: String,
    device_name: String,
    lan_endpoint: String,
    owner_user: String,
    items: HashMap<String, P2pManifestItem>,
    updated_at: String,
    last_seen: Instant,
}

/// Thread-safe, zero-background-task in-memory registry of LAN P2P offline cache peers.
#[derive(Clone, Default)]
pub struct P2pCacheRegistry {
    peers: Arc<RwLock<HashMap<String, StoredPeer>>>,
}

impl P2pCacheRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    fn prune_map(map: &mut HashMap<String, StoredPeer>, now: Instant) {
        map.retain(|_, peer| now.saturating_duration_since(peer.last_seen) <= PEER_TTL);
    }

    /// Prune peers whose last manifest update is older than `PEER_TTL` (10 minutes).
    pub async fn prune_stale_peers(&self) -> usize {
        let mut guard = self.peers.write().await;
        let before = guard.len();
        Self::prune_map(&mut guard, Instant::now());
        before.saturating_sub(guard.len())
    }
}

/// Strictly validates a 64-character hexadecimal SHA-256 digest.
pub fn is_valid_sha256_hex(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Strictly validates a peer device ID (ASCII alphanumeric, `-`, `_`, `.`; max 128 chars).
pub fn validate_device_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_DEVICE_ID_LEN {
        return Err("deviceId must be between 1 and 128 characters".to_string());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
    {
        return Err("deviceId contains invalid characters".to_string());
    }
    Ok(trimmed.to_string())
}

fn is_allowed_ipv4(v4: std::net::Ipv4Addr) -> bool {
    if v4.is_link_local() || v4.is_multicast() || v4.is_unspecified() || v4.is_broadcast() {
        return false;
    }
    v4.is_private() || v4.is_loopback()
}

fn is_allowed_ipv6(v6: std::net::Ipv6Addr) -> bool {
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return is_allowed_ipv4(mapped);
    }
    let seg0 = v6.segments()[0];
    // Explicitly block link-local fe80::/10, multicast, and unspecified addresses.
    if (seg0 & 0xffc0) == 0xfe80 || v6.is_multicast() || v6.is_unspecified() {
        return false;
    }
    let is_ula = (seg0 & 0xfe00) == 0xfc00;
    v6.is_loopback() || is_ula
}

fn is_allowed_lan_domain(domain: &str) -> bool {
    let host = domain.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    if host == "metadata.google.internal"
        || host == "metadata.internal"
        || host.ends_with(".metadata.google.internal")
        || host.contains("169.254.169.254")
    {
        return false;
    }
    if host == "localhost" {
        return true;
    }
    if let Some(prefix) = host
        .strip_suffix(".local")
        .or_else(|| host.strip_suffix(".lan"))
        .or_else(|| host.strip_suffix(".home.arpa"))
    {
        return !prefix.is_empty()
            && prefix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'));
    }
    false
}

/// Strictly validates that a P2P `lanEndpoint` URL uses `http` or `https`, has no embedded
/// credentials/fragments/queries, and targets ONLY private RFC1918, loopback, IPv6 ULA, or
/// local mDNS/LAN hostnames (rejects public internet and cloud metadata IPs like `169.254.169.254`).
pub fn validate_lan_endpoint(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_ENDPOINT_LEN {
        return Err("lanEndpoint must be between 1 and 512 characters".to_string());
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("lanEndpoint must not contain whitespace or control characters".to_string());
    }

    let parsed =
        Url::parse(trimmed).map_err(|e| format!("Invalid lanEndpoint URL: {e}"))?;

    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("lanEndpoint must use http or https scheme".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("lanEndpoint must not include credentials".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("lanEndpoint must not include query parameters or fragments".to_string());
    }

    let allowed = match parsed.host() {
        Some(Host::Ipv4(v4)) => is_allowed_ipv4(v4),
        Some(Host::Ipv6(v6)) => is_allowed_ipv6(v6),
        Some(Host::Domain(domain)) => is_allowed_lan_domain(domain),
        None => false,
    };

    if !allowed {
        return Err(
            "lanEndpoint must target a private RFC1918, loopback, or local LAN host".to_string(),
        );
    }

    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

fn normalize_manifest_items(
    raw_items: Vec<P2pManifestItem>,
) -> Result<HashMap<String, P2pManifestItem>, (StatusCode, String)> {
    if raw_items.len() > MAX_MANIFEST_ITEMS {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("Manifest cannot exceed {MAX_MANIFEST_ITEMS} items"),
        ));
    }

    let mut items = HashMap::with_capacity(raw_items.len());
    for item in raw_items {
        let track_id = item.track_id.trim();
        if track_id.is_empty() || track_id.len() > MAX_TRACK_ID_LEN {
            return Err((
                StatusCode::BAD_REQUEST,
                "Each manifest item must have a valid trackId (1..=256 chars)".to_string(),
            ));
        }
        let sha_trimmed = item.sha256.trim();
        if !is_valid_sha256_hex(sha_trimmed) {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("Invalid sha256 digest for trackId '{track_id}' (expected 64-char hex)"),
            ));
        }
        let codec = item.codec.trim().to_ascii_lowercase();
        if codec.is_empty()
            || codec.len() > MAX_CODEC_LEN
            || !codec
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("Invalid codec for trackId '{track_id}'"),
            ));
        }
        items.insert(
            track_id.to_string(),
            P2pManifestItem {
                track_id: track_id.to_string(),
                sha256: sha_trimmed.to_ascii_lowercase(),
                size_bytes: item.size_bytes,
                codec,
            },
        );
    }

    Ok(items)
}

/// `POST /api/v1/p2p/manifest` — Device advertises its offline-cached track manifest.
pub async fn register_manifest(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<P2pManifestRequest>,
) -> Result<(StatusCode, Json<P2pManifestResponse>), (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let is_gci = state.auth.is_local_gci_mode();

    let device_id =
        validate_device_id(&payload.device_id).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    let device_name: String = payload
        .device_name
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_DEVICE_NAME_LEN)
        .collect();
    if device_name.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "deviceName must not be empty".to_string(),
        ));
    }

    let lan_endpoint =
        validate_lan_endpoint(&payload.lan_endpoint).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    let items = normalize_manifest_items(payload.items)?;
    let accepted_items = items.len();
    let updated_at = Utc::now().to_rfc3339();
    let now = Instant::now();

    let mut guard = state.p2p_cache.peers.write().await;
    P2pCacheRegistry::prune_map(&mut guard, now);

    if let Some(existing) = guard.get(&device_id) {
        if !is_gci && existing.owner_user != creds.username {
            return Err((
                StatusCode::FORBIDDEN,
                "Cannot overwrite a peer manifest registered by another user".to_string(),
            ));
        }
    } else if guard.len() >= MAX_PEERS {
        return Err((
            StatusCode::TOO_MANY_REQUESTS,
            format!("Maximum active P2P peer limit ({MAX_PEERS}) reached"),
        ));
    }

    guard.insert(
        device_id.clone(),
        StoredPeer {
            device_id: device_id.clone(),
            device_name,
            lan_endpoint,
            owner_user: creds.username,
            items,
            updated_at: updated_at.clone(),
            last_seen: now,
        },
    );

    Ok((
        StatusCode::OK,
        Json(P2pManifestResponse {
            device_id,
            accepted_items,
            updated_at,
        }),
    ))
}

/// `GET /api/v1/p2p/peers?trackId=<id>` — Lists active LAN peers (optionally filtered by `trackId`).
pub async fn list_peers(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<P2pPeersQuery>,
) -> Result<Json<P2pPeersResponse>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;

    let filter_track_id = query
        .track_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let now = Instant::now();
    let mut guard = state.p2p_cache.peers.write().await;
    P2pCacheRegistry::prune_map(&mut guard, now);

    let mut peers: Vec<P2pPeerEntry> = guard
        .values()
        .filter_map(|peer| {
            let matched_item = match filter_track_id.as_deref() {
                Some(tid) => Some(peer.items.get(tid)?.clone()),
                None => None,
            };
            Some(P2pPeerEntry {
                device_id: peer.device_id.clone(),
                device_name: peer.device_name.clone(),
                lan_endpoint: peer.lan_endpoint.clone(),
                item_count: peer.items.len(),
                updated_at: peer.updated_at.clone(),
                matched_item,
            })
        })
        .collect();

    peers.sort_by(|a, b| a.device_id.cmp(&b.device_id));
    let count = peers.len();

    Ok(Json(P2pPeersResponse {
        track_id: filter_track_id,
        peers,
        count,
    }))
}

/// `DELETE /api/v1/p2p/manifest/{deviceId}` — Deregisters a LAN peer manifest.
pub async fn delete_manifest(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(raw_device_id): Path<String>,
) -> Result<StatusCode, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let is_gci = state.auth.is_local_gci_mode();
    let device_id =
        validate_device_id(&raw_device_id).map_err(|e| (StatusCode::BAD_REQUEST, e))?;

    let now = Instant::now();
    let mut guard = state.p2p_cache.peers.write().await;
    P2pCacheRegistry::prune_map(&mut guard, now);

    match guard.get(&device_id) {
        Some(existing) if !is_gci && existing.owner_user != creds.username => Err((
            StatusCode::FORBIDDEN,
            "Cannot delete a peer manifest registered by another user".to_string(),
        )),
        Some(_) => {
            guard.remove(&device_id);
            Ok(StatusCode::NO_CONTENT)
        }
        None => Err((StatusCode::NOT_FOUND, "Peer manifest not found".to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lan_endpoint_validator_allows_only_private_loopback_and_lan_hosts() {
        assert!(validate_lan_endpoint("http://192.168.1.42:4534").is_ok());
        assert!(validate_lan_endpoint("https://10.0.0.5:4534/").is_ok());
        assert!(validate_lan_endpoint("http://172.16.4.12:8080").is_ok());
        assert!(validate_lan_endpoint("http://127.0.0.1:4534").is_ok());
        assert!(validate_lan_endpoint("http://[::1]:4534").is_ok());
        assert!(validate_lan_endpoint("http://[fd00::12]:4534").is_ok());
        assert!(validate_lan_endpoint("http://living-room.local:4534").is_ok());
        assert!(validate_lan_endpoint("http://nas.lan:4534").is_ok());
        assert!(validate_lan_endpoint("http://localhost:4534").is_ok());

        // Reject public internet, metadata IPs, IPv4-mapped metadata, credentials, non-http schemes
        assert!(validate_lan_endpoint("http://169.254.169.254/latest/meta-data").is_err());
        assert!(validate_lan_endpoint("https://169.254.169.254:4534").is_err());
        assert!(validate_lan_endpoint("http://[::ffff:169.254.169.254]:80").is_err());
        assert!(validate_lan_endpoint("http://[::ffff:8.8.8.8]:80").is_err());
        assert!(validate_lan_endpoint("http://[fe80::1]:4534").is_err());
        assert!(validate_lan_endpoint("https://example.com").is_err());
        assert!(validate_lan_endpoint("http://8.8.8.8:4534").is_err());
        assert!(validate_lan_endpoint("http://metadata.google.internal").is_err());
        assert!(validate_lan_endpoint("http://user:pass@192.168.1.42:4534").is_err());
        assert!(validate_lan_endpoint("ftp://192.168.1.42:21").is_err());
        assert!(validate_lan_endpoint("file:///etc/passwd").is_err());
        assert!(validate_lan_endpoint("http://192.168.1.42:4534?foo=bar").is_err());
    }

    #[test]
    fn sha256_validator_requires_exact_64_hex_chars() {
        assert!(is_valid_sha256_hex(&"a".repeat(64)));
        assert!(is_valid_sha256_hex(&"0123456789abcdef".repeat(4)));
        assert!(is_valid_sha256_hex(&"ABCDEF0123456789".repeat(4)));
        assert!(!is_valid_sha256_hex(&"a".repeat(63)));
        assert!(!is_valid_sha256_hex(&"a".repeat(65)));
        assert!(!is_valid_sha256_hex(&"g".repeat(64)));
    }

    #[tokio::test]
    async fn prune_stale_peers_evicts_expired_entries() {
        let registry = P2pCacheRegistry::new();
        let now = Instant::now();
        {
            let mut guard = registry.peers.write().await;
            guard.insert(
                "fresh".to_string(),
                StoredPeer {
                    device_id: "fresh".to_string(),
                    device_name: "Fresh".to_string(),
                    lan_endpoint: "http://192.168.1.10:4534".to_string(),
                    owner_user: "alice".to_string(),
                    items: HashMap::new(),
                    updated_at: Utc::now().to_rfc3339(),
                    last_seen: now,
                },
            );
            guard.insert(
                "stale".to_string(),
                StoredPeer {
                    device_id: "stale".to_string(),
                    device_name: "Stale".to_string(),
                    lan_endpoint: "http://192.168.1.11:4534".to_string(),
                    owner_user: "alice".to_string(),
                    items: HashMap::new(),
                    updated_at: Utc::now().to_rfc3339(),
                    last_seen: now - PEER_TTL - Duration::from_secs(5),
                },
            );
        }

        let removed = registry.prune_stale_peers().await;
        assert_eq!(removed, 1);
        let guard = registry.peers.read().await;
        assert!(guard.contains_key("fresh"));
        assert!(!guard.contains_key("stale"));
    }
}
