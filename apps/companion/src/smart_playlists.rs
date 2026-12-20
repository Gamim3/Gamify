use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::{Deserialize, Serialize};
use tracing::warn;
use uuid::Uuid;

use crate::AppState;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartPlaylistRecord {
    pub id: String,
    pub name: String,
    pub definition_json: serde_json::Value,
    pub updated_at_ms: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertSmartPlaylistRequest {
    pub id: Option<String>,
    pub name: String,
    pub definition_json: serde_json::Value,
}

pub async fn list_smart_playlists(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<SmartPlaylistRecord>>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let rows = state
        .db
        .list_smart_playlists(&creds.username)
        .await
        .map_err(|e| {
            warn!("smart_playlists DB error: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "Database error".to_string())
        })?;
    Ok(Json(rows))
}

pub async fn upsert_smart_playlist(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UpsertSmartPlaylistRequest>,
) -> Result<Json<SmartPlaylistRecord>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let clean_name = req.name.trim();
    if clean_name.is_empty() || clean_name.len() > 120 {
        return Err((
            StatusCode::BAD_REQUEST,
            "Smart playlist name must be 1–120 characters".to_string(),
        ));
    }
    let id = req
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 64)
        .map(str::to_string)
        .unwrap_or_else(|| format!("sp-{}", Uuid::new_v4().simple()));

    let saved = state
        .db
        .upsert_smart_playlist(&creds.username, &id, clean_name, &req.definition_json)
        .await
        .map_err(|e| {
            warn!("smart_playlists DB error: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "Database error".to_string())
        })?;
    Ok(Json(saved))
}

pub async fn delete_smart_playlist(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let deleted = state
        .db
        .delete_smart_playlist(&creds.username, id.trim())
        .await
        .map_err(|e| {
            warn!("smart_playlists DB error: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "Database error".to_string())
        })?;
    if deleted {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err((StatusCode::NOT_FOUND, "Smart playlist not found".to_string()))
    }
}
