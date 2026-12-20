import {
  createExternalFetchTimeoutSignal,
  normalizeExternalUrl,
  type ExternalBackendConfig,
} from "./spotidromeClient";

const JAMIDROME_SESSION_KEY = "gamify_jamidrome_session_v1";

function generateSecureSessionId(): string {
  const c = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (c && typeof c.randomUUID === "function") {
    return `gamify-${c.randomUUID()}`;
  }
  if (c && typeof c.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    c.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `gamify-${hex}`;
  }
  return `gamify-fallback-${Date.now().toString(36)}`;
}

export function getJamidromeSessionId(): string {
  if (typeof localStorage === "undefined") return "gamify-web";
  try {
    let id = localStorage.getItem(JAMIDROME_SESSION_KEY);
    if (!id) {
      id = generateSecureSessionId();
      localStorage.setItem(JAMIDROME_SESSION_KEY, id);
    }
    return id;
  } catch {
    return "gamify-web";
  }
}

export interface JamidromeQueueItem {
  id: string;
  title: string;
  artist?: string;
  album?: string;
  duration?: number;
  status?: string;
  requested_by?: string;
  votes?: number;
  upvoted?: boolean;
  skip_votes?: number;
  skip_votes_needed?: number;
  voted_skip?: boolean;
  thumbnail?: string;
  cover_url?: string;
  video_id?: string;
  source?: string;
}

export interface JamidromeQueueResponse {
  now_playing?: JamidromeQueueItem | null;
  queue: JamidromeQueueItem[];
  history?: JamidromeQueueItem[];
  paused?: boolean;
  is_host?: boolean;
  speaker_active?: boolean;
  guest_count?: number;
}

export interface JamidromeSearchItem {
  video_id: string;
  url: string;
  title: string;
  artist?: string;
  album?: string;
  duration?: number;
  thumbnail?: string;
}

function buildHeaders(apiKey: string, json = false): Record<string, string> {
  const h: Record<string, string> = {
    "X-Jam-Session": getJamidromeSessionId(),
  };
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

async function jamiFetch<T>(
  cfg: ExternalBackendConfig,
  path: string,
  init?: RequestInit
): Promise<T> {
  const base = normalizeExternalUrl(cfg.url);
  if (!base) throw new Error("Jamidrome URL is not configured");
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
    let msg = `Jamidrome HTTP ${res.status}`;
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

export function jamidromeCoverUrl(cfg: ExternalBackendConfig, item: JamidromeQueueItem): string | undefined {
  if (
    item.thumbnail &&
    (item.thumbnail.startsWith("https://") || item.thumbnail.startsWith("http://"))
  ) {
    return item.thumbnail;
  }
  const base = normalizeExternalUrl(cfg.url);
  if (!base || !item.id) return undefined;
  return `${base}/cover/${encodeURIComponent(item.id)}`;
}

export async function testJamidromeConnection(
  cfg: ExternalBackendConfig
): Promise<{ ok: boolean; error?: string }> {
  try {
    await jamiFetch<Record<string, unknown>>(cfg, "/config");
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to reach Jamidrome",
    };
  }
}

export async function getJamidromeQueue(
  cfg: ExternalBackendConfig
): Promise<JamidromeQueueResponse> {
  return jamiFetch<JamidromeQueueResponse>(cfg, "/queue");
}

export async function searchJamidrome(
  cfg: ExternalBackendConfig,
  query: string
): Promise<JamidromeSearchItem[]> {
  const q = query.trim();
  if (!q) return [];
  const data = await jamiFetch<{ results?: JamidromeSearchItem[] }>(
    cfg,
    `/search?q=${encodeURIComponent(q)}`
  );
  return data.results ?? [];
}

export async function addJamidromeTrack(
  cfg: ExternalBackendConfig,
  item: JamidromeSearchItem,
  requestedBy?: string
): Promise<JamidromeQueueItem> {
  return jamiFetch<JamidromeQueueItem>(cfg, "/queue/add", {
    method: "POST",
    body: JSON.stringify({
      video_id: item.video_id,
      url: item.url,
      title: item.title,
      artist: item.artist,
      album: item.album,
      duration: item.duration,
      thumbnail: item.thumbnail,
      ...(requestedBy ? { requested_by: requestedBy } : {}),
    }),
  });
}

export async function addJamidromeLibraryTrack(
  cfg: ExternalBackendConfig,
  songId: string,
  requestedBy?: string
): Promise<JamidromeQueueItem> {
  return jamiFetch<JamidromeQueueItem>(cfg, "/queue/add-library", {
    method: "POST",
    body: JSON.stringify({
      song_id: songId,
      ...(requestedBy ? { requested_by: requestedBy } : {}),
    }),
  });
}

export async function upvoteJamidromeItem(
  cfg: ExternalBackendConfig,
  itemId: string
): Promise<void> {
  await jamiFetch<unknown>(cfg, `/queue/${encodeURIComponent(itemId)}/upvote`, {
    method: "POST",
  });
}

export async function voteSkipJamidromeItem(
  cfg: ExternalBackendConfig,
  itemId: string
): Promise<void> {
  await jamiFetch<unknown>(cfg, `/queue/${encodeURIComponent(itemId)}/vote-skip`, {
    method: "POST",
  });
}

export async function requeueJamidromeHistory(
  cfg: ExternalBackendConfig,
  itemId: string
): Promise<void> {
  await jamiFetch<unknown>(cfg, `/history/${encodeURIComponent(itemId)}/requeue`, {
    method: "POST",
  });
}

export async function jamidromePause(cfg: ExternalBackendConfig): Promise<void> {
  await jamiFetch<unknown>(cfg, "/player/pause", { method: "POST" });
}

export async function jamidromeResume(cfg: ExternalBackendConfig): Promise<void> {
  await jamiFetch<unknown>(cfg, "/player/resume", { method: "POST" });
}

export async function jamidromeAdvance(cfg: ExternalBackendConfig): Promise<void> {
  await jamiFetch<unknown>(cfg, "/player/advance", { method: "POST" });
}

export async function jamidromeRemove(cfg: ExternalBackendConfig, itemId: string): Promise<void> {
  await jamiFetch<unknown>(cfg, `/queue/${encodeURIComponent(itemId)}/remove`, {
    method: "POST",
  });
}
