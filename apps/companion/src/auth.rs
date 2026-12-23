use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::{HeaderMap, StatusCode};
use base64::Engine;
use chrono::Utc;
use emify_core::{shared_http_client, CoreError, NavidromeClient, NavidromeCredentials};
use reqwest::Client;
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;
use uuid::Uuid;

const MAX_AUTH_CACHE: usize = 1024;
const POSITIVE_TTL: Duration = Duration::from_secs(300);
const NEGATIVE_TTL: Duration = Duration::from_secs(15);
pub const SESSION_TOKEN_TTL_SECS: i64 = 12 * 60 * 60;
const SESSION_TOKEN_VERSION: &str = "v1";
const MAX_SESSION_CREDS_CACHE: usize = 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTokenResponse {
    pub token: String,
    pub user: String,
    pub expires_at: i64,
    pub can_mutate: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SessionTokenPayload {
    user: String,
    exp: i64,
    iat: i64,
    jti: String,
}

#[derive(Clone)]
struct CachedSessionCreds {
    creds: NavidromeCredentials,
    expires_at: i64,
}

#[derive(Clone)]
struct CachedAuth {
    is_allowed: bool,
    expires_at: Instant,
}

/// Verifies caller credentials directly against Navidrome (`ping.view`),
/// caching salted SHA-256 credential digests in a bounded cache.
#[derive(Clone)]
pub struct NavidromeAuth {
    navidrome_url: String,
    allowed_users: Option<Vec<String>>,
    local_gci_mode: bool,
    pepper: [u8; 32],
    session_key: Arc<hmac::Key>,
    http: Client,
    cache: Arc<RwLock<HashMap<[u8; 32], CachedAuth>>>,
    session_creds: Arc<RwLock<HashMap<String, CachedSessionCreds>>>,
    max_cache_entries: usize,
}

impl NavidromeAuth {
    pub fn new(navidrome_url: String, allowed_users_env: Option<String>) -> Self {
        Self::with_client(shared_http_client(), navidrome_url, allowed_users_env)
    }

    pub fn with_local_gci_mode(mut self, enabled: bool) -> Self {
        self.local_gci_mode = enabled;
        self
    }

    pub fn is_local_gci_mode(&self) -> bool {
        self.local_gci_mode
    }

    pub fn with_client(
        http: Client,
        navidrome_url: String,
        allowed_users_env: Option<String>,
    ) -> Self {
        let allowed_users = allowed_users_env.and_then(|raw| {
            let list: Vec<String> = raw
                .split(',')
                .map(|s| s.trim().to_lowercase())
                .filter(|s| !s.is_empty())
                .collect();
            if list.is_empty() {
                None
            } else {
                Some(list)
            }
        });

        let mut pepper = [0u8; 32];
        pepper[..16].copy_from_slice(Uuid::new_v4().as_bytes());
        pepper[16..].copy_from_slice(Uuid::new_v4().as_bytes());

        let session_key_bytes = Self::derive_session_key_bytes();
        let session_key = Arc::new(hmac::Key::new(hmac::HMAC_SHA256, &session_key_bytes));

        Self {
            navidrome_url,
            allowed_users,
            local_gci_mode: false,
            pepper,
            session_key,
            http,
            cache: Arc::new(RwLock::new(HashMap::new())),
            session_creds: Arc::new(RwLock::new(HashMap::new())),
            max_cache_entries: MAX_AUTH_CACHE,
        }
    }

    fn derive_session_key_bytes() -> [u8; 32] {
        if let Ok(secret) = std::env::var("EMIFY_SHARE_SECRET") {
            let trimmed = secret.trim();
            if !trimmed.is_empty() {
                let mut h = Sha256::new();
                h.update(b"emify-session-token-v1:");
                h.update(trimmed.as_bytes());
                return h.finalize().into();
            }
        }
        let mut key = [0u8; 32];
        let rng = SystemRandom::new();
        if rng.fill(&mut key).is_err() {
            key[..16].copy_from_slice(Uuid::new_v4().as_bytes());
            key[16..].copy_from_slice(Uuid::new_v4().as_bytes());
        }
        key
    }

    /// Mint a 12-hour HMAC-SHA256 signed session token for an already-verified Navidrome user.
    pub async fn mint_session_token(&self, creds: &NavidromeCredentials) -> SessionTokenResponse {
        self.mint_session_token_with_ttl(creds, SESSION_TOKEN_TTL_SECS)
            .await
    }

    async fn mint_session_token_with_ttl(
        &self,
        creds: &NavidromeCredentials,
        ttl_secs: i64,
    ) -> SessionTokenResponse {
        let now = Utc::now().timestamp();
        let expires_at = now.saturating_add(ttl_secs);
        let jti = Uuid::new_v4().to_string();
        let payload = SessionTokenPayload {
            user: creds.username.clone(),
            exp: expires_at,
            iat: now,
            jti: jti.clone(),
        };
        let payload_json = serde_json::to_vec(&payload).unwrap_or_default();
        let payload_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload_json);
        let signing_input = format!("{SESSION_TOKEN_VERSION}.{payload_b64}");
        let tag = hmac::sign(&self.session_key, signing_input.as_bytes());
        let sig_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(tag.as_ref());
        let token = format!("{signing_input}.{sig_b64}");

        {
            let mut guard = self.session_creds.write().await;
            guard.retain(|_, v| v.expires_at > now);
            if guard.len() >= MAX_SESSION_CREDS_CACHE {
                let to_remove = (guard.len() - MAX_SESSION_CREDS_CACHE) + 1;
                let mut entries: Vec<(String, i64)> = guard
                    .iter()
                    .map(|(k, v)| (k.clone(), v.expires_at))
                    .collect();
                entries.sort_by_key(|(_, exp)| *exp);
                for (old_jti, _) in entries.into_iter().take(to_remove) {
                    guard.remove(&old_jti);
                }
            }
            guard.insert(
                jti,
                CachedSessionCreds {
                    creds: creds.clone(),
                    expires_at,
                },
            );
        }

        SessionTokenResponse {
            token,
            user: creds.username.clone(),
            expires_at,
            can_mutate: self.is_upload_allowed(&creds.username),
        }
    }

    pub fn extract_session_token(&self, headers: &HeaderMap) -> Option<String> {
        if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
            let trimmed = auth.trim();
            if let Some(rest) = trimmed
                .strip_prefix("Bearer ")
                .or_else(|| trimmed.strip_prefix("bearer "))
            {
                let tok = rest.trim();
                if !tok.is_empty() {
                    return Some(tok.to_string());
                }
            }
        }
        if let Some(raw) = headers.get("x-emify-session").and_then(|v| v.to_str().ok()) {
            let tok = raw.trim();
            if !tok.is_empty() {
                return Some(tok.to_string());
            }
        }
        None
    }

    /// Verify a signed Companion session token in constant time (HMAC-SHA256) and check expiration.
    pub async fn verify_session_token(
        &self,
        token: &str,
    ) -> Result<NavidromeCredentials, (StatusCode, String)> {
        let trimmed = token.trim();
        let mut parts = trimmed.split('.');
        let (Some(version), Some(payload_b64), Some(sig_b64), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err((
                StatusCode::UNAUTHORIZED,
                "Invalid session token format".to_string(),
            ));
        };
        if version != SESSION_TOKEN_VERSION {
            return Err((
                StatusCode::UNAUTHORIZED,
                "Unsupported session token version".to_string(),
            ));
        }
        let sig_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(sig_b64)
            .map_err(|_| {
                (
                    StatusCode::UNAUTHORIZED,
                    "Invalid session token signature encoding".to_string(),
                )
            })?;
        let signing_input = format!("{version}.{payload_b64}");
        hmac::verify(&self.session_key, signing_input.as_bytes(), &sig_bytes).map_err(|_| {
            (
                StatusCode::UNAUTHORIZED,
                "Invalid session token signature".to_string(),
            )
        })?;

        let payload_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(payload_b64)
            .map_err(|_| {
                (
                    StatusCode::UNAUTHORIZED,
                    "Invalid session token payload".to_string(),
                )
            })?;
        let payload: SessionTokenPayload = serde_json::from_slice(&payload_bytes).map_err(|_| {
            (
                StatusCode::UNAUTHORIZED,
                "Malformed session token payload".to_string(),
            )
        })?;

        let now = Utc::now().timestamp();
        if payload.exp <= now {
            return Err((
                StatusCode::UNAUTHORIZED,
                "Session token expired".to_string(),
            ));
        }
        if payload.user.trim().is_empty() {
            return Err((
                StatusCode::UNAUTHORIZED,
                "Session token missing user".to_string(),
            ));
        }

        {
            let guard = self.session_creds.read().await;
            if let Some(entry) = guard.get(&payload.jti) {
                if entry.expires_at > now && entry.creds.username == payload.user {
                    return Ok(entry.creds.clone());
                }
            }
        }

        Ok(NavidromeCredentials {
            server_url: self.navidrome_url.clone(),
            username: payload.user,
            password: String::new(),
        })
    }

    fn cache_key(&self, username: &str, password: &str) -> [u8; 32] {
        let mut h = Sha256::new();
        h.update(self.pepper);
        h.update((username.len() as u64).to_be_bytes());
        h.update(username.as_bytes());
        h.update([0u8]);
        h.update((password.len() as u64).to_be_bytes());
        h.update(password.as_bytes());
        h.finalize().into()
    }

    pub fn extract_credentials(&self, headers: &HeaderMap) -> Option<NavidromeCredentials> {
        // Support either explicit Emify headers or standard HTTP Basic auth
        if let (Some(u), Some(p)) = (
            headers.get("x-emify-user").and_then(|v| v.to_str().ok()),
            headers.get("x-emify-pass").and_then(|v| v.to_str().ok()),
        ) {
            return Some(NavidromeCredentials {
                server_url: self.navidrome_url.clone(),
                username: u.to_string(),
                password: p.to_string(),
            });
        }

        let auth = headers.get("authorization")?.to_str().ok()?;
        let encoded = auth.strip_prefix("Basic ")?;
        let decoded = base64::engine::general_purpose::STANDARD.decode(encoded).ok()?;
        let text = String::from_utf8(decoded).ok()?;
        let (user, pass) = text.split_once(':')?;
        Some(NavidromeCredentials {
            server_url: self.navidrome_url.clone(),
            username: user.to_string(),
            password: pass.to_string(),
        })
    }

    /// Verify username & password directly against Navidrome (without `ALLOWED_UPLOAD_USERS` gate).
    /// Used by WebSocket `auth_hello`, Emify Connect, Casting, and Jam hosting/joining.
    pub async fn verify_user(
        &self,
        username: &str,
        password: &str,
    ) -> Result<NavidromeCredentials, (StatusCode, String)> {
        if username.trim().is_empty() || password.is_empty() {
            if self.local_gci_mode {
                return Ok(self.local_gci_fallback_creds());
            }
            return Err((
                StatusCode::UNAUTHORIZED,
                "Missing Navidrome username or password".to_string(),
            ));
        }

        let creds = NavidromeCredentials {
            server_url: self.navidrome_url.clone(),
            username: username.to_string(),
            password: password.to_string(),
        };

        let key = self.cache_key(username, password);
        let now = Instant::now();
        {
            let guard = self.cache.read().await;
            if let Some(entry) = guard.get(&key) {
                if entry.expires_at > now {
                    return if entry.is_allowed {
                        Ok(creds)
                    } else {
                        Err((
                            StatusCode::UNAUTHORIZED,
                            "Invalid Navidrome credentials".to_string(),
                        ))
                    };
                }
            }
        }

        let client = NavidromeClient::with_client(self.http.clone(), creds.clone());
        match client.ping().await {
            Ok(()) => {
                let insert_now = Instant::now();
                let mut guard = self.cache.write().await;
                guard.retain(|_, v| v.expires_at > insert_now);
                if guard.len() >= self.max_cache_entries && !guard.contains_key(&key) {
                    let to_remove = (guard.len() - self.max_cache_entries) + 1;
                    let mut entries: Vec<([u8; 32], Instant)> =
                        guard.iter().map(|(k, v)| (*k, v.expires_at)).collect();
                    entries.sort_by_key(|(_, exp)| *exp);
                    for (old_key, _) in entries.into_iter().take(to_remove) {
                        guard.remove(&old_key);
                    }
                }
                guard.insert(
                    key,
                    CachedAuth {
                        is_allowed: true,
                        expires_at: insert_now + POSITIVE_TTL,
                    },
                );
                Ok(creds)
            }
            Err(err) => {
                let is_invalid_creds = match &err {
                    CoreError::Subsonic { code, .. } => matches!(code, 40 | 41 | 50),
                    CoreError::Http(http_err) => matches!(
                        http_err.status(),
                        Some(reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN)
                    ),
                    CoreError::InvalidUrl => false,
                };

                if is_invalid_creds {
                    let insert_now = Instant::now();
                    let mut guard = self.cache.write().await;
                    guard.retain(|_, v| v.expires_at > insert_now);
                    if guard.len() >= self.max_cache_entries && !guard.contains_key(&key) {
                        let to_remove = (guard.len() - self.max_cache_entries) + 1;
                        let mut entries: Vec<([u8; 32], Instant)> =
                            guard.iter().map(|(k, v)| (*k, v.expires_at)).collect();
                        entries.sort_by_key(|(_, exp)| *exp);
                        for (old_key, _) in entries.into_iter().take(to_remove) {
                            guard.remove(&old_key);
                        }
                    }
                    guard.insert(
                        key,
                        CachedAuth {
                            is_allowed: false,
                            expires_at: insert_now + NEGATIVE_TTL,
                        },
                    );
                    Err((
                        StatusCode::UNAUTHORIZED,
                        "Navidrome rejected the provided credentials".to_string(),
                    ))
                } else {
                    let status = match &err {
                        CoreError::Http(http_err) if http_err.is_connect() || http_err.is_timeout() => {
                            StatusCode::SERVICE_UNAVAILABLE
                        }
                        _ => StatusCode::BAD_GATEWAY,
                    };
                    match err {
                        CoreError::Http(http_err) => {
                            tracing::warn!(
                                "Navidrome upstream auth check failed: {}",
                                http_err.without_url()
                            );
                        }
                        other => {
                            tracing::warn!("Navidrome upstream auth check failed: {other}");
                        }
                    }
                    Err((status, "Navidrome upstream unavailable".to_string()))
                }
            }
        }
    }

    fn local_gci_fallback_creds(&self) -> NavidromeCredentials {
        NavidromeCredentials {
            server_url: String::new(),
            username: "gci-local".to_string(),
            password: String::new(),
        }
    }

    /// Verify HTTP header credentials against Navidrome (without `ALLOWED_UPLOAD_USERS` gate).
    /// Accepts `Authorization: Bearer <token>`, `X-Emify-Session: <token>`, or legacy
    /// `X-Emify-User`/`X-Emify-Pass` / `Authorization: Basic` headers.
    pub async fn verify_navidrome_user(
        &self,
        headers: &HeaderMap,
    ) -> Result<NavidromeCredentials, (StatusCode, String)> {
        if let Some(token) = self.extract_session_token(headers) {
            return self.verify_session_token(&token).await;
        }
        let Some(creds) = self.extract_credentials(headers) else {
            if self.local_gci_mode {
                return Ok(self.local_gci_fallback_creds());
            }
            return Err((
                StatusCode::UNAUTHORIZED,
                "Missing Navidrome credentials (provide Bearer session token, X-Emify-User / X-Emify-Pass, or Basic auth)"
                    .to_string(),
            ));
        };
        if self.local_gci_mode && (creds.username.trim().is_empty() || creds.password.is_empty()) {
            return Ok(self.local_gci_fallback_creds());
        }
        match self.verify_user(&creds.username, &creds.password).await {
            Ok(v) => Ok(v),
            Err(_) if self.local_gci_mode => Ok(self.local_gci_fallback_creds()),
            Err(e) => Err(e),
        }
    }

    /// Returns true if `username` is permitted to trigger mutating ingest/upload operations
    /// under the optional `ALLOWED_UPLOAD_USERS` allowlist.
    pub fn is_upload_allowed(&self, username: &str) -> bool {
        match &self.allowed_users {
            Some(allowlist) => allowlist.contains(&username.to_lowercase()),
            None => true,
        }
    }

    /// Verify HTTP header credentials AND enforce optional `ALLOWED_UPLOAD_USERS` allowlist.
    pub async fn verify_mutating_access(
        &self,
        headers: &HeaderMap,
    ) -> Result<NavidromeCredentials, (StatusCode, String)> {
        if let Some(token) = self.extract_session_token(headers) {
            let verified = self.verify_session_token(&token).await?;
            if !self.is_upload_allowed(&verified.username) {
                return Err((
                    StatusCode::FORBIDDEN,
                    format!("User '{}' is not in ALLOWED_UPLOAD_USERS", verified.username),
                ));
            }
            return Ok(verified);
        }
        let Some(creds) = self.extract_credentials(headers) else {
            if self.local_gci_mode {
                return Ok(self.local_gci_fallback_creds());
            }
            return Err((
                StatusCode::UNAUTHORIZED,
                "Missing Navidrome credentials (provide Bearer session token, X-Emify-User / X-Emify-Pass, or Basic auth)"
                    .to_string(),
            ));
        };
        if self.local_gci_mode && (creds.username.trim().is_empty() || creds.password.is_empty()) {
            return Ok(self.local_gci_fallback_creds());
        }

        // Verify password BEFORE checking allowlist to prevent enumerating ALLOWED_UPLOAD_USERS
        let verified = match self.verify_user(&creds.username, &creds.password).await {
            Ok(v) => v,
            Err(_) if self.local_gci_mode => return Ok(self.local_gci_fallback_creds()),
            Err(e) => return Err(e),
        };

        if !self.is_upload_allowed(&verified.username) {
            return Err((
                StatusCode::FORBIDDEN,
                format!("User '{}' is not in ALLOWED_UPLOAD_USERS", verified.username),
            ));
        }

        Ok(verified)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_ok_ping_server() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                if let Ok((mut stream, _)) = listener.accept().await {
                    tokio::spawn(async move {
                        let mut buf = [0u8; 2048];
                        let _ = stream.read(&mut buf).await;
                        let body = r#"{"subsonic-response":{"status":"ok","version":"1.16.1"}}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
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
    async fn auth_cache_evicts_expired_and_caps_size() {
        let url = spawn_ok_ping_server().await;
        let mut auth = NavidromeAuth::new(url, None);
        auth.max_cache_entries = 4;

        // Seed 1 already-expired entry
        let expired_key = auth.cache_key("stale", "pw");
        auth.cache.write().await.insert(
            expired_key,
            CachedAuth {
                is_allowed: true,
                expires_at: Instant::now() - Duration::from_secs(5),
            },
        );

        for i in 0..6 {
            let user = format!("user-{i}");
            auth.verify_user(&user, "secret").await.expect("auth ok");
        }

        let guard = auth.cache.read().await;
        assert!(guard.len() <= 4, "cache exceeded cap: {}", guard.len());
        assert!(!guard.contains_key(&expired_key), "expired entry should be evicted");
    }

    #[tokio::test]
    async fn verify_navidrome_user_ignores_upload_allowlist() {
        let url = spawn_ok_ping_server().await;
        let auth = NavidromeAuth::new(url, Some("admin_only".into()));

        let mut headers = HeaderMap::new();
        headers.insert("x-emify-user", HeaderValue::from_static("bob"));
        headers.insert("x-emify-pass", HeaderValue::from_static("bobpass"));

        // Mutating ingest access rejects bob
        let err = auth.verify_mutating_access(&headers).await.unwrap_err();
        assert_eq!(err.0, StatusCode::FORBIDDEN);

        // General Navidrome user verification allows bob
        let creds = auth.verify_navidrome_user(&headers).await.expect("allowed");
        assert_eq!(creds.username, "bob");
    }

    #[tokio::test]
    async fn navidrome_502_or_timeout_does_not_cache_negative_401() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mode = Arc::new(std::sync::atomic::AtomicU8::new(0));
        let mode_clone = Arc::clone(&mode);

        tokio::spawn(async move {
            loop {
                if let Ok((mut stream, _)) = listener.accept().await {
                    let cur = mode_clone.load(std::sync::atomic::Ordering::SeqCst);
                    tokio::spawn(async move {
                        let mut buf = [0u8; 2048];
                        let _ = stream.read(&mut buf).await;
                        let (status, body) = match cur {
                            0 => ("502 Bad Gateway", r#"{"error":"upstream down"}"#),
                            1 => (
                                "200 OK",
                                r#"{"subsonic-response":{"status":"ok","version":"1.16.1"}}"#,
                            ),
                            _ => (
                                "200 OK",
                                r#"{"subsonic-response":{"status":"failed","error":{"code":40,"message":"Wrong username or password"}}}"#,
                            ),
                        };
                        let resp = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    });
                }
            }
        });

        let auth = NavidromeAuth::new(format!("http://{addr}"), None);

        // 1. Upstream 502 returns 502/503 and does NOT poison NEGATIVE_TTL cache
        let err_502 = auth.verify_user("alice", "secret").await.unwrap_err();
        assert!(
            matches!(err_502.0, StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE),
            "expected 502/503 on upstream failure, got {:?}",
            err_502
        );
        assert!(
            auth.cache.read().await.is_empty(),
            "upstream failure must not populate negative auth cache"
        );

        // 2. When Navidrome recovers immediately, alice succeeds without waiting 15s NEGATIVE_TTL
        mode.store(1, std::sync::atomic::Ordering::SeqCst);
        let ok = auth.verify_user("alice", "secret").await;
        assert!(ok.is_ok(), "alice should succeed after upstream recovers");

        // 3. Subsonic error 40 returns 401 and IS negative-cached
        mode.store(2, std::sync::atomic::Ordering::SeqCst);
        let err_401 = auth.verify_user("alice", "wrongpass").await.unwrap_err();
        assert_eq!(err_401.0, StatusCode::UNAUTHORIZED);
        assert!(auth.cache.read().await.contains_key(&auth.cache_key("alice", "wrongpass")));

        // 4. Unreachable TCP port returns 503 SERVICE_UNAVAILABLE without negative cache
        let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = closed_listener.local_addr().unwrap();
        drop(closed_listener);
        let down_auth = NavidromeAuth::new(format!("http://{closed_addr}"), None);
        let err_conn = down_auth.verify_user("alice", "secret").await.unwrap_err();
        assert!(matches!(
            err_conn.0,
            StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE
        ));
        assert!(down_auth.cache.read().await.is_empty());
    }

    #[tokio::test]
    async fn session_token_mint_verify_allowlist_and_expiry() {
        let url = spawn_ok_ping_server().await;
        let auth = NavidromeAuth::new(url, Some("alice".into()));

        let alice_creds = auth.verify_user("alice", "pw").await.expect("alice ok");
        let bob_creds = auth.verify_user("bob", "pw").await.expect("bob ok");

        let alice_sess = auth.mint_session_token(&alice_creds).await;
        assert_eq!(alice_sess.user, "alice");
        assert!(alice_sess.can_mutate);
        assert!(alice_sess.expires_at > Utc::now().timestamp());

        let bob_sess = auth.mint_session_token(&bob_creds).await;
        assert_eq!(bob_sess.user, "bob");
        assert!(!bob_sess.can_mutate);

        // Bearer header works for both verify_navidrome_user and verify_mutating_access
        let mut alice_headers = HeaderMap::new();
        alice_headers.insert(
            "authorization",
            HeaderValue::from_str(&format!("Bearer {}", alice_sess.token)).unwrap(),
        );
        let verified_alice = auth
            .verify_mutating_access(&alice_headers)
            .await
            .expect("alice mutating ok");
        assert_eq!(verified_alice.username, "alice");
        assert_eq!(verified_alice.password, "pw");

        // X-Emify-Session header works for read, but allowlist blocks bob on mutating
        let mut bob_headers = HeaderMap::new();
        bob_headers.insert(
            "x-emify-session",
            HeaderValue::from_str(&bob_sess.token).unwrap(),
        );
        let verified_bob = auth
            .verify_navidrome_user(&bob_headers)
            .await
            .expect("bob read ok");
        assert_eq!(verified_bob.username, "bob");
        let bob_mut_err = auth.verify_mutating_access(&bob_headers).await.unwrap_err();
        assert_eq!(bob_mut_err.0, StatusCode::FORBIDDEN);

        // Tampered token is rejected with 401
        let tampered = format!("{}X", alice_sess.token);
        let tampered_err = auth.verify_session_token(&tampered).await.unwrap_err();
        assert_eq!(tampered_err.0, StatusCode::UNAUTHORIZED);

        // Expired token is rejected with 401
        let expired_sess = auth.mint_session_token_with_ttl(&alice_creds, -10).await;
        let expired_err = auth
            .verify_session_token(&expired_sess.token)
            .await
            .unwrap_err();
        assert_eq!(expired_err.0, StatusCode::UNAUTHORIZED);
    }
}
