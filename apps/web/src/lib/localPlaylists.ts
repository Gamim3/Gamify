import type { PlaylistSummary, ServerConfig, Track, TransitionMode } from "../types/music";
import { buildFlowQueueBatch, samplePlaylistAnchors } from "./smartQueueFlowEngine";

export type LocalPlaylistOrigin = "local" | "imported_server";

export interface LocalPlaylist {
  id: string;
  name: string;
  description?: string;
  customCoverArt?: string;
  trackIds: string[];
  tracksSnapshot: Track[];
  origin: LocalPlaylistOrigin;
  sourceServerPlaylistId?: string;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export interface CompanionPlaylistSyncResponse {
  account: string;
  playlists: LocalPlaylist[];
  updatedAt: number;
}

export const LOCAL_PLAYLISTS_STORAGE_PREFIX = "gamify_local_playlists_v1:";
export const MAX_PLAYLIST_COVER_DATA_URL_BYTES = 360 * 1024;
export const MAX_PLAYLIST_COVER_URL_LEN = 2048;

const ALLOWED_COVER_DATA_URL_PREFIXES = [
  "data:image/jpeg;base64,",
  "data:image/png;base64,",
  "data:image/webp;base64,",
] as const;

/**
 * Strictly sanitizes custom playlist cover art URLs/data URLs.
 * Allows ONLY raster base64 data URLs (jpeg/png/webp, <= 360 KiB) or http(s):// URLs (<= 2048 chars).
 * Rejects SVG data URLs, javascript:, file:, control characters, and oversized payloads.
 */
export function sanitizePlaylistCoverArt(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return undefined;

  const lower = trimmed.toLowerCase();
  if (lower.startsWith("data:")) {
    if (trimmed.length > MAX_PLAYLIST_COVER_DATA_URL_BYTES) return undefined;
    const matchedPrefix = ALLOWED_COVER_DATA_URL_PREFIXES.find((prefix) =>
      lower.startsWith(prefix)
    );
    if (!matchedPrefix) return undefined;
    const base64Payload = trimmed.slice(matchedPrefix.length);
    if (!base64Payload || !/^[A-Za-z0-9+/=]+$/.test(base64Payload)) return undefined;
    return trimmed;
  }

  if (trimmed.length > MAX_PLAYLIST_COVER_URL_LEN) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return trimmed;
  } catch {
    return undefined;
  }
}

const listeners = new Set<() => void>();

export function subscribeLocalPlaylists(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emitLocalPlaylistsChanged(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  }
}

export function storageKeyForAccount(accountKey: string): string {
  const clean = accountKey.trim().toLowerCase() || "default";
  return `${LOCAL_PLAYLISTS_STORAGE_PREFIX}${clean}`;
}

/**
 * Derives a stable, account-isolated key for local-first playlists.
 */
export function getLocalPlaylistsAccountKey(
  config?: Partial<Pick<ServerConfig, "username" | "navidromeUrl" | "demoMode" | "localOnlyMode">> | null
): string {
  if (!config) return "default";
  if (config.demoMode) return "demo";
  if (config.localOnlyMode) return "local_only";
  const user = (config.username ?? "").trim().toLowerCase();
  const rawUrl = (config.navidromeUrl ?? "").trim().toLowerCase();
  let host = "";
  if (rawUrl) {
    try {
      host = new URL(rawUrl).host;
    } catch {
      host = rawUrl.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    }
  }
  if (user && host) return `${user}@${host}`;
  if (user) return user;
  if (host) return `anon@${host}`;
  return "default";
}

