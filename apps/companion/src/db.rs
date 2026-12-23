use std::path::Path;
use std::sync::{Arc, Mutex};

use aes_gcm::{
    aead::{rand_core::RngCore, Aead, AeadCore, KeyInit, OsRng},
    Aes256Gcm, Nonce,
};
use base64::Engine;
use chrono::{DateTime, Utc};
use emify_protocol::{IngestJob, IngestKind, IngestStatus};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

const AEAD_PREFIX: &str = "aead1:";

fn restrict_file_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

fn restrict_dir_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

fn load_or_create_share_key(db_path: &Path) -> [u8; 32] {
    if let Ok(secret) = std::env::var("EMIFY_SHARE_SECRET") {
        let trimmed = secret.trim();
        if !trimmed.is_empty() {
            let mut h = Sha256::new();
            h.update(b"emify-share-key-v1:");
            h.update(trimmed.as_bytes());
            return h.finalize().into();
        }
    }

    if let Some(parent) = db_path.parent() {
        let key_path = parent.join(".share_key");
        if let Ok(existing) = std::fs::read(&key_path) {
            if existing.len() == 32 {
                let mut key = [0u8; 32];
                key.copy_from_slice(&existing);
                restrict_file_permissions(&key_path);
                return key;
            }
        }
        let mut key = [0u8; 32];
        OsRng.fill_bytes(&mut key);
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&key_path) {
            Ok(mut file) => {
                use std::io::Write;
                let _ = file.write_all(&key);
                let _ = file.sync_all();
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if let Ok(existing) = std::fs::read(&key_path) {
                    if existing.len() == 32 {
                        key.copy_from_slice(&existing);
                    }
                }
            }
            Err(_) => {}
        }
        restrict_file_permissions(&key_path);
        return key;
    }

    let mut key = [0u8; 32];
    OsRng.fill_bytes(&mut key);
    key
}

fn encrypt_secret(master_key: &[u8; 32], plaintext: &str) -> String {
    let cipher = Aes256Gcm::new_from_slice(master_key).expect("32-byte AES-256 key");
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ciphertext = cipher
        .encrypt(&nonce, plaintext.as_bytes())
        .expect("AES-256-GCM encryption");

    let mut blob = Vec::with_capacity(12 + ciphertext.len());
    blob.extend_from_slice(nonce.as_slice());
    blob.extend_from_slice(&ciphertext);
    format!(
        "{AEAD_PREFIX}{}",
        base64::engine::general_purpose::STANDARD.encode(blob)
    )
}

fn decrypt_secret(master_key: &[u8; 32], stored: &str) -> String {
    let Some(b64) = stored.strip_prefix(AEAD_PREFIX) else {
        return String::new();
    };
    let Ok(blob) = base64::engine::general_purpose::STANDARD.decode(b64) else {
        return String::new();
    };
    if blob.len() < 12 + 16 {
        return String::new();
    }
    let nonce = Nonce::from_slice(&blob[..12]);
    let ciphertext = &blob[12..];
    let cipher = Aes256Gcm::new_from_slice(master_key).expect("32-byte AES-256 key");
    let Ok(plain) = cipher.decrypt(nonce, ciphertext) else {
        return String::new();
    };
    String::from_utf8(plain).unwrap_or_default()
}

/// Migrate any legacy non-AEAD rows in `public_shares` to AES-256-GCM on database open.
fn migrate_legacy_share_secrets(conn: &Connection, master_key: &[u8; 32]) {
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, owner_pass FROM public_shares WHERE owner_pass NOT LIKE 'aead1:%'",
    ) else {
        return;
    };
    let rows: Vec<(String, String)> = stmt
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .ok()
        .map(|it| it.filter_map(Result::ok).collect())
        .unwrap_or_default();
    drop(stmt);
    for (id, raw_pass) in rows {
        if raw_pass.is_empty() || raw_pass.starts_with("enc1:") {
            continue;
        }
        let sealed = encrypt_secret(master_key, &raw_pass);
        let _ = conn.execute(
            "UPDATE public_shares SET owner_pass = ?1 WHERE id = ?2",
            params![sealed, id],
        );
    }
}

