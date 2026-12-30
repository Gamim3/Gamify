use std::collections::HashMap;
use std::path::Path;

use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension, Result as SqlResult};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CatalogTrackRecord {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default, alias = "artist_id")]
    pub artist_id: Option<String>,
    #[serde(default)]
    pub album: String,
    #[serde(default, alias = "album_id")]
    pub album_id: Option<String>,
    #[serde(default, alias = "track_number", alias = "track")]
    pub track_number: Option<i64>,
    #[serde(default, alias = "disc_number")]
    pub disc_number: Option<i64>,
    #[serde(default, alias = "cover_art_id", alias = "coverArt")]
    pub cover_art_id: Option<String>,
    #[serde(default)]
    pub genre: Option<String>,
    #[serde(default)]
    pub year: Option<i64>,
    #[serde(default)]
    pub bpm: Option<f64>,
    #[serde(default, alias = "duration_secs", alias = "duration")]
    pub duration_secs: i64,
    #[serde(default, alias = "play_count")]
    pub play_count: i64,
    #[serde(default, alias = "user_rating")]
    pub user_rating: i64,
    #[serde(default)]
    pub suffix: Option<String>,
    #[serde(default)]
    pub starred: bool,
    #[serde(default, alias = "camelot_key")]
    pub camelot_key: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default, alias = "bit_depth")]
    pub bit_depth: Option<i64>,
    #[serde(default, alias = "sampling_rate")]
    pub sampling_rate: Option<i64>,
    #[serde(default, alias = "added_at_ms")]
    pub added_at_ms: Option<i64>,
    #[serde(default, alias = "last_played_ms")]
    pub last_played_ms: Option<i64>,
    #[serde(default, alias = "lyrics_text")]
    pub lyrics_text: Option<String>,
    #[serde(default, alias = "raw_json")]
    pub raw_json: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CatalogCounts {
    pub total_tracks: i64,
    pub total_albums: i64,
    pub total_artists: i64,
    pub starred_count: i64,
    pub lossless_count: i64,
    pub top_genres: Vec<(String, i64)>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CatalogQueryRequest {
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub genre: Option<String>,
    #[serde(default)]
    pub codec: Option<String>,
    #[serde(default, alias = "starred_only")]
    pub starred_only: bool,
    #[serde(default, alias = "lossless_only")]
    pub lossless_only: bool,
    #[serde(default, alias = "min_rating")]
    pub min_rating: i64,
    #[serde(default)]
    pub sort: Option<String>,
    #[serde(default, alias = "sort_field")]
    pub sort_field: Option<String>,
    #[serde(default, alias = "sort_direction")]
    pub sort_direction: Option<String>,
    #[serde(default)]
    pub offset: usize,
    #[serde(default = "default_page_limit")]
    pub limit: usize,
    #[serde(default, alias = "now_ms")]
    pub now_ms: Option<i64>,
}

fn default_page_limit() -> usize {
    200
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PagedTracks {
    pub total: usize,
    pub offset: usize,
    pub limit: usize,
    pub items: Vec<CatalogTrackRecord>,
    pub track_ids: Vec<String>,
    pub raw_tracks: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CatalogAlbumSummary {
    pub album_id: Option<String>,
    pub name: String,
    pub artist: String,
    pub artist_id: Option<String>,
    pub year: Option<i64>,
    pub genre: Option<String>,
    pub cover_art_id: Option<String>,
    pub track_count: i64,
    pub total_duration_secs: i64,
    pub starred_count: i64,
    pub lossless_count: i64,
    pub play_count: i64,
    pub added_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PagedAlbums {
    pub total: usize,
    pub offset: usize,
    pub limit: usize,
    pub items: Vec<CatalogAlbumSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CatalogArtistSummary {
    pub artist_id: Option<String>,
    pub name: String,
    pub cover_art_id: Option<String>,
    pub album_count: i64,
    pub track_count: i64,
    pub total_duration_secs: i64,
    pub play_count: i64,
    pub starred_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PagedArtists {
    pub total: usize,
    pub offset: usize,
    pub limit: usize,
    pub items: Vec<CatalogArtistSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchAllResult {
    pub tracks: Vec<CatalogTrackRecord>,
    pub albums: Vec<CatalogAlbumSummary>,
    pub artists: Vec<CatalogArtistSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SmartRuleNode {
    Rule {
        field: String,
        op: String,
        value: serde_json::Value,
        #[serde(default, alias = "value_max")]
        value_max: Option<serde_json::Value>,
    },
    Group {
        combinator: String, // "and" | "or"
        rules: Vec<SmartRuleNode>,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FlatSmartRule {
    field: String,
    #[serde(alias = "operator")]
    op: String,
    value: serde_json::Value,
    #[serde(default, alias = "value_max")]
    value_max: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayHistoryEntry {
    #[serde(alias = "track_id")]
    pub track_id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    #[serde(default)]
    pub genre: Option<String>,
    #[serde(alias = "played_at_ms")]
    pub played_at_ms: i64,
    #[serde(default, alias = "duration_secs")]
    pub duration_secs: i64,
    #[serde(default = "default_true")]
    pub completed: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RankedCountItem {
    pub key: String,
    pub label: String,
    pub count: i64,
    pub total_secs: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LookbackStatsSummary {
    pub total_plays: i64,
    pub completed_plays: i64,
    pub total_listening_secs: i64,
    pub unique_tracks: i64,
    pub unique_artists: i64,
    pub top_tracks: Vec<RankedCountItem>,
    pub top_artists: Vec<RankedCountItem>,
    pub top_genres: Vec<RankedCountItem>,
}

const LOSSLESS_SUFFIXES: &[&str] = &[
    "flac", "alac", "wav", "aiff", "aif", "ape", "wv", "dsf", "dff", "pcm",
];

const LOSSLESS_SQL_COND: &str =
    "LOWER(COALESCE(suffix, '')) IN ('flac','alac','wav','aiff','aif','ape','wv','dsf','dff','pcm')";

const TRACK_SELECT_COLS: &str = "id, title, artist, artist_id, album, album_id, track_number, disc_number, cover_art_id, genre, year, bpm, duration_secs, play_count, user_rating, suffix, starred, camelot_key, language, bit_depth, sampling_rate, added_at_ms, last_played_ms, lyrics_text, raw_json";

fn row_to_track(row: &rusqlite::Row<'_>) -> SqlResult<CatalogTrackRecord> {
    Ok(CatalogTrackRecord {
        id: row.get(0)?,
        title: row.get(1)?,
        artist: row.get(2)?,
        artist_id: row.get(3)?,
        album: row.get(4)?,
        album_id: row.get(5)?,
        track_number: row.get(6)?,
        disc_number: row.get(7)?,
        cover_art_id: row.get(8)?,
        genre: row.get(9)?,
        year: row.get(10)?,
        bpm: row.get(11)?,
        duration_secs: row.get(12)?,
        play_count: row.get(13)?,
        user_rating: row.get(14)?,
        suffix: row.get(15)?,
        starred: row.get::<_, i64>(16)? != 0,
        camelot_key: row.get(17)?,
        language: row.get(18)?,
        bit_depth: row.get(19)?,
        sampling_rate: row.get(20)?,
        added_at_ms: row.get(21)?,
        last_played_ms: row.get(22)?,
        lyrics_text: row.get(23)?,
        raw_json: row.get(24)?,
    })
}

pub struct CatalogDb {
    conn: Connection,
}

impl CatalogDb {
    pub fn open(path: &Path) -> SqlResult<Self> {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> SqlResult<Self> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> SqlResult<Self> {
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA temp_store = MEMORY;
            PRAGMA mmap_size = 33554432;

            CREATE TABLE IF NOT EXISTS tracks (
                server_key TEXT NOT NULL,
                id TEXT NOT NULL,
                title TEXT NOT NULL,
                artist TEXT NOT NULL,
                artist_id TEXT,
                album TEXT NOT NULL,
                album_id TEXT,
                track_number INTEGER,
                disc_number INTEGER,
                cover_art_id TEXT,
                genre TEXT,
                year INTEGER,
                bpm REAL,
                duration_secs INTEGER NOT NULL DEFAULT 0,
                play_count INTEGER NOT NULL DEFAULT 0,
                user_rating INTEGER NOT NULL DEFAULT 0,
                suffix TEXT,
                starred INTEGER NOT NULL DEFAULT 0,
                camelot_key TEXT,
                language TEXT,
                bit_depth INTEGER,
                sampling_rate INTEGER,
                added_at_ms INTEGER,
                last_played_ms INTEGER,
                lyrics_text TEXT,
                raw_json TEXT,
                PRIMARY KEY (server_key, id)
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(
                server_key UNINDEXED,
                track_id UNINDEXED,
                title,
                artist,
                album,
                genre,
                lyrics_text
            );

            CREATE TABLE IF NOT EXISTS play_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                server_key TEXT NOT NULL,
                track_id TEXT NOT NULL,
                title TEXT NOT NULL,
                artist TEXT NOT NULL,
                album TEXT NOT NULL,
                genre TEXT,
                played_at_ms INTEGER NOT NULL,
                duration_secs INTEGER NOT NULL DEFAULT 0,
                completed INTEGER NOT NULL DEFAULT 1
            );

            CREATE TABLE IF NOT EXISTS myxer_analysis (
                server_key TEXT NOT NULL,
                track_id TEXT NOT NULL,
                analysis_json TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (server_key, track_id)
            );
            ",
        )?;

        // Forward-compatible column migrations for existing 2.8.x SQLite files.
        for col_sql in [
            "ALTER TABLE tracks ADD COLUMN artist_id TEXT",
            "ALTER TABLE tracks ADD COLUMN album_id TEXT",
            "ALTER TABLE tracks ADD COLUMN track_number INTEGER",
            "ALTER TABLE tracks ADD COLUMN disc_number INTEGER",
            "ALTER TABLE tracks ADD COLUMN cover_art_id TEXT",
        ] {
            let _ = conn.execute(col_sql, []);
        }

        conn.execute_batch(
            "
            CREATE INDEX IF NOT EXISTS idx_tracks_server_artist ON tracks(server_key, artist);
            CREATE INDEX IF NOT EXISTS idx_tracks_server_album ON tracks(server_key, album);
            CREATE INDEX IF NOT EXISTS idx_tracks_server_album_id ON tracks(server_key, album_id);
            CREATE INDEX IF NOT EXISTS idx_tracks_server_genre ON tracks(server_key, genre);
            CREATE INDEX IF NOT EXISTS idx_tracks_server_bpm ON tracks(server_key, bpm);
            CREATE INDEX IF NOT EXISTS idx_tracks_server_starred ON tracks(server_key, starred);
            CREATE INDEX IF NOT EXISTS idx_tracks_server_rating ON tracks(server_key, user_rating);
            CREATE INDEX IF NOT EXISTS idx_history_server_time ON play_history(server_key, played_at_ms);
            ",
        )?;

        Ok(Self { conn })
    }

    pub fn upsert_tracks(
        &mut self,
        server_key: &str,
        tracks: &[CatalogTrackRecord],
        replace_all: bool,
    ) -> SqlResult<usize> {
        let tx = self.conn.transaction()?;
        if replace_all {
            tx.execute("DELETE FROM tracks WHERE server_key = ?1", params![server_key])?;
            tx.execute("DELETE FROM tracks_fts WHERE server_key = ?1", params![server_key])?;
        }
        {
            let mut upsert_stmt = tx.prepare_cached(
                "INSERT INTO tracks (
                    server_key, id, title, artist, artist_id, album, album_id,
                    track_number, disc_number, cover_art_id, genre, year, bpm,
                    duration_secs, play_count, user_rating, suffix, starred,
                    camelot_key, language, bit_depth, sampling_rate, added_at_ms,
                    last_played_ms, lyrics_text, raw_json
                 ) VALUES (
                    ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                    ?8, ?9, ?10, ?11, ?12, ?13,
                    ?14, ?15, ?16, ?17, ?18,
                    ?19, ?20, ?21, ?22, ?23,
                    ?24, ?25, ?26
                 )
                 ON CONFLICT(server_key, id) DO UPDATE SET
                    title = excluded.title,
                    artist = excluded.artist,
                    artist_id = COALESCE(excluded.artist_id, tracks.artist_id),
                    album = excluded.album,
                    album_id = COALESCE(excluded.album_id, tracks.album_id),
                    track_number = COALESCE(excluded.track_number, tracks.track_number),
                    disc_number = COALESCE(excluded.disc_number, tracks.disc_number),
                    cover_art_id = COALESCE(excluded.cover_art_id, tracks.cover_art_id),
                    genre = excluded.genre,
                    year = excluded.year,
                    bpm = excluded.bpm,
                    duration_secs = excluded.duration_secs,
                    play_count = excluded.play_count,
                    user_rating = excluded.user_rating,
                    suffix = excluded.suffix,
                    starred = excluded.starred,
                    camelot_key = excluded.camelot_key,
                    language = excluded.language,
                    bit_depth = excluded.bit_depth,
                    sampling_rate = excluded.sampling_rate,
                    added_at_ms = excluded.added_at_ms,
                    last_played_ms = excluded.last_played_ms,
                    lyrics_text = COALESCE(excluded.lyrics_text, tracks.lyrics_text),
                    raw_json = COALESCE(excluded.raw_json, tracks.raw_json)",
            )?;
            let mut del_fts = tx.prepare_cached(
                "DELETE FROM tracks_fts WHERE server_key = ?1 AND track_id = ?2",
            )?;
            let mut ins_fts = tx.prepare_cached(
                "INSERT INTO tracks_fts (server_key, track_id, title, artist, album, genre, lyrics_text)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )?;

            for t in tracks {
                upsert_stmt.execute(params![
                    server_key,
                    t.id,
                    t.title,
                    t.artist,
                    t.artist_id,
                    t.album,
                    t.album_id,
                    t.track_number,
                    t.disc_number,
                    t.cover_art_id,
                    t.genre,
                    t.year,
                    t.bpm,
                    t.duration_secs,
                    t.play_count,
                    t.user_rating,
                    t.suffix,
                    if t.starred { 1 } else { 0 },
                    t.camelot_key,
                    t.language,
                    t.bit_depth,
                    t.sampling_rate,
                    t.added_at_ms,
                    t.last_played_ms,
                    t.lyrics_text,
                    t.raw_json,
                ])?;
                if !replace_all {
                    del_fts.execute(params![server_key, t.id])?;
                }
                ins_fts.execute(params![
                    server_key,
                    t.id,
                    t.title,
                    t.artist,
                    t.album,
                    t.genre.as_deref().unwrap_or(""),
                    t.lyrics_text.as_deref().unwrap_or(""),
                ])?;
            }
        }
        tx.commit()?;
        Ok(tracks.len())
    }

    pub fn get_catalog_counts(&self, server_key: &str) -> SqlResult<CatalogCounts> {
        let sql = format!(
            "SELECT
                COUNT(*),
                COUNT(DISTINCT CASE
                    WHEN album_id IS NOT NULL AND album_id != '' THEN 'id:' || album_id
                    ELSE 'nm:' || LOWER(album) || '::' || LOWER(artist)
                END),
                COUNT(DISTINCT LOWER(artist)),
                COALESCE(SUM(CASE WHEN starred != 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN {LOSSLESS_SQL_COND} THEN 1 ELSE 0 END), 0)
             FROM tracks
             WHERE server_key = ?1"
        );
        let (total_tracks, total_albums, total_artists, starred_count, lossless_count): (
            i64,
            i64,
            i64,
            i64,
            i64,
        ) = self
            .conn
            .query_row(&sql, params![server_key], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })?;

        let mut genre_stmt = self.conn.prepare_cached(
            "SELECT genre, COUNT(*) AS cnt
             FROM tracks
             WHERE server_key = ?1 AND genre IS NOT NULL AND TRIM(genre) != ''
             GROUP BY genre
             ORDER BY cnt DESC, genre COLLATE NOCASE ASC
             LIMIT 24",
        )?;
        let top_genres = genre_stmt
            .query_map(params![server_key], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })?
            .collect::<SqlResult<Vec<_>>>()?;

        Ok(CatalogCounts {
            total_tracks,
            total_albums,
            total_artists,
            starred_count,
            lossless_count,
            top_genres,
        })
    }

    pub fn load_all_for_server(&self, server_key: &str) -> SqlResult<Vec<CatalogTrackRecord>> {
        let sql = format!(
            "SELECT {TRACK_SELECT_COLS} FROM tracks WHERE server_key = ?1 ORDER BY id ASC"
        );
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(params![server_key], row_to_track)?;
        rows.collect()
    }

    pub fn export_flow_corpus(&self, server_key: &str) -> SqlResult<Vec<CatalogTrackRecord>> {
        self.load_all_for_server(server_key)
    }

    pub fn query_tracks_page(
        &self,
        server_key: &str,
        query: &str,
        starred_only: bool,
        lossless_only: bool,
        genre: Option<&str>,
        sort: Option<&str>,
        offset: usize,
        limit: usize,
    ) -> SqlResult<PagedTracks> {
        let (sort_field, sort_direction) = parse_sort_shorthand(sort);
        let req = CatalogQueryRequest {
            query: query.to_string(),
            genre: genre.map(|s| s.to_string()),
            codec: None,
            starred_only,
            lossless_only,
            min_rating: 0,
            sort: sort.map(|s| s.to_string()),
            sort_field,
            sort_direction,
            offset,
            limit: if limit == 0 { default_page_limit() } else { limit },
            now_ms: None,
        };
        self.query_page(server_key, &req)
    }

    pub fn query_page(
        &self,
        server_key: &str,
        req: &CatalogQueryRequest,
    ) -> SqlResult<PagedTracks> {
        let parsed = parse_power_query(&req.query);
        let all = self.load_all_for_server(server_key)?;
        let now_ms = req.now_ms.unwrap_or_else(current_time_ms);
        let limit = if req.limit == 0 {
            default_page_limit()
        } else {
            req.limit
        };

        let mut scored: Vec<(f64, CatalogTrackRecord)> = Vec::new();
        for t in all {
            if req.starred_only && !t.starred {
                continue;
            }
            if req.min_rating > 0 && t.user_rating < req.min_rating {
                continue;
            }
            if req.lossless_only && !is_lossless_suffix(t.suffix.as_deref()) {
                continue;
            }
            if let Some(ref g) = req.genre {
                if !g.is_empty()
                    && !t
                        .genre
                        .as_deref()
                        .unwrap_or("")
                        .eq_ignore_ascii_case(g)
                {
                    continue;
                }
            }
            if let Some(ref c) = req.codec {
                if !c.is_empty()
                    && !t
                        .suffix
                        .as_deref()
                        .unwrap_or("")
                        .eq_ignore_ascii_case(c)
                {
                    continue;
                }
            }
            if !matches_power_tokens(&t, &parsed, now_ms) {
                continue;
            }
            let score = if parsed.free_text.is_empty() {
                1.0
            } else {
                fuzzy_track_score(&t, &parsed.free_text)
            };
            if score <= 0.0 {
                continue;
            }
            scored.push((score, t));
        }

        let (shorthand_field, shorthand_dir) = parse_sort_shorthand(req.sort.as_deref());
        let sort_field = req
            .sort_field
            .as_deref()
            .or(shorthand_field.as_deref())
            .unwrap_or("relevance");
        let desc = req
            .sort_direction
            .as_deref()
            .or(shorthand_dir.as_deref())
            .map(|d| d.eq_ignore_ascii_case("desc"))
            .unwrap_or(false);

        scored.sort_by(|(sa, a), (sb, b)| {
            let ord = match sort_field {
                "title" => a.title.to_lowercase().cmp(&b.title.to_lowercase()),
                "artist" => a
                    .artist
                    .to_lowercase()
                    .cmp(&b.artist.to_lowercase())
                    .then_with(|| a.album.to_lowercase().cmp(&b.album.to_lowercase())),
                "album" => a
                    .album
                    .to_lowercase()
                    .cmp(&b.album.to_lowercase())
                    .then_with(|| a.disc_number.unwrap_or(1).cmp(&b.disc_number.unwrap_or(1)))
                    .then_with(|| a.track_number.unwrap_or(0).cmp(&b.track_number.unwrap_or(0))),
                "year" => a.year.unwrap_or(0).cmp(&b.year.unwrap_or(0)),
                "bpm" => a
                    .bpm
                    .unwrap_or(0.0)
                    .partial_cmp(&b.bpm.unwrap_or(0.0))
                    .unwrap_or(std::cmp::Ordering::Equal),
                "duration" => a.duration_secs.cmp(&b.duration_secs),
                "plays" | "playCount" => a.play_count.cmp(&b.play_count),
                "rating" | "userRating" => a.user_rating.cmp(&b.user_rating),
                "added" | "addedAt" | "recent" => {
                    a.added_at_ms.unwrap_or(0).cmp(&b.added_at_ms.unwrap_or(0))
                }
                "lastPlayed" => a
                    .last_played_ms
                    .unwrap_or(0)
                    .cmp(&b.last_played_ms.unwrap_or(0)),
                _ => sb
                    .partial_cmp(sa)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase())),
            };
            let ordered = if desc && sort_field != "relevance" {
                ord.reverse()
            } else {
                ord
            };
            ordered.then_with(|| a.id.cmp(&b.id))
        });

        let total = scored.len();
        let page_items: Vec<CatalogTrackRecord> = scored
            .into_iter()
            .skip(req.offset)
            .take(limit)
            .map(|(_, t)| t)
            .collect();

        let track_ids: Vec<String> = page_items.iter().map(|t| t.id.clone()).collect();
        let raw_tracks: Vec<serde_json::Value> = page_items
            .iter()
            .map(track_to_raw_json_value)
            .collect();

        Ok(PagedTracks {
            total,
            offset: req.offset,
            limit,
            items: page_items,
            track_ids,
            raw_tracks,
        })
    }

    pub fn query_albums_page(
        &self,
        server_key: &str,
        query: &str,
        sort: Option<&str>,
        offset: usize,
        limit: usize,
    ) -> SqlResult<PagedAlbums> {
        let limit = if limit == 0 { default_page_limit() } else { limit };
        let q_trim = query.trim().to_lowercase();
        let like_pattern = format!("%{q_trim}%");

        let order_clause = match sort.unwrap_or("name") {
            "name_desc" | "title_desc" => "name COLLATE NOCASE DESC, artist COLLATE NOCASE ASC",
            "artist" => "artist COLLATE NOCASE ASC, name COLLATE NOCASE ASC",
            "artist_desc" => "artist COLLATE NOCASE DESC, name COLLATE NOCASE ASC",
            "year" | "year_desc" => "COALESCE(year, 0) DESC, name COLLATE NOCASE ASC",
            "year_asc" => "COALESCE(year, 0) ASC, name COLLATE NOCASE ASC",
            "recent" | "added" | "added_desc" => {
                "COALESCE(added_at_ms, 0) DESC, name COLLATE NOCASE ASC"
            }
            "plays" | "plays_desc" => "play_count DESC, name COLLATE NOCASE ASC",
            "tracks" | "tracks_desc" => "track_count DESC, name COLLATE NOCASE ASC",
            _ => "name COLLATE NOCASE ASC, artist COLLATE NOCASE ASC",
        };

        let where_q = if q_trim.is_empty() {
            ""
        } else {
            "AND (LOWER(album) LIKE ?2 OR LOWER(artist) LIKE ?2 OR LOWER(COALESCE(genre, '')) LIKE ?2)"
        };

        let base_group = format!(
            "SELECT
                MAX(CASE WHEN album_id IS NOT NULL AND album_id != '' THEN album_id ELSE NULL END) AS album_id,
                MIN(album) AS name,
                MIN(artist) AS artist,
                MAX(CASE WHEN artist_id IS NOT NULL AND artist_id != '' THEN artist_id ELSE NULL END) AS artist_id,
                MAX(year) AS year,
                MAX(CASE WHEN genre IS NOT NULL AND genre != '' THEN genre ELSE NULL END) AS genre,
                MAX(CASE WHEN cover_art_id IS NOT NULL AND cover_art_id != '' THEN cover_art_id ELSE NULL END) AS cover_art_id,
                COUNT(*) AS track_count,
                COALESCE(SUM(duration_secs), 0) AS total_duration_secs,
                COALESCE(SUM(CASE WHEN starred != 0 THEN 1 ELSE 0 END), 0) AS starred_count,
                COALESCE(SUM(CASE WHEN {LOSSLESS_SQL_COND} THEN 1 ELSE 0 END), 0) AS lossless_count,
                COALESCE(SUM(play_count), 0) AS play_count,
                MAX(added_at_ms) AS added_at_ms
             FROM tracks
             WHERE server_key = ?1 {where_q}
             GROUP BY CASE
                WHEN album_id IS NOT NULL AND album_id != '' THEN 'id:' || album_id
                ELSE 'nm:' || LOWER(album) || '::' || LOWER(artist)
             END"
        );

        let count_sql = format!("SELECT COUNT(*) FROM ({base_group})");
        let total: i64 = if q_trim.is_empty() {
            self.conn
                .query_row(&count_sql, params![server_key], |r| r.get(0))?
        } else {
            self.conn
                .query_row(&count_sql, params![server_key, like_pattern], |r| r.get(0))?
        };

        let page_sql = if q_trim.is_empty() {
            format!("{base_group} ORDER BY {order_clause} LIMIT ?2 OFFSET ?3")
        } else {
            format!("{base_group} ORDER BY {order_clause} LIMIT ?3 OFFSET ?4")
        };

        let mut stmt = self.conn.prepare(&page_sql)?;
        let map_row = |r: &rusqlite::Row<'_>| -> SqlResult<CatalogAlbumSummary> {
            Ok(CatalogAlbumSummary {
                album_id: r.get(0)?,
                name: r.get(1)?,
                artist: r.get(2)?,
                artist_id: r.get(3)?,
                year: r.get(4)?,
                genre: r.get(5)?,
                cover_art_id: r.get(6)?,
                track_count: r.get(7)?,
                total_duration_secs: r.get(8)?,
                starred_count: r.get(9)?,
                lossless_count: r.get(10)?,
                play_count: r.get(11)?,
                added_at_ms: r.get(12)?,
            })
        };

        let items = if q_trim.is_empty() {
            stmt.query_map(params![server_key, limit as i64, offset as i64], map_row)?
                .collect::<SqlResult<Vec<_>>>()?
        } else {
            stmt.query_map(
                params![server_key, like_pattern, limit as i64, offset as i64],
                map_row,
            )?
            .collect::<SqlResult<Vec<_>>>()?
        };

        Ok(PagedAlbums {
            total: total.max(0) as usize,
            offset,
            limit,
            items,
        })
    }

    pub fn query_artists_page(
        &self,
        server_key: &str,
        query: &str,
        sort: Option<&str>,
        offset: usize,
        limit: usize,
    ) -> SqlResult<PagedArtists> {
        let limit = if limit == 0 { default_page_limit() } else { limit };
        let q_trim = query.trim().to_lowercase();
        let like_pattern = format!("%{q_trim}%");

        let order_clause = match sort.unwrap_or("name") {
            "name_desc" => "name COLLATE NOCASE DESC",
            "tracks" | "tracks_desc" => "track_count DESC, name COLLATE NOCASE ASC",
            "albums" | "albums_desc" => "album_count DESC, name COLLATE NOCASE ASC",
            "plays" | "plays_desc" => "play_count DESC, name COLLATE NOCASE ASC",
            _ => "name COLLATE NOCASE ASC",
        };

        let where_q = if q_trim.is_empty() {
            ""
        } else {
            "AND LOWER(artist) LIKE ?2"
        };

        let base_group = format!(
            "SELECT
                MAX(CASE WHEN artist_id IS NOT NULL AND artist_id != '' THEN artist_id ELSE NULL END) AS artist_id,
                MIN(artist) AS name,
                MAX(CASE WHEN cover_art_id IS NOT NULL AND cover_art_id != '' THEN cover_art_id ELSE NULL END) AS cover_art_id,
                COUNT(DISTINCT CASE
                    WHEN album_id IS NOT NULL AND album_id != '' THEN 'id:' || album_id
                    ELSE 'nm:' || LOWER(album)
                END) AS album_count,
                COUNT(*) AS track_count,
                COALESCE(SUM(duration_secs), 0) AS total_duration_secs,
                COALESCE(SUM(play_count), 0) AS play_count,
                COALESCE(SUM(CASE WHEN starred != 0 THEN 1 ELSE 0 END), 0) AS starred_count
             FROM tracks
             WHERE server_key = ?1 {where_q}
             GROUP BY LOWER(artist)"
        );

        let count_sql = format!("SELECT COUNT(*) FROM ({base_group})");
        let total: i64 = if q_trim.is_empty() {
            self.conn
                .query_row(&count_sql, params![server_key], |r| r.get(0))?
        } else {
            self.conn
                .query_row(&count_sql, params![server_key, like_pattern], |r| r.get(0))?
        };

        let page_sql = if q_trim.is_empty() {
            format!("{base_group} ORDER BY {order_clause} LIMIT ?2 OFFSET ?3")
        } else {
            format!("{base_group} ORDER BY {order_clause} LIMIT ?3 OFFSET ?4")
        };

        let mut stmt = self.conn.prepare(&page_sql)?;
        let map_row = |r: &rusqlite::Row<'_>| -> SqlResult<CatalogArtistSummary> {
            Ok(CatalogArtistSummary {
                artist_id: r.get(0)?,
                name: r.get(1)?,
                cover_art_id: r.get(2)?,
                album_count: r.get(3)?,
                track_count: r.get(4)?,
                total_duration_secs: r.get(5)?,
                play_count: r.get(6)?,
                starred_count: r.get(7)?,
            })
        };

        let items = if q_trim.is_empty() {
            stmt.query_map(params![server_key, limit as i64, offset as i64], map_row)?
                .collect::<SqlResult<Vec<_>>>()?
        } else {
            stmt.query_map(
                params![server_key, like_pattern, limit as i64, offset as i64],
                map_row,
            )?
            .collect::<SqlResult<Vec<_>>>()?
        };

        Ok(PagedArtists {
            total: total.max(0) as usize,
            offset,
            limit,
            items,
        })
    }

    pub fn get_album_tracks(
        &self,
        server_key: &str,
        album_id: Option<&str>,
        album_name: Option<&str>,
        artist_name: Option<&str>,
    ) -> SqlResult<Vec<CatalogTrackRecord>> {
        if let Some(aid) = album_id.map(str::trim).filter(|s| !s.is_empty()) {
            let sql = format!(
                "SELECT {TRACK_SELECT_COLS} FROM tracks
                 WHERE server_key = ?1 AND album_id = ?2
                 ORDER BY COALESCE(disc_number, 1) ASC, COALESCE(track_number, 999999) ASC, title COLLATE NOCASE ASC, id ASC"
            );
            let mut stmt = self.conn.prepare_cached(&sql)?;
            let rows = stmt
                .query_map(params![server_key, aid], row_to_track)?
                .collect::<SqlResult<Vec<_>>>()?;
            if !rows.is_empty() {
                return Ok(rows);
            }
        }

        let Some(alb) = album_name.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(Vec::new());
        };

        if let Some(art) = artist_name.map(str::trim).filter(|s| !s.is_empty()) {
            let sql = format!(
                "SELECT {TRACK_SELECT_COLS} FROM tracks
                 WHERE server_key = ?1 AND LOWER(album) = LOWER(?2) AND LOWER(artist) = LOWER(?3)
                 ORDER BY COALESCE(disc_number, 1) ASC, COALESCE(track_number, 999999) ASC, title COLLATE NOCASE ASC, id ASC"
            );
            let mut stmt = self.conn.prepare_cached(&sql)?;
            let rows = stmt
                .query_map(params![server_key, alb, art], row_to_track)?
                .collect::<SqlResult<Vec<_>>>()?;
            if !rows.is_empty() {
                return Ok(rows);
            }
        }

        let sql = format!(
            "SELECT {TRACK_SELECT_COLS} FROM tracks
             WHERE server_key = ?1 AND LOWER(album) = LOWER(?2)
             ORDER BY COALESCE(disc_number, 1) ASC, COALESCE(track_number, 999999) ASC, title COLLATE NOCASE ASC, id ASC"
        );
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let out = stmt
            .query_map(params![server_key, alb], row_to_track)?
            .collect();
        out
    }

    pub fn get_artist_tracks(
        &self,
        server_key: &str,
        artist_name: &str,
    ) -> SqlResult<Vec<CatalogTrackRecord>> {
        let trimmed = artist_name.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        let sql = format!(
            "SELECT {TRACK_SELECT_COLS} FROM tracks
             WHERE server_key = ?1 AND (LOWER(artist) = LOWER(?2) OR artist_id = ?2)
             ORDER BY COALESCE(year, 0) DESC, album COLLATE NOCASE ASC, COALESCE(disc_number, 1) ASC, COALESCE(track_number, 999999) ASC, title COLLATE NOCASE ASC, id ASC"
        );
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let out = stmt
            .query_map(params![server_key, trimmed], row_to_track)?
            .collect();
        out
    }

    pub fn get_tracks_by_ids(
        &self,
        server_key: &str,
        ids: &[String],
    ) -> SqlResult<Vec<CatalogTrackRecord>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }

        let mut by_id: HashMap<String, CatalogTrackRecord> = HashMap::with_capacity(ids.len());
        for chunk in ids.chunks(400) {
            let placeholders: String = (0..chunk.len())
                .map(|i| format!("?{}", i + 2))
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "SELECT {TRACK_SELECT_COLS} FROM tracks WHERE server_key = ?1 AND id IN ({placeholders})"
            );
            let mut values: Vec<SqlValue> = Vec::with_capacity(chunk.len() + 1);
            values.push(SqlValue::Text(server_key.to_string()));
            for id in chunk {
                values.push(SqlValue::Text(id.clone()));
            }
            let mut stmt = self.conn.prepare(&sql)?;
            let rows = stmt.query_map(params_from_iter(values), row_to_track)?;
            for row in rows {
                let rec = row?;
                by_id.insert(rec.id.clone(), rec);
            }
        }

        let mut out = Vec::with_capacity(by_id.len());
        for id in ids {
            if let Some(rec) = by_id.get(id) {
                out.push(rec.clone());
            }
        }
        Ok(out)
    }

    pub fn get_working_set_tracks(
        &self,
        server_key: &str,
        limit: usize,
    ) -> SqlResult<Vec<CatalogTrackRecord>> {
        let cap = if limit == 0 { 500 } else { limit } as i64;
        let sql = format!(
            "SELECT {TRACK_SELECT_COLS} FROM tracks
             WHERE server_key = ?1
             ORDER BY starred DESC, COALESCE(last_played_ms, 0) DESC, play_count DESC, COALESCE(added_at_ms, 0) DESC, id ASC
             LIMIT ?2"
        );
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let out = stmt
            .query_map(params![server_key, cap], row_to_track)?
            .collect();
        out
    }

    pub fn search_all(
        &self,
        server_key: &str,
        query: &str,
        limit: usize,
    ) -> SqlResult<SearchAllResult> {
        let lim = if limit == 0 { 25 } else { limit };
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(SearchAllResult::default());
        }

        let mut tracks: Vec<CatalogTrackRecord> = Vec::new();
        if let Some(fts_query) = build_fts5_prefix_query(trimmed) {
            let sql = format!(
                "SELECT t.id, t.title, t.artist, t.artist_id, t.album, t.album_id,
                        t.track_number, t.disc_number, t.cover_art_id, t.genre, t.year,
                        t.bpm, t.duration_secs, t.play_count, t.user_rating, t.suffix,
                        t.starred, t.camelot_key, t.language, t.bit_depth, t.sampling_rate,
                        t.added_at_ms, t.last_played_ms, t.lyrics_text, t.raw_json
                 FROM tracks_fts f
                 JOIN tracks t ON t.server_key = f.server_key AND t.id = f.track_id
                 WHERE f.server_key = ?1 AND tracks_fts MATCH ?2
                 ORDER BY bm25(tracks_fts) ASC, t.play_count DESC, t.id ASC
                 LIMIT ?3"
            );
            if let Ok(mut stmt) = self.conn.prepare(&sql) {
                if let Ok(rows) = stmt.query_map(
                    params![server_key, fts_query, lim as i64],
                    row_to_track,
                ) {
                    for r in rows.flatten() {
                        tracks.push(r);
                    }
                }
            }
        }

        // Substring fallback when FTS5 yields fewer results (e.g., punctuation/mid-word queries)
        if tracks.is_empty() {
            let like = format!("%{}%", trimmed.to_lowercase());
            let sql = format!(
                "SELECT {TRACK_SELECT_COLS} FROM tracks
                 WHERE server_key = ?1
                   AND (LOWER(title) LIKE ?2 OR LOWER(artist) LIKE ?2 OR LOWER(album) LIKE ?2 OR LOWER(COALESCE(genre, '')) LIKE ?2)
                 ORDER BY play_count DESC, title COLLATE NOCASE ASC, id ASC
                 LIMIT ?3"
            );
            let mut stmt = self.conn.prepare_cached(&sql)?;
            tracks = stmt
                .query_map(params![server_key, like, lim as i64], row_to_track)?
                .collect::<SqlResult<Vec<_>>>()?;
        }

        let albums = self.query_albums_page(server_key, trimmed, None, 0, lim)?.items;
        let artists = self.query_artists_page(server_key, trimmed, None, 0, lim)?.items;

        Ok(SearchAllResult {
            tracks,
            albums,
            artists,
        })
    }

    pub fn eval_smart_playlist(
        &self,
        server_key: &str,
        rules_json: &str,
        match_all: bool,
        limit: usize,
    ) -> SqlResult<Vec<CatalogTrackRecord>> {
        let root = match parse_smart_rules_json(rules_json, match_all) {
            Some(node) => node,
            None => return Ok(Vec::new()),
        };
        let now_ms = current_time_ms();
        let all = self.load_all_for_server(server_key)?;
        let mut matched: Vec<CatalogTrackRecord> = all
            .into_iter()
            .filter(|t| eval_rule_node(t, &root, now_ms))
            .collect();
        if limit > 0 && matched.len() > limit {
            matched.truncate(limit);
        }
        Ok(matched)
    }

    pub fn eval_smart_playlist_node(
        &self,
        server_key: &str,
        root: &SmartRuleNode,
        now_ms: Option<i64>,
        limit: usize,
    ) -> SqlResult<Vec<CatalogTrackRecord>> {
        let now = now_ms.unwrap_or_else(current_time_ms);
        let all = self.load_all_for_server(server_key)?;
        let mut matched: Vec<CatalogTrackRecord> = all
            .into_iter()
            .filter(|t| eval_rule_node(t, root, now))
            .collect();
        if limit > 0 && matched.len() > limit {
            matched.truncate(limit);
        }
        Ok(matched)
    }

    pub fn record_play(&self, server_key: &str, entry: &PlayHistoryEntry) -> SqlResult<()> {
        self.conn.execute(
            "INSERT INTO play_history (
                server_key, track_id, title, artist, album, genre,
                played_at_ms, duration_secs, completed
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                server_key,
                entry.track_id,
                entry.title,
                entry.artist,
                entry.album,
                entry.genre,
                entry.played_at_ms,
                entry.duration_secs,
                if entry.completed { 1 } else { 0 },
            ],
        )?;
        let _ = self.conn.execute(
            "UPDATE tracks
             SET play_count = play_count + 1,
                 last_played_ms = MAX(COALESCE(last_played_ms, 0), ?3)
             WHERE server_key = ?1 AND id = ?2",
            params![server_key, entry.track_id, entry.played_at_ms],
        );
        Ok(())
    }

    pub fn compute_lookback_stats(
        &self,
        server_key: &str,
        since_ms: i64,
        until_ms: i64,
        top_limit: usize,
    ) -> SqlResult<LookbackStatsSummary> {
        let lim = top_limit.max(1) as i64;
        let (total_plays, completed_plays, total_listening_secs, unique_tracks, unique_artists): (
            i64,
            i64,
            i64,
            i64,
            i64,
        ) = self.conn.query_row(
            "SELECT
                COUNT(*),
                COALESCE(SUM(CASE WHEN completed != 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(duration_secs), 0),
                COUNT(DISTINCT track_id),
                COUNT(DISTINCT artist)
             FROM play_history
             WHERE server_key = ?1 AND played_at_ms >= ?2 AND played_at_ms <= ?3",
            params![server_key, since_ms, until_ms],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )?;

        let top_tracks = self.query_ranked(
            "SELECT track_id, title || ' — ' || artist, COUNT(*) AS cnt, COALESCE(SUM(duration_secs), 0)
             FROM play_history
             WHERE server_key = ?1 AND played_at_ms >= ?2 AND played_at_ms <= ?3
             GROUP BY track_id
             ORDER BY cnt DESC, SUM(duration_secs) DESC
             LIMIT ?4",
            server_key,
            since_ms,
            until_ms,
            lim,
        )?;

        let top_artists = self.query_ranked(
            "SELECT artist, artist, COUNT(*) AS cnt, COALESCE(SUM(duration_secs), 0)
             FROM play_history
             WHERE server_key = ?1 AND played_at_ms >= ?2 AND played_at_ms <= ?3
             GROUP BY artist
             ORDER BY cnt DESC, SUM(duration_secs) DESC
             LIMIT ?4",
            server_key,
            since_ms,
            until_ms,
            lim,
        )?;

        let top_genres = self.query_ranked(
            "SELECT COALESCE(genre, 'Unknown'), COALESCE(genre, 'Unknown'), COUNT(*) AS cnt, COALESCE(SUM(duration_secs), 0)
             FROM play_history
             WHERE server_key = ?1 AND played_at_ms >= ?2 AND played_at_ms <= ?3
             GROUP BY COALESCE(genre, 'Unknown')
             ORDER BY cnt DESC, SUM(duration_secs) DESC
             LIMIT ?4",
            server_key,
            since_ms,
            until_ms,
            lim,
        )?;

        Ok(LookbackStatsSummary {
            total_plays,
            completed_plays,
            total_listening_secs,
            unique_tracks,
            unique_artists,
            top_tracks,
            top_artists,
            top_genres,
        })
    }

    pub fn upsert_myxer_analysis(
        &self,
        server_key: &str,
        track_id: &str,
        analysis_json: &str,
    ) -> SqlResult<()> {
        let now_ms = current_time_ms();
        self.conn.execute(
            "INSERT INTO myxer_analysis (server_key, track_id, analysis_json, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(server_key, track_id) DO UPDATE SET
                analysis_json = excluded.analysis_json,
                updated_at_ms = excluded.updated_at_ms",
            params![server_key, track_id, analysis_json, now_ms],
        )?;
        Ok(())
    }

    pub fn get_myxer_analysis(
        &self,
        server_key: &str,
        track_id: &str,
    ) -> SqlResult<Option<String>> {
        self.conn
            .query_row(
                "SELECT analysis_json FROM myxer_analysis WHERE server_key = ?1 AND track_id = ?2",
                params![server_key, track_id],
                |r| r.get(0),
            )
            .optional()
    }

    fn query_ranked(
        &self,
        sql: &str,
        server_key: &str,
        since_ms: i64,
        until_ms: i64,
        lim: i64,
    ) -> SqlResult<Vec<RankedCountItem>> {
        let mut stmt = self.conn.prepare(sql)?;
        let rows = stmt.query_map(params![server_key, since_ms, until_ms, lim], |r| {
            Ok(RankedCountItem {
                key: r.get(0)?,
                label: r.get(1)?,
                count: r.get(2)?,
                total_secs: r.get(3)?,
            })
        })?;
        rows.collect()
    }
}

fn is_lossless_suffix(suffix: Option<&str>) -> bool {
    let s = suffix.unwrap_or("").trim().to_ascii_lowercase();
    LOSSLESS_SUFFIXES.contains(&s.as_str())
}

fn track_to_raw_json_value(t: &CatalogTrackRecord) -> serde_json::Value {
    t.raw_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
        .unwrap_or_else(|| serde_json::to_value(t).unwrap_or(serde_json::Value::Null))
}

fn parse_sort_shorthand(sort: Option<&str>) -> (Option<String>, Option<String>) {
    let Some(raw) = sort.map(str::trim).filter(|s| !s.is_empty()) else {
        return (None, None);
    };
    if let Some(field) = raw.strip_suffix("_desc") {
        (Some(field.to_string()), Some("desc".to_string()))
    } else if let Some(field) = raw.strip_suffix("_asc") {
        (Some(field.to_string()), Some("asc".to_string()))
    } else if let Some((field, dir)) = raw.split_once(':') {
        (Some(field.to_string()), Some(dir.to_string()))
    } else {
        match raw {
            "recent" | "plays" | "rating" | "lastPlayed" => {
                (Some(raw.to_string()), Some("desc".to_string()))
            }
            _ => (Some(raw.to_string()), Some("asc".to_string())),
        }
    }
}

fn build_fts5_prefix_query(raw: &str) -> Option<String> {
    let tokens: Vec<String> = raw
        .split_whitespace()
        .map(|tok| {
            tok.chars()
                .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '\'')
                .collect::<String>()
        })
        .filter(|s| !s.is_empty())
        .map(|s| format!("\"{}\"*", s.replace('"', "")))
        .collect();
    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" AND "))
    }
}