function generateLocalPlaylistId(): string {
  return `lpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeTrackSnapshot(raw: unknown): Track[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is Track =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as Track).id === "string" &&
      typeof (item as Track).title === "string"
  );
}

function normalizeLocalPlaylist(raw: unknown): LocalPlaylist | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!id) return null;
  const name = typeof obj.name === "string" ? obj.name : "";
  const origin: LocalPlaylistOrigin =
    obj.origin === "imported_server" ? "imported_server" : "local";
  const trackIds = Array.isArray(obj.trackIds)
    ? obj.trackIds.filter((t): t is string => typeof t === "string" && t.length > 0)
    : [];
  const tracksSnapshot = normalizeTrackSnapshot(obj.tracksSnapshot);
  const createdAt = typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt) ? obj.createdAt : 0;
  const updatedAt = typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt;
  const deletedAt =
    typeof obj.deletedAt === "number" && Number.isFinite(obj.deletedAt) ? obj.deletedAt : undefined;

  const sanitizedCoverArt = sanitizePlaylistCoverArt(obj.customCoverArt);

  return {
    id,
    name,
    ...(typeof obj.description === "string" && obj.description.length > 0
      ? { description: obj.description }
      : {}),
    trackIds,
    tracksSnapshot,
    origin,
    ...(typeof obj.sourceServerPlaylistId === "string" && obj.sourceServerPlaylistId.length > 0
      ? { sourceServerPlaylistId: obj.sourceServerPlaylistId }
      : {}),
    ...(sanitizedCoverArt ? { customCoverArt: sanitizedCoverArt } : {}),
    createdAt,
    updatedAt,
    ...(deletedAt !== undefined ? { deletedAt } : {}),
  };
}

/**
 * Loads ALL stored playlists (including deleted tombstones) for an account.
 */
export function loadAllLocalPlaylists(accountKey: string): LocalPlaylist[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(storageKeyForAccount(accountKey));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeLocalPlaylist)
      .filter((item): item is LocalPlaylist => item !== null);
  } catch {
    return [];
  }
}

/**
 * Loads active (non-deleted) playlists for an account.
 */
export function loadLocalPlaylists(accountKey: string): LocalPlaylist[] {
  return loadAllLocalPlaylists(accountKey).filter((p) => p.deletedAt === undefined);
}

/**
 * Persists the full list (including tombstones) for an account.
 */
export function saveLocalPlaylists(accountKey: string, playlists: LocalPlaylist[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(storageKeyForAccount(accountKey), JSON.stringify(playlists));
    emitLocalPlaylistsChanged();
  } catch {
    // ignore storage quota errors
  }
}

export function getLocalPlaylistById(accountKey: string, id: string): LocalPlaylist | null {
  return loadLocalPlaylists(accountKey).find((p) => p.id === id) ?? null;
}

function effectiveTimestamp(pl: LocalPlaylist): number {
  return Math.max(pl.updatedAt || 0, pl.deletedAt ?? 0);
}

/**
 * Pure Last-Write-Wins merge by `id` using `updatedAt`, honoring `deletedAt` tombstones.
 * On equal timestamps, a tombstone wins so deletions never resurrect across devices.
 */
export function mergeLocalPlaylists(
  local: LocalPlaylist[],
  remote: LocalPlaylist[]
): LocalPlaylist[] {
  const byId = new Map<string, LocalPlaylist>();

  for (const item of local) {
    byId.set(item.id, item);
  }

  for (const rem of remote) {
    const cur = byId.get(rem.id);
    if (!cur) {
      byId.set(rem.id, rem);
      continue;
    }
    const remTs = effectiveTimestamp(rem);
    const curTs = effectiveTimestamp(cur);
    if (remTs > curTs) {
      byId.set(rem.id, rem);
    } else if (remTs === curTs) {
      // Tombstone wins on tie so deletions propagate reliably
      if (rem.deletedAt !== undefined && cur.deletedAt === undefined) {
        byId.set(rem.id, rem);
      }
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    const diff = effectiveTimestamp(b) - effectiveTimestamp(a);
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });
}

export function createLocalPlaylist(
  accountKey: string,
  name: string,
  options?: {
    description?: string;
    tracks?: Track[];
    trackIds?: string[];
    now?: number;
  }
): LocalPlaylist {
  const now = options?.now ?? Date.now();
  const tracks = options?.tracks ?? [];
  const trackIds = options?.trackIds ?? tracks.map((t) => t.id);
  const created: LocalPlaylist = {
    id: generateLocalPlaylistId(),
    name: name.trim() || "Untitled Playlist",
    ...(options?.description?.trim() ? { description: options.description.trim() } : {}),
    trackIds,
    tracksSnapshot: tracks,
    origin: "local",
    createdAt: now,
    updatedAt: now,
  };
  const all = loadAllLocalPlaylists(accountKey);
  saveLocalPlaylists(accountKey, [created, ...all]);
  return created;
}

export function importServerPlaylist(
  accountKey: string,
  serverPlaylist: Pick<PlaylistSummary, "id" | "name" | "trackIds">,
  tracks: Track[],
  now = Date.now()
): LocalPlaylist {
  const all = loadAllLocalPlaylists(accountKey);
  const trackIds = tracks.length > 0 ? tracks.map((t) => t.id) : [...(serverPlaylist.trackIds ?? [])];
  const existingIdx = all.findIndex(
    (p) => p.origin === "imported_server" && p.sourceServerPlaylistId === serverPlaylist.id
  );

  if (existingIdx >= 0) {
    const prev = all[existingIdx];
    const restored: LocalPlaylist = {
      ...prev,
      name: serverPlaylist.name.trim() || prev.name,
      trackIds,
      tracksSnapshot: tracks,
      updatedAt: Math.max(now, effectiveTimestamp(prev) + 1),
      deletedAt: undefined,
    };
    const next = [...all];
    next[existingIdx] = restored;
    saveLocalPlaylists(accountKey, next);
    return restored;
  }

  const imported: LocalPlaylist = {
    id: generateLocalPlaylistId(),
    name: serverPlaylist.name.trim() || "Imported Playlist",
    trackIds,
    tracksSnapshot: tracks,
    origin: "imported_server",
    sourceServerPlaylistId: serverPlaylist.id,
    createdAt: now,
    updatedAt: now,
  };
  saveLocalPlaylists(accountKey, [imported, ...all]);
  return imported;
}

/**
 * Soft-deletes a local playlist by setting a `deletedAt` tombstone.
 * Never touches or deletes anything on Navidrome / Jellyfin / Plex.
 */
export function removeLocalPlaylist(
  accountKey: string,
  id: string,
  now = Date.now()
): LocalPlaylist | null {
  const all = loadAllLocalPlaylists(accountKey);
  const idx = all.findIndex((p) => p.id === id);
  if (idx < 0) return null;
  const prev = all[idx];
  const ts = Math.max(now, effectiveTimestamp(prev) + 1);
  const tombstoned: LocalPlaylist = {
    ...prev,
    updatedAt: ts,
    deletedAt: ts,
  };
  const next = [...all];
  next[idx] = tombstoned;
  saveLocalPlaylists(accountKey, next);
  return tombstoned;
}

export function updateLocalPlaylist(
  accountKey: string,
  id: string,
  patch: {
    name?: string;
    description?: string;
    trackIds?: string[];
    tracksSnapshot?: Track[];
  },
  now = Date.now()
): LocalPlaylist | null {
  const all = loadAllLocalPlaylists(accountKey);
  const idx = all.findIndex((p) => p.id === id && p.deletedAt === undefined);
  if (idx < 0) return null;
  const prev = all[idx];
  const ts = Math.max(now, effectiveTimestamp(prev) + 1);
  const updated: LocalPlaylist = {
    ...prev,
    ...(patch.name !== undefined ? { name: patch.name.trim() || prev.name } : {}),
    ...(patch.description !== undefined
      ? { description: patch.description.trim() || undefined }
      : {}),
    ...(patch.trackIds !== undefined ? { trackIds: patch.trackIds } : {}),
    ...(patch.tracksSnapshot !== undefined ? { tracksSnapshot: patch.tracksSnapshot } : {}),
    updatedAt: ts,
  };
  const next = [...all];
  next[idx] = updated;
  saveLocalPlaylists(accountKey, next);
  return updated;
}

export function renameLocalPlaylist(
  accountKey: string,
  id: string,
  newName: string,
  now = Date.now()
): LocalPlaylist | null {
  const clean = newName.trim();
  if (!clean) return null;
  return updateLocalPlaylist(accountKey, id, { name: clean }, now);
}

export function resolveLocalPlaylistTracks(pl: LocalPlaylist, libraryTracks: Track[]): Track[] {
  const libById = new Map(libraryTracks.map((t) => [t.id, t]));
  const snapById = new Map(pl.tracksSnapshot.map((t) => [t.id, t]));
  if (pl.trackIds.length > 0) {
    return pl.trackIds
      .map((id) => libById.get(id) ?? snapById.get(id))
      .filter((t): t is Track => Boolean(t));
  }
  return pl.tracksSnapshot.map((t) => libById.get(t.id) ?? t);
}

function formatDurationCompact(totalSecs: number): string {
  const mins = Math.round(totalSecs / 60);
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return hrs > 0 ? `${hrs}h ${rem}m` : `${rem}m`;
}

export function setLocalPlaylistCoverArt(
  accountKey: string,
  playlistId: string,
  customCoverArt: string | null
): LocalPlaylist | null {
  const all = loadAllLocalPlaylists(accountKey);
  const idx = all.findIndex((p) => p.id === playlistId && !p.deletedAt);
  if (idx === -1) return null;
  const clean = sanitizePlaylistCoverArt(customCoverArt);
  const updated: LocalPlaylist = {
    ...all[idx],
    customCoverArt: clean,
    updatedAt: Date.now(),
  };
  const next = [...all];
  next[idx] = updated;
  saveLocalPlaylists(accountKey, next);
  return updated;
}

export function toPlaylistSummary(pl: LocalPlaylist, libraryTracks: Track[] = []): PlaylistSummary {
  const resolved = resolveLocalPlaylistTracks(pl, libraryTracks);
  const totalSecs = resolved.reduce((sum, t) => sum + (t.durationSecs || 0), 0);
  const coverArtUrl = pl.customCoverArt || resolved.find((t) => t.coverArtUrl)?.coverArtUrl || "";
  return {
    id: pl.id,
    name: pl.name,
    songCount: pl.trackIds.length || resolved.length,
    durationLabel: resolved.length > 0 ? formatDurationCompact(totalSecs) : "0m",
    coverArtUrl,
    trackIds: pl.trackIds,
  };
}

/**
 * Syncs the current account's local-first playlists (including tombstones) with Companion.
 * Gracefully no-ops offline or when Companion is unconfigured / unreachable.
 */
export async function syncPlaylistsWithCompanion(
  companionBase: string | undefined,
  headers: Record<string, string>,
  accountKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ synced: boolean; playlists: LocalPlaylist[]; updatedAt?: number }> {
  const localAll = loadAllLocalPlaylists(accountKey);
  const activeLocal = localAll.filter((p) => p.deletedAt === undefined);
  const base = companionBase?.trim().replace(/\/+$/, "");
  if (!base) {
    return { synced: false, playlists: activeLocal };
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return { synced: false, playlists: activeLocal };
  }

  try {
    const res = await fetchImpl(`${base}/api/v1/playlists/sync`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify({ playlists: localAll }),
    });
    if (!res.ok) {
      return { synced: false, playlists: activeLocal };
    }
    const data = (await res.json()) as Partial<CompanionPlaylistSyncResponse>;
    const remoteList = Array.isArray(data.playlists)
      ? data.playlists
          .map(normalizeLocalPlaylist)
          .filter((item): item is LocalPlaylist => item !== null)
      : [];
    const merged = mergeLocalPlaylists(loadAllLocalPlaylists(accountKey), remoteList);
    saveLocalPlaylists(accountKey, merged);
    return {
      synced: true,
      playlists: merged.filter((p) => p.deletedAt === undefined),
      updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : undefined,
    };
  } catch {
    return { synced: false, playlists: activeLocal };
  }
}

// ============================================================================
// Upgrade #20: Per-Playlist Transition Memory & Playlist "Magic Enhance"
// ============================================================================

export type PlaylistTransitionPref = "default" | "flowmix" | "gapless";

export interface PlaylistPreferencesRecord {
  transitionMode: PlaylistTransitionPref;
  updatedAt: number;
}

export const PLAYLIST_PREFS_STORAGE_KEY = "playlistPrefs_v1";

const playlistPlaybackQueues = new WeakMap<readonly Track[], string>();

/**
 * Associates a queue array instance with its originating playlist ID so `playbackSlice`
 * can apply per-playlist transition memory without clobbering the user's global `transitionMode`.
 */
export function registerPlaylistPlaybackQueue(
  tracks: readonly Track[] | null | undefined,
  playlistId: string | null | undefined
): void {
  const cleanId = playlistId?.trim();
  if (!tracks || tracks.length === 0 || !cleanId) return;
  playlistPlaybackQueues.set(tracks, cleanId);
}

export function peekPlaylistPlaybackQueue(
  tracks: readonly Track[] | null | undefined
): string | null {
  if (!tracks) return null;
  return playlistPlaybackQueues.get(tracks) ?? null;
}

function isValidPlaylistTransitionPref(val: unknown): val is PlaylistTransitionPref {
  return val === "default" || val === "flowmix" || val === "gapless";
}

export function loadAllPlaylistPrefs(): Record<string, PlaylistPreferencesRecord> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(PLAYLIST_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, PlaylistPreferencesRecord> = {};
    for (const [id, rec] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        rec &&
        typeof rec === "object" &&
        isValidPlaylistTransitionPref((rec as { transitionMode?: unknown }).transitionMode)
      ) {
        const typed = rec as { transitionMode: PlaylistTransitionPref; updatedAt?: unknown };
        out[id] = {
          transitionMode: typed.transitionMode,
          updatedAt: typeof typed.updatedAt === "number" ? typed.updatedAt : 0,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function getPlaylistTransitionPref(
  playlistId: string | null | undefined
): PlaylistTransitionPref {
  if (!playlistId) return "default";
  const all = loadAllPlaylistPrefs();
  return all[playlistId]?.transitionMode ?? "default";
}

export function setPlaylistTransitionPref(
  playlistId: string,
  mode: PlaylistTransitionPref
): PlaylistTransitionPref {
  const safeMode: PlaylistTransitionPref = isValidPlaylistTransitionPref(mode) ? mode : "default";
  if (!playlistId || typeof localStorage === "undefined") return safeMode;
  try {
    const all = loadAllPlaylistPrefs();
    if (safeMode === "default") {
      delete all[playlistId];
    } else {
      all[playlistId] = { transitionMode: safeMode, updatedAt: Date.now() };
    }
    localStorage.setItem(PLAYLIST_PREFS_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // ignore storage errors
  }
  return safeMode;
}

export function resolveEffectiveTransitionMode(
  playlistPref: PlaylistTransitionPref,
  fallbackMode: TransitionMode
): TransitionMode {
  if (playlistPref === "flowmix") return "auto_mix";
  if (playlistPref === "gapless") return "gapless";
  return fallbackMode;
}

export interface MagicEnhancedEntry {
  track: Track;
  isMagicSuggestion: boolean;
  /** Original index in `playlistTracks` for non-suggestion entries, or insertion anchor index for suggestions. */
  playlistIndex: number;
}

/**
 * Non-destructively weaves 1 high-scoring Gamify Flow v2 suggestion after every `everyN` (default 3)
 * playlist tracks without mutating the underlying playlist.
 */
export function buildMagicEnhancedPlaylist(
  playlistTracks: readonly Track[],
  catalog: readonly Track[],
  options?: {
    everyN?: number;
    dismissedIds?: ReadonlySet<string>;
    rolloutSeed?: number | string;
    playlistId?: string | null;
  }
): MagicEnhancedEntry[] {
  const baseEntries: MagicEnhancedEntry[] = playlistTracks.map((track, idx) => ({
    track,
    isMagicSuggestion: false,
    playlistIndex: idx,
  }));

  if (playlistTracks.length === 0 || catalog.length === 0) {
    return baseEntries;
  }

  const everyN = Math.max(1, Math.floor(options?.everyN ?? 3));
  const neededSuggestions = Math.max(1, Math.floor(playlistTracks.length / everyN));
  const existingIds = new Set(playlistTracks.map((t) => t.id));
  const dismissedIds = options?.dismissedIds ?? new Set<string>();

  const candidateCatalog = catalog.filter(
    (t) => t?.id && !existingIds.has(t.id) && !dismissedIds.has(t.id)
  );
  if (candidateCatalog.length === 0) {
    return baseEntries;
  }

  const anchors = samplePlaylistAnchors(playlistTracks, 5);
  const suggestions = buildFlowQueueBatch(
    anchors[0] ?? playlistTracks[0],
    candidateCatalog,
    [...playlistTracks],
    [],
    "balanced",
    neededSuggestions,
    {
      originalSeed: anchors[0] ?? playlistTracks[0],
      seedContext: {
        kind: "playlist",
        playlistId: options?.playlistId ?? null,
        playlistAnchors: anchors,
      },
      rolloutSeed: options?.rolloutSeed ?? `magic-enhance:${options?.playlistId ?? "pl"}:${playlistTracks.length}`,
      jitter: 4,
    }
  );

  if (suggestions.length === 0) {
    return baseEntries;
  }

  const woven: MagicEnhancedEntry[] = [];
  let suggIdx = 0;

  for (let i = 0; i < playlistTracks.length; i++) {
    woven.push({
      track: playlistTracks[i],
      isMagicSuggestion: false,
      playlistIndex: i,
    });
    const isWeaveSlot = (i + 1) % everyN === 0;
    if (isWeaveSlot && suggIdx < suggestions.length) {
      woven.push({
        track: suggestions[suggIdx++],
        isMagicSuggestion: true,
        playlistIndex: i + 1,
      });
    }
  }

  // If playlist has < everyN tracks, append 1 suggestion at the end
  if (suggIdx === 0 && suggestions.length > 0) {
    woven.push({
      track: suggestions[0],
      isMagicSuggestion: true,
      playlistIndex: playlistTracks.length,
    });
  }

  return woven;
}
