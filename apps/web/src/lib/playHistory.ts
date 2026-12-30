import type { Track } from "../types/music";
import { IS_GAMIFY_LITE } from "./appFlavor";
import { inferCamelotKey } from "./deepMixEngine";
import { resolveCanonicalArtistKeys } from "./smartQueueFlowEngine";
import { isThinViewEnabled, thinRecordPlay } from "./thinViewBridge";

export type PlayServerType = "navidrome" | "jellyfin" | "plex" | "local";

const VALID_SERVER_TYPES: readonly PlayServerType[] = [
  "navidrome",
  "jellyfin",
  "plex",
  "local",
];

const LOSSLESS_FORMATS = new Set([
  "flac",
  "alac",
  "wav",
  "aiff",
  "aif",
  "ape",
  "wv",
  "dsd",
  "dsf",
  "dff",
]);

const LOSSY_FORMATS = new Set([
  "mp3",
  "aac",
  "ogg",
  "opus",
  "wma",
  "mp2",
  "vorbis",
]);

export type PlayOutcome = "full" | "neutral" | "mid_skip" | "early_skip" | "replay";

export interface PlayHistoryEvent {
  trackId: string;
  title: string;
  artist: string;
  album: string;
  genre?: string;
  durationSecs: number;
  playedAt: number;
  serverType?: PlayServerType;
  bpm?: number;
  camelotKey?: string;
  format?: string;
  lossless?: boolean;
  /** Actual seconds listened before track ended or was skipped (v2.7.1). */
  listenedSecs?: number;
  /** Completion percentage 0..100 (v2.7.1). */
  completionPct?: number;
  /** Classified 4-zone play outcome; legacy events without this field are treated as "full". */
  outcome?: PlayOutcome;
  /** True when recorded while Sleep Timer was active or user was AFK (>45m). */
  afkDampened?: boolean;
}

export interface ListeningDnaBpmSweetSpot {
  min: number;
  max: number;
  median: number;
  sampleCount: number;
}

export interface ListeningDnaHourBucket {
  hour: number;
  plays: number;
  avgBpm: number | null;
  intensity: number;
}

export interface ListeningDnaCamelotKey {
  key: string;
  count: number;
  sharePct: number;
}

export interface ListeningDnaServerShare {
  serverType: PlayServerType;
  plays: number;
  sharePct: number;
}

export interface ListeningDna {
  totalPlays: number;
  bpmSweetSpot: ListeningDnaBpmSweetSpot | null;
  energyByHour: ListeningDnaHourBucket[];
  topCamelotKeys: ListeningDnaCamelotKey[];
  serverBreakdown: ListeningDnaServerShare[];
  losslessPurityPct: number | null;
}

export interface LossyFavoriteTrack {
  trackId: string;
  title: string;
  artist: string;
  album: string;
  format?: string;
  plays: number;
}

export type RecordablePlayTrack = Pick<
  Track,
  "id" | "title" | "artist" | "album" | "genre" | "durationSecs"
> &
  Partial<Pick<Track, "bpm" | "suffix" | "source">> & {
    serverType?: PlayServerType;
    camelotKey?: string;
    format?: string;
    lossless?: boolean;
    listenedSecs?: number;
    completionPct?: number;
    outcome?: PlayOutcome;
    afkDampened?: boolean;
  };

export interface RecordPlayEventMeta {
  listenedSecs?: number;
  completionPct?: number;
  outcome?: PlayOutcome;
  afkDampened?: boolean;
  isReplay?: boolean;
}

function normalizeServerType(value: unknown): PlayServerType {
  if (typeof value === "string" && (VALID_SERVER_TYPES as readonly string[]).includes(value)) {
    return value as PlayServerType;
  }
  return "navidrome";
}

function normalizeCamelotKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toUpperCase();
  const match = /^0?(1[0-2]|[1-9])([AB])$/.exec(trimmed);
  if (!match) return undefined;
  return `${match[1]}${match[2]}`;
}

function inferLosslessFromFormat(format: unknown): boolean | undefined {
  if (typeof format !== "string") return undefined;
  const ext = format.trim().toLowerCase().replace(/^\./, "");
  if (!ext) return undefined;
  if (LOSSLESS_FORMATS.has(ext)) return true;
  if (LOSSY_FORMATS.has(ext)) return false;
  return undefined;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

const PLAY_HISTORY_KEY = "gamify_play_history_v1";
const MAX_HISTORY_EVENTS = 5000;
const MAX_THIN_VIEW_HISTORY_EVENTS = 500;

let activePlayHistoryServerKey = "default";

export function setPlayHistoryServerKey(serverKey: string | null): void {
  activePlayHistoryServerKey = serverKey?.trim() || "default";
}

export function getPlayHistoryServerKey(): string {
  return activePlayHistoryServerKey;
}

let memoryHistory: PlayHistoryEvent[] | null = null;
let storageListenerAttached = false;

/**
 * Invalidate the in-memory `playHistory` cache so the next read re-hydrates from `localStorage`.
 * Automatically invoked on cross-tab `storage` events and exposed for unit tests.
 */
export function invalidatePlayHistoryCache(): void {
  memoryHistory = null;
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === "undefined") return;
  storageListenerAttached = true;
  window.addEventListener("storage", (e: StorageEvent) => {
    if (e.key === PLAY_HISTORY_KEY || e.key === null) {
      memoryHistory = null;
    }
  });
}

function loadHistory(): PlayHistoryEvent[] {
  ensureStorageListener();
  if (memoryHistory) return memoryHistory;
  if (typeof localStorage === "undefined") {
    memoryHistory = [];
    return memoryHistory;
  }
  try {
    const raw = localStorage.getItem(PLAY_HISTORY_KEY);
    if (!raw) {
      memoryHistory = [];
      return memoryHistory;
    }
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      memoryHistory = parsed.filter(
        (e): e is PlayHistoryEvent =>
          Boolean(e && typeof e.trackId === "string" && typeof e.playedAt === "number")
      );
      return memoryHistory;
    }
  } catch {
    // ignore corrupted storage
  }
  memoryHistory = [];
  return memoryHistory;
}

function saveHistory(list: PlayHistoryEvent[]): void {
  memoryHistory = list;
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(PLAY_HISTORY_KEY, JSON.stringify(list));
  } catch {
    // If quota exceeded, trim oldest half and retry once
    try {
      const trimmed = list.slice(-Math.floor(list.length / 2));
      memoryHistory = trimmed;
      localStorage.setItem(PLAY_HISTORY_KEY, JSON.stringify(trimmed));
    } catch {
      // ignore
    }
  }
}

/**
 * Record an exact timestamped play event for accurate period-filtered Wrapped,
 * listening streaks, and daily/monthly stats (v2.5.0).
 */
export function recordPlayEvent(
  track: RecordablePlayTrack,
  playedAt = Date.now(),
  meta?: RecordPlayEventMeta
): void {
  if (!track?.id) return;
  const list = [...loadHistory()];
  // Deduplicate rapid double-triggers of the exact same track within 15 seconds
  const last = list[list.length - 1];
  if (last && last.trackId === track.id && Math.abs(playedAt - last.playedAt) < 15_000) {
    return;
  }
  const format = (track.format ?? track.suffix)?.trim().toLowerCase().replace(/^\./, "") || undefined;
  const inferredServerType: PlayServerType = track.serverType
    ? normalizeServerType(track.serverType)
    : track.source === "local_private"
      ? "local"
      : "navidrome";
  const bpm =
    typeof track.bpm === "number" && Number.isFinite(track.bpm) && track.bpm > 0 && track.bpm <= 300
      ? track.bpm
      : undefined;
  const camelotKey =
    normalizeCamelotKey(track.camelotKey) ??
    normalizeCamelotKey(inferCamelotKey(track as unknown as Track));
  const lossless =
    typeof track.lossless === "boolean" ? track.lossless : inferLosslessFromFormat(format);

  const safeDurationSecs = Number.isFinite(track.durationSecs) ? Math.max(0, track.durationSecs) : 0;
  const rawListened = meta?.listenedSecs ?? track.listenedSecs;
  const listenedSecs =
    typeof rawListened === "number" && Number.isFinite(rawListened) && rawListened >= 0
      ? Math.round(rawListened * 10) / 10
      : undefined;
  const rawPct = meta?.completionPct ?? track.completionPct;
  const completionPct =
    typeof rawPct === "number" && Number.isFinite(rawPct)
      ? Math.max(0, Math.min(100, Math.round(rawPct)))
      : listenedSecs !== undefined && safeDurationSecs > 0
        ? Math.max(0, Math.min(100, Math.round((listenedSecs / safeDurationSecs) * 100)))
        : undefined;
  const outcome =
    meta?.outcome ??
    track.outcome ??
    (listenedSecs !== undefined
      ? classifyPlayOutcome(listenedSecs, safeDurationSecs, meta?.isReplay)
      : undefined);
  const afkDampened = meta?.afkDampened ?? track.afkDampened;

  const event: PlayHistoryEvent = {
    trackId: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    genre: track.genre,
    durationSecs: safeDurationSecs,
    playedAt,
    serverType: inferredServerType,
    ...(bpm !== undefined ? { bpm } : {}),
    ...(camelotKey ? { camelotKey } : {}),
    ...(format ? { format } : {}),
    ...(typeof lossless === "boolean" ? { lossless } : {}),
    ...(listenedSecs !== undefined ? { listenedSecs } : {}),
    ...(completionPct !== undefined ? { completionPct } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(typeof afkDampened === "boolean" ? { afkDampened } : {}),
  };

  list.push(event);
  const maxEvents = isThinViewEnabled() ? MAX_THIN_VIEW_HISTORY_EVENTS : MAX_HISTORY_EVENTS;
  if (list.length > maxEvents) {
    list.splice(0, list.length - maxEvents);
  }
  saveHistory(list);

  // Mirror timestamped play event to native Rust SQLite catalog when available
  if (isThinViewEnabled()) {
    void thinRecordPlay(activePlayHistoryServerKey, {
      trackId: event.trackId,
      title: event.title,
      artist: event.artist,
      album: event.album,
      genre: event.genre ?? null,
      durationSecs: event.durationSecs,
      playedAt: event.playedAt,
      listenedSecs: event.listenedSecs ?? null,
      completionPct: event.completionPct ?? null,
      outcome: event.outcome ?? null,
      serverType: event.serverType ?? "navidrome",
      bpm: event.bpm ?? null,
      camelotKey: event.camelotKey ?? null,
      format: event.format ?? null,
      lossless: typeof event.lossless === "boolean" ? event.lossless : null,
      afkDampened: Boolean(event.afkDampened),
    });
  }
}

export function getPlayHistory(sinceMs?: number): PlayHistoryEvent[] {
  const list = loadHistory();
  if (typeof sinceMs !== "number" || !Number.isFinite(sinceMs) || sinceMs <= 0) {
    return [...list];
  }
  return list.filter((e) => e.playedAt >= sinceMs);
}

/**
 * Compute current consecutive-day listening streak from exact timestamped play history.
 */
export function computeListeningStreakDays(nowMs = Date.now()): number {
  const list = loadHistory();
  if (list.length === 0) return 0;
  const dayKey = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  };
  const activeDays = new Set(list.map((e) => dayKey(e.playedAt)));
  const DAY_MS = 86_400_000;
  let cursor = nowMs;
  // Allow streak to remain active if user listened yesterday and hasn't played yet today
  if (!activeDays.has(dayKey(cursor))) {
    cursor -= DAY_MS;
    if (!activeDays.has(dayKey(cursor))) return 0;
  }
  let streak = 0;
  while (activeDays.has(dayKey(cursor))) {
    streak += 1;
    cursor -= DAY_MS;
  }
  return streak;
}