fn parse_smart_rules_json(rules_json: &str, match_all: bool) -> Option<SmartRuleNode> {
    let trimmed = rules_json.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(node) = serde_json::from_str::<SmartRuleNode>(trimmed) {
        return Some(node);
    }
    if let Ok(nodes) = serde_json::from_str::<Vec<SmartRuleNode>>(trimmed) {
        return Some(SmartRuleNode::Group {
            combinator: if match_all { "and" } else { "or" }.to_string(),
            rules: nodes,
        });
    }
    if let Ok(flat) = serde_json::from_str::<Vec<FlatSmartRule>>(trimmed) {
        let rules = flat
            .into_iter()
            .map(|r| SmartRuleNode::Rule {
                field: r.field,
                op: r.op,
                value: r.value,
                value_max: r.value_max,
            })
            .collect();
        return Some(SmartRuleNode::Group {
            combinator: if match_all { "and" } else { "or" }.to_string(),
            rules,
        });
    }
    if let Ok(single) = serde_json::from_str::<FlatSmartRule>(trimmed) {
        return Some(SmartRuleNode::Rule {
            field: single.field,
            op: single.op,
            value: single.value,
            value_max: single.value_max,
        });
    }
    None
}

#[derive(Default)]
struct ParsedPowerQuery {
    free_text: String,
    bpm_range: Option<(Option<f64>, Option<f64>)>,
    plays_range: Option<(Option<i64>, Option<i64>)>,
    key: Option<String>,
    lang: Option<String>,
    codec: Option<String>,
    added_max_days: Option<i64>,
    excluded_artists: Vec<String>,
    lyrics_phrases: Vec<String>,
}

