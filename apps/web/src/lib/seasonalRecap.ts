import type { Track } from "../types/music";
import { sequenceMixWithFlow, type DailyMixCardData } from "./dailyMixEngine";
import {
  computeListenerBehaviorProfile,
  computePeriodRecapSummary,
  filterPlayHistoryByRange,
  getPlayHistory,
  type BehaviorTrackStat,
  type DayTypeVibeSummary,
  type ListenerBehaviorProfile,
  type MonthlyBehaviorSnapshot,
  type PlayHistoryEvent,
  type StatsTimeRange,
} from "./playHistory";
import { estimateTrackEnergy, isDontRecommendArtist, isDontRecommendTrack } from "./smartQueueEngine";

export type RecapWindowKind = "season" | "year";

export interface ActiveRecapWindow {
  id: string;
  kind: RecapWindowKind;
  badge: string;
  title: string;
  subtitle: string;
  playlistName: string;
  wrappedPeriod: "season" | "year";
  statsRange: StatsTimeRange;
  accentGradient: string;
  year: number;
}

export interface RecapMixResult {
  tracks: Track[];
  breakdown: {
    mostPlayedCount: number;
    deepCutsCount: number;
    discoveryCount: number;
  };
}

const DISMISSED_RECAP_KEY = "gamify_dismissed_recap_banners_v1";
const DEBUG_RECAP_DATE_KEY = "gamify_debug_recap_date_v1";

const debugDateListeners = new Set<() => void>();

function emitDebugDateChanged(): void {
  for (const fn of debugDateListeners) {
    try {
      fn();
    } catch {
      // ignore subscriber errors
    }
  }
}

export function subscribeRecapDebugDate(listener: () => void): () => void {
  debugDateListeners.add(listener);
  return () => {
    debugDateListeners.delete(listener);
  };
}

/** Returns YYYY-MM-DD override string if set via Dev Inspector "Lie Date", else null. */
export function getRecapDebugDateOverride(): string | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(DEBUG_RECAP_DATE_KEY)?.trim() ?? "";
    return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function setRecapDebugDateOverride(isoDate: string | null): void {
  if (typeof localStorage === "undefined") return;
  try {
    const clean = isoDate?.trim() ?? "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
      localStorage.setItem(DEBUG_RECAP_DATE_KEY, clean);
    } else {
      localStorage.removeItem(DEBUG_RECAP_DATE_KEY);
    }
  } catch {
    // ignore storage failures
  }
  emitDebugDateChanged();
}

export function clearDismissedRecapBanners(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(DISMISSED_RECAP_KEY);
  } catch {
    // ignore storage failures
  }
  emitDebugDateChanged();
}

function resolveEffectiveDate(explicitNow?: Date): Date {
  if (explicitNow) return explicitNow;
  const override = getRecapDebugDateOverride();
  if (override) {
    const [y, m, d] = override.split("-").map(Number);
    if (Number.isFinite(y) && Number.isFinite(m) && Number.isFinite(d)) {
      return new Date(y, m - 1, d, 12, 0, 0);
    }
  }
  return new Date();
}

/**
 * Returns the active seasonal/yearly recap banner window if `now` falls in:
 * - First week of April (Apr 1–7): Q1 Recap (Jan–Mar)
 * - First week of July (Jul 1–7): Q2 Recap (Apr–Jun)
 * - First week of October (Oct 1–7): Q3 Recap (Jul–Sep)
 * - First 2 weeks of December (Dec 1–14): Yearly Wrapped (Full Year)
 * Returns `null` outside those 4 celebratory windows.
 */
