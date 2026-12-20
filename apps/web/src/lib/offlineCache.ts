import type { LyricLine, Track } from "../types/music";
import { getNativeBridge } from "./nativeBridge";

let persistenceRequested = false;
function requestPersistentStorageOnce(): void {
  if (persistenceRequested) return;
  persistenceRequested = true;
  try {
    if (typeof navigator !== "undefined" && navigator.storage?.persist) {
      void navigator.storage.persist().catch(() => {});
    }
  } catch {
    // ignore unsupported storage.persist
  }
}

const DB_NAME = "emify_storage_v1";
const DB_VERSION = 1;
const STORE_OFFLINE = "offline_tracks";
const STORE_LOCAL = "local_private_tracks";
const LYRICS_DB_NAME = "emify_lyrics_v1";
const LYRICS_DB_VERSION = 1;
const STORE_LYRICS = "lyrics_cache_v1";
const MAX_CACHED_LYRICS_ENTRIES = 2000;

export interface CachedLyricsRecord {
  key: string;
  lines: LyricLine[];
  source: string;
  updatedAt: number;
}

interface StoredTrackRecord {
  id: string;
  track: Track;
  blob: Blob;
  sizeBytes: number;
  savedAt: number;
  downloadGeneration?: number;
  serverId?: string;
  /** `"manual"` = pinned explicit download (exempt from cache quota & LRU eviction); `"precache"` = auto-cached. */
  origin?: "manual" | "precache";
}

let activeOfflineServerId: string | null = null;

export function setOfflineCacheServerId(serverId: string | null): void {
  const next = serverId?.trim() || null;
  if (activeOfflineServerId !== next) {
    revokeAllObjectUrls("offline");
    activeOfflineServerId = next;
  }
}

export function getOfflineCacheServerId(): string | null {
  return activeOfflineServerId;
}

function scopedOfflineKey(trackId: string, serverId = activeOfflineServerId): string {
  return serverId ? `${serverId}::${trackId}` : trackId;
}

function recordBelongsToServer(record: StoredTrackRecord, serverId = activeOfflineServerId): boolean {
  if (!serverId) {
    // Unscoped mode (tests / single-server default): match records without serverId
    return !record.serverId && !record.id.includes("::");
  }
  if (record.serverId) return record.serverId === serverId;
  if (record.id.includes("::")) return record.id.startsWith(`${serverId}::`);
  // Legacy pre-v2.4 unprefixed record: remain readable so existing users don't lose cached tracks
  return true;
}

function extractRawTrackId(record: StoredTrackRecord): string {
  if (record.track?.id) return record.track.id;
  const sep = record.id.indexOf("::");
  return sep >= 0 ? record.id.slice(sep + 2) : record.id;
}

export interface SaveOfflineOptions {
  maxQuotaBytes?: number;
  evictLru?: boolean;
  savedAt?: number;
  downloadGeneration?: number;
  origin?: "manual" | "precache";
  shouldAbort?: () => boolean;
  onPersisting?: () => void;
}

export interface SaveLocalOptions {
  shouldAbort?: () => boolean;
}

export class CacheQuotaExceededError extends Error {
  constructor(message = "Offline cache quota exceeded") {
    super(message);
    this.name = "CacheQuotaExceededError";
  }
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === "AbortError") ||
    (typeof err === "object" &&
      err !== null &&
      (err as { name?: unknown }).name === "AbortError")
  );
}

interface TrackedObjectUrl {
  url: string;
  sizeBytes: number;
  savedAt: number;
}

const objectUrlRegistry = new Map<string, TrackedObjectUrl>();
const transientObjectUrls = new Map<string, () => void>();
let transientUrlSeq = 0;
const pendingAbortGenerations = new Map<string, Map<number, number>>();
let nextOfflineDownloadGeneration = 0;
let lastIssuedTimestamp = 0;
const storeQueues = new Map<string, Promise<void>>();

export function allocateOfflineDownloadGeneration(): number {
  return ++nextOfflineDownloadGeneration;
}

