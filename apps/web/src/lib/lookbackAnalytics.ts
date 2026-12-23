import type { Track } from "../types/music";
import { inferCamelotKey } from "./deepMixEngine";
import {
  computeListeningStreakDays,
  getPlayHistory,
  type ListeningDnaBpmSweetSpot,
  type PlayHistoryEvent,
} from "./playHistory";
import { resolveCanonicalArtistKeys } from "./smartQueueFlowEngine";

export type LookbackPeriod = "month" | "season" | "year" | "all";

export type ListeningChronotype =
  | "Early Bird"
  | "Daytime Cruiser"
  | "Evening Unwinder"
  | "Midnight Owl";

export interface LookbackArtistStat {
  name: string;
  plays: number;
  minutes: number;
  sharePct: number;
  coverArtUrl?: string;
  aliases: string[];
}

export interface LookbackAlbumStat {
  name: string;
  artist: string;
  plays: number;
  minutes: number;
  coverArtUrl?: string;
}

export interface LookbackTrackStat {
  id: string;
  title: string;
  artist: string;
  album: string;
  genre?: string;
  durationSecs: number;
  bpm?: number;
  suffix?: string;
  year?: number;
  starred?: boolean;
  coverArtUrl?: string;
  periodPlays: number;
  periodMinutes: number;
  track?: Track;
}

export interface LookbackGenreStat {
  genre: string;
  count: number;
  pct: number;
}

export interface WeekdayVsWeekendStats {
  weekdayAvgBpm: number | null;
  weekendAvgBpm: number | null;
  weekdayTopGenre: string | null;
  weekendTopGenre: string | null;
  weekdayPlays: number;
  weekendPlays: number;
}

export interface PeakBingeDay {
  dateIso: string;
  minutes: number;
  plays: number;
}

export interface LookbackListeningClock {
  hourBuckets: number[];
  peakHour: number;
  chronotype: ListeningChronotype;
  weekdayVsWeekend: WeekdayVsWeekendStats;
  peakBingeDay: PeakBingeDay | null;
  streakDays: number;
}

export interface RisingDiscoveryArtist {
  name: string;
  plays: number;
  minutes: number;
  coverArtUrl?: string;
}

export interface RankClimberArtist {
  name: string;
  plays: number;
  prevPlays: number;
  currentRank: number;
  prevRank: number;
  deltaRank: number;
  coverArtUrl?: string;
}

export interface LookbackRisingStars {
  newDiscoveries: RisingDiscoveryArtist[];
  rankClimbers: RankClimberArtist[];
}

export interface UnbreakableAnthem {
  trackId: string;
  title: string;
  artist: string;
  album: string;
  plays: number;
  fullListenPct: number;
  replays: number;
  coverArtUrl?: string;
}

export interface LookbackLoyalty {
  fullListenPct: number | null;
  unbreakableAnthems: UnbreakableAnthem[];
  mostReplayedTrack: UnbreakableAnthem | null;
  outcomeSampleCount: number;
}

export interface MusicalEraBucket {
  label: string;
  plays: number;
  avgBpm: number | null;
  avgEnergy: number;
  topGenre: string | null;
}

export interface LookbackPersona {
  id: string;
  title: string;
  tagline: string;
  badgeColor: string;
  evidencePills: [string, string, string];
}

export interface LookbackReport {
  period: LookbackPeriod;
  periodLabel: string;
  trackedSpanDays: number;
  coverageNote: string | null;
  totalMinutes: number;
  totalHours: number;
  totalDays: number;
  totalPlays: number;
  uniqueArtists: number;
  uniqueTracks: number;
  uniqueAlbums: number;
  lovedCount: number;
  streakDays: number;
  topArtist: LookbackArtistStat | null;
  topArtists: LookbackArtistStat[];
  topAlbums: LookbackAlbumStat[];
  topTracks: LookbackTrackStat[];
  topGenres: LookbackGenreStat[];
  avgBpm: number;
  bpmSweetSpot: ListeningDnaBpmSweetSpot | null;
  topCamelotKey: string | null;
  losslessPct: number;
  funComparison: string;
  listeningClock: LookbackListeningClock;
  risingStars: LookbackRisingStars;
  loyalty: LookbackLoyalty;
  musicalEras: MusicalEraBucket[];
  persona: LookbackPersona;
}

export interface LookbackReportOptions {
  history?: readonly PlayHistoryEvent[];
  nowMs?: number;
}

const DAY_MS = 86_400_000;

const PERIOD_DAYS: Record<Exclude<LookbackPeriod, "all">, number> = {
  month: 30,
  season: 90,
  year: 365,
};

const MONTH_LABELS = [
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
  "m4a",
]);

const NON_LATIN_SCRIPT_RE =
  /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0900-\u097f\u0e00-\u0e7f]/;

const CALM_GENRE_RE =
  /(lo-?fi|ambient|chill|acoustic|classical|piano|sleep|downtempo|folk|jazz|study|instrumental|minimal|ballad)/i;

const MELANCHOLIC_GENRE_RE =
  /(ballad|shoegaze|slowcore|dream\s*pop|ambient|acoustic|sad|emo|post-?rock|indie|folk|downtempo|piano|classical)/i;

