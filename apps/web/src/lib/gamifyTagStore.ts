import type { Album, Track } from "../types/music";

export const GAMIFY_TAG_STORE_KEY = "gamify_tag_overrides_v2";
const LEGACY_TAG_OVERRIDES_KEY = "gamify_tag_overrides_v1";

export interface GamifyTagOverride {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  genre?: string;
  genres?: string[];
  mood?: Track["mood"];
  moods?: string[];
  year?: number;
  bpm?: number;
  syncedToBackend: boolean;
  updatedAt: number;
}

interface GamifyTagStoreData {
  version: 2;
  byTrackId: Record<string, GamifyTagOverride>;
  byPath: Record<string, GamifyTagOverride>;
  byAlbumId: Record<string, GamifyTagOverride>;
  byReleaseKey: Record<string, GamifyTagOverride>;
}

const EMPTY_STORE: GamifyTagStoreData = {
  version: 2,
  byTrackId: {},
  byPath: {},
  byAlbumId: {},
  byReleaseKey: {},
};

let memoryCache: GamifyTagStoreData | null = null;

export function normalizeTagKeyText(value: string | undefined): string {
  return (value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\((feat|ft|deluxe|remaster|single|ep)[^)]*\)/gi, "")
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf]+/g, " ")
    .trim();
}

export function makeReleaseTagKey(artist: string | undefined, title: string | undefined): string {
  const a = normalizeTagKeyText(artist);
  const t = normalizeTagKeyText(title);
  return a && t ? `${a}::${t}` : "";
}

function sanitizeLoadedOverrides(
  map: Record<string, GamifyTagOverride> | undefined
): { cleaned: Record<string, GamifyTagOverride>; changed: boolean } {
  const cleaned: Record<string, GamifyTagOverride> = {};
  let changed = false;
  if (!map) return { cleaned, changed };
  for (const [k, ov] of Object.entries(map)) {
    if (!ov || typeof ov !== "object") {
      changed = true;
      continue;
    }
    if (ov.syncedToBackend && (ov.artist || ov.album || ov.albumArtist || ov.title)) {
      // Once written to disk, Navidrome's scanned tags are authoritative for artist/album/title;
      // keeping stale localStorage identity overrides masks real disk state in Tag Studio.
      const stripped: GamifyTagOverride = {
        ...ov,
        title: undefined,
        artist: undefined,
        album: undefined,
        albumArtist: undefined,
      };
      changed = true;
      const hasRemaining = Boolean(
        stripped.genre ||
          (stripped.genres && stripped.genres.length > 0) ||
          stripped.mood ||
          (stripped.moods && stripped.moods.length > 0) ||
          stripped.year ||
          stripped.bpm
      );
      if (hasRemaining) {
        cleaned[k] = stripped;
      }
    } else {
      cleaned[k] = ov;
    }
  }
  return { cleaned, changed };
}

function loadStore(): GamifyTagStoreData {
  if (memoryCache) return memoryCache;
  if (typeof localStorage === "undefined") {
    memoryCache = {
      version: 2,
      byTrackId: {},
      byPath: {},
      byAlbumId: {},
      byReleaseKey: {},
    };
    return memoryCache;
  }

  let data: GamifyTagStoreData = {
    version: 2,
    byTrackId: {},
    byPath: {},
    byAlbumId: {},
    byReleaseKey: {},
  };

  try {
    const raw = localStorage.getItem(GAMIFY_TAG_STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<GamifyTagStoreData>;
      if (parsed && parsed.version === 2) {
        const cTrack = sanitizeLoadedOverrides(parsed.byTrackId);
        const cPath = sanitizeLoadedOverrides(parsed.byPath);
        const cAlbum = sanitizeLoadedOverrides(parsed.byAlbumId);
        const cRel = sanitizeLoadedOverrides(parsed.byReleaseKey);
        data = {
          version: 2,
          byTrackId: cTrack.cleaned,
          byPath: cPath.cleaned,
          byAlbumId: cAlbum.cleaned,
          byReleaseKey: cRel.cleaned,
        };
        if (cTrack.changed || cPath.changed || cAlbum.changed || cRel.changed) {
          localStorage.setItem(GAMIFY_TAG_STORE_KEY, JSON.stringify(data));
        }
      }
    }
  } catch {
    // ignore corrupt storage
  }

  // One-time migration from legacy v1 release overrides
  try {
    const legacyRaw = localStorage.getItem(LEGACY_TAG_OVERRIDES_KEY);
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw) as Record<string, { genre?: string; mood?: string }>;
      let migrated = false;
      for (const [k, v] of Object.entries(legacy || {})) {
        if (!data.byReleaseKey[k] && (v?.genre || v?.mood)) {
          data.byReleaseKey[k] = {
            genre: v.genre,
            mood: v.mood as Track["mood"],
            syncedToBackend: false,
            updatedAt: Date.now(),
          };
          migrated = true;
        }
      }
      if (migrated) {
        localStorage.setItem(GAMIFY_TAG_STORE_KEY, JSON.stringify(data));
      }
    }
  } catch {
    // ignore legacy migration errors
  }

  memoryCache = data;
  return data;
}