/**
 * Pure aggregator computing cross-server Listening DNA metrics from timestamped
 * play history entries (including legacy entries without optional enrichment fields).
 */
export function computeListeningDna(entries: readonly PlayHistoryEvent[]): ListeningDna {
  const bpmSamples: number[] = [];
  const hourPlays = new Array<number>(24).fill(0);
  const hourBpmSum = new Array<number>(24).fill(0);
  const hourBpmCount = new Array<number>(24).fill(0);
  const keyCounts = new Map<string, number>();
  const serverCounts: Record<PlayServerType, number> = {
    navidrome: 0,
    jellyfin: 0,
    plex: 0,
    local: 0,
  };

  let totalPlays = 0;
  let totalKeyed = 0;
  let losslessKnown = 0;
  let losslessHits = 0;

  for (const entry of entries) {
    if (!entry) continue;
    totalPlays += 1;

    const serverType = normalizeServerType(entry.serverType);
    serverCounts[serverType] += 1;

    const hasValidBpm =
      typeof entry.bpm === "number" &&
      Number.isFinite(entry.bpm) &&
      entry.bpm > 0 &&
      entry.bpm <= 300;
    if (hasValidBpm) {
      bpmSamples.push(entry.bpm as number);
    }

    if (typeof entry.playedAt === "number" && Number.isFinite(entry.playedAt)) {
      const d = new Date(entry.playedAt);
      const hour = d.getHours();
      if (hour >= 0 && hour < 24) {
        hourPlays[hour] += 1;
        if (hasValidBpm) {
          hourBpmSum[hour] += entry.bpm as number;
          hourBpmCount[hour] += 1;
        }
      }
    }

    const camelot = normalizeCamelotKey(entry.camelotKey);
    if (camelot) {
      keyCounts.set(camelot, (keyCounts.get(camelot) ?? 0) + 1);
      totalKeyed += 1;
    }

    if (typeof entry.lossless === "boolean") {
      losslessKnown += 1;
      if (entry.lossless) losslessHits += 1;
    }
  }

  let bpmSweetSpot: ListeningDnaBpmSweetSpot | null = null;
  if (bpmSamples.length > 0) {
    const sorted = [...bpmSamples].sort((a, b) => a - b);
    bpmSweetSpot = {
      min: Math.round(percentile(sorted, 0.25)),
      max: Math.round(percentile(sorted, 0.75)),
      median: Math.round(percentile(sorted, 0.5)),
      sampleCount: sorted.length,
    };
  }

  const maxHourPlays = hourPlays.reduce((max, n) => (n > max ? n : max), 0);
  const energyByHour: ListeningDnaHourBucket[] = hourPlays.map((plays, hour) => ({
    hour,
    plays,
    avgBpm: hourBpmCount[hour] > 0 ? Math.round(hourBpmSum[hour] / hourBpmCount[hour]) : null,
    intensity: maxHourPlays > 0 ? plays / maxHourPlays : 0,
  }));

  const topCamelotKeys: ListeningDnaCamelotKey[] = Array.from(keyCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([key, count]) => ({
      key,
      count,
      sharePct: totalKeyed > 0 ? roundOneDecimal((count / totalKeyed) * 100) : 0,
    }));

  const serverBreakdown: ListeningDnaServerShare[] = VALID_SERVER_TYPES.map((serverType) => {
    const plays = serverCounts[serverType];
    return {
      serverType,
      plays,
      sharePct: totalPlays > 0 ? roundOneDecimal((plays / totalPlays) * 100) : 0,
    };
  });

  const losslessPurityPct =
    losslessKnown > 0 ? roundOneDecimal((losslessHits / losslessKnown) * 100) : null;

  return {
    totalPlays,
    bpmSweetSpot,
    energyByHour,
    topCamelotKeys,
    serverBreakdown,
    losslessPurityPct,
  };
}

/**
 * Returns the most-played lossy tracks (`lossless === false`) so users can
 * identify favorites to upgrade to FLAC / lossless formats.
 */
export function getLossyFavoriteTracks(
  entries: readonly PlayHistoryEvent[],
  limit = 10
): LossyFavoriteTrack[] {
  const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 10;
  if (safeLimit === 0 || entries.length === 0) return [];

  const map = new Map<string, LossyFavoriteTrack>();
  for (const entry of entries) {
    if (!entry || entry.lossless !== false || !entry.trackId) continue;
    const existing = map.get(entry.trackId);
    if (existing) {
      existing.plays += 1;
      if (!existing.format && entry.format) existing.format = entry.format;
    } else {
      map.set(entry.trackId, {
        trackId: entry.trackId,
        title: entry.title,
        artist: entry.artist,
        album: entry.album,
        ...(entry.format ? { format: entry.format } : {}),
        plays: 1,
      });
    }
  }

  return Array.from(map.values())
    .sort((a, b) => b.plays - a.plays || a.title.localeCompare(b.title) || a.trackId.localeCompare(b.trackId))
    .slice(0, safeLimit);
}

/**
 * Maps a user's 24-hour Listening DNA intensity pattern into 4 normalized
 * Energy Curve points (`[Warm-Up, Peak, Cruise, Cooldown]`, each 0..100).
 */
export function deriveEnergyCurveFromDna(dna: ListeningDna): [number, number, number, number] {
  const blocks: readonly number[][] = [
    [6, 7, 8, 9, 10, 11], // Warm-Up (morning)
    [12, 13, 14, 15, 16, 17], // Peak (midday/afternoon)
    [18, 19, 20, 21, 22, 23], // Cruise (evening)
    [0, 1, 2, 3, 4, 5], // Cooldown (late night)
  ];

  const rawValues = blocks.map((hours) => {
    let intensitySum = 0;
    let bpmSum = 0;
    let bpmCount = 0;
    for (const h of hours) {
      const bucket = dna.energyByHour[h];
      if (!bucket) continue;
      intensitySum += bucket.intensity;
      if (typeof bucket.avgBpm === "number" && Number.isFinite(bucket.avgBpm)) {
        bpmSum += bucket.avgBpm;
        bpmCount += 1;
      }
    }
    const avgIntensity = intensitySum / hours.length;
    if (bpmCount > 0) {
      const avgBpm = bpmSum / bpmCount;
      const bpmEnergy = Math.max(0, Math.min(1, (avgBpm - 70) / 90));
      return avgIntensity * 0.65 + bpmEnergy * 0.35;
    }
    return avgIntensity;
  });

  const maxRaw = Math.max(...rawValues, 0);
  if (maxRaw <= 0) {
    return [40, 72, 58, 30];
  }

  return rawValues.map((v) => {
    const normalized = v / maxRaw;
    return Math.max(15, Math.min(95, Math.round(20 + normalized * 72)));
  }) as [number, number, number, number];
}

