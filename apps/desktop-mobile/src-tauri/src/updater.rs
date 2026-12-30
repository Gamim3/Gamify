use std::path::Path;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::Manager;
use url::Url;

const ALLOWED_UPDATE_EXTENSIONS: &[&str] = &[
    ".deb",
    ".appimage",
    ".exe",
    ".msi",
    ".dmg",
    ".pkg.tar.zst",
    ".flatpak",
    ".apk",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUpdateRequest {
    pub url: String,
    pub sha256: String,
    pub filename: String,
    #[serde(default)]
    pub version: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUpdateResult {
    pub ok: bool,
    pub file_path: Option<String>,
    pub computed_sha256: Option<String>,
    pub error: Option<String>,
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    // Extract first X.Y.Z occurrence
    for token in raw.split(|c: char| !c.is_ascii_digit() && c != '.') {
        let parts: Vec<&str> = token.split('.').filter(|s| !s.is_empty()).collect();
        if parts.len() >= 3 {
            if let (Ok(maj), Ok(min), Ok(pat)) = (
                parts[0].parse::<u64>(),
                parts[1].parse::<u64>(),
                parts[2].parse::<u64>(),
            ) {
                return Some((maj, min, pat));
            }
        }
    }
    None
}

fn is_safe_filename(filename: &str) -> bool {
    let t = filename.trim();
    if t.is_empty()
        || t == "."
        || t == ".."
        || t.contains('/')
        || t.contains('\\')
        || t.contains('\0')
        || t.contains("..")
    {
        return false;
    }
    if Path::new(t).file_name().and_then(|n| n.to_str()) != Some(t) {
        return false;
    }
    let lower = t.to_ascii_lowercase();
    ALLOWED_UPDATE_EXTENSIONS
        .iter()
        .any(|ext| lower.ends_with(ext) && lower.len() > ext.len())
}

fn is_valid_sha256_hex(s: &str) -> bool {
    let t = s.trim();
    t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn validate_local_update_request(
    req: &LocalUpdateRequest,
    current_version: &str,
) -> Result<(Url, String, String), String> {
    let parsed = Url::parse(req.url.trim()).map_err(|_| "Invalid update URL".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "https" && scheme != "http" {
        return Err("Update URL must use http or https".to_string());
    }
    let path_lower = parsed.path().to_ascii_lowercase();
    if path_lower.starts_with("/__offline/") || path_lower.starts_with("/__local-") {
        return Err("Refusing update download from internal cache/media route".to_string());
    }

    let expected_sha = req.sha256.trim().to_ascii_lowercase();
    if !is_valid_sha256_hex(&expected_sha) {
        return Err("Invalid update sha256: expected a 64-character hex digest".to_string());
    }

    let filename = req.filename.trim().to_string();
    if !is_safe_filename(&filename) {
        return Err(format!(
            "Invalid or unsupported update filename: \"{filename}\""
        ));
    }

    if let Some(cur) = parse_semver(current_version) {
        let cand = req
            .version
            .as_deref()
            .and_then(parse_semver)
            .or_else(|| parse_semver(&filename));
        if let Some(c) = cand {
            if c < cur {
                return Err(format!(
                    "Refusing update downgrade: installer version is older than installed version {current_version}"
                ));
            }
        }
    }

    Ok((parsed, expected_sha, filename))
}

#[tauri::command]
pub async fn local_update_download_and_install(
    app: tauri::AppHandle,
    request: LocalUpdateRequest,
) -> LocalUpdateResult {
    let current_ver = app.package_info().version.to_string();
    let (parsed_url, expected_sha, filename) = match validate_local_update_request(&request, &current_ver) {
        Ok(v) => v,
        Err(err) => {
            return LocalUpdateResult {
                ok: false,
                file_path: None,
                computed_sha256: None,
                error: Some(err),
            };
        }
    };

    let Ok(cache_dir) = app.path().app_cache_dir() else {
        return LocalUpdateResult {
            ok: false,
            file_path: None,
            computed_sha256: None,
            error: Some("Unable to resolve app cache directory".to_string()),
        };
    };
    let updates_dir = cache_dir.join("updates");
    let _ = std::fs::create_dir_all(&updates_dir);
    let tmp_path = updates_dir.join(format!("{filename}.part"));
    let final_path = updates_dir.join(&filename);

    let client = emify_core::build_streaming_http_client();
    let resp = match client.get(parsed_url).send().await {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => {
            return LocalUpdateResult {
                ok: false,
                file_path: None,
                computed_sha256: None,
                error: Some(format!("Update download failed with HTTP {}", r.status())),
            };
        }
        Err(e) => {
            return LocalUpdateResult {
                ok: false,
                file_path: None,
                computed_sha256: None,
                error: Some(format!("Update download error: {e}")),
            };
        }
    };

    let bytes = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => {
            return LocalUpdateResult {
                ok: false,
                file_path: None,
                computed_sha256: None,
                error: Some(format!("Failed reading update stream: {e}")),
            };
        }
    };

    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let computed = format!("{:x}", hasher.finalize());

    if computed != expected_sha {
        let _ = std::fs::remove_file(&tmp_path);
        return LocalUpdateResult {
            ok: false,
            file_path: None,
            computed_sha256: Some(computed),
            error: Some("SHA-256 verification failed; refusing to install update".to_string()),
        };
    }

    if let Err(e) = std::fs::write(&tmp_path, &bytes).and_then(|_| std::fs::rename(&tmp_path, &final_path)) {
        let _ = std::fs::remove_file(&tmp_path);
        return LocalUpdateResult {
            ok: false,
            file_path: None,
            computed_sha256: Some(computed),
            error: Some(format!("Failed to save verified update: {e}")),
        };
    }

    LocalUpdateResult {
        ok: true,
        file_path: Some(final_path.to_string_lossy().to_string()),
        computed_sha256: Some(computed),
        error: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID_SHA: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn rejects_traversal_and_bad_extensions() {
        let req = LocalUpdateRequest {
            url: "https://example.com/Gamify_2.9.0_amd64.deb".into(),
            sha256: VALID_SHA.into(),
            filename: "../evil.deb".into(),
            version: Some("2.9.0".into()),
        };
        assert!(validate_local_update_request(&req, "2.8.1").is_err());

        let req_sh = LocalUpdateRequest {
            url: "https://example.com/evil.sh".into(),
            sha256: VALID_SHA.into(),
            filename: "evil.sh".into(),
            version: Some("2.9.0".into()),
        };
        assert!(validate_local_update_request(&req_sh, "2.8.1").is_err());
    }

    #[test]
    fn rejects_downgrade_and_internal_routes() {
        let downgrade = LocalUpdateRequest {
            url: "https://example.com/Gamify_2.7.0_amd64.deb".into(),
            sha256: VALID_SHA.into(),
            filename: "Gamify_2.7.0_amd64.deb".into(),
            version: Some("2.7.0".into()),
        };
        assert!(validate_local_update_request(&downgrade, "2.8.1").is_err());

        let internal = LocalUpdateRequest {
            url: "http://127.0.0.1:45399/__offline/track.deb".into(),
            sha256: VALID_SHA.into(),
            filename: "Gamify_2.9.0_amd64.deb".into(),
            version: Some("2.9.0".into()),
        };
        assert!(validate_local_update_request(&internal, "2.8.1").is_err());
    }

    #[test]
    fn accepts_valid_upgrade() {
        let ok = LocalUpdateRequest {
            url: "https://github.com/Gamim3/Gamify/releases/download/v2.9.0/Gamify_2.9.0_amd64.deb".into(),
            sha256: VALID_SHA.into(),
            filename: "Gamify_2.9.0_amd64.deb".into(),
            version: Some("2.9.0".into()),
        };
        assert!(validate_local_update_request(&ok, "2.8.1").is_ok());
    }
}