export function getActiveRecapWindow(explicitNow?: Date): ActiveRecapWindow | null {
  const now = resolveEffectiveDate(explicitNow);
  const month = now.getMonth(); // 0-indexed: 3 = Apr, 6 = Jul, 9 = Oct, 11 = Dec
  const day = now.getDate();
  const year = now.getFullYear();

  if (month === 11 && day >= 1 && day <= 14) {
    return {
      id: `year-${year}`,
      kind: "year",
      badge: `${year} GAMIFY LOOKBACK`,
      title: `Your ${year} Lookback is Here`,
      subtitle: `A full year of obsessions, deep cuts & sonic milestones`,
      playlistName: `${year} Gamify Lookback Mix`,
      wrappedPeriod: "year",
      statsRange: "year",
      accentGradient: "from-fuchsia-600/45 via-violet-600/35 to-[#121322]",
      year,
    };
  }

  if (day < 1 || day > 7) return null;

  if (month === 3) {
    return {
      id: `q1-${year}`,
      kind: "season",
      badge: `Q1 ${year} LOOKBACK`,
      title: `Your Q1 Lookback is Ready`,
      subtitle: `January – March ${year} · Your Winter Soundtrack`,
      playlistName: `Q1 ${year} Lookback Mix`,
      wrappedPeriod: "season",
      statsRange: "season",
      accentGradient: "from-sky-600/45 via-indigo-600/35 to-[#121322]",
      year,
    };
  }

  if (month === 6) {
    return {
      id: `q2-${year}`,
      kind: "season",
      badge: `Q2 ${year} LOOKBACK`,
      title: `Your Q2 Lookback is Ready`,
      subtitle: `April – June ${year} · Your Spring Soundtrack`,
      playlistName: `Q2 ${year} Lookback Mix`,
      wrappedPeriod: "season",
      statsRange: "season",
      accentGradient: "from-emerald-600/45 via-teal-600/35 to-[#121322]",
      year,
    };
  }

  if (month === 9) {
    return {
      id: `q3-${year}`,
      kind: "season",
      badge: `Q3 ${year} LOOKBACK`,
      title: `Your Q3 Lookback is Ready`,
      subtitle: `July – September ${year} · Your Summer Soundtrack`,
      playlistName: `Q3 ${year} Lookback Mix`,
      wrappedPeriod: "season",
      statsRange: "season",
      accentGradient: "from-amber-600/45 via-orange-600/35 to-[#121322]",
      year,
    };
  }

  return null;
}

export type LookbackVisualTier = "q1" | "q2" | "q3" | "q4" | "year";

export interface LookbackThemeMeta {
  tier: LookbackVisualTier;
  seasonName: string;
  tagline: string;
  iconName: "snowflake" | "flower" | "sun" | "leaf" | "sparkles";
  iconColorClass: string;
  badgeBorderClass: string;
  badgeBgClass: string;
  accentTextClass: string;
  pillGradientClass: string;
  isLoud: boolean;
}

/**
 * Resolves the distinct visual identity for each Season (calm, refined)
 * vs. the flagship Yearly Lookback (bold, celebratory).
 */
export function resolveLookbackThemeMeta(
  kindOrPeriod: "year" | "season" | "month" | "all",
  windowId?: string,
  explicitNow?: Date
): LookbackThemeMeta {
  if (kindOrPeriod === "year" || windowId?.startsWith("year-")) {
    return {
      tier: "year",
      seasonName: "Prismatic Finale",
      tagline: "Yearly Celebration",
      iconName: "sparkles",
      iconColorClass: "text-amber-300",
      badgeBorderClass: "border-fuchsia-300/35",
      badgeBgClass: "bg-fuchsia-500/20",
      accentTextClass: "text-amber-200",
      pillGradientClass: "from-violet-500 via-fuchsia-500 to-amber-400",
      isLoud: true,
    };
  }

  let tier: LookbackVisualTier = "q1";
  if (windowId?.startsWith("q1-")) {
    tier = "q1";
  } else if (windowId?.startsWith("q2-")) {
    tier = "q2";
  } else if (windowId?.startsWith("q3-")) {
    tier = "q3";
  } else {
    const now = resolveEffectiveDate(explicitNow);
    const m = now.getMonth(); // 0=Jan .. 11=Dec
    if (m <= 3) tier = "q1"; // Jan–Apr (Winter recap window is Apr 1-7)
    else if (m <= 6) tier = "q2"; // May–Jul (Spring recap window is Jul 1-7)
    else if (m <= 9) tier = "q3"; // Aug–Oct (Summer recap window is Oct 1-7)
    else tier = "q4"; // Nov–Dec Autumn season
  }

  switch (tier) {
    case "q1":
      return {
        tier: "q1",
        seasonName: "Winter Frost",
        tagline: "Q1 · Crisp Glacial Glass",
        iconName: "snowflake",
        iconColorClass: "text-sky-300",
        badgeBorderClass: "border-sky-300/30",
        badgeBgClass: "bg-sky-500/15",
        accentTextClass: "text-sky-200",
        pillGradientClass: "from-sky-400 to-indigo-400",
        isLoud: false,
      };
    case "q2":
      return {
        tier: "q2",
        seasonName: "Spring Bloom",
        tagline: "Q2 · Botanical Aurora",
        iconName: "flower",
        iconColorClass: "text-emerald-300",
        badgeBorderClass: "border-emerald-300/30",
        badgeBgClass: "bg-emerald-500/15",
        accentTextClass: "text-emerald-200",
        pillGradientClass: "from-emerald-400 to-teal-300",
        isLoud: false,
      };
    case "q3":
      return {
        tier: "q3",
        seasonName: "Summer Solstice",
        tagline: "Q3 · Golden Hour Glass",
        iconName: "sun",
        iconColorClass: "text-amber-300",
        badgeBorderClass: "border-amber-300/30",
        badgeBgClass: "bg-amber-500/15",
        accentTextClass: "text-amber-200",
        pillGradientClass: "from-amber-400 to-rose-400",
        isLoud: false,
      };
    case "q4":
    default:
      return {
        tier: "q4",
        seasonName: "Autumn Ember",
        tagline: "Q4 · Warm Velvet Glass",
        iconName: "leaf",
        iconColorClass: "text-orange-300",
        badgeBorderClass: "border-orange-300/30",
        badgeBgClass: "bg-orange-500/15",
        accentTextClass: "text-orange-200",
        pillGradientClass: "from-orange-400 to-rose-400",
        isLoud: false,
      };
  }
}