export function markOfflineTrackAbortPending(id: string, generation = 0): void {
  let gens = pendingAbortGenerations.get(id);
  if (!gens) {
    gens = new Map<number, number>();
    pendingAbortGenerations.set(id, gens);
  }
  gens.set(generation, (gens.get(generation) ?? 0) + 1);
}

export function clearOfflineTrackAbortPending(id: string, generation = 0): void {
  const gens = pendingAbortGenerations.get(id);
  if (!gens) return;
  const next = (gens.get(generation) ?? 0) - 1;
  if (next <= 0) {
    gens.delete(generation);
  } else {
    gens.set(generation, next);
  }
  if (gens.size === 0) {
    pendingAbortGenerations.delete(id);
  }
}

function withStoreLock<T>(storeName: string, fn: () => Promise<T>): Promise<T> {
  const prev = storeQueues.get(storeName) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => undefined, () => undefined).then(() => next);
  storeQueues.set(storeName, tail);

  return prev
    .then(() => undefined, () => undefined)
    .then(() => fn())
    .finally(() => {
      release();
      if (storeQueues.get(storeName) === tail) {
        storeQueues.delete(storeName);
      }
    });
}

function nextSavedAt(explicit?: number): number {
  if (typeof explicit === "number" && Number.isFinite(explicit)) {
    return explicit;
  }
  const now = Date.now();
  const next = now <= lastIssuedTimestamp ? lastIssuedTimestamp + 1 : now;
  lastIssuedTimestamp = next;
  return next;
}

function urlKey(scope: "offline" | "local", id: string): string {
  return `${scope}:${id}`;
}

function revokeTrackedUrl(key: string): void {
  const existing = objectUrlRegistry.get(key);
  if (existing) {
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(existing.url);
    }
    objectUrlRegistry.delete(key);
  }
}

function getOrMintObjectUrl(
  scope: "offline" | "local",
  id: string,
  blob: Blob,
  savedAt: number,
  sizeBytes = blob.size,
  forceRefresh = false
): string {
  const key = urlKey(scope, id);
  const existing = objectUrlRegistry.get(key);
  if (
    !forceRefresh &&
    existing &&
    existing.savedAt === savedAt &&
    existing.sizeBytes === sizeBytes
  ) {
    return existing.url;
  }

  revokeTrackedUrl(key);
  let url = "";
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    try {
      url = URL.createObjectURL(blob);
    } catch {
      url = "";
    }
  }
  if (url) {
    objectUrlRegistry.set(key, { url, sizeBytes, savedAt });
  }
  return url;
}

export function registerTransientObjectUrl(url: string, onRevoke?: () => void): () => void {
  const key = `transient:${++transientUrlSeq}`;
  const revoke = () => {
    if (!transientObjectUrls.has(key)) return;
    transientObjectUrls.delete(key);
    try {
      onRevoke?.();
    } finally {
      if (url && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(url);
      }
    }
  };
  if (url) {
    transientObjectUrls.set(key, revoke);
  }
  return revoke;
}

export function revokeAllObjectUrls(scope?: "offline" | "local"): void {
  for (const key of Array.from(objectUrlRegistry.keys())) {
    if (!scope || key.startsWith(`${scope}:`)) {
      revokeTrackedUrl(key);
    }
  }
  if (!scope) {
    for (const revoke of Array.from(transientObjectUrls.values())) {
      revoke();
    }
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_OFFLINE)) {
        db.createObjectStore(STORE_OFFLINE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(STORE_LOCAL)) {
        db.createObjectStore(STORE_LOCAL, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function putRecord(
  storeName: string,
  record: StoredTrackRecord,
  shouldAbort?: () => boolean
): Promise<void> {
  if (typeof indexedDB === "undefined") {
    if (shouldAbort?.()) {
      throw new DOMException("Operation aborted", "AbortError");
    }
    return;
  }
  const db = await openDb();
  if (shouldAbort?.()) {
    db.close();
    throw new DOMException("Operation aborted", "AbortError");
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(record);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    };
  });
}

async function getRecord(storeName: string, id: string): Promise<StoredTrackRecord | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(id);
    req.onsuccess = () => {
      db.close();
      resolve(req.result as StoredTrackRecord | undefined);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

async function getAllRecords(storeName: string): Promise<StoredTrackRecord[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => {
      db.close();
      resolve((req.result as StoredTrackRecord[]) ?? []);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

async function deleteRecord(storeName: string, id: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).delete(id);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

async function clearStore(storeName: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).clear();
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

async function commitOfflineEvictAndPut(
  evictIds: string[],
  record: StoredTrackRecord,
  shouldAbort?: () => boolean,
  onPersisting?: () => void
): Promise<void> {
  if (typeof indexedDB === "undefined") {
    if (shouldAbort?.()) {
      throw new DOMException("Download aborted", "AbortError");
    }
    onPersisting?.();
    return;
  }
  const db = await openDb();
  if (shouldAbort?.()) {
    db.close();
    throw new DOMException("Download aborted", "AbortError");
  }
  onPersisting?.();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_OFFLINE, "readwrite");
    const store = tx.objectStore(STORE_OFFLINE);
    for (const id of evictIds) {
      store.delete(id);
    }
    store.put(record);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    };
  });
}

