pub mod audiomuse;
pub mod catalog;

use std::sync::OnceLock;
use std::time::Duration;

use emify_protocol::{JamTrackRef, Track, TrackSource};
use reqwest::{Client, Url};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("HTTP request failed: {0}")]
    Http(#[from] reqwest::Error),
    #[error("Subsonic API error ({code}): {message}")]
    Subsonic { code: i32, message: String },
    #[error("Invalid server URL")]
    InvalidUrl,
}

/// Shared pooled HTTP client for standard JSON/REST API calls (5s connect, 15s total timeout).
pub fn shared_http_client() -> Client {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            Client::builder()
                .connect_timeout(Duration::from_secs(5))
                .timeout(Duration::from_secs(15))
                .pool_idle_timeout(Duration::from_secs(60))
                .pool_max_idle_per_host(16)
                .user_agent("EmifyCompanion/0.1.0")
                .build()
                .expect("failed to build shared reqwest client")
        })
        .clone()
}

/// Shared pooled HTTP client for long-lived audio/media proxy streams (5s connect, 30s read timeout).
pub fn build_streaming_http_client() -> Client {
    static STREAM_CLIENT: OnceLock<Client> = OnceLock::new();
    STREAM_CLIENT
        .get_or_init(|| {
            Client::builder()
                .connect_timeout(Duration::from_secs(5))
                .read_timeout(Duration::from_secs(30))
                .pool_idle_timeout(Duration::from_secs(60))
                .pool_max_idle_per_host(16)
                .user_agent("EmifyCompanion/0.1.0")
                .build()
                .expect("failed to build streaming reqwest client")
        })
        .clone()
}

#[derive(Clone)]
pub struct NavidromeCredentials {
    pub server_url: String,
    pub username: String,
    pub password: String,
}

impl std::fmt::Debug for NavidromeCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NavidromeCredentials")
            .field("server_url", &self.server_url)
            .field("username", &self.username)
            .field("password", &"[REDACTED]")
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SubsonicSong {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub artist_id: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default)]
    pub album_id: Option<String>,
    #[serde(default)]
    pub duration: Option<u32>,
    #[serde(default)]
    pub track: Option<u32>,
    #[serde(default)]
    pub disc_number: Option<u32>,
    #[serde(default)]
    pub year: Option<u32>,
    #[serde(default)]
    pub genre: Option<String>,
    #[serde(default)]
    pub bit_rate: Option<u32>,
    #[serde(default)]
    pub bit_depth: Option<u32>,
    #[serde(default)]
    pub sampling_rate: Option<u32>,
    #[serde(default)]
    pub play_count: Option<u64>,
    #[serde(default)]
    pub user_rating: Option<u8>,
    #[serde(default)]
    pub suffix: Option<String>,
    #[serde(default)]
    pub cover_art: Option<String>,
    #[serde(default)]
    pub starred: Option<String>,
    #[serde(default)]
    pub bpm: Option<f32>,
}

impl SubsonicSong {
    pub fn into_track(&self) -> Track {
        Track {
            id: self.id.clone(),
            title: if self.title.is_empty() {
                "Untitled".to_string()
            } else {
                self.title.clone()
            },
            artist: self
                .artist
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Unknown Artist".to_string()),
            artist_id: self.artist_id.clone(),
            album: self
                .album
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Unknown Album".to_string()),
            album_id: self.album_id.clone(),
            duration_secs: self.duration.unwrap_or(0),
            track_number: self.track,
            year: self.year,
            genre: self.genre.clone(),
            bitrate_kbps: self.bit_rate,
            suffix: self.suffix.clone(),
            cover_art_id: self.cover_art.clone(),
            starred: self.starred.is_some(),
            bpm: self.bpm,
            source: TrackSource::Navidrome,
        }
    }