export function isRecapBannerDismissed(windowId: string): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    const raw = localStorage.getItem(DISMISSED_RECAP_KEY);
    if (!raw) return false;
    const list = JSON.parse(raw);
    return Array.isArray(list) && list.includes(windowId);
  } catch {
    return false;
  }
}

export function dismissRecapBanner(windowId: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    const raw = localStorage.getItem(DISMISSED_RECAP_KEY);
    const list: string[] = raw ? JSON.parse(raw) : [];
    if (!list.includes(windowId)) {
      list.push(windowId);
      localStorage.setItem(DISMISSED_RECAP_KEY, JSON.stringify(list.slice(-16)));
    }
  } catch {
    // ignore storage failures
  }
}

/**
 * Builds a curated Season/Year Recap Mix playlist blending:
 * - ~55% Most Played anthems from the period
 * - ~25% Deep Cuts (lower-play tracks from your top artists/albums of the period)
 * - ~20% Discovery picks (unplayed/fresh library tracks matching your top genres & BPM)
 * Sequenced via Harmonic Flow so tracks transition smoothly without artist clustering.
 */
export function buildRecapMixPlaylist(
  tracks: Track[],
  period: "month" | "season" | "year" | "all",
  limit = 30,
  nowMs = Date.now()
): RecapMixResult {
  const allowed = tracks.filter(
    (t) => t?.id && !isDontRecommendTrack(t.id) && !isDontRecommendArtist(t.artist)
  );
  if (allowed.length === 0) {
    return {
      tracks: [],
      breakdown: { mostPlayedCount: 0, deepCutsCount: 0, discoveryCount: 0 },
    };
  }

  const range: StatsTimeRange =
    period === "month"
      ? "30d"
      : period === "season"
        ? "season"
        : period === "year"
          ? "year"
          : "all";
  const history = getPlayHistory();
  const summary = computePeriodRecapSummary(allowed, history, range, nowMs);
  const byId = new Map(allowed.map((t) => [t.id, t]));

  const effectiveLimit = Math.min(limit, allowed.length);
  const mostPlayedTarget = Math.max(1, Math.round(effectiveLimit * 0.55));
  const deepCutsTarget = Math.max(1, Math.round(effectiveLimit * 0.25));
  const discoveryTarget = Math.max(1, effectiveLimit - mostPlayedTarget - deepCutsTarget);

  const chosen = new Set<string>();
  const mostPlayed: Track[] = [];
  const deepCuts: Track[] = [];
  const discovery: Track[] = [];

  // 1. Most Played Anthems (~55%)
  const rankedByPeriod = Object.entries(summary.trackPlayCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => byId.get(id))
    .filter((t): t is Track => Boolean(t));

  const fallbackByPlays = [...allowed].sort((a, b) => (b.plays ?? 0) - (a.plays ?? 0));
  for (const t of rankedByPeriod.length > 0 ? rankedByPeriod : fallbackByPlays) {
    if (mostPlayed.length >= mostPlayedTarget) break;
    if (chosen.has(t.id)) continue;
    chosen.add(t.id);
    mostPlayed.push(t);
  }

  // 2. Deep Cuts (~25%): tracks by your top artists or from your top albums of this period with fewer plays
  const topArtistSet = new Set(summary.topArtists.slice(0, 8).map((a) => a.name.toLowerCase()));
  const topAlbumSet = new Set(summary.topAlbums.slice(0, 6).map((a) => a.name.toLowerCase()));
  if (topArtistSet.size === 0) {
    for (const t of mostPlayed.slice(0, 6)) {
      if (t.artist) topArtistSet.add(t.artist.toLowerCase());
    }
  }

  const deepCutCandidates = allowed
    .filter(
      (t) =>
        !chosen.has(t.id) &&
        (topArtistSet.has((t.artist || "").toLowerCase()) ||
          topAlbumSet.has((t.album || "").toLowerCase()))
    )
    .sort((a, b) => {
      const pa = summary.trackPlayCounts[a.id] ?? a.plays ?? 0;
      const pb = summary.trackPlayCounts[b.id] ?? b.plays ?? 0;
      // Prefer lower-play / starred deep cuts
      return (pa - (a.starred ? 2 : 0)) - (pb - (b.starred ? 2 : 0));
    });

  for (const t of deepCutCandidates) {
    if (deepCuts.length >= deepCutsTarget) break;
    chosen.add(t.id);
    deepCuts.push(t);
  }

  // 3. Discovery Picks (~20%): fresh / low-play tracks matching top genres & BPM sweet spot
  const topGenreSet = new Set(summary.topGenres.slice(0, 5).map(([g]) => g.toLowerCase()));
  const bpms = mostPlayed
    .map((t) => t.bpm)
    .filter((b): b is number => typeof b === "number" && Number.isFinite(b) && b > 0);
  const avgBpm = bpms.length > 0 ? bpms.reduce((s, b) => s + b, 0) / bpms.length : null;

  const discoveryCandidates = allowed
    .filter((t) => !chosen.has(t.id))
    .map((t) => {
      let score = 0;
      const plays = summary.trackPlayCounts[t.id] ?? t.plays ?? 0;
      if (plays === 0) score += 25;
      else if (plays <= 2) score += 15;
      else score -= plays;

      if (t.genre && topGenreSet.has(t.genre.toLowerCase())) score += 22;
      if (!topArtistSet.has((t.artist || "").toLowerCase())) score += 10;
      if (avgBpm !== null && t.bpm && t.bpm > 0) {
        const diff = Math.abs(t.bpm - avgBpm);
        if (diff <= 10) score += 14;
        else if (diff <= 20) score += 7;
      }
      if (t.starred) score += 6;
      return { track: t, score };
    })
    .sort((a, b) => b.score - a.score);

  for (const item of discoveryCandidates) {
    if (discovery.length >= discoveryTarget) break;
    chosen.add(item.track.id);
    discovery.push(item.track);
  }

  const combined = [...mostPlayed, ...deepCuts, ...discovery];
  const sequenced = sequenceMixWithFlow(combined, limit);

  return {
    tracks: sequenced,
    breakdown: {
      mostPlayedCount: mostPlayed.length,
      deepCutsCount: deepCuts.length,
      discoveryCount: discovery.length,
    },
  };
}

