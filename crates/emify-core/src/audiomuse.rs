use reqwest::Client;
use serde::{Deserialize, Serialize};

use crate::{shared_http_client, CoreError};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SonicTrackMatch {
    pub id: String,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub similarity: f32,
    pub bpm: Option<f32>,
}

/// Direct HTTP client for the self-hosted AudioMuse-AI service.
/// Used by Emify Companion to power Song Paths, Mood Clusters, and Tunable Radio.
#[derive(Debug, Clone)]
pub struct AudioMuseClient {
    http: Client,
    base_url: String,
}

fn percent_encode_path_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

impl AudioMuseClient {
    pub fn new(base_url: String) -> Self {
        Self::with_client(shared_http_client(), base_url)
    }

    pub fn with_client(http: Client, base_url: String) -> Self {
        Self {
            http,
            base_url: base_url.trim_end_matches('/').to_string(),
        }
    }

    fn apply_auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        if let Ok(key) = std::env::var("AUDIOMUSE_API_KEY") {
            let trimmed = key.trim();
            if !trimmed.is_empty() {
                return req
                    .header("X-API-Key", trimmed)
                    .header("Authorization", format!("Bearer {trimmed}"));
            }
        }
        req
    }

    pub async fn health(&self) -> bool {
        self.apply_auth(self.http.get(format!("{}/health", self.base_url)))
            .send()
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false)
    }

    /// Fetch sonically similar tracks from AudioMuse-AI's embedding index.
    pub async fn similar_tracks(&self, track_id: &str, limit: usize) -> Result<Vec<SonicTrackMatch>, CoreError> {
        let encoded_id = percent_encode_path_segment(track_id);
        let resp = self
            .apply_auth(
                self.http
                    .get(format!("{}/api/similar/{encoded_id}", self.base_url))
                    .query(&[("limit", limit.to_string())]),
            )
            .send()
            .await?;

        if resp.status().is_success() {
            if let Ok(matches) = resp.json::<Vec<SonicTrackMatch>>().await {
                if !matches.is_empty() {
                    return Ok(matches);
                }
            }
        }

        // Also try AudioMuse-AI Flask `/api/similar_tracks?item_id=...&n=...`
        let alt = self
            .apply_auth(
                self.http
                    .get(format!("{}/api/similar_tracks", self.base_url))
                    .query(&[("item_id", track_id.to_string()), ("n", limit.to_string())]),
            )
            .send()
            .await;

        if let Ok(r) = alt {
            if r.status().is_success() {
                if let Ok(val) = r.json::<serde_json::Value>().await {
                    let parsed = extract_audiomuse_tracks(&val);
                    if !parsed.is_empty() {
                        return Ok(parsed);
                    }
                }
            }
        }

        Ok(Vec::new())
    }

    /// Request an AudioMuse-AI "Song Path" bridging from `start_id` to `end_id`.
    pub async fn song_path(
        &self,
        start_id: &str,
        end_id: &str,
        steps: usize,
    ) -> Result<Vec<SonicTrackMatch>, CoreError> {
        let resp = self
            .apply_auth(
                self.http
                    .get(format!("{}/api/song-path", self.base_url))
                    .query(&[
                        ("start_id", start_id.to_string()),
                        ("end_id", end_id.to_string()),
                        ("steps", steps.to_string()),
                    ]),
            )
            .send()
            .await?;

        if resp.status().is_success() {
            if let Ok(path) = resp.json::<Vec<SonicTrackMatch>>().await {
                if !path.is_empty() {
                    return Ok(path);
                }
            }
        }

        // Also try AudioMuse-AI Flask `/api/find_path` (POST JSON)
        let alt = self
            .apply_auth(
                self.http
                    .post(format!("{}/api/find_path", self.base_url))
                    .json(&serde_json::json!({
                        "start_id": start_id,
                        "end_id": end_id,
                        "num_songs": steps,
                        "steps": steps,
                    })),
            )
            .send()
            .await;

        if let Ok(r) = alt {
            if r.status().is_success() {
                if let Ok(val) = r.json::<serde_json::Value>().await {
                    let parsed = extract_audiomuse_tracks(&val);
                    if !parsed.is_empty() {
                        return Ok(parsed);
                    }
                }
            }
        }

        Ok(Vec::new())
    }
}

fn extract_audiomuse_tracks(val: &serde_json::Value) -> Vec<SonicTrackMatch> {
    let arr = val
        .as_array()
        .or_else(|| val.get("tracks").and_then(|v| v.as_array()))
        .or_else(|| val.get("path").and_then(|v| v.as_array()))
        .or_else(|| val.get("songs").and_then(|v| v.as_array()))
        .or_else(|| val.get("similar_tracks").and_then(|v| v.as_array()));

    let Some(items) = arr else {
        return Vec::new();
    };

    items
        .iter()
        .filter_map(|item| {
            let id = item
                .get("id")
                .or_else(|| item.get("item_id"))
                .or_else(|| item.get("song_id"))
                .and_then(|v| v.as_str())?
                .to_string();
            let title = item
                .get("title")
                .or_else(|| item.get("name"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let artist = item
                .get("artist")
                .or_else(|| item.get("author"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let similarity = item
                .get("similarity")
                .or_else(|| item.get("score"))
                .and_then(|v| v.as_f64())
                .unwrap_or(0.85) as f32;
            let bpm = item.get("bpm").and_then(|v| v.as_f64()).map(|b| b as f32);
            Some(SonicTrackMatch {
                id,
                title,
                artist,
                similarity,
                bpm,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn similar_tracks_encodes_special_track_ids() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let captured = std::sync::Arc::new(tokio::sync::Mutex::new(String::new()));
        let captured_clone = std::sync::Arc::clone(&captured);

        tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                *captured_clone.lock().await = req;
                let body = r#"[{"id":"trk-2","title":"Next","artist":"Artist","similarity":0.95,"bpm":120.0}]"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });

        let client = AudioMuseClient::new(format!("http://{addr}"));
        let res = client.similar_tracks("a/b?x=1#frag", 5).await.unwrap();
        assert_eq!(res.len(), 1);
        let req_line = captured.lock().await.clone();
        assert!(
            req_line.starts_with("GET /api/similar/a%2Fb%3Fx%3D1%23frag?limit=5 "),
            "unexpected request line: {req_line}"
        );
    }
}