function normalizeTextKey(value: string | undefined | null): string {
  return (value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function isLatinPreferredName(name: string): boolean {
  return /[a-z]/i.test(name) && !NON_LATIN_SCRIPT_RE.test(name);
}

function inferLosslessFromExt(ext: string | undefined | null): boolean | undefined {
  if (!ext) return undefined;
  const clean = ext.trim().toLowerCase().replace(/^\./, "");
  if (!clean) return undefined;
  if (LOSSLESS_FORMATS.has(clean)) return true;
  if (LOSSY_FORMATS.has(clean)) return false;
  return undefined;
}

function normalizeCamelot(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  const match = /^0?(1[0-2]|[1-9])([AB])$/i.exec(value.trim());
  if (!match) return undefined;
  return `${match[1]}${match[2].toUpperCase()}`;
}

function isValidBpm(bpm: unknown): bpm is number {
  return typeof bpm === "number" && Number.isFinite(bpm) && bpm >= 40 && bpm <= 260;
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

function estimateEnergy(bpm: number | undefined, genre: string | undefined): number {
  let genreHint: number | null = null;
  const g = (genre || "").toLowerCase();
  if (/(metal|hardcore|punk|drum\s*&?\s*bass|dnb|dubstep|hardstyle|edm|techno|thrash|j-?rock)/.test(g)) {
    genreHint = 84;
  } else if (/(rock|house|dance|pop|hip-?hop|rap|electronic|synthwave|funk|disco|k-?pop|j-?pop)/.test(g)) {
    genreHint = 68;
  } else if (/(indie|r&b|soul|alternative|jazz|reggae|country)/.test(g)) {
    genreHint = 52;
  } else if (/(ambient|classical|acoustic|chill|lo-?fi|folk|piano|sleep|ballad|downtempo)/.test(g)) {
    genreHint = 28;
  }

  if (isValidBpm(bpm)) {
    const bpmEnergy = Math.max(12, Math.min(96, Math.round(((bpm - 65) / 105) * 78 + 16)));
    return genreHint !== null ? Math.round(bpmEnergy * 0.55 + genreHint * 0.45) : bpmEnergy;
  }
  return genreHint ?? 55;
}

function toLocalDateIso(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatHourShort(hour: number): string {
  const h = ((hour % 24) + 24) % 24;
  if (h === 0) return "12 AM";
  if (h < 12) return `${h} AM`;
  if (h === 12) return "12 PM";
  return `${h - 12} PM`;
}

function computeStreakFromHistory(events: readonly PlayHistoryEvent[], nowMs: number): number {
  if (events.length === 0) return 0;
  const activeDays = new Set<string>();
  for (const ev of events) {
    if (typeof ev.playedAt === "number" && Number.isFinite(ev.playedAt) && ev.playedAt <= nowMs) {
      activeDays.add(toLocalDateIso(ev.playedAt));
    }
  }
  if (activeDays.size === 0) return 0;
  let cursor = nowMs;
  if (!activeDays.has(toLocalDateIso(cursor))) {
    cursor -= DAY_MS;
    if (!activeDays.has(toLocalDateIso(cursor))) return 0;
  }
  let streak = 0;
  while (activeDays.has(toLocalDateIso(cursor))) {
    streak += 1;
    cursor -= DAY_MS;
  }
  return streak;
}

/**
 * Union-find style canonical artist registry that merges CJK/Romaji/translated
 * artist names via `resolveCanonicalArtistKeys()`, preferring Latin display
 * names when both exist.
 */
interface CanonicalArtistGroup {
  id: number;
  keys: Set<string>;
  nameWeights: Map<string, number>;
  coverArtUrl?: string;
}

/**
 * Extract the primary artist name from multi-artist collaboration tags
 * (e.g. "Alohaii; Yuuna Nini" -> "Alohaii", "Snoop Dogg feat. Ado" -> "Snoop Dogg")
 * so Union-Find alias merging ONLY merges true translated/script aliases of the
 * same artist (e.g. "初音ミク" <-> "Hatsune Miku") and NEVER transitively glues
 * unrelated collaborators into one mega-artist.
 */
function extractPrimaryArtistName(rawName: string | undefined | null): {
  primary: string;
  isCollab: boolean;
} {
  const clean = (rawName || "").trim();
  if (!clean) return { primary: "Unknown Artist", isCollab: false };
  const parts = clean
    .split(/\s*(?:;|feat\.?|ft\.?|featuring|\bwith\b|\bplus\b|×)\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);
  // Also handle semicolon with no trailing space ("A;B")
  const firstPart = (parts[0] ?? clean).split(";")[0]?.trim() || clean;
  const isCollab = firstPart.toLowerCase() !== clean.toLowerCase();
  return { primary: firstPart, isCollab };
}

class CanonicalArtistRegistry {
  private groups: Array<CanonicalArtistGroup | null> = [];
  private parent: number[] = [];
  private keyToGroupId = new Map<string, number>();

  find(id: number): number {
    let curr = id;
    while (this.parent[curr] !== undefined && this.parent[curr] !== curr) {
      curr = this.parent[curr];
    }
    let node = id;
    while (this.parent[node] !== undefined && this.parent[node] !== curr) {
      const next = this.parent[node];
      this.parent[node] = curr;
      node = next;
    }
    return curr;
  }

  register(rawName: string | undefined | null, artistId?: string | null, weight = 1, coverArtUrl?: string): number {
    const { primary: cleanName, isCollab } = extractPrimaryArtistName(rawName);
    const resolved = resolveCanonicalArtistKeys(cleanName, isCollab ? undefined : artistId);
    const keys = resolved.length > 0 ? resolved : [normalizeTextKey(cleanName) || "unknown artist"];

    const matchedIds = new Set<number>();
    for (const k of keys) {
      const hit = this.keyToGroupId.get(k);
      if (hit !== undefined) {
        const root = this.find(hit);
        if (this.groups[root] !== null) {
          matchedIds.add(root);
        }
      }
    }

    let targetId: number;
    if (matchedIds.size === 0) {
      targetId = this.groups.length;
      const grp: CanonicalArtistGroup = {
        id: targetId,
        keys: new Set(keys),
        nameWeights: new Map([[cleanName, weight]]),
        coverArtUrl,
      };
      this.groups.push(grp);
      this.parent.push(targetId);
      for (const k of keys) {
        this.keyToGroupId.set(k, targetId);
      }
      return targetId;
    }

    const sortedMatches = Array.from(matchedIds).sort((a, b) => a - b);
    targetId = sortedMatches[0];
    const target = this.groups[targetId]!;

    // Merge any additional matched groups into target
    for (let i = 1; i < sortedMatches.length; i++) {
      const otherId = sortedMatches[i];
      const other = this.groups[otherId];
      if (!other) continue;
      for (const k of other.keys) {
        target.keys.add(k);
        this.keyToGroupId.set(k, targetId);
      }
      for (const [name, w] of other.nameWeights.entries()) {
        target.nameWeights.set(name, (target.nameWeights.get(name) ?? 0) + w);
      }
      if (!target.coverArtUrl && other.coverArtUrl) {
        target.coverArtUrl = other.coverArtUrl;
      }
      this.parent[otherId] = targetId;
      this.groups[otherId] = null;
    }

    for (const k of keys) {
      target.keys.add(k);
      this.keyToGroupId.set(k, targetId);
    }
    target.nameWeights.set(cleanName, (target.nameWeights.get(cleanName) ?? 0) + weight);
    if (!target.coverArtUrl && coverArtUrl) {
      target.coverArtUrl = coverArtUrl;
    }

    return targetId;
  }

  resolveExistingId(rawName: string | undefined | null, artistId?: string | null): number {
    const { primary: cleanName, isCollab } = extractPrimaryArtistName(rawName);
    const resolved = resolveCanonicalArtistKeys(cleanName, isCollab ? undefined : artistId);
    const keys = resolved.length > 0 ? resolved : [normalizeTextKey(cleanName) || "unknown artist"];
    for (const k of keys) {
      const hit = this.keyToGroupId.get(k);
      if (hit !== undefined) {
        const root = this.find(hit);
        if (this.groups[root] !== null) {
          return root;
        }
      }
    }
    return this.register(cleanName, artistId, 0);
  }

  getDisplayName(groupId: number): string {
    const root = this.find(groupId);
    const grp = this.groups[root];
    if (!grp || grp.nameWeights.size === 0) return "Unknown Artist";
    const entries = Array.from(grp.nameWeights.entries());
    entries.sort((a, b) => {
      const aLatin = isLatinPreferredName(a[0]) ? 1 : 0;
      const bLatin = isLatinPreferredName(b[0]) ? 1 : 0;
      if (aLatin !== bLatin) return bLatin - aLatin;
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].length - b[0].length || a[0].localeCompare(b[0]);
    });
    return entries[0][0];
  }

  getAliases(groupId: number): string[] {
    const root = this.find(groupId);
    const grp = this.groups[root];
    if (!grp) return [];
    const primary = this.getDisplayName(root);
    return Array.from(grp.nameWeights.keys()).filter((n) => n !== primary);
  }

  getCoverArt(groupId: number): string | undefined {
    const root = this.find(groupId);
    return this.groups[root]?.coverArtUrl;
  }
}

interface EnrichedEvent {
  event: PlayHistoryEvent;
  track?: Track;
  trackKey: string;
  title: string;
  artist: string;
  artistId?: string;
  album: string;
  genre?: string;
  durationSecs: number;
  listenedSecs: number;
  bpm?: number;
  camelotKey?: string;
  suffix?: string;
  lossless?: boolean;
  year?: number;
  starred: boolean;
  coverArtUrl?: string;
  language?: string;
}

function buildCatalogLookup(tracks: readonly Track[]): {
  byId: Map<string, Track>;
  byTitleArtist: Map<string, Track>;
} {
  const byId = new Map<string, Track>();
  const byTitleArtist = new Map<string, Track>();
  for (const t of tracks) {
    if (!t) continue;
    if (t.id) byId.set(t.id, t);
    const taKey = `${normalizeTextKey(t.title)}::${normalizeTextKey(t.artist)}`;
    if (taKey !== "::" && !byTitleArtist.has(taKey)) {
      byTitleArtist.set(taKey, t);
    }
  }
  return { byId, byTitleArtist };
}

function enrichEvent(
  ev: PlayHistoryEvent,
  lookup: { byId: Map<string, Track>; byTitleArtist: Map<string, Track> }
): EnrichedEvent {
  const byIdHit = ev.trackId ? lookup.byId.get(ev.trackId) : undefined;
  const taKey = `${normalizeTextKey(ev.title)}::${normalizeTextKey(ev.artist)}`;
  const track = byIdHit ?? lookup.byTitleArtist.get(taKey);

  const durationSecs =
    Number.isFinite(ev.durationSecs) && ev.durationSecs > 0
      ? ev.durationSecs
      : track && Number.isFinite(track.durationSecs) && track.durationSecs > 0
        ? track.durationSecs
        : 0;

  const listenedSecs =
    typeof ev.listenedSecs === "number" && Number.isFinite(ev.listenedSecs) && ev.listenedSecs >= 0
      ? ev.listenedSecs
      : durationSecs;

  const bpm = isValidBpm(ev.bpm) ? ev.bpm : track && isValidBpm(track.bpm) ? track.bpm : undefined;
  const suffix = (ev.format ?? track?.suffix)?.trim().toLowerCase().replace(/^\./, "") || undefined;
  const lossless =
    typeof ev.lossless === "boolean" ? ev.lossless : inferLosslessFromExt(suffix);
  const camelotKey =
    normalizeCamelot(ev.camelotKey) ??
    (track ? normalizeCamelot(inferCamelotKey(track)) : undefined);
  const genre = (ev.genre || track?.genre || "").trim() || undefined;

  return {
    event: ev,
    track,
    trackKey: track?.id || ev.trackId || taKey,
    title: ev.title || track?.title || "Unknown Track",
    artist: ev.artist || track?.artist || "Unknown Artist",
    artistId: track?.artistId,
    album: (ev.album || track?.album || "").trim(),
    genre,
    durationSecs,
    listenedSecs,
    bpm,
    camelotKey,
    suffix,
    lossless,
    year: track?.year,
    starred: Boolean(track?.starred),
    coverArtUrl: track?.coverArtUrl,
    language: track?.language,
  };
}

function classifyChronotype(hourBuckets: readonly number[], peakHour: number): ListeningChronotype {
  let early = 0;
  let daytime = 0;
  let evening = 0;
  let midnight = 0;

  for (let h = 0; h < 24; h++) {
    const count = hourBuckets[h] ?? 0;
    if (h >= 5 && h <= 10) early += count;
    else if (h >= 11 && h <= 16) daytime += count;
    else if (h >= 17 && h <= 21) evening += count;
    else midnight += count;
  }

  const peakWindow: ListeningChronotype =
    peakHour >= 5 && peakHour <= 10
      ? "Early Bird"
      : peakHour >= 11 && peakHour <= 16
        ? "Daytime Cruiser"
        : peakHour >= 17 && peakHour <= 21
          ? "Evening Unwinder"
          : "Midnight Owl";

  const buckets: Array<{ type: ListeningChronotype; count: number }> = [
    { type: "Early Bird", count: early },
    { type: "Daytime Cruiser", count: daytime },
    { type: "Evening Unwinder", count: evening },
    { type: "Midnight Owl", count: midnight },
  ];

  buckets.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    if (a.type === peakWindow) return -1;
    if (b.type === peakWindow) return 1;
    return 0;
  });

  return buckets[0].count > 0 ? buckets[0].type : peakWindow;
}

function topKeyFromCountMap(map: Map<string, number>): string | null {
  let bestKey: string | null = null;
  let bestCount = 0;
  for (const [k, count] of map.entries()) {
    if (count > bestCount || (count === bestCount && bestKey !== null && k.localeCompare(bestKey) < 0)) {
      bestKey = k;
      bestCount = count;
    }
  }
  return bestKey;
}

function computeListeningClock(
  events: readonly EnrichedEvent[],
  streakDays: number
): LookbackListeningClock {
  const hourBuckets = new Array<number>(24).fill(0);
  let weekdayPlays = 0;
  let weekendPlays = 0;
  let weekdayBpmSum = 0;
  let weekdayBpmCount = 0;
  let weekendBpmSum = 0;
  let weekendBpmCount = 0;
  const weekdayGenres = new Map<string, number>();
  const weekendGenres = new Map<string, number>();

  const dayMap = new Map<string, { secs: number; plays: number }>();

  for (const item of events) {
    const ms = item.event.playedAt;
    if (typeof ms !== "number" || !Number.isFinite(ms)) continue;
    const d = new Date(ms);
    const hour = d.getHours();
    if (hour >= 0 && hour < 24) {
      hourBuckets[hour] += 1;
    }

    const dow = d.getDay();
    const isWeekend = dow === 0 || dow === 6;
    if (isWeekend) {
      weekendPlays += 1;
      if (isValidBpm(item.bpm)) {
        weekendBpmSum += item.bpm;
        weekendBpmCount += 1;
      }
      if (item.genre) {
        weekendGenres.set(item.genre, (weekendGenres.get(item.genre) ?? 0) + 1);
      }
    } else {
      weekdayPlays += 1;
      if (isValidBpm(item.bpm)) {
        weekdayBpmSum += item.bpm;
        weekdayBpmCount += 1;
      }
      if (item.genre) {
        weekdayGenres.set(item.genre, (weekdayGenres.get(item.genre) ?? 0) + 1);
      }
    }

    const iso = toLocalDateIso(ms);
    const prev = dayMap.get(iso);
    if (prev) {
      prev.secs += item.listenedSecs;
      prev.plays += 1;
    } else {
      dayMap.set(iso, { secs: item.listenedSecs, plays: 1 });
    }
  }

  let peakHour = 0;
  let peakHourPlays = -1;
  for (let h = 0; h < 24; h++) {
    if (hourBuckets[h] > peakHourPlays) {
      peakHourPlays = hourBuckets[h];
      peakHour = h;
    }
  }

  let peakBingeDay: PeakBingeDay | null = null;
  let bestSecs = -1;
  let bestPlays = -1;
  for (const [dateIso, agg] of dayMap.entries()) {
    if (
      agg.secs > bestSecs ||
      (agg.secs === bestSecs && agg.plays > bestPlays) ||
      (agg.secs === bestSecs && agg.plays === bestPlays && peakBingeDay && dateIso > peakBingeDay.dateIso)
    ) {
      bestSecs = agg.secs;
      bestPlays = agg.plays;
      peakBingeDay = {
        dateIso,
        minutes: Math.round(agg.secs / 60),
        plays: agg.plays,
      };
    }
  }

  return {
    hourBuckets,
    peakHour,
    chronotype: classifyChronotype(hourBuckets, peakHour),
    weekdayVsWeekend: {
      weekdayAvgBpm: weekdayBpmCount > 0 ? Math.round(weekdayBpmSum / weekdayBpmCount) : null,
      weekendAvgBpm: weekendBpmCount > 0 ? Math.round(weekendBpmSum / weekendBpmCount) : null,
      weekdayTopGenre: topKeyFromCountMap(weekdayGenres),
      weekendTopGenre: topKeyFromCountMap(weekendGenres),
      weekdayPlays,
      weekendPlays,
    },
    peakBingeDay,
    streakDays,
  };
}

function computeLoyalty(events: readonly EnrichedEvent[]): LookbackLoyalty {
  let outcomeSampleCount = 0;
  let fullOrReplayTotal = 0;

  const trackMap = new Map<
    string,
    {
      trackId: string;
      title: string;
      artist: string;
      album: string;
      plays: number;
      outcomeCount: number;
      fullOrReplay: number;
      replays: number;
      coverArtUrl?: string;
    }
  >();

  for (const item of events) {
    const outcome = item.event.outcome;
    const isOutcomeTracked = outcome !== undefined;
    const isFullOrReplay = outcome === "full" || outcome === "replay";
    const isReplay = outcome === "replay";

    if (isOutcomeTracked) {
      outcomeSampleCount += 1;
      if (isFullOrReplay) fullOrReplayTotal += 1;
    }

    const prev = trackMap.get(item.trackKey);
    if (prev) {
      prev.plays += 1;
      if (isOutcomeTracked) prev.outcomeCount += 1;
      if (isFullOrReplay) prev.fullOrReplay += 1;
      if (isReplay) prev.replays += 1;
      if (!prev.coverArtUrl && item.coverArtUrl) prev.coverArtUrl = item.coverArtUrl;
    } else {
      trackMap.set(item.trackKey, {
        trackId: item.track?.id || item.event.trackId || item.trackKey,
        title: item.title,
        artist: item.artist,
        album: item.album,
        plays: 1,
        outcomeCount: isOutcomeTracked ? 1 : 0,
        fullOrReplay: isFullOrReplay ? 1 : 0,
        replays: isReplay ? 1 : 0,
        coverArtUrl: item.coverArtUrl,
      });
    }
  }

  const rawTrackList = Array.from(trackMap.values());
  const toAnthem = (t: (typeof rawTrackList)[number]): UnbreakableAnthem => ({
    trackId: t.trackId,
    title: t.title,
    artist: t.artist,
    album: t.album,
    plays: t.plays,
    fullListenPct:
      t.outcomeCount > 0 ? Math.round((t.fullOrReplay / t.outcomeCount) * 100) : 100,
    replays: t.replays,
    coverArtUrl: t.coverArtUrl,
  });

  const unbreakableAnthems = rawTrackList
    .filter((t) => t.plays >= 3 && t.outcomeCount > 0)
    .map(toAnthem)
    .sort((a, b) => {
      if (b.fullListenPct !== a.fullListenPct) return b.fullListenPct - a.fullListenPct;
      if (b.plays !== a.plays) return b.plays - a.plays;
      if (b.replays !== a.replays) return b.replays - a.replays;
      return a.title.localeCompare(b.title);
    })
    .slice(0, 5);

  const allTracks = rawTrackList.map(toAnthem);

  const replayCandidates = allTracks
    .filter((t) => t.replays > 0)
    .sort((a, b) => b.replays - a.replays || b.plays - a.plays || a.title.localeCompare(b.title));

  let mostReplayedTrack: UnbreakableAnthem | null = replayCandidates[0] ?? null;
  if (!mostReplayedTrack) {
    const repeatFallback = allTracks
      .filter((t) => t.plays >= 2)
      .sort((a, b) => b.plays - a.plays || b.fullListenPct - a.fullListenPct || a.title.localeCompare(b.title));
    mostReplayedTrack = repeatFallback[0] ?? null;
  }

  return {
    fullListenPct:
      outcomeSampleCount > 0 ? Math.round((fullOrReplayTotal / outcomeSampleCount) * 100) : null,
    unbreakableAnthems,
    mostReplayedTrack,
    outcomeSampleCount,
  };
}

function computeMusicalEras(
  events: readonly EnrichedEvent[],
  period: LookbackPeriod,
  cutoffMs: number,
  nowMs: number
): MusicalEraBucket[] {
  if (events.length === 0) return [];

  interface EraAcc {
    sortKey: string;
    label: string;
    plays: number;
    bpmSum: number;
    bpmCount: number;
    energySum: number;
    genres: Map<string, number>;
  }

  const buckets = new Map<string, EraAcc>();

  if (period === "month") {
    const windowMs = Math.max(1, nowMs - cutoffMs);
    for (const item of events) {
      const ratio = (item.event.playedAt - cutoffMs) / windowMs;
      const wkIdx = Math.min(3, Math.max(0, Math.floor(ratio * 4)));
      const key = `wk-${wkIdx}`;
      const label = `Wk ${wkIdx + 1}`;
      let acc = buckets.get(key);
      if (!acc) {
        acc = {
          sortKey: key,
          label,
          plays: 0,
          bpmSum: 0,
          bpmCount: 0,
          energySum: 0,
          genres: new Map(),
        };
        buckets.set(key, acc);
      }
      acc.plays += 1;
      if (isValidBpm(item.bpm)) {
        acc.bpmSum += item.bpm;
        acc.bpmCount += 1;
      }
      acc.energySum += estimateEnergy(item.bpm, item.genre);
      if (item.genre) {
        acc.genres.set(item.genre, (acc.genres.get(item.genre) ?? 0) + 1);
      }
    }
  } else {
    const yearsSeen = new Set<number>();
    for (const item of events) {
      yearsSeen.add(new Date(item.event.playedAt).getFullYear());
    }
    const multiYear = period === "all" && yearsSeen.size > 1;

    for (const item of events) {
      const d = new Date(item.event.playedAt);
      const y = d.getFullYear();
      const m = d.getMonth();
      const key = `${y}-${String(m + 1).padStart(2, "0")}`;
      const label = multiYear
        ? `${MONTH_LABELS[m]} '${String(y).slice(-2)}`
        : MONTH_LABELS[m];
      let acc = buckets.get(key);
      if (!acc) {
        acc = {
          sortKey: key,
          label,
          plays: 0,
          bpmSum: 0,
          bpmCount: 0,
          energySum: 0,
          genres: new Map(),
        };
        buckets.set(key, acc);
      }
      acc.plays += 1;
      if (isValidBpm(item.bpm)) {
        acc.bpmSum += item.bpm;
        acc.bpmCount += 1;
      }
      acc.energySum += estimateEnergy(item.bpm, item.genre);
      if (item.genre) {
        acc.genres.set(item.genre, (acc.genres.get(item.genre) ?? 0) + 1);
      }
    }
  }

  return Array.from(buckets.values())
    .filter((b) => b.plays > 0)
    .sort((a, b) => a.sortKey.localeCompare(b.sortKey))
    .map((b) => ({
      label: b.label,
      plays: b.plays,
      avgBpm: b.bpmCount > 0 ? Math.round(b.bpmSum / b.bpmCount) : null,
      avgEnergy: Math.round(b.energySum / b.plays),
      topGenre: topKeyFromCountMap(b.genres),
    }));
}

interface PersonaVector {
  totalPlays: number;
  uniqueArtists: number;
  uniqueTracks: number;
  uniqueAlbums: number;
  uniqueGenres: number;
  lovedCount: number;
  avgBpm: number;
  hasBpm: boolean;
  avgEnergy: number;
  losslessPct: number;
  lateNightPct: number;
  eveningPct: number;
  morningPct: number;
  weekendPct: number;
  weekendAvgBpm: number | null;
  peakHour: number;
  fullListenPct: number | null;
  topArtistSharePct: number;
  topAlbumSharePct: number;
  topGenrePct: number;
  topGenreName: string | null;
  nonLatinPct: number;
  calmGenrePct: number;
  melancholicPct: number;
  minorKeyPct: number;
  topCamelotKey: string | null;
}

function selectListeningPersona(v: PersonaVector): LookbackPersona {
  const playsPerAlbum = v.totalPlays / Math.max(1, v.uniqueAlbums);
  const playsPerTrack = v.totalPlays / Math.max(1, v.uniqueTracks);

  const candidates: Array<{ score: number; persona: LookbackPersona }> = [
    {
      // 1. Midnight Audiophile
      score:
        (v.lateNightPct >= 35 ? 42 + (v.lateNightPct - 35) * 0.5 : v.lateNightPct * 0.4) +
        (v.losslessPct >= 65 ? 45 + (v.losslessPct - 65) * 0.5 : v.losslessPct * 0.25),
      persona: {
        id: "midnight-audiophile",
        title: "Midnight Audiophile",
        tagline: "Studio-grade lossless acoustics after the rest of the world goes quiet.",
        badgeColor: "#8b5cf6",
        evidencePills: [
          `${v.losslessPct}% Lossless`,
          `${v.lateNightPct}% Late-Night`,
          `Peak ${formatHourShort(v.peakHour)}`,
        ],
      },
    },
    {
      // 2. Hyper-Tempo Sprinter
      score:
        (v.hasBpm && v.avgBpm >= 130 ? 52 + (v.avgBpm - 130) * 1.4 : v.hasBpm ? Math.max(0, v.avgBpm - 95) * 0.6 : 0) +
        (v.avgEnergy >= 72 ? 32 + (v.avgEnergy - 72) * 0.8 : v.avgEnergy * 0.2),
      persona: {
        id: "hyper-tempo-sprinter",
        title: "Hyper-Tempo Sprinter",
        tagline: "Relentless tempos, kinetic basslines, and zero-brake momentum.",
        badgeColor: "#f43f5e",
        evidencePills: [
          `${v.avgBpm || 135} Avg BPM`,
          `${v.avgEnergy}% Energy`,
          v.topGenreName ? `${v.topGenreName} Lead` : `${v.totalPlays} Plays`,
        ],
      },
    },
    {
      // 3. Crate-Digging Polyglot
      score:
        (v.nonLatinPct >= 25 ? 36 + (v.nonLatinPct - 25) * 0.45 : v.nonLatinPct * 0.3) +
        (v.uniqueArtists >= 12 ? 32 + Math.min(20, (v.uniqueArtists - 12) * 0.8) : v.uniqueArtists * 1.4) +
        (v.uniqueGenres >= 4 ? 22 + Math.min(12, (v.uniqueGenres - 4) * 3) : v.uniqueGenres * 2),
      persona: {
        id: "crate-digging-polyglot",
        title: "Crate-Digging Polyglot",
        tagline: "Crossing languages, scenes, and deep crates with fearless curiosity.",
        badgeColor: "#06b6d4",
        evidencePills: [
          `${v.nonLatinPct}% Global Scripts`,
          `${v.uniqueArtists} Artists`,
          `${v.uniqueGenres} Genres`,
        ],
      },
    },
    {
      // 4. Unbreakable Loyalist
      score:
        (v.fullListenPct !== null && v.fullListenPct >= 85
          ? 46 + (v.fullListenPct - 85) * 1.4
          : (v.fullListenPct ?? 0) * 0.25) +
        (v.topArtistSharePct >= 25 ? 30 + Math.min(22, (v.topArtistSharePct - 25) * 0.7) : v.topArtistSharePct * 0.4) +
        (playsPerTrack >= 2.2 ? 14 : 0),
      persona: {
        id: "unbreakable-loyalist",
        title: "Unbreakable Loyalist",
        tagline: "When an anthem earns your trust, you play it front-to-back without skipping.",
        badgeColor: "#10b981",
        evidencePills: [
          `${v.fullListenPct ?? 95}% Full Listens`,
          `${v.topArtistSharePct}% #1 Artist Share`,
          `${playsPerTrack.toFixed(1)}x Avg Replays`,
        ],
      },
    },
    {
      // 5. Nocturnal Melancholic
      score:
        (v.lateNightPct >= 35 ? 40 + (v.lateNightPct - 35) * 0.5 : v.lateNightPct * 0.35) +
        (v.melancholicPct >= 35 ? 34 + (v.melancholicPct - 35) * 0.5 : v.melancholicPct * 0.3) +
        (v.hasBpm && v.avgBpm <= 96 ? 24 + (96 - v.avgBpm) * 0.6 : 0) +
        (v.minorKeyPct >= 55 ? 14 : 0) -
        (v.losslessPct >= 75 ? 18 : 0),
      persona: {
        id: "nocturnal-melancholic",
        title: "Nocturnal Melancholic",
        tagline: "Slow-burning chords, minor-key atmospheres, and after-hours introspection.",
        badgeColor: "#6366f1",
        evidencePills: [
          `${v.lateNightPct}% Late-Night`,
          v.hasBpm ? `${v.avgBpm} Avg BPM` : `${v.avgEnergy}% Energy`,
          v.topCamelotKey ? `Key ${v.topCamelotKey}` : `${v.melancholicPct}% Moody`,
        ],
      },
    },
    {
      // 6. Weekend Festival Headliner
      score:
        (v.weekendPct >= 50 ? 48 + (v.weekendPct - 50) * 0.9 : v.weekendPct * 0.3) +
        ((v.weekendAvgBpm ?? v.avgBpm) >= 118 ? 30 + Math.min(20, ((v.weekendAvgBpm ?? v.avgBpm) - 118) * 0.7) : 0) +
        (v.avgEnergy >= 64 ? 14 : 0),
      persona: {
        id: "weekend-festival-headliner",
        title: "Weekend Festival Headliner",
        tagline: "Saturday and Sunday are your main stage—loud, upbeat, and built for peak hours.",
        badgeColor: "#f59e0b",
        evidencePills: [
          `${v.weekendPct}% Weekend Plays`,
          `${v.weekendAvgBpm ?? v.avgBpm} Wknd BPM`,
          `${v.avgEnergy}% Energy`,
        ],
      },
    },
    {
      // 7. Cross-Border Explorer
      score:
        (v.nonLatinPct >= 35 ? 58 + (v.nonLatinPct - 35) * 0.7 : v.nonLatinPct * 0.5) +
        (v.uniqueGenres <= 3 ? 16 : 6),
      persona: {
        id: "cross-border-explorer",
        title: "Cross-Border Explorer",
        tagline: "Borders don't define your library—international sounds anchor your rotation.",
        badgeColor: "#ec4899",
        evidencePills: [
          `${v.nonLatinPct}% International`,
          `${v.uniqueArtists} Artists`,
          v.topGenreName ? `${v.topGenreName} Core` : `${v.totalPlays} Plays`,
        ],
      },
    },
    {
      // 8. Lo-Fi Focus Architect
      score:
        (v.calmGenrePct >= 40 ? 48 + (v.calmGenrePct - 40) * 0.7 : v.calmGenrePct * 0.35) +
        (v.hasBpm && v.avgBpm <= 96 ? 24 + (96 - v.avgBpm) * 0.5 : 0) +
        (v.lateNightPct < 35 && v.weekendPct < 50 ? 18 : 0),
      persona: {
        id: "lofi-focus-architect",
        title: "Lo-Fi Focus Architect",
        tagline: "Warm textures and steady grooves engineered for deep flow states.",
        badgeColor: "#14b8a6",
        evidencePills: [
          `${v.calmGenrePct}% Calm Rotation`,
          v.hasBpm ? `${v.avgBpm} Avg BPM` : `${v.avgEnergy}% Energy`,
          `${100 - v.weekendPct}% Weekday Focus`,
        ],
      },
    },
    {
      // 9. Album-Cover Purist
      score:
        (v.topAlbumSharePct >= 35 ? 42 + (v.topAlbumSharePct - 35) * 0.8 : v.topAlbumSharePct * 0.4) +
        (playsPerAlbum >= 5 && v.uniqueAlbums <= 8 ? 36 + Math.min(20, (playsPerAlbum - 5) * 2) : playsPerAlbum * 2.5),
      persona: {
        id: "album-cover-purist",
        title: "Album-Cover Purist",
        tagline: "You experience music as cohesive records—track one through the closing fade.",
        badgeColor: "#a855f7",
        evidencePills: [
          `${v.topAlbumSharePct}% #1 Album Share`,
          `${playsPerAlbum.toFixed(1)} Plays/Album`,
          `${v.uniqueAlbums} Core Albums`,
        ],
      },
    },
    {
      // 10. Golden-Hour Cruiser
      score:
        (v.eveningPct >= 40 ? 52 + (v.eveningPct - 40) * 0.8 : v.eveningPct * 0.4) +
        (v.hasBpm && v.avgBpm >= 90 && v.avgBpm <= 126 ? 26 : 10),
      persona: {
        id: "golden-hour-cruiser",
        title: "Golden-Hour Cruiser",
        tagline: "Sunset commutes and evening unwinds set to warm, effortless pacing.",
        badgeColor: "#fb923c",
        evidencePills: [
          `${v.eveningPct}% Evening Plays`,
          `Peak ${formatHourShort(v.peakHour)}`,
          v.hasBpm ? `${v.avgBpm} Avg BPM` : `${v.avgEnergy}% Energy`,
        ],
      },
    },
    {
      // 11. Genre-Bending Alchemist
      score:
        (v.uniqueGenres >= 5 ? 48 + Math.min(30, (v.uniqueGenres - 5) * 6) : v.uniqueGenres * 5) +
        (v.topGenrePct > 0 && v.topGenrePct <= 35 ? 28 + (35 - v.topGenrePct) * 0.6 : 0),
      persona: {
        id: "genre-bending-alchemist",
        title: "Genre-Bending Alchemist",
        tagline: "No single label can hold your queue—every session blends unexpected worlds.",
        badgeColor: "#d946ef",
        evidencePills: [
          `${v.uniqueGenres} Distinct Genres`,
          `Top Genre ${v.topGenrePct}%`,
          `${v.uniqueArtists} Artists`,
        ],
      },
    },
    {
      // 12. Deep-Cut Cartographer
      score:
        38 +
        (v.lovedCount >= 3 ? 14 : v.lovedCount * 3) +
        (v.uniqueTracks >= 8 && playsPerTrack <= 2.2 ? 16 : 0) +
        (v.morningPct >= 40 ? 12 : 0),
      persona: {
        id: "deep-cut-cartographer",
        title: "Deep-Cut Cartographer",
        tagline: "Charting hidden B-sides, rare favorites, and personal sonic landmarks.",
        badgeColor: "#38bdf8",
        evidencePills: [
          `${v.uniqueTracks} Unique Tracks`,
          `${v.uniqueArtists} Artists`,
          v.lovedCount > 0 ? `${v.lovedCount} Loved Cuts` : `${v.totalPlays} Plays`,
        ],
      },
    },
  ];

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].persona;
}