const LOOKBACK_ARCHIVE_STORAGE_KEY = "gamify_lookback_mix_archive_v1";

export interface ArchivedLookbackMix extends DailyMixCardData {
  windowId: string;
  year: number;
  frozenAt: number;
}

const ARCHIVE_TIER_ORDER: Record<string, number> = {
  year: 4,
  q4: 3,
  q3: 2,
  q2: 1,
  q1: 0,
};

function readLookbackArchive(): ArchivedLookbackMix[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(LOOKBACK_ARCHIVE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ArchivedLookbackMix =>
        Boolean(item && typeof item.windowId === "string" && Array.isArray(item.trackIds))
    );
  } catch {
    return [];
  }
}

function writeLookbackArchive(items: ArchivedLookbackMix[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(LOOKBACK_ARCHIVE_STORAGE_KEY, JSON.stringify(items));
  } catch {
    // ignore quota errors
  }
}

export function clearLookbackMixArchiveForTest(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(LOOKBACK_ARCHIVE_STORAGE_KEY);
  } catch {
    // ignore
  }
}

/**
 * During an active Seasonal (Apr 1–7, Jul 1–7, Oct 1–7) or Yearly (Dec 1–14)
 * Lookback window, returns a ready-to-render DailyMixCardData for the Discover
 * hub & Home Daily Mixes shelf. Returns `null` outside Lookback windows.
 */