export function clearPlayHistory(): void {
  memoryHistory = [];
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(PLAY_HISTORY_KEY);
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// v2.7.0-dev-4.13: Time-Range Filtering, Cross-Device Sync & Actionable Mixes
// ---------------------------------------------------------------------------

export type StatsTimeRange = "7d" | "30d" | "season" | "year" | "all";

export const STATS_TIME_RANGE_LABELS: Record<StatsTimeRange, string> = {
  "7d": "7D",
  "30d": "30D",
  season: "Season",
  year: "Year",
  all: "All Time",
};

export const STATS_TIME_RANGE_TITLES: Record<StatsTimeRange, string> = {
  "7d": "Weekly Recap",
  "30d": "Monthly Recap",
  season: "Seasonal Recap",
  year: "Yearly Recap",
  all: "All-Time Recap",
};

const DAY_MS = 86_400_000;

export function getTimeRangeDurationMs(range: StatsTimeRange): number | null {
  switch (range) {
    case "7d":
      return 7 * DAY_MS;
    case "30d":
      return 30 * DAY_MS;
    case "season":
      return 90 * DAY_MS;
    case "year":
      return 365 * DAY_MS;
    case "all":
      return null;
  }
}

export function getTimeRangeStartMs(range: StatsTimeRange, nowMs = Date.now()): number {
  const dur = getTimeRangeDurationMs(range);
  return dur === null ? 0 : Math.max(0, nowMs - dur);
}

export function filterPlayHistoryByRange(
  events: PlayHistoryEvent[],
  range: StatsTimeRange,
  nowMs = Date.now()
): PlayHistoryEvent[] {
  if (range === "all") return events;
  const startMs = getTimeRangeStartMs(range, nowMs);
  return events.filter((ev) => ev.playedAt >= startMs && ev.playedAt <= nowMs + 60_000);
}

export interface PeriodRecapSummary {
  range: StatsTimeRange;
  title: string;
  totalPlays: number;
  totalSecs: number;
  deltaPlaysPct: number | null;
  topArtist: { name: string; plays: number } | null;
  topAlbum: { name: string; artist: string; plays: number } | null;
  topTrack: { id: string; title: string; artist: string; plays: number } | null;
  topGenre: string | null;
  topArtists: { name: string; plays: number; secs: number }[];
  topAlbums: { name: string; artist: string; plays: number; secs: number }[];
  topTracks: { id: string; title: string; artist: string; album: string; plays: number }[];
  topGenres: [string, number][];
  persona: string;
  topTrackIds: string[];
  trackPlayCounts: Record<string, number>;
  usedTimestampedHistory: boolean;
}

function deriveListeningPersona(
  events: PlayHistoryEvent[],
  topGenre: string | null,
  uniqueArtists: number
): string {
  if (events.length === 0) return "Library Explorer";
  let lateNight = 0;
  let highBpm = 0;
  let bpmSamples = 0;
  for (const ev of events) {
    const h = new Date(ev.playedAt).getHours();
    if (h >= 22 || h < 4) lateNight++;
    if (typeof ev.bpm === "number" && Number.isFinite(ev.bpm) && ev.bpm > 0) {
      bpmSamples++;
      if (ev.bpm >= 122) highBpm++;
    }
  }
  if (lateNight / events.length >= 0.35) return "Midnight audiophile";
  if (bpmSamples >= 4 && highBpm / bpmSamples >= 0.55) return "High-Voltage Kinetic";
  if (uniqueArtists >= Math.max(12, Math.floor(events.length * 0.6))) return "Sonic Wanderer";
  if (topGenre) return `${topGenre} Devotee`;
  return "Deep-Cut Curator";
}

export function computePeriodRecapSummary(
  tracks: Track[],
  events: PlayHistoryEvent[],
  range: StatsTimeRange,
  nowMs = Date.now()
): PeriodRecapSummary {
  const filtered = filterPlayHistoryByRange(events, range, nowMs);
  const durMs = getTimeRangeDurationMs(range);
  let deltaPlaysPct: number | null = null;
  if (durMs !== null) {
    const prevStart = Math.max(0, nowMs - durMs * 2);
    const prevEnd = Math.max(0, nowMs - durMs);
    const prevCount = events.filter(
      (ev) => ev.playedAt >= prevStart && ev.playedAt < prevEnd
    ).length;
    if (prevCount > 0) {
      deltaPlaysPct = Math.round(((filtered.length - prevCount) / prevCount) * 100);
    }
  }

  const startMs = getTimeRangeStartMs(range, nowMs);
  const artistMap = new Map<string, { name: string; plays: number; secs: number }>();
  const albumMap = new Map<string, { name: string; artist: string; plays: number; secs: number }>();
  const trackMap = new Map<
    string,
    { id: string; title: string; artist: string; album: string; plays: number }
  >();
  const genreMap = new Map<string, number>();

  let totalPlays = 0;
  let totalSecs = 0;

  const parseIsoMs = (iso?: string): number | null => {
    if (!iso || typeof iso !== "string") return null;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  };

  // 1. Count all timestamped PlayHistoryEvents inside this time range
  const eventCountsByTrack = new Map<string, number>();
  for (const ev of filtered) {
    eventCountsByTrack.set(ev.trackId, (eventCountsByTrack.get(ev.trackId) ?? 0) + 1);
    totalPlays += 1;
    const sec = Math.max(0, ev.durationSecs || 0);
    totalSecs += sec;

    const aKey = (ev.artist || "Unknown Artist").trim();
    const ar = artistMap.get(aKey) ?? { name: aKey, plays: 0, secs: 0 };
    ar.plays += 1;
    ar.secs += sec;
    artistMap.set(aKey, ar);

    const albName = (ev.album || "Unknown Album").trim();
    const albKey = `${albName}::${aKey}`;
    const alb = albumMap.get(albKey) ?? { name: albName, artist: aKey, plays: 0, secs: 0 };
    alb.plays += 1;
    alb.secs += sec;
    albumMap.set(albKey, alb);

    const tr = trackMap.get(ev.trackId) ?? {
      id: ev.trackId,
      title: ev.title,
      artist: aKey,
      album: albName,
      plays: 0,
    };
    tr.plays += 1;
    trackMap.set(ev.trackId, tr);

    if (ev.genre?.trim()) {
      genreMap.set(ev.genre.trim(), (genreMap.get(ev.genre.trim()) ?? 0) + 1);
    }
  }

  // 2. Reconcile with server play counts (Navidrome/Jellyfin/Plex):
  // - For "all": every track's server playCount belongs to all-time.
  // - For bounded ranges (7d/30d/season/year):
  //   * If a track was added inside this window (dateAdded >= startMs), ALL of its server plays
  //     must have occurred inside this window (e.g., a 1-year-old Navidrome library gives identical
  //     Year and All Time stats even before Gamify local history existed).
  //   * Otherwise, if lastPlayed >= startMs (played on another client during this window),
  //     ensure at least 1 play is reflected in this window.
  let usedServerFallback = false;
  for (const t of tracks) {
    const serverPlays = Math.max(0, t.plays ?? 0);
    if (serverPlays <= 0) continue;

    let serverWindowPlays = 0;
    if (range === "all") {
      serverWindowPlays = serverPlays;
    } else {
      const addedMs = parseIsoMs(t.dateAdded);
      const lastPlayedMs = parseIsoMs(t.lastPlayed);
      if (addedMs !== null && addedMs >= startMs && addedMs <= nowMs + 60_000) {
        serverWindowPlays = serverPlays;
      } else if (lastPlayedMs !== null && lastPlayedMs >= startMs && lastPlayedMs <= nowMs + 60_000) {
        serverWindowPlays = 1;
      }
    }

    const alreadyCounted = eventCountsByTrack.get(t.id) ?? 0;
    const delta = serverWindowPlays - alreadyCounted;
    if (delta <= 0) continue;

    usedServerFallback = true;
    totalPlays += delta;
    const sec = delta * Math.max(0, t.durationSecs || 0);
    totalSecs += sec;

    const aKey = (t.artist || "Unknown Artist").trim();
    const ar = artistMap.get(aKey) ?? { name: aKey, plays: 0, secs: 0 };
    ar.plays += delta;
    ar.secs += sec;
    artistMap.set(aKey, ar);

    const albName = (t.album || "Unknown Album").trim();
    const albKey = `${albName}::${aKey}`;
    const alb = albumMap.get(albKey) ?? { name: albName, artist: aKey, plays: 0, secs: 0 };
    alb.plays += delta;
    alb.secs += sec;
    albumMap.set(albKey, alb);

    const tr = trackMap.get(t.id) ?? {
      id: t.id,
      title: t.title,
      artist: aKey,
      album: albName,
      plays: 0,
    };
    tr.plays += delta;
    trackMap.set(t.id, tr);

    if (t.genre?.trim()) {
      genreMap.set(t.genre.trim(), (genreMap.get(t.genre.trim()) ?? 0) + delta);
    }
  }
  const useEvents = filtered.length > 0 && !usedServerFallback;

  const topArtists = Array.from(artistMap.values()).sort((a, b) => b.plays - a.plays);
  const topAlbums = Array.from(albumMap.values()).sort((a, b) => b.plays - a.plays);
  const topTracks = Array.from(trackMap.values()).sort((a, b) => b.plays - a.plays);
  const topGenres = Array.from(genreMap.entries()).sort((a, b) => b[1] - a[1]);

  const trackPlayCounts: Record<string, number> = {};
  for (const [id, tr] of trackMap.entries()) {
    if (tr.plays > 0) trackPlayCounts[id] = tr.plays;
  }

  return {
    range,
    title: STATS_TIME_RANGE_TITLES[range],
    totalPlays,
    totalSecs,
    deltaPlaysPct,
    topArtist: topArtists[0] ? { name: topArtists[0].name, plays: topArtists[0].plays } : null,
    topAlbum: topAlbums[0]
      ? { name: topAlbums[0].name, artist: topAlbums[0].artist, plays: topAlbums[0].plays }
      : null,
    topTrack: topTracks[0]
      ? {
          id: topTracks[0].id,
          title: topTracks[0].title,
          artist: topTracks[0].artist,
          plays: topTracks[0].plays,
        }
      : null,
    topGenre: topGenres[0]?.[0] ?? null,
    topArtists: topArtists.slice(0, 10),
    topAlbums: topAlbums.slice(0, 10),
    topTracks: topTracks.slice(0, 25),
    topGenres: topGenres.slice(0, 10),
    persona: deriveListeningPersona(filtered, topGenres[0]?.[0] ?? null, artistMap.size),
    topTrackIds: topTracks.slice(0, 25).map((t) => t.id),
    trackPlayCounts,
    usedTimestampedHistory: useEvents && range !== "all",
  };
}

/**
 * 1-Click Mix: "On Repeat" — tracks played most frequently over the last 30 days
 * (falls back to highest all-time plays if no recent timestamped plays exist).
 */
export function buildOnRepeatTracks(
  tracks: Track[],
  events: PlayHistoryEvent[],
  limit = 25,
  nowMs = Date.now()
): Track[] {
  const recent = filterPlayHistoryByRange(events, "30d", nowMs);
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const scores = new Map<string, number>();

  for (const ev of recent) {
    if (!byId.has(ev.trackId)) continue;
    const ageDays = Math.max(0, (nowMs - ev.playedAt) / DAY_MS);
    const recencyWeight = 1 + Math.max(0, 1 - ageDays / 30) * 0.5;
    scores.set(ev.trackId, (scores.get(ev.trackId) ?? 0) + recencyWeight);
  }

  if (scores.size > 0) {
    return Array.from(scores.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([id]) => byId.get(id)!)
      .filter(Boolean);
  }

  return [...tracks]
    .filter((t) => (t.plays ?? 0) > 0)
    .sort((a, b) => (b.plays ?? 0) - (a.plays ?? 0))
    .slice(0, limit);
}

/**
 * 1-Click Mix: "Forgotten Favorites" — loved or high-play tracks with zero plays
 * in the last `daysThreshold` days (default 45d).
 */
export function buildForgottenFavorites(
  tracks: Track[],
  events: PlayHistoryEvent[],
  daysThreshold = 45,
  limit = 25,
  nowMs = Date.now()
): Track[] {
  const cutoffMs = nowMs - daysThreshold * DAY_MS;
  const lastPlayedByTrack = new Map<string, number>();
  for (const ev of events) {
    const prev = lastPlayedByTrack.get(ev.trackId) ?? 0;
    if (ev.playedAt > prev) lastPlayedByTrack.set(ev.trackId, ev.playedAt);
  }

  return tracks
    .filter((t) => {
      const isFavOrPopular = Boolean(t.starred) || (t.plays ?? 0) >= 3;
      if (!isFavOrPopular) return false;
      const last = lastPlayedByTrack.get(t.id) ?? 0;
      return last < cutoffMs;
    })
    .sort((a, b) => {
      const aScore = (a.starred ? 20 : 0) + (a.plays ?? 0);
      const bScore = (b.starred ? 20 : 0) + (b.plays ?? 0);
      return bScore - aScore;
    })
    .slice(0, limit);
}

/**
 * 1-Click Mix: "Unplayed Gems" — 0-play tracks in the library, prioritizing
 * artists and genres the user already listens to.
 */
export function buildUnplayedGems(tracks: Track[], limit = 25): Track[] {
  const artistAffinity = new Map<string, number>();
  const genreAffinity = new Map<string, number>();
  for (const t of tracks) {
    const w = (t.plays ?? 0) + (t.starred ? 5 : 0);
    if (w <= 0) continue;
    const ar = (t.artist || "").trim().toLowerCase();
    if (ar) artistAffinity.set(ar, (artistAffinity.get(ar) ?? 0) + w);
    const g = (t.genre || "").trim().toLowerCase();
    if (g) genreAffinity.set(g, (genreAffinity.get(g) ?? 0) + w);
  }

  return tracks
    .filter((t) => (t.plays ?? 0) === 0)
    .sort((a, b) => {
      const aScore =
        (artistAffinity.get((a.artist || "").trim().toLowerCase()) ?? 0) * 2 +
        (genreAffinity.get((a.genre || "").trim().toLowerCase()) ?? 0);
      const bScore =
        (artistAffinity.get((b.artist || "").trim().toLowerCase()) ?? 0) * 2 +
        (genreAffinity.get((b.genre || "").trim().toLowerCase()) ?? 0);
      return bScore - aScore;
    })
    .slice(0, limit);
}

/**
 * Bidirectional play-history sync with Companion SQLite (`/api/v1/stats/plays`).
 * Merges remote events from phone/desktop into localStorage deduplicated by `(trackId, playedAt)`.
 */
export async function syncPlayHistoryWithCompanion(
  companionUrl: string,
  authHeaders: Record<string, string>
): Promise<number> {
  const cleanUrl = (companionUrl || "").trim().replace(/\/+$/, "");
  if (!cleanUrl) return getPlayHistory().length;

  const local = getPlayHistory();
  try {
    // 1. Push recent local events (idempotent INSERT OR IGNORE on Companion)
    if (local.length > 0) {
      await fetch(`${cleanUrl}/api/v1/stats/plays`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...authHeaders,
        },
        body: JSON.stringify({ events: local.slice(0, 500) }),
      });
    }

    // 2. Pull merged cross-device history
    const resp = await fetch(`${cleanUrl}/api/v1/stats/plays?limit=5000`, {
      headers: authHeaders,
    });
    if (!resp.ok) return local.length;
    const data = (await resp.json()) as { events?: PlayHistoryEvent[] };
    if (!Array.isArray(data.events) || data.events.length === 0) return local.length;

    const mergedMap = new Map<string, PlayHistoryEvent>();
    for (const ev of [...local, ...data.events]) {
      if (!ev?.trackId || !Number.isFinite(ev.playedAt)) continue;
      mergedMap.set(`${ev.trackId}:${ev.playedAt}`, ev);
    }
    const merged = Array.from(mergedMap.values())
      .sort((a, b) => b.playedAt - a.playedAt)
      .slice(0, MAX_HISTORY_EVENTS);

    memoryHistory = merged;
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.setItem(PLAY_HISTORY_KEY, JSON.stringify(merged));
      } catch {
        // ignore quota errors
      }
    }
    return merged.length;
  } catch {
    return local.length;
  }
}

