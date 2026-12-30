import { DEMO_TRACKS } from "../../lib/demoData";
import { IS_GAMIFY_LITE } from "../../lib/appFlavor";
import { enqueueAndroidOfflineSync, isAndroidTauriRuntime } from "../../lib/androidAutoBridge";
import { deriveAlbumsFromLocalTracks } from "./authSlice";
import { importLocalAudioFiles } from "../../lib/localLibrary";
import { getNativeBridge } from "../../lib/nativeBridge";
import { gamifyPluginRegistry } from "../../lib/pluginRegistry";
import { evaluateSmartPlaylist, loadLocalSmartPlaylists } from "../../lib/smartPlaylist";
import {
  allocateOfflineDownloadGeneration,
  clearOfflineCache as clearOfflineCacheStorage,
  clearOfflineTrackAbortPending,
  deleteLocalPrivateTrack,
  deleteOfflineTrack,
  deleteOfflineTrackIfGenerationAtMost,
  enforceOfflineQuota,
  evaluateAutoOfflineCandidates,
  getLocalPrivateBlob,
  getOfflineCacheServerId,
  isAbortError,
  listLocalPrivateTracks,
  listOfflineTracks,
  loadAutoOfflineConfig,
  markOfflineTrackAbortPending,
  promoteOfflineTrackToManual,
  revokeAllObjectUrls,
  saveAutoOfflineConfig,
  saveOfflineTrack,
  type AutoOfflineConfig,
  type OfflineCacheFormat,
} from "../../lib/offlineCache";
import type { CacheStats, DownloadProgressState, IngestJob, Track } from "../../types/music";
import { getActiveSubsonicClient, mergeArtists } from "../clientContext";
import type { EmifySliceCreator } from "../types";

export const OFFLINE_QUOTA_MB_KEY = "emify_offline_quota_mb_v1";
export const OFFLINE_QUALITY_KEY = "emify_offline_quality_v1";
export const OFFLINE_SYNCED_PLAYLISTS_KEY = "emify_offline_synced_playlists_v1";
export const OFFLINE_PRECACHE_COUNT_KEY = "emify_offline_precache_count_v1";
export const OFFLINE_WIFI_ONLY_KEY = "emify_offline_wifi_only_v1";
const DEFAULT_QUOTA_BYTES = 512 * 1024 * 1024;
const DEFAULT_PRECACHE_COUNT = 3;

function loadPreCacheCount(): number {
  if (typeof localStorage === "undefined") return DEFAULT_PRECACHE_COUNT;
  try {
    const raw = localStorage.getItem(OFFLINE_PRECACHE_COUNT_KEY);
    if (raw === null) return DEFAULT_PRECACHE_COUNT;
    const n = Number(raw);
    if (Number.isFinite(n)) return Math.max(0, Math.min(10, Math.round(n)));
  } catch {
    // ignore
  }
  return DEFAULT_PRECACHE_COUNT;
}

function persistPreCacheCount(count: number): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(OFFLINE_PRECACHE_COUNT_KEY, String(count));
  } catch {
    // ignore
  }
}

function loadOfflineWifiOnly(): boolean {
  if (typeof localStorage === "undefined") return true;
  try {
    const raw = localStorage.getItem(OFFLINE_WIFI_ONLY_KEY);
    if (raw === "false") return false;
    if (raw === "true") return true;
  } catch {
    // ignore
  }
  return true;
}

function persistOfflineWifiOnly(wifiOnly: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(OFFLINE_WIFI_ONLY_KEY, wifiOnly ? "true" : "false");
  } catch {
    // ignore
  }
}

function isMeteredCellularConnection(): boolean {
  if (typeof navigator === "undefined") return false;
  const conn = (navigator as Navigator & { connection?: { type?: string; saveData?: boolean } }).connection;
  if (!conn) return false;
  return conn.type === "cellular" || Boolean(conn.saveData);
}

export type OfflineDownloadQuality = "original" | "320" | "192" | "128";

function loadSavedOfflineQuality(): OfflineDownloadQuality {
  if (typeof localStorage === "undefined") return "original";
  try {
    const raw = localStorage.getItem(OFFLINE_QUALITY_KEY);
    if (raw === "original" || raw === "320" || raw === "192" || raw === "128") {
      return raw;
    }
  } catch {
    // ignore
  }
  return "original";
}

function persistOfflineQuality(q: OfflineDownloadQuality): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(OFFLINE_QUALITY_KEY, q);
  } catch {
    // ignore
  }
}

function loadSyncedPlaylistIds(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(OFFLINE_SYNCED_PLAYLISTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((id): id is string => typeof id === "string" && id.length > 0);
    }
  } catch {
    // ignore
  }
  return [];
}

function persistSyncedPlaylistIds(ids: string[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(OFFLINE_SYNCED_PLAYLISTS_KEY, JSON.stringify(ids));
  } catch {
    // ignore
  }
}

interface ActiveDownloadEntry {
  controller: AbortController | null;
  trackId: string;
  trackGeneration: number;
  persisted: boolean;
  rollbackPendingMarked: boolean;
}

let activeBatchEpoch = 0;
let activeDownloadController: AbortController | null = null;
let downloadSessionEpoch = 0;
const singleDownloadControllers = new Set<ActiveDownloadEntry>();
const latestTrackDownloadGenerations = new Map<string, number>();
const latestTrackPersistedGenerations = new Map<string, number>();
let activeImportController: AbortController | null = null;
let offlineMutationEpoch = 0;
let preCacheGeneration = 0;

function nextOfflineMutationEpoch(): number {
  activeImportController?.abort();
  activeImportController = null;
  return ++offlineMutationEpoch;
}

