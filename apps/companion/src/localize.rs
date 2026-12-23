use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use tokio::sync::RwLock;
use tracing::warn;

use crate::db::{LocalizedLyricsRow, LocalizedMetadataRow};
use crate::AppState;

const MB_USER_AGENT: &str = "GamifyMusic/2.7 (https://github.com/Gamim3/Gamify)";
const MAX_METADATA_BATCH: usize = 40;
const MAX_LYRICS_LINES: usize = 400;
/// Maximum request body size for `/api/v1/localize/*` POST endpoints (256 KiB).
pub const MAX_LOCALIZE_BODY_BYTES: usize = 256 * 1024;
/// Maximum character length per lyric line or metadata item text.
pub const MAX_LOCALIZE_TEXT_CHARS: usize = 512;

fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

fn allow_local_translate(state: &AppState) -> bool {
    state.auth.is_local_gci_mode()
        || std::env::var("EMIFY_ALLOW_LOCAL_TRANSLATE")
            .ok()
            .as_deref()
            .map(|v| v.trim() == "1" || v.trim().eq_ignore_ascii_case("true"))
            .unwrap_or(false)
}

fn is_loopback_host(host: &url::Host<&str>) -> bool {
    match host {
        url::Host::Domain(d) => d.trim_end_matches('.').eq_ignore_ascii_case("localhost"),
        url::Host::Ipv4(v4) => v4.is_loopback(),
        url::Host::Ipv6(v6) => v6.is_loopback(),
    }
}

/// Validates a custom translation endpoint URL against SSRF and builds a pinned, no-redirect client.
/// In local GCI mode (or when `EMIFY_ALLOW_LOCAL_TRANSLATE=1`), loopback (`127.0.0.1`/`localhost`/`::1`)
/// is permitted so local self-hosted LibreTranslate works seamlessly.
pub async fn validate_translate_endpoint(
    raw: &str,
    allow_local: bool,
) -> Result<(url::Url, reqwest::Client), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Custom translation endpoint must not be empty".to_string());
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|e| format!("Invalid custom translation endpoint URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Custom translation endpoint must use http:// or https://".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Custom translation endpoint must not contain embedded credentials".to_string());
    }
    let host = parsed
        .host()
        .ok_or_else(|| "Custom translation endpoint must contain a valid host".to_string())?;

    if allow_local && is_loopback_host(&host) {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(8))
            .build()
            .map_err(|e| format!("Failed to build translation HTTP client: {e}"))?;
        return Ok((parsed, client));
    }

    let (validated_url, resolved_addrs) =
        crate::plugins::validate_external_url_with_dns(trimmed, false).await?;
    let host_str = validated_url
        .host_str()
        .ok_or_else(|| "Custom translation endpoint must contain a valid host".to_string())?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(8))
        .resolve_to_addrs(host_str, &resolved_addrs)
        .build()
        .map_err(|e| format!("Failed to build translation HTTP client: {e}"))?;
    Ok((validated_url, client))
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct IndexLibraryStatus {
    pub running: bool,
    pub total: usize,
    pub completed: usize,
    pub last_item: Option<String>,
    pub target_lang: String,
    pub updated_at: i64,
}

static INDEX_STATUS: OnceLock<Arc<RwLock<IndexLibraryStatus>>> = OnceLock::new();