// ---------------------------------------------------------------------------
// v2.7.1: 4-Zone Play Outcomes, Entity Affinity, Behavior Profile & Playlist Exclude
// ---------------------------------------------------------------------------

export const INTERLUDE_MIN_DURATION_SECS = 60;
export const EXCLUDED_FLOW_PLAYLISTS_KEY = "gamify_excluded_flow_playlists_v1";

/**
 * Classifies a play into the 4-zone continuum:
 * - Interlude guard: tracks `< 60s` always return `"neutral"` so skits/intros don't skew vibe learning.
 * - `isReplay` → `"replay"`
 * - `>= 85%` → `"full"`
 * - `listenedSecs >= 2 && (pct < 20 || listenedSecs < 30)` → `"early_skip"`
 * - `20% <= pct < 55%` → `"mid_skip"`
 * - otherwise (`< 2s` accidental tap or `55% <= pct < 85%`) → `"neutral"`
 */
export function classifyPlayOutcome(
  listenedSecs: number,
  durationSecs: number,
  isReplay = false
): PlayOutcome {
  if (!Number.isFinite(durationSecs) || durationSecs < INTERLUDE_MIN_DURATION_SECS) {
    return "neutral";
  }
  const safeListened = Number.isFinite(listenedSecs) ? Math.max(0, listenedSecs) : 0;
  if (isReplay) {
    return "replay";
  }
  const pct = (safeListened / durationSecs) * 100;
  if (pct >= 85) {
    return "full";
  }
  if (safeListened >= 2 && (pct < 20 || safeListened < 30)) {
    return "early_skip";
  }
  if (pct >= 20 && pct < 55) {
    return "mid_skip";
  }
  return "neutral";
}

export interface EntityAffinityProfile {
  artistPlays: number;
  artistListenSec: number;
  albumPlays: number;
  /** Historical artist completion rate (0..1). */
  completionRate: number;
  /** Dynamic early-skip artist penalty multiplier: 1.0 (<15m) down to 0.30 (>2h or >=85% completion with >=8 plays). */
  skipPenaltyMultiplier: number;
  /** Normalized logarithmic affinity score (0..1). */
  affinityScore: number;
}

/**
 * Computes logarithmic artist/album affinity and dynamic skip-penalty protection
 * from timestamped play history (legacy events without `outcome` count as `"full"`).
 */
export function computeEntityAffinity(
  track: Pick<Track, "artist" | "album" | "starred">,
  history: readonly PlayHistoryEvent[]
): EntityAffinityProfile {
  const targetArtist = (track?.artist || "").trim().toLowerCase();
  const targetAlbum = (track?.album || "").trim().toLowerCase();

  let artistPlays = 0;
  let artistListenSec = 0;
  let albumPlays = 0;
  let artistCompleted = 0;
  let artistOutcomeTotal = 0;

  if (targetArtist) {
    for (const ev of history) {
      if (!ev) continue;
      const evArtist = (ev.artist || "").trim().toLowerCase();
      if (evArtist !== targetArtist) continue;

      const weight = ev.afkDampened ? 0.25 : 1.0;
      const outcome: PlayOutcome = ev.outcome ?? "full";
      const listenSec =
        typeof ev.listenedSecs === "number" && Number.isFinite(ev.listenedSecs) && ev.listenedSecs >= 0
          ? ev.listenedSecs
          : Math.max(0, ev.durationSecs || 0);

      artistListenSec += listenSec * weight;
      artistOutcomeTotal += weight;

      if (outcome === "full" || outcome === "replay") {
        artistPlays += weight;
        artistCompleted += weight;
      } else if (outcome === "neutral") {
        artistPlays += weight * 0.5;
      }

      if (targetAlbum) {
        const evAlbum = (ev.album || "").trim().toLowerCase();
        if (evAlbum === targetAlbum && (outcome === "full" || outcome === "replay" || outcome === "neutral")) {
          albumPlays += weight;
        }
      }
    }
  }

  const completionRate =
    artistOutcomeTotal > 0
      ? Math.max(0, Math.min(1, Math.round((artistCompleted / artistOutcomeTotal) * 1000) / 1000))
      : 0;

  let skipPenaltyMultiplier = 1.0;
  if (artistListenSec >= 7200 || (completionRate >= 0.85 && artistPlays >= 8)) {
    skipPenaltyMultiplier = 0.3;
  } else if (artistListenSec > 900) {
    const t = Math.max(0, Math.min(1, (artistListenSec - 900) / (7200 - 900)));
    skipPenaltyMultiplier = Math.round((1.0 - t * 0.7) * 100) / 100;
  }

  const artistNorm = Math.min(1, Math.log1p(artistPlays) / Math.log1p(50));
  const albumNorm = Math.min(1, Math.log1p(albumPlays) / Math.log1p(25));
  const starredBonus = track?.starred ? 0.25 : 0;
  const completionBonus = artistOutcomeTotal > 0 ? completionRate * 0.15 : 0;
  const affinityScore = Math.max(
    0,
    Math.min(1, Math.round((artistNorm * 0.45 + albumNorm * 0.2 + starredBonus + completionBonus) * 1000) / 1000)
  );

  return {
    artistPlays: Math.round(artistPlays * 100) / 100,
    artistListenSec: Math.round(artistListenSec),
    albumPlays: Math.round(albumPlays * 100) / 100,
    completionRate,
    skipPenaltyMultiplier,
    affinityScore,
  };
}

interface ArtistAffinityAgg {
  artistPlays: number;
  artistListenSec: number;
  artistCompleted: number;
  artistOutcomeTotal: number;
  albums: Map<string, number>;
}

export interface EntityAffinityIndex {
  byArtist: Map<string, ArtistAffinityAgg>;
}

/**
 * Pre-indexes play history in O(H) once so batch Flow scoring does O(1) affinity lookups
 * per candidate track instead of O(N * H) full scans.
 */
