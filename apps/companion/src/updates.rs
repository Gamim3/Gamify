use std::collections::HashMap;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    body::Body,
    extract::{Path as AxumPath, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::Response,
    Json,
};
use bytes::Bytes;
use base64::Engine;
use chrono::{DateTime, Utc};
use futures_util::{stream, StreamExt};
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::AppState;

const DOWNLOAD_TOKEN_TTL: Duration = Duration::from_secs(300);
const MAX_DOWNLOAD_TOKENS: usize = 1000;
const GITHUB_CACHE_TTL: Duration = Duration::from_secs(300);
const MAX_GITHUB_SYNC_ASSET_BYTES: u64 = 512 * 1024 * 1024; // 512 MiB cap per installer
const MAX_SHA256SUMS_BYTES: usize = 256 * 1024;
const MAX_SIGNATURE_BYTES: usize = 4 * 1024;

/// Embedded Ed25519 release signing public key (32-byte raw key encoded as 64 hex chars).
/// Empty until a release signing keypair is provisioned; can be overridden at runtime via
/// `EMIFY_UPDATE_SIGNING_PUBKEY_HEX`.
pub const EMBEDDED_UPDATE_SIGNING_PUBKEY_HEX: &str = "";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUpdateArtifact {
    pub filename: String,
    #[serde(default)]
    pub platform: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub size_bytes: u64,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUpdateManifest {
    pub version: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub artifacts: Vec<LocalUpdateArtifact>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseAssetInfo {
    pub filename: String,
    pub platform: String,
    pub size_bytes: u64,
    #[serde(skip_serializing)]
    pub github_asset_api_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LatestUpdateResponse {
    pub latest_version: Option<String>,
    pub release_name: Option<String>,
    pub published_at: Option<String>,
    pub source: &'static str,
    pub assets: Vec<ReleaseAssetInfo>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MintDownloadTokenRequest {
    pub filename: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MintDownloadTokenResponse {
    pub token: String,
    pub filename: String,
    pub download_path: String,
    pub expires_in_secs: u64,
}

#[derive(Deserialize)]
pub struct DownloadQuery {
    pub token: Option<String>,
}

#[derive(Clone)]
struct DownloadTokenEntry {
    filename: String,
    github_asset_api_url: Option<String>,
    expires_at: Instant,
}

#[derive(Clone)]
struct CachedGithubRelease {
    fetched_at: Instant,
    version: String,
    release_name: Option<String>,
    published_at: Option<String>,
    assets: Vec<ReleaseAssetInfo>,
}

#[derive(Clone)]
struct CachedLocalManifest {
    fingerprint: Vec<(String, u64, Option<std::time::SystemTime>)>,
    manifest: LocalUpdateManifest,
}

#[derive(Clone)]
pub struct UpdateManager {
    pub updates_dir: PathBuf,
    pub releases_dir: PathBuf,
    pub github_token: Option<String>,
    pub github_repo: String,
    tokens: Arc<RwLock<HashMap<String, DownloadTokenEntry>>>,
    github_cache: Arc<RwLock<Option<CachedGithubRelease>>>,
    local_manifest_cache: Arc<RwLock<Option<CachedLocalManifest>>>,
}

impl UpdateManager {
    pub fn new(data_dir: &Path) -> Self {
        let updates_dir = std::env::var("UPDATES_DIR")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| data_dir.join("updates"));

        let releases_dir = std::env::var("EMIFY_RELEASES_DIR")
            .or_else(|_| std::env::var("RELEASES_DIR"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| updates_dir.clone());

        let github_token = std::env::var("EMIFY_GITHUB_TOKEN")
            .or_else(|_| std::env::var("GITHUB_TOKEN"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let github_repo = std::env::var("EMIFY_GITHUB_REPO")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Gamim3/Gamify".to_string());

        Self {
            updates_dir,
            releases_dir,
            github_token,
            github_repo,
            tokens: Arc::new(RwLock::new(HashMap::new())),
            github_cache: Arc::new(RwLock::new(None)),
            local_manifest_cache: Arc::new(RwLock::new(None)),
        }
    }

    pub fn from_env() -> Self {
        let data_dir = PathBuf::from(std::env::var("DATA_DIR").unwrap_or_else(|_| "/data".into()));
        Self::new(&data_dir)
    }
}

pub fn is_safe_release_filename(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 160
        || name.starts_with('.')
        || name.contains("..")
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
    {
        return false;
    }
    if !name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    {
        return false;
    }
    let mut components = Path::new(name).components();
    matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none()
}

pub fn is_installer_artifact_filename(name: &str) -> bool {
    if !is_safe_release_filename(name) {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".exe")
        || lower.ends_with(".deb")
        || lower.ends_with(".apk")
        || lower.ends_with(".dmg")
        || lower.ends_with(".appimage")
        || lower.ends_with(".flatpak")
        || lower.ends_with(".msi")
        || lower.ends_with(".pkg.tar.zst")
}

pub fn is_allowed_github_download_url(raw: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    matches!(
        host.to_ascii_lowercase().as_str(),
        "github.com"
            | "api.github.com"
            | "objects.githubusercontent.com"
            | "release-assets.githubusercontent.com"
    )
}

pub fn compute_file_sha256_hex(path: &Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_encode(&hasher.finalize()))
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn decode_hex_bytes(raw: &str) -> Result<Vec<u8>, String> {
    let s = raw.trim();
    if s.is_empty() || s.len() % 2 != 0 {
        return Err("Invalid hex length".into());
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    let bytes = s.as_bytes();
    for pair in bytes.chunks_exact(2) {
        let hi = (pair[0] as char)
            .to_digit(16)
            .ok_or_else(|| "Invalid hex character".to_string())?;
        let lo = (pair[1] as char)
            .to_digit(16)
            .ok_or_else(|| "Invalid hex character".to_string())?;
        out.push(((hi << 4) | lo) as u8);
    }
    Ok(out)
}

/// Resolve the active Ed25519 release signing public key (hex) from `EMIFY_UPDATE_SIGNING_PUBKEY_HEX`
/// or `EMBEDDED_UPDATE_SIGNING_PUBKEY_HEX`. Returns `None` when neither is configured.
pub fn resolve_update_signing_pubkey_hex() -> Option<String> {
    if let Ok(env_val) = std::env::var("EMIFY_UPDATE_SIGNING_PUBKEY_HEX") {
        let trimmed = env_val.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    let embedded = EMBEDDED_UPDATE_SIGNING_PUBKEY_HEX.trim();
    if !embedded.is_empty() {
        return Some(embedded.to_string());
    }
    None
}

/// Decode an Ed25519 detached signature accepting raw 64-byte binary, 128-char hex, or Base64/Base64URL.
pub fn decode_ed25519_signature(raw: &[u8]) -> Result<[u8; 64], String> {
    if raw.len() == 64 {
        let mut sig = [0u8; 64];
        sig.copy_from_slice(raw);
        return Ok(sig);
    }
    let text = std::str::from_utf8(raw)
        .map_err(|_| "Signature is neither 64-byte raw binary nor valid UTF-8".to_string())?
        .trim();
    if text.len() == 128 && text.bytes().all(|b| b.is_ascii_hexdigit()) {
        let decoded = decode_hex_bytes(text)?;
        let mut sig = [0u8; 64];
        sig.copy_from_slice(&decoded);
        return Ok(sig);
    }
    for engine in [
        base64::engine::general_purpose::STANDARD,
        base64::engine::general_purpose::STANDARD_NO_PAD,
        base64::engine::general_purpose::URL_SAFE,
        base64::engine::general_purpose::URL_SAFE_NO_PAD,
    ] {
        if let Ok(decoded) = engine.decode(text) {
            if decoded.len() == 64 {
                let mut sig = [0u8; 64];
                sig.copy_from_slice(&decoded);
                return Ok(sig);
            }
        }
    }
    Err("Ed25519 signature must decode to 64 bytes (raw, hex, or base64)".into())
}

/// Verify a detached Ed25519 signature over `message` using a 32-byte hex-encoded public key.
pub fn verify_ed25519_signature(
    pubkey_hex: &str,
    message: &[u8],
    signature_raw: &[u8],
) -> Result<(), String> {
    let pubkey_bytes = decode_hex_bytes(pubkey_hex)
        .map_err(|e| format!("Invalid Ed25519 public key hex: {e}"))?;
    if pubkey_bytes.len() != 32 {
        return Err(format!(
            "Ed25519 public key must be 32 bytes (64 hex chars), got {} bytes",
            pubkey_bytes.len()
        ));
    }
    let sig_bytes = decode_ed25519_signature(signature_raw)?;
    let verifier = UnparsedPublicKey::new(&ED25519, &pubkey_bytes);
    verifier
        .verify(message, &sig_bytes)
        .map_err(|_| "Ed25519 signature verification failed".to_string())
}

/// Parse a standard `SHA256SUMS.txt` file into a map of `filename -> lowercase_sha256_hex`.
pub fn parse_sha256sums(content: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next() else {
            continue;
        };
        let Some(raw_name) = parts.next() else {
            continue;
        };
        if !is_valid_sha256_hex(hash) {
            continue;
        }
        let cleaned = raw_name
            .trim_start_matches('*')
            .trim_start_matches("./");
        let filename = Path::new(cleaned)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(cleaned);
        if is_safe_release_filename(filename) {
            map.insert(filename.to_string(), hash.to_ascii_lowercase());
        }
    }
    map
}

async fn download_small_github_asset(
    sync_client: &reqwest::Client,
    user_agent: &str,
    github_token: Option<&str>,
    url: &str,
    use_api_accept: bool,
    max_bytes: usize,
    label: &str,
) -> Result<Vec<u8>, (StatusCode, String)> {
    if !is_allowed_github_download_url(url) {
        return Err((
            StatusCode::FORBIDDEN,
            format!("Asset URL host not allowed for {label}"),
        ));
    }
    let mut req = sync_client.get(url).header(header::USER_AGENT, user_agent);
    if use_api_accept {
        req = req.header(header::ACCEPT, "application/octet-stream");
        if let Some(tok) = github_token {
            req = req.bearer_auth(tok);
        }
    }
    let res = req.send().await.map_err(|e| {
        (
            StatusCode::BAD_GATEWAY,
            format!("Failed downloading {label}: {e}"),
        )
    })?;
    if !res.status().is_success() {
        return Err((
            StatusCode::BAD_GATEWAY,
            format!("GitHub download for {label} returned {}", res.status()),
        ));
    }
    let mut out = Vec::new();
    let mut stream = res.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| {
            (
                StatusCode::BAD_GATEWAY,
                format!("Stream error for {label}: {e}"),
            )
        })?;
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                format!("{label} exceeded maximum allowed size"),
            ));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Strictly validates a single-segment safe filename and resolves its canonical path inside `base_dir`.
/// Rejects `..`, `/`, `\`, hidden/empty names with `400 BAD_REQUEST` and symlink escapes with `403 FORBIDDEN`.
pub fn resolve_safe_update_path(
    base_dir: &Path,
    filename: &str,
) -> Result<PathBuf, (StatusCode, String)> {
    if !is_safe_release_filename(filename) {
        return Err((StatusCode::BAD_REQUEST, "Invalid release filename".into()));
    }
    let canonical_base = std::fs::canonicalize(base_dir)
        .map_err(|_| (StatusCode::NOT_FOUND, "Updates directory not found".into()))?;
    let candidate = canonical_base.join(filename);
    let canonical_file = std::fs::canonicalize(&candidate)
        .map_err(|_| (StatusCode::NOT_FOUND, "Release asset not found".into()))?;
    if !canonical_file.starts_with(&canonical_base) || canonical_file == canonical_base {
        return Err((
            StatusCode::FORBIDDEN,
            "Requested file escapes updates directory".into(),
        ));
    }
    if !canonical_file.is_file() {
        return Err((StatusCode::NOT_FOUND, "Release asset not found".into()));
    }
    Ok(canonical_file)
}

pub fn classify_asset_platform(filename: &str) -> &'static str {
    let lower = filename.to_ascii_lowercase();
    if lower.ends_with(".apk") {
        "android"
    } else if lower.ends_with(".flatpak") {
        "flatpak"
    } else if lower.ends_with(".deb") {
        if lower.contains("lite") {
            "linux_lite_deb"
        } else {
            "linux_deb"
        }
    } else if lower.ends_with(".appimage") {
        if lower.contains("lite") {
            "linux_lite_appimage"
        } else {
            "linux_appimage"
        }
    } else if lower.ends_with(".pkg.tar.zst") {
        "linux_arch"
    } else if lower.ends_with(".exe") || lower.ends_with(".msi") {
        "windows"
    } else if lower.ends_with(".dmg") {
        "macos"
    } else if lower.contains("companion") {
        "companion"
    } else {
        "other"
    }
}

pub fn extract_semver_from_filename(filename: &str) -> Option<(u32, u32, u32)> {
    // Ignore Gamify-Lite 1.0.0 when determining the main Gamify Full version
    if filename.to_ascii_lowercase().contains("lite") {
        return None;
    }
    extract_full_semver_from_filename(filename).map(|(maj, min, pat, _)| (maj, min, pat))
}

fn extract_full_semver_from_filename(filename: &str) -> Option<(u32, u32, u32, Option<u32>)> {
    if filename.to_ascii_lowercase().contains("lite") {
        return None;
    }
    let bytes = filename.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                i += 1;
            }
            let slice = &filename[start..i];
            let parts: Vec<&str> = slice.split('.').collect();
            if parts.len() >= 3 {
                if let (Ok(maj), Ok(min), Ok(pat)) = (
                    parts[0].parse::<u32>(),
                    parts[1].parse::<u32>(),
                    parts[2].parse::<u32>(),
                ) {
                    let rest = &filename[i..];
                    let dev_num = rest
                        .strip_prefix("-dev-")
                        .or_else(|| rest.strip_prefix("dev"))
                        .and_then(|s| {
                            let end = s
                                .bytes()
                                .take_while(|b| b.is_ascii_digit())
                                .count();
                            if end > 0 {
                                s[..end].parse::<u32>().ok()
                            } else {
                                None
                            }
                        });
                    return Some((maj, min, pat, dev_num));
                }
            }
        } else {
            i += 1;
        }
    }
    None
}

fn format_semver_tuple(v: (u32, u32, u32, Option<u32>)) -> String {
    match v.3 {
        Some(dev) => format!("{}.{}.{}-dev-{}", v.0, v.1, v.2, dev),
        None => format!("{}.{}.{}", v.0, v.1, v.2),
    }
}

fn semver_sort_key(v: (u32, u32, u32, Option<u32>)) -> (u32, u32, u32, u8, u32) {
    // Stable release (None) sorts higher than pre-release dev-N (Some(n))
    match v.3 {
        None => (v.0, v.1, v.2, 1, 0),
        Some(n) => (v.0, v.1, v.2, 0, n),
    }
}

/// Reads `<updates_dir>/manifest.json` if present (enriching missing SHA-256 / size from disk),
/// or auto-indexes local installer artifacts (`.exe`, `.deb`, `.apk`, `.dmg`, `.AppImage`, etc.)
/// with real SHA-256 digests and file sizes.
pub fn build_local_manifest(updates_dir: &Path) -> LocalUpdateManifest {
    let manifest_path = updates_dir.join("manifest.json");
    if let Ok(raw) = std::fs::read_to_string(&manifest_path) {
        if let Ok(mut parsed) = serde_json::from_str::<LocalUpdateManifest>(&raw) {
            let mut verified = Vec::with_capacity(parsed.artifacts.len());
            for mut art in parsed.artifacts.drain(..) {
                let Ok(canonical_file) = resolve_safe_update_path(updates_dir, &art.filename)
                else {
                    continue;
                };
                let Ok(meta) = std::fs::metadata(&canonical_file) else {
                    continue;
                };
                let file_size = meta.len();
                art.size = file_size;
                art.size_bytes = file_size;
                if art.platform.trim().is_empty() {
                    art.platform = classify_asset_platform(&art.filename).to_string();
                }
                if !is_valid_sha256_hex(&art.sha256) {
                    if let Ok(digest) = compute_file_sha256_hex(&canonical_file) {
                        art.sha256 = digest;
                    } else {
                        continue;
                    }
                } else {
                    art.sha256 = art.sha256.to_ascii_lowercase();
                }
                if art.url.trim().is_empty() {
                    art.url = format!("/api/v1/updates/download/{}", art.filename);
                }
                verified.push(art);
            }
            verified.sort_by(|a, b| a.filename.cmp(&b.filename));
            parsed.artifacts = verified;
            if parsed.version.trim().is_empty() {
                parsed.version = env!("CARGO_PKG_VERSION").to_string();
            }
            return parsed;
        }
    }

    // Auto-index local installer artifacts in updates_dir
    let mut artifacts = Vec::new();
    let mut best_ver: Option<(u32, u32, u32, Option<u32>)> = None;
    let mut newest_mtime: Option<std::time::SystemTime> = None;

    if let Ok(entries) = std::fs::read_dir(updates_dir) {
        for entry in entries.flatten() {
            let fname = entry.file_name().to_string_lossy().to_string();
            if !is_installer_artifact_filename(&fname) {
                continue;
            }
            let Ok(canonical_file) = resolve_safe_update_path(updates_dir, &fname) else {
                continue;
            };
            let Ok(meta) = std::fs::metadata(&canonical_file) else {
                continue;
            };
            let Ok(sha256) = compute_file_sha256_hex(&canonical_file) else {
                continue;
            };

            if let Ok(mtime) = meta.modified() {
                if newest_mtime.map_or(true, |cur| mtime > cur) {
                    newest_mtime = Some(mtime);
                }
            }
            if let Some(ver) = extract_full_semver_from_filename(&fname) {
                if best_ver.map_or(true, |cur| semver_sort_key(ver) > semver_sort_key(cur)) {
                    best_ver = Some(ver);
                }
            }

            let file_size = meta.len();
            artifacts.push(LocalUpdateArtifact {
                platform: classify_asset_platform(&fname).to_string(),
                url: format!("/api/v1/updates/download/{fname}"),
                filename: fname,
                size: file_size,
                size_bytes: file_size,
                sha256,
            });
        }
    }

    artifacts.sort_by(|a, b| a.filename.cmp(&b.filename));
    let version = best_ver
        .map(format_semver_tuple)
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    let published_at = newest_mtime.map(|t| DateTime::<Utc>::from(t).to_rfc3339());

    LocalUpdateManifest {
        version,
        notes: String::new(),
        published_at,
        artifacts,
    }
}

fn scan_local_releases(dir: &Path) -> Option<(String, Vec<ReleaseAssetInfo>)> {
    let entries = std::fs::read_dir(dir).ok()?;
    let mut best_ver: Option<(u32, u32, u32)> = None;
    let mut all_files: Vec<(String, u64, Option<(u32, u32, u32)>)> = Vec::new();

    for entry in entries.flatten() {
        let meta = match entry.metadata() {
            Ok(m) if m.is_file() => m,
            _ => continue,
        };
        let fname = entry.file_name().to_string_lossy().to_string();
        if !is_safe_release_filename(&fname) || fname == "manifest.json" {
            continue;
        }
        let ver = extract_semver_from_filename(&fname);
        if let Some(v) = ver {
            if best_ver.map_or(true, |cur| v > cur) {
                best_ver = Some(v);
            }
        }
        all_files.push((fname, meta.len(), ver));
    }

    let best = best_ver?;
    let ver_str = format!("{}.{}.{}", best.0, best.1, best.2);
    let mut assets: Vec<ReleaseAssetInfo> = all_files
        .into_iter()
        .filter(|(fname, _, ver)| {
            *ver == Some(best) || fname.to_ascii_lowercase().contains("lite")
        })
        .map(|(filename, size_bytes, _)| ReleaseAssetInfo {
            platform: classify_asset_platform(&filename).to_string(),
            filename,
            size_bytes,
            github_asset_api_url: None,
        })
        .collect();
    assets.sort_by(|a, b| a.filename.cmp(&b.filename));
    if assets.is_empty() {
        None
    } else {
        Some((ver_str, assets))
    }
}

async fn fetch_private_github_release(state: &AppState) -> Option<CachedGithubRelease> {
    let token = state.updates.github_token.as_ref()?;
    {
        let cache = state.updates.github_cache.read().await;
        if let Some(entry) = cache.as_ref() {
            if entry.fetched_at.elapsed() < GITHUB_CACHE_TTL {
                return Some(entry.clone());
            }
        }
    }

    let url = format!(
        "https://api.github.com/repos/{}/releases/latest",
        state.updates.github_repo
    );
    let res = state
        .http
        .get(&url)
        .header(header::ACCEPT, "application/vnd.github+json")
        .header(
            header::USER_AGENT,
            format!("Gamify-Companion/{}", env!("CARGO_PKG_VERSION")),
        )
        .bearer_auth(token)
        .send()
        .await
        .ok()?;
    if !res.status().is_success() {
        return None;
    }

    #[derive(Deserialize)]
    struct GhAsset {
        name: String,
        size: u64,
        url: String,
    }
    #[derive(Deserialize)]
    struct GhRelease {
        tag_name: String,
        name: Option<String>,
        published_at: Option<String>,
        #[serde(default)]
        assets: Vec<GhAsset>,
    }

    let gh: GhRelease = res.json().await.ok()?;
    let version = gh.tag_name.trim().trim_start_matches(['v', 'V']).to_string();
    let assets: Vec<ReleaseAssetInfo> = gh
        .assets
        .into_iter()
        .filter(|a| is_safe_release_filename(&a.name))
        .map(|a| ReleaseAssetInfo {
            platform: classify_asset_platform(&a.name).to_string(),
            filename: a.name,
            size_bytes: a.size,
            github_asset_api_url: Some(a.url),
        })
        .collect();

    let cached = CachedGithubRelease {
        fetched_at: Instant::now(),
        version,
        release_name: gh.name,
        published_at: gh.published_at,
        assets,
    };
    *state.updates.github_cache.write().await = Some(cached.clone());
    Some(cached)
}

fn dir_manifest_fingerprint(dir: &Path) -> Vec<(String, u64, Option<std::time::SystemTime>)> {
    let mut items = Vec::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let fname = entry.file_name().to_string_lossy().to_string();
            if fname == "manifest.json" || is_installer_artifact_filename(&fname) {
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        items.push((fname, meta.len(), meta.modified().ok()));
                    }
                }
            }
        }
    }
    items.sort_by(|a, b| a.0.cmp(&b.0));
    items
}

