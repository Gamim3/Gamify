import type { LyricLine, Track } from "../types/music";
import { getCachedLyrics, saveCachedLyrics } from "./offlineCache";
import { APP_VERSION } from "./appFlavor";
import { parseLyricsAuto } from "./lyricsParser";
import { gamifyPluginRegistry } from "./pluginRegistry";

const LRCLIB_BASE = "https://lrclib.net/api";
const lyricsCache = new Map<string, LyricLine[]>();

/**
 * Strips common streaming/release decorations like (Remastered 2023), (Slowed + Reverb),
 * (Deluxe Edition), (From "..."), [Explicit], feat./ft., and trailing "- Single / Remastered".
 */
export function cleanTrackTitleForLyrics(raw: string): string {
  return raw
    .replace(/\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring|with)\b[^\)\]]*[\)\]]/gi, "")
    .replace(
      /\s*[\(\[]\s*(?:slowed|reverb|sped\s*up|nightcore|remaster(?:ed)?|deluxe|expanded|bonus|explicit|clean|radio\s*edit|album\s*version|single\s*version|acoustic|live|mono|stereo|from\s+["'“”]?[^)\]]+|original\s+motion\s+picture\s+soundtrack|soundtrack|ost|visualizer|official\s+(?:video|audio|lyric\s*video))[^\)\]]*[\)\]]/gi,
      ""
    )
    .replace(/\s+-\s+(?:remaster(?:ed)?(?:\s+\d{4})?|single(?:\s+version)?|radio\s+edit|deluxe(?:\s+edition)?|slowed(?:\s*\+\s*reverb)?|sped\s+up|from\s+.*|original\s+.*soundtrack.*)$/i, "")
    .replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function cleanArtistForLyrics(raw: string): string {
  return raw
    .split(/\s*(?:,|&|;|\/|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bx\b)\s*/i)[0]
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function parseLrcLines(lrc: string): LyricLine[] {
  return parseLyricsAuto(lrc);
}

async function fetchWithRetry(url: string, signal?: AbortSignal, maxRetries = 2): Promise<Response | null> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) return null;
    try {
      const res = await fetch(url, {
        signal,
        headers: { "Lrclib-Client": `Gamify/${APP_VERSION} (https://github.com/Gamim3/Gamify)` },
      });
      if (res.status === 503 || res.status === 502 || res.status === 429) {
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 400 * Math.pow(2, attempt)));
          continue;
        }
        return null;
      }
      return res;
    } catch {
      if (signal?.aborted) return null;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 350 * Math.pow(2, attempt)));
        continue;
      }
      return null;
    }
  }
  return null;
}

interface LrcLibResponse {
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
  duration?: number | null;
}

function extractLines(item: LrcLibResponse | null | undefined, fallbackDurationSecs: number): LyricLine[] {
  if (!item) return [];
  if (item.syncedLyrics) {
    const parsed = parseLrcLines(item.syncedLyrics);
    if (parsed.length > 0) return parsed;
  }
  if (item.plainLyrics) {
    const rawLines = item.plainLyrics
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (rawLines.length > 0) {
      const step = Math.max(2, (fallbackDurationSecs || 180) / rawLines.length);
      return rawLines.map((text, idx) => ({ timeSec: Math.round(idx * step), text }));
    }
  }
  return [];
}

/**
 * Multi-pass LRCLIB lookup:
 * 1. Exact get?track_name&artist_name&album_name&duration
 * 2. Cleaned title + primary artist get?track_name&artist_name
 * 3. Search fallback picking closest duration with syncedLyrics preferred
 */