export function buildEntityAffinityIndex(
  history: readonly PlayHistoryEvent[]
): EntityAffinityIndex {
  const byArtist = new Map<string, ArtistAffinityAgg>();
  for (const ev of history) {
    if (!ev) continue;
    const evArtist = (ev.artist || "").trim().toLowerCase();
    if (!evArtist) continue;

    let agg = byArtist.get(evArtist);
    if (!agg) {
      agg = {
        artistPlays: 0,
        artistListenSec: 0,
        artistCompleted: 0,
        artistOutcomeTotal: 0,
        albums: new Map(),
      };
      byArtist.set(evArtist, agg);
    }

    const weight = ev.afkDampened ? 0.25 : 1.0;
    const outcome: PlayOutcome = ev.outcome ?? "full";
    const listenSec =
      typeof ev.listenedSecs === "number" && Number.isFinite(ev.listenedSecs) && ev.listenedSecs >= 0
        ? ev.listenedSecs
        : Math.max(0, ev.durationSecs || 0);

    agg.artistListenSec += listenSec * weight;
    agg.artistOutcomeTotal += weight;

    if (outcome === "full" || outcome === "replay") {
      agg.artistPlays += weight;
      agg.artistCompleted += weight;
    } else if (outcome === "neutral") {
      agg.artistPlays += weight * 0.5;
    }

    if (outcome === "full" || outcome === "replay" || outcome === "neutral") {
      const evAlbum = (ev.album || "").trim().toLowerCase();
      if (evAlbum) {
        agg.albums.set(evAlbum, (agg.albums.get(evAlbum) ?? 0) + weight);
      }
    }
  }
  return { byArtist };
}

export function lookupEntityAffinity(
  track: Pick<Track, "artist" | "album" | "starred">,
  index: EntityAffinityIndex
): EntityAffinityProfile {
  const targetArtist = (track?.artist || "").trim().toLowerCase();
  const targetAlbum = (track?.album || "").trim().toLowerCase();
  const agg = targetArtist ? index.byArtist.get(targetArtist) : undefined;

  const artistPlays = agg?.artistPlays ?? 0;
  const artistListenSec = agg?.artistListenSec ?? 0;
  const artistCompleted = agg?.artistCompleted ?? 0;
  const artistOutcomeTotal = agg?.artistOutcomeTotal ?? 0;
  const albumPlays = agg && targetAlbum ? (agg.albums.get(targetAlbum) ?? 0) : 0;

  const completionRate =
    artistOutcomeTotal > 0
      ? Math.max(0, Math.min(1, Math.round((artistCompleted / artistOutcomeTotal) * 1000) / 1000))
      : 0;

  let skipPenaltyMultiplier = 1.0;
  if (artistListenSec >= 7200 || (completionRate >= 0.85 && artistPlays >= 8)) {
    skipPenaltyMultiplier = 0.3;
  } else if (artistListenSec > 900) {
    const t = Math.max(0, Math.min(1, (artistListenSec - 900) / (7200 - 900)));
    skipPenaltyMultiplier = Math.round((1.0 - t * 0.7) * 100) / 100;
  }

  const artistNorm = Math.min(1, Math.log1p(artistPlays) / Math.log1p(50));
  const albumNorm = Math.min(1, Math.log1p(albumPlays) / Math.log1p(25));
  const starredBonus = track?.starred ? 0.25 : 0;
  const completionBonus = artistOutcomeTotal > 0 ? completionRate * 0.15 : 0;
  const affinityScore = Math.max(
    0,
    Math.min(1, Math.round((artistNorm * 0.45 + albumNorm * 0.2 + starredBonus + completionBonus) * 1000) / 1000)
  );

  return {
    artistPlays: Math.round(artistPlays * 100) / 100,
    artistListenSec: Math.round(artistListenSec),
    albumPlays: Math.round(albumPlays * 100) / 100,
    completionRate,
    skipPenaltyMultiplier,
    affinityScore,
  };
}

export interface BehaviorHourBucket {
  windowIndex: number; // 0..5
  startHour: number; // 0, 4, 8, 12, 16, 20
  endHour: number; // 4, 8, 12, 16, 20, 24
  label: string;
  plays: number;
  avgEnergy: number; // 0..100
  avgBpm: number | null;
  topGenres: string[];
}

export interface DayTypeVibeSummary {
  plays: number;
  avgEnergy: number;
  avgBpm: number | null;
  topGenres: string[];
  completionRate: number; // 0..1
}

export interface WeekdayVsWeekendProfile {
  weekday: DayTypeVibeSummary;
  weekend: DayTypeVibeSummary;
  energyDelta: number; // weekend.avgEnergy - weekday.avgEnergy
  bpmDelta: number | null; // weekend.avgBpm - weekday.avgBpm
}

export interface BehaviorTrackStat {
  trackId: string;
  title: string;
  artist: string;
  album: string;
  count: number;
  completionRate: number; // 0..1
}

export interface MonthlyBehaviorSnapshot {
  monthKey: string; // "YYYY-MM"
  label: string; // e.g. "Dec 2026"
  plays: number;
  topGenre: string | null;
  avgEnergy: number; // 0..100
  avgBpm: number | null;
  completionRate: number; // 0..1
  obsessionArtist: { name: string; plays: number } | null;
  obsessionAlbum: { name: string; artist: string; plays: number } | null;
  mostFinished: BehaviorTrackStat[];
  mostSkipped: BehaviorTrackStat[];
}

export interface ListenerBehaviorProfile {
  totalEvents: number;
  generatedAt: number;
  hourBuckets: BehaviorHourBucket[];
  weekdayVsWeekend: WeekdayVsWeekendProfile;
  peakDayOfWeek: { dayIndex: number; dayName: string; plays: number } | null;
  monthlySnapshots: MonthlyBehaviorSnapshot[];
  mostFinished: BehaviorTrackStat[];
  mostSkipped: BehaviorTrackStat[];
}

const CIRCADIAN_WINDOWS = [
  { startHour: 0, endHour: 4, label: "Late Night" },
  { startHour: 4, endHour: 8, label: "Early Morning" },
  { startHour: 8, endHour: 12, label: "Morning" },
  { startHour: 12, endHour: 16, label: "Afternoon" },
  { startHour: 16, endHour: 20, label: "Evening" },
  { startHour: 20, endHour: 24, label: "Night" },
] as const;

const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const SHORT_MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function estimateEventEnergy(ev: PlayHistoryEvent): number {
  let genreHint: number | null = null;
  const g = (ev.genre || "").toLowerCase();
  if (/(metal|hardcore|punk|drum\s*&?\s*bass|dnb|dubstep|hardstyle|edm|techno|thrash)/.test(g)) {
    genreHint = 84;
  } else if (/(rock|house|dance|pop|hip-?hop|rap|electronic|synthwave|funk|disco)/.test(g)) {
    genreHint = 68;
  } else if (/(indie|r&b|soul|alternative|jazz|reggae|country)/.test(g)) {
    genreHint = 52;
  } else if (/(ambient|classical|acoustic|chill|lo-?fi|folk|piano|sleep|ballad|downtempo)/.test(g)) {
    genreHint = 28;
  }

  const hasBpm =
    typeof ev.bpm === "number" && Number.isFinite(ev.bpm) && ev.bpm >= 40 && ev.bpm <= 240;
  if (hasBpm) {
    const bpmEnergy = Math.max(12, Math.min(96, Math.round(((ev.bpm! - 65) / 105) * 78 + 16)));
    return genreHint !== null ? Math.round(bpmEnergy * 0.55 + genreHint * 0.45) : bpmEnergy;
  }
  return genreHint ?? 55;
}

function topGenresFromMap(map: Map<string, number>, limit = 3): string[] {
  return Array.from(map.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([name]) => name);
}

interface TrackOutcomeAcc {
  trackId: string;
  title: string;
  artist: string;
  album: string;
  finished: number;
  skipped: number;
  total: number;
}

function finalizeTrackStats(
  map: Map<string, TrackOutcomeAcc>,
  kind: "finished" | "skipped",
  limit = 5
): BehaviorTrackStat[] {
  return Array.from(map.values())
    .filter((t) => (kind === "finished" ? t.finished > 0 : t.skipped > 0))
    .sort((a, b) => {
      const primary = kind === "finished" ? b.finished - a.finished : b.skipped - a.skipped;
      return primary || b.total - a.total || a.title.localeCompare(b.title);
    })
    .slice(0, limit)
    .map((t) => ({
      trackId: t.trackId,
      title: t.title,
      artist: t.artist,
      album: t.album,
      count: Math.round(kind === "finished" ? t.finished : t.skipped),
      completionRate: t.total > 0 ? Math.round((t.finished / t.total) * 1000) / 1000 : 0,
    }));
}

/**
 * Pure aggregator computing local-first Daily (4-hour circadian windows),
 * Weekly (Weekday vs. Weekend + peak day), and Monthly (taste drift, obsession artist/album,
 * Most Finished vs. Most Skipped) listener behavior profiles.
 */