fn build_github_allowlisted_client(timeout_secs: u64) -> Result<reqwest::Client, (StatusCode, String)> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(timeout_secs))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.error("Too many redirects");
            }
            if !is_allowed_github_download_url(attempt.url().as_str()) {
                return attempt.error("Redirect target host not in GitHub allowlist");
            }
            attempt.follow()
        }))
        .build()
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

/// `GET /api/v1/updates/manifest` — 100% local LAN update manifest backed by `UPDATES_DIR`.
/// M1: Requires Navidrome authentication and caches computed SHA-256 digests by directory file mtimes.
pub async fn get_local_manifest(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<LocalUpdateManifest>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;

    let updates_dir = state.updates.updates_dir.clone();
    let releases_dir = state.updates.releases_dir.clone();
    let fp_updates = updates_dir.clone();
    let fp_releases = releases_dir.clone();
    let fingerprint = tokio::task::spawn_blocking(move || {
        let mut fp = dir_manifest_fingerprint(&fp_updates);
        if fp_releases != fp_updates {
            let mut rfp = dir_manifest_fingerprint(&fp_releases);
            for item in &mut rfp {
                item.0 = format!("releases/{}", item.0);
            }
            fp.extend(rfp);
        }
        fp
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    {
        let guard = state.updates.local_manifest_cache.read().await;
        if let Some(cached) = guard.as_ref() {
            if cached.fingerprint == fingerprint {
                return Ok(Json(cached.manifest.clone()));
            }
        }
    }

    let manifest = tokio::task::spawn_blocking(move || {
        let primary = build_local_manifest(&updates_dir);
        if !primary.artifacts.is_empty() || releases_dir == updates_dir {
            primary
        } else {
            build_local_manifest(&releases_dir)
        }
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    *state.updates.local_manifest_cache.write().await = Some(CachedLocalManifest {
        fingerprint,
        manifest: manifest.clone(),
    });

    Ok(Json(manifest))
}

/// `POST /api/v1/updates/sync-github` — optional one-click pull of latest GitHub Release
/// from `api.github.com/repos/<repo>/releases/latest` into `UPDATES_DIR` with strict host
/// allowlist (`github.com` / `objects.githubusercontent.com`) + SHA-256 calculation,
/// then broadcasts `update_available` over the WebSocket hub.
pub async fn sync_github_release(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<LocalUpdateManifest>, (StatusCode, String)> {
    // M2: Gate release sync behind mutating/admin access control.
    state.auth.verify_mutating_access(&headers).await?;

    let api_url = format!(
        "https://api.github.com/repos/{}/releases/latest",
        state.updates.github_repo
    );
    if !is_allowed_github_download_url(&api_url) {
        return Err((StatusCode::BAD_REQUEST, "Invalid GitHub API URL".into()));
    }

    let user_agent = format!("Gamify-Companion/{}", env!("CARGO_PKG_VERSION"));
    let sync_client = build_github_allowlisted_client(300)?;

    let mut req = sync_client
        .get(&api_url)
        .header(header::ACCEPT, "application/vnd.github+json")
        .header(header::USER_AGENT, &user_agent);
    if let Some(tok) = state.updates.github_token.as_deref() {
        req = req.bearer_auth(tok);
    }

    let res = req
        .send()
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("GitHub API error: {e}")))?;
    if !res.status().is_success() {
        return Err((
            StatusCode::BAD_GATEWAY,
            format!("GitHub API returned {}", res.status()),
        ));
    }

    #[derive(Deserialize)]
    struct GhSyncAsset {
        name: String,
        #[serde(default)]
        size: u64,
        #[serde(default)]
        browser_download_url: String,
        #[serde(default)]
        url: String,
    }
    #[derive(Deserialize)]
    struct GhSyncRelease {
        tag_name: String,
        #[serde(default)]
        body: Option<String>,
        #[serde(default)]
        published_at: Option<String>,
        #[serde(default)]
        assets: Vec<GhSyncAsset>,
    }

    let release: GhSyncRelease = res
        .json()
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("Invalid GitHub JSON: {e}")))?;

    let version = release
        .tag_name
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_string();
    let notes = release.body.unwrap_or_default();
    let published_at = release.published_at;

    // H7: Verify Ed25519 detached signature over SHA256SUMS.txt when a signing pubkey is configured.
    let expected_sha256_by_file: Option<HashMap<String, String>> =
        if let Some(pubkey_hex) = resolve_update_signing_pubkey_hex() {
            let sums_asset = release
                .assets
                .iter()
                .find(|a| a.name == "SHA256SUMS.txt")
                .ok_or_else(|| {
                    (
                        StatusCode::BAD_GATEWAY,
                        "Release missing required SHA256SUMS.txt for Ed25519 signature verification"
                            .to_string(),
                    )
                })?;
            let sig_asset = release
                .assets
                .iter()
                .find(|a| a.name == "SHA256SUMS.txt.sig")
                .ok_or_else(|| {
                    (
                        StatusCode::BAD_GATEWAY,
                        "Release missing required SHA256SUMS.txt.sig for Ed25519 signature verification"
                            .to_string(),
                    )
                })?;

            let (sums_url, sums_api) =
                if state.updates.github_token.is_some() && !sums_asset.url.is_empty() {
                    (sums_asset.url.as_str(), true)
                } else {
                    (sums_asset.browser_download_url.as_str(), false)
                };
            let (sig_url, sig_api) =
                if state.updates.github_token.is_some() && !sig_asset.url.is_empty() {
                    (sig_asset.url.as_str(), true)
                } else {
                    (sig_asset.browser_download_url.as_str(), false)
                };

            let sums_bytes = download_small_github_asset(
                &sync_client,
                &user_agent,
                state.updates.github_token.as_deref(),
                sums_url,
                sums_api,
                MAX_SHA256SUMS_BYTES,
                "SHA256SUMS.txt",
            )
            .await?;
            let sig_bytes = download_small_github_asset(
                &sync_client,
                &user_agent,
                state.updates.github_token.as_deref(),
                sig_url,
                sig_api,
                MAX_SIGNATURE_BYTES,
                "SHA256SUMS.txt.sig",
            )
            .await?;

            verify_ed25519_signature(&pubkey_hex, &sums_bytes, &sig_bytes).map_err(|e| {
                (
                    StatusCode::BAD_GATEWAY,
                    format!("Release Ed25519 verification failed: {e}"),
                )
            })?;

            let sums_text = String::from_utf8(sums_bytes).map_err(|_| {
                (
                    StatusCode::BAD_GATEWAY,
                    "SHA256SUMS.txt is not valid UTF-8".to_string(),
                )
            })?;
            Some(parse_sha256sums(&sums_text))
        } else {
            tracing::warn!(
                "Ed25519 update signature verification is unconfigured \
                 (EMIFY_UPDATE_SIGNING_PUBKEY_HEX / EMBEDDED_UPDATE_SIGNING_PUBKEY_HEX not set); \
                 syncing GitHub release without cryptographic signature verification"
            );
            None
        };

    tokio::fs::create_dir_all(&state.updates.updates_dir)
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to create updates directory: {e}"),
            )
        })?;

    let mut artifacts = Vec::new();
    for asset in release.assets {
        if !is_installer_artifact_filename(&asset.name) {
            continue;
        }
        if asset.size > MAX_GITHUB_SYNC_ASSET_BYTES {
            continue;
        }

        let (download_url, use_api_accept) = if state.updates.github_token.is_some()
            && !asset.url.is_empty()
        {
            (asset.url.clone(), true)
        } else {
            (asset.browser_download_url.clone(), false)
        };

        if !is_allowed_github_download_url(&download_url) {
            return Err((
                StatusCode::FORBIDDEN,
                format!("Asset URL host not allowed for {}", asset.name),
            ));
        }

        let mut asset_req = sync_client
            .get(&download_url)
            .header(header::USER_AGENT, &user_agent);
        if use_api_accept {
            asset_req = asset_req.header(header::ACCEPT, "application/octet-stream");
            if let Some(tok) = state.updates.github_token.as_deref() {
                asset_req = asset_req.bearer_auth(tok);
            }
        }

        let asset_res = asset_req.send().await.map_err(|e| {
            (
                StatusCode::BAD_GATEWAY,
                format!("Failed downloading {}: {e}", asset.name),
            )
        })?;
        if !asset_res.status().is_success() {
            return Err((
                StatusCode::BAD_GATEWAY,
                format!(
                    "GitHub download for {} returned {}",
                    asset.name,
                    asset_res.status()
                ),
            ));
        }

        let tmp_name = format!(".{}.{}.tmp", asset.name, Uuid::new_v4());
        let tmp_path = state.updates.updates_dir.join(&tmp_name);
        let final_path = state.updates.updates_dir.join(&asset.name);

        let mut out_file = tokio::fs::File::create(&tmp_path).await.map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed creating temp file: {e}"),
            )
        })?;

        let mut hasher = Sha256::new();
        let mut written: u64 = 0;
        let mut byte_stream = asset_res.bytes_stream();
        let mut stream_err: Option<(StatusCode, String)> = None;

        while let Some(chunk_res) = byte_stream.next().await {
            match chunk_res {
                Ok(chunk) => {
                    written = written.saturating_add(chunk.len() as u64);
                    if written > MAX_GITHUB_SYNC_ASSET_BYTES {
                        stream_err = Some((
                            StatusCode::PAYLOAD_TOO_LARGE,
                            format!("Asset {} exceeded max allowed size", asset.name),
                        ));
                        break;
                    }
                    hasher.update(&chunk);
                    if let Err(e) = out_file.write_all(&chunk).await {
                        stream_err = Some((
                            StatusCode::INTERNAL_SERVER_ERROR,
                            format!("Write failed for {}: {e}", asset.name),
                        ));
                        break;
                    }
                }
                Err(e) => {
                    stream_err = Some((
                        StatusCode::BAD_GATEWAY,
                        format!("Stream error for {}: {e}", asset.name),
                    ));
                    break;
                }
            }
        }

        if let Some(err) = stream_err {
            drop(out_file);
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(err);
        }

        out_file.flush().await.map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Flush failed for {}: {e}", asset.name),
            )
        })?;
        drop(out_file);

        let sha256 = hex_encode(&hasher.finalize());
        if let Some(ref expected_map) = expected_sha256_by_file {
            match expected_map.get(&asset.name) {
                Some(expected) if expected == &sha256 => {}
                Some(_) => {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    return Err((
                        StatusCode::BAD_GATEWAY,
                        format!(
                            "SHA-256 mismatch for {} against signed SHA256SUMS.txt",
                            asset.name
                        ),
                    ));
                }
                None => {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    return Err((
                        StatusCode::BAD_GATEWAY,
                        format!(
                            "Artifact {} is missing from signed SHA256SUMS.txt",
                            asset.name
                        ),
                    ));
                }
            }
        }

        tokio::fs::rename(&tmp_path, &final_path).await.map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed finalizing {}: {e}", asset.name),
            )
        })?;

        artifacts.push(LocalUpdateArtifact {
            platform: classify_asset_platform(&asset.name).to_string(),
            url: format!("/api/v1/updates/download/{}", asset.name),
            filename: asset.name,
            size: written,
            size_bytes: written,
            sha256,
        });
    }

    artifacts.sort_by(|a, b| a.filename.cmp(&b.filename));
    let manifest = LocalUpdateManifest {
        version,
        notes,
        published_at,
        artifacts,
    };

    // Persist manifest.json atomically into UPDATES_DIR
    let manifest_tmp = state
        .updates
        .updates_dir
        .join(format!(".manifest.{}.tmp", Uuid::new_v4()));
    let manifest_final = state.updates.updates_dir.join("manifest.json");
    let manifest_json = serde_json::to_vec_pretty(&manifest)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    tokio::fs::write(&manifest_tmp, &manifest_json)
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed writing manifest.json: {e}"),
            )
        })?;
    tokio::fs::rename(&manifest_tmp, &manifest_final)
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed renaming manifest.json: {e}"),
            )
        })?;

    // Push update notification to all connected WebSocket clients
    state.ws_events.broadcast_update_available(&manifest);

    Ok(Json(manifest))
}

