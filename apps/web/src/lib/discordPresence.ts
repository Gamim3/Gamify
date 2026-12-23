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

// Cache public album covers per artist+album so Discord CDN can render art without Navidrome auth
// Never uploads local user files; uses a 3-stage public metadata fallback chain:
// (a) iTunes Search entity=song, (b) iTunes Search entity=album, (c) MusicBrainz -> Cover Art Archive
const MUSICBRAINZ_USER_AGENT = "Gamify/2.7.1 (https://github.com/Gamime/gamify)";
const coverCache = new Map<string, string | null>();
const coverInFlight = new Map<string, Promise<string | null>>();

export function clearPublicCoverArtCache(): void {
  coverCache.clear();
  coverInFlight.clear();
}

async function fetchItunesArtwork(term: string, entity: "song" | "album"): Promise<string | null> {
  const cleanTerm = term.trim();
  if (!cleanTerm) return null;
  try {
    const res = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(cleanTerm)}&entity=${entity}&limit=1`
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      results?: Array<{ artworkUrl100?: string }>;
    };
    const raw = data.results?.[0]?.artworkUrl100;
    return raw ? raw.replace(/100x100bb/i, "600x600bb") : null;
  } catch {
    return null;
  }
}

function escapeMusicBrainzTerm(value: string): string {
  return value.replace(/["\\]/g, "\\$&");
}

async function fetchMusicBrainzCoverArt(artist: string, release: string): Promise<string | null> {
  const parts: string[] = [];
  if (release) parts.push(`release:"${escapeMusicBrainzTerm(release)}"`);
  if (artist) parts.push(`artist:"${escapeMusicBrainzTerm(artist)}"`);
  if (parts.length === 0) return null;

  try {
    const query = parts.join(" AND ");
    const mbRes = await fetch(
      `https://musicbrainz.org/ws/2/release/?query=${encodeURIComponent(query)}&fmt=json&limit=1`,
      {
        headers: {
          Accept: "application/json",
          "User-Agent": MUSICBRAINZ_USER_AGENT,
        },
      }
    );
    if (!mbRes.ok) return null;
    const mbData = (await mbRes.json()) as {
      releases?: Array<{ id?: string }>;
    };
    const mbid = mbData.releases?.[0]?.id?.trim();
    if (!mbid) return null;

    const caaUrl = `https://coverartarchive.org/release/${encodeURIComponent(mbid)}/front-500`;
    const headRes = await fetch(caaUrl, { method: "HEAD" });
    return headRes.ok ? caaUrl : null;
  } catch {
    return null;
  }
}

export async function resolvePublicCoverArt(track: Track): Promise<string | null> {
  const artist = (track.artist || "").trim();
  const album = (track.album || "").trim();
  const title = (track.title || "").trim();
  if (!artist && !album && !title) return null;

  const key = `${artist.toLowerCase()}::${(album || title).toLowerCase()}`;
  if (coverCache.has(key)) {
    return coverCache.get(key) ?? null;
  }
  const existing = coverInFlight.get(key);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    try {
      // Stage (a): iTunes Search entity=song
      const songTerm = [artist, title || album].filter(Boolean).join(" ").trim();
      const stageA = await fetchItunesArtwork(songTerm, "song");
      if (stageA) {
        coverCache.set(key, stageA);
        return stageA;
      }

      // Stage (b): iTunes Search entity=album using artist+album
      const albumTerm = [artist, album || title].filter(Boolean).join(" ").trim();
      const stageB = await fetchItunesArtwork(albumTerm, "album");
      if (stageB) {
        coverCache.set(key, stageB);
        return stageB;
      }

      // Stage (c): MusicBrainz Release Search -> Cover Art Archive front-500
      const stageC = await fetchMusicBrainzCoverArt(artist, album || title);
      coverCache.set(key, stageC);
      return stageC;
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