function persistStore(data: GamifyTagStoreData): void {
  memoryCache = data;
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(GAMIFY_TAG_STORE_KEY, JSON.stringify(data));
  } catch {
    // ignore quota errors
  }
}

export function clearGamifyTagStoreCacheForTests(): void {
  memoryCache = null;
}

function mergeOverride(
  prev: GamifyTagOverride | undefined,
  patch: Partial<GamifyTagOverride>
): GamifyTagOverride {
  const nextGenre = patch.genre ?? prev?.genre;
  const nextMood = patch.mood ?? prev?.mood;
  const nextGenres =
    patch.genres ??
    (nextGenre ? Array.from(new Set([nextGenre, ...(prev?.genres ?? [])])) : prev?.genres);
  const nextMoods =
    patch.moods ??
    (nextMood ? Array.from(new Set([nextMood, ...(prev?.moods ?? [])])) : prev?.moods);

  return {
    ...(prev ?? {}),
    ...patch,
    genre: nextGenre,
    genres: nextGenres,
    mood: nextMood,
    moods: nextMoods,
    syncedToBackend: patch.syncedToBackend ?? prev?.syncedToBackend ?? false,
    updatedAt: patch.updatedAt ?? Date.now(),
  };
}

export interface SaveGamifyTagParams {
  trackIds?: string[];
  paths?: string[];
  albumIds?: string[];
  releaseKeys?: string[];
  tags: Partial<Omit<GamifyTagOverride, "updatedAt">>;
}

/**
 * Persists user/ingest tag updates into Gamify's primary tag store immediately so
 * Gamify always displays them first (with backend/Navidrome acting as backup for any
 * fields not overridden here) and never resets on reload or Navidrome rescan.
 */
export function saveGamifyTagOverrides(params: SaveGamifyTagParams): void {
  const store = loadStore();
  const now = Date.now();
  const patch: Partial<GamifyTagOverride> = {
    ...params.tags,
    updatedAt: now,
  };

  for (const id of params.trackIds ?? []) {
    const clean = id.trim();
    if (clean) store.byTrackId[clean] = mergeOverride(store.byTrackId[clean], patch);
  }
  for (const p of params.paths ?? []) {
    const clean = p.trim();
    if (clean) store.byPath[clean] = mergeOverride(store.byPath[clean], patch);
  }
  for (const albId of params.albumIds ?? []) {
    const clean = albId.trim();
    if (clean) store.byAlbumId[clean] = mergeOverride(store.byAlbumId[clean], patch);
  }
  for (const rk of params.releaseKeys ?? []) {
    const clean = rk.trim();
    if (clean) store.byReleaseKey[clean] = mergeOverride(store.byReleaseKey[clean], patch);
  }

  persistStore(store);
}

export function getGamifyTagOverrideForRelease(
  artist: string | undefined,
  title: string | undefined
): GamifyTagOverride | null {
  const store = loadStore();
  const rk = makeReleaseTagKey(artist, title);
  if (!rk) return null;
  return store.byReleaseKey[rk] ?? null;
}