export function buildActiveLookbackDailyMix(
  tracks: Track[],
  explicitNow?: Date
): DailyMixCardData | null {
  if (!tracks || tracks.length === 0) return null;
  const activeWindow = getActiveRecapWindow(explicitNow);
  if (!activeWindow) return null;

  const mix = buildRecapMixPlaylist(tracks, activeWindow.wrappedPeriod, 30);
  if (mix.tracks.length === 0) return null;

  const themeMeta = resolveLookbackThemeMeta(activeWindow.kind, activeWindow.id, explicitNow);
  const coverUrls = Array.from(
    new Set(mix.tracks.map((t) => t.coverArtUrl).filter((u): u is string => Boolean(u)))
  ).slice(0, 4);

  const bpms = mix.tracks.map((t) => t.bpm ?? 0).filter((b) => b > 0);
  const avgBpm =
    bpms.length > 0 ? Math.round(bpms.reduce((a, b) => a + b, 0) / bpms.length) : null;
  const avgEnergy =
    mix.tracks.reduce((sum, t) => sum + estimateTrackEnergy(t), 0) / mix.tracks.length;

  const now = resolveEffectiveDate(explicitNow);
  const generatedDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")}`;

  return {
    id: `lookback-${activeWindow.id}`,
    kind: "lookback",
    title: activeWindow.playlistName,
    subtitle: `${mix.breakdown.mostPlayedCount} anthems · ${mix.breakdown.deepCutsCount} deep cuts · ${mix.breakdown.discoveryCount} discoveries`,
    vibeTag: `${themeMeta.seasonName}${avgBpm ? ` · ~${avgBpm} BPM` : ""} · ${mix.tracks.length} tracks`,
    accentGradient: activeWindow.accentGradient,
    coverUrls,
    trackIds: mix.tracks.map((t) => t.id),
    avgBpm,
    avgEnergy,
    generatedDate,
    lookbackTier: themeMeta.tier,
  };
}

/**
 * Freezes the active Lookback window's mix once (like a saved snapshot playlist so
 * its tracklist never changes later) and returns all frozen Lookback mixes for the
 * current year so users can revisit Q1/Q2/Q3/Yearly mixes all year long.
 */
export function getOrFreezeLookbackMixesForYear(
  tracks: Track[],
  explicitNow?: Date
): ArchivedLookbackMix[] {
  const now = resolveEffectiveDate(explicitNow);
  const currentYear = now.getFullYear();
  let archive = readLookbackArchive();

  const activeWindow = getActiveRecapWindow(explicitNow);
  if (activeWindow && tracks.length > 0) {
    const alreadyFrozen = archive.some((item) => item.windowId === activeWindow.id);
    if (!alreadyFrozen) {
      const generated = buildActiveLookbackDailyMix(tracks, explicitNow);
      if (generated) {
        const frozen: ArchivedLookbackMix = {
          ...generated,
          windowId: activeWindow.id,
          year: activeWindow.year,
          frozenAt: Date.now(),
        };
        archive = [frozen, ...archive];
        writeLookbackArchive(archive);
      }
    }
  }

  return archive
    .filter((item) => item.year === currentYear)
    .sort((a, b) => {
      const ta = ARCHIVE_TIER_ORDER[a.lookbackTier ?? "q1"] ?? 0;
      const tb = ARCHIVE_TIER_ORDER[b.lookbackTier ?? "q1"] ?? 0;
      return tb - ta;
    });
}

