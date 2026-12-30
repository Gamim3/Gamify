use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use tauri::http::{header, Method, Request, Response, StatusCode};

#[derive(Debug, Clone)]
pub enum MediaEntry {
    File { path: PathBuf, mime: String, sandbox_csp: bool },
    EmbeddedCover { audio_path: PathBuf },
}

/// Thread-safe opaque ID registry for the `emify-media://` custom URI scheme protocol.
/// Never accepts raw filesystem paths from URLs, preventing path-traversal attacks.
#[derive(Clone, Default)]
pub struct MediaRegistry {
    entries: Arc<RwLock<HashMap<String, MediaEntry>>>,
}

impl MediaRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&self, key: String, entry: MediaEntry) {
        if let Ok(mut guard) = self.entries.write() {
            guard.insert(key, entry);
        }
    }

    pub fn remove(&self, key: &str) {
        if let Ok(mut guard) = self.entries.write() {
            guard.remove(key);
        }
    }

    pub fn remove_prefix(&self, prefix: &str) {
        if let Ok(mut guard) = self.entries.write() {
            guard.retain(|k, _| !k.starts_with(prefix));
        }
    }

    pub fn get(&self, key: &str) -> Option<MediaEntry> {
        self.entries.read().ok().and_then(|g| g.get(key).cloned())
    }
}

pub fn media_url(category: &str, id: &str) -> String {
    // Tauri v2 maps custom schemes consistently via `emify-media://localhost/<category>/<id>`
    // on Linux/macOS and `http://emify-media.localhost/<category>/<id>` on Windows WebView2.
    #[cfg(target_os = "windows")]
    {
        format!("http://emify-media.localhost/{category}/{id}")
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("emify-media://localhost/{category}/{id}")
    }
}

fn with_cors(builder: tauri::http::response::Builder) -> tauri::http::response::Builder {
    builder
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
        .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range, Content-Type")
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "Content-Range, Content-Length, Accept-Ranges, Content-Type",
        )
}

fn parse_byte_range(range_header: &str, total_len: u64) -> Option<(u64, u64)> {
    let trimmed = range_header.trim();
    let spec = trimmed.strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;
    if total_len == 0 {
        return None;
    }
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        Some((start, total_len - 1))
    } else {
        let start: u64 = start_s.parse().ok()?;
        if start >= total_len {
            return None;
        }
        let end = if end_s.is_empty() {
            total_len - 1
        } else {
            end_s.parse::<u64>().ok()?.min(total_len - 1)
        };
        if end < start {
            return None;
        }
        Some((start, end))
    }
}