export function computeListenerBehaviorProfile(
  entries: readonly PlayHistoryEvent[],
  now = new Date()
): ListenerBehaviorProfile {
  const hourAccs = CIRCADIAN_WINDOWS.map((w, idx) => ({
    windowIndex: idx,
    startHour: w.startHour,
    endHour: w.endHour,
    label: w.label,
    plays: 0,
    energySum: 0,
    energyWeight: 0,
    bpmSum: 0,
    bpmWeight: 0,
    genres: new Map<string, number>(),
  }));

  const createDayTypeAcc = () => ({
    plays: 0,
    energySum: 0,
    energyWeight: 0,
    bpmSum: 0,
    bpmWeight: 0,
    genres: new Map<string, number>(),
    completed: 0,
    outcomeTotal: 0,
  });

  const weekdayAcc = createDayTypeAcc();
  const weekendAcc = createDayTypeAcc();
  const dayOfWeekCounts = new Array<number>(7).fill(0);

  interface MonthAcc {
    monthKey: string;
    label: string;
    plays: number;
    energySum: number;
    energyWeight: number;
    bpmSum: number;
    bpmWeight: number;
    completed: number;
    outcomeTotal: number;
    genres: Map<string, number>;
    artists: Map<string, { name: string; plays: number }>;
    albums: Map<string, { name: string; artist: string; plays: number }>;
    tracks: Map<string, TrackOutcomeAcc>;
  }

  const monthMap = new Map<string, MonthAcc>();
  const globalTracks = new Map<string, TrackOutcomeAcc>();

  let totalEvents = 0;

  const updateTrackAcc = (
    map: Map<string, TrackOutcomeAcc>,
    ev: PlayHistoryEvent,
    outcome: PlayOutcome,
    weight: number
  ) => {
    if (!ev.trackId) return;
    let acc = map.get(ev.trackId);
    if (!acc) {
      acc = {
        trackId: ev.trackId,
        title: ev.title || ev.trackId,
        artist: ev.artist || "Unknown Artist",
        album: ev.album || "Unknown Album",
        finished: 0,
        skipped: 0,
        total: 0,
      };
      map.set(ev.trackId, acc);
    }
    acc.total += weight;
    if (outcome === "full" || outcome === "replay") {
      acc.finished += weight;
    } else if (outcome === "early_skip" || outcome === "mid_skip") {
      acc.skipped += weight;
    }
  };

  for (const ev of entries) {
    if (!ev || typeof ev.playedAt !== "number" || !Number.isFinite(ev.playedAt)) continue;
    totalEvents += 1;

    const weight = ev.afkDampened ? 0.25 : 1.0;
    const outcome: PlayOutcome = ev.outcome ?? "full";
    const isCompleted = outcome === "full" || outcome === "replay";
    const energy = estimateEventEnergy(ev);
    const hasBpm =
      typeof ev.bpm === "number" && Number.isFinite(ev.bpm) && ev.bpm >= 40 && ev.bpm <= 240;
    const genre = ev.genre?.trim() || "";

    const d = new Date(ev.playedAt);
    const hour = d.getHours();
    const dow = d.getDay();
    const winIdx = Math.max(0, Math.min(5, Math.floor(hour / 4)));

    // 1. Daily circadian bucket
    const hb = hourAccs[winIdx];
    hb.plays += weight;
    hb.energySum += energy * weight;
    hb.energyWeight += weight;
    if (hasBpm) {
      hb.bpmSum += ev.bpm! * weight;
      hb.bpmWeight += weight;
    }
    if (genre && outcome !== "early_skip") {
      hb.genres.set(genre, (hb.genres.get(genre) ?? 0) + weight);
    }

    // 2. Weekly weekday vs weekend + peak day
    if (dow >= 0 && dow < 7) {
      dayOfWeekCounts[dow] += 1;
    }
    const dayAcc = dow === 0 || dow === 6 ? weekendAcc : weekdayAcc;
    dayAcc.plays += weight;
    dayAcc.energySum += energy * weight;
    dayAcc.energyWeight += weight;
    if (hasBpm) {
      dayAcc.bpmSum += ev.bpm! * weight;
      dayAcc.bpmWeight += weight;
    }
    if (genre && outcome !== "early_skip") {
      dayAcc.genres.set(genre, (dayAcc.genres.get(genre) ?? 0) + weight);
    }
    dayAcc.outcomeTotal += weight;
    if (isCompleted) dayAcc.completed += weight;

    // 3. Monthly snapshot
    const year = d.getFullYear();
    const month = d.getMonth();
    const monthKey = `${year}-${String(month + 1).padStart(2, "0")}`;
    let mAcc = monthMap.get(monthKey);
    if (!mAcc) {
      mAcc = {
        monthKey,
        label: `${SHORT_MONTH_NAMES[month] ?? "Jan"} ${year}`,
        plays: 0,
        energySum: 0,
        energyWeight: 0,
        bpmSum: 0,
        bpmWeight: 0,
        completed: 0,
        outcomeTotal: 0,
        genres: new Map(),
        artists: new Map(),
        albums: new Map(),
        tracks: new Map(),
      };
      monthMap.set(monthKey, mAcc);
    }
    mAcc.plays += weight;
    mAcc.energySum += energy * weight;
    mAcc.energyWeight += weight;
    if (hasBpm) {
      mAcc.bpmSum += ev.bpm! * weight;
      mAcc.bpmWeight += weight;
    }
    mAcc.outcomeTotal += weight;
    if (isCompleted) mAcc.completed += weight;

    if (genre && outcome !== "early_skip") {
      mAcc.genres.set(genre, (mAcc.genres.get(genre) ?? 0) + weight);
    }
    if (outcome !== "early_skip") {
      const artistName = (ev.artist || "Unknown Artist").trim();
      const artistKey = artistName.toLowerCase();
      const ar = mAcc.artists.get(artistKey) ?? { name: artistName, plays: 0 };
      ar.plays += weight;
      mAcc.artists.set(artistKey, ar);

      const albumName = (ev.album || "Unknown Album").trim();
      const albumKey = `${albumName.toLowerCase()}::${artistKey}`;
      const alb = mAcc.albums.get(albumKey) ?? { name: albumName, artist: artistName, plays: 0 };
      alb.plays += weight;
      mAcc.albums.set(albumKey, alb);
    }

    updateTrackAcc(mAcc.tracks, ev, outcome, weight);
    updateTrackAcc(globalTracks, ev, outcome, weight);
  }

  const hourBuckets: BehaviorHourBucket[] = hourAccs.map((hb) => ({
    windowIndex: hb.windowIndex,
    startHour: hb.startHour,
    endHour: hb.endHour,
    label: hb.label,
    plays: Math.round(hb.plays),
    avgEnergy: hb.energyWeight > 0 ? Math.round(hb.energySum / hb.energyWeight) : 55,
    avgBpm: hb.bpmWeight > 0 ? Math.round(hb.bpmSum / hb.bpmWeight) : null,
    topGenres: topGenresFromMap(hb.genres, 3),
  }));

  const finalizeDayType = (acc: ReturnType<typeof createDayTypeAcc>): DayTypeVibeSummary => ({
    plays: Math.round(acc.plays),
    avgEnergy: acc.energyWeight > 0 ? Math.round(acc.energySum / acc.energyWeight) : 55,
    avgBpm: acc.bpmWeight > 0 ? Math.round(acc.bpmSum / acc.bpmWeight) : null,
    topGenres: topGenresFromMap(acc.genres, 3),
    completionRate:
      acc.outcomeTotal > 0 ? Math.round((acc.completed / acc.outcomeTotal) * 1000) / 1000 : 0,
  });

  const weekday = finalizeDayType(weekdayAcc);
  const weekend = finalizeDayType(weekendAcc);

  let peakDayIdx = -1;
  let peakDayPlays = 0;
  for (let i = 0; i < 7; i++) {
    if (dayOfWeekCounts[i] > peakDayPlays) {
      peakDayPlays = dayOfWeekCounts[i];
      peakDayIdx = i;
    }
  }
  const peakDayOfWeek =
    peakDayIdx >= 0
      ? { dayIndex: peakDayIdx, dayName: DAY_NAMES[peakDayIdx], plays: peakDayPlays }
      : null;

  const monthlySnapshots: MonthlyBehaviorSnapshot[] = Array.from(monthMap.values())
    .sort((a, b) => a.monthKey.localeCompare(b.monthKey))
    .map((m) => {
      const topGenres = topGenresFromMap(m.genres, 1);
      const topArtist = Array.from(m.artists.values()).sort(
        (a, b) => b.plays - a.plays || a.name.localeCompare(b.name)
      )[0];
      const topAlbum = Array.from(m.albums.values()).sort(
        (a, b) => b.plays - a.plays || a.name.localeCompare(b.name)
      )[0];
      return {
        monthKey: m.monthKey,
        label: m.label,
        plays: Math.round(m.plays),
        topGenre: topGenres[0] ?? null,
        avgEnergy: m.energyWeight > 0 ? Math.round(m.energySum / m.energyWeight) : 55,
        avgBpm: m.bpmWeight > 0 ? Math.round(m.bpmSum / m.bpmWeight) : null,
        completionRate:
          m.outcomeTotal > 0 ? Math.round((m.completed / m.outcomeTotal) * 1000) / 1000 : 0,
        obsessionArtist: topArtist ? { name: topArtist.name, plays: Math.round(topArtist.plays) } : null,
        obsessionAlbum: topAlbum
          ? { name: topAlbum.name, artist: topAlbum.artist, plays: Math.round(topAlbum.plays) }
          : null,
        mostFinished: finalizeTrackStats(m.tracks, "finished", 5),
        mostSkipped: finalizeTrackStats(m.tracks, "skipped", 5),
      };
    });

  return {
    totalEvents,
    generatedAt: now.getTime(),
    hourBuckets,
    weekdayVsWeekend: {
      weekday,
      weekend,
      energyDelta: weekend.avgEnergy - weekday.avgEnergy,
      bpmDelta:
        weekend.avgBpm !== null && weekday.avgBpm !== null
          ? weekend.avgBpm - weekday.avgBpm
          : null,
    },
    peakDayOfWeek,
    monthlySnapshots,
    mostFinished: finalizeTrackStats(globalTracks, "finished", 5),
    mostSkipped: finalizeTrackStats(globalTracks, "skipped", 5),
  };
}

export interface FlowBehaviorPrior {
  windowLabel: string;
  dayContext: "weekday" | "weekend";
  /** Lowercase genre -> subtle +6..+10 prior boost for the active circadian & weekday/weekend context. */
  preferredGenres: Record<string, number>;
  /** Blended target perceived energy (0..100) for the active hour & day context, or null when insufficient data. */
  targetEnergy: number | null;
  /** Subtle +6..+10 boost when candidate energy is close to `targetEnergy` (0 when insufficient data). */
  energyBonus: number;
  /** Confidence (0..1) scaled by historical sample count. */
  confidence: number;
}

/**
 * Extracts subtle `+6..+10` genre & energy priors from a `ListenerBehaviorProfile`
 * for the active 4-hour circadian window and weekday/weekend context.
 */
export function getFlowBehaviorPrior(
  profile: ListenerBehaviorProfile,
  now = new Date()
): FlowBehaviorPrior {
  const hour = now.getHours();
  const winIdx = Math.max(0, Math.min(5, Math.floor(hour / 4)));
  const isWeekend = now.getDay() === 0 || now.getDay() === 6;
  const dayContext: "weekday" | "weekend" = isWeekend ? "weekend" : "weekday";

  const bucket = profile.hourBuckets[winIdx];
  const daySlice = isWeekend
    ? profile.weekdayVsWeekend.weekend
    : profile.weekdayVsWeekend.weekday;

  const windowLabel = bucket?.label ?? CIRCADIAN_WINDOWS[winIdx].label;
  const bucketPlays = bucket?.plays ?? 0;
  const dayPlays = daySlice?.plays ?? 0;

  if (bucketPlays < 3 && dayPlays < 3) {
    return {
      windowLabel,
      dayContext,
      preferredGenres: {},
      targetEnergy: null,
      energyBonus: 0,
      confidence: 0,
    };
  }

  const confidence = Math.min(1, Math.round(((bucketPlays + dayPlays * 0.5) / 15) * 100) / 100);
  const targetEnergy =
    bucketPlays >= 3 && dayPlays >= 3
      ? Math.round(bucket.avgEnergy * 0.65 + daySlice.avgEnergy * 0.35)
      : bucketPlays >= 3
        ? bucket.avgEnergy
        : daySlice.avgEnergy;
  const energyBonus = Math.max(6, Math.min(10, Math.round(6 + confidence * 4)));

  const genreScores = new Map<string, number>();
  if (bucketPlays >= 3) {
    bucket.topGenres.forEach((g, idx) => {
      const key = g.trim().toLowerCase();
      if (!key) return;
      genreScores.set(key, (genreScores.get(key) ?? 0) + (3 - idx) * 2);
    });
  }
  if (dayPlays >= 3) {
    daySlice.topGenres.forEach((g, idx) => {
      const key = g.trim().toLowerCase();
      if (!key) return;
      genreScores.set(key, (genreScores.get(key) ?? 0) + (3 - idx));
    });
  }

  const rankedGenres = Array.from(genreScores.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3);

  const preferredGenres: Record<string, number> = {};
  rankedGenres.forEach(([genre], idx) => {
    const raw = idx === 0 ? 8 + confidence * 2 : idx === 1 ? 7 + confidence * 1.5 : 6;
    preferredGenres[genre] = Math.max(6, Math.min(10, Math.round(raw)));
  });

  return {
    windowLabel,
    dayContext,
    preferredGenres,
    targetEnergy,
    energyBonus,
    confidence,
  };
}