function loadSavedQuotaBytes(): number {
  if (typeof localStorage === "undefined") return DEFAULT_QUOTA_BYTES;
  try {
    const raw = localStorage.getItem(OFFLINE_QUOTA_MB_KEY);
    if (!raw) return DEFAULT_QUOTA_BYTES;
    const mb = Number(raw);
    if (Number.isFinite(mb) && mb >= 32 && mb <= 10240) {
      return Math.round(mb) * 1024 * 1024;
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_QUOTA_BYTES;
}

function persistQuotaBytes(bytes: number): void {
  if (typeof localStorage === "undefined") return;
  try {
    const mb = Math.max(1, Math.round(bytes / (1024 * 1024)));
    localStorage.setItem(OFFLINE_QUOTA_MB_KEY, String(mb));
  } catch {
    // ignore
  }
}

export { isAbortError };

const DEFAULT_PROGRESS: DownloadProgressState = {
  active: false,
  total: 0,
  completed: 0,
  failed: 0,
};

const DEFAULT_CACHE_STATS: CacheStats = {
  offlineTrackCount: 0,
  offlineStorageBytes: 0,
  localTrackCount: 0,
  localStorageBytes: 0,
  quotaBytes: loadSavedQuotaBytes(),
};

export interface OfflineSlice {
  offlineTrackIds: string[];
  manualOfflineTrackIds: string[];
  localTracks: Track[];
  downloadingIds: Record<string, boolean>;
  downloadProgress: DownloadProgressState;
  cacheStats: CacheStats;
  offlineDownloadQuality: OfflineDownloadQuality;
  syncedOfflinePlaylistIds: string[];
  preCacheCount: number;
  offlineWifiOnly: boolean;
  autoOfflineConfig: AutoOfflineConfig;
  autoOfflineSyncing: boolean;

  // Legacy compatibility aliases
  offlineStorageBytes: number;
  localStorageBytes: number;

  hydrateOffline: () => Promise<void>;
  hydrateLocalStorage: () => Promise<void>;
  downloadTrackOffline: (
    track: Track,
    signal?: AbortSignal,
    options?: { origin?: "manual" | "precache"; cacheFormat?: OfflineCacheFormat }
  ) => Promise<void>;
  downloadTracksBatch: (tracks: Track[]) => Promise<void>;
  preCacheUpcomingQueue: () => Promise<void>;
  cancelDownloads: () => void;
  removeOfflineDownload: (trackId: string) => Promise<void>;
  removeOfflineTracksBatch: (trackIds: string[]) => Promise<number>;
  setCacheQuotaBytes: (quotaBytes: number) => Promise<void>;
  setCacheQuotaMb: (quotaMb: number) => Promise<void>;
  setOfflineDownloadQuality: (quality: OfflineDownloadQuality) => void;
  setPreCacheCount: (count: number) => void;
  setOfflineWifiOnly: (wifiOnly: boolean) => void;
  updateAutoOfflineConfig: (patch: Partial<AutoOfflineConfig>) => Promise<AutoOfflineConfig>;
  runSmartAutoOfflineSync: () => Promise<{ queued: number; reason?: string }>;
  togglePlaylistOfflineSync: (playlistId: string) => Promise<void>;
  syncOfflinePlaylists: () => Promise<void>;
  clearOfflineCache: () => Promise<void>;
  importLocalFiles: (files: FileList | File[]) => Promise<number>;
  linkLocalFolder: () => Promise<{ count: number; folder?: string; canceled?: boolean }>;
  refreshLocalLibrary: () => Promise<number>;
  removeLocalTrack: (trackId: string) => Promise<void>;
  uploadLocalTrack: (trackId: string) => Promise<void>;
}

export const createOfflineSlice: EmifySliceCreator<OfflineSlice> = (set, get) => {
  const reconcileOfflineTracks = (offlineTracks: Track[], totalBytes: number) => {
    const offlineMap = new Map(offlineTracks.map((t) => [t.id, t]));
    const nextOfflineIds = offlineTracks.map((t) => t.id);
    const nextManualIds = offlineTracks
      .filter((t) => t.offlineOrigin === "manual")
      .map((t) => t.id);
    const client = getActiveSubsonicClient();
    const prefs = {
      streamingQuality: get().streamingQuality,
      streamFormat: get().streamFormat,
    };

    const patch = (t: Track): Track => {
      const cached = offlineMap.get(t.id);
      if (cached) {
        return {
          ...t,
          source: "downloaded",
          offlineOrigin: cached.offlineOrigin,
          streamUrl: cached.streamUrl ?? t.streamUrl,
        };
      }
      if (t.source === "downloaded") {
        return {
          ...t,
          source: "navidrome",
          offlineOrigin: undefined,
          streamUrl: client ? client.getStreamUrl(t.id, prefs) : undefined,
        };
      }
      return t;
    };

    set((s) => ({
      offlineTrackIds: nextOfflineIds,
      manualOfflineTrackIds: nextManualIds,
      tracks: s.tracks.map(patch),
      queue: s.queue.map(patch),
      currentTrack: s.currentTrack ? patch(s.currentTrack) : null,
      selectedAlbumTracks: s.selectedAlbumTracks.map(patch),
      selectedPlaylistTracks: s.selectedPlaylistTracks.map(patch),
      offlineStorageBytes: totalBytes,
      cacheStats: {
        ...s.cacheStats,
        offlineTrackCount: nextOfflineIds.length,
        offlineStorageBytes: totalBytes,
      },
    }));
    // Keep audioEngine's preloaded standby track in sync whenever cached/evicted URLs change
    get().syncUpcomingNextTrack?.({ triggerPreCache: false, syncAndroid: false });
  };

  const reconcileAbortedTrackIfPresent = (trackId: string) => {
    const s = get();
    const hasPhantomId = s.offlineTrackIds.includes(trackId);
    const hasDownloadedInTracks = s.tracks.some((t) => t.id === trackId && t.source === "downloaded");
    const hasDownloadedInQueue = s.queue.some((t) => t.id === trackId && t.source === "downloaded");
    const hasDownloadedCurrent =
      s.currentTrack?.id === trackId && s.currentTrack.source === "downloaded";
    const hasDownloadedAlbum = s.selectedAlbumTracks.some(
      (t) => t.id === trackId && t.source === "downloaded"
    );
    const hasDownloadedPlaylist = s.selectedPlaylistTracks.some(
      (t) => t.id === trackId && t.source === "downloaded"
    );

    if (
      !hasPhantomId &&
      !hasDownloadedInTracks &&
      !hasDownloadedInQueue &&
      !hasDownloadedCurrent &&
      !hasDownloadedAlbum &&
      !hasDownloadedPlaylist
    ) {
      return;
    }

    const client = getActiveSubsonicClient();
    const prefs = {
      streamingQuality: s.streamingQuality,
      streamFormat: s.streamFormat,
    };
    const isDemo = s.sessionStatus === "demo";
    const demoBaseline = isDemo ? DEMO_TRACKS.find((t) => t.id === trackId) : undefined;

    const stripOrRevertList = (list: Track[]): Track[] => {
      const out: Track[] = [];
      for (const t of list) {
        if (t.id === trackId && t.source === "downloaded") {
          if (isDemo) {
            if (demoBaseline) {
              out.push(demoBaseline);
            }
          } else {
            out.push({
              ...t,
              source: "navidrome",
              streamUrl: client ? client.getStreamUrl(t.id, prefs) : undefined,
            });
          }
        } else {
          out.push(t);
        }
      }
      return out;
    };

    const nextOfflineIds = s.offlineTrackIds.filter((id) => id !== trackId);
    const nextTracks = stripOrRevertList(s.tracks);
    const nextQueue = stripOrRevertList(s.queue);
    let nextCurrent = s.currentTrack;
    if (nextCurrent && nextCurrent.id === trackId && nextCurrent.source === "downloaded") {
      if (isDemo) {
        nextCurrent = demoBaseline ?? nextQueue[0] ?? nextTracks[0] ?? null;
      } else {
        nextCurrent = {
          ...nextCurrent,
          source: "navidrome",
          streamUrl: client ? client.getStreamUrl(nextCurrent.id, prefs) : undefined,
        };
      }
    }

    set({
      offlineTrackIds: nextOfflineIds,
      tracks: nextTracks,
      queue: nextQueue,
      currentTrack: nextCurrent,
      selectedAlbumTracks: stripOrRevertList(s.selectedAlbumTracks),
      selectedPlaylistTracks: stripOrRevertList(s.selectedPlaylistTracks),
      cacheStats: {
        ...s.cacheStats,
        offlineTrackCount: nextOfflineIds.length,
      },
    });
  };

  return {
    offlineTrackIds: [],
    manualOfflineTrackIds: [],
    localTracks: [],
    downloadingIds: {},
    downloadProgress: DEFAULT_PROGRESS,
    cacheStats: DEFAULT_CACHE_STATS,
    offlineDownloadQuality: loadSavedOfflineQuality(),
    syncedOfflinePlaylistIds: loadSyncedPlaylistIds(),
    preCacheCount: loadPreCacheCount(),
    offlineWifiOnly: loadOfflineWifiOnly(),
    autoOfflineConfig: loadAutoOfflineConfig(),
    autoOfflineSyncing: false,
    offlineStorageBytes: 0,
    localStorageBytes: 0,

    hydrateOffline: async () => {
      const startStatus = get().sessionStatus;
      if (
        startStatus === "unauthenticated" ||
        startStatus === "authenticating" ||
        startStatus === "guest_jam"
      ) {
        return;
      }
      const epoch = offlineMutationEpoch;
      const [offline, local] = await Promise.all([
        listOfflineTracks(),
        listLocalPrivateTracks(),
      ]);
      const currentStatus = get().sessionStatus;
      if (currentStatus === "unauthenticated" || currentStatus === "guest_jam") {
        revokeAllObjectUrls();
        return;
      }
      if (epoch !== offlineMutationEpoch || currentStatus !== startStatus) {
        return;
      }

      const offlineTrackIds = offline.tracks.map((t) => t.id);
      const cacheStats: CacheStats = {
        offlineTrackCount: offline.tracks.length,
        offlineStorageBytes: offline.totalBytes,
        localTrackCount: local.tracks.length,
        localStorageBytes: local.totalBytes,
        quotaBytes: get().cacheStats.quotaBytes,
      };

      set((s) => {
        const offlineMap = new Map(offline.tracks.map((t) => [t.id, t]));
        const merged = s.tracks.map((t) => offlineMap.get(t.id) ?? t);
        const existingIds = new Set(merged.map((t) => t.id));
        const extraOffline = offline.tracks.filter((t) => !existingIds.has(t.id));
        const extraLocal = local.tracks.filter((t) => !existingIds.has(t.id));
        const allTracks = [...extraLocal, ...extraOffline, ...merged];
        const patchQueue = (t: Track) => offlineMap.get(t.id) ?? t;

        return {
          offlineTrackIds,
          localTracks: local.tracks,
          cacheStats,
          tracks: allTracks,
          queue: s.queue.map(patchQueue),
          currentTrack: s.currentTrack ? offlineMap.get(s.currentTrack.id) ?? s.currentTrack : null,
          artists: mergeArtists(s.artists, [...extraLocal, ...extraOffline], s.albums),
          offlineStorageBytes: offline.totalBytes,
          localStorageBytes: local.totalBytes,
        };
      });
    },

    hydrateLocalStorage: async () => {
      await get().hydrateOffline();
    },

    downloadTrackOffline: async (track, signal, options) => {
      const origin: "manual" | "precache" = options?.origin ?? "manual";
      const startStatus = get().sessionStatus;
      if (
        signal?.aborted ||
        startStatus === "unauthenticated" ||
        startStatus === "authenticating" ||
        startStatus === "guest_jam"
      ) {
        throw new DOMException("Download aborted", "AbortError");
      }
      // If the track is already auto-precached and the user explicitly downloads it,
      // promote it to "manual" (pinned) instantaneously without re-downloading.
      if (
        origin === "manual" &&
        get().offlineTrackIds.includes(track.id) &&
        !get().manualOfflineTrackIds.includes(track.id)
      ) {
        const promoted = await promoteOfflineTrackToManual(track.id);
        if (promoted) {
          const { tracks: offlineTracks, totalBytes } = await listOfflineTracks();
          reconcileOfflineTracks(offlineTracks, totalBytes);
          return;
        }
      }
      const startDownloadEpoch = downloadSessionEpoch;
      nextOfflineMutationEpoch();
      const myTrackGeneration = allocateOfflineDownloadGeneration();
      latestTrackDownloadGenerations.set(track.id, myTrackGeneration);
      const localController =
        typeof AbortController !== "undefined" ? new AbortController() : null;
      const entry: ActiveDownloadEntry = {
        controller: localController,
        trackId: track.id,
        trackGeneration: myTrackGeneration,
        persisted: false,
        rollbackPendingMarked: false,
      };
      const markAbortPendingIfPersisted = () => {
        if (entry.persisted && !entry.rollbackPendingMarked) {
          entry.rollbackPendingMarked = true;
          markOfflineTrackAbortPending(track.id, myTrackGeneration);
        }
      };
      const clearAbortPendingIfMarked = () => {
        if (entry.rollbackPendingMarked) {
          entry.rollbackPendingMarked = false;
          clearOfflineTrackAbortPending(track.id, myTrackGeneration);
        }
      };
      const onExternalAbort = () => {
        markAbortPendingIfPersisted();
        localController?.abort();
      };
      singleDownloadControllers.add(entry);
      if (signal) {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const isLoggedOutOrGuest = () => {
        const status = get().sessionStatus;
        return status === "unauthenticated" || status === "guest_jam";
      };
      const isCancelled = () =>
        Boolean(
          signal?.aborted ||
            localController?.signal.aborted ||
            startDownloadEpoch !== downloadSessionEpoch ||
            isLoggedOutOrGuest()
        );
      const isSuperseded = () =>
        (latestTrackDownloadGenerations.get(track.id) ?? 0) !== myTrackGeneration;
      const hasNewerPersisted = () =>
        (latestTrackPersistedGenerations.get(track.id) ?? 0) > myTrackGeneration;
      const abortPersistedDownload = async (): Promise<never> => {
        let deleted = false;
        try {
          if (!hasNewerPersisted()) {
            deleted = await deleteOfflineTrackIfGenerationAtMost(track.id, myTrackGeneration);
          }
        } finally {
          clearAbortPendingIfMarked();
          if (isLoggedOutOrGuest()) {
            revokeAllObjectUrls();
          } else if (deleted && !hasNewerPersisted()) {
            reconcileAbortedTrackIfPresent(track.id);
          }
        }
        throw new DOMException("Download aborted", "AbortError");
      };

      set((s) => ({ downloadingIds: { ...s.downloadingIds, [track.id]: true } }));
      try {
        const client = getActiveSubsonicClient();
        const effectiveCacheFormat: OfflineCacheFormat = !IS_GAMIFY_LITE
          ? (options?.cacheFormat ?? get().autoOfflineConfig.cacheFormat)
          : "original";
        const useOpusCache = effectiveCacheFormat === "opus_160";
        const downloadQuality = get().offlineDownloadQuality;
        const downloadUrl =
          client && track.source === "navidrome"
            ? useOpusCache
              ? client.getOfflineCacheUrl(track.id, "opus_160")
              : client.getDownloadUrl(track.id, downloadQuality)
            : track.streamUrl;

        const saveOpts = {
          maxQuotaBytes: get().cacheStats.quotaBytes,
          evictLru: true,
          origin,
          ...(useOpusCache ? { cachedCodec: "opus" } : {}),
          downloadGeneration: myTrackGeneration,
          shouldAbort: () => isCancelled(),
          onPersisting: () => {
            entry.persisted = true;
            const prevPersisted = latestTrackPersistedGenerations.get(track.id) ?? 0;
            if (myTrackGeneration > prevPersisted) {
              latestTrackPersistedGenerations.set(track.id, myTrackGeneration);
            }
          },
        };

        const nativeFs = getNativeBridge().offlineFs;
        let objectUrl: string;
        let cachedBytes: number;

        if (
          downloadUrl &&
          /^https?:\/\//i.test(downloadUrl) &&
          nativeFs.available &&
          typeof nativeFs.downloadTrack === "function"
        ) {
          const sfx = (track.suffix || "").toLowerCase();
          const mimeTypeHint = useOpusCache
            ? "audio/ogg; codecs=opus"
            : downloadQuality !== "original"
              ? "audio/mpeg"
              : sfx === "flac"
                ? "audio/flac"
                : sfx === "ogg" || sfx === "opus"
                  ? "audio/ogg"
                  : sfx === "m4a" || sfx === "mp4" || sfx === "aac"
                    ? "audio/mp4"
                    : sfx === "wav"
                      ? "audio/wav"
                      : sfx === "webm"
                        ? "audio/webm"
                        : "audio/mpeg";
          const serverId = getOfflineCacheServerId();
          const storageId = serverId ? `${serverId}::${track.id}` : track.id;
          const nativeRes = await nativeFs.downloadTrack(storageId, downloadUrl, mimeTypeHint, {
            title: track.title,
            artist: track.artist,
            album: track.album,
            durationSecs: track.durationSecs,
          });
          if (isCancelled()) {
            await nativeFs.deleteTrack?.(storageId).catch(() => {});
            throw new DOMException("Download aborted", "AbortError");
          }
          saveOpts.onPersisting();
          // Persist lightweight metadata stub in IndexedDB without touching renderer audio buffers
          if (typeof indexedDB !== "undefined") {
            await new Promise<void>((resolve, reject) => {
              const openReq = indexedDB.open("emify_storage_v1", 1);
              openReq.onupgradeneeded = () => {
                const db = openReq.result;
                if (!db.objectStoreNames.contains("offline_tracks")) {
                  db.createObjectStore("offline_tracks", { keyPath: "id" });
                }
                if (!db.objectStoreNames.contains("local_private_tracks")) {
                  db.createObjectStore("local_private_tracks", { keyPath: "id" });
                }
              };
              openReq.onsuccess = () => {
                const db = openReq.result;
                const tx = db.transaction("offline_tracks", "readwrite");
                tx.objectStore("offline_tracks").put({
                  id: storageId,
                  track: {
                    ...track,
                    source: "downloaded",
                    offlineOrigin: origin,
                    ...(useOpusCache ? { cachedCodec: "opus" } : {}),
                    streamUrl: undefined,
                  },
                  blob: new Blob([], { type: nativeRes.mimeType || mimeTypeHint }),
                  sizeBytes: Number.isFinite(nativeRes.sizeBytes) ? nativeRes.sizeBytes : 0,
                  savedAt: Date.now(),
                  downloadGeneration: myTrackGeneration,
                  serverId: serverId ?? undefined,
                  origin,
                  ...(useOpusCache ? { cachedCodec: "opus" } : {}),
                });
                tx.oncomplete = () => {
                  db.close();
                  resolve();
                };
                tx.onerror = () => {
                  db.close();
                  reject(tx.error);
                };
              };
              openReq.onerror = () => reject(openReq.error);
            });
          }
          objectUrl = nativeRes.nativeUrl;
          cachedBytes = Number.isFinite(nativeRes.sizeBytes) ? nativeRes.sizeBytes : 0;
        } else {
          let blob: Blob;
          if (downloadUrl) {
            const fetchSignal = localController?.signal ?? signal;
            const res = await fetch(
              downloadUrl,
              fetchSignal ? { signal: fetchSignal } : undefined
            );
            if (isCancelled()) {
              throw new DOMException("Download aborted", "AbortError");
            }
            if (!res.ok) throw new Error("Failed to download audio stream");
            blob = await res.blob();
            if (isCancelled()) {
              throw new DOMException("Download aborted", "AbortError");
            }
          } else {
            blob = new Blob([`emify-demo-offline:${track.id}`], {
              type: useOpusCache ? "audio/ogg; codecs=opus" : "audio/mpeg",
            });
          }

          if (isCancelled()) {
            throw new DOMException("Download aborted", "AbortError");
          }
          objectUrl = await saveOfflineTrack(track, blob, saveOpts);
          cachedBytes = blob.size;
        }
        if (isCancelled()) {
          return await abortPersistedDownload();
        }
        const { tracks: offlineTracks, totalBytes } = await listOfflineTracks();
        if (isCancelled()) {
          return await abortPersistedDownload();
        }
        const patchedList = offlineTracks.map((ot) =>
          ot.id === track.id ? { ...ot, streamUrl: track.streamUrl ? objectUrl : ot.streamUrl } : ot
        );
        reconcileOfflineTracks(patchedList, totalBytes);
        gamifyPluginRegistry.emit("offline:cached", {
          trackId: track.id,
          bytes: cachedBytes,
        });
      } finally {
        clearAbortPendingIfMarked();
        if (
          entry.persisted &&
          isCancelled() &&
          !isLoggedOutOrGuest() &&
          !hasNewerPersisted()
        ) {
          reconcileAbortedTrackIfPresent(track.id);
        }
        singleDownloadControllers.delete(entry);
        if (signal) {
          signal.removeEventListener("abort", onExternalAbort);
        }
        if (!isSuperseded()) {
          set((s) => {
            const next = { ...s.downloadingIds };
            delete next[track.id];
            return { downloadingIds: next };
          });
        }
        if (isLoggedOutOrGuest()) {
          revokeAllObjectUrls();
        }
      }
    },

    downloadTracksBatch: async (list) => {
      const isLoggedOutOrGuest = () => {
        const status = get().sessionStatus;
        return status === "unauthenticated" || status === "guest_jam";
      };
      const seen = new Set<string>();
      const candidates = list.filter((t) => {
        if (t.source !== "navidrome" || seen.has(t.id)) return false;
        seen.add(t.id);
        return true;
      });
      if (candidates.length === 0 || isLoggedOutOrGuest()) return;

      activeDownloadController?.abort();
      const epoch = ++activeBatchEpoch;
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      activeDownloadController = controller;

      set({
        downloadProgress: {
          active: true,
          total: candidates.length,
          completed: 0,
          failed: 0,
        },
      });

      let completed = 0;
      let failed = 0;
      for (const t of candidates) {
        if (
          epoch !== activeBatchEpoch ||
          controller?.signal.aborted ||
          isLoggedOutOrGuest()
        ) {
          break;
        }
        set({
          downloadProgress: {
            active: true,
            total: candidates.length,
            completed,
            failed,
            currentTrackId: t.id,
            currentTrackTitle: t.title,
          },
        });
        try {
          await get().downloadTrackOffline(t, controller?.signal);
          if (
            epoch !== activeBatchEpoch ||
            controller?.signal.aborted ||
            isLoggedOutOrGuest()
          ) {
            if (isLoggedOutOrGuest()) {
              revokeAllObjectUrls();
            }
            break;
          }
          completed += 1;
        } catch (err) {
          if (
            isAbortError(err) ||
            epoch !== activeBatchEpoch ||
            controller?.signal.aborted ||
            isLoggedOutOrGuest()
          ) {
            if (isLoggedOutOrGuest()) {
              revokeAllObjectUrls();
            }
            break;
          }
          failed += 1;
        }
      }

      if (isLoggedOutOrGuest()) {
        revokeAllObjectUrls();
      }
      if (epoch === activeBatchEpoch) {
        if (activeDownloadController === controller) {
          activeDownloadController = null;
        }
        set({
          downloadProgress: {
            active: false,
            total: candidates.length,
            completed,
            failed,
          },
        });
      }
    },

    cancelDownloads: () => {
      activeBatchEpoch++;
      downloadSessionEpoch++;
      nextOfflineMutationEpoch();
      activeDownloadController?.abort();
      activeDownloadController = null;
      for (const entry of singleDownloadControllers) {
        if (entry.persisted && !entry.rollbackPendingMarked) {
          entry.rollbackPendingMarked = true;
          markOfflineTrackAbortPending(entry.trackId, entry.trackGeneration);
        }
        entry.controller?.abort();
      }
      singleDownloadControllers.clear();
      set((s) => ({
        downloadProgress: {
          ...s.downloadProgress,
          active: false,
        },
      }));
    },

    removeOfflineDownload: async (trackId) => {
      const startStatus = get().sessionStatus;
      if (
        startStatus === "unauthenticated" ||
        startStatus === "authenticating" ||
        startStatus === "guest_jam"
      ) {
        return;
      }
      const epoch = nextOfflineMutationEpoch();
      await deleteOfflineTrack(trackId);
      const midStatus = get().sessionStatus;
      if (midStatus === "unauthenticated" || midStatus === "guest_jam") {
        revokeAllObjectUrls();
        return;
      }
      if (epoch !== offlineMutationEpoch || midStatus !== startStatus) return;
      const { tracks: offlineTracks, totalBytes } = await listOfflineTracks();
      const postStatus = get().sessionStatus;
      if (postStatus === "unauthenticated" || postStatus === "guest_jam") {
        revokeAllObjectUrls();
        return;
      }
      if (epoch !== offlineMutationEpoch || postStatus !== startStatus) return;
      reconcileOfflineTracks(offlineTracks, totalBytes);
    },

    setCacheQuotaBytes: async (quotaBytes) => {
      if (!Number.isFinite(quotaBytes) || quotaBytes <= 0) return;
      const startStatus = get().sessionStatus;
      const epoch = nextOfflineMutationEpoch();
      const clampedBytes = Math.max(
        32 * 1024 * 1024,
        Math.min(10240 * 1024 * 1024, Math.round(quotaBytes))
      );
      persistQuotaBytes(clampedBytes);
      set((s) => ({
        cacheStats: {
          ...s.cacheStats,
          quotaBytes: clampedBytes,
        },
      }));
      await enforceOfflineQuota(clampedBytes);
      const midStatus = get().sessionStatus;
      if (midStatus === "unauthenticated" || midStatus === "guest_jam") {
        revokeAllObjectUrls();
        return;
      }
      if (
        epoch !== offlineMutationEpoch ||
        midStatus !== startStatus ||
        midStatus === "authenticating"
      ) {
        return;
      }
      const { tracks: offlineTracks, totalBytes } = await listOfflineTracks();
      const postStatus = get().sessionStatus;
      if (postStatus === "unauthenticated" || postStatus === "guest_jam") {
        revokeAllObjectUrls();
        return;
      }
      if (
        epoch !== offlineMutationEpoch ||
        postStatus !== startStatus ||
        postStatus === "authenticating"
      ) {
        return;
      }
      reconcileOfflineTracks(offlineTracks, totalBytes);
    },

    setCacheQuotaMb: async (quotaMb) => {
      if (!Number.isFinite(quotaMb) || quotaMb <= 0) return;
      await get().setCacheQuotaBytes(quotaMb * 1024 * 1024);
    },

    setOfflineDownloadQuality: (quality) => {
      persistOfflineQuality(quality);
      set({ offlineDownloadQuality: quality });
    },

    setPreCacheCount: (count) => {
      if (!Number.isFinite(count)) return;
      const clamped = Math.max(0, Math.min(10, Math.round(count)));
      persistPreCacheCount(clamped);
      set({ preCacheCount: clamped });
    },

    setOfflineWifiOnly: (wifiOnly) => {
      persistOfflineWifiOnly(Boolean(wifiOnly));
      set({ offlineWifiOnly: Boolean(wifiOnly) });
    },

    updateAutoOfflineConfig: async (patch) => {
      const next = saveAutoOfflineConfig(patch);
      set({ autoOfflineConfig: next });
      if (
        !IS_GAMIFY_LITE &&
        (next.autoSyncStarred || next.autoSyncSmartPlaylistIds.length > 0)
      ) {
        await get().runSmartAutoOfflineSync();
      }
      return next;
    },

    runSmartAutoOfflineSync: async () => {
      if (IS_GAMIFY_LITE) return { queued: 0, reason: "lite_disabled" };
      const state = get();
      if (
        state.sessionStatus !== "authenticated" ||
        state.serverConfig.demoMode ||
        state.autoOfflineSyncing
      ) {
        return { queued: 0 };
      }
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        return { queued: 0 };
      }

      const cfg = saveAutoOfflineConfig(state.autoOfflineConfig);
      if (!cfg.autoSyncStarred && cfg.autoSyncSmartPlaylistIds.length === 0) {
        return { queued: 0, reason: "no_rules_enabled" };
      }

      set({ autoOfflineSyncing: true });
      try {
        const client = getActiveSubsonicClient();
        const byId = new Map<string, Track>();
        for (const t of get().tracks) {
          if (t?.id) byId.set(t.id, t);
        }
        if (cfg.autoSyncStarred && client) {
          try {
            const starredRes = await client.getStarred();
            for (const st of starredRes.tracks) {
              if (st?.id && !byId.has(st.id)) {
                byId.set(st.id, { ...st, starred: true });
              }
            }
          } catch {
            // fall back to loaded catalog starred tracks
          }
        }
        const allTracks = Array.from(byId.values());

        const smartPlaylistTracksById: Record<string, Track[]> = {};
        if (cfg.autoSyncSmartPlaylistIds.length > 0) {
          const smartDefs = loadLocalSmartPlaylists();
          const defById = new Map(smartDefs.map((d) => [d.id, d]));
          for (const spId of cfg.autoSyncSmartPlaylistIds) {
            const def = defById.get(spId);
            if (def) {
              smartPlaylistTracksById[spId] = evaluateSmartPlaylist(def, allTracks);
            }
          }
        }

        const latest = get();
        const evalRes = evaluateAutoOfflineCandidates({
          config: cfg,
          allTracks,
          smartPlaylistTracksById,
          cachedTrackIds: new Set(latest.offlineTrackIds),
          currentOfflineBytes: latest.cacheStats.offlineStorageBytes,
        });

        if (!evalRes.allowed || evalRes.candidates.length === 0) {
          return { queued: 0, reason: evalRes.reason };
        }

        const useOpus = evalRes.cacheFormat === "opus_160";
        if (isAndroidTauriRuntime() && client) {
          enqueueAndroidOfflineSync(
            evalRes.candidates.map((t) => ({
              id: t.id,
              url: useOpus
                ? client.getOfflineCacheUrl(t.id, "opus_160")
                : client.getDownloadUrl(t.id, latest.offlineDownloadQuality),
              title: t.title,
              artist: t.artist,
              album: t.album,
              durationSecs: t.durationSecs,
              suffix: useOpus ? "opus" : t.suffix,
            })),
            cfg.wifiOnly,
            "precache",
            Math.round(cfg.maxAutoOfflineGb * 1024 * 1024 * 1024)
          );
          return { queued: evalRes.candidates.length };
        }

        let downloaded = 0;
        for (const candidate of evalRes.candidates) {
          if (get().sessionStatus !== "authenticated") break;
          if (get().offlineTrackIds.includes(candidate.id)) continue;
          if (get().downloadingIds[candidate.id]) continue;
          try {
            await get().downloadTrackOffline(candidate, undefined, {
              origin: "precache",
              cacheFormat: evalRes.cacheFormat,
            });
            downloaded += 1;
          } catch {
            // Best-effort background auto-offline sync
          }
        }
        return { queued: downloaded };
      } finally {
        set({ autoOfflineSyncing: false });
      }
    },

    preCacheUpcomingQueue: async () => {
      const state = get();
      const count = state.preCacheCount;
      if (count <= 0) return;
      if (state.sessionStatus !== "authenticated") return;
      if (state.offlineWifiOnly && isMeteredCellularConnection()) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      const client = getActiveSubsonicClient();
      if (!client) return;

      // Compute the exact upcoming `count` tracks respecting shuffle order and repeatMode="all"
      const upcomingRaw: Track[] = [];
      const seenUpcoming = new Set<string>();
      const pushCandidate = (t: Track | undefined) => {
        if (!t || seenUpcoming.has(t.id)) return;
        seenUpcoming.add(t.id);
        upcomingRaw.push(t);
      };

      const qLen = state.queue.length;
      if (qLen > 1 && state.repeatMode !== "one") {
        for (let step = 1; step <= count; step++) {
          const idx = state.queueIndex + step;
          if (idx < qLen) {
            pushCandidate(state.queue[idx]);
          } else if (state.repeatMode === "all") {
            pushCandidate(state.queue[idx % qLen]);
          }
        }
      }

      const offlineSet = new Set(state.offlineTrackIds);
      const candidates = upcomingRaw.filter(
        (t) =>
          t &&
          t.source === "navidrome" &&
          !offlineSet.has(t.id) &&
          !state.downloadingIds[t.id]
      );
      if (candidates.length === 0) return;

      const runId = ++preCacheGeneration;

      if (isAndroidTauriRuntime()) {
        const useOpus = !IS_GAMIFY_LITE && state.autoOfflineConfig.cacheFormat === "opus_160";
        enqueueAndroidOfflineSync(
          candidates.map((t) => ({
            id: t.id,
            url: useOpus
              ? client.getOfflineCacheUrl(t.id, "opus_160")
              : client.getDownloadUrl(t.id, state.offlineDownloadQuality),
            title: t.title,
            artist: t.artist,
            album: t.album,
            durationSecs: t.durationSecs,
            suffix: useOpus ? "opus" : t.suffix,
          })),
          state.offlineWifiOnly,
          "precache",
          state.cacheStats.quotaBytes
        );
        return;
      }

      for (const track of candidates) {
        if (runId !== preCacheGeneration) break;
        if (get().sessionStatus !== "authenticated") break;
        if (get().offlineTrackIds.includes(track.id)) continue;
        try {
          await get().downloadTrackOffline(track, undefined, { origin: "precache" });
        } catch {
          // Best-effort silent pre-caching; never interrupt playback
        }
      }
    },

    removeOfflineTracksBatch: async (trackIds) => {
      const offlineSet = new Set(get().offlineTrackIds);
      const targets = Array.from(new Set(trackIds)).filter((id) => offlineSet.has(id));
      let removed = 0;
      for (const id of targets) {
        try {
          await get().removeOfflineDownload(id);
          removed += 1;
        } catch {
          // continue removing remaining items
        }
      }
      return removed;
    },

    togglePlaylistOfflineSync: async (playlistId) => {
      const current = get().syncedOfflinePlaylistIds;
      const exists = current.includes(playlistId);
      const next = exists ? current.filter((id) => id !== playlistId) : [...current, playlistId];
      persistSyncedPlaylistIds(next);
      set({ syncedOfflinePlaylistIds: next });
      if (!exists) {
        await get().syncOfflinePlaylists();
      }
    },

    syncOfflinePlaylists: async () => {
      const syncedIds = get().syncedOfflinePlaylistIds;
      if (syncedIds.length === 0) return;
      const client = getActiveSubsonicClient();
      if (!client) return;
      const offlineSet = new Set(get().offlineTrackIds);
      const toDownload: Track[] = [];
      for (const pid of syncedIds) {
        try {
          const tracks = await client.getPlaylistTracks(pid);
          for (const t of tracks) {
            if (!offlineSet.has(t.id) && t.source === "navidrome") {
              offlineSet.add(t.id);
              toDownload.push(t);
            }
          }
        } catch {
          // ignore unavailable playlists during background sync
        }
      }
      if (toDownload.length > 0) {
        if (isAndroidTauriRuntime()) {
          const useOpus = !IS_GAMIFY_LITE && get().autoOfflineConfig.cacheFormat === "opus_160";
          enqueueAndroidOfflineSync(
            toDownload.map((t) => ({
              id: t.id,
              url: useOpus
                ? client.getOfflineCacheUrl(t.id, "opus_160")
                : client.getDownloadUrl(t.id, get().offlineDownloadQuality),
              title: t.title,
              artist: t.artist,
              album: t.album,
              durationSecs: t.durationSecs,
              suffix: useOpus ? "opus" : t.suffix,
            })),
            get().offlineWifiOnly
          );
        } else {
          await get().downloadTracksBatch(toDownload);
        }
      }
    },

    clearOfflineCache: async () => {
      const startStatus = get().sessionStatus;
      get().cancelDownloads();
      const epoch = nextOfflineMutationEpoch();
      await clearOfflineCacheStorage();
      const postStatus = get().sessionStatus;
      if (postStatus === "unauthenticated" || postStatus === "guest_jam") {
        revokeAllObjectUrls();
        return;
      }
      if (
        epoch !== offlineMutationEpoch ||
        postStatus !== startStatus ||
        postStatus === "authenticating"
      ) {
        return;
      }
      reconcileOfflineTracks([], 0);
    },

    importLocalFiles: async (files) => {
      const startStatus = get().sessionStatus;
      if (
        startStatus === "unauthenticated" ||
        startStatus === "authenticating" ||
        startStatus === "guest_jam"
      ) {
        return 0;
      }
      const epoch = nextOfflineMutationEpoch();
      const importController =
        typeof AbortController !== "undefined" ? new AbortController() : null;
      activeImportController = importController;
      const isLoggedOutOrGuest = () => {
        const status = get().sessionStatus;
        return status === "unauthenticated" || status === "guest_jam";
      };
      const shouldAbortImport = () =>
        Boolean(
          importController?.signal.aborted ||
            epoch !== offlineMutationEpoch ||
            get().sessionStatus !== startStatus
        );
      try {
        let imported: Track[];
        try {
          imported = await importLocalAudioFiles(files, {
            shouldAbort: shouldAbortImport,
            signal: importController?.signal,
          });
        } catch (err) {
          if (isAbortError(err)) {
            if (isLoggedOutOrGuest()) {
              revokeAllObjectUrls();
            }
            return 0;
          }
          throw err;
        }
        const postImportStatus = get().sessionStatus;
        if (postImportStatus === "unauthenticated" || postImportStatus === "guest_jam") {
          revokeAllObjectUrls();
          return 0;
        }
        if (epoch !== offlineMutationEpoch || postImportStatus !== startStatus) {
          return 0;
        }
        if (imported.length === 0) return 0;
        const { tracks: localTracks, totalBytes } = await listLocalPrivateTracks();
        const postListStatus = get().sessionStatus;
        if (postListStatus === "unauthenticated" || postListStatus === "guest_jam") {
          revokeAllObjectUrls();
          return 0;
        }
        if (epoch !== offlineMutationEpoch || postListStatus !== startStatus) {
          return 0;
        }
        set((s) => {
          const allTracks = [...imported, ...s.tracks];
          const localAlbums = deriveAlbumsFromLocalTracks(localTracks);
          const existingNonLocalAlbums = s.albums.filter((a) => !a.id.startsWith("local-album-"));
          const mergedAlbums = [...localAlbums, ...existingNonLocalAlbums];
          return {
            localTracks,
            tracks: allTracks,
            albums: mergedAlbums,
            artists: mergeArtists(s.artists, imported, mergedAlbums),
            localStorageBytes: totalBytes,
            cacheStats: {
              ...s.cacheStats,
              localTrackCount: localTracks.length,
              localStorageBytes: totalBytes,
            },
          };
        });
        return imported.length;
      } finally {
        if (activeImportController === importController) {
          activeImportController = null;
        }
      }
    },

    linkLocalFolder: async () => {
      const localFolders = getNativeBridge().localFolders;
      if (!localFolders?.available || !localFolders.pickAndLink) {
        return { count: 0, canceled: true };
      }
      const res = await localFolders.pickAndLink();
      if (res.canceled) {
        return { count: 0, canceled: true };
      }
      await get().refreshLocalLibrary();
      return { count: res.tracks.length, folder: res.addedFolder, canceled: false };
    },

    refreshLocalLibrary: async () => {
      const startStatus = get().sessionStatus;
      if (
        startStatus === "unauthenticated" ||
        startStatus === "authenticating" ||
        startStatus === "guest_jam"
      ) {
        return 0;
      }
      const { tracks: localTracks, totalBytes } = await listLocalPrivateTracks();
      if (get().sessionStatus !== startStatus) return 0;

      const validLocalIds = new Set(localTracks.map((t) => t.id));
      set((s) => {
        const existingNonLocal = s.tracks.filter((t) => t.source !== "local_private");
        const allTracks = [...localTracks, ...existingNonLocal];
        const localAlbums = deriveAlbumsFromLocalTracks(localTracks);
        const existingNonLocalAlbums = s.albums.filter((a) => !a.id.startsWith("local-album-"));
        const mergedAlbums = [...localAlbums, ...existingNonLocalAlbums];

        // Rebuild artists cleanly so deleted/moved local tracks don't leave ghost local artists
        const nonLocalArtists = s.artists.filter((a) => !a.id.startsWith("local-artist-"));
        const mergedArtists = mergeArtists(nonLocalArtists, localTracks, mergedAlbums);

        // Keep selectedAlbum in sync if viewing a local album whose tracks changed or were all deleted
        let nextSelectedAlbum = s.selectedAlbum;
        if (nextSelectedAlbum && nextSelectedAlbum.id.startsWith("local-album-")) {
          const updatedAlb = localAlbums.find((a) => a.id === nextSelectedAlbum!.id);
          nextSelectedAlbum = updatedAlb ?? null;
        }

        // Prune deleted/moved local tracks from the live queue safely
        const filteredQueue = s.queue.filter(
          (t) => t.source !== "local_private" || validLocalIds.has(t.id)
        );
        const nextQueueIndex =
          filteredQueue.length === 0
            ? 0
            : Math.max(0, Math.min(filteredQueue.length - 1, s.queueIndex));

        return {
          localTracks,
          tracks: allTracks,
          albums: mergedAlbums,
          artists: mergedArtists,
          selectedAlbum: nextSelectedAlbum,
          queue: filteredQueue,
          queueIndex: nextQueueIndex,
          localStorageBytes: totalBytes,
          cacheStats: {
            ...s.cacheStats,
            localTrackCount: localTracks.length,
            localStorageBytes: totalBytes,
          },
        };
      });
      return localTracks.length;
    },

    removeLocalTrack: async (trackId) => {
      const startStatus = get().sessionStatus;
      if (
        startStatus === "unauthenticated" ||
        startStatus === "authenticating" ||
        startStatus === "guest_jam"
      ) {
        return;
      }
      const epoch = nextOfflineMutationEpoch();
      await deleteLocalPrivateTrack(trackId);
      const midStatus = get().sessionStatus;
      if (midStatus === "unauthenticated" || midStatus === "guest_jam") {
        revokeAllObjectUrls();
        return;
      }
      if (epoch !== offlineMutationEpoch || midStatus !== startStatus) return;
      const { tracks: localTracks, totalBytes } = await listLocalPrivateTracks();
      const postStatus = get().sessionStatus;
      if (postStatus === "unauthenticated" || postStatus === "guest_jam") {
        revokeAllObjectUrls();
        return;
      }
      if (epoch !== offlineMutationEpoch || postStatus !== startStatus) return;

      const remainingLocal = localTracks.filter((t) => t.id !== trackId);
      const validLocalIds = new Set(remainingLocal.map((t) => t.id));
      set((s) => {
        const existingNonLocal = s.tracks.filter(
          (t) => t.source !== "local_private" && t.id !== trackId
        );
        const allTracks = [...remainingLocal, ...existingNonLocal];
        const localAlbums = deriveAlbumsFromLocalTracks(remainingLocal);
        const existingNonLocalAlbums = s.albums.filter((a) => !a.id.startsWith("local-album-"));
        const mergedAlbums = [...localAlbums, ...existingNonLocalAlbums];
        const nonLocalArtists = s.artists.filter((a) => !a.id.startsWith("local-artist-"));
        const mergedArtists = mergeArtists(nonLocalArtists, remainingLocal, mergedAlbums);

        let nextSelectedAlbum = s.selectedAlbum;
        if (nextSelectedAlbum && nextSelectedAlbum.id.startsWith("local-album-")) {
          nextSelectedAlbum = localAlbums.find((a) => a.id === nextSelectedAlbum!.id) ?? null;
        }

        const filteredQueue = s.queue.filter(
          (t) => t.id !== trackId && (t.source !== "local_private" || validLocalIds.has(t.id))
        );
        const nextQueueIndex =
          filteredQueue.length === 0
            ? 0
            : Math.max(0, Math.min(filteredQueue.length - 1, s.queueIndex));

        return {
          localTracks: remainingLocal,
          tracks: allTracks,
          albums: mergedAlbums,
          artists: mergedArtists,
          selectedAlbum: nextSelectedAlbum,
          queue: filteredQueue,
          queueIndex: nextQueueIndex,
          localStorageBytes: totalBytes,
          cacheStats: {
            ...s.cacheStats,
            localTrackCount: remainingLocal.length,
            localStorageBytes: totalBytes,
          },
        };
      });
    },

    uploadLocalTrack: async (trackId) => {
      const track = get().tracks.find((t) => t.id === trackId);
      if (!track) return;

      const stored = await getLocalPrivateBlob(trackId);
      const companionUrl = get().serverConfig.companionUrl?.trim();

      if (stored && companionUrl && get().companionConnected) {
        const filename = `${track.artist} - ${track.title}.${track.suffix || "flac"}`;
        const file = new File([stored.blob], filename, { type: stored.blob.type || "audio/flac" });
        await get().uploadFileToCompanion(file);
        return;
      }

      const job: IngestJob = {
        id: `job-${Date.now()}`,
        sourceLabel: `${track.artist} - ${track.title}.${(track.suffix || "flac").toLowerCase()}`,
        kind: "upload",
        status: "scanning",
        progressPct: 85,
        createdAt: "Just now",
      };
      set((s) => ({
        ingestJobs: [job, ...s.ingestJobs],
        tracks: s.tracks.map((t) => (t.id === trackId ? { ...t, source: "navidrome" } : t)),
      }));
    },
  };
};