export async function fetchLyricsFromLrcLib(
  track: Pick<Track, "id" | "title" | "artist" | "album" | "durationSecs">,
  signal?: AbortSignal
): Promise<LyricLine[]> {
  if (!track.title?.trim() || !track.artist?.trim()) return [];
  const cacheKey = `${track.artist.toLowerCase()}::${track.title.toLowerCase()}`;
  const cached = lyricsCache.get(cacheKey);
  if (cached) return cached;

  // Check persistent IndexedDB lyrics cache (works 100% offline)
  const persisted = await getCachedLyrics(cacheKey);
  if (persisted && persisted.lines.length > 0) {
    lyricsCache.set(cacheKey, persisted.lines);
    return persisted.lines;
  }

  const cleanedTitle = cleanTrackTitleForLyrics(track.title);
  const primaryArtist = cleanArtistForLyrics(track.artist);
  const duration = Math.round(track.durationSecs || 0);

  // Pass 1: Exact metadata match
  const exactParams = new URLSearchParams({
    track_name: track.title,
    artist_name: track.artist,
  });
  if (track.album) exactParams.set("album_name", track.album);
  if (duration > 0) exactParams.set("duration", String(duration));

  const res1 = await fetchWithRetry(`${LRCLIB_BASE}/get?${exactParams.toString()}`, signal);
  if (res1?.ok) {
    const data = (await res1.json().catch(() => null)) as LrcLibResponse | null;
    const lines = extractLines(data, duration);
    if (lines.length > 0) {
      lyricsCache.set(cacheKey, lines);
      void saveCachedLyrics(cacheKey, lines, "lrclib");
      return lines;
    }
  }

  // Pass 2: Cleaned title + primary artist
  if (cleanedTitle && (cleanedTitle !== track.title || primaryArtist !== track.artist)) {
    const cleanParams = new URLSearchParams({
      track_name: cleanedTitle,
      artist_name: primaryArtist || track.artist,
    });
    const res2 = await fetchWithRetry(`${LRCLIB_BASE}/get?${cleanParams.toString()}`, signal);
    if (res2?.ok) {
      const data = (await res2.json().catch(() => null)) as LrcLibResponse | null;
      const lines = extractLines(data, duration);
      if (lines.length > 0) {
        lyricsCache.set(cacheKey, lines);
        void saveCachedLyrics(cacheKey, lines, "lrclib");
        return lines;
      }
    }
  }

  // Pass 3: Search endpoint fallback (prefers syncedLyrics & closest duration)
  const searchParams = new URLSearchParams({
    track_name: cleanedTitle || track.title,
    artist_name: primaryArtist || track.artist,
  });
  const res3 = await fetchWithRetry(`${LRCLIB_BASE}/search?${searchParams.toString()}`, signal);
  if (res3?.ok) {
    const list = (await res3.json().catch(() => [])) as LrcLibResponse[];
    if (Array.isArray(list) && list.length > 0) {
      const sorted = [...list].sort((a, b) => {
        const aSync = a.syncedLyrics ? 1 : 0;
        const bSync = b.syncedLyrics ? 1 : 0;
        if (aSync !== bSync) return bSync - aSync;
        if (duration > 0) {
          const aDiff = Math.abs((a.duration ?? duration) - duration);
          const bDiff = Math.abs((b.duration ?? duration) - duration);
          return aDiff - bDiff;
        }
        return 0;
      });
      const lines = extractLines(sorted[0], duration);
      if (lines.length > 0) {
        lyricsCache.set(cacheKey, lines);
        void saveCachedLyrics(cacheKey, lines, "lrclib");
        return lines;
      }
    }
  }

  lyricsCache.set(cacheKey, []);
  return [];
}

// Register LRCLIB as Gamify's primary built-in Lyrics Provider on the internal extension core.
gamifyPluginRegistry.registerPlugin({
  id: "builtin.lyrics.lrclib",
  name: "LRCLIB Synced Lyrics",
  version: APP_VERSION,
  builtin: true,
  onActivate: (api) => {
    api.registerLyricsProvider({
      id: "lrclib",
      label: "LRCLIB",
      priority: 10,
      fetchLyrics: fetchLyricsFromLrcLib,
    });
  },
});