fn parse_power_query(raw: &str) -> ParsedPowerQuery {
    let mut out = ParsedPowerQuery::default();
    let mut free_tokens = Vec::new();

    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    for ch in raw.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            c if c.is_whitespace() && !in_quotes => {
                if !cur.is_empty() {
                    tokens.push(std::mem::take(&mut cur));
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }

    for tok in tokens {
        if let Some((k, v)) = tok.split_once(':') {
            let key = k.to_ascii_lowercase();
            let val = v.trim();
            match key.as_str() {
                "bpm" => {
                    if let Some((lo, hi)) = val.split_once("..") {
                        out.bpm_range = Some((lo.parse().ok(), hi.parse().ok()));
                    } else if let Some(rest) = val.strip_prefix(">=") {
                        out.bpm_range = Some((rest.parse().ok(), None));
                    } else if let Some(rest) = val.strip_prefix('>') {
                        out.bpm_range = Some((rest.parse::<f64>().ok().map(|x| x + 0.001), None));
                    } else if let Some(rest) = val.strip_prefix("<=") {
                        out.bpm_range = Some((None, rest.parse().ok()));
                    } else if let Some(rest) = val.strip_prefix('<') {
                        out.bpm_range = Some((None, rest.parse::<f64>().ok().map(|x| x - 0.001)));
                    } else if let Ok(exact) = val.parse::<f64>() {
                        out.bpm_range = Some((Some(exact - 0.5), Some(exact + 0.5)));
                    }
                }
                "plays" => {
                    if let Some((lo, hi)) = val.split_once("..") {
                        out.plays_range = Some((lo.parse().ok(), hi.parse().ok()));
                    } else if let Some(rest) = val.strip_prefix(">=") {
                        out.plays_range = Some((rest.parse().ok(), None));
                    } else if let Some(rest) = val.strip_prefix('>') {
                        out.plays_range =
                            Some((rest.parse::<i64>().ok().map(|x| x.saturating_add(1)), None));
                    } else if let Some(rest) = val.strip_prefix("<=") {
                        out.plays_range = Some((None, rest.parse().ok()));
                    } else if let Some(rest) = val.strip_prefix('<') {
                        out.plays_range =
                            Some((None, rest.parse::<i64>().ok().map(|x| x.saturating_sub(1))));
                    } else if let Ok(exact) = val.parse::<i64>() {
                        out.plays_range = Some((Some(exact), Some(exact)));
                    }
                }
                "key" if !val.is_empty() => out.key = Some(val.to_ascii_uppercase()),
                "lang" if !val.is_empty() => out.lang = Some(val.to_ascii_lowercase()),
                "codec" if !val.is_empty() => out.codec = Some(val.to_ascii_lowercase()),
                "added" => {
                    let clean = val.trim_start_matches('<').trim_end_matches('d');
                    if let Ok(days) = clean.parse::<i64>() {
                        out.added_max_days = Some(days);
                    }
                }
                "-artist" if !val.is_empty() => {
                    out.excluded_artists.push(val.to_ascii_lowercase())
                }
                "lyrics" if !val.is_empty() => out.lyrics_phrases.push(val.to_ascii_lowercase()),
                _ => free_tokens.push(tok),
            }
        } else {
            free_tokens.push(tok);
        }
    }

    out.free_text = free_tokens.join(" ").trim().to_ascii_lowercase();
    out
}

fn matches_power_tokens(t: &CatalogTrackRecord, q: &ParsedPowerQuery, now_ms: i64) -> bool {
    if let Some((min_bpm, max_bpm)) = q.bpm_range {
        let Some(bpm) = t.bpm else { return false };
        if let Some(lo) = min_bpm {
            if bpm < lo {
                return false;
            }
        }
        if let Some(hi) = max_bpm {
            if bpm > hi {
                return false;
            }
        }
    }
    if let Some((min_p, max_p)) = q.plays_range {
        if let Some(lo) = min_p {
            if t.play_count < lo {
                return false;
            }
        }
        if let Some(hi) = max_p {
            if t.play_count > hi {
                return false;
            }
        }
    }
    if let Some(ref key) = q.key {
        if !t
            .camelot_key
            .as_deref()
            .unwrap_or("")
            .eq_ignore_ascii_case(key)
        {
            return false;
        }
    }
    if let Some(ref lang) = q.lang {
        if !t
            .language
            .as_deref()
            .unwrap_or("")
            .eq_ignore_ascii_case(lang)
        {
            return false;
        }
    }
    if let Some(ref codec) = q.codec {
        if !t
            .suffix
            .as_deref()
            .unwrap_or("")
            .eq_ignore_ascii_case(codec)
        {
            return false;
        }
    }
    if let Some(max_days) = q.added_max_days {
        let Some(added) = t.added_at_ms else {
            return false;
        };
        let cutoff = now_ms - max_days * 86_400_000;
        if added < cutoff {
            return false;
        }
    }
    if !q.excluded_artists.is_empty() {
        let artist_l = t.artist.to_ascii_lowercase();
        if q.excluded_artists.iter().any(|ex| artist_l.contains(ex)) {
            return false;
        }
    }
    if !q.lyrics_phrases.is_empty() {
        let lyr = t.lyrics_text.as_deref().unwrap_or("").to_ascii_lowercase();
        if !q.lyrics_phrases.iter().all(|p| lyr.contains(p)) {
            return false;
        }
    }
    true
}

/// Optimal string alignment (Damerau-Levenshtein) distance for typo-tolerant search.
pub fn damerau_levenshtein(a: &str, b: &str) -> usize {
    let av: Vec<char> = a.chars().collect();
    let bv: Vec<char> = b.chars().collect();
    let m = av.len();
    let n = bv.len();
    if m == 0 {
        return n;
    }
    if n == 0 {
        return m;
    }
    let mut dp = vec![vec![0usize; n + 1]; m + 1];
    for (i, row) in dp.iter_mut().enumerate().take(m + 1) {
        row[0] = i;
    }
    for (j, cell) in dp[0].iter_mut().enumerate().take(n + 1) {
        *cell = j;
    }
    for i in 1..=m {
        for j in 1..=n {
            let cost = if av[i - 1] == bv[j - 1] { 0 } else { 1 };
            let mut best = (dp[i - 1][j] + 1)
                .min(dp[i][j - 1] + 1)
                .min(dp[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && av[i - 1] == bv[j - 2] && av[i - 2] == bv[j - 1] {
                best = best.min(dp[i - 2][j - 2] + 1);
            }
            dp[i][j] = best;
        }
    }
    dp[m][n]
}

fn fuzzy_track_score(t: &CatalogTrackRecord, query: &str) -> f64 {
    let title = t.title.to_ascii_lowercase();
    let artist = t.artist.to_ascii_lowercase();
    let album = t.album.to_ascii_lowercase();
    if title == query {
        return 100.0;
    }
    if title.starts_with(query) {
        return 85.0;
    }
    if title.contains(query) {
        return 70.0;
    }
    if artist.contains(query) {
        return 60.0;
    }
    if album.contains(query) {
        return 50.0;
    }
    let query_chars = query.chars().count();
    if query_chars >= 3 {
        let max_dist = if query_chars >= 6 { 2 } else { 1 };
        for word in title
            .split_whitespace()
            .chain(artist.split_whitespace())
            .chain(album.split_whitespace())
        {
            if word.chars().count().abs_diff(query_chars) <= max_dist
                && damerau_levenshtein(word, query) <= max_dist
            {
                return 35.0;
            }
        }
    }
    0.0
}

fn eval_rule_node(t: &CatalogTrackRecord, node: &SmartRuleNode, now_ms: i64) -> bool {
    match node {
        SmartRuleNode::Group { combinator, rules } => {
            if rules.is_empty() {
                return true;
            }
            if combinator.eq_ignore_ascii_case("or") {
                rules.iter().any(|r| eval_rule_node(t, r, now_ms))
            } else {
                rules.iter().all(|r| eval_rule_node(t, r, now_ms))
            }
        }
        SmartRuleNode::Rule {
            field,
            op,
            value,
            value_max,
        } => {
            let f = field.to_ascii_lowercase();
            let o = op.to_ascii_lowercase();
            match f.as_str() {
                "title" | "artist" | "album" | "genre" | "codec" | "suffix" | "camelotkey"
                | "key" | "language" | "lyrics" => {
                    let lhs = match f.as_str() {
                        "title" => t.title.as_str(),
                        "artist" => t.artist.as_str(),
                        "album" => t.album.as_str(),
                        "genre" => t.genre.as_deref().unwrap_or(""),
                        "codec" | "suffix" => t.suffix.as_deref().unwrap_or(""),
                        "camelotkey" | "key" => t.camelot_key.as_deref().unwrap_or(""),
                        "language" => t.language.as_deref().unwrap_or(""),
                        "lyrics" => t.lyrics_text.as_deref().unwrap_or(""),
                        _ => "",
                    }
                    .to_ascii_lowercase();
                    let rhs = value.as_str().unwrap_or("").to_ascii_lowercase();
                    match o.as_str() {
                        "eq" | "is" | "equals" => lhs == rhs,
                        "neq" | "isnot" | "is_not" | "not_equals" => lhs != rhs,
                        "contains" => lhs.contains(&rhs),
                        "not_contains" | "notcontains" => !lhs.contains(&rhs),
                        "starts_with" | "startswith" => lhs.starts_with(&rhs),
                        "ends_with" | "endswith" => lhs.ends_with(&rhs),
                        _ => false,
                    }
                }
                "bpm" | "year" | "duration" | "durationsecs" | "plays" | "playcount"
                | "rating" | "userrating" | "bitdepth" | "samplingrate" => {
                    let lhs_opt: Option<f64> = match f.as_str() {
                        "bpm" => t.bpm,
                        "year" => t.year.map(|v| v as f64),
                        "duration" | "durationsecs" => Some(t.duration_secs as f64),
                        "plays" | "playcount" => Some(t.play_count as f64),
                        "rating" | "userrating" => Some(t.user_rating as f64),
                        "bitdepth" => t.bit_depth.map(|v| v as f64),
                        "samplingrate" => t.sampling_rate.map(|v| v as f64),
                        _ => None,
                    };
                    let Some(lhs) = lhs_opt else { return false };
                    let rhs = value
                        .as_f64()
                        .or_else(|| value.as_str().and_then(|s| s.parse::<f64>().ok()));
                    let Some(rhs) = rhs else { return false };
                    match o.as_str() {
                        "eq" | "is" | "equals" => (lhs - rhs).abs() < 1e-6,
                        "neq" | "isnot" | "is_not" => (lhs - rhs).abs() >= 1e-6,
                        "gt" => lhs > rhs,
                        "gte" => lhs >= rhs,
                        "lt" => lhs < rhs,
                        "lte" => lhs <= rhs,
                        "between" => {
                            let hi = value_max
                                .as_ref()
                                .and_then(|v| {
                                    v.as_f64()
                                        .or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok()))
                                })
                                .unwrap_or(rhs);
                            lhs >= rhs && lhs <= hi
                        }
                        _ => false,
                    }
                }
                "starred" => {
                    let expected = value
                        .as_bool()
                        .unwrap_or_else(|| value.as_str().map(|s| s == "true").unwrap_or(true));
                    match o.as_str() {
                        "eq" | "is" => t.starred == expected,
                        "neq" | "isnot" | "is_not" => t.starred != expected,
                        _ => false,
                    }
                }
                "lossless" => {
                    let is_ll = is_lossless_suffix(t.suffix.as_deref());
                    let expected = value.as_bool().unwrap_or(true);
                    match o.as_str() {
                        "eq" | "is" => is_ll == expected,
                        "neq" | "isnot" | "is_not" => is_ll != expected,
                        _ => false,
                    }
                }
                "addeddays" | "added_days" | "lastplayeddays" | "last_played_days" => {
                    let ts_opt = if f.starts_with("added") {
                        t.added_at_ms
                    } else {
                        t.last_played_ms
                    };
                    let Some(ts) = ts_opt else { return false };
                    let days_ago = ((now_ms - ts).max(0) as f64) / 86_400_000.0;
                    let Some(rhs) = value.as_f64() else {
                        return false;
                    };
                    match o.as_str() {
                        "lt" | "within" => days_ago <= rhs,
                        "gt" | "older_than" => days_ago >= rhs,
                        _ => false,
                    }
                }
                _ => false,
            }
        }
    }
}

fn current_time_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_tracks() -> Vec<CatalogTrackRecord> {
        vec![
            CatalogTrackRecord {
                id: "t1".into(),
                title: "Midnight City".into(),
                artist: "M83".into(),
                artist_id: Some("ar-m83".into()),
                album: "Hurry Up, We're Dreaming".into(),
                album_id: Some("al-hurry".into()),
                track_number: Some(2),
                disc_number: Some(1),
                cover_art_id: Some("cov-1".into()),
                genre: Some("Synthwave".into()),
                year: Some(2011),
                bpm: Some(105.0),
                duration_secs: 243,
                play_count: 18,
                user_rating: 5,
                suffix: Some("flac".into()),
                starred: true,
                camelot_key: Some("8A".into()),
                language: Some("en".into()),
                added_at_ms: Some(1_700_000_100_000),
                last_played_ms: Some(1_700_000_500_000),
                lyrics_text: Some("waiting in a car waiting for a ride in the dark".into()),
                raw_json: Some(r#"{"id":"t1","title":"Midnight City","customFlag":true}"#.into()),
                ..Default::default()
            },
            CatalogTrackRecord {
                id: "t2".into(),
                title: "Yoru ni Kakeru".into(),
                artist: "YOASOBI".into(),
                artist_id: Some("ar-yoasobi".into()),
                album: "THE BOOK".into(),
                album_id: Some("al-book".into()),
                track_number: Some(1),
                disc_number: Some(1),
                cover_art_id: Some("cov-2".into()),
                genre: Some("J-Pop".into()),
                year: Some(2020),
                bpm: Some(130.0),
                duration_secs: 261,
                play_count: 3,
                user_rating: 4,
                suffix: Some("opus".into()),
                starred: false,
                camelot_key: Some("10B".into()),
                language: Some("ja".into()),
                added_at_ms: Some(1_700_000_200_000),
                raw_json: Some(r#"{"id":"t2","title":"Yoru ni Kakeru"}"#.into()),
                ..Default::default()
            },
            CatalogTrackRecord {
                id: "t3".into(),
                title: "Intro".into(),
                artist: "M83".into(),
                artist_id: Some("ar-m83".into()),
                album: "Hurry Up, We're Dreaming".into(),
                album_id: Some("al-hurry".into()),
                track_number: Some(1),
                disc_number: Some(1),
                cover_art_id: Some("cov-1".into()),
                genre: Some("Synthwave".into()),
                year: Some(2011),
                bpm: Some(98.0),
                duration_secs: 322,
                play_count: 7,
                user_rating: 5,
                suffix: Some("flac".into()),
                starred: false,
                added_at_ms: Some(1_700_000_050_000),
                ..Default::default()
            },
        ]
    }

    #[test]
    fn counts_paging_albums_artists_and_raw_json_roundtrip() {
        let mut db = CatalogDb::open_in_memory().unwrap();
        let n = db.upsert_tracks("srv1", &sample_tracks(), true).unwrap();
        assert_eq!(n, 3);

        let counts = db.get_catalog_counts("srv1").unwrap();
        assert_eq!(counts.total_tracks, 3);
        assert_eq!(counts.total_albums, 2);
        assert_eq!(counts.total_artists, 2);
        assert_eq!(counts.starred_count, 1);
        assert_eq!(counts.lossless_count, 2);
        assert_eq!(counts.top_genres[0], ("Synthwave".into(), 2));

        let page = db
            .query_tracks_page("srv1", "", false, true, Some("Synthwave"), Some("title"), 0, 10)
            .unwrap();
        assert_eq!(page.total, 2);
        assert_eq!(page.items[0].id, "t3"); // Intro before Midnight City
        assert_eq!(page.items[1].id, "t1");
        assert_eq!(page.raw_tracks[1]["customFlag"], serde_json::json!(true));

        let albums = db.query_albums_page("srv1", "", Some("tracks_desc"), 0, 10).unwrap();
        assert_eq!(albums.total, 2);
        assert_eq!(albums.items[0].name, "Hurry Up, We're Dreaming");
        assert_eq!(albums.items[0].track_count, 2);

        let artists = db.query_artists_page("srv1", "", Some("tracks_desc"), 0, 10).unwrap();
        assert_eq!(artists.total, 2);
        assert_eq!(artists.items[0].name, "M83");
        assert_eq!(artists.items[0].track_count, 2);

        let alb_tracks = db
            .get_album_tracks("srv1", Some("al-hurry"), None, None)
            .unwrap();
        assert_eq!(alb_tracks.len(), 2);
        assert_eq!(alb_tracks[0].id, "t3"); // track_number 1
        assert_eq!(alb_tracks[1].id, "t1"); // track_number 2

        let art_tracks = db.get_artist_tracks("srv1", "m83").unwrap();
        assert_eq!(art_tracks.len(), 2);

        let by_ids = db
            .get_tracks_by_ids("srv1", &["t2".into(), "t1".into()])
            .unwrap();
        assert_eq!(by_ids.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), vec!["t2", "t1"]);

        let ws = db.get_working_set_tracks("srv1", 2).unwrap();
        assert_eq!(ws.len(), 2);
        assert_eq!(ws[0].id, "t1"); // starred + most recently played

        let corpus = db.export_flow_corpus("srv1").unwrap();
        assert_eq!(corpus.len(), 3);
    }

    #[test]
    fn fts5_search_all_and_power_search_fuzzy() {
        let mut db = CatalogDb::open_in_memory().unwrap();
        db.upsert_tracks("srv1", &sample_tracks(), true).unwrap();

        let search = db.search_all("srv1", "Midnight", 10).unwrap();
        assert_eq!(search.tracks.len(), 1);
        assert_eq!(search.tracks[0].id, "t1");

        let res = db
            .query_page(
                "srv1",
                &CatalogQueryRequest {
                    query: "bpm:100..115 key:8A codec:flac lyrics:\"waiting in a car\"".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(res.track_ids, vec!["t1"]);

        let fuzzy = db
            .query_tracks_page("srv1", "Midngiht", false, false, None, None, 0, 10)
            .unwrap();
        assert_eq!(fuzzy.track_ids, vec!["t1"]);
    }

    #[test]
    fn smart_playlist_lookback_and_myxer_analysis() {
        let mut db = CatalogDb::open_in_memory().unwrap();
        db.upsert_tracks("srv1", &sample_tracks(), true).unwrap();

        let rules_json = serde_json::json!([
            { "field": "bpm", "op": "between", "value": 120, "valueMax": 140 },
            { "field": "language", "op": "eq", "value": "ja" }
        ])
        .to_string();
        let matched = db.eval_smart_playlist("srv1", &rules_json, true, 50).unwrap();
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].id, "t2");

        db.record_play(
            "srv1",
            &PlayHistoryEntry {
                track_id: "t1".into(),
                title: "Midnight City".into(),
                artist: "M83".into(),
                album: "Hurry Up, We're Dreaming".into(),
                genre: Some("Synthwave".into()),
                played_at_ms: 1_700_000_000_000,
                duration_secs: 243,
                completed: true,
            },
        )
        .unwrap();
        let stats = db
            .compute_lookback_stats("srv1", 1_699_000_000_000, 1_701_000_000_000, 10)
            .unwrap();
        assert_eq!(stats.total_plays, 1);
        assert_eq!(stats.total_listening_secs, 243);
        assert_eq!(stats.top_artists[0].label, "M83");

        assert_eq!(db.get_myxer_analysis("srv1", "t1").unwrap(), None);
        db.upsert_myxer_analysis("srv1", "t1", r#"{"bpm":105.0,"abruptEnding":false}"#)
            .unwrap();
        assert_eq!(
            db.get_myxer_analysis("srv1", "t1").unwrap().as_deref(),
            Some(r#"{"bpm":105.0,"abruptEnding":false}"#)
        );
    }
}
