use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::{Deserialize, Serialize};

use crate::db::PlayHistoryEventRow;
use crate::AppState;

const MAX_POST_BATCH: usize = 500;
const MAX_LIST_LIMIT: usize = 5_000;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayHistoryQuery {
    #[serde(default)]
    pub since: Option<i64>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostPlayHistoryRequest {
    pub events: Vec<PlayHistoryEventRow>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GetPlayHistoryResponse {
    pub events: Vec<PlayHistoryEventRow>,
    pub total: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PostPlayHistoryResponse {
    pub inserted: usize,
}

fn sanitize_event(ev: PlayHistoryEventRow) -> Option<PlayHistoryEventRow> {
    let track_id = ev.track_id.trim().to_string();
    if track_id.is_empty() || track_id.len() > 256 || ev.played_at <= 0 {
        return None;
    }
    Some(PlayHistoryEventRow {
        track_id,
        played_at: ev.played_at,
        title: ev.title.trim().chars().take(240).collect(),
        artist: ev.artist.trim().chars().take(240).collect(),
        album: ev.album.trim().chars().take(240).collect(),
        genre: ev.genre.map(|g| g.trim().chars().take(120).collect()).filter(|g: &String| !g.is_empty()),
        duration_secs: ev.duration_secs.clamp(0, 86_400),
        server_type: ev.server_type.map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()),
        bpm: ev.bpm.filter(|b| b.is_finite() && *b >= 20.0 && *b <= 350.0),
        camelot_key: ev.camelot_key.map(|k| k.trim().chars().take(12).collect()).filter(|k: &String| !k.is_empty()),
        format: ev.format.map(|f| f.trim().to_lowercase().chars().take(16).collect()).filter(|f: &String| !f.is_empty()),
        lossless: ev.lossless,
    })
}

pub async fn get_play_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<PlayHistoryQuery>,
) -> Result<Json<GetPlayHistoryResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let since_ms = query.since.unwrap_or(0).max(0);
    let limit = query.limit.unwrap_or(MAX_LIST_LIMIT).clamp(1, MAX_LIST_LIMIT);

    let events = state
        .db
        .list_play_history_events(&creds.username, since_ms, limit)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let total = events.len();
    Ok(Json(GetPlayHistoryResponse { events, total }))
}

pub async fn post_play_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<PostPlayHistoryRequest>,
) -> Result<Json<PostPlayHistoryResponse>, (StatusCode, String)> {
    let creds = state.auth.verify_navidrome_user(&headers).await?;
    let sanitized: Vec<PlayHistoryEventRow> = req
        .events
        .into_iter()
        .take(MAX_POST_BATCH)
        .filter_map(sanitize_event)
        .collect();

    if sanitized.is_empty() {
        return Ok(Json(PostPlayHistoryResponse { inserted: 0 }));
    }

    let inserted = state
        .db
        .insert_play_history_events(&creds.username, sanitized)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;

    Ok(Json(PostPlayHistoryResponse { inserted }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::CompanionDb;

    fn sample_event(track_id: &str, played_at: i64) -> PlayHistoryEventRow {
        PlayHistoryEventRow {
            track_id: track_id.to_string(),
            played_at,
            title: "Track".to_string(),
            artist: "Artist".to_string(),
            album: "Album".to_string(),
            genre: Some("Indie".to_string()),
            duration_secs: 210,
            server_type: Some("navidrome".to_string()),
            bpm: Some(120.0),
            camelot_key: Some("8A".to_string()),
            format: Some("flac".to_string()),
            lossless: Some(true),
        }
    }

    #[tokio::test]
    async fn deduplicates_and_isolates_play_history_per_user() {
        let dir = tempfile::tempdir().unwrap();
        let db = CompanionDb::open(&dir.path().join("stats.db")).unwrap();

        let batch = vec![
            sample_event("t1", 1000),
            sample_event("t1", 1000), // duplicate
            sample_event("t2", 2000),
        ];
        let inserted = db.insert_play_history_events("alice", batch).await.unwrap();
        assert_eq!(inserted, 2);

        let inserted_bob = db
            .insert_play_history_events("bob", vec![sample_event("t9", 3000)])
            .await
            .unwrap();
        assert_eq!(inserted_bob, 1);

        let alice_all = db.list_play_history_events("alice", 0, 50).await.unwrap();
        assert_eq!(alice_all.len(), 2);
        assert_eq!(alice_all[0].track_id, "t2"); // DESC order

        let alice_since = db.list_play_history_events("alice", 1500, 50).await.unwrap();
        assert_eq!(alice_since.len(), 1);
        assert_eq!(alice_since[0].track_id, "t2");

        let bob_all = db.list_play_history_events("bob", 0, 50).await.unwrap();
        assert_eq!(bob_all.len(), 1);
        assert_eq!(bob_all[0].track_id, "t9");
    }
}