async function deleteOfflineIdsAtomic(evictIds: string[]): Promise<void> {
  if (evictIds.length === 0 || typeof indexedDB === "undefined") return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_OFFLINE, "readwrite");
    const store = tx.objectStore(STORE_OFFLINE);
    for (const id of evictIds) {
      store.delete(id);
    }
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    };
  });
}

function compareLruRecords(a: StoredTrackRecord, b: StoredTrackRecord): number {
  if (a.savedAt !== b.savedAt) return a.savedAt - b.savedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export async function saveOfflineTrack(
  track: Track,
  blob: Blob,
  options: SaveOfflineOptions = {}
): Promise<string> {
  return withStoreLock(STORE_OFFLINE, async () => {
    if (options.shouldAbort?.()) {
      throw new DOMException("Download aborted", "AbortError");
    }

    const currentServerId = activeOfflineServerId;
    const storageId = scopedOfflineKey(track.id, currentServerId);
    const maxQuotaBytes = options.maxQuotaBytes;
    const evictLru = options.evictLru ?? true;
    const origin = options.origin;
    const isManualPinned = origin === "manual";
    const blobSize = Number.isFinite(blob.size) ? blob.size : 0;
    const evictIds: string[] = [];

    // Explicit manual downloads are pinned and NOT restricted by the rolling cache quota / LRU eviction.
    if (
      typeof maxQuotaBytes === "number" &&
      Number.isFinite(maxQuotaBytes) &&
      maxQuotaBytes > 0 &&
      typeof indexedDB !== "undefined"
    ) {
      if (!isManualPinned && blobSize > maxQuotaBytes) {
        throw new CacheQuotaExceededError(
          `Track (${blobSize} B) exceeds offline cache quota (${maxQuotaBytes} B)`
        );
      }

      const allRecords = await getAllRecords(STORE_OFFLINE);
      const records = allRecords.filter((r) => recordBelongsToServer(r, currentServerId));
      if (options.shouldAbort?.()) {
        throw new DOMException("Download aborted", "AbortError");
      }
      if (!isManualPinned) {
        // Only non-manual (rolling precache / untagged) records count toward & can be evicted by cache quota.
        const others = records.filter((r) => r.id !== storageId && r.origin !== "manual");
        let usedBytes = others.reduce(
          (acc, r) => acc + (Number.isFinite(r.sizeBytes) ? r.sizeBytes : 0),
          0
        );

        if (usedBytes + blobSize > maxQuotaBytes) {
          if (!evictLru) {
            throw new CacheQuotaExceededError(
              `Offline cache quota exceeded (${usedBytes + blobSize} B > ${maxQuotaBytes} B)`
            );
          }
          const victims = [...others].sort(compareLruRecords);
          for (const victim of victims) {
            if (usedBytes + blobSize <= maxQuotaBytes) break;
            evictIds.push(victim.id);
            usedBytes -= Number.isFinite(victim.sizeBytes) ? victim.sizeBytes : 0;
          }
          if (usedBytes + blobSize > maxQuotaBytes) {
            throw new CacheQuotaExceededError(
              `Offline cache quota exceeded after eviction (${usedBytes + blobSize} B > ${maxQuotaBytes} B)`
            );
          }
        }
      }
    }

    if (options.shouldAbort?.()) {
      throw new DOMException("Download aborted", "AbortError");
    }

    const savedAt = nextSavedAt(options.savedAt);
    const downloadGeneration = options.downloadGeneration ?? allocateOfflineDownloadGeneration();
    const storedTrack: Track = {
      ...track,
      source: "downloaded",
      offlineOrigin: origin,
      streamUrl: undefined, // regenerated from Blob on load
    };

    requestPersistentStorageOnce();
    const nativeFs = getNativeBridge().offlineFs;
    let nativeUrl: string | null = null;
    if (nativeFs.available && nativeFs.saveTrack) {
      try {
        const ab = await blob.arrayBuffer();
        nativeUrl = await nativeFs.saveTrack(
          storageId,
          new Uint8Array(ab),
          blob.type || "audio/mpeg",
          {
            title: track.title,
            artist: track.artist,
            album: track.album,
            durationSecs: track.durationSecs,
          }
        );
      } catch {
        nativeUrl = null;
      }
    }

    await commitOfflineEvictAndPut(
      evictIds,
      {
        id: storageId,
        track: storedTrack,
        blob: nativeUrl ? new Blob([], { type: blob.type }) : blob,
        sizeBytes: blobSize,
        savedAt,
        downloadGeneration,
        serverId: currentServerId ?? undefined,
        origin,
      },
      options.shouldAbort,
      options.onPersisting
    );

    for (const evictedId of evictIds) {
      revokeTrackedUrl(urlKey("offline", evictedId));
      if (nativeFs.available && nativeFs.deleteTrack) {
        void nativeFs.deleteTrack(evictedId).catch(() => {});
      }
    }

    if (options.shouldAbort?.()) {
      if (typeof indexedDB !== "undefined") {
        await deleteRecord(STORE_OFFLINE, storageId).catch(() => {});
      }
      if (nativeFs.available && nativeFs.deleteTrack) {
        void nativeFs.deleteTrack(storageId).catch(() => {});
      }
      revokeTrackedUrl(urlKey("offline", storageId));
      throw new DOMException("Download aborted", "AbortError");
    }

    if (nativeUrl) return nativeUrl;
    return getOrMintObjectUrl("offline", storageId, blob, savedAt, blobSize, true);
  });
}

export async function deleteOfflineTrack(id: string): Promise<void> {
  return withStoreLock(STORE_OFFLINE, async () => {
    const storageId = scopedOfflineKey(id);
    revokeTrackedUrl(urlKey("offline", storageId));
    const nativeFs = getNativeBridge().offlineFs;
    if (nativeFs.available && nativeFs.deleteTrack) {
      await nativeFs.deleteTrack(storageId).catch(() => {});
    }
    if (typeof indexedDB === "undefined") return;
    await deleteRecord(STORE_OFFLINE, storageId);
  });
}

export async function deleteOfflineTrackIfGenerationAtMost(
  id: string,
  maxGeneration: number
): Promise<boolean> {
  return withStoreLock(STORE_OFFLINE, async () => {
    const storageId = scopedOfflineKey(id);
    const nativeFs = getNativeBridge().offlineFs;
    if (typeof indexedDB === "undefined") {
      revokeTrackedUrl(urlKey("offline", storageId));
      if (nativeFs.available && nativeFs.deleteTrack) {
        await nativeFs.deleteTrack(storageId).catch(() => {});
      }
      return true;
    }
    const existing = await getRecord(STORE_OFFLINE, storageId);
    if (existing && (existing.downloadGeneration ?? 0) > maxGeneration) {
      return false;
    }
    revokeTrackedUrl(urlKey("offline", storageId));
    if (nativeFs.available && nativeFs.deleteTrack) {
      await nativeFs.deleteTrack(storageId).catch(() => {});
    }
    await deleteRecord(STORE_OFFLINE, storageId);
    return true;
  });
}

export async function clearOfflineCache(targetServerId = activeOfflineServerId): Promise<void> {
  return withStoreLock(STORE_OFFLINE, async () => {
    if (targetServerId === activeOfflineServerId) {
      revokeAllObjectUrls("offline");
    }
    const nativeFs = getNativeBridge().offlineFs;
    if (!targetServerId) {
      if (nativeFs.available && nativeFs.listTrackIds && nativeFs.deleteTrack) {
        try {
          const ids = await nativeFs.listTrackIds();
          await Promise.all(ids.map((id) => nativeFs.deleteTrack!(id).catch(() => {})));
        } catch {
          // ignore native fs errors
        }
      }
      if (typeof indexedDB === "undefined") return;
      try {
        await clearStore(STORE_OFFLINE);
      } catch {
        // ignore IDB errors
      }
      return;
    }

    if (typeof indexedDB !== "undefined") {
      try {
        const all = await getAllRecords(STORE_OFFLINE);
        const scoped = all.filter((r) => recordBelongsToServer(r, targetServerId));
        const idsToDelete = scoped.map((r) => r.id);
        await deleteOfflineIdsAtomic(idsToDelete);
        if (nativeFs.available && nativeFs.deleteTrack) {
          await Promise.all(idsToDelete.map((id) => nativeFs.deleteTrack!(id).catch(() => {})));
        }
      } catch {
        // ignore IDB errors
      }
    }
  });
}

export async function enforceOfflineQuota(
  maxQuotaBytes: number
): Promise<{ evictedIds: string[]; totalBytes: number }> {
  return withStoreLock(STORE_OFFLINE, async () => {
    if (
      typeof indexedDB === "undefined" ||
      !Number.isFinite(maxQuotaBytes) ||
      maxQuotaBytes <= 0
    ) {
      return { evictedIds: [], totalBytes: 0 };
    }

    const currentServerId = activeOfflineServerId;
    const allRecords = await getAllRecords(STORE_OFFLINE);
    const records = allRecords.filter((r) => recordBelongsToServer(r, currentServerId));
    // Never auto-evict manually downloaded (pinned) tracks when enforcing rolling cache quota.
    const evictable = records.filter((r) => r.origin !== "manual");
    let evictableBytes = evictable.reduce(
      (acc, r) => acc + (Number.isFinite(r.sizeBytes) ? r.sizeBytes : 0),
      0
    );
    const manualBytes = records
      .filter((r) => r.origin === "manual")
      .reduce((acc, r) => acc + (Number.isFinite(r.sizeBytes) ? r.sizeBytes : 0), 0);
    if (evictableBytes <= maxQuotaBytes) {
      return { evictedIds: [], totalBytes: evictableBytes + manualBytes };
    }

    const sorted = [...evictable].sort(compareLruRecords);
    const evictedStorageIds: string[] = [];
    const evictedIds: string[] = [];
    for (const victim of sorted) {
      if (evictableBytes <= maxQuotaBytes) break;
      evictableBytes -= Number.isFinite(victim.sizeBytes) ? victim.sizeBytes : 0;
      evictedStorageIds.push(victim.id);
      evictedIds.push(extractRawTrackId(victim));
    }
    const totalBytes = evictableBytes + manualBytes;
    await deleteOfflineIdsAtomic(evictedStorageIds);
    const nativeFs = getNativeBridge().offlineFs;
    for (const id of evictedStorageIds) {
      revokeTrackedUrl(urlKey("offline", id));
      if (nativeFs.available && nativeFs.deleteTrack) {
        void nativeFs.deleteTrack(id).catch(() => {});
      }
    }
    return { evictedIds, totalBytes };
  });
}

export async function listOfflineTracks(): Promise<{ tracks: Track[]; totalBytes: number }> {
  return withStoreLock(STORE_OFFLINE, async () => {
    if (typeof indexedDB === "undefined") return { tracks: [], totalBytes: 0 };
    try {
      const currentServerId = activeOfflineServerId;
      const allRecords = await getAllRecords(STORE_OFFLINE);
      const records = allRecords.filter((r) => recordBelongsToServer(r, currentServerId));
      const nativeFs = getNativeBridge().offlineFs;
      let totalBytes = 0;
      const tracks: Track[] = [];
      for (const r of records) {
        const rawId = extractRawTrackId(r);
        const pendingGens = pendingAbortGenerations.get(rawId) ?? pendingAbortGenerations.get(r.id);
        if (pendingGens && pendingGens.size > 0) {
          const recordGen = r.downloadGeneration ?? 0;
          let maxPendingGen = -Infinity;
          for (const g of pendingGens.keys()) {
            if (g > maxPendingGen) maxPendingGen = g;
          }
          if (recordGen <= maxPendingGen) {
            revokeTrackedUrl(urlKey("offline", r.id));
            continue;
          }
        }
        const safeSize =
          typeof r.sizeBytes === "number" && Number.isFinite(r.sizeBytes) && r.sizeBytes >= 0
            ? r.sizeBytes
            : 0;
        let streamUrl: string | undefined;
        if (nativeFs.available && nativeFs.readTrackUrl) {
          try {
            const nativeUrl = await nativeFs.readTrackUrl(r.id);
            if (nativeUrl) streamUrl = nativeUrl;
          } catch {
            // fall through to IndexedDB blob
          }
        }
        if (!streamUrl) {
          streamUrl = getOrMintObjectUrl("offline", r.id, r.blob, r.savedAt, safeSize, false);
        }
        totalBytes += safeSize;
        tracks.push({
          ...r.track,
          source: "downloaded" as const,
          offlineOrigin: r.origin,
          streamUrl,
        });
      }
      return { tracks, totalBytes };
    } catch {
      return { tracks: [], totalBytes: 0 };
    }
  });
}

/**
 * Promote an already auto-precached track to `"manual"` (pinned) so it is exempt
 * from rolling cache quota eviction without re-downloading its audio bytes.
 */
export async function promoteOfflineTrackToManual(trackId: string): Promise<boolean> {
  return withStoreLock(STORE_OFFLINE, async () => {
    if (!trackId || typeof indexedDB === "undefined") return false;
    const storageId = scopedOfflineKey(trackId, activeOfflineServerId);
    const existing = await getRecord(STORE_OFFLINE, storageId);
    if (!existing) return false;
    if (existing.origin === "manual") return true;
    const updated: StoredTrackRecord = {
      ...existing,
      origin: "manual",
      track: {
        ...existing.track,
        source: "downloaded",
        offlineOrigin: "manual",
      },
    };
    await putRecord(STORE_OFFLINE, updated);
    return true;
  });
}

export async function saveLocalPrivateTrack(
  track: Track,
  blob: Blob,
  options: SaveLocalOptions = {}
): Promise<Track> {
  return withStoreLock(STORE_LOCAL, async () => {
    if (options.shouldAbort?.()) {
      throw new DOMException("Import aborted", "AbortError");
    }
    const savedAt = nextSavedAt();
    const storedTrack: Track = {
      ...track,
      source: "local_private",
      streamUrl: undefined,
    };
    await putRecord(
      STORE_LOCAL,
      {
        id: track.id,
        track: storedTrack,
        blob,
        sizeBytes: blob.size,
        savedAt,
      },
      options.shouldAbort
    );
    if (options.shouldAbort?.()) {
      if (typeof indexedDB !== "undefined") {
        await deleteRecord(STORE_LOCAL, track.id).catch(() => {});
      }
      revokeTrackedUrl(urlKey("local", track.id));
      throw new DOMException("Import aborted", "AbortError");
    }
    const objectUrl = getOrMintObjectUrl("local", track.id, blob, savedAt, blob.size, true);
    return { ...storedTrack, streamUrl: objectUrl };
  });
}

export async function getLocalPrivateBlob(id: string): Promise<{ blob: Blob; track: Track } | null> {
  if (typeof indexedDB === "undefined") return null;
  const rec = await getRecord(STORE_LOCAL, id);
  if (!rec) return null;
  return { blob: rec.blob, track: rec.track };
}

export async function deleteLocalPrivateTrack(id: string): Promise<void> {
  return withStoreLock(STORE_LOCAL, async () => {
    revokeTrackedUrl(urlKey("local", id));
    if (typeof indexedDB === "undefined") return;
    await deleteRecord(STORE_LOCAL, id);
  });
}

export async function listLocalPrivateTracks(): Promise<{ tracks: Track[]; totalBytes: number }> {
  return withStoreLock(STORE_LOCAL, async () => {
    let tracks: Track[] = [];
    let totalBytes = 0;

    if (typeof indexedDB !== "undefined") {
      try {
        const records = await getAllRecords(STORE_LOCAL);
        tracks = records.map((r) => {
          const safeSize =
            typeof r.sizeBytes === "number" && Number.isFinite(r.sizeBytes) && r.sizeBytes >= 0
              ? r.sizeBytes
              : 0;
          totalBytes += safeSize;
          return {
            ...r.track,
            source: "local_private" as const,
            streamUrl: getOrMintObjectUrl("local", r.id, r.blob, r.savedAt, safeSize, false),
          };
        });
      } catch {
        tracks = [];
        totalBytes = 0;
      }
    }

    // Merge zero-copy linked Desktop music folders (zero IndexedDB duplication!)
    const localFolders = getNativeBridge().localFolders;
    if (localFolders?.available && localFolders.list) {
      try {
        const linked = await localFolders.list();
        if (linked && Array.isArray(linked.tracks) && linked.tracks.length > 0) {
          const seen = new Set(tracks.map((t) => t.id));
          for (const lt of linked.tracks) {
            if (!seen.has(lt.id)) {
              seen.add(lt.id);
              tracks.push(lt);
            }
          }
        }
      } catch {
        // keep IndexedDB tracks
      }
    }

    return { tracks, totalBytes };
  });
}

// ============================================================================
// Persistent Offline Synced Lyrics Cache (IndexedDB `emify_lyrics_v1`)
// ============================================================================

function openLyricsDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(LYRICS_DB_NAME, LYRICS_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_LYRICS)) {
        db.createObjectStore(STORE_LYRICS, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getCachedLyrics(key: string): Promise<CachedLyricsRecord | null> {
  if (!key || typeof indexedDB === "undefined") return null;
  try {
    const db = await openLyricsDb();
    return await new Promise<CachedLyricsRecord | null>((resolve) => {
      const tx = db.transaction(STORE_LYRICS, "readonly");
      const req = tx.objectStore(STORE_LYRICS).get(key);
      req.onsuccess = () => {
        const res = req.result as CachedLyricsRecord | undefined;
        resolve(res && Array.isArray(res.lines) && res.lines.length > 0 ? res : null);
      };
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onabort = () => {
        db.close();
        resolve(null);
      };
    });
  } catch {
    return null;
  }
}

export async function saveCachedLyrics(
  key: string,
  lines: LyricLine[],
  source = "lrclib"
): Promise<void> {
  if (!key || lines.length === 0 || typeof indexedDB === "undefined") return;
  try {
    const db = await openLyricsDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_LYRICS, "readwrite");
      const store = tx.objectStore(STORE_LYRICS);
      const record: CachedLyricsRecord = {
        key,
        lines,
        source,
        updatedAt: Date.now(),
      };
      store.put(record);
      const countReq = store.count();
      countReq.onsuccess = () => {
        if (countReq.result > MAX_CACHED_LYRICS_ENTRIES) {
          const allReq = store.getAll();
          allReq.onsuccess = () => {
            const all = (allReq.result as CachedLyricsRecord[]).sort(
              (a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0)
            );
            const toDelete = all.length - MAX_CACHED_LYRICS_ENTRIES;
            for (let i = 0; i < toDelete; i++) {
              store.delete(all[i].key);
            }
          };
        }
      };
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    });
  } catch {
    // ignore persistence errors
  }
}

export async function clearCachedLyrics(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    const db = await openLyricsDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_LYRICS, "readwrite");
      tx.objectStore(STORE_LYRICS).clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    });
  } catch {
    // ignore
  }
}