function buildFunComparison(totalDays: number, totalHours: number, totalMinutes: number): string {
  if (totalDays >= 14) {
    return `That's ${totalDays} non-stop days of music — like flying around the Earth ${Math.max(
      1,
      Math.round(totalHours / 45)
    )} times.`;
  }
  if (totalHours >= 24) {
    return `That's ${totalHours.toLocaleString()} hours of sound — equal to ${Math.max(
      1,
      Math.round(totalHours / 2)
    )} full-length movies.`;
  }
  if (totalMinutes > 0) {
    return `${totalMinutes.toLocaleString()} minutes of your own personal soundtrack.`;
  }
  return "Press play on a few tracks to start building your Lookback story!";
}

function computePeriodLabel(period: LookbackPeriod, nowMs: number): string {
  if (period === "month") return "30-Day Lookback";
  if (period === "season") return "Seasonal Lookback";
  if (period === "year") return `${new Date(nowMs).getFullYear()} Lookback`;
  return "All-Time Lookback";
}

/**
 * Computes a truthful, rich Lookback analytics report.
 * - For `month` (30d), `season` (90d), and `year` (365d): strictly aggregates
 *   from timestamped `PlayHistoryEvent` records (`playedAt >= cutoffMs`),
 *   excluding `afkDampened === true` events and weighting duration by
 *   `listenedSecs ?? durationSecs` (never adding all-time Navidrome `t.plays`).
 * - For `all` (All-Time): uses Navidrome catalog `plays` enriched with
 *   timestamped `playHistory` telemetry for Listening Clock, Loyalty, Eras & Persona.
 */