export interface LookbackBehaviorInsights {
  profile: ListenerBehaviorProfile;
  hasBehaviorData: boolean;
  weekdayVsWeekend: {
    weekday: DayTypeVibeSummary;
    weekend: DayTypeVibeSummary;
    energyDelta: number;
    bpmDelta: number | null;
    peakDayName: string | null;
    summary: string;
  };
  monthlyDrift: MonthlyBehaviorSnapshot[];
  driftSummary: string;
  mostFinished: BehaviorTrackStat[];
  mostSkipped: BehaviorTrackStat[];
}

/**
 * Computes Lookback behavior insights (Weekday vs. Weekend Vibe, Monthly Taste Drift,
 * and Most Finished vs. Most Skipped) from timestamped play history for the given period.
 */
export function buildLookbackBehaviorInsights(
  period: "month" | "season" | "year" | "all",
  explicitNow?: Date,
  explicitHistory?: readonly PlayHistoryEvent[]
): LookbackBehaviorInsights {
  const now = resolveEffectiveDate(explicitNow);
  const nowMs = now.getTime();
  const range: StatsTimeRange =
    period === "month"
      ? "30d"
      : period === "season"
        ? "season"
        : period === "year"
          ? "year"
          : "all";

  const rawHistory = explicitHistory ? [...explicitHistory] : getPlayHistory();
  const filtered = filterPlayHistoryByRange(rawHistory, range, nowMs);
  const profile = computeListenerBehaviorProfile(filtered, now);
  const { weekday, weekend, energyDelta, bpmDelta } = profile.weekdayVsWeekend;

  let summary = "Listen across weekdays and weekends to unlock your vibe split.";
  if (weekday.plays > 0 && weekend.plays > 0) {
    if (energyDelta >= 6) {
      summary = `Weekends run +${energyDelta}% higher energy than weekdays.`;
    } else if (energyDelta <= -6) {
      summary = `Weekdays run +${Math.abs(energyDelta)}% higher energy than weekends.`;
    } else {
      summary = "Consistent energy across weekdays and weekends.";
    }
  } else if (weekday.plays > 0) {
    summary = `Weekday listener · ${weekday.topGenres[0] ?? "Mixed"} leads at ${weekday.avgEnergy}% energy.`;
  } else if (weekend.plays > 0) {
    summary = `Weekend listener · ${weekend.topGenres[0] ?? "Mixed"} leads at ${weekend.avgEnergy}% energy.`;
  }

  const monthlyDrift = profile.monthlySnapshots.slice(-6);
  let driftSummary = "Build multi-month listening history to track your taste drift.";
  if (monthlyDrift.length >= 2) {
    const first = monthlyDrift[0];
    const last = monthlyDrift[monthlyDrift.length - 1];
    const eDelta = last.avgEnergy - first.avgEnergy;
    const ePart =
      Math.abs(eDelta) >= 4
        ? ` (${eDelta > 0 ? "+" : ""}${eDelta}% energy)`
        : " (steady energy)";
    if (first.topGenre && last.topGenre && first.topGenre !== last.topGenre) {
      driftSummary = `Drifted from ${first.topGenre} to ${last.topGenre}${ePart}.`;
    } else if (last.topGenre) {
      driftSummary = `Anchored in ${last.topGenre}${ePart}.`;
    } else {
      driftSummary = `${first.label} → ${last.label}${ePart}.`;
    }
  } else if (monthlyDrift.length === 1) {
    const only = monthlyDrift[0];
    driftSummary = only.obsessionArtist
      ? `${only.label}: obsessed with ${only.obsessionArtist.name}${only.topGenre ? ` (${only.topGenre})` : ""}.`
      : `${only.label}: ${only.topGenre ?? "Eclectic"} at ${only.avgEnergy}% energy.`;
  }

  return {
    profile,
    hasBehaviorData: profile.totalEvents > 0,
    weekdayVsWeekend: {
      weekday,
      weekend,
      energyDelta,
      bpmDelta,
      peakDayName: profile.peakDayOfWeek?.dayName ?? null,
      summary,
    },
    monthlyDrift,
    driftSummary,
    mostFinished: profile.mostFinished.slice(0, 3),
    mostSkipped: profile.mostSkipped.slice(0, 3),
  };
}
