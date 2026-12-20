import type { Track } from "../types/music";
import { inferCamelotKey } from "./deepMixEngine";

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
  };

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
  playedAt = Date.now()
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

  const event: PlayHistoryEvent = {
    trackId: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    genre: track.genre,
    durationSecs: Number.isFinite(track.durationSecs) ? track.durationSecs : 0,
    playedAt,
    serverType: inferredServerType,
    ...(bpm !== undefined ? { bpm } : {}),
    ...(camelotKey ? { camelotKey } : {}),
    ...(format ? { format } : {}),
    ...(typeof lossless === "boolean" ? { lossless } : {}),
  };

  list.push(event);
  if (list.length > MAX_HISTORY_EVENTS) {
    list.splice(0, list.length - MAX_HISTORY_EVENTS);
  }
  saveHistory(list);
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
