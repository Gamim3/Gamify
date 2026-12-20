mod common;

use common::{spawn_companion, MockNavidromeServer};
use emify_companion::user_playlists::{
    account_storage_path, dont_recommend_storage_path, DontRecommendEntry, DontRecommendResponse,
    SyncPlaylistsResponse, SyncedPlaylist, MAX_PLAYLISTS_PER_ACCOUNT,
};
use reqwest::{Client, StatusCode};
use serde_json::json;

fn make_playlist(id: &str, name: &str, updated_at: i64, deleted_at: Option<i64>) -> SyncedPlaylist {
    SyncedPlaylist {
        id: id.to_string(),
        name: name.to_string(),
        description: Some(format!("Desc for {name}")),
        track_ids: vec!["trk-1".to_string(), "trk-2".to_string()],
        tracks_snapshot: vec![
            json!({ "id": "trk-1", "title": "Neon Horizon", "artist": "M83", "album": "Midnight", "durationSecs": 210 }),
        ],
        origin: "local".to_string(),
        source_server_playlist_id: None,
        custom_cover_art: None,
        created_at: 1000,
        updated_at,
        deleted_at,
    }
}

#[tokio::test]
async fn playlists_sync_enforces_navidrome_auth() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();
    let url = format!("{}/api/v1/playlists/sync", comp.base_url);

    // Missing credentials -> 401
    let res = http.get(&url).send().await.unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    let res = http
        .put(&url)
        .json(&json!({ "playlists": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    // Wrong password -> 401
    let res = http
        .get(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "wrong-pass")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    // Valid credentials -> 200 empty initial list
    let res = http
        .get(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "secret")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body: SyncPlaylistsResponse = res.json().await.unwrap();
    assert_eq!(body.account, "alice");
    assert!(body.playlists.is_empty());
}

#[tokio::test]
async fn playlists_sync_isolates_user_a_from_user_b() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();
    let url = format!("{}/api/v1/playlists/sync", comp.base_url);

    // Alice saves her private playlist
    let alice_pl = make_playlist("lpl-alice-1", "Alice Late Night", 2000, None);
    let res = http
        .put(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "secret")
        .json(&json!({ "playlists": [alice_pl] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Verify per-account hashed file exists
    let alice_path = account_storage_path(&comp.data_dir, "alice");
    assert!(alice_path.exists(), "expected alice file at {}", alice_path.display());

    // Bob reads his playlists -> must NOT see Alice's playlist
    let res = http
        .get(&url)
        .header("X-Emify-User", "bob")
        .header("X-Emify-Pass", "bobpass")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let bob_body: SyncPlaylistsResponse = res.json().await.unwrap();
    assert_eq!(bob_body.account, "bob");
    assert!(bob_body.playlists.is_empty());

    // Bob writes a playlist with the SAME id — must not clobber Alice's file
    let bob_pl = make_playlist("lpl-alice-1", "Bob Gym Mix", 9999, None);
    let res = http
        .put(&url)
        .header("X-Emify-User", "bob")
        .header("X-Emify-Pass", "bobpass")
        .json(&json!({ "playlists": [bob_pl] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Alice still sees ONLY her own playlist unchanged
    let res = http
        .get(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "secret")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let alice_body: SyncPlaylistsResponse = res.json().await.unwrap();
    assert_eq!(alice_body.playlists.len(), 1);
    assert_eq!(alice_body.playlists[0].name, "Alice Late Night");

    let bob_path = account_storage_path(&comp.data_dir, "bob");
    assert!(bob_path.exists());
    assert_ne!(alice_path, bob_path);
}

#[tokio::test]
async fn playlists_sync_merges_lww_and_honors_deletion_tombstones() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();
    let url = format!("{}/api/v1/playlists/sync", comp.base_url);

    // Device 1 pushes initial playlists A and B
    let pl_a_v1 = make_playlist("lpl-a", "Focus v1", 2000, None);
    let pl_b_v1 = make_playlist("lpl-b", "To Be Deleted", 2000, None);
    let res = http
        .put(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "secret")
        .json(&json!({ "playlists": [pl_a_v1, pl_b_v1] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Device 2 updates A (newer updatedAt), deletes B (tombstone), and adds C (imported_server)
    let pl_a_v2 = make_playlist("lpl-a", "Focus v2 (Renamed)", 3000, None);
    let pl_b_deleted = make_playlist("lpl-b", "To Be Deleted", 3100, Some(3100));
    let mut pl_c = make_playlist("lpl-c", "Imported Server Mix", 3200, None);
    pl_c.origin = "imported_server".to_string();
    pl_c.source_server_playlist_id = Some("srv-pl-99".to_string());

    let res = http
        .put(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "secret")
        .json(&json!({ "playlists": [pl_a_v2, pl_b_deleted, pl_c] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Device 1 comes back online and pushes stale A (2500) and stale non-deleted B (2500)
    let pl_a_stale = make_playlist("lpl-a", "Stale Device 1 Rename", 2500, None);
    let pl_b_stale = make_playlist("lpl-b", "Stale Non-Deleted B", 2500, None);
    let res = http
        .put(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "secret")
        .json(&json!({ "playlists": [pl_a_stale, pl_b_stale] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    let merged: SyncPlaylistsResponse = res.json().await.unwrap();
    assert_eq!(merged.playlists.len(), 3);
    assert!(merged.updated_at > 0);

    let by_id: std::collections::HashMap<_, _> = merged
        .playlists
        .into_iter()
        .map(|p| (p.id.clone(), p))
        .collect();

    assert_eq!(by_id["lpl-a"].name, "Focus v2 (Renamed)");
    assert_eq!(by_id["lpl-a"].updated_at, 3000);
    assert_eq!(by_id["lpl-b"].deleted_at, Some(3100));
    assert_eq!(by_id["lpl-c"].origin, "imported_server");
    assert_eq!(
        by_id["lpl-c"].source_server_playlist_id.as_deref(),
        Some("srv-pl-99")
    );
}

#[tokio::test]
async fn playlists_sync_rejects_excessive_playlist_count() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();
    let url = format!("{}/api/v1/playlists/sync", comp.base_url);

    let too_many: Vec<SyncedPlaylist> = (0..=MAX_PLAYLISTS_PER_ACCOUNT)
        .map(|i| make_playlist(&format!("lpl-{i}"), &format!("PL {i}"), 1000 + i as i64, None))
        .collect();

    let res = http
        .put(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "secret")
        .json(&json!({ "playlists": too_many }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn dont_recommend_enforces_navidrome_auth() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();
    let url = format!("{}/api/v1/preferences/dont-recommend", comp.base_url);

    // Missing credentials -> 401
    let res = http.get(&url).send().await.unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    let res = http
        .put(&url)
        .json(&json!({ "entries": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    // Wrong password -> 401
    let res = http
        .get(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "wrong-pass")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    // Valid credentials -> 200 empty initial list
    let res = http
        .get(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "secret")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body: DontRecommendResponse = res.json().await.unwrap();
    assert!(body.entries.is_empty());
    assert_eq!(body.updated_at, 0);
}

#[tokio::test]
async fn dont_recommend_isolates_alice_from_bob() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();
    let url = format!("{}/api/v1/preferences/dont-recommend", comp.base_url);

    let alice_entry = DontRecommendEntry {
        kind: "artist".to_string(),
        key: "artist-1".to_string(),
        active: true,
        updated_at: 2000,
    };

    let res = http
        .put(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "secret")
        .json(&json!({ "entries": [alice_entry] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    let alice_path = dont_recommend_storage_path(&comp.data_dir, "alice");
    assert!(alice_path.exists(), "expected alice prefs file at {}", alice_path.display());

    // Bob must not see Alice's bans
    let res = http
        .get(&url)
        .header("X-Emify-User", "bob")
        .header("X-Emify-Pass", "bobpass")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let bob_body: DontRecommendResponse = res.json().await.unwrap();
    assert!(bob_body.entries.is_empty());

    // Bob writes his own entry with the same (kind, key) -> must not clobber Alice
    let bob_entry = DontRecommendEntry {
        kind: "artist".to_string(),
        key: "artist-1".to_string(),
        active: false,
        updated_at: 9999,
    };
    let res = http
        .put(&url)
        .header("X-Emify-User", "bob")
        .header("X-Emify-Pass", "bobpass")
        .json(&json!({ "entries": [bob_entry] }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    let res = http
        .get(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "secret")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let alice_body: DontRecommendResponse = res.json().await.unwrap();
    assert_eq!(alice_body.entries.len(), 1);
    assert!(alice_body.entries[0].active);
    assert_eq!(alice_body.entries[0].updated_at, 2000);

    let bob_path = dont_recommend_storage_path(&comp.data_dir, "bob");
    assert!(bob_path.exists());
    assert_ne!(alice_path, bob_path);
}

#[tokio::test]
async fn dont_recommend_merges_cross_device_ban_and_unban_by_updated_at() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();
    let url = format!("{}/api/v1/preferences/dont-recommend", comp.base_url);

    // Device 1 bans a track and an album at t=1000
    let res = http
        .put(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "secret")
        .json(&json!({
            "entries": [
                { "kind": "track", "key": "trk-99", "active": true, "updatedAt": 1000 },
                { "kind": "album", "key": "alb-42", "active": true, "updatedAt": 1000 }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Device 2 un-bans trk-99 at t=2000 and bans an artist at t=2100
    let res = http
        .put(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "secret")
        .json(&json!({
            "entries": [
                { "kind": "track", "key": "trk-99", "active": false, "updatedAt": 2000 },
                { "kind": "artist", "key": "art-7", "active": true, "updatedAt": 2100 }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Device 1 comes back online and pushes stale ban for trk-99 (t=1500) -> must NOT resurrect ban
    // and pushes newer un-ban for alb-42 (t=2500) -> must win
    let res = http
        .put(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "secret")
        .json(&json!({
            "entries": [
                { "kind": "track", "key": "trk-99", "active": true, "updatedAt": 1500 },
                { "kind": "album", "key": "alb-42", "active": false, "updatedAt": 2500 }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    let merged: DontRecommendResponse = res.json().await.unwrap();
    assert_eq!(merged.entries.len(), 3);
    assert!(merged.updated_at >= 2500);

    let by_key: std::collections::HashMap<(String, String), DontRecommendEntry> = merged
        .entries
        .into_iter()
        .map(|e| ((e.kind.clone(), e.key.clone()), e))
        .collect();

    assert!(!by_key[&("track".into(), "trk-99".into())].active);
    assert_eq!(by_key[&("track".into(), "trk-99".into())].updated_at, 2000);
    assert!(!by_key[&("album".into(), "alb-42".into())].active);
    assert_eq!(by_key[&("album".into(), "alb-42".into())].updated_at, 2500);
    assert!(by_key[&("artist".into(), "art-7".into())].active);
    assert_eq!(by_key[&("artist".into(), "art-7".into())].updated_at, 2100);
}

#[tokio::test]
async fn playlists_sync_sanitizes_custom_cover_art_and_strips_unsafe_values() {
    let nav = MockNavidromeServer::start().await;
    let comp = spawn_companion(nav.url.clone(), None).await;
    let http = Client::new();
    let url = format!("{}/api/v1/playlists/sync", comp.base_url);

    let oversized_png = format!("data:image/png;base64,{}", "A".repeat(370_000));
    let valid_webp = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
    let valid_https = "https://cdn.example.com/covers/mix-01.jpg";

    let resp = http
        .put(&url)
        .header("X-Emify-User", "alice")
        .header("X-Emify-Pass", "secret")
        .json(&json!({
            "playlists": [
                {
                    "id": "pl-svg",
                    "name": "SVG Attack",
                    "customCoverArt": "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+",
                    "updatedAt": 1000
                },
                {
                    "id": "pl-js",
                    "name": "JS Attack",
                    "customCoverArt": "javascript:alert(1)",
                    "updatedAt": 1000
                },
                {
                    "id": "pl-oversized",
                    "name": "Oversized Blob",
                    "customCoverArt": oversized_png,
                    "updatedAt": 1000
                },
                {
                    "id": "pl-valid-webp",
                    "name": "Valid WebP",
                    "customCoverArt": valid_webp,
                    "updatedAt": 1000
                },
                {
                    "id": "pl-valid-https",
                    "name": "Valid HTTPS",
                    "customCoverArt": valid_https,
                    "updatedAt": 1000
                }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let synced: SyncPlaylistsResponse = resp.json().await.unwrap();
    let by_id: std::collections::HashMap<String, Option<String>> = synced
        .playlists
        .into_iter()
        .map(|p| (p.id, p.custom_cover_art))
        .collect();

    assert_eq!(by_id["pl-svg"], None, "svg+xml data URI must be stripped");
    assert_eq!(by_id["pl-js"], None, "javascript: URI must be stripped");
    assert_eq!(
        by_id["pl-oversized"], None,
        "oversized base64 cover art must be stripped"
    );
    assert_eq!(by_id["pl-valid-webp"].as_deref(), Some(valid_webp));
    assert_eq!(by_id["pl-valid-https"].as_deref(), Some(valid_https));
}