export function computeLookbackReport(
  tracks: readonly Track[],
  period: LookbackPeriod,
  options?: LookbackReportOptions
): LookbackReport {
  const nowMs = options?.nowMs ?? Date.now();
  const hasExplicitHistory = options?.history !== undefined;
  const rawHistory = hasExplicitHistory ? [...options!.history!] : getPlayHistory();

  // Strictly exclude AFK-dampened events and invalid timestamps
  const validHistory = rawHistory.filter(
    (ev) =>
      Boolean(ev) &&
      ev.afkDampened !== true &&
      typeof ev.playedAt === "number" &&
      Number.isFinite(ev.playedAt) &&
      ev.playedAt <= nowMs
  );

  const lookup = buildCatalogLookup(tracks);
  const streakDays = hasExplicitHistory
    ? computeStreakFromHistory(validHistory, nowMs)
    : computeListeningStreakDays(nowMs);

  const isWindowed = period !== "all";
  const periodDays = isWindowed ? PERIOD_DAYS[period] : 0;
  const windowMs = periodDays * DAY_MS;
  const cutoffMs = isWindowed ? nowMs - windowMs : 0;

  // Earliest tracked timestamp across valid history for coverage transparency
  let earliestValidMs = Infinity;
  for (const ev of validHistory) {
    if (ev.playedAt < earliestValidMs) earliestValidMs = ev.playedAt;
  }

  let trackedSpanDays = 0;
  let coverageNote: string | null = null;
  if (Number.isFinite(earliestValidMs)) {
    const overallSpanDays = Math.max(1, Math.ceil((nowMs - earliestValidMs) / DAY_MS));
    if (isWindowed) {
      trackedSpanDays = Math.min(periodDays, overallSpanDays);
      if (trackedSpanDays < periodDays) {
        coverageNote = `Based on ${trackedSpanDays} ${
          trackedSpanDays === 1 ? "day" : "days"
        } of tracked history`;
      }
    } else {
      trackedSpanDays = overallSpanDays;
      coverageNote = null;
    }
  } else if (isWindowed) {
    trackedSpanDays = 0;
    coverageNote = "Based on 0 days of tracked history";
  }

  const currentHistoryRaw = isWindowed
    ? validHistory.filter((ev) => ev.playedAt >= cutoffMs)
    : validHistory;
  const enrichedCurrent = currentHistoryRaw.map((ev) => enrichEvent(ev, lookup));

  // Shared canonical artist registry
  const artistRegistry = new CanonicalArtistRegistry();

  // Core aggregate accumulators
  let totalPlays = 0;
  let totalSecs = 0;
  let bpmSum = 0;
  let bpmCount = 0;
  const bpmSamples: number[] = [];
  let losslessKnown = 0;
  let losslessHits = 0;
  let nonLatinPlays = 0;
  let calmGenrePlays = 0;
  let melancholicPlays = 0;
  let minorKeyPlays = 0;
  let keyedPlays = 0;
  let energySum = 0;

  const camelotCounts = new Map<string, number>();
  const genreCounts = new Map<string, number>();
  const artistAgg = new Map<number, { plays: number; secs: number; coverArtUrl?: string }>();
  const albumAgg = new Map<
    string,
    { name: string; artist: string; plays: number; secs: number; coverArtUrl?: string }
  >();
  const trackAgg = new Map<
    string,
    {
      id: string;
      title: string;
      artist: string;
      album: string;
      genre?: string;
      durationSecs: number;
      bpm?: number;
      suffix?: string;
      year?: number;
      starred: boolean;
      coverArtUrl?: string;
      periodPlays: number;
      secs: number;
      track?: Track;
    }
  >();
  const lovedTrackKeys = new Set<string>();

  if (isWindowed) {
    for (const item of enrichedCurrent) {
      const plays = 1;
      const secs = item.listenedSecs;
      totalPlays += plays;
      totalSecs += secs;

      if (item.starred) lovedTrackKeys.add(item.trackKey);

      if (isValidBpm(item.bpm)) {
        bpmSum += item.bpm;
        bpmCount += 1;
        bpmSamples.push(item.bpm);
      }

      if (typeof item.lossless === "boolean") {
        losslessKnown += 1;
        if (item.lossless) losslessHits += 1;
      }

      if (item.camelotKey) {
        camelotCounts.set(item.camelotKey, (camelotCounts.get(item.camelotKey) ?? 0) + 1);
        keyedPlays += 1;
        if (item.camelotKey.endsWith("A")) minorKeyPlays += 1;
      }

      if (item.genre) {
        genreCounts.set(item.genre, (genreCounts.get(item.genre) ?? 0) + 1);
        if (CALM_GENRE_RE.test(item.genre)) calmGenrePlays += 1;
        if (MELANCHOLIC_GENRE_RE.test(item.genre)) melancholicPlays += 1;
      }

      if (
        NON_LATIN_SCRIPT_RE.test(item.artist) ||
        NON_LATIN_SCRIPT_RE.test(item.title) ||
        (item.language && !/^en\b/i.test(item.language))
      ) {
        nonLatinPlays += 1;
      }

      energySum += estimateEnergy(item.bpm, item.genre);

      const groupId = artistRegistry.register(item.artist, item.artistId, plays, item.coverArtUrl);
      const prevA = artistAgg.get(groupId);
      if (prevA) {
        prevA.plays += plays;
        prevA.secs += secs;
        if (!prevA.coverArtUrl && item.coverArtUrl) prevA.coverArtUrl = item.coverArtUrl;
      } else {
        artistAgg.set(groupId, { plays, secs, coverArtUrl: item.coverArtUrl });
      }

      if (item.album) {
        const albKey = `${normalizeTextKey(item.album)}::${groupId}`;
        const prevAlb = albumAgg.get(albKey);
        if (prevAlb) {
          prevAlb.plays += plays;
          prevAlb.secs += secs;
          if (!prevAlb.coverArtUrl && item.coverArtUrl) prevAlb.coverArtUrl = item.coverArtUrl;
        } else {
          albumAgg.set(albKey, {
            name: item.album,
            artist: artistRegistry.getDisplayName(groupId),
            plays,
            secs,
            coverArtUrl: item.coverArtUrl,
          });
        }
      }

      const prevT = trackAgg.get(item.trackKey);
      if (prevT) {
        prevT.periodPlays += plays;
        prevT.secs += secs;
        if (!prevT.coverArtUrl && item.coverArtUrl) prevT.coverArtUrl = item.coverArtUrl;
        if (!prevT.track && item.track) prevT.track = item.track;
      } else {
        trackAgg.set(item.trackKey, {
          id: item.track?.id || item.event.trackId || item.trackKey,
          title: item.title,
          artist: item.artist,
          album: item.album,
          genre: item.genre,
          durationSecs: item.durationSecs,
          bpm: item.bpm,
          suffix: item.suffix,
          year: item.year,
          starred: item.starred,
          coverArtUrl: item.coverArtUrl,
          periodPlays: plays,
          secs,
          track: item.track,
        });
      }
    }
  } else {
    // All-Time mode: aggregate from Navidrome catalog `plays`, enriched with playHistory telemetry
    const eligibleTracks = tracks.filter((t) => (t.plays ?? 0) > 0);
    for (const t of eligibleTracks) {
      const plays = Math.max(0, t.plays ?? 0);
      if (plays <= 0) continue;
      const secs = plays * Math.max(0, t.durationSecs || 0);
      totalPlays += plays;
      totalSecs += secs;

      if (t.starred) lovedTrackKeys.add(t.id);

      if (isValidBpm(t.bpm)) {
        bpmSum += t.bpm * plays;
        bpmCount += plays;
        // Cap per-track sample push for percentile efficiency while preserving weighting
        const sampleWeight = Math.min(plays, 25);
        for (let i = 0; i < sampleWeight; i++) bpmSamples.push(t.bpm);
      }

      const lossless = inferLosslessFromExt(t.suffix);
      if (typeof lossless === "boolean") {
        losslessKnown += plays;
        if (lossless) losslessHits += plays;
      }

      const camelot = normalizeCamelot(inferCamelotKey(t));
      if (camelot) {
        camelotCounts.set(camelot, (camelotCounts.get(camelot) ?? 0) + plays);
        keyedPlays += plays;
        if (camelot.endsWith("A")) minorKeyPlays += plays;
      }

      const genre = t.genre?.trim();
      if (genre) {
        genreCounts.set(genre, (genreCounts.get(genre) ?? 0) + plays);
        if (CALM_GENRE_RE.test(genre)) calmGenrePlays += plays;
        if (MELANCHOLIC_GENRE_RE.test(genre)) melancholicPlays += plays;
      }

      if (
        NON_LATIN_SCRIPT_RE.test(t.artist) ||
        NON_LATIN_SCRIPT_RE.test(t.title) ||
        (t.language && !/^en\b/i.test(t.language))
      ) {
        nonLatinPlays += plays;
      }

      energySum += estimateEnergy(t.bpm, genre) * plays;

      const groupId = artistRegistry.register(t.artist, t.artistId, plays, t.coverArtUrl);
      const prevA = artistAgg.get(groupId);
      if (prevA) {
        prevA.plays += plays;
        prevA.secs += secs;
        if (!prevA.coverArtUrl && t.coverArtUrl) prevA.coverArtUrl = t.coverArtUrl;
      } else {
        artistAgg.set(groupId, { plays, secs, coverArtUrl: t.coverArtUrl });
      }

      const albumName = (t.album || "").trim();
      if (albumName) {
        const albKey = `${normalizeTextKey(albumName)}::${groupId}`;
        const prevAlb = albumAgg.get(albKey);
        if (prevAlb) {
          prevAlb.plays += plays;
          prevAlb.secs += secs;
          if (!prevAlb.coverArtUrl && t.coverArtUrl) prevAlb.coverArtUrl = t.coverArtUrl;
        } else {
          albumAgg.set(albKey, {
            name: albumName,
            artist: artistRegistry.getDisplayName(groupId),
            plays,
            secs,
            coverArtUrl: t.coverArtUrl,
          });
        }
      }

      trackAgg.set(t.id, {
        id: t.id,
        title: t.title,
        artist: t.artist,
        album: albumName,
        genre,
        durationSecs: t.durationSecs,
        bpm: isValidBpm(t.bpm) ? t.bpm : undefined,
        suffix: t.suffix,
        year: t.year,
        starred: Boolean(t.starred),
        coverArtUrl: t.coverArtUrl,
        periodPlays: plays,
        secs,
        track: t,
      });
    }
  }

  // Reconcile artistAgg in case later registrations merged earlier groupIds
  const consolidatedArtists = new Map<
    number,
    { plays: number; secs: number; coverArtUrl?: string }
  >();
  for (const [gid, agg] of artistAgg.entries()) {
    const resolvedId = artistRegistry.find(gid);
    const prev = consolidatedArtists.get(resolvedId);
    if (prev) {
      prev.plays += agg.plays;
      prev.secs += agg.secs;
      if (!prev.coverArtUrl && agg.coverArtUrl) prev.coverArtUrl = agg.coverArtUrl;
    } else {
      consolidatedArtists.set(resolvedId, {
        plays: agg.plays,
        secs: agg.secs,
        coverArtUrl: agg.coverArtUrl ?? artistRegistry.getCoverArt(resolvedId),
      });
    }
  }

  const sortedArtists: LookbackArtistStat[] = Array.from(consolidatedArtists.entries())
    .map(([gid, agg]) => ({
      name: artistRegistry.getDisplayName(gid),
      plays: agg.plays,
      minutes: Math.round(agg.secs / 60),
      sharePct: totalPlays > 0 ? Math.max(1, Math.round((agg.plays / totalPlays) * 100)) : 0,
      coverArtUrl: agg.coverArtUrl ?? artistRegistry.getCoverArt(gid),
      aliases: artistRegistry.getAliases(gid),
    }))
    .sort((a, b) => b.plays - a.plays || b.minutes - a.minutes || a.name.localeCompare(b.name));

  const topArtists = sortedArtists.slice(0, 5);
  const topArtist = topArtists[0] ?? null;

  // Update album artist display names with final canonical names
  const topAlbums: LookbackAlbumStat[] = Array.from(albumAgg.values())
    .sort((a, b) => b.secs - a.secs || b.plays - a.plays || a.name.localeCompare(b.name))
    .slice(0, 4)
    .map((al) => {
      const gid = artistRegistry.resolveExistingId(al.artist);
      return {
        name: al.name,
        artist: artistRegistry.getDisplayName(gid),
        plays: al.plays,
        minutes: Math.round(al.secs / 60),
        coverArtUrl: al.coverArtUrl,
      };
    });

  const topTracks: LookbackTrackStat[] = Array.from(trackAgg.values())
    .sort((a, b) => b.periodPlays - a.periodPlays || b.secs - a.secs || a.title.localeCompare(b.title))
    .slice(0, 10)
    .map((t) => ({
      id: t.id,
      title: t.title,
      artist: t.artist,
      album: t.album,
      genre: t.genre,
      durationSecs: t.durationSecs,
      bpm: t.bpm,
      suffix: t.suffix,
      year: t.year,
      starred: t.starred,
      coverArtUrl: t.coverArtUrl,
      periodPlays: t.periodPlays,
      periodMinutes: Math.round(t.secs / 60),
      track: t.track,
    }));

  const totalGenrePlays = Array.from(genreCounts.values()).reduce((s, n) => s + n, 0) || 1;
  const topGenres: LookbackGenreStat[] = Array.from(genreCounts.entries())
    .map(([genre, count]) => ({
      genre,
      count,
      pct: Math.max(1, Math.round((count / totalGenrePlays) * 100)),
    }))
    .sort((a, b) => b.count - a.count || a.genre.localeCompare(b.genre))
    .slice(0, 5);

  // Rising Stars (windowed periods only)
  const risingStars: LookbackRisingStars = { newDiscoveries: [], rankClimbers: [] };
  if (isWindowed && enrichedCurrent.length > 0) {
    const prevCutoffMs = cutoffMs - windowMs;
    const beforeCutoffEvents = validHistory
      .filter((ev) => ev.playedAt < cutoffMs)
      .map((ev) => enrichEvent(ev, lookup));

    // Register all prior artists into the SAME canonical registry so translations bridge across windows
    const beforeCutoffPlays = new Map<number, number>();
    const prevWindowPlays = new Map<number, number>();

    for (const ev of beforeCutoffEvents) {
      artistRegistry.register(ev.artist, ev.artistId, 0, ev.coverArtUrl);
    }

    // Recompute canonical IDs now that all groups are fully unified
    const currentArtistTotals = new Map<number, { plays: number; secs: number; coverArtUrl?: string }>();
    for (const ev of enrichedCurrent) {
      const gid = artistRegistry.resolveExistingId(ev.artist, ev.artistId);
      const prev = currentArtistTotals.get(gid);
      if (prev) {
        prev.plays += 1;
        prev.secs += ev.listenedSecs;
        if (!prev.coverArtUrl && ev.coverArtUrl) prev.coverArtUrl = ev.coverArtUrl;
      } else {
        currentArtistTotals.set(gid, {
          plays: 1,
          secs: ev.listenedSecs,
          coverArtUrl: ev.coverArtUrl ?? artistRegistry.getCoverArt(gid),
        });
      }
    }

    for (const ev of beforeCutoffEvents) {
      const gid = artistRegistry.resolveExistingId(ev.artist, ev.artistId);
      beforeCutoffPlays.set(gid, (beforeCutoffPlays.get(gid) ?? 0) + 1);
      if (ev.event.playedAt >= prevCutoffMs) {
        prevWindowPlays.set(gid, (prevWindowPlays.get(gid) ?? 0) + 1);
      }
    }

    // New Discoveries: 0 plays anywhere before cutoffMs
    risingStars.newDiscoveries = Array.from(currentArtistTotals.entries())
      .filter(([gid]) => (beforeCutoffPlays.get(gid) ?? 0) === 0)
      .map(([gid, agg]) => ({
        name: artistRegistry.getDisplayName(gid),
        plays: agg.plays,
        minutes: Math.round(agg.secs / 60),
        coverArtUrl: agg.coverArtUrl ?? artistRegistry.getCoverArt(gid),
      }))
      .sort((a, b) => b.plays - a.plays || b.minutes - a.minutes || a.name.localeCompare(b.name))
      .slice(0, 5);

    // Rank Climbers: present in both current window and previous equal-length window with positive rank jump
    const currentRanked = Array.from(currentArtistTotals.entries()).sort(
      (a, b) => b[1].plays - a[1].plays || b[1].secs - a[1].secs
    );
    const prevRanked = Array.from(prevWindowPlays.entries()).sort((a, b) => b[1] - a[1]);

    const currentRankMap = new Map<number, number>();
    currentRanked.forEach(([gid], idx) => currentRankMap.set(gid, idx + 1));

    const prevRankMap = new Map<number, number>();
    prevRanked.forEach(([gid], idx) => prevRankMap.set(gid, idx + 1));

    const climbers: RankClimberArtist[] = [];
    for (const [gid, agg] of currentArtistTotals.entries()) {
      const prevRank = prevRankMap.get(gid);
      const currRank = currentRankMap.get(gid);
      if (prevRank !== undefined && currRank !== undefined) {
        const deltaRank = prevRank - currRank;
        if (deltaRank > 0) {
          climbers.push({
            name: artistRegistry.getDisplayName(gid),
            plays: agg.plays,
            prevPlays: prevWindowPlays.get(gid) ?? 0,
            currentRank: currRank,
            prevRank,
            deltaRank,
            coverArtUrl: agg.coverArtUrl ?? artistRegistry.getCoverArt(gid),
          });
        }
      }
    }
    climbers.sort((a, b) => b.deltaRank - a.deltaRank || b.plays - a.plays || a.name.localeCompare(b.name));
    risingStars.rankClimbers = climbers.slice(0, 5);
  }

  // Telemetry sections (always from timestamped events)
  const listeningClock = computeListeningClock(enrichedCurrent, streakDays);
  const loyalty = computeLoyalty(enrichedCurrent);
  const musicalEras = computeMusicalEras(enrichedCurrent, period, cutoffMs, nowMs);

  // Audio DNA summary
  const avgBpm = bpmCount > 0 ? Math.round(bpmSum / bpmCount) : 0;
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
  const topCamelotKey = topKeyFromCountMap(camelotCounts);
  const losslessPct = losslessKnown > 0 ? Math.round((losslessHits / losslessKnown) * 100) : 0;

  const totalMinutes = Math.round(totalSecs / 60);
  const totalHours = Math.round(totalSecs / 3600);
  const totalDays = Number((totalSecs / 86400).toFixed(1));

  // Persona scoring vector
  const totalClockPlays = listeningClock.hourBuckets.reduce((s, n) => s + n, 0);
  const lateNightCount =
    listeningClock.hourBuckets[22] +
    listeningClock.hourBuckets[23] +
    listeningClock.hourBuckets[0] +
    listeningClock.hourBuckets[1] +
    listeningClock.hourBuckets[2] +
    listeningClock.hourBuckets[3] +
    listeningClock.hourBuckets[4];
  const eveningCount =
    listeningClock.hourBuckets[17] +
    listeningClock.hourBuckets[18] +
    listeningClock.hourBuckets[19] +
    listeningClock.hourBuckets[20] +
    listeningClock.hourBuckets[21];
  const morningCount =
    listeningClock.hourBuckets[5] +
    listeningClock.hourBuckets[6] +
    listeningClock.hourBuckets[7] +
    listeningClock.hourBuckets[8] +
    listeningClock.hourBuckets[9] +
    listeningClock.hourBuckets[10];

  const lateNightPct = totalClockPlays > 0 ? Math.round((lateNightCount / totalClockPlays) * 100) : 0;
  const eveningPct = totalClockPlays > 0 ? Math.round((eveningCount / totalClockPlays) * 100) : 0;
  const morningPct = totalClockPlays > 0 ? Math.round((morningCount / totalClockPlays) * 100) : 0;
  const weekendPct =
    totalClockPlays > 0
      ? Math.round((listeningClock.weekdayVsWeekend.weekendPlays / totalClockPlays) * 100)
      : 0;

  const topAlbumSharePct =
    totalPlays > 0 && topAlbums[0] ? Math.round((topAlbums[0].plays / totalPlays) * 100) : 0;

  const persona = selectListeningPersona({
    totalPlays,
    uniqueArtists: sortedArtists.length,
    uniqueTracks: trackAgg.size,
    uniqueAlbums: albumAgg.size,
    uniqueGenres: genreCounts.size,
    lovedCount: lovedTrackKeys.size,
    avgBpm,
    hasBpm: bpmCount > 0,
    avgEnergy: totalPlays > 0 ? Math.round(energySum / totalPlays) : 55,
    losslessPct,
    lateNightPct,
    eveningPct,
    morningPct,
    weekendPct,
    weekendAvgBpm: listeningClock.weekdayVsWeekend.weekendAvgBpm,
    peakHour: listeningClock.peakHour,
    fullListenPct: loyalty.fullListenPct,
    topArtistSharePct: topArtist?.sharePct ?? 0,
    topAlbumSharePct,
    topGenrePct: topGenres[0]?.pct ?? 0,
    topGenreName: topGenres[0]?.genre ?? null,
    nonLatinPct: totalPlays > 0 ? Math.round((nonLatinPlays / totalPlays) * 100) : 0,
    calmGenrePct: totalPlays > 0 ? Math.round((calmGenrePlays / totalPlays) * 100) : 0,
    melancholicPct: totalPlays > 0 ? Math.round((melancholicPlays / totalPlays) * 100) : 0,
    minorKeyPct: keyedPlays > 0 ? Math.round((minorKeyPlays / keyedPlays) * 100) : 0,
    topCamelotKey,
  });

  return {
    period,
    periodLabel: computePeriodLabel(period, nowMs),
    trackedSpanDays,
    coverageNote,
    totalMinutes,
    totalHours,
    totalDays,
    totalPlays,
    uniqueArtists: sortedArtists.length,
    uniqueTracks: trackAgg.size,
    uniqueAlbums: albumAgg.size,
    lovedCount: lovedTrackKeys.size,
    streakDays,
    topArtist,
    topArtists,
    topAlbums,
    topTracks,
    topGenres,
    avgBpm,
    bpmSweetSpot,
    topCamelotKey,
    losslessPct,
    funComparison: buildFunComparison(totalDays, totalHours, totalMinutes),
    listeningClock,
    risingStars,
    loyalty,
    musicalEras,
    persona,
  };
}
