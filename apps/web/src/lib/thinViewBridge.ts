import type { Album, ArtistSummary, Track } from "../types/music";
import {
  getNativeBridge,
  type NativeCatalogAlbumSummary,
  type NativeCatalogArtistSummary,
  type NativeCatalogCounts,
  type NativeCatalogTrackRecord,
} from "./nativeBridge";

const DEFAULT_PALETTE: [string, string, string] = ["#6366f1", "#4c1d95", "#0f1018"];

export const THIN_VIEW_WORKING_SET_MAX = 350;

/**
 * Bounded LRU cache holding at most `maxEntries` (default 350) full `Track`
 * objects in renderer V8 heap so Electron/Tauri Thin-View never retains 8k+
 * tracks permanently in memory.
 */
export class TrackWorkingSetLru {
  private readonly maxEntries: number;
  private readonly map = new Map<string, Track>();

  constructor(maxEntries = THIN_VIEW_WORKING_SET_MAX) {
    this.maxEntries = Math.max(32, Math.floor(maxEntries));
  }

  get size(): number {
    return this.map.size;
  }

  has(id: string): boolean {
    return this.map.has(id);
  }

  get(id: string): Track | undefined {
    const existing = this.map.get(id);
    if (!existing) return undefined;
    // Refresh recency
    this.map.delete(id);
    this.map.set(id, existing);
    return existing;
  }

  set(track: Track): void {
    if (!track?.id) return;
    if (this.map.has(track.id)) {
      this.map.delete(track.id);
    }
    this.map.set(track.id, track);
    this.evictIfNeeded();
  }

  upsertMany(tracks: readonly Track[]): void {
    for (const track of tracks) {
      this.set(track);
    }
  }

  delete(id: string): boolean {
    return this.map.delete(id);
  }

  clear(): void {
    this.map.clear();
  }

  values(): Track[] {
    return Array.from(this.map.values());
  }

  private evictIfNeeded(): void {
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
    }
  }
}

export const sharedWorkingSetLru = new TrackWorkingSetLru(THIN_VIEW_WORKING_SET_MAX);

/**
 * Returns true on Electron/Tauri shells that expose the native Rust SQLite
 * catalog bridge (`catalog.getCounts`). Always returns `false` on pure Web/PWA.
 */
export function isThinViewEnabled(): boolean {
  try {
    const bridge = getNativeBridge();
    return Boolean(bridge.catalog?.available && typeof bridge.catalog.getCounts === "function");
  } catch {
    return false;
  }
}

export function serializeTrackForCatalog(track: Track): Record<string, unknown> {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    albumId: track.albumId ?? null,
    artistId: track.artistId ?? null,
    genre: track.genre ?? null,
    year: track.year ?? null,
    durationSecs: Number.isFinite(track.durationSecs) ? track.durationSecs : 0,
    plays: track.plays ?? 0,
    rating: track.rating ?? 0,
    starred: Boolean(track.starred),
    suffix: track.suffix ?? null,
    bitrateKbps: track.bitrateKbps ?? null,
    sampleRateHz: track.sampleRateHz ?? null,
    bitDepth: track.bitDepth ?? null,
    bpm: track.bpm ?? null,
    dateAdded: track.dateAdded ?? null,
    lastPlayed: track.lastPlayed ?? null,
    coverArtUrl: track.coverArtUrl ?? null,
    streamUrl: track.streamUrl ?? null,
    rawJson: JSON.stringify(track),
  };
}