fn index_status_store() -> &'static Arc<RwLock<IndexLibraryStatus>> {
    INDEX_STATUS.get_or_init(|| Arc::new(RwLock::new(IndexLibraryStatus::default())))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataItemRequest {
    pub kind: String, // "artist" | "album" | "track"
    #[serde(default)]
    pub id: Option<String>,
    pub text: String,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub mbid: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalizeMetadataRequest {
    #[serde(default = "default_target_lang")]
    pub target_lang: String,
    #[serde(default)]
    pub provider: Option<String>, // "auto" | "libretranslate" | "deepl"
    #[serde(default)]
    pub custom_endpoint: Option<String>,
    #[serde(default)]
    pub custom_api_key: Option<String>,
    pub items: Vec<MetadataItemRequest>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalizedMetadataEntry {
    pub kind: String,
    pub source_text: String,
    pub target_lang: String,
    pub romanized: Option<String>,
    pub translated: Option<String>,
    pub source_lang: Option<String>,
    pub provider: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalizeMetadataResponse {
    pub results: HashMap<String, LocalizedMetadataEntry>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalizeLyricsRequest {
    pub track_id: String,
    #[serde(default = "default_target_lang")]
    pub target_lang: String,
    pub lines: Vec<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub custom_endpoint: Option<String>,
    #[serde(default)]
    pub custom_api_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalizeLyricsResponse {
    pub track_id: String,
    pub target_lang: String,
    pub detected_lang: Option<String>,
    pub romanized_lines: Vec<Option<String>>,
    pub translated_lines: Vec<Option<String>>,
    pub provider: String,
    pub cached: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheQuery {
    #[serde(default = "default_target_lang")]
    pub target_lang: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalizeCacheResponse {
    pub target_lang: String,
    pub entries: HashMap<String, LocalizedMetadataEntry>,
}

fn default_target_lang() -> String {
    "en".to_string()
}

pub fn normalize_lang(raw: &str) -> String {
    let trimmed = raw.trim().to_lowercase();
    if trimmed.is_empty() || trimmed.len() > 10 {
        return "en".to_string();
    }
    trimmed
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .collect()
}

pub fn make_metadata_cache_key(kind: &str, target_lang: &str, text: &str) -> String {
    let k = match kind.trim().to_lowercase().as_str() {
        "artist" => "artist",
        "album" => "album",
        _ => "track",
    };
    let norm_text = text.trim().to_lowercase();
    format!("{k}:{}:{norm_text}", normalize_lang(target_lang))
}

pub fn has_non_latin_script(text: &str) -> bool {
    text.chars().any(|ch| {
        let c = ch as u32;
        // CJK, Kana, Hangul, Cyrillic, Greek, Hebrew, Arabic, Devanagari, Thai
        (0x3040..=0x30FF).contains(&c)
            || (0x4E00..=0x9FFF).contains(&c)
            || (0x3400..=0x4DBF).contains(&c)
            || (0xAC00..=0xD7AF).contains(&c)
            || (0x0400..=0x04FF).contains(&c)
            || (0x0370..=0x03FF).contains(&c)
            || (0x0590..=0x06FF).contains(&c)
            || (0x0900..=0x097F).contains(&c)
            || (0x0E00..=0x0E7F).contains(&c)
    })
}

fn is_mostly_latin(text: &str) -> bool {
    let mut alpha = 0usize;
    let mut latin = 0usize;
    for ch in text.chars() {
        if ch.is_alphabetic() {
            alpha += 1;
            if (ch as u32) <= 0x024F {
                latin += 1;
            }
        }
    }
    alpha > 0 && latin * 10 >= alpha * 8
}

#[derive(Debug, Clone, Deserialize)]
struct MbAlias {
    name: String,
    #[serde(default)]
    locale: Option<String>,
    #[serde(default)]
    primary: Option<bool>,
}

fn pick_best_musicbrainz_alias(aliases: &[MbAlias], target_lang: &str) -> Option<String> {
    let target = normalize_lang(target_lang);
    let mut best: Option<(i32, String)> = None;
    for alias in aliases {
        let name = alias.name.trim();
        if name.is_empty() || !is_mostly_latin(name) {
            continue;
        }
        let mut score = 10;
        if let Some(loc) = alias.locale.as_deref() {
            let loc_norm = loc.to_lowercase();
            if loc_norm == target || loc_norm.starts_with(&format!("{target}-")) {
                score += 40;
            } else if loc_norm == "en" || loc_norm.starts_with("en-") {
                score += 25;
            }
        }
        if alias.primary == Some(true) {
            score += 20;
        }
        if best.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
            best = Some((score, name.to_string()));
        }
    }
    best.map(|(_, name)| name)
}

const MAX_LOCALIZE_JSON_BYTES: usize = 1024 * 1024;

async fn read_bounded_json(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Option<serde_json::Value> {
    if let Some(len) = resp.content_length() {
        if len > max_bytes as u64 {
            return None;
        }
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.ok()? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&buf).ok()
}

async fn lookup_musicbrainz_alias(
    http: &reqwest::Client,
    kind: &str,
    text: &str,
    target_lang: &str,
    mbid: Option<&str>,
) -> Option<String> {
    if !has_non_latin_script(text) {
        return None;
    }
    let endpoint = match kind {
        "artist" => "artist",
        "album" => "release-group",
        _ => return None,
    };

    if let Some(valid_uuid) = mbid
        .map(str::trim)
        .and_then(|s| uuid::Uuid::parse_str(s).ok())
    {
        let url = format!(
            "https://musicbrainz.org/ws/2/{endpoint}/{valid_uuid}?inc=aliases&fmt=json"
        );
        if let Ok(resp) = http
            .get(&url)
            .header("User-Agent", MB_USER_AGENT)
            .timeout(std::time::Duration::from_secs(5))
            .send()
            .await
        {
            if let Some(val) = read_bounded_json(resp, MAX_LOCALIZE_JSON_BYTES).await {
                if let Some(arr) = val.get("aliases").and_then(|v| v.as_array()) {
                    let aliases: Vec<MbAlias> = arr
                        .iter()
                        .filter_map(|a| serde_json::from_value(a.clone()).ok())
                        .collect();
                    if let Some(found) = pick_best_musicbrainz_alias(&aliases, target_lang) {
                        return Some(found);
                    }
                }
            }
        }
    }

    let query = format!("\"{}\"", text.replace('"', ""));
    let mut url = url::Url::parse(&format!("https://musicbrainz.org/ws/2/{endpoint}/")).ok()?;
    url.query_pairs_mut()
        .append_pair("query", &query)
        .append_pair("limit", "3")
        .append_pair("fmt", "json");

    let resp = http
        .get(url)
        .header("User-Agent", MB_USER_AGENT)
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
        .ok()?;
    let val = read_bounded_json(resp, MAX_LOCALIZE_JSON_BYTES).await?;
    let list_key = if endpoint == "artist" {
        "artists"
    } else {
        "release-groups"
    };
    let entries = val.get(list_key)?.as_array()?;
    for entry in entries.iter().take(2) {
        if let Some(arr) = entry.get("aliases").and_then(|v| v.as_array()) {
            let aliases: Vec<MbAlias> = arr
                .iter()
                .filter_map(|a| serde_json::from_value(a.clone()).ok())
                .collect();
            if let Some(found) = pick_best_musicbrainz_alias(&aliases, target_lang) {
                return Some(found);
            }
        }
        // Check sort-name if Latin for artists (e.g. "Yonezu, Kenshi" -> "Kenshi Yonezu")
        if endpoint == "artist" {
            if let Some(sort_name) = entry.get("sort-name").and_then(|v| v.as_str()) {
                if is_mostly_latin(sort_name) && !sort_name.eq_ignore_ascii_case(text) {
                    if let Some((last, first)) = sort_name.split_once(", ") {
                        return Some(format!("{} {}", first.trim(), last.trim()));
                    }
                    return Some(sort_name.trim().to_string());
                }
            }
        }
    }
    None
}

#[derive(Debug, Clone)]
struct TranslationResult {
    translated: Option<String>,
    romanized: Option<String>,
    detected_lang: Option<String>,
    provider: String,
}

async fn translate_libretranslate(
    endpoint: &str,
    api_key: Option<&str>,
    text: &str,
    target_lang: &str,
    allow_local: bool,
) -> Option<TranslationResult> {
    let base = endpoint.trim().trim_end_matches('/');
    if !(base.starts_with("http://") || base.starts_with("https://")) {
        return None;
    }
    let url = if base.ends_with("/translate") {
        base.to_string()
    } else {
        format!("{base}/translate")
    };
    let (validated_url, client) = validate_translate_endpoint(&url, allow_local).await.ok()?;
    let mut body = serde_json::json!({
        "q": text,
        "source": "auto",
        "target": target_lang,
        "format": "text"
    });
    if let Some(key) = api_key.filter(|k| !k.trim().is_empty()) {
        body["api_key"] = serde_json::Value::String(key.trim().to_string());
    }
    let resp = client
        .post(validated_url)
        .json(&body)
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let val = read_bounded_json(resp, MAX_LOCALIZE_JSON_BYTES).await?;
    let translated = val
        .get("translatedText")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())?;
    let detected_lang = val
        .get("detectedLanguage")
        .and_then(|d| d.get("language"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_lowercase());
    Some(TranslationResult {
        translated: Some(translated),
        romanized: None,
        detected_lang,
        provider: "libretranslate".to_string(),
    })
}

async fn translate_deepl(
    http: &reqwest::Client,
    endpoint: Option<&str>,
    api_key: &str,
    text: &str,
    target_lang: &str,
    allow_local: bool,
) -> Option<TranslationResult> {
    let key = api_key.trim();
    if key.is_empty() {
        return None;
    }
    let target_upper = target_lang.to_uppercase();
    let body = serde_json::json!({
        "text": [text],
        "target_lang": target_upper
    });
    let resp = match endpoint.map(str::trim).filter(|e| !e.is_empty()) {
        Some(custom) => {
            if !(custom.starts_with("http://") || custom.starts_with("https://")) {
                return None;
            }
            let target_url = if custom.ends_with("/translate") {
                custom.to_string()
            } else {
                format!("{}/v2/translate", custom.trim_end_matches('/'))
            };
            let (validated_url, client) =
                validate_translate_endpoint(&target_url, allow_local).await.ok()?;
            client
                .post(validated_url)
                .header("Authorization", format!("DeepL-Auth-Key {key}"))
                .json(&body)
                .timeout(std::time::Duration::from_secs(8))
                .send()
                .await
                .ok()?
        }
        None => {
            let default_url = if key.ends_with(":fx") {
                "https://api-free.deepl.com/v2/translate"
            } else {
                "https://api.deepl.com/v2/translate"
            };
            http.post(default_url)
                .header("Authorization", format!("DeepL-Auth-Key {key}"))
                .json(&body)
                .timeout(std::time::Duration::from_secs(8))
                .send()
                .await
                .ok()?
        }
    };
    if !resp.status().is_success() {
        return None;
    }
    let val = read_bounded_json(resp, MAX_LOCALIZE_JSON_BYTES).await?;
    let first = val.get("translations")?.as_array()?.first()?;
    let translated = first
        .get("text")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())?;
    let detected_lang = first
        .get("detected_source_language")
        .and_then(|v| v.as_str())
        .map(|s| s.to_lowercase());
    Some(TranslationResult {
        translated: Some(translated),
        romanized: None,
        detected_lang,
        provider: "deepl".to_string(),
    })
}

async fn translate_with_waterfall(
    http: &reqwest::Client,
    plugins_dir: &std::path::Path,
    text: &str,
    target_lang: &str,
    provider: Option<&str>,
    custom_endpoint: Option<&str>,
    custom_api_key: Option<&str>,
    allow_local: bool,
) -> Option<TranslationResult> {
    match provider.unwrap_or("auto") {
        "libretranslate" => {
            if let Some(ep) = custom_endpoint {
                if let Some(res) =
                    translate_libretranslate(ep, custom_api_key, text, target_lang, allow_local)
                        .await
                {
                    return Some(res);
                }
            }
        }
        "deepl" => {
            if let Some(key) = custom_api_key {
                if let Some(res) =
                    translate_deepl(http, custom_endpoint, key, text, target_lang, allow_local)
                        .await
                {
                    return Some(res);
                }
            }
        }
        _ => {
            if let Some(ep) = custom_endpoint {
                if let Some(res) =
                    translate_libretranslate(ep, custom_api_key, text, target_lang, allow_local)
                        .await
                {
                    return Some(res);
                }
            }
            if let Some(key) = custom_api_key {
                if let Some(res) =
                    translate_deepl(http, custom_endpoint, key, text, target_lang, allow_local)
                        .await
                {
                    return Some(res);
                }
            }
            // Tier 3: Delegate to installed Gamify API v2 `translate-proxy` sidecar plugin if present
            if let Ok(val) = crate::plugins::invoke_installed_plugin_json(
                plugins_dir,
                "translate-proxy",
                "POST",
                "/v1/translate",
                Some(serde_json::json!({
                    "text": text,
                    "targetLang": target_lang,
                })),
            )
            .await
            {
                let translated = val
                    .get("translated")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let romanized = val
                    .get("romanized")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let detected_lang = val
                    .get("detectedLang")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_lowercase());
                if translated.is_some() || romanized.is_some() {
                    return Some(TranslationResult {
                        translated,
                        romanized,
                        detected_lang,
                        provider: "translate-proxy".to_string(),
                    });
                }
            }
        }
    }

    None
}

async fn resolve_single_metadata_item(
    state: &AppState,
    item: &MetadataItemRequest,
    target_lang: &str,
    provider: Option<&str>,
    custom_endpoint: Option<&str>,
    custom_api_key: Option<&str>,
) -> Option<(String, LocalizedMetadataEntry)> {
    let raw_capped = truncate_chars(item.text.trim(), MAX_LOCALIZE_TEXT_CHARS);
    let raw = raw_capped.as_str();
    if raw.is_empty() {
        return None;
    }
    let kind = match item.kind.trim().to_lowercase().as_str() {
        "artist" => "artist",
        "album" => "album",
        _ => "track",
    };
    let cache_key = make_metadata_cache_key(kind, target_lang, raw);

    if let Ok(Some(cached)) = state.db.get_localized_metadata(&cache_key).await {
        return Some((
            cache_key,
            LocalizedMetadataEntry {
                kind: cached.kind,
                source_text: cached.source_text,
                target_lang: cached.target_lang,
                romanized: cached.romanized,
                translated: cached.translated,
                source_lang: cached.source_lang,
                provider: cached.provider,
            },
        ));
    }

    // Tier 1: MusicBrainz official Latin/EN alias for non-Latin artists & albums
    let mut mb_alias: Option<String> = None;
    if (kind == "artist" || kind == "album") && has_non_latin_script(raw) {
        mb_alias = lookup_musicbrainz_alias(
            &state.http,
            kind,
            raw,
            target_lang,
            item.mbid.as_deref(),
        )
        .await;
    }

    // Tier 2: Translation + Romanization waterfall
    let allow_local = allow_local_translate(state);
    let trans_res = if mb_alias.is_some() && kind == "artist" {
        None
    } else {
        translate_with_waterfall(
            &state.http,
            &state.plugins_dir,
            raw,
            target_lang,
            provider,
            custom_endpoint,
            custom_api_key,
            allow_local,
        )
        .await
    };

    let romanized = mb_alias
        .clone()
        .or_else(|| trans_res.as_ref().and_then(|r| r.romanized.clone()))
        .filter(|s| !s.eq_ignore_ascii_case(raw));
    let translated = mb_alias
        .clone()
        .or_else(|| trans_res.as_ref().and_then(|r| r.translated.clone()))
        .filter(|s| !s.eq_ignore_ascii_case(raw));

    let source_lang = trans_res.as_ref().and_then(|r| r.detected_lang.clone());
    let used_provider = if mb_alias.is_some() {
        "musicbrainz".to_string()
    } else if let Some(ref tr) = trans_res {
        tr.provider.clone()
    } else {
        "none".to_string()
    };

    // Only persist when we got a definitive answer (including "same language")
    if used_provider != "none" {
        let row = LocalizedMetadataRow {
            cache_key: cache_key.clone(),
            kind: kind.to_string(),
            source_text: raw.to_string(),
            target_lang: target_lang.to_string(),
            romanized: romanized.clone(),
            translated: translated.clone(),
            source_lang: source_lang.clone(),
            provider: used_provider.clone(),
            updated_at: Utc::now().timestamp_millis(),
        };
        if let Err(e) = state.db.upsert_localized_metadata(row).await {
            warn!("Failed to cache localized metadata: {e}");
        }
    }

    Some((
        cache_key,
        LocalizedMetadataEntry {
            kind: kind.to_string(),
            source_text: raw.to_string(),
            target_lang: target_lang.to_string(),
            romanized,
            translated,
            source_lang,
            provider: used_provider,
        },
    ))
}

pub async fn localize_metadata(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<LocalizeMetadataRequest>,
) -> Result<Json<LocalizeMetadataResponse>, (StatusCode, String)> {
    state.auth.verify_mutating_access(&headers).await?;
    if let Some(ep) = req.custom_endpoint.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        validate_translate_endpoint(ep, allow_local_translate(&state))
            .await
            .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    }
    let target_lang = normalize_lang(&req.target_lang);
    let mut results = HashMap::new();

    for item in req.items.iter().take(MAX_METADATA_BATCH) {
        if let Some((key, entry)) = resolve_single_metadata_item(
            &state,
            item,
            &target_lang,
            req.provider.as_deref(),
            req.custom_endpoint.as_deref(),
            req.custom_api_key.as_deref(),
        )
        .await
        {
            results.insert(key, entry);
        }
    }

    Ok(Json(LocalizeMetadataResponse { results }))
}

pub fn chunk_lines_preserving_indices(lines: &[String], max_chars: usize) -> Vec<Vec<(usize, String)>> {
    let mut chunks: Vec<Vec<(usize, String)>> = Vec::new();
    let mut current: Vec<(usize, String)> = Vec::new();
    let mut current_len = 0usize;

    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        let add_len = trimmed.len() + 2;
        if !current.is_empty() && current_len + add_len > max_chars {
            chunks.push(current);
            current = Vec::new();
            current_len = 0;
        }
        current_len += add_len;
        current.push((idx, trimmed));
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

fn split_aligned_lines(raw_joined: &str, expected_count: usize) -> Vec<Option<String>> {
    let split: Vec<&str> = raw_joined.split('\n').collect();
    if split.len() == expected_count {
        return split
            .into_iter()
            .map(|s| {
                let t = s.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t.to_string())
                }
            })
            .collect();
    }
    // Fallback if upstream merged/split newlines: map non-empty lines greedily
    let non_empty: Vec<String> = split
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    (0..expected_count)
        .map(|i| non_empty.get(i).cloned())
        .collect()
}

fn compute_lyrics_cache_key(track_id: &str, target_lang: &str, lines: &[String]) -> String {
    let mut hasher = Sha256::new();
    for line in lines {
        hasher.update(line.as_bytes());
        hasher.update(b"\n");
    }
    let bytes = hasher.finalize();
    let digest: String = bytes.iter().take(8).map(|b| format!("{b:02x}")).collect();
    format!(
        "v2:{}:{}:{}",
        track_id.trim(),
        normalize_lang(target_lang),
        digest
    )
}

pub async fn localize_lyrics(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<LocalizeLyricsRequest>,
) -> Result<Json<LocalizeLyricsResponse>, (StatusCode, String)> {
    state.auth.verify_mutating_access(&headers).await?;
    let allow_local = allow_local_translate(&state);
    if let Some(ep) = req.custom_endpoint.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        validate_translate_endpoint(ep, allow_local)
            .await
            .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    }
    if req.lines.is_empty() {
        return Ok(Json(LocalizeLyricsResponse {
            track_id: req.track_id,
            target_lang: normalize_lang(&req.target_lang),
            detected_lang: None,
            romanized_lines: Vec::new(),
            translated_lines: Vec::new(),
            provider: "none".to_string(),
            cached: false,
        }));
    }

    let target_lang = normalize_lang(&req.target_lang);
    let capped_lines: Vec<String> = req
        .lines
        .into_iter()
        .take(MAX_LYRICS_LINES)
        .map(|l| truncate_chars(&l, MAX_LOCALIZE_TEXT_CHARS))
        .collect();
    let cache_key = compute_lyrics_cache_key(&req.track_id, &target_lang, &capped_lines);

    if let Ok(Some(cached)) = state.db.get_localized_lyrics(&cache_key).await {
        let romanized_lines: Vec<Option<String>> =
            serde_json::from_str(&cached.romanized_json).unwrap_or_else(|_| vec![None; capped_lines.len()]);
        let translated_lines: Vec<Option<String>> =
            serde_json::from_str(&cached.translated_json).unwrap_or_else(|_| vec![None; capped_lines.len()]);
        if romanized_lines.len() == capped_lines.len() && translated_lines.len() == capped_lines.len() {
            return Ok(Json(LocalizeLyricsResponse {
                track_id: req.track_id,
                target_lang,
                detected_lang: cached.detected_lang,
                romanized_lines,
                translated_lines,
                provider: cached.provider,
                cached: true,
            }));
        }
    }

    let mut romanized_lines: Vec<Option<String>> = vec![None; capped_lines.len()];
    let mut translated_lines: Vec<Option<String>> = vec![None; capped_lines.len()];
    let mut detected_lang: Option<String> = None;
    let mut used_provider = "none".to_string();

    let chunks = chunk_lines_preserving_indices(&capped_lines, 1600);
    for chunk in chunks {
        let joined = chunk
            .iter()
            .map(|(_, line)| line.as_str())
            .collect::<Vec<_>>()
            .join("\n");

        if let Some(res) = translate_with_waterfall(
            &state.http,
            &state.plugins_dir,
            &joined,
            &target_lang,
            req.provider.as_deref(),
            req.custom_endpoint.as_deref(),
            req.custom_api_key.as_deref(),
            allow_local,
        )
        .await
        {
            used_provider = res.provider;
            if detected_lang.is_none() {
                detected_lang = res.detected_lang;
            }
            if let Some(trans_joined) = res.translated {
                let aligned = split_aligned_lines(&trans_joined, chunk.len());
                for ((orig_idx, orig_text), trans_opt) in chunk.iter().zip(aligned.into_iter()) {
                    if let Some(t) = trans_opt {
                        if !t.eq_ignore_ascii_case(orig_text) {
                            translated_lines[*orig_idx] = Some(t);
                        }
                    }
                }
            }
            // Note: Google's dt=rm collapses multi-line chunks into a single space-separated paragraph
            // and transliterates embedded English words into Katakana-style Romaji.
            // We only trust res.romanized directly for single-line non-Latin chunks; multi-line
            // non-Latin lyrics are romanized per unique line below for exact 1:1 alignment.
            if chunk.len() == 1 {
                let (orig_idx, orig_text) = &chunk[0];
                if has_non_latin_script(orig_text) {
                    if let Some(r) = res.romanized {
                        let trimmed = r.trim();
                        if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case(orig_text) {
                            romanized_lines[*orig_idx] = Some(trimmed.to_string());
                        }
                    }
                }
            }
        }
    }

    // Per-line romanization for unique non-Latin lyric lines (bounded concurrency, exact 1:1 line alignment,
    // and pure English/Latin lines are never sent so they are never mangled into Katakana Romaji).
    let mut unique_non_latin: std::collections::HashMap<String, Vec<usize>> =
        std::collections::HashMap::new();
    for (idx, line) in capped_lines.iter().enumerate() {
        if romanized_lines[idx].is_some() {
            continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || !has_non_latin_script(trimmed) {
            continue;
        }
        unique_non_latin
            .entry(trimmed.to_string())
            .or_default()
            .push(idx);
    }

    if !unique_non_latin.is_empty()
        && (req.custom_endpoint.is_some() || req.custom_api_key.is_some())
    {
        let allow_local = allow_local_translate(&state);
        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(6));
        let mut join_set = tokio::task::JoinSet::new();
        for (line_text, indices) in unique_non_latin {
            let http = state.http.clone();
            let plugins_dir = state.plugins_dir.clone();
            let lang = target_lang.clone();
            let provider = req.provider.clone();
            let endpoint = req.custom_endpoint.clone();
            let api_key = req.custom_api_key.clone();
            let permit_sem = sem.clone();
            join_set.spawn(async move {
                let _permit = permit_sem.acquire_owned().await.ok();
                let res = translate_with_waterfall(
                    &http,
                    &plugins_dir,
                    &line_text,
                    &lang,
                    provider.as_deref(),
                    endpoint.as_deref(),
                    api_key.as_deref(),
                    allow_local,
                )
                .await;
                (line_text, indices, res)
            });
        }
        while let Some(joined_res) = join_set.join_next().await {
            if let Ok((line_text, indices, Some(res))) = joined_res {
                if used_provider == "none" {
                    used_provider = res.provider;
                }
                if detected_lang.is_none() {
                    detected_lang = res.detected_lang;
                }
                if let Some(rom) = res.romanized {
                    let clean_rom = rom.trim().to_string();
                    if !clean_rom.is_empty() && !clean_rom.eq_ignore_ascii_case(&line_text) {
                        for idx in indices {
                            romanized_lines[idx] = Some(clean_rom.clone());
                        }
                    }
                }
            }
        }
    }

    if used_provider != "none" {
        let row = LocalizedLyricsRow {
            cache_key,
            track_id: req.track_id.clone(),
            target_lang: target_lang.clone(),
            detected_lang: detected_lang.clone(),
            romanized_json: serde_json::to_string(&romanized_lines).unwrap_or_else(|_| "[]".into()),
            translated_json: serde_json::to_string(&translated_lines).unwrap_or_else(|_| "[]".into()),
            provider: used_provider.clone(),
            updated_at: Utc::now().timestamp_millis(),
        };
        if let Err(e) = state.db.upsert_localized_lyrics(row).await {
            warn!("Failed to cache localized lyrics: {e}");
        }
    }

    Ok(Json(LocalizeLyricsResponse {
        track_id: req.track_id,
        target_lang,
        detected_lang,
        romanized_lines,
        translated_lines,
        provider: used_provider,
        cached: false,
    }))
}

pub async fn get_localize_cache(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<CacheQuery>,
) -> Result<Json<LocalizeCacheResponse>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;
    let target_lang = normalize_lang(&query.target_lang);
    let rows = state
        .db
        .list_localized_metadata_for_lang(&target_lang, 5000)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;

    let mut entries = HashMap::with_capacity(rows.len());
    for row in rows {
        entries.insert(
            row.cache_key,
            LocalizedMetadataEntry {
                kind: row.kind,
                source_text: row.source_text,
                target_lang: row.target_lang,
                romanized: row.romanized,
                translated: row.translated,
                source_lang: row.source_lang,
                provider: row.provider,
            },
        );
    }

    Ok(Json(LocalizeCacheResponse {
        target_lang,
        entries,
    }))
}

pub async fn start_index_library(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<LocalizeMetadataRequest>,
) -> Result<Json<IndexLibraryStatus>, (StatusCode, String)> {
    state.auth.verify_mutating_access(&headers).await?;
    if let Some(ep) = req.custom_endpoint.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        validate_translate_endpoint(ep, allow_local_translate(&state))
            .await
            .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    }
    let target_lang = normalize_lang(&req.target_lang);
    let non_latin_items: Vec<MetadataItemRequest> = req
        .items
        .into_iter()
        .map(|mut i| {
            i.text = truncate_chars(i.text.trim(), MAX_LOCALIZE_TEXT_CHARS);
            i
        })
        .filter(|i| has_non_latin_script(&i.text))
        .take(500)
        .collect();

    let total = non_latin_items.len();
    {
        let mut status = index_status_store().write().await;
        if status.running {
            return Ok(Json(status.clone()));
        }
        *status = IndexLibraryStatus {
            running: total > 0,
            total,
            completed: 0,
            last_item: None,
            target_lang: target_lang.clone(),
            updated_at: Utc::now().timestamp_millis(),
        };
    }

    if total > 0 {
        let provider = req.provider.clone();
        let custom_endpoint = req.custom_endpoint.clone();
        let custom_api_key = req.custom_api_key.clone();
        let bg_state = state.clone();
        tokio::spawn(async move {
            for (idx, item) in non_latin_items.iter().enumerate() {
                let _ = resolve_single_metadata_item(
                    &bg_state,
                    item,
                    &target_lang,
                    provider.as_deref(),
                    custom_endpoint.as_deref(),
                    custom_api_key.as_deref(),
                )
                .await;
                {
                    let mut status = index_status_store().write().await;
                    status.completed = idx + 1;
                    status.last_item = Some(item.text.clone());
                    status.updated_at = Utc::now().timestamp_millis();
                }
                // Polite pacing so MusicBrainz & translation endpoints stay happy
                tokio::time::sleep(std::time::Duration::from_millis(350)).await;
            }
            let mut status = index_status_store().write().await;
            status.running = false;
            status.updated_at = Utc::now().timestamp_millis();
        });
    }

    let snapshot = index_status_store().read().await.clone();
    Ok(Json(snapshot))
}