/// `GET /api/v1/updates/latest` — strictly behind Navidrome login (legacy compatibility).
pub async fn get_latest_update(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<LatestUpdateResponse>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;

    if let Some((ver, assets)) = scan_local_releases(&state.updates.updates_dir) {
        return Ok(Json(LatestUpdateResponse {
            release_name: Some(format!("Gamify v{ver}")),
            latest_version: Some(ver),
            published_at: None,
            source: "companion",
            assets,
        }));
    }

    if state.updates.releases_dir != state.updates.updates_dir {
        if let Some((ver, assets)) = scan_local_releases(&state.updates.releases_dir) {
            return Ok(Json(LatestUpdateResponse {
                release_name: Some(format!("Gamify v{ver}")),
                latest_version: Some(ver),
                published_at: None,
                source: "companion",
                assets,
            }));
        }
    }

    if let Some(gh) = fetch_private_github_release(&state).await {
        return Ok(Json(LatestUpdateResponse {
            latest_version: Some(gh.version),
            release_name: gh.release_name,
            published_at: gh.published_at,
            source: "github_proxy",
            assets: gh.assets,
        }));
    }

    Ok(Json(LatestUpdateResponse {
        latest_version: Some(env!("CARGO_PKG_VERSION").to_string()),
        release_name: Some(format!("Gamify v{}", env!("CARGO_PKG_VERSION"))),
        published_at: None,
        source: "companion",
        assets: Vec::new(),
    }))
}

