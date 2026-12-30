use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use emify_core::catalog::{
    CatalogCounts, CatalogDb, CatalogQueryRequest, CatalogTrackRecord, LookbackStatsSummary,
    PagedAlbums, PagedArtists, PagedTracks, PlayHistoryEntry, SearchAllResult, SmartRuleNode,
};
use tauri::Manager;

pub struct CatalogState {
    db: Arc<Mutex<CatalogDb>>,
}

impl CatalogState {
    pub fn open_for_app(app: &tauri::AppHandle) -> Self {
        let db_path: Option<PathBuf> = app
            .path()
            .app_data_dir()
            .ok()
            .map(|d| d.join("emify_catalog.sqlite"));
        let db = db_path
            .as_deref()
            .and_then(|p| CatalogDb::open(p).ok())
            .unwrap_or_else(|| CatalogDb::open_in_memory().expect("in-memory sqlite"));
        Self {
            db: Arc::new(Mutex::new(db)),
        }
    }

    pub fn db(&self) -> Arc<Mutex<CatalogDb>> {
        self.db.clone()
    }
}

#[tauri::command]
pub async fn catalog_upsert_tracks(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
    tracks: Vec<CatalogTrackRecord>,
    replace_all: Option<bool>,
) -> Result<usize, String> {
    let db = state.db();
    let replace = replace_all.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        let mut guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .upsert_tracks(&server_key, &tracks, replace)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_get_counts(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
) -> Result<CatalogCounts, String> {
    let db = state.db();
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .get_catalog_counts(&server_key)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn catalog_query_page(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
    request: Option<CatalogQueryRequest>,
    query: Option<String>,
    genre: Option<String>,
    codec: Option<String>,
    starred_only: Option<bool>,
    lossless_only: Option<bool>,
    min_rating: Option<i64>,
    sort: Option<String>,
    sort_field: Option<String>,
    sort_direction: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
    now_ms: Option<i64>,
) -> Result<PagedTracks, String> {
    let db = state.db();
    let query_req = request.unwrap_or(CatalogQueryRequest {
        query: query.unwrap_or_default(),
        genre,
        codec,
        starred_only: starred_only.unwrap_or(false),
        lossless_only: lossless_only.unwrap_or(false),
        min_rating: min_rating.unwrap_or(0),
        sort,
        sort_field,
        sort_direction,
        offset: offset.unwrap_or(0),
        limit: limit.unwrap_or(200),
        now_ms,
    });
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .query_page(&server_key, &query_req)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_query_albums_page(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
    query: Option<String>,
    sort: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<PagedAlbums, String> {
    let db = state.db();
    let q = query.unwrap_or_default();
    let off = offset.unwrap_or(0);
    let lim = limit.unwrap_or(200);
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .query_albums_page(&server_key, &q, sort.as_deref(), off, lim)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_query_artists_page(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
    query: Option<String>,
    sort: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<PagedArtists, String> {
    let db = state.db();
    let q = query.unwrap_or_default();
    let off = offset.unwrap_or(0);
    let lim = limit.unwrap_or(200);
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .query_artists_page(&server_key, &q, sort.as_deref(), off, lim)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_get_album_tracks(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
    album_id: Option<String>,
    album_name: Option<String>,
    artist_name: Option<String>,
) -> Result<Vec<CatalogTrackRecord>, String> {
    let db = state.db();
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .get_album_tracks(
                &server_key,
                album_id.as_deref(),
                album_name.as_deref(),
                artist_name.as_deref(),
            )
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_get_artist_tracks(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
    artist_name: String,
) -> Result<Vec<CatalogTrackRecord>, String> {
    let db = state.db();
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .get_artist_tracks(&server_key, &artist_name)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_get_tracks_by_ids(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
    ids: Vec<String>,
) -> Result<Vec<CatalogTrackRecord>, String> {
    let db = state.db();
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .get_tracks_by_ids(&server_key, &ids)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_get_working_set(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
    limit: Option<usize>,
) -> Result<Vec<CatalogTrackRecord>, String> {
    let db = state.db();
    let lim = limit.unwrap_or(300);
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .get_working_set_tracks(&server_key, lim)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_export_flow_corpus(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
) -> Result<Vec<CatalogTrackRecord>, String> {
    let db = state.db();
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .export_flow_corpus(&server_key)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_search_all(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
    query: String,
    limit: Option<usize>,
) -> Result<SearchAllResult, String> {
    let db = state.db();
    let lim = limit.unwrap_or(25);
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .search_all(&server_key, &query, lim)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_eval_smart_playlist(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
    rules_json: Option<String>,
    root: Option<SmartRuleNode>,
    match_all: Option<bool>,
    limit: Option<usize>,
    now_ms: Option<i64>,
) -> Result<Vec<CatalogTrackRecord>, String> {
    let db = state.db();
    let lim = limit.unwrap_or(500);
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        if let Some(ref json) = rules_json {
            guard
                .eval_smart_playlist(&server_key, json, match_all.unwrap_or(true), lim)
                .map_err(|e| e.to_string())
        } else if let Some(ref node) = root {
            guard
                .eval_smart_playlist_node(&server_key, node, now_ms, lim)
                .map_err(|e| e.to_string())
        } else {
            Ok(Vec::new())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_record_play(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
    entry: PlayHistoryEntry,
) -> Result<(), String> {
    let db = state.db();
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .record_play(&server_key, &entry)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_lookback_stats(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
    since_ms: Option<i64>,
    until_ms: Option<i64>,
    from_ms: Option<i64>,
    to_ms: Option<i64>,
    top_limit: Option<usize>,
) -> Result<LookbackStatsSummary, String> {
    let db = state.db();
    let start = since_ms.or(from_ms).unwrap_or(0);
    let end = until_ms.or(to_ms).unwrap_or(i64::MAX);
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .compute_lookback_stats(&server_key, start, end, top_limit.unwrap_or(20))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_upsert_myxer_analysis(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
    track_id: String,
    analysis_json: String,
) -> Result<(), String> {
    let db = state.db();
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .upsert_myxer_analysis(&server_key, &track_id, &analysis_json)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_get_myxer_analysis(
    state: tauri::State<'_, CatalogState>,
    server_key: String,
    track_id: String,
) -> Result<Option<String>, String> {
    let db = state.db();
    tokio::task::spawn_blocking(move || {
        let guard = db
            .lock()
            .map_err(|_| "Catalog DB lock poisoned".to_string())?;
        guard
            .get_myxer_analysis(&server_key, &track_id)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
