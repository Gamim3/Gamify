import type { LyricLine, LyricWord, Track } from "../types/music";
import { getCachedLyrics, saveCachedLyrics } from "./offlineCache";
import { APP_VERSION } from "./appFlavor";
import {
  cleanArtistForLyrics,
  cleanTrackTitleForLyrics,
  fetchLyricsFromLrcLib,
  parseLrcLines,
} from "./lrclibClient";
import { normalizeSingerAgent } from "./lyricsParser";
import { gamifyPluginRegistry } from "./pluginRegistry";
import {
  fetchLyricsPlusViaSidecar,
  hasPluginExternalService,
} from "./pluginSidecarClient";
import type { ServerConfig } from "../types/music";

let lyricsPlusSidecarContextGetter:
  | (() => { serverConfig: ServerConfig; gciToolsetEnabled: boolean } | null)
  | null = null;

export function setLyricsPlusSidecarContext(
  getter: (() => { serverConfig: ServerConfig; gciToolsetEnabled: boolean } | null) | null
): void {
  lyricsPlusSidecarContextGetter = getter;
}

export const LYRICS_OFFSETS_STORAGE_KEY = "gamify_lyric_offsets_v1";
const LEGACY_LYRICS_OFFSETS_STORAGE_KEY = "emify_lyrics_offsets_v1";
export const LYRIC_OFFSET_MIN_SEC = -15;
export const LYRIC_OFFSET_MAX_SEC = 15;
export const LYRICS_DURATION_TOLERANCE_SEC = 12;

export type LyricsSourceId = "lyricsplus" | "lrclib" | "navidrome" | "embedded";

export const LYRICS_SOURCE_CYCLE_ORDER: LyricsSourceId[] = [
  "lyricsplus",
  "lrclib",
  "navidrome",
  "embedded",
];

export const LYRICS_SOURCE_LABELS: Record<LyricsSourceId, string> = {
  lyricsplus: "LyricsPlus",
  lrclib: "LRCLIB",
  navidrome: "Navidrome",
  embedded: "Embedded",
};