/// `POST /api/v1/updates/download-token` — strictly behind Navidrome login.
/// Mints a short-lived 5-minute single-file download token so browsers/Android can download
/// without putting Navidrome credentials in URLs.
pub async fn mint_download_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<MintDownloadTokenRequest>,
) -> Result<Json<MintDownloadTokenResponse>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;

    let filename = req.filename.trim().to_string();
    if !is_safe_release_filename(&filename) {
        return Err((StatusCode::BAD_REQUEST, "Invalid release filename".into()));
    }

    let local_exists = resolve_safe_update_path(&state.updates.updates_dir, &filename).is_ok()
        || resolve_safe_update_path(&state.updates.releases_dir, &filename).is_ok();
    let mut github_asset_api_url: Option<String> = None;
    if !local_exists {
        if let Some(gh) = fetch_private_github_release(&state).await {
            github_asset_api_url = gh
                .assets
                .into_iter()
                .find(|a| a.filename == filename)
                .and_then(|a| a.github_asset_api_url);
        }
        if github_asset_api_url.is_none() {
            return Err((StatusCode::NOT_FOUND, "Release asset not found".into()));
        }
    }

    let token = Uuid::new_v4().to_string();
    let now = Instant::now();
    {
        let mut map = state.updates.tokens.write().await;
        map.retain(|_, v| v.expires_at > now);
        if map.len() >= MAX_DOWNLOAD_TOKENS {
            let to_remove = (map.len() - MAX_DOWNLOAD_TOKENS) + 1;
            let mut oldest: Vec<(String, Instant)> =
                map.iter().map(|(k, v)| (k.clone(), v.expires_at)).collect();
            oldest.sort_by_key(|(_, exp)| *exp);
            for (old_tok, _) in oldest.into_iter().take(to_remove) {
                map.remove(&old_tok);
            }
        }
        map.insert(
            token.clone(),
            DownloadTokenEntry {
                filename: filename.clone(),
                github_asset_api_url,
                expires_at: now + DOWNLOAD_TOKEN_TTL,
            },
        );
    }

    Ok(Json(MintDownloadTokenResponse {
        download_path: format!("/api/v1/updates/download/{filename}?token={token}"),
        token,
        filename,
        expires_in_secs: DOWNLOAD_TOKEN_TTL.as_secs(),
    }))
}