    pub fn into_jam_track_ref(&self, cover_url: Option<String>) -> JamTrackRef {
        JamTrackRef {
            track_id: self.id.clone(),
            title: if self.title.is_empty() {
                "Untitled".to_string()
            } else {
                self.title.clone()
            },
            artist: self
                .artist
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Unknown Artist".to_string()),
            album: self
                .album
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Unknown Album".to_string()),
            duration_sec: self.duration.unwrap_or(0),
            cover_url,
            stream_url: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SubsonicAlbum {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub artist_id: Option<String>,
    #[serde(default)]
    pub year: Option<u32>,
    #[serde(default)]
    pub genre: Option<String>,
    #[serde(default)]
    pub song_count: Option<u32>,
    #[serde(default)]
    pub duration: Option<u32>,
    #[serde(default)]
    pub cover_art: Option<String>,
    #[serde(default)]
    pub song: Vec<SubsonicSong>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SubsonicArtist {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub album_count: Option<u32>,
    #[serde(default)]
    pub cover_art: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Search3Result {
    #[serde(default)]
    pub song: Vec<SubsonicSong>,
    #[serde(default)]
    pub album: Vec<SubsonicAlbum>,
    #[serde(default)]
    pub artist: Vec<SubsonicArtist>,
}

/// OpenSubsonic / Navidrome client used by both the Tauri core and Companion sidecar.
#[derive(Debug, Clone)]
pub struct NavidromeClient {
    http: Client,
    creds: NavidromeCredentials,
}

#[derive(Debug, Deserialize)]
struct SubsonicEnvelope<T> {
    #[serde(rename = "subsonic-response")]
    response: SubsonicResponse<T>,
}

#[derive(Debug, Deserialize)]
struct SubsonicResponse<T> {
    status: String,
    error: Option<SubsonicApiError>,
    #[serde(flatten)]
    payload: T,
}

#[derive(Debug, Deserialize, Default)]
struct EmptyPayload {}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ScanStatusPayload {
    #[serde(default)]
    scanning: bool,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ScanStatusEnvelope {
    #[serde(default)]
    scan_status: Option<ScanStatusPayload>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Search3Envelope {
    #[serde(default)]
    search_result3: Option<Search3Result>,
}

#[derive(Debug, Deserialize, Default)]
struct SongEnvelope {
    #[serde(default)]
    song: Option<SubsonicSong>,
}

#[derive(Debug, Deserialize, Default)]
struct AlbumEnvelope {
    #[serde(default)]
    album: Option<SubsonicAlbum>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AlbumList2Payload {
    #[serde(default)]
    album: Vec<SubsonicAlbum>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AlbumList2Envelope {
    #[serde(default)]
    album_list2: Option<AlbumList2Payload>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ArtistIndexBucket {
    #[serde(default)]
    artist: Vec<SubsonicArtist>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ArtistsPayload {
    #[serde(default)]
    index: Vec<ArtistIndexBucket>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ArtistsEnvelope {
    #[serde(default)]
    artists: Option<ArtistsPayload>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ArtistDetailPayload {
    #[serde(default)]
    album: Vec<SubsonicAlbum>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ArtistDetailEnvelope {
    #[serde(default)]
    artist: Option<ArtistDetailPayload>,
}

#[derive(Debug, Deserialize)]
struct SubsonicApiError {
    code: i32,
    message: String,
}

impl NavidromeClient {
    pub fn new(creds: NavidromeCredentials) -> Self {
        Self::with_client(shared_http_client(), creds)
    }

    pub fn with_client(http: Client, creds: NavidromeCredentials) -> Self {
        Self { http, creds }
    }

    pub fn credentials(&self) -> &NavidromeCredentials {
        &self.creds
    }

    /// Build OpenSubsonic salted MD5 authentication query parameters.
    pub fn auth_params(&self) -> Vec<(&'static str, String)> {
        let salt = Uuid::new_v4().simple().to_string()[..12].to_string();
        let token = format!("{:x}", md5::compute(format!("{}{}", self.creds.password, salt)));
        vec![
            ("u", self.creds.username.clone()),
            ("t", token),
            ("s", salt),
            ("v", "1.16.1".to_string()),
            ("c", "Emify".to_string()),
            ("f", "json".to_string()),
        ]
    }

    fn endpoint(&self, path: &str) -> Result<Url, CoreError> {
        let base = self.creds.server_url.trim().trim_end_matches('/');
        if base.is_empty() {
            return Err(CoreError::InvalidUrl);
        }
        let raw = format!("{base}/rest/{}", path.trim_start_matches('/'));
        Url::parse(&raw).map_err(|_| CoreError::InvalidUrl)
    }

    fn signed_url(&self, path: &str, extra: &[(&str, String)]) -> Result<String, CoreError> {
        let base_url = self.endpoint(path)?;
        let auth = self.auth_params();
        let mut params: Vec<(&str, String)> = auth;
        for (k, v) in extra {
            params.push((*k, v.clone()));
        }
        let url = Url::parse_with_params(base_url.as_str(), &params)
            .map_err(|_| CoreError::InvalidUrl)?;
        Ok(url.into())
    }

    /// Build a signed OpenSubsonic `stream.view` URL for server-side proxy streaming.
    pub fn stream_url(&self, song_id: &str) -> Result<String, CoreError> {
        self.signed_url("stream.view", &[("id", song_id.to_string())])
    }

    /// Build a signed OpenSubsonic `getCoverArt.view` URL for server-side proxy streaming.
    pub fn cover_art_url(&self, cover_art_id: &str, size: Option<u32>) -> Result<String, CoreError> {
        let mut extra = vec![("id", cover_art_id.to_string())];
        if let Some(sz) = size {
            extra.push(("size", sz.to_string()));
        }
        self.signed_url("getCoverArt.view", &extra)
    }

    async fn get_subsonic<T: DeserializeOwned>(
        &self,
        path: &str,
        extra: &[(&str, String)],
    ) -> Result<T, CoreError> {
        let url = self.endpoint(path)?;
        let mut query = self.auth_params();
        for (k, v) in extra {
            query.push((*k, v.clone()));
        }

        let resp = self
            .http
            .get(url)
            .query(&query)
            .send()
            .await?
            .error_for_status()?;

        let env: SubsonicEnvelope<T> = resp.json().await?;
        if env.response.status == "ok" {
            Ok(env.response.payload)
        } else if let Some(err) = env.response.error {
            Err(CoreError::Subsonic {
                code: err.code,
                message: err.message,
            })
        } else {
            Err(CoreError::Subsonic {
                code: 0,
                message: format!("Subsonic API returned status '{}'", env.response.status),
            })
        }
    }

    /// Verify Navidrome connectivity and credentials via `ping.view`.
    pub async fn ping(&self) -> Result<(), CoreError> {
        let _: EmptyPayload = self.get_subsonic("ping.view", &[]).await?;
        Ok(())
    }

    /// Check whether Navidrome is currently running a library scan via `getScanStatus.view`.
    pub async fn get_scan_status(&self) -> Result<bool, CoreError> {
        let env: ScanStatusEnvelope = self.get_subsonic("getScanStatus.view", &[]).await?;
        Ok(env.scan_status.map(|s| s.scanning).unwrap_or(false))
    }

    /// Trigger a lightweight incremental Navidrome library scan (`fullScan=false`) after
    /// Companion ingestion completes. Skips triggering if a scan is already in progress.
    pub async fn start_scan(&self) -> Result<(), CoreError> {
        self.start_scan_with_mode(false).await
    }

    pub async fn start_scan_with_mode(&self, full_scan: bool) -> Result<(), CoreError> {
        if !full_scan && self.get_scan_status().await.unwrap_or(false) {
            return Ok(());
        }
        let _: EmptyPayload = self
            .get_subsonic(
                "startScan.view",
                &[("fullScan", if full_scan { "true" } else { "false" }.to_string())],
            )
            .await?;
        Ok(())
    }

    /// Search tracks, albums, and artists via `search3.view`.
    pub async fn search3(
        &self,
        query: &str,
        song_count: u32,
        album_count: u32,
        artist_count: u32,
    ) -> Result<Search3Result, CoreError> {
        let env: Search3Envelope = self
            .get_subsonic(
                "search3.view",
                &[
                    ("query", query.to_string()),
                    ("songCount", song_count.to_string()),
                    ("albumCount", album_count.to_string()),
                    ("artistCount", artist_count.to_string()),
                ],
            )
            .await?;
        Ok(env.search_result3.unwrap_or_default())
    }

    /// Fetch a single track's metadata via `getSong.view`.
    pub async fn get_song(&self, song_id: &str) -> Result<SubsonicSong, CoreError> {
        let env: SongEnvelope = self
            .get_subsonic("getSong.view", &[("id", song_id.to_string())])
            .await?;
        env.song.ok_or_else(|| CoreError::Subsonic {
            code: 70,
            message: format!("Song '{song_id}' was not found"),
        })
    }

    /// Fetch an album and its tracks via `getAlbum.view`.
    pub async fn get_album(&self, album_id: &str) -> Result<SubsonicAlbum, CoreError> {
        let env: AlbumEnvelope = self
            .get_subsonic("getAlbum.view", &[("id", album_id.to_string())])
            .await?;
        env.album.ok_or_else(|| CoreError::Subsonic {
            code: 70,
            message: format!("Album '{album_id}' was not found"),
        })
    }

    /// Browse albums via `getAlbumList2.view`.
    pub async fn get_album_list2(
        &self,
        sort_type: &str,
        size: u32,
        offset: u32,
    ) -> Result<Vec<SubsonicAlbum>, CoreError> {
        let env: AlbumList2Envelope = self
            .get_subsonic(
                "getAlbumList2.view",
                &[
                    ("type", sort_type.to_string()),
                    ("size", size.to_string()),
                    ("offset", offset.to_string()),
                ],
            )
            .await?;
        Ok(env.album_list2.map(|p| p.album).unwrap_or_default())
    }

    /// Fetch all library artists via `getArtists.view`.
    pub async fn get_artists(&self) -> Result<Vec<SubsonicArtist>, CoreError> {
        let env: ArtistsEnvelope = self.get_subsonic("getArtists.view", &[]).await?;
        let mut out = Vec::new();
        if let Some(payload) = env.artists {
            for bucket in payload.index {
                out.extend(bucket.artist);
            }
        }
        Ok(out)
    }

    /// Fetch an artist's albums via `getArtist.view`.
    pub async fn get_artist_albums(&self, artist_id: &str) -> Result<Vec<SubsonicAlbum>, CoreError> {
        let env: ArtistDetailEnvelope = self
            .get_subsonic("getArtist.view", &[("id", artist_id.to_string())])
            .await?;
        Ok(env.artist.map(|p| p.album).unwrap_or_default())
    }

    /// Stream audio bytes from `stream.view` (optionally forwarding an HTTP `Range` header).
    pub async fn stream_response(
        &self,
        song_id: &str,
        range: Option<&str>,
    ) -> Result<reqwest::Response, CoreError> {
        let url = self.stream_url(song_id)?;
        let mut req = self.http.get(url);
        if let Some(r) = range {
            req = req.header(reqwest::header::RANGE, r);
        }
        Ok(req.send().await?)
    }

    /// Stream cover art bytes from `getCoverArt.view`.
    pub async fn cover_art_response(
        &self,
        cover_art_id: &str,
        size: Option<u32>,
    ) -> Result<reqwest::Response, CoreError> {
        let url = self.cover_art_url(cover_art_id, size)?;
        Ok(self.http.get(url).send().await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn auth_params_salted_md5_matches_subsonic_spec() {
        let client = NavidromeClient::new(NavidromeCredentials {
            server_url: "http://127.0.0.1:4533".into(),
            username: "alice".into(),
            password: "secret".into(),
        });
        let params: std::collections::HashMap<_, _> = client.auth_params().into_iter().collect();
        assert_eq!(params.get("u").map(String::as_str), Some("alice"));
        assert_eq!(params.get("v").map(String::as_str), Some("1.16.1"));
        assert_eq!(params.get("f").map(String::as_str), Some("json"));
        let salt = params.get("s").expect("salt");
        let expected_token = format!("{:x}", md5::compute(format!("secret{salt}")));
        assert_eq!(params.get("t"), Some(&expected_token));
    }

    #[test]
    fn invalid_url_returns_core_error() {
        let client = NavidromeClient::new(NavidromeCredentials {
            server_url: "not a url".into(),
            username: "alice".into(),
            password: "secret".into(),
        });
        assert!(matches!(client.stream_url("trk-1"), Err(CoreError::InvalidUrl)));
    }

    async fn spawn_mock_once(status_line: &str, body: &str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let response = format!(
            "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf).await;
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn ping_parses_ok_and_error_40() {
        let ok_url = spawn_mock_once(
            "200 OK",
            r#"{"subsonic-response":{"status":"ok","version":"1.16.1"}}"#,
        )
        .await;
        let ok_client = NavidromeClient::new(NavidromeCredentials {
            server_url: ok_url,
            username: "alice".into(),
            password: "secret".into(),
        });
        ok_client.ping().await.expect("ping ok");

        let err_url = spawn_mock_once(
            "200 OK",
            r#"{"subsonic-response":{"status":"failed","error":{"code":40,"message":"Wrong username or password"}}}"#,
        )
        .await;
        let err_client = NavidromeClient::new(NavidromeCredentials {
            server_url: err_url,
            username: "alice".into(),
            password: "bad".into(),
        });
        let err = err_client.ping().await.unwrap_err();
        assert!(matches!(err, CoreError::Subsonic { code: 40, .. }));
    }

    #[tokio::test]
    async fn search3_deserializes_tracks_and_handles_empty() {
        let url = spawn_mock_once(
            "200 OK",
            r#"{"subsonic-response":{"status":"ok","searchResult3":{"song":[{"id":"trk-1","title":"Neon Horizon","artist":"M83","album":"Midnight","duration":210,"coverArt":"cov-1"}]}}}"#,
        )
        .await;
        let client = NavidromeClient::new(NavidromeCredentials {
            server_url: url,
            username: "alice".into(),
            password: "secret".into(),
        });
        let res = client.search3("Neon", 20, 0, 0).await.expect("search3");
        assert_eq!(res.song.len(), 1);
        assert_eq!(res.song[0].id, "trk-1");
        assert_eq!(res.song[0].into_track().duration_secs, 210);

        let empty_url = spawn_mock_once(
            "200 OK",
            r#"{"subsonic-response":{"status":"ok","searchResult3":{}}}"#,
        )
        .await;
        let empty_client = NavidromeClient::new(NavidromeCredentials {
            server_url: empty_url,
            username: "alice".into(),
            password: "secret".into(),
        });
        let empty = empty_client.search3("none", 20, 0, 0).await.expect("empty");
        assert!(empty.song.is_empty());
    }

    #[test]
    fn navidrome_credentials_debug_redacts_password() {
        let creds = NavidromeCredentials {
            server_url: "https://music.example.com".to_string(),
            username: "alice".to_string(),
            password: "super-secret-password".to_string(),
        };
        let dbg = format!("{creds:?}");
        assert!(!dbg.contains("super-secret-password"));
        assert!(dbg.contains("[REDACTED]"));
        assert!(dbg.contains("alice"));
    }
}