/**
 * Loads the list of playlist IDs excluded from Flow learning & Lookback aggregation.
 */
export function loadExcludedFlowPlaylists(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(EXCLUDED_FLOW_PLAYLISTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of parsed) {
      if (typeof id === "string" && id.trim() && !seen.has(id.trim())) {
        seen.add(id.trim());
        out.push(id.trim());
      }
    }
    return out;
  } catch {
    return [];
  }
}

function saveExcludedFlowPlaylists(ids: string[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(EXCLUDED_FLOW_PLAYLISTS_KEY, JSON.stringify(ids));
  } catch {
    // ignore storage errors
  }
}

export function isPlaylistExcludedFromFlow(playlistId: string | null | undefined): boolean {
  const clean = (playlistId || "").trim();
  if (!clean) return false;
  return loadExcludedFlowPlaylists().includes(clean);
}

export function setPlaylistExcludedFromFlow(playlistId: string, excluded: boolean): boolean {
  const clean = (playlistId || "").trim();
  if (!clean) return false;
  const current = loadExcludedFlowPlaylists();
  const has = current.includes(clean);
  if (excluded && !has) {
    saveExcludedFlowPlaylists([...current, clean]);
  } else if (!excluded && has) {
    saveExcludedFlowPlaylists(current.filter((id) => id !== clean));
  }
  return excluded;
}

export function togglePlaylistExcludedFromFlow(playlistId: string): boolean {
  const clean = (playlistId || "").trim();
  if (!clean) return false;
  const currentlyExcluded = isPlaylistExcludedFromFlow(clean);
  return setPlaylistExcludedFromFlow(clean, !currentlyExcluded);
}

export function clearExcludedFlowPlaylists(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(EXCLUDED_FLOW_PLAYLISTS_KEY);
  } catch {
    // ignore storage errors
  }
}

// ---------------------------------------------------------------------------
// v2.7.1 (#19): Spotify GDPR JSON & Last.fm CSV History Importer
// ---------------------------------------------------------------------------

export type ExternalHistorySource = "spotify_gdpr" | "lastfm_csv";

export type ExternalHistoryFileInput =
  | { name: string; content: string }
  | { name: string; text: () => Promise<string> };

export interface ParsedExternalPlay {
  source: ExternalHistorySource;
  title: string;
  artist: string;
  album: string;
  playedAt: number;
  listenedSecs?: number;
}

export interface ImportedHistorySummary {
  totalParsed: number;
  filteredShortPlays: number;
  matchedCatalogCount: number;
  unmatchedHistoricalCount: number;
  dedupedSkippedCount: number;
  importedCount: number;
  sources: ExternalHistorySource[];
}

const IMPORT_DEDUPE_WINDOW_MS = 10_000;
const SPOTIFY_MIN_MS_PLAYED = 30_000;

function normalizeImportTitle(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s*\((?:feat\.?|ft\.?|remaster(?:ed)?|deluxe|radio edit|single version)[^)]*\)/gi, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function stableShortHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/**
 * Parses Spotify Extended Streaming History (`Streaming_History_Audio_*.json` / `endsong_*.json`)
 * as well as basic `StreamingHistory*.json`, filtering out plays shorter than 30 seconds.
 */
export function parseSpotifyGdprJson(rawJson: string): {
  plays: ParsedExternalPlay[];
  filteredShortPlays: number;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { plays: [], filteredShortPlays: 0 };
  }
  if (!Array.isArray(parsed)) return { plays: [], filteredShortPlays: 0 };

  const plays: ParsedExternalPlay[] = [];
  let filteredShortPlays = 0;

  for (const row of parsed) {
    if (!row || typeof row !== "object") continue;
    const rec = row as Record<string, unknown>;

    const msPlayedRaw =
      typeof rec.ms_played === "number"
        ? rec.ms_played
        : typeof rec.msPlayed === "number"
          ? rec.msPlayed
          : NaN;
    if (!Number.isFinite(msPlayedRaw) || msPlayedRaw < SPOTIFY_MIN_MS_PLAYED) {
      if (Number.isFinite(msPlayedRaw)) filteredShortPlays += 1;
      continue;
    }

    const titleRaw =
      typeof rec.master_metadata_track_name === "string"
        ? rec.master_metadata_track_name
        : typeof rec.trackName === "string"
          ? rec.trackName
          : "";
    const artistRaw =
      typeof rec.master_metadata_album_artist_name === "string"
        ? rec.master_metadata_album_artist_name
        : typeof rec.artistName === "string"
          ? rec.artistName
          : "";
    const albumRaw =
      typeof rec.master_metadata_album_album_name === "string"
        ? rec.master_metadata_album_album_name
        : "";
    const tsRaw =
      typeof rec.ts === "string"
        ? rec.ts
        : typeof rec.endTime === "string"
          ? rec.endTime.includes("T")
            ? rec.endTime
            : `${rec.endTime.replace(" ", "T")}:00Z`
          : "";

    const title = titleRaw.trim();
    const artist = artistRaw.trim();
    const playedAt = tsRaw ? Date.parse(tsRaw) : NaN;
    if (!title || !artist || !Number.isFinite(playedAt) || playedAt <= 0) continue;

    plays.push({
      source: "spotify_gdpr",
      title,
      artist,
      album: albumRaw.trim(),
      playedAt,
      listenedSecs: Math.round(msPlayedRaw / 1000),
    });
  }

  return { plays, filteredShortPlays };
}

function parseCsvRows(rawCsv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < rawCsv.length; i++) {
    const ch = rawCsv[i];
    if (inQuotes) {
      if (ch === '"') {
        if (rawCsv[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field.trim());
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && rawCsv[i + 1] === "\n") i += 1;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
      }
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) {
    rows.push(row);
  }
  return rows;
}