pub async fn get_index_library_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<IndexLibraryStatus>, (StatusCode, String)> {
    state.auth.verify_navidrome_user(&headers).await?;
    Ok(Json(index_status_store().read().await.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_non_latin_scripts_accurately() {
        assert!(has_non_latin_script("米津玄師"));
        assert!(has_non_latin_script("紅蓮華"));
        assert!(has_non_latin_script("강남스타일"));
        assert!(has_non_latin_script("Кино"));
        assert!(has_non_latin_script("Ελλάδα"));
        assert!(!has_non_latin_script("Twenty One Pilots"));
        assert!(!has_non_latin_script("Café Tacvba"));
    }

    #[test]
    fn picks_best_musicbrainz_latin_alias() {
        let aliases = vec![
            MbAlias {
                name: "よねづ けんし".into(),
                locale: Some("ja".into()),
                primary: Some(true),
            },
            MbAlias {
                name: "Yonezu Kenshi".into(),
                locale: Some("en".into()),
                primary: Some(false),
            },
            MbAlias {
                name: "Kenshi Yonezu".into(),
                locale: Some("en".into()),
                primary: Some(true),
            },
        ];
        assert_eq!(
            pick_best_musicbrainz_alias(&aliases, "en"),
            Some("Kenshi Yonezu".to_string())
        );
    }

    #[test]
    fn chunking_and_alignment_preserve_exact_line_indices() {
        let lines = vec![
            "強くなれる理由を知った".to_string(),
            "".to_string(),
            "僕を連れて進め".to_string(),
            "泥だらけの走馬灯に酔う".to_string(),
        ];
        let chunks = chunk_lines_preserving_indices(&lines, 40);
        assert!(chunks.len() >= 2);
        let flattened_indices: Vec<usize> = chunks.iter().flatten().map(|(i, _)| *i).collect();
        assert_eq!(flattened_indices, vec![0, 2, 3]);

        let aligned = split_aligned_lines("Line 1\nLine 2\nLine 3", 3);
        assert_eq!(
            aligned,
            vec![
                Some("Line 1".to_string()),
                Some("Line 2".to_string()),
                Some("Line 3".to_string()),
            ]
        );
    }
}