export function hydrateTrackFromCatalogRecord(rec: NativeCatalogTrackRecord | Track | unknown): Track | null {
  if (!rec || typeof rec !== "object") return null;
  const obj = rec as NativeCatalogTrackRecord;
  const rawStr =
    typeof obj.rawJson === "string"
      ? obj.rawJson
      : typeof obj.raw_json === "string"
        ? obj.raw_json
        : null;
  if (rawStr) {
    try {
      const parsed = JSON.parse(rawStr) as Track;
      if (parsed && typeof parsed.id === "string") {
        // Overlay any mutable SQLite columns (starred, rating, plays)
        const hydrated: Track = {
          ...parsed,
          ...(typeof obj.starred === "boolean" ? { starred: obj.starred } : {}),
          ...(typeof obj.rating === "number" ? { rating: obj.rating } : {}),
          ...(typeof obj.plays === "number" ? { plays: obj.plays } : {}),
        };
        sharedWorkingSetLru.set(hydrated);
        return hydrated;
      }
    } catch {
      // Fall through to structured fields
    }
  }
  if (typeof obj.id !== "string" || !obj.id) return null;
  const fallback: Track = {
    id: obj.id,
    title: typeof obj.title === "string" ? obj.title : "Untitled",
    artist: typeof obj.artist === "string" ? obj.artist : "Unknown Artist",
    album: typeof obj.album === "string" ? obj.album : "Unknown Album",
    albumId: typeof obj.albumId === "string" ? obj.albumId : undefined,
    artistId: typeof obj.artistId === "string" ? obj.artistId : undefined,
    genre: typeof obj.genre === "string" ? obj.genre : undefined,
    year: typeof obj.year === "number" ? obj.year : undefined,
    durationSecs: typeof obj.durationSecs === "number" ? obj.durationSecs : 0,
    plays: typeof obj.plays === "number" ? obj.plays : 0,
    rating: typeof obj.rating === "number" ? obj.rating : 0,
    starred: Boolean(obj.starred),
    suffix: typeof obj.suffix === "string" ? obj.suffix : undefined,
    bitrateKbps: typeof obj.bitrateKbps === "number" ? obj.bitrateKbps : undefined,
    sampleRateHz: typeof obj.sampleRateHz === "number" ? obj.sampleRateHz : undefined,
    bitDepth: typeof obj.bitDepth === "number" ? obj.bitDepth : undefined,
    bpm: typeof obj.bpm === "number" ? obj.bpm : undefined,
    dateAdded: typeof obj.dateAdded === "string" ? obj.dateAdded : undefined,
    lastPlayed: typeof obj.lastPlayed === "string" ? obj.lastPlayed : undefined,
    coverArtUrl: typeof obj.coverArtUrl === "string" ? obj.coverArtUrl : undefined,
    streamUrl: typeof obj.streamUrl === "string" ? obj.streamUrl : undefined,
    palette: DEFAULT_PALETTE,
    source: "navidrome",
  };
  sharedWorkingSetLru.set(fallback);
  return fallback;
}

function hydrateAlbumSummary(raw: NativeCatalogAlbumSummary): Album {
  return {
    id: raw.id || `${raw.name}::${raw.artist}`,
    name: raw.name || "Unknown Album",
    artist: raw.artist || "Unknown Artist",
    artistId: raw.artistId,
    year: typeof raw.year === "number" ? raw.year : undefined,
    genre: typeof raw.genre === "string" ? raw.genre : undefined,
    songCount: typeof raw.songCount === "number" ? raw.songCount : 0,
    coverArtUrl: typeof raw.coverArtUrl === "string" ? raw.coverArtUrl : undefined,
    coverArtId: typeof raw.coverArtId === "string" ? raw.coverArtId : undefined,
    palette: Array.isArray(raw.palette) && raw.palette.length === 3 ? raw.palette : DEFAULT_PALETTE,
  };
}

export interface ThinArtistSummary extends ArtistSummary {
  trackCount: number;
  totalPlays: number;
}

function hydrateArtistSummary(raw: NativeCatalogArtistSummary): ThinArtistSummary {
  return {
    id: raw.id || raw.name,
    name: raw.name || "Unknown Artist",
    albumCount: typeof raw.albumCount === "number" ? raw.albumCount : 0,
    coverArtUrl: typeof raw.coverArtUrl === "string" ? raw.coverArtUrl : undefined,
    trackCount: typeof raw.trackCount === "number" ? raw.trackCount : 0,
    totalPlays: typeof raw.totalPlays === "number" ? raw.totalPlays : 0,
  };
}

export interface ThinLookbackStats {
  totalPlays: number;
  totalDurationSecs: number;
  uniqueTracks: number;
  uniqueArtists: number;
  topTracks: Array<{ trackId: string; title: string; artist: string; album?: string; plays: number }>;
  topArtists: Array<{ artist: string; plays: number; durationSecs?: number }>;
  topAlbums: Array<{ album: string; artist: string; plays: number; durationSecs?: number }>;
  topGenres: Array<[string, number]>;
  [key: string]: unknown;
}

export async function thinUpsertTracks(
  serverKey: string,
  tracks: readonly Track[],
  replaceAll = false
): Promise<number> {
  const catalog = getNativeBridge().catalog;
  if (!catalog?.available || !catalog.upsertTracks) return 0;
  const serialized = tracks.map(serializeTrackForCatalog);
  return catalog.upsertTracks(serverKey, serialized, replaceAll);
}

export async function thinGetCounts(serverKey: string): Promise<NativeCatalogCounts | null> {
  const catalog = getNativeBridge().catalog;
  if (!catalog?.available || !catalog.getCounts) return null;
  try {
    return await catalog.getCounts(serverKey);
  } catch {
    return null;
  }
}

