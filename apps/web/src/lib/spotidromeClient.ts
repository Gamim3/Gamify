import type { IngestJob, PlaylistSubscription } from "../types/music";

export interface ExternalBackendConfig {
  enabled: boolean;
  url: string;
  apiKey: string;
}

export interface SpotiDromeSearchSong {
  videoId?: string;
  video_id?: string;
  title: string;
  artist?: string;
  artists?: string;
  album?: string;
  duration?: string | number;
  duration_sec?: number;
  thumbnail?: string;
  url?: string;
}

export interface SpotiDromeSearchAlbum {
  browseId?: string;
  browse_id?: string;
  title: string;
  artist?: string;
  year?: string | number;
  thumbnail?: string;
  url?: string;
}

export interface SpotiDromeSearchResult {
  songs: SpotiDromeSearchSong[];
  albums: SpotiDromeSearchAlbum[];
  videos: SpotiDromeSearchSong[];
}

export function normalizeExternalUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function buildHeaders(apiKey: string, json = false): Record<string, string> {
  const h: Record<string, string> = {};
  const trimmed = apiKey.trim();
  if (trimmed) {
    h["Authorization"] = `Bearer ${trimmed}`;
    h["X-API-Key"] = trimmed;
  }
  if (json) {
    h["Content-Type"] = "application/json";
  }
  return h;
}

export const EXTERNAL_FETCH_TIMEOUT_MS = 15_000;

export function createExternalFetchTimeoutSignal(
  existing?: AbortSignal | null,
  timeoutMs = EXTERNAL_FETCH_TIMEOUT_MS
): AbortSignal | undefined {
  if (existing) return existing;
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

async function spotiFetch<T>(
  cfg: ExternalBackendConfig,
  path: string,
  init?: RequestInit
): Promise<T> {
  const base = normalizeExternalUrl(cfg.url);
  if (!base) throw new Error("SpotiDrome URL is not configured");
  const isJsonBody = Boolean(init?.body && typeof init.body === "string");
  const signal = createExternalFetchTimeoutSignal(init?.signal);
  const res = await fetch(`${base}${path}`, {
    ...init,
    ...(signal ? { signal } : {}),
    headers: {
      ...buildHeaders(cfg.apiKey, isJsonBody),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    let msg = `SpotiDrome HTTP ${res.status}`;
    try {
      const errData = (await res.json()) as { error?: string; message?: string };
      if (errData.error || errData.message) msg = errData.error || errData.message || msg;
    } catch {
      // ignore non-json error
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export async function testSpotiDromeConnection(
  cfg: ExternalBackendConfig
): Promise<{ ok: boolean; username?: string; error?: string }> {
  try {
    const data = await spotiFetch<{ user?: string; username?: string; authenticated?: boolean }>(
      cfg,
      "/session"
    );
    return {
      ok: true,
      username: data.user || data.username,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to reach SpotiDrome",
    };
  }
}

export async function searchSpotiDrome(
  cfg: ExternalBackendConfig,
  query: string,
  limit = 12
): Promise<SpotiDromeSearchResult> {
  const q = query.trim();
  if (!q) return { songs: [], albums: [], videos: [] };
  const params = new URLSearchParams({ q, limit: String(limit) });
  return spotiFetch<SpotiDromeSearchResult>(cfg, `/search?${params.toString()}`);
}

export async function downloadFromSpotiDrome(
  cfg: ExternalBackendConfig,
  opts: {
    url: string;
    playlistName?: string;
    isPlaylist?: boolean;
    syncPlaylist?: boolean;
    trackForSync?: boolean;
    album?: string;
    albumArtist?: string;
    label?: string;
  }
): Promise<{ job_id: string }> {
  return spotiFetch<{ job_id: string }>(cfg, "/ytmusic/download", {
    method: "POST",
    body: JSON.stringify({
      url: opts.url.trim(),
      playlist_name: opts.playlistName || "Gamify",
      is_playlist: Boolean(opts.isPlaylist),
      sync_playlist: opts.syncPlaylist ?? false,
      track_for_sync: opts.trackForSync ?? false,
      ...(opts.album ? { album: opts.album } : {}),
      ...(opts.albumArtist ? { album_artist: opts.albumArtist } : {}),
      ...(opts.label ? { label: opts.label } : {}),
    }),
  });
}

interface RawSpotiJob {
  id?: string;
  job_id?: string;
  label?: string;
  playlist_name?: string;
  url?: string;
  status?: string;
  done?: number;
  total?: number;
  progress?: number;
  created_at?: string;
  started_at?: string;
  error?: string;
}

function mapSpotiStatus(raw?: string): IngestJob["status"] {
  const s = (raw || "").toLowerCase();
  if (s === "done" || s === "completed" || s === "finished") return "completed";
  if (s === "failed" || s === "error" || s === "cancelled") return "failed";
  if (s === "scanning" || s === "syncing") return "scanning";
  if (s === "tagging") return "tagging";
  if (s === "running" || s === "downloading") return "downloading";
  return "queued";
}

export async function listSpotiDromeJobs(cfg: ExternalBackendConfig): Promise<IngestJob[]> {
  const raw = await spotiFetch<RawSpotiJob[] | Record<string, RawSpotiJob>>(cfg, "/jobs");
  const list: RawSpotiJob[] = Array.isArray(raw) ? raw : Object.values(raw || {});
  return list.slice(0, 40).map((j, idx) => {
    const status = mapSpotiStatus(j.status);
    const pct =
      status === "completed"
        ? 100
        : typeof j.progress === "number"
          ? Math.round(j.progress)
          : j.total && j.total > 0 && typeof j.done === "number"
            ? Math.min(99, Math.round((j.done / j.total) * 100))
            : status === "downloading"
              ? 35
              : 0;
    return {
      id: j.id || j.job_id || `spoti-${idx}`,
      sourceLabel: j.label || j.playlist_name || j.url || "SpotiDrome Job",
      kind: "youtube",
      status,
      progressPct: pct,
      createdAt: j.created_at || j.started_at || "SpotiDrome",
      error: j.error,
    };
  });
}

interface RawSpotiTracked {
  key?: string;
  name?: string;
  playlist_name?: string;
  url?: string;
  last_synced?: string;
  added_at?: string;
}

export async function listSpotiDromeTracked(
  cfg: ExternalBackendConfig
): Promise<PlaylistSubscription[]> {
  const raw = await spotiFetch<Record<string, RawSpotiTracked>>(cfg, "/tracked");
  return Object.entries(raw || {}).map(([key, item]) => ({
    id: item.key || key,
    url: item.url || item.name || item.playlist_name || key,
    format: "flac",
    intervalMins: 1440,
    lastSyncedAt: item.last_synced,
    createdAt: item.added_at || "SpotiDrome",
  }));
}

export async function deleteSpotiDromeTracked(
  cfg: ExternalBackendConfig,
  key: string
): Promise<void> {
  await spotiFetch<unknown>(cfg, `/tracked/${encodeURIComponent(key)}`, {
    method: "DELETE",
  });
}
