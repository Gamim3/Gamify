import type { Album, ArtistSummary, PlaylistSummary, Track } from "../types/music";
import type { SubsonicClient } from "./subsonic";

const CATALOG_DB_NAME = "emify_catalog_v2";
const CATALOG_DB_VERSION = 1;
const STORE_CATALOG = "catalog_snapshots";

export interface CatalogSnapshot {
  scopeKey: string;
  navidromeUrl: string;
  username: string;
  serverVersion?: string;
  tracks: Track[];
  albums: Album[];
  artists: ArtistSummary[];
  playlists: PlaylistSummary[];
  savedAt: number;
}

export function makeCatalogScopeKey(navidromeUrl: string, username: string): string {
  const cleanUrl = navidromeUrl.trim().replace(/\/+$/, "").toLowerCase();
  const cleanUser = username.trim().toLowerCase();
  if (!cleanUrl || !cleanUser) return "";
  return `${cleanUrl}::${cleanUser}`;
}

const CREDENTIAL_PARAM_NAMES = new Set([
  "t",
  "s",
  "p",
  "api_key",
  "apikey",
  "x-plex-token",
  "token",
  "auth",
]);

function stripHashCredentials(hash: string): string {
  if (!hash || !hash.includes("=")) return hash;
  return hash.replace(/([#?&](?:t|s|p|api_key|apikey|x-plex-token|token|auth)=)[^&#]*/gi, "");
}

export function stripCredentialParams(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("blob:") || trimmed.startsWith("data:")) return trimmed;

  const isRelativePath = trimmed.startsWith("/") && !trimmed.startsWith("//");
  try {
    const parsed = isRelativePath
      ? new URL(trimmed, "https://emify.invalid")
      : new URL(trimmed);

    if (
      !isRelativePath &&
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:"
    ) {
      return undefined;
    }

    parsed.username = "";
    parsed.password = "";

    for (const key of Array.from(parsed.searchParams.keys())) {
      if (CREDENTIAL_PARAM_NAMES.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }

    parsed.hash = stripHashCredentials(parsed.hash);

    if (isRelativePath) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function sanitizeNestedUrls<T>(value: T, keyHint = ""): T {
  if (typeof value === "string") {
    const isUrlKey = /(?:url|uri)$/i.test(keyHint);
    const isUrlValue =
      /^https?:\/\//i.test(value) ||
      /^\/(?:rest|api)\//i.test(value);
    if (isUrlKey || isUrlValue) {
      return (stripCredentialParams(value) ?? undefined) as unknown as T;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeNestedUrls(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "path") {
        out[k] = v;
      } else {
        out[k] = sanitizeNestedUrls(v, k);
      }
    }
    return out as T;
  }
  return value;
}

export function sanitizeTrackForCatalogCache(track: Track): Track {
  const sanitized = sanitizeNestedUrls(track);
  return {
    ...sanitized,
    streamUrl:
      sanitized.source === "navidrome"
        ? undefined
        : stripCredentialParams(track.streamUrl),
    coverArtUrl: sanitized.coverArtId
      ? undefined
      : stripCredentialParams(track.coverArtUrl),
  };
}

export function sanitizeAlbumForCatalogCache(album: Album): Album {
  const sanitized = sanitizeNestedUrls(album);
  return {
    ...sanitized,
    coverArtUrl: sanitized.coverArtId
      ? undefined
      : stripCredentialParams(album.coverArtUrl),
  };
}

export function sanitizeArtistForCatalogCache(artist: ArtistSummary): ArtistSummary {
  const sanitized = sanitizeNestedUrls(artist);
  return {
    ...sanitized,
    coverArtUrl: stripCredentialParams(artist.coverArtUrl),
  };
}

export function sanitizePlaylistForCatalogCache(playlist: PlaylistSummary): PlaylistSummary {
  const sanitized = sanitizeNestedUrls(playlist);
  return {
    ...sanitized,
    coverArtUrl: stripCredentialParams(playlist.coverArtUrl) ?? "",
  };
}

export function rehydrateCatalogUrls(
  snapshot: CatalogSnapshot,
  client: SubsonicClient | null,
  offlineTracks: Track[],
  localTracks: Track[]
): {
  tracks: Track[];
  albums: Album[];
  artists: ArtistSummary[];
  playlists: PlaylistSummary[];
} {
  const offlineMap = new Map(offlineTracks.map((t) => [t.id, t]));
  const seenIds = new Set<string>();
  const unifiedTracks: Track[] = [];

  for (const lt of localTracks) {
    if (!seenIds.has(lt.id)) {
      seenIds.add(lt.id);
      unifiedTracks.push(lt);
    }
  }

  for (const raw of snapshot.tracks) {
    if (seenIds.has(raw.id)) continue;
    seenIds.add(raw.id);
    const offlineHit = offlineMap.get(raw.id);
    if (offlineHit) {
      unifiedTracks.push(offlineHit);
    } else if (client && raw.source === "navidrome") {
      unifiedTracks.push({
        ...raw,
        streamUrl: client.getStreamUrl(raw.id),
        coverArtUrl: raw.coverArtUrl ?? client.getCoverArtUrl(raw.coverArtId),
      });
    } else {
      unifiedTracks.push({
        ...raw,
        streamUrl: undefined,
      });
    }
  }

  for (const ot of offlineTracks) {
    if (!seenIds.has(ot.id)) {
      seenIds.add(ot.id);
      unifiedTracks.push(ot);
    }
  }

  const albums = snapshot.albums.map((a) => ({
    ...a,
    coverArtUrl: a.coverArtUrl ?? client?.getCoverArtUrl(a.coverArtId),
  }));

  const artists = snapshot.artists.map((ar) => ({ ...ar }));
  const playlists = snapshot.playlists.map((pl) => ({ ...pl }));

  return { tracks: unifiedTracks, albums, artists, playlists };
}

function openCatalogDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(CATALOG_DB_NAME, CATALOG_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_CATALOG)) {
        db.createObjectStore(STORE_CATALOG, { keyPath: "scopeKey" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveCatalogSnapshot(
  input: Omit<CatalogSnapshot, "scopeKey" | "savedAt"> & { savedAt?: number }
): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const scopeKey = makeCatalogScopeKey(input.navidromeUrl, input.username);
  if (!scopeKey) return;

  const snapshot: CatalogSnapshot = {
    scopeKey,
    navidromeUrl: input.navidromeUrl.trim().replace(/\/+$/, ""),
    username: input.username.trim(),
    serverVersion: input.serverVersion,
    tracks: input.tracks
      .filter((t) => t.source !== "local_private")
      .map(sanitizeTrackForCatalogCache),
    albums: input.albums.map(sanitizeAlbumForCatalogCache),
    artists: input.artists.map(sanitizeArtistForCatalogCache),
    playlists: input.playlists.map(sanitizePlaylistForCatalogCache),
    savedAt: input.savedAt ?? Date.now(),
  };

  try {
    const db = await openCatalogDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_CATALOG, "readwrite");
      tx.objectStore(STORE_CATALOG).put(snapshot);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {
    // non-fatal cache error
  }
}

export async function loadCatalogSnapshot(
  navidromeUrl: string,
  username: string
): Promise<CatalogSnapshot | null> {
  if (typeof indexedDB === "undefined") return null;
  const scopeKey = makeCatalogScopeKey(navidromeUrl, username);
  if (!scopeKey) return null;

  try {
    const db = await openCatalogDb();
    return await new Promise<CatalogSnapshot | null>((resolve, reject) => {
      const tx = db.transaction(STORE_CATALOG, "readonly");
      const req = tx.objectStore(STORE_CATALOG).get(scopeKey);
      req.onsuccess = () => {
        db.close();
        resolve((req.result as CatalogSnapshot | undefined) ?? null);
      };
      req.onerror = () => {
        db.close();
        reject(req.error);
      };
    });
  } catch {
    return null;
  }
}

export async function deleteCatalogSnapshot(
  navidromeUrl: string,
  username: string
): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const scopeKey = makeCatalogScopeKey(navidromeUrl, username);
  if (!scopeKey) return;

  try {
    const db = await openCatalogDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_CATALOG, "readwrite");
      tx.objectStore(STORE_CATALOG).delete(scopeKey);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {
    // ignore
  }
}

export async function clearAllCatalogSnapshots(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    const db = await openCatalogDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_CATALOG, "readwrite");
      tx.objectStore(STORE_CATALOG).clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {
    // ignore
  }
}