async fn stream_local_file_response(
    canonical_path: PathBuf,
    filename: &str,
) -> Result<Response, (StatusCode, String)> {
    let file = tokio::fs::File::open(&canonical_path)
        .await
        .map_err(|_| (StatusCode::NOT_FOUND, "Release asset not found".into()))?;
    let size = file.metadata().await.map(|m| m.len()).ok();
    let file_stream = stream::unfold(file, |mut f| async move {
        let mut buf = vec![0u8; 64 * 1024];
        match f.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok::<Bytes, std::io::Error>(Bytes::from(buf)), f))
            }
            Err(e) => Some((Err(e), f)),
        }
    });
    let body = Body::from_stream(file_stream);

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{filename}\""),
        )
        .header(header::CACHE_CONTROL, "private, no-store");
    if let Some(len) = size {
        builder = builder.header(header::CONTENT_LENGTH, len.to_string());
    }
    builder
        .body(body)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

/// `GET /api/v1/updates/download/{filename}`
/// Strictly validates single-segment installer filename, requires a valid download token
/// or Navidrome authentication BEFORE touching disk, and enforces canonical path inside `UPDATES_DIR`.
pub async fn download_release_asset(
    State(state): State<AppState>,
    AxumPath(filename): AxumPath<String>,
    Query(query): Query<DownloadQuery>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, String)> {
    // M1: Restrict downloads strictly to installer artifact filenames.
    if !is_installer_artifact_filename(&filename) {
        return Err((StatusCode::BAD_REQUEST, "Invalid release filename".into()));
    }

    // M1: Always enforce download token or Navidrome auth BEFORE any UPDATES_DIR lookup.
    let mut github_asset_api_url: Option<String> = None;
    let mut authorized = false;

    if let Some(tok) = query.token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let now = Instant::now();
        let map = state.updates.tokens.read().await;
        if let Some(entry) = map.get(tok) {
            if entry.expires_at > now && entry.filename == filename {
                authorized = true;
                github_asset_api_url = entry.github_asset_api_url.clone();
            }
        }
    }

    if !authorized {
        state.auth.verify_navidrome_user(&headers).await?;
    }

    // 1. Check local UPDATES_DIR (100% local LAN update server)
    match resolve_safe_update_path(&state.updates.updates_dir, &filename) {
        Ok(canonical_path) => {
            return stream_local_file_response(canonical_path, &filename).await;
        }
        Err((StatusCode::BAD_REQUEST, msg)) => return Err((StatusCode::BAD_REQUEST, msg)),
        Err((StatusCode::FORBIDDEN, msg)) => return Err((StatusCode::FORBIDDEN, msg)),
        Err((StatusCode::NOT_FOUND, _)) => {}
        Err(other) => return Err(other),
    }

    // 2. Fallback to legacy releases_dir
    if state.updates.releases_dir != state.updates.updates_dir {
        match resolve_safe_update_path(&state.updates.releases_dir, &filename) {
            Ok(canonical_path) => {
                return stream_local_file_response(canonical_path, &filename).await;
            }
            Err((StatusCode::FORBIDDEN, msg)) => return Err((StatusCode::FORBIDDEN, msg)),
            Err((StatusCode::BAD_REQUEST, msg)) => return Err((StatusCode::BAD_REQUEST, msg)),
            _ => {}
        }
    }

    // Fallback: proxy private GitHub release asset using server-side token
    let asset_url = if let Some(u) = github_asset_api_url {
        u
    } else if let Some(gh) = fetch_private_github_release(&state).await {
        gh.assets
            .into_iter()
            .find(|a| a.filename == filename)
            .and_then(|a| a.github_asset_api_url)
            .ok_or((StatusCode::NOT_FOUND, "Release asset not found".into()))?
    } else {
        return Err((StatusCode::NOT_FOUND, "Release asset not found".into()));
    };

    if !is_allowed_github_download_url(&asset_url) {
        return Err((
            StatusCode::FORBIDDEN,
            "Upstream asset URL host not allowed".into(),
        ));
    }

    let token = state
        .updates
        .github_token
        .as_ref()
        .ok_or((StatusCode::NOT_FOUND, "Release asset not found".into()))?;

    // M2: Apply GitHub host-allowlist redirect policy on the GitHub proxy fallback client.
    let gh_proxy_client = build_github_allowlisted_client(300)?;
    let upstream = gh_proxy_client
        .get(&asset_url)
        .header(header::ACCEPT, "application/octet-stream")
        .header(
            header::USER_AGENT,
            format!("Gamify-Companion/{}", env!("CARGO_PKG_VERSION")),
        )
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("Upstream error: {e}")))?;

    if !upstream.status().is_success() {
        return Err((
            StatusCode::BAD_GATEWAY,
            format!("GitHub asset returned {}", upstream.status()),
        ));
    }

    let content_len = upstream.content_length();
    let body = Body::from_stream(upstream.bytes_stream());
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{filename}\""),
        )
        .header(header::CACHE_CONTROL, "private, no-store");
    if let Some(len) = content_len {
        if let Ok(val) = HeaderValue::from_str(&len.to_string()) {
            builder = builder.header(header::CONTENT_LENGTH, val);
        }
    }
    builder
        .body(body)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn validates_release_filenames_strictly() {
        assert!(is_safe_release_filename("Gamify-2.1.0-x86_64.flatpak"));
        assert!(is_safe_release_filename("Gamify-2.1.0-android-arm64.apk"));
        assert!(!is_safe_release_filename("../etc/passwd"));
        assert!(!is_safe_release_filename(".."));
        assert!(!is_safe_release_filename(".hidden.apk"));
        assert!(!is_safe_release_filename("foo/bar.apk"));
        assert!(!is_safe_release_filename("foo\\bar.apk"));
        assert!(!is_safe_release_filename(""));
    }

    #[test]
    fn extracts_semver_and_ignores_lite() {
        assert_eq!(
            extract_semver_from_filename("Gamify-2.1.0-x86_64.flatpak"),
            Some((2, 1, 0))
        );
        assert_eq!(
            extract_semver_from_filename("Gamify-Lite_1.0.0_amd64.deb"),
            None
        );
        assert_eq!(
            extract_full_semver_from_filename("Gamify-2.6.0-dev-12-windows.exe"),
            Some((2, 6, 0, Some(12)))
        );
    }

    #[test]
    fn classifies_platforms_correctly() {
        assert_eq!(
            classify_asset_platform("Gamify-2.1.0-android-arm64.apk"),
            "android"
        );
        assert_eq!(
            classify_asset_platform("Gamify-2.1.0-x86_64.flatpak"),
            "flatpak"
        );
        assert_eq!(
            classify_asset_platform("Gamify_2.1.0_amd64.deb"),
            "linux_deb"
        );
        assert_eq!(
            classify_asset_platform("Gamify-2.1.0-windows-x64.exe"),
            "windows"
        );
        assert_eq!(
            classify_asset_platform("Gamify-2.6.0-macos.dmg"),
            "macos"
        );
        assert_eq!(
            classify_asset_platform("Gamify-2.6.0-x86_64.AppImage"),
            "linux_appimage"
        );
    }

    #[test]
    fn computes_exact_sha256_digest() {
        let dir = TempDir::new().unwrap();
        let file_path = dir.path().join("Gamify-2.6.0-windows.exe");
        std::fs::write(&file_path, b"hello gamify lan update").unwrap();

        let digest = compute_file_sha256_hex(&file_path).unwrap();
        let mut expected_hasher = Sha256::new();
        expected_hasher.update(b"hello gamify lan update");
        let expected = hex_encode(&expected_hasher.finalize());

        assert_eq!(digest.len(), 64);
        assert_eq!(digest, expected);
    }

    #[test]
    fn auto_indexes_local_installer_artifacts_with_sha256_and_sizes() {
        let dir = TempDir::new().unwrap();
        std::fs::write(dir.path().join("Gamify-2.6.0-dev-12-windows.exe"), b"win-bin").unwrap();
        std::fs::write(dir.path().join("Gamify-2.6.0-dev-12-linux.deb"), b"deb-package-data")
            .unwrap();
        std::fs::write(dir.path().join("Gamify-2.6.0-dev-12-android.apk"), b"apk").unwrap();
        std::fs::write(dir.path().join("Gamify-2.6.0-dev-12-macos.dmg"), b"dmg-img").unwrap();
        std::fs::write(dir.path().join("Gamify-2.6.0-dev-12.AppImage"), b"appimage").unwrap();
        // Non-installer file must be ignored by auto-indexing
        std::fs::write(dir.path().join("README.txt"), b"ignore me").unwrap();

        let manifest = build_local_manifest(dir.path());
        assert_eq!(manifest.version, "2.6.0-dev-12");
        assert_eq!(manifest.artifacts.len(), 5);

        let win = manifest
            .artifacts
            .iter()
            .find(|a| a.filename == "Gamify-2.6.0-dev-12-windows.exe")
            .unwrap();
        assert_eq!(win.platform, "windows");
        assert_eq!(win.size, 7);
        assert_eq!(win.size_bytes, 7);
        assert_eq!(
            win.sha256,
            compute_file_sha256_hex(&dir.path().join("Gamify-2.6.0-dev-12-windows.exe")).unwrap()
        );
        assert_eq!(
            win.url,
            "/api/v1/updates/download/Gamify-2.6.0-dev-12-windows.exe"
        );
    }

    #[test]
    fn reads_manifest_json_and_fills_missing_sha256() {
        let dir = TempDir::new().unwrap();
        let apk_path = dir.path().join("Gamify-2.6.0.apk");
        std::fs::write(&apk_path, b"apk-payload-bytes").unwrap();

        let manifest_json = serde_json::json!({
            "version": "2.6.0",
            "notes": "LAN release notes",
            "publishedAt": "2026-12-13T00:00:00Z",
            "artifacts": [
                {
                    "filename": "Gamify-2.6.0.apk",
                    "platform": "android",
                    "size": 0,
                    "sha256": ""
                },
                {
                    "filename": "../escape.apk",
                    "platform": "android",
                    "size": 10,
                    "sha256": ""
                }
            ]
        });
        std::fs::write(
            dir.path().join("manifest.json"),
            serde_json::to_vec_pretty(&manifest_json).unwrap(),
        )
        .unwrap();

        let manifest = build_local_manifest(dir.path());
        assert_eq!(manifest.version, "2.6.0");
        assert_eq!(manifest.notes, "LAN release notes");
        assert_eq!(manifest.published_at.as_deref(), Some("2026-12-13T00:00:00Z"));
        assert_eq!(manifest.artifacts.len(), 1);
        assert_eq!(manifest.artifacts[0].filename, "Gamify-2.6.0.apk");
        assert_eq!(manifest.artifacts[0].size, 17);
        assert_eq!(
            manifest.artifacts[0].sha256,
            compute_file_sha256_hex(&apk_path).unwrap()
        );
    }

    #[test]
    fn rejects_path_traversal_and_symlink_escape() {
        let outer = TempDir::new().unwrap();
        let updates_dir = outer.path().join("updates");
        std::fs::create_dir_all(&updates_dir).unwrap();
        let secret = outer.path().join("secret.txt");
        std::fs::write(&secret, b"top-secret").unwrap();
        let valid = updates_dir.join("Gamify-2.6.0.AppImage");
        std::fs::write(&valid, b"ok").unwrap();

        // Direct traversal attempts -> 400 BAD_REQUEST
        for bad in ["../secret.txt", "..", "sub/file.apk", "sub\\file.apk", ".env"] {
            let err = resolve_safe_update_path(&updates_dir, bad).unwrap_err();
            assert_eq!(err.0, StatusCode::BAD_REQUEST, "expected 400 for {bad}");
        }

        // Valid single-segment file inside updates_dir -> Ok
        let resolved = resolve_safe_update_path(&updates_dir, "Gamify-2.6.0.AppImage").unwrap();
        assert_eq!(resolved, std::fs::canonicalize(&valid).unwrap());

        // Symlink inside updates_dir pointing outside -> 403 FORBIDDEN
        #[cfg(unix)]
        {
            let link_path = updates_dir.join("escape.apk");
            std::os::unix::fs::symlink(&secret, &link_path).unwrap();
            let err = resolve_safe_update_path(&updates_dir, "escape.apk").unwrap_err();
            assert_eq!(err.0, StatusCode::FORBIDDEN);
        }
    }

    #[test]
    fn enforces_github_download_host_allowlist() {
        assert!(is_allowed_github_download_url(
            "https://api.github.com/repos/Gamim3/Gamify/releases/latest"
        ));
        assert!(is_allowed_github_download_url(
            "https://github.com/Gamim3/Gamify/releases/download/v2.6.0/Gamify.apk"
        ));
        assert!(is_allowed_github_download_url(
            "https://objects.githubusercontent.com/github-production-release-asset/123"
        ));
        assert!(!is_allowed_github_download_url(
            "http://github.com/Gamim3/Gamify/releases/download/v2.6.0/Gamify.apk"
        ));
        assert!(!is_allowed_github_download_url(
            "https://evil.example.com/Gamify.apk"
        ));
        assert!(!is_allowed_github_download_url(
            "https://github.com.evil.com/Gamify.apk"
        ));
    }

    #[tokio::test]
    async fn sync_github_release_requires_navidrome_auth() {
        use crate::{build_router, init_state, jam::JamConfig, CompanionConfig};
        use tokio::net::TcpListener;

        let tmp = TempDir::new().unwrap();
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
        let state = init_state(cfg).await.unwrap();
        let app = build_router(state);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = reqwest::Client::new();
        let resp = client
            .post(format!("http://{addr}/api/v1/updates/sync-github"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::UNAUTHORIZED);

        // M1: GET /api/v1/updates/manifest and /download/{filename} require auth even with files in UPDATES_DIR
        let updates_dir = tmp.path().join("data").join("updates");
        std::fs::create_dir_all(&updates_dir).unwrap();
        std::fs::write(updates_dir.join("Gamify-2.7.1.apk"), b"apk-bytes").unwrap();
        std::fs::write(updates_dir.join("manifest.json"), b"{}").unwrap();

        let manifest_unauth = client
            .get(format!("http://{addr}/api/v1/updates/manifest"))
            .send()
            .await
            .unwrap();
        assert_eq!(manifest_unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

        let dl_unauth = client
            .get(format!("http://{addr}/api/v1/updates/download/Gamify-2.7.1.apk"))
            .send()
            .await
            .unwrap();
        assert_eq!(dl_unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

        // M1: Non-installer filename rejected with 400
        let dl_non_installer = client
            .get(format!("http://{addr}/api/v1/updates/download/manifest.json"))
            .send()
            .await
            .unwrap();
        assert_eq!(dl_non_installer.status(), reqwest::StatusCode::BAD_REQUEST);
    }

    #[test]
    fn ed25519_signature_verification_passes_valid_and_rejects_tampered_or_wrong_key() {
        use ring::rand::SystemRandom;
        use ring::signature::{Ed25519KeyPair, KeyPair};

        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let key_pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let pubkey_hex = hex_encode(key_pair.public_key().as_ref());

        let payload = b"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  Gamify-2.7.1.apk\n";
        let sig = key_pair.sign(payload);

        // 1. Valid signature passes in raw binary, hex, and base64 formats
        verify_ed25519_signature(&pubkey_hex, payload, sig.as_ref())
            .expect("raw 64-byte signature should verify");
        let sig_hex = hex_encode(sig.as_ref());
        verify_ed25519_signature(&pubkey_hex, payload, sig_hex.as_bytes())
            .expect("hex signature should verify");
        let sig_b64 = base64::engine::general_purpose::STANDARD.encode(sig.as_ref());
        verify_ed25519_signature(&pubkey_hex, payload, sig_b64.as_bytes())
            .expect("base64 signature should verify");

        // 2. Tampered payload is rejected
        let tampered = b"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  Gamify-2.7.2.apk\n";
        assert!(
            verify_ed25519_signature(&pubkey_hex, tampered, sig.as_ref()).is_err(),
            "tampered payload must be rejected"
        );

        // 3. Wrong public key is rejected
        let other_pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let other_kp = Ed25519KeyPair::from_pkcs8(other_pkcs8.as_ref()).unwrap();
        let other_pubkey_hex = hex_encode(other_kp.public_key().as_ref());
        assert!(
            verify_ed25519_signature(&other_pubkey_hex, payload, sig.as_ref()).is_err(),
            "wrong public key must be rejected"
        );
    }

    #[test]
    fn parses_sha256sums_correctly() {
        let sample = "\
# comment line
0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  Gamify-2.7.1.apk
ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef0123456789 *./dist/Gamify-2.7.1.AppImage
notahash  ignored.apk
";
        let map = parse_sha256sums(sample);
        assert_eq!(map.len(), 2);
        assert_eq!(
            map.get("Gamify-2.7.1.apk").map(String::as_str),
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
        );
        assert_eq!(
            map.get("Gamify-2.7.1.AppImage").map(String::as_str),
            Some("abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789")
        );
    }
}
