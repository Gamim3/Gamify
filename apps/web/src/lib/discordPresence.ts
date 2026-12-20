import type { Track } from "../types/music";

export const DEFAULT_DISCORD_CLIENT_ID = "1578909055500550287";

export interface DiscordRpcConfig {
  enabled: boolean;
  clientId: string;
  showCoverArt: boolean;
  clearOnPause: boolean;
}

export interface DiscordRpcRuntimeStatus {
  mode: "tauri_ipc" | "web_mediasession";
  connected: boolean;
  error?: string;
}

interface TauriInternals {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

function getTauriInvoke(): TauriInternals["invoke"] | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as { __TAURI_INTERNALS__?: TauriInternals };
  return typeof win.__TAURI_INTERNALS__?.invoke === "function"
    ? win.__TAURI_INTERNALS__.invoke
    : null;
}

export function isDesktopTauriRuntime(): boolean {
  if (getTauriInvoke() === null) return false;
  if (typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "")) {
    return false;
  }
  return true;
}

// Cache public 600x600 iTunes album covers so Discord CDN can render art without Navidrome auth
const coverCache = new Map<string, string | null>();
const coverInFlight = new Map<string, Promise<string | null>>();

async function resolvePublicCoverArt(track: Track): Promise<string | null> {
  const key = `${track.artist.toLowerCase()}::${(track.album || track.title).toLowerCase()}`;
  if (coverCache.has(key)) {
    return coverCache.get(key) ?? null;
  }
  const existing = coverInFlight.get(key);
  if (existing) return existing;

  const task = (async () => {
    try {
      const term = [track.artist, track.album || track.title].filter(Boolean).join(" ").trim();
      if (!term) return null;
      const res = await fetch(
        `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=1`
      );
      if (!res.ok) return null;
      const data = (await res.json()) as {
        results?: Array<{ artworkUrl100?: string }>;
      };
      const raw = data.results?.[0]?.artworkUrl100;
      const art = raw ? raw.replace(/100x100bb/i, "600x600bb") : null;
      coverCache.set(key, art);
      return art;
    } catch {
      coverCache.set(key, null);
      return null;
    } finally {
      coverInFlight.delete(key);
    }
  })();

  coverInFlight.set(key, task);
  return task;
}

let lastSentSignature = "";
let lastSentPosSec = -1;
let lastSentTs = 0;

export async function clearDiscordPresence(): Promise<void> {
  lastSentSignature = "";
  lastSentPosSec = -1;
  const invoke = getTauriInvoke();
  if (invoke) {
    await invoke("discord_rpc_clear").catch(() => {});
  }
}

export async function syncDiscordPresence(params: {
  config: DiscordRpcConfig;
  track: Track | null;
  isPlaying: boolean;
  positionSec: number;
  durationSec: number;
}): Promise<void> {
  const { config, track, isPlaying, positionSec, durationSec } = params;

  // navigator.mediaSession playbackState & throttled setPositionState (with true playbackRate)
  // are owned exclusively by audioEngine.ts so we never clobber them here.
  const invoke = getTauriInvoke();
  if (!invoke) return;

  if (!config.enabled || !track || (!isPlaying && config.clearOnPause)) {
    if (lastSentSignature !== "") {
      await clearDiscordPresence();
    }
    return;
  }

  const clientId = config.clientId.trim() || DEFAULT_DISCORD_CLIENT_ID;
  if (!clientId) return;

  const sig = `${clientId}|${track.id}|${isPlaying ? 1 : 0}|${config.showCoverArt ? 1 : 0}`;
  const now = Date.now();
  const expectedPos =
    lastSentPosSec >= 0 && isPlaying ? lastSentPosSec + (now - lastSentTs) / 1000 : lastSentPosSec;
  const seekDrift = lastSentPosSec >= 0 ? Math.abs(positionSec - expectedPos) : 999;

  if (sig === lastSentSignature && seekDrift < 3.5) {
    return;
  }

  lastSentSignature = sig;
  lastSentPosSec = positionSec;
  lastSentTs = now;

  let coverUrl: string | undefined;
  if (config.showCoverArt) {
    const resolved = await resolvePublicCoverArt(track);
    if (resolved) coverUrl = resolved;
  }

  await invoke("discord_rpc_update", {
    payload: {
      clientId,
      title: track.title,
      artist: track.artist || "Unknown Artist",
      album: track.album || undefined,
      coverUrl,
      isPlaying,
      positionSec: Number.isFinite(positionSec) ? positionSec : 0,
      durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : track.durationSecs || 0,
    },
  }).catch(() => {});
}

export async function getDiscordRpcStatus(): Promise<DiscordRpcRuntimeStatus> {
  const invoke = getTauriInvoke();
  if (!invoke) {
    return {
      mode: "web_mediasession",
      connected: typeof navigator !== "undefined" && "mediaSession" in navigator,
    };
  }
  try {
    const res = await invoke<{
      supported: boolean;
      connected: boolean;
      error?: string | null;
    }>("discord_rpc_status");
    return {
      mode: "tauri_ipc",
      connected: Boolean(res.connected),
      error: res.error || undefined,
    };
  } catch (err) {
    return {
      mode: "tauri_ipc",
      connected: false,
      error: err instanceof Error ? err.message : "IPC unavailable",
    };
  }
}