#[derive(Debug, Error)]
pub enum DbError {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("blocking task join: {0}")]
    Join(#[from] tokio::task::JoinError),
    #[error("database mutex poisoned")]
    LockPoisoned,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistSubscription {
    pub id: Uuid,
    pub url: String,
    pub format: String,
    pub interval_mins: u32,
    pub last_synced_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredShareTrack {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_sec: u32,
    #[serde(default)]
    pub suffix: Option<String>,
    #[serde(default)]
    pub cover_art_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct StoredShare {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub subtitle: String,
    pub tracks: Vec<StoredShareTrack>,
    pub allow_download: bool,
    pub start_time_sec: u32,
    pub owner_user: String,
    pub owner_pass: String,
    pub created_at: DateTime<Utc>,
    pub expires_at: Option<DateTime<Utc>>,
}

#[derive(Clone)]
pub struct CompanionDb {
    conn: Arc<Mutex<Connection>>,
    share_key: [u8; 32],
}

impl CompanionDb {
    pub fn open(path: &Path) -> Result<Self, DbError> {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
            restrict_dir_permissions(parent);
        }
        let share_key = load_or_create_share_key(path);
        let conn = Connection::open(path)?;
        restrict_file_permissions(path);
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 5000;
            PRAGMA foreign_keys = ON;
            CREATE TABLE IF NOT EXISTS ingest_jobs (
                id TEXT PRIMARY KEY,
                kind_json TEXT NOT NULL,
                status TEXT NOT NULL,
                source_label TEXT NOT NULL,
                progress_pct INTEGER NOT NULL,
                created_at TEXT NOT NULL,
                error TEXT
            );
            CREATE TABLE IF NOT EXISTS playlist_subscriptions (
                id TEXT PRIMARY KEY,
                url TEXT NOT NULL UNIQUE,
                format TEXT NOT NULL,
                interval_mins INTEGER NOT NULL,
                last_synced_at TEXT,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS public_shares (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                title TEXT NOT NULL,
                subtitle TEXT NOT NULL,
                tracks_json TEXT NOT NULL,
                allow_download INTEGER NOT NULL DEFAULT 0,
                start_time_sec INTEGER NOT NULL DEFAULT 0,
                owner_user TEXT NOT NULL,
                owner_pass TEXT NOT NULL,
                created_at TEXT NOT NULL,
                expires_at TEXT
            );
            CREATE TABLE IF NOT EXISTS smart_playlists (
                id TEXT PRIMARY KEY,
                owner_user TEXT NOT NULL,
                name TEXT NOT NULL,
                definition_json TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_smart_playlists_owner ON smart_playlists(owner_user);
            CREATE TABLE IF NOT EXISTS jam_history (
                id TEXT PRIMARY KEY,
                room_code TEXT NOT NULL,
                host_user TEXT NOT NULL,
                started_at_ms INTEGER NOT NULL,
                ended_at_ms INTEGER NOT NULL,
                participants_json TEXT NOT NULL,
                tracks_json TEXT NOT NULL,
                reaction_count INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_jam_history_host ON jam_history(host_user, ended_at_ms DESC);
            CREATE TABLE IF NOT EXISTS scrobble_accounts (
                owner_user TEXT NOT NULL,
                provider TEXT NOT NULL,
                username TEXT NOT NULL,
                encrypted_token TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                sync_loved INTEGER NOT NULL DEFAULT 1,
                updated_at_ms INTEGER NOT NULL,
                PRIMARY KEY (owner_user, provider)
            );
            CREATE TABLE IF NOT EXISTS scrobble_queue (
                id TEXT PRIMARY KEY,
                owner_user TEXT NOT NULL,
                provider TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                created_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS localized_metadata_cache (
                cache_key TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                source_text TEXT NOT NULL,
                target_lang TEXT NOT NULL,
                romanized TEXT,
                translated TEXT,
                source_lang TEXT,
                provider TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_localized_meta_lang ON localized_metadata_cache(target_lang);
            CREATE TABLE IF NOT EXISTS localized_lyrics_cache (
                cache_key TEXT PRIMARY KEY,
                track_id TEXT NOT NULL,
                target_lang TEXT NOT NULL,
                detected_lang TEXT,
                romanized_json TEXT NOT NULL,
                translated_json TEXT NOT NULL,
                provider TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS play_history_events (
                owner_user TEXT NOT NULL,
                track_id TEXT NOT NULL,
                played_at INTEGER NOT NULL,
                title TEXT NOT NULL,
                artist TEXT NOT NULL,
                album TEXT NOT NULL,
                genre TEXT,
                duration_secs INTEGER NOT NULL DEFAULT 0,
                server_type TEXT,
                bpm REAL,
                camelot_key TEXT,
                format TEXT,
                lossless INTEGER,
                PRIMARY KEY (owner_user, track_id, played_at)
            );
            CREATE INDEX IF NOT EXISTS idx_play_history_owner_time
                ON play_history_events(owner_user, played_at DESC);
            CREATE TABLE IF NOT EXISTS tag_journal_batches (
                id TEXT PRIMARY KEY,
                operation TEXT NOT NULL,
                summary TEXT NOT NULL,
                track_count INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                rolled_back_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_tag_journal_batches_created
                ON tag_journal_batches(created_at DESC);
            CREATE TABLE IF NOT EXISTS tag_journal_entries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                batch_id TEXT NOT NULL REFERENCES tag_journal_batches(id) ON DELETE CASCADE,
                file_path TEXT NOT NULL,
                prev_file_path TEXT,
                before_json TEXT NOT NULL,
                after_json TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_tag_journal_entries_batch
                ON tag_journal_entries(batch_id);
            CREATE TABLE IF NOT EXISTS track_loudness_cache (
                track_id TEXT PRIMARY KEY,
                file_path TEXT NOT NULL,
                file_mtime INTEGER NOT NULL,
                integrated_lufs REAL NOT NULL,
                loudness_range_lu REAL NOT NULL,
                true_peak_linear REAL NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS gamifai_track_profiles (
                track_id TEXT PRIMARY KEY,
                file_path TEXT NOT NULL,
                file_mtime INTEGER NOT NULL,
                file_size INTEGER NOT NULL,
                schema_version INTEGER NOT NULL,
                profile_json TEXT NOT NULL,
                analyzed_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_gamifai_profiles_path
                ON gamifai_track_profiles(file_path);
            ",
        )?;
        migrate_legacy_share_secrets(&conn, &share_key);
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            share_key,
        })
    }

    async fn with_conn<T, F>(&self, f: F) -> Result<T, DbError>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static,
    {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|_| DbError::LockPoisoned)?;
            Ok(f(&guard)?)
        })
        .await?
    }

    pub async fn insert_job(&self, job: &IngestJob) -> Result<(), DbError> {
        let job = job.clone();
        self.with_conn(move |conn| {
            let kind_json = serde_json::to_string(&job.kind).unwrap_or_default();
            let status = serde_json::to_string(&job.status).unwrap_or_else(|_| "\"queued\"".into());
            conn.execute(
                "INSERT INTO ingest_jobs (id, kind_json, status, source_label, progress_pct, created_at, error)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    job.id.to_string(),
                    kind_json,
                    status,
                    job.source_label,
                    job.progress_pct,
                    job.created_at.to_rfc3339(),
                    job.error
                ],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn update_job_status(
        &self,
        id: Uuid,
        status: IngestStatus,
        progress_pct: u8,
        error: Option<String>,
    ) -> Result<(), DbError> {
        self.with_conn(move |conn| {
            let status_json = serde_json::to_string(&status).unwrap_or_else(|_| "\"queued\"".into());
            conn.execute(
                "UPDATE ingest_jobs SET status = ?1, progress_pct = ?2, error = ?3 WHERE id = ?4",
                params![status_json, progress_pct, error, id.to_string()],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn list_jobs(&self, limit: usize) -> Result<Vec<IngestJob>, DbError> {
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT id, kind_json, status, source_label, progress_pct, created_at, error
                 FROM ingest_jobs ORDER BY created_at DESC LIMIT ?1",
            )?;
            let rows = stmt.query_map(params![limit as i64], |row| {
                let id_str: String = row.get(0)?;
                let kind_json: String = row.get(1)?;
                let status_json: String = row.get(2)?;
                let source_label: String = row.get(3)?;
                let progress_pct: u8 = row.get(4)?;
                let created_str: String = row.get(5)?;
                let error: Option<String> = row.get(6)?;

                Ok(IngestJob {
                    id: Uuid::parse_str(&id_str).unwrap_or_else(|_| Uuid::new_v4()),
                    kind: serde_json::from_str(&kind_json).unwrap_or(IngestKind::DirectUpload {
                        filename: source_label.clone(),
                    }),
                    status: serde_json::from_str(&status_json).unwrap_or(IngestStatus::Queued),
                    source_label,
                    progress_pct,
                    created_at: DateTime::parse_from_rfc3339(&created_str)
                        .map(|dt| dt.with_timezone(&Utc))
                        .unwrap_or_else(|_| Utc::now()),
                    error,
                })
            })?;

            Ok(rows.filter_map(Result::ok).collect())
        })
        .await
    }

    pub async fn upsert_subscription(
        &self,
        url: &str,
        format: &str,
        interval_mins: u32,
    ) -> Result<PlaylistSubscription, DbError> {
        let url = url.to_string();
        let format = format.to_string();
        self.with_conn(move |conn| {
            let sub = PlaylistSubscription {
                id: Uuid::new_v4(),
                url,
                format,
                interval_mins,
                last_synced_at: None,
                created_at: Utc::now(),
            };
            conn.execute(
                "INSERT INTO playlist_subscriptions (id, url, format, interval_mins, last_synced_at, created_at)
                 VALUES (?1, ?2, ?3, ?4, NULL, ?5)
                 ON CONFLICT(url) DO UPDATE SET format = excluded.format, interval_mins = excluded.interval_mins",
                params![
                    sub.id.to_string(),
                    sub.url,
                    sub.format,
                    sub.interval_mins,
                    sub.created_at.to_rfc3339()
                ],
            )?;
            Ok(sub)
        })
        .await
    }

    pub async fn list_subscriptions(&self) -> Result<Vec<PlaylistSubscription>, DbError> {
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT id, url, format, interval_mins, last_synced_at, created_at
                 FROM playlist_subscriptions ORDER BY created_at DESC",
            )?;
            let rows = stmt.query_map([], |row| {
                let id_str: String = row.get(0)?;
                let last_synced: Option<String> = row.get(4)?;
                let created_str: String = row.get(5)?;
                Ok(PlaylistSubscription {
                    id: Uuid::parse_str(&id_str).unwrap_or_else(|_| Uuid::new_v4()),
                    url: row.get(1)?,
                    format: row.get(2)?,
                    interval_mins: row.get(3)?,
                    last_synced_at: last_synced
                        .and_then(|s| DateTime::parse_from_rfc3339(&s).ok())
                        .map(|dt| dt.with_timezone(&Utc)),
                    created_at: DateTime::parse_from_rfc3339(&created_str)
                        .map(|dt| dt.with_timezone(&Utc))
                        .unwrap_or_else(|_| Utc::now()),
                })
            })?;
            Ok(rows.filter_map(Result::ok).collect())
        })
        .await
    }

    pub async fn delete_subscription(&self, id: Uuid) -> Result<bool, DbError> {
        self.with_conn(move |conn| {
            let affected = conn.execute(
                "DELETE FROM playlist_subscriptions WHERE id = ?1",
                params![id.to_string()],
            )?;
            Ok(affected > 0)
        })
        .await
    }

    pub async fn mark_subscription_synced(&self, id: Uuid) -> Result<(), DbError> {
        self.with_conn(move |conn| {
            conn.execute(
                "UPDATE playlist_subscriptions SET last_synced_at = ?1 WHERE id = ?2",
                params![Utc::now().to_rfc3339(), id.to_string()],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn insert_share(&self, share: &StoredShare) -> Result<(), DbError> {
        let s = share.clone();
        let encrypted_pass = encrypt_secret(&self.share_key, &s.owner_pass);
        self.with_conn(move |conn| {
            let tracks_json = serde_json::to_string(&s.tracks).unwrap_or_else(|_| "[]".into());
            conn.execute(
                "INSERT INTO public_shares
                 (id, kind, title, subtitle, tracks_json, allow_download, start_time_sec, owner_user, owner_pass, created_at, expires_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    s.id,
                    s.kind,
                    s.title,
                    s.subtitle,
                    tracks_json,
                    if s.allow_download { 1i32 } else { 0i32 },
                    s.start_time_sec as i64,
                    s.owner_user,
                    encrypted_pass,
                    s.created_at.to_rfc3339(),
                    s.expires_at.map(|dt| dt.to_rfc3339()),
                ],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn get_share(&self, id: String) -> Result<Option<StoredShare>, DbError> {
        let share_key = self.share_key;
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT id, kind, title, subtitle, tracks_json, allow_download, start_time_sec, owner_user, owner_pass, created_at, expires_at
                 FROM public_shares WHERE id = ?1",
            )?;
            let mut rows = stmt.query(params![id])?;
            if let Some(row) = rows.next()? {
                let tracks_json: String = row.get(4)?;
                let allow_dl: i32 = row.get(5)?;
                let start_sec: i64 = row.get(6)?;
                let raw_pass: String = row.get(8)?;
                let created_str: String = row.get(9)?;
                let expires_str: Option<String> = row.get(10)?;
                Ok(Some(StoredShare {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    title: row.get(2)?,
                    subtitle: row.get(3)?,
                    tracks: serde_json::from_str(&tracks_json).unwrap_or_default(),
                    allow_download: allow_dl != 0,
                    start_time_sec: start_sec.max(0) as u32,
                    owner_user: row.get(7)?,
                    owner_pass: decrypt_secret(&share_key, &raw_pass),
                    created_at: DateTime::parse_from_rfc3339(&created_str)
                        .map(|dt| dt.with_timezone(&Utc))
                        .unwrap_or_else(|_| Utc::now()),
                    expires_at: expires_str
                        .and_then(|s| DateTime::parse_from_rfc3339(&s).ok())
                        .map(|dt| dt.with_timezone(&Utc)),
                }))
            } else {
                Ok(None)
            }
        })
        .await
    }

    pub async fn list_shares_by_owner(&self, owner: String) -> Result<Vec<StoredShare>, DbError> {
        let share_key = self.share_key;
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT id, kind, title, subtitle, tracks_json, allow_download, start_time_sec, owner_user, owner_pass, created_at, expires_at
                 FROM public_shares WHERE owner_user = ?1 ORDER BY created_at DESC LIMIT 100",
            )?;
            let rows = stmt.query_map(params![owner], |row| {
                let tracks_json: String = row.get(4)?;
                let allow_dl: i32 = row.get(5)?;
                let start_sec: i64 = row.get(6)?;
                let raw_pass: String = row.get(8)?;
                let created_str: String = row.get(9)?;
                let expires_str: Option<String> = row.get(10)?;
                Ok(StoredShare {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    title: row.get(2)?,
                    subtitle: row.get(3)?,
                    tracks: serde_json::from_str(&tracks_json).unwrap_or_default(),
                    allow_download: allow_dl != 0,
                    start_time_sec: start_sec.max(0) as u32,
                    owner_user: row.get(7)?,
                    owner_pass: decrypt_secret(&share_key, &raw_pass),
                    created_at: DateTime::parse_from_rfc3339(&created_str)
                        .map(|dt| dt.with_timezone(&Utc))
                        .unwrap_or_else(|_| Utc::now()),
                    expires_at: expires_str
                        .and_then(|s| DateTime::parse_from_rfc3339(&s).ok())
                        .map(|dt| dt.with_timezone(&Utc)),
                })
            })?;
            Ok(rows.filter_map(Result::ok).collect())
        })
        .await
    }

    pub async fn delete_share_by_owner(&self, id: String, owner: String) -> Result<bool, DbError> {
        self.with_conn(move |conn| {
            let affected = conn.execute(
                "DELETE FROM public_shares WHERE id = ?1 AND owner_user = ?2",
                params![id, owner],
            )?;
            Ok(affected > 0)
        })
        .await
    }

    // -------------------------------------------------------------------------
    // Sprint 2: Smart Playlists (per-user synced rule definitions)
    // -------------------------------------------------------------------------

    pub async fn list_smart_playlists(
        &self,
        owner_user: &str,
    ) -> Result<Vec<crate::smart_playlists::SmartPlaylistRecord>, String> {
        let owner = owner_user.trim().to_ascii_lowercase();
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT id, name, definition_json, updated_at_ms
                 FROM smart_playlists
                 WHERE owner_user = ?1
                 ORDER BY updated_at_ms DESC",
            )?;
            let rows = stmt.query_map(params![owner], |row| {
                let raw_def: String = row.get(2)?;
                Ok(crate::smart_playlists::SmartPlaylistRecord {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    definition_json: serde_json::from_str(&raw_def)
                        .unwrap_or_else(|_| serde_json::json!({})),
                    updated_at_ms: row.get(3)?,
                })
            })?;
            Ok(rows.filter_map(Result::ok).collect())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn upsert_smart_playlist(
        &self,
        owner_user: &str,
        id: &str,
        name: &str,
        definition_json: &serde_json::Value,
    ) -> Result<crate::smart_playlists::SmartPlaylistRecord, String> {
        let owner = owner_user.trim().to_ascii_lowercase();
        let id = id.to_string();
        let name = name.to_string();
        let def_str = serde_json::to_string(definition_json).unwrap_or_else(|_| "{}".to_string());
        let def_clone = definition_json.clone();
        let now_ms = Utc::now().timestamp_millis();
        self.with_conn(move |conn| {
            conn.execute(
                "INSERT INTO smart_playlists (id, owner_user, name, definition_json, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(id) DO UPDATE SET
                   name = excluded.name,
                   definition_json = excluded.definition_json,
                   updated_at_ms = excluded.updated_at_ms
                 WHERE smart_playlists.owner_user = excluded.owner_user",
                params![id, owner, name, def_str, now_ms],
            )?;
            Ok(crate::smart_playlists::SmartPlaylistRecord {
                id,
                name,
                definition_json: def_clone,
                updated_at_ms: now_ms,
            })
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn delete_smart_playlist(&self, owner_user: &str, id: &str) -> Result<bool, String> {
        let owner = owner_user.trim().to_ascii_lowercase();
        let id = id.to_string();
        self.with_conn(move |conn| {
            let affected = conn.execute(
                "DELETE FROM smart_playlists WHERE id = ?1 AND owner_user = ?2",
                params![id, owner],
            )?;
            Ok(affected > 0)
        })
        .await
        .map_err(|e| e.to_string())
    }

    // -------------------------------------------------------------------------
    // Sprint 3: Jam History Persistence
    // -------------------------------------------------------------------------

    pub async fn record_jam_history(
        &self,
        entry: emify_protocol::JamHistoryEntry,
    ) -> Result<(), String> {
        self.with_conn(move |conn| {
            let participants_json =
                serde_json::to_string(&entry.participants).unwrap_or_else(|_| "[]".to_string());
            let tracks_json =
                serde_json::to_string(&entry.tracks).unwrap_or_else(|_| "[]".to_string());
            conn.execute(
                "INSERT INTO jam_history (id, room_code, host_user, started_at_ms, ended_at_ms, participants_json, tracks_json, reaction_count)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                   ended_at_ms = excluded.ended_at_ms,
                   participants_json = excluded.participants_json,
                   tracks_json = excluded.tracks_json,
                   reaction_count = excluded.reaction_count",
                params![
                    entry.id,
                    entry.room_code,
                    entry.host_user.to_ascii_lowercase(),
                    entry.started_at_ms,
                    entry.ended_at_ms,
                    participants_json,
                    tracks_json,
                    entry.reaction_count as i64
                ],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn list_jam_history(
        &self,
        owner_user: &str,
    ) -> Result<Vec<emify_protocol::JamHistoryEntry>, String> {
        let owner = owner_user.trim().to_ascii_lowercase();
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT id, room_code, host_user, started_at_ms, ended_at_ms, participants_json, tracks_json, reaction_count
                 FROM jam_history
                 WHERE host_user = ?1
                 ORDER BY ended_at_ms DESC
                 LIMIT 50",
            )?;
            let rows = stmt.query_map(params![owner], |row| {
                let p_raw: String = row.get(5)?;
                let t_raw: String = row.get(6)?;
                let reactions: i64 = row.get(7)?;
                Ok(emify_protocol::JamHistoryEntry {
                    id: row.get(0)?,
                    room_code: row.get(1)?,
                    host_user: row.get(2)?,
                    started_at_ms: row.get(3)?,
                    ended_at_ms: row.get(4)?,
                    participants: serde_json::from_str(&p_raw).unwrap_or_default(),
                    tracks: serde_json::from_str(&t_raw).unwrap_or_default(),
                    reaction_count: reactions.max(0) as u32,
                })
            })?;
            Ok(rows.filter_map(Result::ok).collect())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn delete_jam_history(&self, owner_user: &str, id: &str) -> Result<bool, String> {
        let owner = owner_user.trim().to_ascii_lowercase();
        let id = id.to_string();
        self.with_conn(move |conn| {
            let affected = conn.execute(
                "DELETE FROM jam_history WHERE id = ?1 AND host_user = ?2",
                params![id, owner],
            )?;
            Ok(affected > 0)
        })
        .await
        .map_err(|e| e.to_string())
    }

    // -------------------------------------------------------------------------
    // Sprint 4: Encrypted Scrobble Accounts (Last.fm / ListenBrainz) & Retry Queue
    // -------------------------------------------------------------------------

    pub async fn upsert_scrobble_account(
        &self,
        owner_user: &str,
        provider: &str,
        username: &str,
        raw_token: &str,
        enabled: bool,
        sync_loved: bool,
    ) -> Result<(), String> {
        let owner = owner_user.trim().to_ascii_lowercase();
        let provider = provider.trim().to_ascii_lowercase();
        let username = username.trim().to_string();
        let sealed = encrypt_secret(&self.share_key, raw_token);
        let now_ms = Utc::now().timestamp_millis();
        self.with_conn(move |conn| {
            conn.execute(
                "INSERT INTO scrobble_accounts (owner_user, provider, username, encrypted_token, enabled, sync_loved, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(owner_user, provider) DO UPDATE SET
                   username = excluded.username,
                   encrypted_token = excluded.encrypted_token,
                   enabled = excluded.enabled,
                   sync_loved = excluded.sync_loved,
                   updated_at_ms = excluded.updated_at_ms",
                params![
                    owner,
                    provider,
                    username,
                    sealed,
                    if enabled { 1 } else { 0 },
                    if sync_loved { 1 } else { 0 },
                    now_ms
                ],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn list_scrobble_accounts(
        &self,
        owner_user: &str,
    ) -> Result<Vec<(String, String, bool, bool, i64)>, String> {
        let owner = owner_user.trim().to_ascii_lowercase();
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT provider, username, enabled, sync_loved, updated_at_ms
                 FROM scrobble_accounts
                 WHERE owner_user = ?1",
            )?;
            let rows = stmt.query_map(params![owner], |row| {
                let en: i32 = row.get(2)?;
                let sl: i32 = row.get(3)?;
                Ok((row.get(0)?, row.get(1)?, en != 0, sl != 0, row.get(4)?))
            })?;
            Ok(rows.filter_map(Result::ok).collect())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn get_scrobble_account_secret(
        &self,
        owner_user: &str,
        provider: &str,
    ) -> Result<Option<(String, String, bool, bool)>, String> {
        let owner = owner_user.trim().to_ascii_lowercase();
        let provider = provider.trim().to_ascii_lowercase();
        let share_key = self.share_key;
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT username, encrypted_token, enabled, sync_loved
                 FROM scrobble_accounts
                 WHERE owner_user = ?1 AND provider = ?2",
            )?;
            let mut rows = stmt.query_map(params![owner, provider], |row| {
                let enc: String = row.get(1)?;
                let en: i32 = row.get(2)?;
                let sl: i32 = row.get(3)?;
                Ok((
                    row.get::<_, String>(0)?,
                    decrypt_secret(&share_key, &enc),
                    en != 0,
                    sl != 0,
                ))
            })?;
            match rows.next() {
                Some(Ok(val)) => Ok(Some(val)),
                _ => Ok(None),
            }
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn delete_scrobble_account(
        &self,
        owner_user: &str,
        provider: &str,
    ) -> Result<bool, String> {
        let owner = owner_user.trim().to_ascii_lowercase();
        let provider = provider.trim().to_ascii_lowercase();
        self.with_conn(move |conn| {
            let affected = conn.execute(
                "DELETE FROM scrobble_accounts WHERE owner_user = ?1 AND provider = ?2",
                params![owner, provider],
            )?;
            Ok(affected > 0)
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn enqueue_scrobble(
        &self,
        owner_user: &str,
        provider: &str,
        payload_json: &str,
    ) -> Result<(), String> {
        let id = Uuid::new_v4().to_string();
        let owner = owner_user.trim().to_ascii_lowercase();
        let provider = provider.trim().to_ascii_lowercase();
        let payload = payload_json.to_string();
        let now_ms = Utc::now().timestamp_millis();
        self.with_conn(move |conn| {
            conn.execute(
                "INSERT INTO scrobble_queue (id, owner_user, provider, payload_json, attempts, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, 0, ?5)",
                params![id, owner, provider, payload, now_ms],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn list_pending_scrobbles(
        &self,
        limit: usize,
    ) -> Result<Vec<(String, String, String, String, i64)>, String> {
        let lim = limit.min(100) as i64;
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT id, owner_user, provider, payload_json, attempts
                 FROM scrobble_queue
                 WHERE attempts < 5
                 ORDER BY created_at_ms ASC
                 LIMIT ?1",
            )?;
            let rows = stmt.query_map(params![lim], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            })?;
            Ok(rows.filter_map(Result::ok).collect())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn mark_scrobble_delivered(&self, id: &str) -> Result<(), String> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            conn.execute("DELETE FROM scrobble_queue WHERE id = ?1", params![id])?;
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn bump_scrobble_attempt(&self, id: &str) -> Result<(), String> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            conn.execute(
                "UPDATE scrobble_queue SET attempts = attempts + 1 WHERE id = ?1",
                params![id],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn get_localized_metadata(
        &self,
        cache_key: &str,
    ) -> Result<Option<LocalizedMetadataRow>, String> {
        let key = cache_key.to_string();
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT cache_key, kind, source_text, target_lang, romanized, translated, source_lang, provider, updated_at
                 FROM localized_metadata_cache
                 WHERE cache_key = ?1",
            )?;
            let mut rows = stmt.query_map(params![key], |row| {
                Ok(LocalizedMetadataRow {
                    cache_key: row.get(0)?,
                    kind: row.get(1)?,
                    source_text: row.get(2)?,
                    target_lang: row.get(3)?,
                    romanized: row.get(4)?,
                    translated: row.get(5)?,
                    source_lang: row.get(6)?,
                    provider: row.get(7)?,
                    updated_at: row.get(8)?,
                })
            })?;
            Ok(rows.next().and_then(Result::ok))
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn upsert_localized_metadata(&self, row: LocalizedMetadataRow) -> Result<(), String> {
        self.with_conn(move |conn| {
            conn.execute(
                "INSERT INTO localized_metadata_cache
                 (cache_key, kind, source_text, target_lang, romanized, translated, source_lang, provider, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(cache_key) DO UPDATE SET
                   romanized = excluded.romanized,
                   translated = excluded.translated,
                   source_lang = excluded.source_lang,
                   provider = excluded.provider,
                   updated_at = excluded.updated_at",
                params![
                    row.cache_key,
                    row.kind,
                    row.source_text,
                    row.target_lang,
                    row.romanized,
                    row.translated,
                    row.source_lang,
                    row.provider,
                    row.updated_at
                ],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn list_localized_metadata_for_lang(
        &self,
        target_lang: &str,
        limit: usize,
    ) -> Result<Vec<LocalizedMetadataRow>, String> {
        let lang = target_lang.to_string();
        let lim = limit.min(10_000) as i64;
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT cache_key, kind, source_text, target_lang, romanized, translated, source_lang, provider, updated_at
                 FROM localized_metadata_cache
                 WHERE target_lang = ?1
                 ORDER BY updated_at DESC
                 LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![lang, lim], |row| {
                Ok(LocalizedMetadataRow {
                    cache_key: row.get(0)?,
                    kind: row.get(1)?,
                    source_text: row.get(2)?,
                    target_lang: row.get(3)?,
                    romanized: row.get(4)?,
                    translated: row.get(5)?,
                    source_lang: row.get(6)?,
                    provider: row.get(7)?,
                    updated_at: row.get(8)?,
                })
            })?;
            Ok(rows.filter_map(Result::ok).collect())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn get_localized_lyrics(
        &self,
        cache_key: &str,
    ) -> Result<Option<LocalizedLyricsRow>, String> {
        let key = cache_key.to_string();
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT cache_key, track_id, target_lang, detected_lang, romanized_json, translated_json, provider, updated_at
                 FROM localized_lyrics_cache
                 WHERE cache_key = ?1",
            )?;
            let mut rows = stmt.query_map(params![key], |row| {
                Ok(LocalizedLyricsRow {
                    cache_key: row.get(0)?,
                    track_id: row.get(1)?,
                    target_lang: row.get(2)?,
                    detected_lang: row.get(3)?,
                    romanized_json: row.get(4)?,
                    translated_json: row.get(5)?,
                    provider: row.get(6)?,
                    updated_at: row.get(7)?,
                })
            })?;
            Ok(rows.next().and_then(Result::ok))
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn upsert_localized_lyrics(&self, row: LocalizedLyricsRow) -> Result<(), String> {
        self.with_conn(move |conn| {
            conn.execute(
                "INSERT INTO localized_lyrics_cache
                 (cache_key, track_id, target_lang, detected_lang, romanized_json, translated_json, provider, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(cache_key) DO UPDATE SET
                   detected_lang = excluded.detected_lang,
                   romanized_json = excluded.romanized_json,
                   translated_json = excluded.translated_json,
                   provider = excluded.provider,
                   updated_at = excluded.updated_at",
                params![
                    row.cache_key,
                    row.track_id,
                    row.target_lang,
                    row.detected_lang,
                    row.romanized_json,
                    row.translated_json,
                    row.provider,
                    row.updated_at
                ],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn insert_play_history_events(
        &self,
        owner_user: &str,
        events: Vec<PlayHistoryEventRow>,
    ) -> Result<usize, String> {
        let owner = owner_user.trim().to_lowercase();
        self.with_conn(move |conn| {
            let mut inserted = 0usize;
            let mut stmt = conn.prepare(
                "INSERT OR IGNORE INTO play_history_events
                 (owner_user, track_id, played_at, title, artist, album, genre, duration_secs, server_type, bpm, camelot_key, format, lossless)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            )?;
            for ev in events {
                let lossless_i: Option<i64> = ev.lossless.map(|b| if b { 1 } else { 0 });
                let changed = stmt.execute(params![
                    owner,
                    ev.track_id,
                    ev.played_at,
                    ev.title,
                    ev.artist,
                    ev.album,
                    ev.genre,
                    ev.duration_secs,
                    ev.server_type,
                    ev.bpm,
                    ev.camelot_key,
                    ev.format,
                    lossless_i
                ])?;
                inserted += changed;
            }
            Ok(inserted)
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn list_play_history_events(
        &self,
        owner_user: &str,
        since_ms: i64,
        limit: usize,
    ) -> Result<Vec<PlayHistoryEventRow>, String> {
        let owner = owner_user.trim().to_lowercase();
        let lim = limit.min(10_000) as i64;
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT track_id, played_at, title, artist, album, genre, duration_secs, server_type, bpm, camelot_key, format, lossless
                 FROM play_history_events
                 WHERE owner_user = ?1 AND played_at >= ?2
                 ORDER BY played_at DESC
                 LIMIT ?3",
            )?;
            let rows = stmt.query_map(params![owner, since_ms, lim], |row| {
                let lossless_raw: Option<i64> = row.get(11)?;
                Ok(PlayHistoryEventRow {
                    track_id: row.get(0)?,
                    played_at: row.get(1)?,
                    title: row.get(2)?,
                    artist: row.get(3)?,
                    album: row.get(4)?,
                    genre: row.get(5)?,
                    duration_secs: row.get(6)?,
                    server_type: row.get(7)?,
                    bpm: row.get(8)?,
                    camelot_key: row.get(9)?,
                    format: row.get(10)?,
                    lossless: lossless_raw.map(|v| v != 0),
                })
            })?;
            Ok(rows.filter_map(Result::ok).collect())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn insert_tag_journal_batch(
        &self,
        id: &str,
        operation: &str,
        summary: &str,
        entries: Vec<NewTagJournalEntry>,
    ) -> Result<TagJournalBatch, String> {
        let id = id.to_string();
        let operation = operation.to_string();
        let summary = summary.to_string();
        let created_at = Utc::now().timestamp_millis();
        let added_count = entries.len();
        self.with_conn(move |conn| {
            let tx = conn.unchecked_transaction()?;
            let existing: Option<(String, String, i64, i64, Option<i64>)> = {
                let mut check = tx.prepare(
                    "SELECT operation, summary, track_count, created_at, rolled_back_at
                     FROM tag_journal_batches WHERE id = ?1",
                )?;
                let mut rows = check.query(params![id])?;
                if let Some(row) = rows.next()? {
                    Some((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                } else {
                    None
                }
            };

            let (final_op, final_summary, final_count, final_created_at) =
                if let Some((ex_op, ex_summary, ex_count, ex_created, rolled_back_at)) = existing {
                    if rolled_back_at.is_some() {
                        return Err(rusqlite::Error::InvalidParameterName(
                            "Cannot append entries to an already rolled-back tag journal batch"
                                .to_string(),
                        ));
                    }
                    let total_count = (ex_count.max(0) as usize) + added_count;
                    let merged_summary = if ex_summary.starts_with("Write tags (")
                        && summary.starts_with("Write tags (")
                    {
                        format!("Write tags ({total_count} tracks)")
                    } else if !ex_summary.starts_with("Write tags (") && !ex_summary.is_empty() {
                        ex_summary
                    } else if !summary.is_empty() {
                        summary
                    } else {
                        ex_summary
                    };
                    tx.execute(
                        "UPDATE tag_journal_batches
                         SET track_count = ?2, summary = ?3
                         WHERE id = ?1",
                        params![id, total_count as i64, merged_summary],
                    )?;
                    (ex_op, merged_summary, total_count, ex_created)
                } else {
                    tx.execute(
                        "INSERT INTO tag_journal_batches (id, operation, summary, track_count, created_at, rolled_back_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, NULL)",
                        params![id, operation, summary, added_count as i64, created_at],
                    )?;
                    (operation, summary, added_count, created_at)
                };

            {
                let mut stmt = tx.prepare(
                    "INSERT INTO tag_journal_entries (batch_id, file_path, prev_file_path, before_json, after_json)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                )?;
                for entry in entries {
                    stmt.execute(params![
                        id,
                        entry.file_path,
                        entry.prev_file_path,
                        entry.before_json,
                        entry.after_json,
                    ])?;
                }
            }
            tx.commit()?;
            Ok(TagJournalBatch {
                id,
                operation: final_op,
                summary: final_summary,
                track_count: final_count,
                created_at: final_created_at,
                rolled_back_at: None,
            })
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn list_tag_journal_batches(
        &self,
        limit: usize,
    ) -> Result<Vec<TagJournalBatch>, String> {
        let lim = limit.clamp(1, 200) as i64;
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT id, operation, summary, track_count, created_at, rolled_back_at
                 FROM tag_journal_batches
                 ORDER BY created_at DESC
                 LIMIT ?1",
            )?;
            let rows = stmt.query_map(params![lim], |row| {
                Ok(TagJournalBatch {
                    id: row.get(0)?,
                    operation: row.get(1)?,
                    summary: row.get(2)?,
                    track_count: row.get::<_, i64>(3)?.max(0) as usize,
                    created_at: row.get(4)?,
                    rolled_back_at: row.get(5)?,
                })
            })?;
            Ok(rows.filter_map(Result::ok).collect())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn get_tag_journal_batch(
        &self,
        batch_id: &str,
    ) -> Result<Option<(TagJournalBatch, Vec<TagJournalEntry>)>, String> {
        let bid = batch_id.to_string();
        self.with_conn(move |conn| {
            let mut bstmt = conn.prepare(
                "SELECT id, operation, summary, track_count, created_at, rolled_back_at
                 FROM tag_journal_batches WHERE id = ?1",
            )?;
            let mut brows = bstmt.query(params![bid])?;
            let Some(brow) = brows.next()? else {
                return Ok(None);
            };
            let batch = TagJournalBatch {
                id: brow.get(0)?,
                operation: brow.get(1)?,
                summary: brow.get(2)?,
                track_count: brow.get::<_, i64>(3)?.max(0) as usize,
                created_at: brow.get(4)?,
                rolled_back_at: brow.get(5)?,
            };
            drop(brows);
            drop(bstmt);

            let mut estmt = conn.prepare(
                "SELECT id, batch_id, file_path, prev_file_path, before_json, after_json
                 FROM tag_journal_entries WHERE batch_id = ?1 ORDER BY id ASC",
            )?;
            let entries = estmt
                .query_map(params![batch.id.clone()], |row| {
                    Ok(TagJournalEntry {
                        id: row.get(0)?,
                        batch_id: row.get(1)?,
                        file_path: row.get(2)?,
                        prev_file_path: row.get(3)?,
                        before_json: row.get(4)?,
                        after_json: row.get(5)?,
                    })
                })?
                .filter_map(Result::ok)
                .collect();
            Ok(Some((batch, entries)))
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn mark_tag_journal_rolled_back(
        &self,
        batch_id: &str,
        rolled_back_at: i64,
    ) -> Result<(), String> {
        let bid = batch_id.to_string();
        self.with_conn(move |conn| {
            conn.execute(
                "UPDATE tag_journal_batches SET rolled_back_at = ?1 WHERE id = ?2",
                params![rolled_back_at, bid],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn get_track_loudness(
        &self,
        track_id: &str,
    ) -> Result<Option<TrackLoudnessCacheRow>, DbError> {
        let tid = track_id.to_string();
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT track_id, file_path, file_mtime, integrated_lufs, loudness_range_lu, true_peak_linear, updated_at
                 FROM track_loudness_cache WHERE track_id = ?1",
            )?;
            let mut rows = stmt.query(params![tid])?;
            if let Some(row) = rows.next()? {
                Ok(Some(TrackLoudnessCacheRow {
                    track_id: row.get(0)?,
                    file_path: row.get(1)?,
                    file_mtime: row.get(2)?,
                    integrated_lufs: row.get::<_, f64>(3)? as f32,
                    loudness_range_lu: row.get::<_, f64>(4)? as f32,
                    true_peak_linear: row.get::<_, f64>(5)? as f32,
                    updated_at: row.get(6)?,
                }))
            } else {
                Ok(None)
            }
        })
        .await
    }

    pub async fn upsert_track_loudness(
        &self,
        row: TrackLoudnessCacheRow,
    ) -> Result<(), DbError> {
        self.with_conn(move |conn| {
            conn.execute(
                "INSERT INTO track_loudness_cache
                    (track_id, file_path, file_mtime, integrated_lufs, loudness_range_lu, true_peak_linear, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(track_id) DO UPDATE SET
                    file_path = excluded.file_path,
                    file_mtime = excluded.file_mtime,
                    integrated_lufs = excluded.integrated_lufs,
                    loudness_range_lu = excluded.loudness_range_lu,
                    true_peak_linear = excluded.true_peak_linear,
                    updated_at = excluded.updated_at",
                params![
                    row.track_id,
                    row.file_path,
                    row.file_mtime,
                    row.integrated_lufs as f64,
                    row.loudness_range_lu as f64,
                    row.true_peak_linear as f64,
                    row.updated_at,
                ],
            )?;
            Ok(())
        })
        .await
    }

    // -------------------------------------------------------------------------
    // Gamify Mix+ (GamifAI v1): Track Boundary & Musicality Profile Index
    // -------------------------------------------------------------------------

    pub async fn get_gamifai_profiles_batch(
        &self,
        track_ids: &[String],
    ) -> Result<std::collections::HashMap<String, crate::gamifai::GamifaiTrackProfile>, DbError> {
        let mut unique_ids: Vec<String> = Vec::with_capacity(track_ids.len().min(500));
        let mut seen = std::collections::HashSet::with_capacity(track_ids.len().min(500));
        for raw in track_ids {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                unique_ids.push(trimmed.to_string());
                if unique_ids.len() >= 500 {
                    break;
                }
            }
        }
        if unique_ids.is_empty() {
            return Ok(std::collections::HashMap::new());
        }

        self.with_conn(move |conn| {
            let placeholders = std::iter::repeat_n("?", unique_ids.len())
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "SELECT track_id, profile_json
                 FROM gamifai_track_profiles
                 WHERE track_id IN ({placeholders})"
            );
            let mut stmt = conn.prepare(&sql)?;
            let params_iter = rusqlite::params_from_iter(unique_ids.iter());
            let rows = stmt.query_map(params_iter, |row| {
                let id: String = row.get(0)?;
                let json_str: String = row.get(1)?;
                Ok((id, json_str))
            })?;
            let mut out = std::collections::HashMap::with_capacity(unique_ids.len());
            for row in rows.flatten() {
                if let Ok(profile) =
                    serde_json::from_str::<crate::gamifai::GamifaiTrackProfile>(&row.1)
                {
                    out.insert(row.0, profile);
                }
            }
            Ok(out)
        })
        .await
    }

    pub async fn get_gamifai_profile_by_path(
        &self,
        file_path: &str,
    ) -> Result<Option<crate::gamifai::GamifaiTrackProfile>, DbError> {
        let file_path = file_path.to_string();
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT profile_json
                 FROM gamifai_track_profiles
                 WHERE file_path = ?1
                 ORDER BY analyzed_at DESC
                 LIMIT 1",
            )?;
            let mut rows = stmt.query(params![file_path])?;
            if let Some(row) = rows.next()? {
                let json_str: String = row.get(0)?;
                Ok(serde_json::from_str(&json_str).ok())
            } else {
                Ok(None)
            }
        })
        .await
    }

    pub async fn upsert_gamifai_profile(
        &self,
        profile: crate::gamifai::GamifaiTrackProfile,
    ) -> Result<(), DbError> {
        self.with_conn(move |conn| {
            let profile_json = serde_json::to_string(&profile).unwrap_or_default();
            conn.execute(
                "INSERT INTO gamifai_track_profiles
                 (track_id, file_path, file_mtime, file_size, schema_version, profile_json, analyzed_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(track_id) DO UPDATE SET
                    file_path = excluded.file_path,
                    file_mtime = excluded.file_mtime,
                    file_size = excluded.file_size,
                    schema_version = excluded.schema_version,
                    profile_json = excluded.profile_json,
                    analyzed_at = excluded.analyzed_at",
                params![
                    profile.track_id,
                    profile.file_path,
                    profile.file_mtime,
                    profile.file_size as i64,
                    profile.schema_version as i64,
                    profile_json,
                    profile.analyzed_at,
                ],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn get_gamifai_counts(&self) -> Result<usize, DbError> {
        self.with_conn(move |conn| {
            let count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM gamifai_track_profiles WHERE schema_version >= 1",
                [],
                |row| row.get(0),
            )?;
            Ok(count.max(0) as usize)
        })
        .await
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TagJournalBatch {
    pub id: String,
    pub operation: String,
    pub summary: String,
    pub track_count: usize,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rolled_back_at: Option<i64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TagJournalEntry {
    pub id: i64,
    pub batch_id: String,
    pub file_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prev_file_path: Option<String>,
    pub before_json: String,
    pub after_json: String,
}

#[derive(Debug, Clone)]
pub struct NewTagJournalEntry {
    pub file_path: String,
    pub prev_file_path: Option<String>,
    pub before_json: String,
    pub after_json: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlayHistoryEventRow {
    pub track_id: String,
    pub played_at: i64,
    pub title: String,
    pub artist: String,
    pub album: String,
    #[serde(default)]
    pub genre: Option<String>,
    #[serde(default)]
    pub duration_secs: i64,
    #[serde(default)]
    pub server_type: Option<String>,
    #[serde(default)]
    pub bpm: Option<f64>,
    #[serde(default)]
    pub camelot_key: Option<String>,
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default)]
    pub lossless: Option<bool>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalizedMetadataRow {
    pub cache_key: String,
    pub kind: String,
    pub source_text: String,
    pub target_lang: String,
    pub romanized: Option<String>,
    pub translated: Option<String>,
    pub source_lang: Option<String>,
    pub provider: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalizedLyricsRow {
    pub cache_key: String,
    pub track_id: String,
    pub target_lang: String,
    pub detected_lang: Option<String>,
    pub romanized_json: String,
    pub translated_json: String,
    pub provider: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackLoudnessCacheRow {
    pub track_id: String,
    pub file_path: String,
    pub file_mtime: i64,
    pub integrated_lufs: f32,
    pub loudness_range_lu: f32,
    pub true_peak_linear: f32,
    pub updated_at: i64,
}

#[cfg(test)]
mod track_loudness_tests {
    use super::*;

    #[tokio::test]
    async fn track_loudness_cache_roundtrip_and_mtime_update() {
        let tmp = tempfile::TempDir::new().unwrap();
        let db = CompanionDb::open(&tmp.path().join("companion_test.sqlite")).unwrap();

        assert!(db.get_track_loudness("trk-1").await.unwrap().is_none());

        let initial = TrackLoudnessCacheRow {
            track_id: "trk-1".into(),
            file_path: "Artist/Album/01.flac".into(),
            file_mtime: 1_700_000_000,
            integrated_lufs: -23.4,
            loudness_range_lu: 13.8,
            true_peak_linear: 0.975,
            updated_at: 1_700_000_100,
        };
        db.upsert_track_loudness(initial.clone()).await.unwrap();

        let fetched = db
            .get_track_loudness("trk-1")
            .await
            .unwrap()
            .expect("cached row");
        assert_eq!(fetched.track_id, "trk-1");
        assert_eq!(fetched.file_path, "Artist/Album/01.flac");
        assert_eq!(fetched.file_mtime, 1_700_000_000);
        assert!((fetched.integrated_lufs - (-23.4)).abs() < 1e-3);
        assert!((fetched.loudness_range_lu - 13.8).abs() < 1e-3);
        assert!((fetched.true_peak_linear - 0.975).abs() < 1e-3);

        // Upsert on new mtime overwrites cleanly
        let updated = TrackLoudnessCacheRow {
            file_mtime: 1_700_005_000,
            integrated_lufs: -15.8,
            loudness_range_lu: 7.2,
            true_peak_linear: 0.91,
            updated_at: 1_700_005_100,
            ..initial
        };
        db.upsert_track_loudness(updated).await.unwrap();

        let fetched2 = db
            .get_track_loudness("trk-1")
            .await
            .unwrap()
            .expect("updated row");
        assert_eq!(fetched2.file_mtime, 1_700_005_000);
        assert!((fetched2.integrated_lufs - (-15.8)).abs() < 1e-3);
        assert!((fetched2.loudness_range_lu - 7.2).abs() < 1e-3);
        assert!((fetched2.true_peak_linear - 0.91).abs() < 1e-3);
    }

    #[cfg(unix)]
    #[test]
    fn companion_db_open_sets_0700_on_data_dir() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::TempDir::new().unwrap();
        let data_dir = tmp.path().join("companion_data");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::set_permissions(&data_dir, std::fs::Permissions::from_mode(0o755)).unwrap();

        let db_path = data_dir.join("emify_companion.sqlite");
        let _db = CompanionDb::open(&db_path).unwrap();

        let dir_mode = std::fs::metadata(&data_dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700, "DATA_DIR must be restricted to 0700");

        let file_mode = std::fs::metadata(&db_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(file_mode, 0o600, "SQLite DB file must be restricted to 0600");
    }
}