function findOverrideForTrack(store: GamifyTagStoreData, track: Track): GamifyTagOverride | null {
  if (store.byTrackId[track.id]) return store.byTrackId[track.id];
  if (track.path && store.byPath[track.path]) return store.byPath[track.path];
  if (track.albumId && store.byAlbumId[track.albumId]) return store.byAlbumId[track.albumId];

  const byTitleKey = makeReleaseTagKey(track.artist, track.title);
  if (byTitleKey && store.byReleaseKey[byTitleKey]) return store.byReleaseKey[byTitleKey];

  const byAlbumKey = makeReleaseTagKey(track.artist, track.album);
  if (byAlbumKey && store.byReleaseKey[byAlbumKey]) return store.byReleaseKey[byAlbumKey];

  if (track.albumArtist) {
    const byAlbArtistKey = makeReleaseTagKey(track.albumArtist, track.album);
    if (byAlbArtistKey && store.byReleaseKey[byAlbArtistKey]) {
      return store.byReleaseKey[byAlbArtistKey];
    }
  }
  return null;
}

/**
 * Gamify-first tag displayer for a Track:
 * Uses Gamify's saved tags as the primary source and falls back to backend (Navidrome/Subsonic)
 * tags for every field that isn't overridden in Gamify.
 */
export function applyGamifyTagsToTrack(track: Track): Track {
  const store = loadStore();
  const ov = findOverrideForTrack(store, track);
  if (!ov) return track;

  const genre = ov.genre || track.genre;
  const genres =
    ov.genres && ov.genres.length > 0
      ? Array.from(new Set([...ov.genres, ...(track.genres ?? [])]))
      : genre && !(track.genres ?? []).includes(genre)
        ? [genre, ...(track.genres ?? [])]
        : track.genres;
  const mood = ov.mood || track.mood;
  const moods =
    ov.moods && ov.moods.length > 0
      ? Array.from(new Set([...ov.moods, ...(track.moods ?? [])]))
      : mood && !(track.moods ?? []).includes(mood)
        ? [mood, ...(track.moods ?? [])]
        : track.moods;

  // For server-backed tracks whose override was already written to disk (`syncedToBackend === true`),
  // never mask Navidrome's authoritative scanned title/artist/album/albumArtist tags.
  const applyIdentityOverrides = !ov.syncedToBackend || track.source === "local_private";

  return {
    ...track,
    title: (applyIdentityOverrides && ov.title) || track.title,
    artist: (applyIdentityOverrides && ov.artist) || track.artist,
    album: (applyIdentityOverrides && ov.album) || track.album,
    albumArtist: (applyIdentityOverrides && ov.albumArtist) || track.albumArtist,
    genre,
    genres,
    mood,
    moods,
    year: ov.year ?? track.year,
    bpm: ov.bpm ?? track.bpm,
  };
}

export function applyGamifyTagsToTracks(tracks: Track[]): Track[] {
  const store = loadStore();
  if (
    Object.keys(store.byTrackId).length === 0 &&
    Object.keys(store.byPath).length === 0 &&
    Object.keys(store.byAlbumId).length === 0 &&
    Object.keys(store.byReleaseKey).length === 0
  ) {
    return tracks;
  }
  return tracks.map((t) => applyGamifyTagsToTrack(t));
}

export function applyGamifyTagsToAlbum(album: Album): Album {
  const store = loadStore();
  const ov =
    store.byAlbumId[album.id] ??
    store.byReleaseKey[makeReleaseTagKey(album.artist, album.name)] ??
    null;
  if (!ov) return album;

  const applyIdentityOverrides = !ov.syncedToBackend || album.id.startsWith("local-album-");

  return {
    ...album,
    name: (applyIdentityOverrides && ov.album) || album.name,
    artist: (applyIdentityOverrides && ov.albumArtist) || album.artist,
    genre: ov.genre || album.genre,
    year: ov.year ?? album.year,
  };
}

export function applyGamifyTagsToAlbums(albums: Album[]): Album[] {
  const store = loadStore();
  if (
    Object.keys(store.byAlbumId).length === 0 &&
    Object.keys(store.byReleaseKey).length === 0
  ) {
    return albums;
  }
  return albums.map((a) => applyGamifyTagsToAlbum(a));
}

export function getGamifyTagStoreStats(): {
  totalOverrides: number;
  unsyncedCount: number;
} {
  const store = loadStore();
  const all = [
    ...Object.values(store.byTrackId),
    ...Object.values(store.byPath),
    ...Object.values(store.byAlbumId),
    ...Object.values(store.byReleaseKey),
  ];
  const unsyncedCount = all.filter((o) => !o.syncedToBackend).length;
  return { totalOverrides: all.length, unsyncedCount };
}

export const _INTERNAL_EMPTY_STORE = EMPTY_STORE;