export async function thinQueryTracksPage(
  serverKey: string,
  request: {
    query?: string;
    starredOnly?: boolean;
    losslessOnly?: boolean;
    genre?: string;
    sort?: string;
    offset?: number;
    limit?: number;
  }
): Promise<{ total: number; tracks: Track[] }> {
  const catalog = getNativeBridge().catalog;
  if (!catalog?.available || !catalog.queryPage) {
    return { total: 0, tracks: [] };
  }
  const res = await catalog.queryPage(serverKey, request);
  const rawList = Array.isArray(res?.tracks)
    ? res.tracks
    : Array.isArray(res?.rawTracks)
      ? res.rawTracks
      : [];
  const tracks = rawList
    .map(hydrateTrackFromCatalogRecord)
    .filter((t): t is Track => t !== null);
  return {
    total: typeof res?.total === "number" ? res.total : tracks.length,
    tracks,
  };
}

export async function thinQueryAlbumsPage(
  serverKey: string,
  request: {
    query?: string;
    sort?: string;
    offset?: number;
    limit?: number;
  }
): Promise<{ total: number; albums: Album[] }> {
  const catalog = getNativeBridge().catalog;
  if (!catalog?.available || !catalog.queryAlbumsPage) {
    return { total: 0, albums: [] };
  }
  const res = await catalog.queryAlbumsPage(serverKey, request);
  const albums = Array.isArray(res?.albums) ? res.albums.map(hydrateAlbumSummary) : [];
  return {
    total: typeof res?.total === "number" ? res.total : albums.length,
    albums,
  };
}

export async function thinQueryArtistsPage(
  serverKey: string,
  request: {
    query?: string;
    sort?: string;
    offset?: number;
    limit?: number;
  }
): Promise<{ total: number; artists: ThinArtistSummary[] }> {
  const catalog = getNativeBridge().catalog;
  if (!catalog?.available || !catalog.queryArtistsPage) {
    return { total: 0, artists: [] };
  }
  const res = await catalog.queryArtistsPage(serverKey, request);
  const artists = Array.isArray(res?.artists) ? res.artists.map(hydrateArtistSummary) : [];
  return {
    total: typeof res?.total === "number" ? res.total : artists.length,
    artists,
  };
}

export async function thinGetAlbumTracks(
  serverKey: string,
  params: { albumId?: string; albumName?: string; artistName?: string }
): Promise<Track[]> {
  const catalog = getNativeBridge().catalog;
  if (!catalog?.available || !catalog.getAlbumTracks) return [];
  const rows = await catalog.getAlbumTracks(serverKey, params);
  return (Array.isArray(rows) ? rows : [])
    .map(hydrateTrackFromCatalogRecord)
    .filter((t): t is Track => t !== null);
}

export async function thinGetArtistTracks(
  serverKey: string,
  artistName: string
): Promise<Track[]> {
  const catalog = getNativeBridge().catalog;
  if (!catalog?.available || !catalog.getArtistTracks) return [];
  const rows = await catalog.getArtistTracks(serverKey, artistName);
  return (Array.isArray(rows) ? rows : [])
    .map(hydrateTrackFromCatalogRecord)
    .filter((t): t is Track => t !== null);
}

export async function thinGetTracksByIds(
  serverKey: string,
  ids: readonly string[]
): Promise<Track[]> {
  if (!ids.length) return [];
  const found = new Map<string, Track>();
  const missing: string[] = [];
  for (const id of ids) {
    const cached = sharedWorkingSetLru.get(id);
    if (cached) found.set(id, cached);
    else missing.push(id);
  }
  if (missing.length > 0) {
    const catalog = getNativeBridge().catalog;
    if (catalog?.available && catalog.getTracksByIds) {
      const rows = await catalog.getTracksByIds(serverKey, missing);
      for (const row of Array.isArray(rows) ? rows : []) {
        const hydrated = hydrateTrackFromCatalogRecord(row);
        if (hydrated) found.set(hydrated.id, hydrated);
      }
    }
  }
  const ordered: Track[] = [];
  for (const id of ids) {
    const track = found.get(id);
    if (track) ordered.push(track);
  }
  return ordered;
}