fn build_error_response(status: StatusCode, msg: &str) -> Response<Vec<u8>> {
    with_cors(Response::builder().status(status))
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(msg.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

pub fn handle_media_request(registry: &MediaRegistry, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
    if req.method() == Method::OPTIONS {
        return with_cors(Response::builder().status(StatusCode::NO_CONTENT))
            .body(Vec::new())
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    let raw_path = req.uri().path().trim_start_matches('/');
    // Reject any path traversal or NUL bytes immediately
    if raw_path.is_empty() || raw_path.contains("..") || raw_path.contains('\0') {
        return build_error_response(StatusCode::BAD_REQUEST, "Invalid media key");
    }

    let Some(entry) = registry.get(raw_path) else {
        return build_error_response(StatusCode::NOT_FOUND, "Media asset not found");
    };

    match entry {
        MediaEntry::EmbeddedCover { audio_path } => {
            let _ = audio_path;
            build_error_response(StatusCode::NOT_FOUND, "Embedded cover not found")
        }
        MediaEntry::File {
            path,
            mime,
            sandbox_csp,
        } => serve_file_with_range(&path, &mime, sandbox_csp, req.headers().get(header::RANGE)),
    }
}

fn serve_file_with_range(
    path: &Path,
    mime: &str,
    sandbox_csp: bool,
    range_hdr: Option<&tauri::http::HeaderValue>,
) -> Response<Vec<u8>> {
    let Ok(mut file) = File::open(path) else {
        return build_error_response(StatusCode::NOT_FOUND, "File unavailable");
    };
    let Ok(meta) = file.metadata() else {
        return build_error_response(StatusCode::INTERNAL_SERVER_ERROR, "Metadata error");
    };
    let total_len = meta.len();

    if let Some(range_str) = range_hdr.and_then(|v| v.to_str().ok()) {
        if let Some((start, end)) = parse_byte_range(range_str, total_len) {
            let chunk_len = (end - start + 1).min(8 * 1024 * 1024); // Cap single range chunk to 8 MiB
            let actual_end = start + chunk_len - 1;
            if file.seek(SeekFrom::Start(start)).is_err() {
                return build_error_response(StatusCode::INTERNAL_SERVER_ERROR, "Seek error");
            }
            let mut buf = vec![0u8; chunk_len as usize];
            if file.read_exact(&mut buf).is_err() {
                return build_error_response(StatusCode::INTERNAL_SERVER_ERROR, "Read error");
            }
            let mut builder = with_cors(Response::builder().status(StatusCode::PARTIAL_CONTENT))
                .header(header::CONTENT_TYPE, mime)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_LENGTH, chunk_len.to_string())
                .header(
                    header::CONTENT_RANGE,
                    format!("bytes {start}-{actual_end}/{total_len}"),
                );
            if sandbox_csp {
                builder = builder.header(header::CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox");
            }
            return builder.body(buf).unwrap_or_else(|_| Response::new(Vec::new()));
        }
        return build_error_response(StatusCode::RANGE_NOT_SATISFIABLE, "Invalid byte range");
    }

    // Full response (cap at 64 MiB to protect memory; larger audio files use Range)
    if total_len > 64 * 1024 * 1024 {
        return build_error_response(StatusCode::PAYLOAD_TOO_LARGE, "Use Range requests for large files");
    }
    let mut buf = Vec::with_capacity(total_len as usize);
    if file.read_to_end(&mut buf).is_err() {
        return build_error_response(StatusCode::INTERNAL_SERVER_ERROR, "Read error");
    }
    let mut builder = with_cors(Response::builder().status(StatusCode::OK))
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, buf.len().to_string())
        .header(header::CACHE_CONTROL, "public, max-age=3600");
    if sandbox_csp {
        builder = builder.header(header::CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox");
    }
    builder.body(buf).unwrap_or_else(|_| Response::new(Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unknown_and_traversal_keys() {
        let reg = MediaRegistry::new();
        let req = Request::builder()
            .uri("emify-media://localhost/../../etc/passwd")
            .body(Vec::new())
            .unwrap();
        assert_eq!(handle_media_request(&reg, req).status(), StatusCode::BAD_REQUEST);

        let req2 = Request::builder()
            .uri("emify-media://localhost/local-cover/missing")
            .body(Vec::new())
            .unwrap();
        assert_eq!(handle_media_request(&reg, req2).status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn serves_206_byte_range_with_cors() {
        let dir = std::env::temp_dir();
        let file_path = dir.join("emify_media_range_test.bin");
        std::fs::write(&file_path, b"0123456789abcdef").unwrap();

        let reg = MediaRegistry::new();
        reg.insert(
            "offline/test1".to_string(),
            MediaEntry::File {
                path: file_path.clone(),
                mime: "audio/flac".to_string(),
                sandbox_csp: false,
            },
        );
        let req = Request::builder()
            .uri("emify-media://localhost/offline/test1")
            .header(header::RANGE, "bytes=4-9")
            .body(Vec::new())
            .unwrap();
        let res = handle_media_request(&reg, req);
        assert_eq!(res.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(res.body().as_slice(), b"456789");
        assert_eq!(
            res.headers().get(header::CONTENT_RANGE).unwrap().to_str().unwrap(),
            "bytes 4-9/16"
        );
        assert_eq!(
            res.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).unwrap().to_str().unwrap(),
            "*"
        );
        let _ = std::fs::remove_file(&file_path);
    }
}