export function clampLyricOffsetSec(offsetSec: number): number {
  if (!Number.isFinite(offsetSec)) return 0;
  const clamped = Math.max(LYRIC_OFFSET_MIN_SEC, Math.min(LYRIC_OFFSET_MAX_SEC, offsetSec));
  const rounded = Math.round(clamped * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

export function loadLyricOffsetSec(trackId: string | undefined | null): number {
  if (!trackId || typeof localStorage === "undefined") return 0;
  const readKey = (key: string): number | null => {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const map = JSON.parse(raw) as Record<string, unknown>;
      const val = map[trackId];
      if (typeof val === "number" && Number.isFinite(val)) {
        return clampLyricOffsetSec(val);
      }
      return null;
    } catch {
      return null;
    }
  };
  const current = readKey(LYRICS_OFFSETS_STORAGE_KEY);
  if (current !== null) return current;
  return readKey(LEGACY_LYRICS_OFFSETS_STORAGE_KEY) ?? 0;
}

export function saveLyricOffsetSec(
  trackId: string | undefined | null,
  offsetSec: number
): number {
  const safe = clampLyricOffsetSec(offsetSec);
  if (!trackId || typeof localStorage === "undefined") return safe;
  try {
    const raw = localStorage.getItem(LYRICS_OFFSETS_STORAGE_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, number>) : {};
    if (safe === 0) {
      delete map[trackId];
    } else {
      map[trackId] = safe;
    }
    localStorage.setItem(LYRICS_OFFSETS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
  return safe;
}

// No hardcoded third-party lyrics proxy mirrors in public builds.
// Users may optionally configure a self-hosted KPoe/LyricsPlus URL via localStorage.
export const CUSTOM_LYRICSPLUS_URL_KEY = "gamify_custom_lyricsplus_url";
const LYRICSPLUS_BASES: string[] = [];

function resolveConfiguredLyricsPlusBases(): string[] {
  if (typeof localStorage === "undefined") return LYRICSPLUS_BASES;
  try {
    const custom = localStorage.getItem(CUSTOM_LYRICSPLUS_URL_KEY)?.trim().replace(/\/+$/, "");
    if (custom && /^https?:\/\//i.test(custom)) {
      return [custom];
    }
  } catch {
    // ignore storage access errors
  }
  return LYRICSPLUS_BASES;
}

const lyricsPlusMemCache = new Map<string, LyricLine[]>();

export interface LyricsPlusSyllable {
  time?: number;
  duration?: number;
  text?: string;
  isBackground?: boolean;
}

export interface LyricsPlusLine {
  time?: number;
  duration?: number;
  text?: string;
  romanized?: string;
  romanization?: string;
  transliterated?: string;
  translation?: string;
  syllabus?: LyricsPlusSyllable[];
  element?: {
    key?: string;
    singer?: string;
    songPartIndex?: number;
  };
}

export interface LyricsPlusResponse {
  type?: string;
  metadata?: {
    source?: string;
    title?: string;
    artist?: string;
    album?: string;
    language?: string;
    duration?: number;
  };
  lyrics?: LyricsPlusLine[];
}

/**
 * Duration Mismatch Guard:
 * Rejects LyricsPlus matches whose duration differs by > 12s from the track's actual
 * duration (either via metadata duration, lyrics extending > duration + 12s, or lyrics
 * ending far too early < 45% of duration with > 20s remaining).
 */
export function isLyricsPlusDurationMismatch(
  data: LyricsPlusResponse | null | undefined,
  lines: LyricLine[],
  trackDurationSecs: number
): boolean {
  if (!Number.isFinite(trackDurationSecs) || trackDurationSecs <= 0 || lines.length === 0) {
    return false;
  }

  let hasMatchingMetadataDuration = false;
  const rawMetaDur = data?.metadata?.duration;
  if (typeof rawMetaDur === "number" && Number.isFinite(rawMetaDur) && rawMetaDur > 0) {
    const metaDurSec = rawMetaDur > 1000 ? rawMetaDur / 1000 : rawMetaDur;
    if (Math.abs(metaDurSec - trackDurationSecs) > LYRICS_DURATION_TOLERANCE_SEC) {
      return true;
    }
    hasMatchingMetadataDuration = true;
  }

  const lastLine = lines[lines.length - 1];
  const lastTimestampSec = Math.max(lastLine.timeSec, lastLine.endSec ?? lastLine.timeSec);

  if (lastTimestampSec > trackDurationSecs + LYRICS_DURATION_TOLERANCE_SEC) {
    return true;
  }

  if (
    !hasMatchingMetadataDuration &&
    lastTimestampSec < trackDurationSecs * 0.45 &&
    trackDurationSecs - lastTimestampSec > 20
  ) {
    return true;
  }

  return false;
}

/**
 * Parses a LyricsPlus / KPoe v2 JSON response into Gamify LyricLine[].
 * Strictly preserves real word/syllable timestamps ONLY when `syllabus` entries
 * exist; never fabricates word timings for line-only responses.
 * When `expectedDurationSecs > 0` is supplied, rejects matches that fail the
 * duration mismatch guard (> 12s drift) so Gamify falls back cleanly to local `.lrc` / LRCLIB.
 */
export function parseLyricsPlusResponse(
  data: LyricsPlusResponse | null | undefined,
  expectedDurationSecs?: number
): LyricLine[] {
  if (!data || !Array.isArray(data.lyrics) || data.lyrics.length === 0) return [];

  const parsed: LyricLine[] = [];
  for (const entry of data.lyrics) {
    const startMs = typeof entry.time === "number" && Number.isFinite(entry.time) ? entry.time : NaN;
    if (!Number.isFinite(startMs)) continue;

    const timeSec = Math.max(0, startMs / 1000);
    const durationMs =
      typeof entry.duration === "number" && Number.isFinite(entry.duration) && entry.duration > 0
        ? entry.duration
        : 0;
    const endSec = durationMs > 0 ? timeSec + durationMs / 1000 : undefined;

    const validSyllabus = Array.isArray(entry.syllabus)
      ? entry.syllabus.filter(
          (s) =>
            typeof s?.time === "number" &&
            Number.isFinite(s.time) &&
            typeof s?.text === "string" &&
            s.text.length > 0
        )
      : [];

    const leadSyllabus = validSyllabus.filter((s) => !s.isBackground);
    const bgSyllabus = validSyllabus.filter((s) => Boolean(s.isBackground));
    const singer = normalizeSingerAgent(entry.element?.singer);

    const buildWordsFromSyllabus = (
      sylList: LyricsPlusSyllable[],
      isBgList: boolean
    ): LyricWord[] | undefined => {
      if (sylList.length === 0) return undefined;
      const joinedRaw = sylList.map((s) => s.text ?? "").join("");
      const hasEmbeddedSpacing =
        sylList.some(
          (s) =>
            /\s$/.test(s.text ?? "") ||
            /^\s/.test(s.text ?? "") ||
            /-$/.test(s.text ?? "")
        ) ||
        joinedRaw.trim() === (entry.text ?? "").trim() ||
        (Boolean(entry.text) && (entry.text ?? "").includes(joinedRaw.trim()));

      return sylList.map((s, idx) => {
        const wStart = Math.max(0, (s.time ?? startMs) / 1000);
        const wDur =
          typeof s.duration === "number" && Number.isFinite(s.duration) && s.duration > 0
            ? s.duration / 1000
            : 0;
        const nextSyl = sylList[idx + 1];
        const wEnd =
          wDur > 0
            ? wStart + wDur
            : nextSyl && typeof nextSyl.time === "number"
              ? Math.max(wStart + 0.08, nextSyl.time / 1000)
              : endSec;

        const baseText = s.text ?? "";
        const text =
          hasEmbeddedSpacing || idx === sylList.length - 1 ? baseText : `${baseText} `;

        return {
          timeSec: wStart,
          startTimeSec: wStart,
          endSec: wEnd,
          text,
          ...(isBgList ? { isBackground: true } : {}),
          ...(singer ? { singer } : {}),
        };
      });
    };

    const words = buildWordsFromSyllabus(leadSyllabus, false);
    const backgroundWords = buildWordsFromSyllabus(bgSyllabus, true);

    const stripOuterParens = (s: string): string => {
      const m = /^(?:\(([^()]+)\)|（([^（）]+)）)$/.exec(s.trim());
      return m ? (m[1] ?? m[2] ?? s).trim() : s.trim();
    };

    const rawBgText = backgroundWords
      ? backgroundWords.map((w) => w.text).join("").replace(/\s+/g, " ").trim()
      : "";
    const backgroundText = rawBgText ? stripOuterParens(rawBgText) : undefined;
    const isWholeLineBackground = leadSyllabus.length === 0 && bgSyllabus.length > 0;

    // When a line contains BOTH lead and backing syllables, KPoe's `entry.text` typically
    // appends `(backing vocal)` to the lead text. Prefer `leadWords` text so the backing
    // phrase isn't duplicated in both `text` and `backgroundText`.
    const lineText = isWholeLineBackground
      ? (backgroundText || (entry.text ?? "").trim())
      : (
          (words && words.length > 0 && backgroundText
            ? words.map((w) => w.text).join("")
            : entry.text ?? (words ? words.map((w) => w.text).join("") : ""))
        ).trim();
    if (!lineText) continue;

    const nativeRom = (
      entry.romanized ??
      entry.romanization ??
      entry.transliterated ??
      ""
    ).trim();
    const nativeTrans = (entry.translation ?? "").trim();

    parsed.push({
      timeSec,
      endSec,
      text: lineText,
      ...(singer ? { singer } : {}),
      ...(isWholeLineBackground ? { isBackground: true } : {}),
      ...(isWholeLineBackground
        ? { words: backgroundWords && backgroundWords.length > 0 ? backgroundWords : undefined }
        : {
            words: words && words.length > 0 ? words : undefined,
            ...(backgroundText ? { backgroundText } : {}),
            ...(backgroundWords && backgroundWords.length > 0 ? { backgroundWords } : {}),
          }),
      romanization: nativeRom && nativeRom !== lineText ? nativeRom : undefined,
      translation: nativeTrans && nativeTrans !== lineText ? nativeTrans : undefined,
    });
  }

  parsed.sort((a, b) => a.timeSec - b.timeSec);

  // Fill missing line endSec from the next line's start
  for (let i = 0; i < parsed.length; i++) {
    if (parsed[i].endSec === undefined && i + 1 < parsed.length) {
      parsed[i].endSec = parsed[i + 1].timeSec;
    }
  }

  if (
    typeof expectedDurationSecs === "number" &&
    expectedDurationSecs > 0 &&
    isLyricsPlusDurationMismatch(data, parsed, expectedDurationSecs)
  ) {
    return [];
  }

  return parsed;
}

async function fetchLyricsPlusOnce(
  baseUrl: string,
  params: URLSearchParams,
  signal?: AbortSignal
): Promise<LyricsPlusResponse | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 4500);
  const onParentAbort = () => controller.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const res = await fetch(`${baseUrl}/v2/lyrics/get?${params.toString()}`, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as LyricsPlusResponse | null;
    if (!data || !Array.isArray(data.lyrics) || data.lyrics.length === 0) return null;
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Fetches word/syllable-synced lyrics from LyricsPlus (Apple Music / Musixmatch / KPoe).
 * Cached separately in IndexedDB under `lyricsplus::` so it never collides with
 * line-only LRCLIB cache entries.
 */
export async function fetchLyricsFromLyricsPlus(
  track: Pick<Track, "id" | "title" | "artist" | "album" | "durationSecs">,
  signal?: AbortSignal
): Promise<LyricLine[]> {
  if (!track.title?.trim() || !track.artist?.trim()) return [];

  const cacheKey = `lyricsplus::${track.artist.toLowerCase()}::${track.title.toLowerCase()}`;
  const expectedDurationSecs =
    typeof track.durationSecs === "number" && Number.isFinite(track.durationSecs) && track.durationSecs > 0
      ? track.durationSecs
      : 0;

  const mem = lyricsPlusMemCache.get(cacheKey);
  if (mem) {
    if (mem.length === 0 || !isLyricsPlusDurationMismatch(null, mem, expectedDurationSecs)) {
      return mem;
    }
    lyricsPlusMemCache.delete(cacheKey);
  }

  const persisted = await getCachedLyrics(cacheKey);
  if (
    persisted &&
    persisted.lines.length > 0 &&
    !isLyricsPlusDurationMismatch(null, persisted.lines, expectedDurationSecs)
  ) {
    lyricsPlusMemCache.set(cacheKey, persisted.lines);
    return persisted.lines;
  }

  const duration = Math.round(track.durationSecs || 0);
  const cleanedTitle = cleanTrackTitleForLyrics(track.title);
  const primaryArtist = cleanArtistForLyrics(track.artist);

  const queries: Array<{ title: string; artist: string; album?: string }> = [
    { title: track.title, artist: track.artist, album: track.album || undefined },
  ];
  if (cleanedTitle && (cleanedTitle !== track.title || primaryArtist !== track.artist)) {
    queries.push({
      title: cleanedTitle,
      artist: primaryArtist || track.artist,
    });
  }

  const useSidecarMirrors =
    gamifyPluginRegistry.isPluginEnabled("lyricsplus-mirrors") &&
    hasPluginExternalService("lyricsplus-mirrors") &&
    lyricsPlusSidecarContextGetter !== null;

  if (useSidecarMirrors) {
    const ctx = lyricsPlusSidecarContextGetter?.();
    if (ctx) {
      for (const q of queries) {
        if (signal?.aborted) return [];
        const raw = (await fetchLyricsPlusViaSidecar(ctx.serverConfig, ctx.gciToolsetEnabled, {
          title: q.title,
          artist: q.artist,
          album: q.album,
          duration: duration > 0 ? duration : undefined,
        })) as LyricsPlusResponse | null;
        if (raw) {
          const lines = parseLyricsPlusResponse(raw, expectedDurationSecs);
          if (lines.length > 0) {
            lyricsPlusMemCache.set(cacheKey, lines);
            void saveCachedLyrics(cacheKey, lines, "lyricsplus");
            return lines;
          }
        }
      }
    }
  }

  const configuredBases = resolveConfiguredLyricsPlusBases();
  if (configuredBases.length === 0) {
    return [];
  }

  for (const q of queries) {
    if (signal?.aborted) return [];
    const params = new URLSearchParams({
      title: q.title,
      artist: q.artist,
      source: "apple,lyricsplus,musixmatch-word,musixmatch",
    });
    if (q.album) params.set("album", q.album);
    if (duration > 0) params.set("duration", String(duration));

    for (const base of configuredBases) {
      if (signal?.aborted) return [];
      const data = await fetchLyricsPlusOnce(base, params, signal);
      if (!data) continue;
      const lines = parseLyricsPlusResponse(data, expectedDurationSecs);
      if (lines.length > 0) {
        lyricsPlusMemCache.set(cacheKey, lines);
        void saveCachedLyrics(cacheKey, lines, "lyricsplus");
        return lines;
      }
    }
  }

  lyricsPlusMemCache.set(cacheKey, []);
  return [];
}

/**
 * Fetch lyrics from a specific source for the given track.
 */
export async function fetchLyricsForSource(
  track: Track,
  source: LyricsSourceId,
  getNavidromeLyrics?: (trackId: string) => Promise<LyricLine[]>
): Promise<LyricLine[]> {
  if (source === "lyricsplus") {
    return fetchLyricsFromLyricsPlus(track).catch(() => []);
  }
  if (source === "lrclib") {
    return fetchLyricsFromLrcLib(track).catch(() => []);
  }
  if (source === "navidrome") {
    if (!getNavidromeLyrics || track.source === "local_private") return [];
    return getNavidromeLyrics(track.id).catch(() => []);
  }
  // "embedded"
  if (track.syncedLyrics && track.syncedLyrics.length > 0) {
    return track.syncedLyrics;
  }
  if (track.plainLyrics?.trim()) {
    const parsed = parseLrcLines(track.plainLyrics);
    if (parsed.length > 0) return parsed;
  }
  return [];
}

/**
 * Cycles to the next available lyrics source for the current track:
 * `lyricsplus -> lrclib -> navidrome -> embedded` (wrapping around).
 */
export async function cycleLyricsSourceForTrack(
  track: Track,
  currentSource: LyricsSourceId | null,
  getNavidromeLyrics?: (trackId: string) => Promise<LyricLine[]>
): Promise<{ source: LyricsSourceId; lines: LyricLine[] } | null> {
  const startIdx = currentSource ? LYRICS_SOURCE_CYCLE_ORDER.indexOf(currentSource) : -1;
  const total = LYRICS_SOURCE_CYCLE_ORDER.length;

  for (let offset = 1; offset <= total; offset++) {
    const candidate = LYRICS_SOURCE_CYCLE_ORDER[(startIdx + offset) % total];
    if (candidate === currentSource && offset < total) continue;
    const lines = await fetchLyricsForSource(track, candidate, getNavidromeLyrics);
    if (lines.length > 0) {
      return { source: candidate, lines };
    }
  }
  return null;
}

// Register LyricsPlus as a built-in word-synced Lyrics Provider on the extension core.
gamifyPluginRegistry.registerPlugin({
  id: "builtin.lyrics.lyricsplus",
  name: "LyricsPlus Word-Synced Lyrics",
  version: APP_VERSION,
  builtin: true,
  onActivate: (api) => {
    api.registerLyricsProvider({
      id: "lyricsplus",
      label: "LyricsPlus",
      priority: 15,
      fetchLyrics: fetchLyricsFromLyricsPlus,
    });
  },
});