export async function thinGetWorkingSet(
  serverKey: string,
  limit = 250
): Promise<Track[]> {
  const catalog = getNativeBridge().catalog;
  if (!catalog?.available || !catalog.getWorkingSet) return [];
  const clamped = Math.max(50, Math.min(THIN_VIEW_WORKING_SET_MAX, Math.floor(limit)));
  const rows = await catalog.getWorkingSet(serverKey, clamped);
  return (Array.isArray(rows) ? rows : [])
    .map(hydrateTrackFromCatalogRecord)
    .filter((t): t is Track => t !== null);
}

export async function thinExportFlowCorpus(serverKey: string): Promise<Track[]> {
  const catalog = getNativeBridge().catalog;
  if (!catalog?.available || !catalog.exportFlowCorpus) return [];
  const rows = await catalog.exportFlowCorpus(serverKey);
  return (Array.isArray(rows) ? rows : [])
    .map((rec) => {
      // Do NOT flood the 350-track working-set LRU when exporting the full flow corpus!
      if (!rec || typeof rec !== "object") return null;
      const obj = rec as NativeCatalogTrackRecord;
      const rawStr =
        typeof obj.rawJson === "string"
          ? obj.rawJson
          : typeof obj.raw_json === "string"
            ? obj.raw_json
            : null;
      if (rawStr) {
        try {
          const parsed = JSON.parse(rawStr) as Track;
          if (parsed && typeof parsed.id === "string") return parsed;
        } catch {
          // ignore
        }
      }
      if (typeof obj.id !== "string" || !obj.id) return null;
      return {
        id: obj.id,
        title: typeof obj.title === "string" ? obj.title : "Untitled",
        artist: typeof obj.artist === "string" ? obj.artist : "Unknown Artist",
        album: typeof obj.album === "string" ? obj.album : "Unknown Album",
        albumId: typeof obj.albumId === "string" ? obj.albumId : undefined,
        artistId: typeof obj.artistId === "string" ? obj.artistId : undefined,
        genre: typeof obj.genre === "string" ? obj.genre : undefined,
        year: typeof obj.year === "number" ? obj.year : undefined,
        durationSecs: typeof obj.durationSecs === "number" ? obj.durationSecs : 0,
        plays: typeof obj.plays === "number" ? obj.plays : 0,
        rating: typeof obj.rating === "number" ? obj.rating : 0,
        starred: Boolean(obj.starred),
        suffix: typeof obj.suffix === "string" ? obj.suffix : undefined,
        bpm: typeof obj.bpm === "number" ? obj.bpm : undefined,
        coverArtUrl: typeof obj.coverArtUrl === "string" ? obj.coverArtUrl : undefined,
        streamUrl: typeof obj.streamUrl === "string" ? obj.streamUrl : undefined,
        palette: DEFAULT_PALETTE,
        source: "navidrome",
      } as Track;
    })
    .filter((t): t is Track => t !== null);
}

export async function thinSearchAll(
  serverKey: string,
  query: string,
  limit = 25
): Promise<{ tracks: Track[]; albums: Album[]; artists: ArtistSummary[] }> {
  const trimmed = query.trim();
  if (!trimmed) return { tracks: [], albums: [], artists: [] };
  const catalog = getNativeBridge().catalog;
  if (!catalog?.available || !catalog.searchAll) {
    return { tracks: [], albums: [], artists: [] };
  }
  const res = await catalog.searchAll(serverKey, trimmed, limit);
  const tracks = (Array.isArray(res?.tracks) ? res.tracks : [])
    .map(hydrateTrackFromCatalogRecord)
    .filter((t): t is Track => t !== null);
  const albums = (Array.isArray(res?.albums) ? res.albums : []).map(hydrateAlbumSummary);
  const artists = (Array.isArray(res?.artists) ? res.artists : []).map(hydrateArtistSummary);
  return { tracks, albums, artists };
}

export async function thinRecordPlay(
  serverKey: string,
  entry: Record<string, unknown>
): Promise<void> {
  const catalog = getNativeBridge().catalog;
  if (!catalog?.available || !catalog.recordPlay) return;
  try {
    await catalog.recordPlay(serverKey, entry);
  } catch {
    // Non-fatal SQLite mirror failure
  }
}

export async function thinGetLookbackStats(
  serverKey: string,
  sinceMs: number,
  untilMs = Date.now(),
  topLimit = 20
): Promise<ThinLookbackStats | null> {
  const catalog = getNativeBridge().catalog;
  if (!catalog?.available || !catalog.lookbackStats) return null;
  try {
    const res = await catalog.lookbackStats(serverKey, sinceMs, untilMs, topLimit);
    return (res && typeof res === "object" ? (res as ThinLookbackStats) : null);
  } catch {
    return null;
  }
}