function parseLastFmTimestampMs(rawUts?: string, rawDate?: string): number {
  if (rawUts && /^\d{9,13}$/.test(rawUts.trim())) {
    const num = Number(rawUts.trim());
    if (Number.isFinite(num) && num > 0) {
      return num < 1e12 ? num * 1000 : num;
    }
  }
  if (rawDate && rawDate.trim()) {
    const parsed = Date.parse(rawDate.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return NaN;
}

/**
 * Parses Last.fm CSV exports (both headered `uts,utc_time,artist,album,track` and
 * standard 4-column `artist,album,track,date` exports).
 */
export function parseLastFmCsv(rawCsv: string): { plays: ParsedExternalPlay[] } {
  const rows = parseCsvRows(rawCsv.replace(/^\uFEFF/, ""));
  if (rows.length === 0) return { plays: [] };

  const headerLower = rows[0].map((c) => c.toLowerCase());
  const hasHeader =
    headerLower.includes("artist") &&
    (headerLower.includes("track") || headerLower.includes("song") || headerLower.includes("title"));

  let utsIdx = -1;
  let dateIdx = -1;
  let artistIdx = 0;
  let albumIdx = 1;
  let trackIdx = 2;
  let startRow = 0;

  if (hasHeader) {
    startRow = 1;
    utsIdx = headerLower.findIndex((h) => h === "uts" || h === "timestamp");
    dateIdx = headerLower.findIndex((h) => h === "utc_time" || h === "date" || h === "played_at");
    artistIdx = headerLower.findIndex((h) => h === "artist" || h === "artist_name");
    albumIdx = headerLower.findIndex((h) => h === "album" || h === "album_name");
    trackIdx = headerLower.findIndex((h) => h === "track" || h === "track_name" || h === "title");
  } else {
    // Classic Last.fm exporter: artist, album, track, date
    artistIdx = 0;
    albumIdx = 1;
    trackIdx = 2;
    dateIdx = 3;
  }

  const plays: ParsedExternalPlay[] = [];
  for (let i = startRow; i < rows.length; i++) {
    const cols = rows[i];
    const artist = artistIdx >= 0 ? (cols[artistIdx] ?? "").trim() : "";
    const album = albumIdx >= 0 ? (cols[albumIdx] ?? "").trim() : "";
    const title = trackIdx >= 0 ? (cols[trackIdx] ?? "").trim() : "";
    const playedAt = parseLastFmTimestampMs(
      utsIdx >= 0 ? cols[utsIdx] : undefined,
      dateIdx >= 0 ? cols[dateIdx] : undefined
    );
    if (!artist || !title || !Number.isFinite(playedAt) || playedAt <= 0) continue;

    plays.push({
      source: "lastfm_csv",
      title,
      artist,
      album,
      playedAt,
    });
  }

  return { plays };
}

/**
 * Imports Spotify GDPR JSON (`Streaming_History_Audio_*.json`) and/or Last.fm CSV files,
 * matching against the user's catalog using normalized titles + cross-script artist aliases,
 * deduplicating within a ±10s window, and persisting into `playHistory` for Listening DNA,
 * Lookbacks, and Flow v2 priors.
 */
export async function importExternalListeningHistory(
  files: readonly ExternalHistoryFileInput[],
  catalogTracks: readonly Track[] = []
): Promise<ImportedHistorySummary> {
  if (IS_GAMIFY_LITE || !Array.isArray(files) || files.length === 0) {
    return {
      totalParsed: 0,
      filteredShortPlays: 0,
      matchedCatalogCount: 0,
      unmatchedHistoricalCount: 0,
      dedupedSkippedCount: 0,
      importedCount: 0,
      sources: [],
    };
  }

  const allParsed: ParsedExternalPlay[] = [];
  const sourceSet = new Set<ExternalHistorySource>();
  let filteredShortPlays = 0;

  for (const file of files) {
    if (!file) continue;
    let content = "";
    try {
      content = "content" in file ? file.content : await file.text();
    } catch {
      continue;
    }
    const trimmed = content.trim();
    if (!trimmed) continue;
    const lowerName = (file.name || "").toLowerCase();
    const isJson = lowerName.endsWith(".json") || trimmed.startsWith("[") || trimmed.startsWith("{");
    if (isJson) {
      const res = parseSpotifyGdprJson(trimmed);
      filteredShortPlays += res.filteredShortPlays;
      if (res.plays.length > 0) {
        sourceSet.add("spotify_gdpr");
        allParsed.push(...res.plays);
      }
    } else {
      const res = parseLastFmCsv(trimmed);
      if (res.plays.length > 0) {
        sourceSet.add("lastfm_csv");
        allParsed.push(...res.plays);
      }
    }
  }

  if (allParsed.length === 0) {
    return {
      totalParsed: 0,
      filteredShortPlays,
      matchedCatalogCount: 0,
      unmatchedHistoricalCount: 0,
      dedupedSkippedCount: 0,
      importedCount: 0,
      sources: Array.from(sourceSet),
    };
  }

  // Pre-index catalog tracks in O(|Catalog|) using `titleKey -> candidates` with cached
  // per-artist canonical keys and per-track Camelot/lossless enrichment so importing
  // 100,000+ Spotify GDPR plays finishes in < 300 ms with O(1) lookups.
  const titleNormCache = new Map<string, string>();
  const getNormTitle = (raw: string): string => {
    let hit = titleNormCache.get(raw);
    if (hit === undefined) {
      hit = normalizeImportTitle(raw);
      titleNormCache.set(raw, hit);
    }
    return hit;
  };

  const artistNormCache = new Map<string, string>();
  const getNormArtist = (raw: string): string => {
    let hit = artistNormCache.get(raw);
    if (hit === undefined) {
      hit = raw.normalize("NFKC").toLowerCase().trim();
      artistNormCache.set(raw, hit);
    }
    return hit;
  };

  const artistKeyCache = new Map<string, Set<string>>();
  const getCanonicalArtistKeySet = (artist: string, artistId?: string): Set<string> => {
    const cacheKey = artistId ? `${artist}\0${artistId}` : artist;
    let set = artistKeyCache.get(cacheKey);
    if (!set) {
      set = new Set<string>(resolveCanonicalArtistKeys(artist, artistId));
      const fallback = getNormArtist(artist);
      if (fallback) set.add(fallback);
      artistKeyCache.set(cacheKey, set);
    }
    return set;
  };

  interface CatalogImportCandidate {
    track: Track;
    normArtist: string;
    artistKeys: Set<string>;
    format?: string;
    camelotKey?: string;
    lossless?: boolean;
  }

  const titleIndex = new Map<string, CatalogImportCandidate[]>();
  for (const track of catalogTracks) {
    const normTitle = getNormTitle(track.title || "");
    if (!normTitle) continue;
    const normArtist = getNormArtist(track.artist || "");
    const artistKeys = getCanonicalArtistKeySet(track.artist || "", track.artistId);
    const format = track.suffix?.trim().toLowerCase().replace(/^\./, "") || undefined;
    const camelotKey = normalizeCamelotKey(inferCamelotKey(track));
    const lossless = inferLosslessFromFormat(format);
    const candidate: CatalogImportCandidate = {
      track,
      normArtist,
      artistKeys,
      format,
      camelotKey,
      lossless,
    };
    let bucket = titleIndex.get(normTitle);
    if (!bucket) {
      bucket = [];
      titleIndex.set(normTitle, bucket);
    }
    bucket.push(candidate);
  }

  const matchCatalogCandidate = (
    normTitle: string,
    rawArtist: string,
    normArtist: string
  ): CatalogImportCandidate | undefined => {
    if (!normTitle) return undefined;
    const candidates = titleIndex.get(normTitle);
    if (!candidates) return undefined;

    // Fast path: exact normalized artist string match (zero cross-script resolution needed)
    for (let i = 0; i < candidates.length; i++) {
      if (candidates[i].normArtist === normArtist) {
        return candidates[i];
      }
    }

    // Cross-script / multi-artist alias path: cached once per unique play.artist string
    const playKeys = getCanonicalArtistKeySet(rawArtist);
    for (let i = 0; i < candidates.length; i++) {
      const candKeys = candidates[i].artistKeys;
      for (const pk of playKeys) {
        if (pk && candKeys.has(pk)) {
          return candidates[i];
        }
      }
    }
    return undefined;
  };

  const existing = [...loadHistory()];
  // Strict O(1) ±10s window deduplication via 10,000 ms time buckets (`key#bucket -> ts`).
  // Any two timestamps within 10,000 ms fall in `bucket - 1`, `bucket`, or `bucket + 1`,
  // and any two non-duplicate plays for the same track are > 10,000 ms apart so each bucket holds at most 1 entry.
  const seenTrackBuckets = new Map<string, number>();
  const seenSigBuckets = new Map<string, number>();

  const hasBucketCollision = (map: Map<string, number>, key: string, ts: number, b: number): boolean => {
    const tPrev = map.get(`${key}#${b - 1}`);
    if (tPrev !== undefined && Math.abs(tPrev - ts) <= IMPORT_DEDUPE_WINDOW_MS) return true;
    const tSame = map.get(`${key}#${b}`);
    if (tSame !== undefined && Math.abs(tSame - ts) <= IMPORT_DEDUPE_WINDOW_MS) return true;
    const tNext = map.get(`${key}#${b + 1}`);
    if (tNext !== undefined && Math.abs(tNext - ts) <= IMPORT_DEDUPE_WINDOW_MS) return true;
    return false;
  };

  const registerSeenTime = (trackId: string, sig: string, ts: number) => {
    const b = Math.floor(ts / IMPORT_DEDUPE_WINDOW_MS);
    seenTrackBuckets.set(`${trackId}#${b}`, ts);
    seenSigBuckets.set(`${sig}#${b}`, ts);
  };

  const isDuplicateWithinWindow = (trackId: string, sig: string, ts: number): boolean => {
    const b = Math.floor(ts / IMPORT_DEDUPE_WINDOW_MS);
    return (
      hasBucketCollision(seenTrackBuckets, trackId, ts, b) ||
      hasBucketCollision(seenSigBuckets, sig, ts, b)
    );
  };

  for (const ev of existing) {
    const sig = `${getNormTitle(ev.title || "")}::${getNormArtist(ev.artist || "")}`;
    registerSeenTime(ev.trackId, sig, ev.playedAt);
  }

  let matchedCatalogCount = 0;
  let unmatchedHistoricalCount = 0;
  let dedupedSkippedCount = 0;
  const newEvents: PlayHistoryEvent[] = [];
  const unmatchedIdCache = new Map<string, string>();

  for (const play of allParsed) {
    const normTitle = getNormTitle(play.title);
    const normArtist = getNormArtist(play.artist);
    const matchedCand = matchCatalogCandidate(normTitle, play.artist, normArtist);
    const matched = matchedCand?.track;

    let trackId: string;
    if (matched) {
      trackId = matched.id;
    } else {
      const idKey = `${play.source}\0${normTitle}\0${normArtist}`;
      let cachedId = unmatchedIdCache.get(idKey);
      if (!cachedId) {
        cachedId = `ext:${play.source}:${stableShortHash(`${normTitle}::${normArtist}`)}`;
        unmatchedIdCache.set(idKey, cachedId);
      }
      trackId = cachedId;
    }
    const sig = `${normTitle}::${matchedCand ? matchedCand.normArtist : normArtist}`;

    if (isDuplicateWithinWindow(trackId, sig, play.playedAt)) {
      dedupedSkippedCount += 1;
      continue;
    }

    registerSeenTime(trackId, sig, play.playedAt);

    if (matched && matchedCand) {
      matchedCatalogCount += 1;
      newEvents.push({
        trackId: matched.id,
        title: matched.title,
        artist: matched.artist,
        album: matched.album || play.album,
        genre: matched.genre,
        durationSecs: Math.max(0, matched.durationSecs || play.listenedSecs || 210),
        playedAt: play.playedAt,
        serverType: matched.source === "local_private" ? "local" : "navidrome",
        ...(typeof matched.bpm === "number" && Number.isFinite(matched.bpm) && matched.bpm > 0
          ? { bpm: matched.bpm }
          : {}),
        ...(matchedCand.camelotKey ? { camelotKey: matchedCand.camelotKey } : {}),
        ...(matchedCand.format ? { format: matchedCand.format } : {}),
        ...(typeof matchedCand.lossless === "boolean" ? { lossless: matchedCand.lossless } : {}),
        ...(play.listenedSecs !== undefined ? { listenedSecs: play.listenedSecs } : {}),
        completionPct: 100,
        outcome: "full",
      });
    } else {
      unmatchedHistoricalCount += 1;
      newEvents.push({
        trackId,
        title: play.title,
        artist: play.artist,
        album: play.album || "Imported History",
        durationSecs: Math.max(30, play.listenedSecs ?? 210),
        playedAt: play.playedAt,
        serverType: "local",
        ...(play.listenedSecs !== undefined ? { listenedSecs: play.listenedSecs } : {}),
        completionPct: 100,
        outcome: "full",
      });
    }
  }

  if (newEvents.length > 0) {
    const merged = [...existing, ...newEvents].sort((a, b) => a.playedAt - b.playedAt);
    if (merged.length > MAX_HISTORY_EVENTS) {
      merged.splice(0, merged.length - MAX_HISTORY_EVENTS);
    }
    saveHistory(merged);
  }

  return {
    totalParsed: allParsed.length,
    filteredShortPlays,
    matchedCatalogCount,
    unmatchedHistoricalCount,
    dedupedSkippedCount,
    importedCount: newEvents.length,
    sources: Array.from(sourceSet),
  };
}
