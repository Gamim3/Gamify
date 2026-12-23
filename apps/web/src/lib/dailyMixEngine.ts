/*
 * Gamify Queue & Flow Engine — Daily Cuts Generator (v2)
 * Copyright (C) 2025-2026 Gamime - Nodemi <https://github.com/Gamim3/Gamify>
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * This file is part of Gamify, a non-commercial open-source music client.
 * Any redistribution, modification, or network-hosted derivative work using
 * this Queue & Flow Engine MUST remain licensed under GNU AGPL-3.0-only,
 * preserve this copyright header and the root NOTICE attribution to
 * Gamime - Nodemi, and disclose its complete corresponding source code.
 * Brand names and logos are NOT licensed here (see TRADEMARK.md).
 */

import type { Track } from "../types/music";
import { splitArtistString } from "./artistSplitter";
import { camelotCompatibility, inferCamelotKey } from "./deepMixEngine";
import {
  getCircadianPresetPoints,
  getTimeOfDayBucket,
  getTimeOfDayBucketLabel,
  type TimeOfDayBucketId,
} from "./energyMemoryStore";
import {
  buildUnplayedGems,
  computeListenerBehaviorProfile,
  getFlowBehaviorPrior,
  getPlayHistory,
  type FlowBehaviorPrior,
  type PlayHistoryEvent,
} from "./playHistory";
import { computePersistentSkipPenalty } from "./skipMemoryStore";
import {
  estimateTrackEnergy,
  getCachedSonicMatches,
  isDontRecommendArtist,
  isDontRecommendTrack,
} from "./smartQueueEngine";
import {
  computeAlbumCentroid,
  resolveCanonicalArtistKeys,
} from "./smartQueueFlowEngine";

export type DailyMixKind =
  | "lookback"
  | "right_now"
  | "daily_discovery"
  | "familiar_comfort"
  | "artist_cut"
  | "album_cut"
  | "cluster"
  | "wildcard"
  | "weekly_discovery"
  | "weekly_comfort"
  | "monthly_discovery"
  | "monthly_comfort";

export interface DailyMixTune {
  discovery: "familiar" | "balanced" | "fresh";
  energy: "chill" | "auto" | "hype";
}

export interface DailyMixCardData {
  id: string;
  kind: DailyMixKind;
  title: string;
  subtitle: string;
  vibeTag: string;
  accentGradient: string;
  coverUrls: string[];
  trackIds: string[];
  avgBpm: number | null;
  avgEnergy: number;
  generatedDate: string;
  timeBucket?: string;
  lookbackTier?: "q1" | "q2" | "q3" | "q4" | "year";
  totalDurationSecs?: number;
  pinned?: boolean;
  tune?: DailyMixTune;
  contextBadge?: string;
  seedArtist?: string;
  seedAlbumId?: string;
  cadence?: "daily" | "weekly" | "monthly" | "contextual";
}

const DAILY_MIXES_V3_STORAGE_KEY = "gamify_daily_mixes_v3";
const WEEKLY_MONTHLY_MIXES_STORAGE_KEY = "gamify_weekly_monthly_mixes_v2";
const DAILY_CUTS_EXPOSURE_KEY = "gamify_daily_cuts_exposure_v2";
const DAILY_CUTS_TUNES_KEY = "gamify_daily_cuts_tunes_v2";
const DAILY_CUTS_PINNED_KEY = "gamify_daily_cuts_pinned_v2";
const DAILY_CUTS_HIDDEN_KEY = "gamify_daily_cuts_hidden_v2";

const MIX_TARGET_SIZE = 25;
const ARTIST_COOLDOWN = 3;
const EXPOSURE_RETENTION_DAYS = 7;

const DEFAULT_TUNE: DailyMixTune = { discovery: "balanced", energy: "auto" };

const CLUSTER_GRADIENTS = [
  "from-violet-600/35 via-fuchsia-600/20 to-[#11121d]",
  "from-sky-500/35 via-indigo-600/20 to-[#11121d]",
  "from-emerald-500/35 via-teal-600/20 to-[#11121d]",
];

const WILDCARD_GRADIENTS: Record<string, string> = {
  forgotten: "from-amber-600/35 via-rose-600/20 to-[#11121d]",
  era: "from-fuchsia-600/35 via-indigo-600/20 to-[#11121d]",
  deep_cuts: "from-cyan-600/35 via-blue-700/20 to-[#11121d]",
  mood: "from-teal-500/35 via-violet-600/20 to-[#11121d]",
};

interface WeeklyMonthlyCache {
  weekKey: string;
  weekly: DailyMixCardData[];
  monthKey: string;
  monthly: DailyMixCardData[];
}

const listeners = new Set<() => void>();
let cachedMixes: DailyMixCardData[] | null = null;
let cachedWeeklyMonthly: WeeklyMonthlyCache | null = null;

function emitMixesChanged(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // ignore subscriber errors
    }
  }
}

export function subscribeDailyMixes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getDateKey(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getIsoWeekKey(now = new Date()): string {
  const target = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  const dayNum = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((target.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${target.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function getMonthKey(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function parseDateKeyToUtcDay(dateKey: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? Math.floor(ms / 86_400_000) : null;
}

function parseTimestampMs(raw: string | number | undefined | null): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw < 1e12 ? raw * 1000 : raw;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n < 1e12 ? n * 1000 : n;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function isAllowedCandidate(track: Track): boolean {
  if (!track?.id) return false;
  if (isDontRecommendTrack(track.id)) return false;
  if (isDontRecommendArtist(track.artist)) return false;
  return true;
}

function seededUnitNoise(str: string, salt: number): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000) / 1000;
}

function formatMixRuntime(totalDurationSecs: number): string {
  if (!Number.isFinite(totalDurationSecs) || totalDurationSecs <= 0) return "";
  const totalMins = Math.max(1, Math.floor(totalDurationSecs / 60));
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  return `${mins}m`;
}

function extractPrimaryArtistName(artistRaw: string | undefined | null): string {
  const parts = splitArtistString(artistRaw);
  if (parts.length > 0) return parts[0].trim();
  return (artistRaw ?? "").trim();
}

function getPrimaryArtistCanonicalKeys(track: Pick<Track, "artist" | "artistId">): string[] {
  const raw = (track.artist || "").trim();
  const primary = extractPrimaryArtistName(raw);
  if (!primary) return [];
  const isSingleArtist = primary.toLowerCase() === raw.toLowerCase();
  const keys = resolveCanonicalArtistKeys(primary, isSingleArtist ? track.artistId : undefined);
  if (keys.length > 0) return keys;
  return [primary.toLowerCase()];
}

function getPrimaryArtistCanonicalKey(artistName: string, artistId?: string): string {
  const primary = extractPrimaryArtistName(artistName);
  if (!primary) return "";
  const isSingle = primary.toLowerCase() === artistName.trim().toLowerCase();
  const keys = resolveCanonicalArtistKeys(primary, isSingle ? artistId : undefined);
  // Prefer a non-id, non-name: canonical key so translated forms unify cleanly
  const semantic = keys.find((k) => !k.startsWith("id:") && !k.startsWith("name:"));
  return semantic ?? keys[0] ?? primary.toLowerCase();
}

function trackMatchesArtistKeys(track: Track, targetKeys: Set<string>): boolean {
  if (targetKeys.size === 0) return false;
  const trackKeys = getPrimaryArtistCanonicalKeys(track);
  for (const k of trackKeys) {
    if (targetKeys.has(k)) return true;
  }
  // Also check featured/collab credits
  const allParts = splitArtistString(track.artist);
  if (allParts.length > 1) {
    for (let i = 1; i < allParts.length; i++) {
      const partKeys = resolveCanonicalArtistKeys(allParts[i]);
      for (const k of partKeys) {
        if (targetKeys.has(k)) return true;
      }
    }
  }
  return false;
}

function slugify(str: string): string {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "cut";
}

// ============================================================================
// Dynamic Library-Adaptive Cut Sizing
// ============================================================================

const FOCUSED_CUT_KINDS = new Set<DailyMixKind>(["artist_cut", "album_cut", "wildcard"]);

export function computeAdaptiveMixTargetSize(
  totalPoolSize: number,
  matchingPoolSize: number,
  kind: DailyMixKind
): number {
  const safeMatching = Math.max(0, Math.floor(matchingPoolSize));
  if (safeMatching === 0) return 0;
  const total = Math.max(0, Math.floor(totalPoolSize));

  let target: number;
  if (total < 150) {
    target = MIX_TARGET_SIZE;
  } else if (total < 800) {
    const ratio = (total - 150) / (800 - 150);
    if (FOCUSED_CUT_KINDS.has(kind)) {
      target = Math.round(40 + ratio * 10); // 40..50
    } else if (kind === "monthly_discovery" || kind === "monthly_comfort") {
      target = Math.min(55, Math.round(45 + ratio * 10)); // 45..55
    } else {
      target = Math.round(40 + ratio * 15); // 40..55
    }
  } else if (total < 3000) {
    const ratio = (total - 800) / (3000 - 800);
    if (FOCUSED_CUT_KINDS.has(kind)) {
      target = Math.round(60 + ratio * 14); // 60..74
    } else if (kind === "monthly_discovery" || kind === "monthly_comfort") {
      target = Math.min(85, Math.round(68 + ratio * 17)); // 68..85
    } else {
      target = Math.round(60 + ratio * 25); // 60..85
    }
  } else {
    const ratio = Math.min(1, (total - 3000) / 7000);
    if (FOCUSED_CUT_KINDS.has(kind)) {
      target = Math.round(45 + ratio * 30); // 45..75
    } else if (kind === "monthly_discovery" || kind === "monthly_comfort") {
      target = Math.round(95 + ratio * 30); // 95..125
    } else if (kind === "weekly_discovery" || kind === "weekly_comfort") {
      target = Math.round(85 + ratio * 30); // 85..115
    } else {
      target = Math.round(75 + ratio * 45); // 75..120
    }
  }

  return Math.min(safeMatching, target);
}

// ============================================================================
// 7-Day Rolling Anti-Repeat Exposure Memory
// ============================================================================

type ExposureLog = Record<string, string[]>;

function loadExposureLog(): ExposureLog {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(DAILY_CUTS_EXPOSURE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: ExposureLog = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        out[k] = v.filter((id): id is string => typeof id === "string" && id.length > 0);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveExposureLog(log: ExposureLog): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(DAILY_CUTS_EXPOSURE_KEY, JSON.stringify(log));
  } catch {
    // ignore quota errors
  }
}

function buildExposurePenaltyMap(dateKey: string, salt: number): Map<string, number> {
  const penalties = new Map<string, number>();
  const todayDay = parseDateKeyToUtcDay(dateKey);
  if (todayDay === null) return penalties;

  const log = loadExposureLog();
  for (const [entryDate, ids] of Object.entries(log)) {
    const entryDay = parseDateKeyToUtcDay(entryDate);
    if (entryDay === null) continue;
    const daysAgo = todayDay - entryDay;
    let penalty = 0;
    if (daysAgo === 0 && salt > 0) {
      // Refreshing on the same day rotates away from tracks just shown
      penalty = -28;
    } else if (daysAgo >= 1 && daysAgo <= EXPOSURE_RETENTION_DAYS) {
      // -28 yesterday -> -24 (2d) -> ... -> -4 (7d ago)
      penalty = -(32 - daysAgo * 4);
    } else {
      continue;
    }
    for (const id of ids) {
      const prev = penalties.get(id) ?? 0;
      if (penalty < prev) {
        penalties.set(id, penalty);
      }
    }
  }
  return penalties;
}

function recordExposureForDate(dateKey: string, mixes: DailyMixCardData[]): void {
  const todayDay = parseDateKeyToUtcDay(dateKey);
  if (todayDay === null) return;
  const log = loadExposureLog();
  const pruned: ExposureLog = {};
  for (const [entryDate, ids] of Object.entries(log)) {
    const entryDay = parseDateKeyToUtcDay(entryDate);
    if (entryDay !== null && todayDay - entryDay >= 0 && todayDay - entryDay <= EXPOSURE_RETENTION_DAYS) {
      pruned[entryDate] = ids;
    }
  }
  const todaySet = new Set<string>(pruned[dateKey] ?? []);
  for (const m of mixes) {
    for (const id of m.trackIds) {
      todaySet.add(id);
    }
  }
  pruned[dateKey] = Array.from(todaySet);
  saveExposureLog(pruned);
}

// ============================================================================
// Per-Mix Preferences: Tune, Pin, Hide
// ============================================================================

function loadAllTunes(): Record<string, DailyMixTune> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(DAILY_CUTS_TUNES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, DailyMixTune>;
  } catch {
    return {};
  }
}

function saveAllTunes(tunes: Record<string, DailyMixTune>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(DAILY_CUTS_TUNES_KEY, JSON.stringify(tunes));
  } catch {
    // ignore
  }
}

export function getDailyMixTune(mixId: string): DailyMixTune {
  const all = loadAllTunes();
  const found = all[mixId];
  if (!found) return { ...DEFAULT_TUNE };
  return {
    discovery: found.discovery === "familiar" || found.discovery === "fresh" ? found.discovery : "balanced",
    energy: found.energy === "chill" || found.energy === "hype" ? found.energy : "auto",
  };
}

function loadStringArrayKey(key: string): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
  } catch {
    return [];
  }
}

function saveStringArrayKey(key: string, values: string[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(key, JSON.stringify(values));
  } catch {
    // ignore
  }
}

export function getPinnedDailyMixIds(): string[] {
  return loadStringArrayKey(DAILY_CUTS_PINNED_KEY);
}

export function getHiddenDailyMixIds(): string[] {
  return loadStringArrayKey(DAILY_CUTS_HIDDEN_KEY);
}

function applyPrefsAndPinSort(mixes: DailyMixCardData[]): DailyMixCardData[] {
  const pinnedSet = new Set(getPinnedDailyMixIds());
  const allTunes = loadAllTunes();
  const annotated = mixes.map((m) => ({
    ...m,
    pinned: pinnedSet.has(m.id),
    tune: allTunes[m.id] ?? m.tune,
  }));
  // Stable partition: pinned first, then unpinned
  const pinned = annotated.filter((m) => m.pinned);
  const unpinned = annotated.filter((m) => !m.pinned);
  return [...pinned, ...unpinned];
}

export function togglePinDailyMix(mixId: string): string[] {
  const current = new Set(getPinnedDailyMixIds());
  if (current.has(mixId)) {
    current.delete(mixId);
  } else {
    current.add(mixId);
  }
  const nextIds = Array.from(current);
  saveStringArrayKey(DAILY_CUTS_PINNED_KEY, nextIds);

  if (cachedMixes) {
    cachedMixes = applyPrefsAndPinSort(cachedMixes);
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.setItem(DAILY_MIXES_V3_STORAGE_KEY, JSON.stringify(cachedMixes));
      } catch {
        // ignore
      }
    }
  }
  if (cachedWeeklyMonthly) {
    cachedWeeklyMonthly = {
      ...cachedWeeklyMonthly,
      weekly: applyPrefsAndPinSort(cachedWeeklyMonthly.weekly),
      monthly: applyPrefsAndPinSort(cachedWeeklyMonthly.monthly),
    };
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.setItem(WEEKLY_MONTHLY_MIXES_STORAGE_KEY, JSON.stringify(cachedWeeklyMonthly));
      } catch {
        // ignore
      }
    }
  }

  emitMixesChanged();
  return nextIds;
}

export function hideDailyMix(mixId: string): string[] {
  const current = new Set(getHiddenDailyMixIds());
  current.add(mixId);
  const nextIds = Array.from(current);
  saveStringArrayKey(DAILY_CUTS_HIDDEN_KEY, nextIds);
  emitMixesChanged();
  return nextIds;
}

export function restoreHiddenDailyMixes(): string[] {
  saveStringArrayKey(DAILY_CUTS_HIDDEN_KEY, []);
  emitMixesChanged();
  return [];
}

// ============================================================================
// Scoring Helpers (Skip Memory, Exposure, Tune, AudioMuse-AI Sonic Weaving)
// ============================================================================

function computeTuneModifier(track: Track, tune?: DailyMixTune): number {
  if (!tune) return 0;
  let delta = 0;
  const plays = track.plays ?? 0;

  if (tune.discovery === "familiar") {
    delta += (track.starred ? 20 : 0) + Math.min(26, plays * 3.5);
    if (plays === 0 && !track.starred) delta -= 22;
  } else if (tune.discovery === "fresh") {
    if (plays === 0) delta += 28;
    else if (plays <= 2) delta += 14;
    else delta -= Math.min(26, plays * 2.5);
  }

  if (tune.energy === "chill") {
    const energy = estimateTrackEnergy(track);
    delta += Math.max(-28, 24 - Math.abs(energy - 30) * 0.85);
    if (track.bpm && track.bpm > 0) {
      if (track.bpm <= 105) delta += 10;
      else if (track.bpm >= 130) delta -= 12;
    }
  } else if (tune.energy === "hype") {
    const energy = estimateTrackEnergy(track);
    delta += Math.max(-28, 24 - Math.abs(energy - 84) * 0.85);
    if (track.bpm && track.bpm > 0) {
      if (track.bpm >= 122) delta += 10;
      else if (track.bpm <= 95) delta -= 12;
    }
  }

  return delta;
}

function scoreTrackWithMemories(
  track: Track,
  baseScore: number,
  seedNoise: number,
  exposurePenalties?: Map<string, number>,
  tune?: DailyMixTune
): number {
  const skip = computePersistentSkipPenalty(track);
  const exposure = exposurePenalties?.get(track.id) ?? 0;
  const tuneDelta = computeTuneModifier(track, tune);
  return baseScore + skip.total * 1.4 + exposure + tuneDelta + seedNoise;
}

function collectSonicMatchIds(seedTracks: readonly Track[], allowedIds: Set<string>): Set<string> {
  const matched = new Set<string>();
  const seedLimit = Math.min(seedTracks.length, 10);
  for (let i = 0; i < seedLimit; i++) {
    const matches = getCachedSonicMatches(seedTracks[i].id);
    for (const m of matches) {
      if (allowedIds.has(m.id)) {
        matched.add(m.id);
      }
    }
  }
  return matched;
}

function extractTrackGenreKeys(track: Track): string[] {
  const out: string[] = [];
  if (track.genre) {
    const g = track.genre.trim().toLowerCase();
    if (g) out.push(g);
  }
  if (Array.isArray(track.genres)) {
    for (const raw of track.genres) {
      const g = raw.trim().toLowerCase();
      if (g && !out.includes(g)) out.push(g);
    }
  }
  return out;
}

// ============================================================================
// Harmonic Flow Sequencer (with Canonical Translated Artist Cooldown)
// ============================================================================

/**
 * Sequences a pool of candidate tracks using Gamify Harmonic Flow:
 * - Minimizes BPM jumps & favors compatible Camelot keys
 * - Enforces a minimum 3-track canonical primary-artist cooldown
 *   (normalizing collabs and translated/romanized names like 初音ミク <-> Hatsune Miku)
 */
export function sequenceMixWithFlow(
  candidates: Track[],
  limit = MIX_TARGET_SIZE
): Track[] {
  if (limit <= 0) return [];
  if (candidates.length <= 1) return candidates.slice(0, limit);

  const canonicalKeyCache = new Map<string, string[]>();
  const getKeys = (t: Track): string[] => {
    let cached = canonicalKeyCache.get(t.id);
    if (!cached) {
      cached = getPrimaryArtistCanonicalKeys(t);
      canonicalKeyCache.set(t.id, cached);
    }
    return cached;
  };

  const remaining = [...candidates];
  const result: Track[] = [remaining.shift()!];

  while (result.length < limit && remaining.length > 0) {
    const prev = result[result.length - 1];
    const prevKey = inferCamelotKey(prev);
    const prevBpm = prev.bpm && prev.bpm > 0 ? prev.bpm : null;
    const prevEnergy = estimateTrackEnergy(prev);

    const recentArtistKeys = new Set<string>();
    const recentSlice = result.slice(-ARTIST_COOLDOWN);
    for (const rt of recentSlice) {
      for (const k of getKeys(rt)) {
        recentArtistKeys.add(k);
      }
    }

    let bestIdx = 0;
    let bestScore = -Infinity;
    const windowSize = Math.min(remaining.length, 32);

    for (let i = 0; i < windowSize; i++) {
      const cand = remaining[i];
      const candKeys = getKeys(cand);
      let score = -i * 0.4; // gently preserve priority ranking

      let hitsCooldown = false;
      for (const k of candKeys) {
        if (recentArtistKeys.has(k)) {
          hitsCooldown = true;
          break;
        }
      }
      if (hitsCooldown) {
        score -= 60;
      }

      const candKey = inferCamelotKey(cand);
      const compat = camelotCompatibility(prevKey, candKey);
      if (compat === "exact") score += 14;
      else if (compat === "adjacent" || compat === "relative") score += 10;

      if (prevBpm && cand.bpm && cand.bpm > 0) {
        const bpmDiff = Math.abs(cand.bpm - prevBpm);
        score += Math.max(-16, 12 - bpmDiff * 0.6);
      }

      const energyDiff = Math.abs(estimateTrackEnergy(cand) - prevEnergy);
      score += Math.max(-12, 8 - energyDiff * 0.35);

      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    result.push(remaining.splice(bestIdx, 1)[0]);
  }

  return result;
}

// ============================================================================
// Mix Metadata Builder
// ============================================================================

interface BuildMixMetaExtra {
  timeBucket?: string;
  contextBadge?: string;
  seedArtist?: string;
  seedAlbumId?: string;
  cadence?: "daily" | "weekly" | "monthly" | "contextual";
  tune?: DailyMixTune;
}

function buildMixMeta(
  id: string,
  kind: DailyMixKind,
  title: string,
  subtitle: string,
  tagPrefix: string,
  accentGradient: string,
  tracks: Track[],
  generatedDate: string,
  extra?: string | BuildMixMetaExtra
): DailyMixCardData {
  const covers: string[] = [];
  const seenCovers = new Set<string>();
  let bpmSum = 0;
  let bpmCount = 0;
  let energySum = 0;
  let durationSum = 0;

  for (const t of tracks) {
    if (t.coverArtUrl && !seenCovers.has(t.coverArtUrl) && covers.length < 4) {
      seenCovers.add(t.coverArtUrl);
      covers.push(t.coverArtUrl);
    }
    if (typeof t.bpm === "number" && Number.isFinite(t.bpm) && t.bpm > 0) {
      bpmSum += t.bpm;
      bpmCount++;
    }
    if (typeof t.durationSecs === "number" && Number.isFinite(t.durationSecs) && t.durationSecs > 0) {
      durationSum += t.durationSecs;
    }
    energySum += estimateTrackEnergy(t);
  }

  const avgBpm = bpmCount > 0 ? Math.round(bpmSum / bpmCount) : null;
  const avgEnergy = tracks.length > 0 ? Math.round(energySum / tracks.length) : 55;
  const totalDurationSecs = Math.round(durationSum);
  const bpmPart = avgBpm ? `~${avgBpm} BPM · ` : "";
  const runtimeStr = formatMixRuntime(totalDurationSecs);
  const runtimePart = runtimeStr ? ` · ${runtimeStr}` : "";
  const vibeTag = `${tagPrefix} · ${bpmPart}${tracks.length} tracks${runtimePart}`;

  const extraObj: BuildMixMetaExtra =
    typeof extra === "string" ? { timeBucket: extra } : (extra ?? {});

  return {
    id,
    kind,
    title,
    subtitle,
    vibeTag,
    accentGradient,
    coverUrls: covers,
    trackIds: tracks.map((t) => t.id),
    avgBpm,
    avgEnergy,
    generatedDate,
    totalDurationSecs,
    timeBucket: extraObj.timeBucket,
    contextBadge: extraObj.contextBadge,
    seedArtist: extraObj.seedArtist,
    seedAlbumId: extraObj.seedAlbumId,
    cadence: extraObj.cadence,
    tune: extraObj.tune,
  };
}

// ============================================================================
// Pool Deduplication & Budget Helper
// ============================================================================

function selectAvailablePool(
  fullPool: Track[],
  usedTrackIds?: Set<string>,
  minDesired = 8
): Track[] {
  if (!usedTrackIds || usedTrackIds.size === 0) return fullPool;
  const unused = fullPool.filter((t) => !usedTrackIds.has(t.id));
  // Strictly enforce zero overlap for libraries with >= 60 tracks.
  // Only relax gracefully on tiny libraries (< 60 tracks).
  if (fullPool.length >= 60 || unused.length >= Math.min(minDesired, fullPool.length)) {
    return unused;
  }
  return fullPool;
}

function markUsed(tracks: readonly Track[], usedTrackIds?: Set<string>): void {
  if (!usedTrackIds) return;
  for (const t of tracks) {
    usedTrackIds.add(t.id);
  }
}

function computeCutLimit(
  totalPoolSize: number,
  matchingPoolSize: number,
  kind: DailyMixKind,
  remainingCuts?: number,
  remainingUnusedPool?: number
): number {
  const adaptive = computeAdaptiveMixTargetSize(totalPoolSize, matchingPoolSize, kind);
  if (
    totalPoolSize >= 60 &&
    typeof remainingCuts === "number" &&
    remainingCuts > 1 &&
    typeof remainingUnusedPool === "number"
  ) {
    // Prevent early cuts from starving later cuts on medium-small libraries (e.g. 180 tracks / 9 cuts)
    const fairShare = Math.max(8, Math.floor(remainingUnusedPool / remainingCuts));
    return Math.min(adaptive, fairShare);
  }
  return adaptive;
}

// ============================================================================
// Core Anchor Builders (Right Now, Daily Discovery, Familiar Comfort)
// ============================================================================

interface CutBuildContext {
  fullPool: Track[];
  now: Date;
  dateKey: string;
  salt: number;
  history: readonly PlayHistoryEvent[];
  prior: FlowBehaviorPrior;
  exposurePenalties: Map<string, number>;
  usedTrackIds?: Set<string>;
  remainingCuts?: number;
  tune?: DailyMixTune;
}

function buildRightNowMix(ctx: CutBuildContext): DailyMixCardData {
  const available = selectAvailablePool(ctx.fullPool, ctx.usedTrackIds);
  const bucket = getTimeOfDayBucket(ctx.now);
  const bucketLabel = getTimeOfDayBucketLabel(bucket);
  const circadianPts = getCircadianPresetPoints(ctx.now);
  const circadianEnergy = Math.round((circadianPts[0] + circadianPts[1]) / 2);

  const targetEnergy =
    ctx.prior.targetEnergy !== null && ctx.prior.confidence > 0
      ? Math.round(
          circadianEnergy * (1 - ctx.prior.confidence * 0.45) +
            ctx.prior.targetEnergy * (ctx.prior.confidence * 0.45)
        )
      : circadianEnergy;

  const limit = computeCutLimit(
    ctx.fullPool.length,
    available.length,
    "right_now",
    ctx.remainingCuts,
    available.length
  );

  const tune = ctx.tune ?? getDailyMixTune("daily-right-now");

  const scored = available
    .map((t) => {
      const energyDiff = Math.abs(estimateTrackEnergy(t) - targetEnergy);
      let base = 50 - energyDiff * 0.9 + (t.starred ? 6 : 0);

      // Hourly & weekday/weekend genre behavior prior
      let bestGenreBonus = 0;
      for (const g of extractTrackGenreKeys(t)) {
        const bonus = ctx.prior.preferredGenres[g];
        if (typeof bonus === "number" && bonus > bestGenreBonus) {
          bestGenreBonus = bonus;
        }
      }
      base += bestGenreBonus * 1.4;

      const noise = seededUnitNoise(`right_now:${t.id}:${ctx.dateKey}`, ctx.salt) * 14;
      return {
        t,
        score: scoreTrackWithMemories(t, base, noise, ctx.exposurePenalties, tune),
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(limit * 2, 40))
    .map((x) => x.t);

  const sequenced = sequenceMixWithFlow(scored, limit);
  markUsed(sequenced, ctx.usedTrackIds);

  return buildMixMeta(
    "daily-right-now",
    "right_now",
    `Right Now · ${bucketLabel}`,
    `Tuned to your ${bucketLabel.toLowerCase()} energy profile (~${targetEnergy}% energy)`,
    bucketLabel,
    "from-orange-500/35 via-amber-500/20 to-[#11121d]",
    sequenced,
    ctx.dateKey,
    { timeBucket: bucket, cadence: "daily", tune }
  );
}

function buildDailyDiscoveryMix(
  ctx: CutBuildContext,
  override?: {
    id: string;
    kind: DailyMixKind;
    title: string;
    subtitle: string;
    tagPrefix: string;
    seedKey: string;
    cadence: "daily" | "weekly" | "monthly";
    gradient: string;
  }
): DailyMixCardData {
  const id = override?.id ?? "daily-discovery";
  const kind = override?.kind ?? "daily_discovery";
  const seedKey = override?.seedKey ?? ctx.dateKey;
  const available = selectAvailablePool(ctx.fullPool, ctx.usedTrackIds);
  const availableIds = new Set(available.map((t) => t.id));

  const nowMs = ctx.now.getTime();
  const recent72h = new Set(
    ctx.history
      .filter((ev) => nowMs - ev.playedAt < 72 * 3600 * 1000)
      .map((ev) => ev.trackId)
  );

  const limit = computeCutLimit(
    ctx.fullPool.length,
    available.length,
    kind,
    ctx.remainingCuts,
    available.length
  );

  const unplayedSet = new Set(buildUnplayedGems(available, Math.max(limit * 3, 75)).map((t) => t.id));

  // AudioMuse-AI sonic weaving seeded from recently loved / top tracks
  const tasteSeeds = [...ctx.fullPool]
    .filter((t) => t.starred || (t.plays ?? 0) >= 3)
    .sort((a, b) => ((b.starred ? 20 : 0) + (b.plays ?? 0)) - ((a.starred ? 20 : 0) + (a.plays ?? 0)))
    .slice(0, 10);
  const sonicMatchIds = collectSonicMatchIds(tasteSeeds, availableIds);

  const tune = ctx.tune ?? getDailyMixTune(id);

  const scored = available
    .map((t) => {
      const plays = t.plays ?? 0;
      let base = plays === 0 ? 42 : plays <= 2 ? 32 : Math.max(0, 18 - plays * 2);
      if (unplayedSet.has(t.id)) base += 18;
      if (sonicMatchIds.has(t.id)) base += 22;
      if (recent72h.has(t.id)) base -= 35;
      const noise = seededUnitNoise(`${id}:${t.id}:${seedKey}`, ctx.salt) * 18;
      return {
        t,
        score: scoreTrackWithMemories(t, base, noise, ctx.exposurePenalties, tune),
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(limit * 2, 40))
    .map((x) => x.t);

  const sequenced = sequenceMixWithFlow(scored, limit);
  markUsed(sequenced, ctx.usedTrackIds);

  return buildMixMeta(
    id,
    kind,
    override?.title ?? "Daily Discovery",
    override?.subtitle ?? "Fresh unheard gems & sonic matches tailored to your taste",
    override?.tagPrefix ?? "Fresh Cuts",
    override?.gradient ?? "from-emerald-500/35 via-cyan-500/20 to-[#11121d]",
    sequenced,
    seedKey,
    { cadence: override?.cadence ?? "daily", tune }
  );
}

function buildFamiliarComfortMix(
  ctx: CutBuildContext,
  override?: {
    id: string;
    kind: DailyMixKind;
    title: string;
    subtitle: string;
    tagPrefix: string;
    seedKey: string;
    cadence: "daily" | "weekly" | "monthly";
    gradient: string;
  }
): DailyMixCardData {
  const id = override?.id ?? "daily-familiar";
  const kind = override?.kind ?? "familiar_comfort";
  const seedKey = override?.seedKey ?? ctx.dateKey;
  const available = selectAvailablePool(ctx.fullPool, ctx.usedTrackIds);
  const limit = computeCutLimit(
    ctx.fullPool.length,
    available.length,
    kind,
    ctx.remainingCuts,
    available.length
  );

  const tune = ctx.tune ?? getDailyMixTune(id);

  const scored = available
    .map((t) => {
      const plays = t.plays ?? 0;
      const skip = computePersistentSkipPenalty(t);
      const zeroSkipBonus = skip.total === 0 && (t.starred || plays >= 2) ? 10 : 0;
      const base = (t.starred ? 35 : 0) + Math.min(45, plays * 3.5) + zeroSkipBonus;
      const noise = seededUnitNoise(`${id}:${t.id}:${seedKey}`, ctx.salt) * 12;
      return {
        t,
        score: scoreTrackWithMemories(t, base, noise, ctx.exposurePenalties, tune),
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(limit * 2, 40))
    .map((x) => x.t);

  const sequenced = sequenceMixWithFlow(scored, limit);
  markUsed(sequenced, ctx.usedTrackIds);

  return buildMixMeta(
    id,
    kind,
    override?.title ?? "Familiar Comfort",
    override?.subtitle ?? "Your loved favorites & reliable go-to tracks in smooth flow",
    override?.tagPrefix ?? "Favorites",
    override?.gradient ?? "from-rose-500/35 via-violet-600/20 to-[#11121d]",
    sequenced,
    seedKey,
    { cadence: override?.cadence ?? "daily", tune }
  );
}

// ============================================================================
// Behavior-Driven Artist Cut & Album Cut Builders
// ============================================================================

interface CanonicalArtistGroup {
  canonicalKey: string;
  allKeys: Set<string>;
  displayName: string;
  tracks: Track[];
  weight: number;
}

function rankCanonicalArtists(
  pool: Track[],
  history: readonly PlayHistoryEvent[]
): CanonicalArtistGroup[] {
  const recentArtistBoost = new Map<string, number>();
  for (const ev of history) {
    const key = getPrimaryArtistCanonicalKey(ev.artist || "");
    if (!key) continue;
    recentArtistBoost.set(key, (recentArtistBoost.get(key) ?? 0) + 3);
  }

  const groups = new Map<string, CanonicalArtistGroup>();
  for (const t of pool) {
    const primary = extractPrimaryArtistName(t.artist);
    if (!primary) continue;
    const keys = getPrimaryArtistCanonicalKeys(t);
    const canonicalKey = getPrimaryArtistCanonicalKey(t.artist, t.artistId);
    if (!canonicalKey) continue;

    let g = groups.get(canonicalKey);
    if (!g) {
      g = {
        canonicalKey,
        allKeys: new Set(keys),
        displayName: primary,
        tracks: [],
        weight: recentArtistBoost.get(canonicalKey) ?? 0,
      };
      groups.set(canonicalKey, g);
    } else {
      for (const k of keys) g.allKeys.add(k);
    }
    g.tracks.push(t);
    g.weight += 1 + (t.plays ?? 0) * 2 + (t.starred ? 5 : 0);
  }

  return Array.from(groups.values())
    .filter((g) => g.tracks.length >= 2)
    .sort((a, b) => b.weight - a.weight || a.displayName.localeCompare(b.displayName));
}

function buildArtistCutForGroup(
  group: CanonicalArtistGroup,
  available: Track[],
  limit: number,
  options: {
    id: string;
    title: string;
    subtitle: string;
    dateKey: string;
    salt: number;
    exposurePenalties?: Map<string, number>;
    tune?: DailyMixTune;
    cadence: "daily" | "contextual";
    contextBadge?: string;
  }
): DailyMixCardData | null {
  const artistTracks = available.filter((t) => trackMatchesArtistKeys(t, group.allKeys));
  if (artistTracks.length === 0) return null;

  const companions = available.filter((t) => !trackMatchesArtistKeys(t, group.allKeys));
  const artistQuota = Math.min(
    artistTracks.length,
    Math.max(2, Math.round(limit * 0.4))
  );
  const companionQuota = Math.max(0, limit - artistQuota);

  // Compute artist sonic profile for companion matching
  const centroid = computeAlbumCentroid(artistTracks);
  const genreSet = new Set(centroid.genres);
  const moodSet = new Set(centroid.moods);
  const companionIds = new Set(companions.map((t) => t.id));
  const sonicMatchIds = collectSonicMatchIds(artistTracks, companionIds);
  const anchorKeys = artistTracks.slice(0, 5).map((t) => inferCamelotKey(t));

  const scoredArtist = artistTracks
    .map((t) => {
      const base = 30 + (t.starred ? 14 : 0) + Math.min(20, (t.plays ?? 0) * 2);
      const noise = seededUnitNoise(`artist-own:${options.id}:${t.id}:${options.dateKey}`, options.salt) * 14;
      return {
        t,
        score: scoreTrackWithMemories(t, base, noise, options.exposurePenalties, options.tune),
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, artistQuota)
    .map((x) => x.t);

  const scoredCompanions = companions
    .map((t) => {
      let base = 20;
      if (sonicMatchIds.has(t.id)) base += 30;
      const tGenres = extractTrackGenreKeys(t);
      if (tGenres.some((g) => genreSet.has(g))) base += 18;
      if (t.mood && moodSet.has(t.mood.toLowerCase())) base += 8;
      if (centroid.avgBpm && t.bpm && t.bpm > 0) {
        base += Math.max(0, 14 - Math.abs(t.bpm - centroid.avgBpm) * 0.45);
      }
      base += Math.max(0, 12 - Math.abs(estimateTrackEnergy(t) - centroid.avgEnergy) * 0.35);
      const tKey = inferCamelotKey(t);
      if (
        anchorKeys.some((ak) => {
          const c = camelotCompatibility(ak, tKey);
          return c === "exact" || c === "adjacent" || c === "relative";
        })
      ) {
        base += 6;
      }
      const noise = seededUnitNoise(`artist-comp:${options.id}:${t.id}:${options.dateKey}`, options.salt) * 14;
      return {
        t,
        score: scoreTrackWithMemories(t, base, noise, options.exposurePenalties, options.tune),
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(companionQuota * 2, 24))
    .map((x) => x.t);

  // Interleave artist tracks and companions cleanly before flow sequencing
  const combined: Track[] = [];
  let ai = 0;
  let ci = 0;
  while (combined.length < limit * 2 && (ai < scoredArtist.length || ci < scoredCompanions.length)) {
    if (ai < scoredArtist.length) combined.push(scoredArtist[ai++]);
    if (ci < scoredCompanions.length) combined.push(scoredCompanions[ci++]);
    if (ci < scoredCompanions.length) combined.push(scoredCompanions[ci++]);
  }

  const sequenced = sequenceMixWithFlow(combined, Math.min(limit, artistTracks.length + companions.length));
  if (sequenced.length === 0) return null;

  return buildMixMeta(
    options.id,
    "artist_cut",
    options.title,
    options.subtitle,
    group.displayName,
    "from-fuchsia-600/35 via-violet-600/20 to-[#11121d]",
    sequenced,
    options.dateKey,
    {
      seedArtist: group.displayName,
      cadence: options.cadence,
      contextBadge: options.contextBadge,
      tune: options.tune,
    }
  );
}

function buildBehaviorArtistCut(ctx: CutBuildContext): DailyMixCardData | null {
  const available = selectAvailablePool(ctx.fullPool, ctx.usedTrackIds);
  if (available.length < 4) return null;

  const ranked = rankCanonicalArtists(available, ctx.history).slice(0, 12);
  if (ranked.length === 0) return null;

  const pickIdx = Math.floor(
    seededUnitNoise(`artist-cut-pick:${ctx.dateKey}`, ctx.salt) * ranked.length
  );
  const selected = ranked[pickIdx] ?? ranked[0];
  const limit = computeCutLimit(
    ctx.fullPool.length,
    available.length,
    "artist_cut",
    ctx.remainingCuts,
    available.length
  );
  const tune = ctx.tune ?? getDailyMixTune("daily-artist-cut");

  const mix = buildArtistCutForGroup(selected, available, limit, {
    id: "daily-artist-cut",
    title: `${selected.displayName} & Friends`,
    subtitle: `Because you listen to ${selected.displayName} · blended with harmonic companions`,
    dateKey: ctx.dateKey,
    salt: ctx.salt,
    exposurePenalties: ctx.exposurePenalties,
    tune,
    cadence: "daily",
  });

  if (mix) {
    const idSet = new Set(mix.trackIds);
    markUsed(
      available.filter((t) => idSet.has(t.id)),
      ctx.usedTrackIds
    );
  }
  return mix;
}

interface AlbumGroup {
  id: string;
  name: string;
  artist: string;
  tracks: Track[];
  weight: number;
}

function rankBehaviorAlbums(
  pool: Track[],
  history: readonly PlayHistoryEvent[]
): AlbumGroup[] {
  const recentAlbumBoost = new Map<string, number>();
  for (const ev of history) {
    const key = (ev.album || "").trim().toLowerCase();
    if (!key) continue;
    recentAlbumBoost.set(key, (recentAlbumBoost.get(key) ?? 0) + 3);
  }

  const groups = new Map<string, AlbumGroup>();
  for (const t of pool) {
    const albumName = (t.album || "").trim();
    if (!albumName) continue;
    const key = t.albumId ? `id:${t.albumId}` : `name:${albumName.toLowerCase()}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        id: t.albumId ?? albumName.toLowerCase(),
        name: albumName,
        artist: extractPrimaryArtistName(t.albumArtist || t.artist) || "Various Artists",
        tracks: [],
        weight: recentAlbumBoost.get(albumName.toLowerCase()) ?? 0,
      };
      groups.set(key, g);
    }
    g.tracks.push(t);
    g.weight += 0.5 + (t.plays ?? 0) * 2 + (t.starred ? 5 : 0);
  }

  return Array.from(groups.values())
    .filter((g) => g.tracks.length >= 3)
    .sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name));
}

function buildAlbumCutFromGroup(
  album: { id: string; name: string; artist: string },
  albumTracks: Track[],
  available: Track[],
  limit: number,
  options: {
    id: string;
    title: string;
    subtitle: string;
    dateKey: string;
    salt: number;
    exposurePenalties?: Map<string, number>;
    tune?: DailyMixTune;
    cadence: "daily" | "contextual";
    contextBadge?: string;
  }
): DailyMixCardData | null {
  if (albumTracks.length === 0) return null;
  const albumTrackIds = new Set(albumTracks.map((t) => t.id));
  const companions = available.filter((t) => !albumTrackIds.has(t.id));

  const centroid = computeAlbumCentroid(albumTracks);
  const genreSet = new Set(centroid.genres);
  const moodSet = new Set(centroid.moods);
  const companionIds = new Set(companions.map((t) => t.id));
  const sonicMatchIds = collectSonicMatchIds(albumTracks, companionIds);

  // 4-6 anchor tracks from the album (bounded by album size & cut limit)
  const anchorQuota = Math.min(
    6,
    albumTracks.length,
    Math.max(Math.min(4, albumTracks.length), Math.round(limit * 0.25))
  );
  const companionQuota = Math.max(0, limit - anchorQuota);

  const selectedAnchors = [...albumTracks]
    .map((t) => {
      const base = 30 + (t.starred ? 14 : 0) + Math.min(20, (t.plays ?? 0) * 2);
      const noise = seededUnitNoise(`album-anchor:${options.id}:${t.id}:${options.dateKey}`, options.salt) * 10;
      return {
        t,
        score: scoreTrackWithMemories(t, base, noise, options.exposurePenalties, options.tune),
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, anchorQuota)
    .map((x) => x.t);

  const selectedCompanions = companions
    .map((t) => {
      let base = 18;
      if (sonicMatchIds.has(t.id)) base += 28;
      const tGenres = extractTrackGenreKeys(t);
      if (tGenres.some((g) => genreSet.has(g))) base += 18;
      if (t.mood && moodSet.has(t.mood.toLowerCase())) base += 8;
      if (centroid.avgBpm && t.bpm && t.bpm > 0) {
        base += Math.max(0, 14 - Math.abs(t.bpm - centroid.avgBpm) * 0.45);
      }
      base += Math.max(0, 14 - Math.abs(estimateTrackEnergy(t) - centroid.avgEnergy) * 0.4);
      if (centroid.avgYear && t.year && t.year > 1900) {
        base += Math.max(0, 8 - Math.abs(t.year - centroid.avgYear) * 0.6);
      }
      const noise = seededUnitNoise(`album-comp:${options.id}:${t.id}:${options.dateKey}`, options.salt) * 14;
      return {
        t,
        score: scoreTrackWithMemories(t, base, noise, options.exposurePenalties, options.tune),
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(companionQuota * 2, 24))
    .map((x) => x.t);

  // Interleave album anchors and sonic companions
  const combined: Track[] = [];
  let ai = 0;
  let ci = 0;
  while (combined.length < limit * 2 && (ai < selectedAnchors.length || ci < selectedCompanions.length)) {
    if (ai < selectedAnchors.length) combined.push(selectedAnchors[ai++]);
    for (let step = 0; step < 3 && ci < selectedCompanions.length; step++) {
      combined.push(selectedCompanions[ci++]);
    }
  }

  const sequenced = sequenceMixWithFlow(combined, Math.min(limit, selectedAnchors.length + companions.length));
  if (sequenced.length === 0) return null;

  return buildMixMeta(
    options.id,
    "album_cut",
    options.title,
    options.subtitle,
    album.name,
    "from-indigo-500/35 via-purple-600/20 to-[#11121d]",
    sequenced,
    options.dateKey,
    {
      seedAlbumId: album.id,
      cadence: options.cadence,
      contextBadge: options.contextBadge,
      tune: options.tune,
    }
  );
}

function buildBehaviorAlbumCut(ctx: CutBuildContext): DailyMixCardData | null {
  const available = selectAvailablePool(ctx.fullPool, ctx.usedTrackIds);
  if (available.length < 6) return null;

  const ranked = rankBehaviorAlbums(available, ctx.history).slice(0, 12);
  if (ranked.length === 0) return null;

  const pickIdx = Math.floor(
    seededUnitNoise(`album-cut-pick:${ctx.dateKey}`, ctx.salt) * ranked.length
  );
  const selected = ranked[pickIdx] ?? ranked[0];
  const limit = computeCutLimit(
    ctx.fullPool.length,
    available.length,
    "album_cut",
    ctx.remainingCuts,
    available.length
  );
  const tune = ctx.tune ?? getDailyMixTune("daily-album-cut");

  const mix = buildAlbumCutFromGroup(
    { id: selected.id, name: selected.name, artist: selected.artist },
    selected.tracks,
    available,
    limit,
    {
      id: "daily-album-cut",
      title: `Inspired by ${selected.name}`,
      subtitle: `Anchored in ${selected.artist}'s ${selected.name} & sonic companions`,
      dateKey: ctx.dateKey,
      salt: ctx.salt,
      exposurePenalties: ctx.exposurePenalties,
      tune,
      cadence: "daily",
    }
  );

  if (mix) {
    const idSet = new Set(mix.trackIds);
    markUsed(
      available.filter((t) => idSet.has(t.id)),
      ctx.usedTrackIds
    );
  }
  return mix;
}

// ============================================================================
// Sonic / Genre Cluster Cuts (AudioMuse-AI Expanded)
// ============================================================================

function buildGenreClusterMixes(
  ctx: CutBuildContext,
  desiredCount: number
): DailyMixCardData[] {
  const mixes: DailyMixCardData[] = [];
  const usedGenreKeys = new Set<string>();

  for (let idx = 0; idx < desiredCount; idx++) {
    const available = selectAvailablePool(ctx.fullPool, ctx.usedTrackIds);
    if (available.length === 0) break;
    const availableIds = new Set(available.map((t) => t.id));

    const genreCounts = new Map<string, { label: string; tracks: Track[]; weight: number }>();
    for (const t of available) {
      const rawGenre = (t.genre || t.genres?.[0] || "").trim();
      if (!rawGenre) continue;
      const key = rawGenre.toLowerCase();
      if (usedGenreKeys.has(key)) continue;
      const cur = genreCounts.get(key) ?? { label: rawGenre, tracks: [], weight: 0 };
      cur.tracks.push(t);
      cur.weight += 1 + (t.plays ?? 0) * 0.4 + (t.starred ? 2 : 0);
      genreCounts.set(key, cur);
    }

    const topGenre = Array.from(genreCounts.values())
      .filter((g) => g.tracks.length >= 4)
      .sort((a, b) => b.weight - a.weight || a.label.localeCompare(b.label))[0];

    const remainingForThis =
      typeof ctx.remainingCuts === "number"
        ? Math.max(1, ctx.remainingCuts - idx)
        : undefined;

    if (topGenre) {
      usedGenreKeys.add(topGenre.label.toLowerCase());
      const mixId = `daily-cluster-${idx + 1}`;
      const tune = ctx.tune ?? getDailyMixTune(mixId);

      // Expand genre cluster with AudioMuse-AI cached sonic neighbors
      const sonicIds = collectSonicMatchIds(topGenre.tracks.slice(0, 8), availableIds);
      const genreTrackIdSet = new Set(topGenre.tracks.map((t) => t.id));
      const expandedPool = [...topGenre.tracks];
      for (const t of available) {
        if (!genreTrackIdSet.has(t.id) && sonicIds.has(t.id)) {
          expandedPool.push(t);
        }
      }

      const limit = computeCutLimit(
        ctx.fullPool.length,
        expandedPool.length,
        "cluster",
        remainingForThis,
        available.length
      );

      const scored = expandedPool
        .map((t) => {
          const isSonicNeighbor = !genreTrackIdSet.has(t.id);
          const base =
            (isSonicNeighbor ? 22 : 26) +
            (t.starred ? 12 : 0) +
            Math.min(20, (t.plays ?? 0) * 1.5);
          const noise = seededUnitNoise(`cluster:${topGenre.label}:${t.id}:${ctx.dateKey}`, ctx.salt) * 16;
          return {
            t,
            score: scoreTrackWithMemories(t, base, noise, ctx.exposurePenalties, tune),
          };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.max(limit * 2, 40))
        .map((x) => x.t);

      const sequenced = sequenceMixWithFlow(scored, limit);
      if (sequenced.length === 0) continue;
      markUsed(sequenced, ctx.usedTrackIds);

      const seenArtists = new Set<string>();
      const sampleArtists: string[] = [];
      for (const t of sequenced) {
        for (const name of splitArtistString(t.artist)) {
          const key = name.toLowerCase();
          if (!seenArtists.has(key)) {
            seenArtists.add(key);
            sampleArtists.push(name);
            if (sampleArtists.length >= 3) break;
          }
        }
        if (sampleArtists.length >= 3) break;
      }

      mixes.push(
        buildMixMeta(
          mixId,
          "cluster",
          `${topGenre.label} Mix`,
          sampleArtists.length > 0
            ? `Featuring ${sampleArtists.join(", ")}`
            : `Curated ${topGenre.label} flow`,
          topGenre.label,
          CLUSTER_GRADIENTS[idx % CLUSTER_GRADIENTS.length],
          sequenced,
          ctx.dateKey,
          { cadence: "daily", tune }
        )
      );
    }
  }

  // Pad up to desiredCount using energy bands if library has sparse genre tags
  const fallbackBands = [
    { id: "daily-cluster-chill", title: "Chill & Mellow Mix", min: 0, max: 45, tag: "Chill" },
    { id: "daily-cluster-groove", title: "Mid-Tempo Groove Mix", min: 45, max: 72, tag: "Groove" },
    { id: "daily-cluster-high", title: "High-Energy Pulse Mix", min: 72, max: 100, tag: "High Energy" },
  ];
  let fbIdx = 0;
  while (mixes.length < desiredCount && fbIdx < fallbackBands.length) {
    const available = selectAvailablePool(ctx.fullPool, ctx.usedTrackIds);
    if (available.length === 0) break;
    const band = fallbackBands[fbIdx++];
    const matching = available.filter((t) => {
      const e = estimateTrackEnergy(t);
      return e >= band.min && e <= band.max;
    });
    const sourcePool = matching.length >= 3 ? matching : available;
    const limit = computeCutLimit(
      ctx.fullPool.length,
      sourcePool.length,
      "cluster",
      typeof ctx.remainingCuts === "number" ? Math.max(1, ctx.remainingCuts - mixes.length) : undefined,
      available.length
    );
    const tune = ctx.tune ?? getDailyMixTune(band.id);
    const scored = [...sourcePool]
      .map((t) => ({
        t,
        score: scoreTrackWithMemories(
          t,
          25,
          seededUnitNoise(`${band.id}:${t.id}:${ctx.dateKey}`, ctx.salt) * 20,
          ctx.exposurePenalties,
          tune
        ),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(limit * 2, 40))
      .map((x) => x.t);
    const sequenced = sequenceMixWithFlow(scored, limit);
    if (sequenced.length === 0) continue;
    markUsed(sequenced, ctx.usedTrackIds);
    mixes.push(
      buildMixMeta(
        band.id,
        "cluster",
        band.title,
        `Harmonic ${band.tag.toLowerCase()} selection from your library`,
        band.tag,
        CLUSTER_GRADIENTS[mixes.length % CLUSTER_GRADIENTS.length],
        sequenced,
        ctx.dateKey,
        { cadence: "daily", tune }
      )
    );
  }

  return mixes;
}

// ============================================================================
// 2 Rotating Wildcards (Forgotten Favorites, Era Throwback, Deep-Cut Crate, Mood)
// ============================================================================

type WildcardArchetype = "forgotten" | "era" | "deep_cuts" | "mood";

function buildWildcardMixes(
  ctx: CutBuildContext,
  rightNowAvgEnergy: number
): DailyMixCardData[] {
  const archetypes: WildcardArchetype[] = ["forgotten", "era", "deep_cuts", "mood"];
  // Deterministically shuffle archetypes by dateKey + salt so wildcards rotate daily
  const ordered = [...archetypes].sort(
    (a, b) =>
      seededUnitNoise(`wildcard-order:${b}:${ctx.dateKey}`, ctx.salt) -
      seededUnitNoise(`wildcard-order:${a}:${ctx.dateKey}`, ctx.salt)
  );

  const mixes: DailyMixCardData[] = [];
  const nowMs = ctx.now.getTime();
  const SIXTY_DAYS_MS = 60 * 86_400_000;

  for (const kindType of ordered) {
    if (mixes.length >= 2) break;
    const available = selectAvailablePool(ctx.fullPool, ctx.usedTrackIds);
    if (available.length < 4) break;
    const remainingForThis = Math.max(1, 2 - mixes.length);

    if (kindType === "forgotten") {
      const forgotten = available.filter((t) => {
        const isFav = Boolean(t.starred) || (t.plays ?? 0) >= 4;
        if (!isFav) return false;
        const lastMs = parseTimestampMs(t.lastPlayed);
        return lastMs !== null && nowMs - lastMs >= SIXTY_DAYS_MS;
      });
      if (forgotten.length < 4) continue;
      const id = "daily-wildcard-forgotten";
      const tune = ctx.tune ?? getDailyMixTune(id);
      const limit = computeCutLimit(
        ctx.fullPool.length,
        forgotten.length,
        "wildcard",
        remainingForThis,
        available.length
      );
      const scored = forgotten
        .map((t) => {
          const lastMs = parseTimestampMs(t.lastPlayed) ?? nowMs - SIXTY_DAYS_MS;
          const daysDormant = Math.min(365, Math.floor((nowMs - lastMs) / 86_400_000));
          const base = 30 + (t.starred ? 14 : 0) + Math.min(20, (t.plays ?? 0) * 2) + daysDormant * 0.05;
          const noise = seededUnitNoise(`wc-forgotten:${t.id}:${ctx.dateKey}`, ctx.salt) * 14;
          return { t, score: scoreTrackWithMemories(t, base, noise, ctx.exposurePenalties, tune) };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.max(limit * 2, 32))
        .map((x) => x.t);
      const sequenced = sequenceMixWithFlow(scored, limit);
      if (sequenced.length === 0) continue;
      markUsed(sequenced, ctx.usedTrackIds);
      mixes.push(
        buildMixMeta(
          id,
          "wildcard",
          "Forgotten Favorites",
          "Loved tracks you haven't spun in 60+ days",
          "Rediscover",
          WILDCARD_GRADIENTS.forgotten,
          sequenced,
          ctx.dateKey,
          { cadence: "daily", tune }
        )
      );
    } else if (kindType === "era") {
      const decades = new Map<number, Track[]>();
      for (const t of available) {
        if (typeof t.year === "number" && Number.isFinite(t.year) && t.year >= 1950 && t.year <= 2030) {
          const dec = Math.floor(t.year / 10) * 10;
          const arr = decades.get(dec) ?? [];
          arr.push(t);
          decades.set(dec, arr);
        }
      }
      const qualifying = Array.from(decades.entries())
        .filter(([, list]) => list.length >= 10)
        .sort((a, b) => b[1].length - a[1].length);
      if (qualifying.length === 0) continue;

      const pickIdx = Math.floor(
        seededUnitNoise(`wc-era-pick:${ctx.dateKey}`, ctx.salt) * Math.min(3, qualifying.length)
      );
      const [decade, decadeTracks] = qualifying[pickIdx] ?? qualifying[0];
      const id = "daily-wildcard-era";
      const tune = ctx.tune ?? getDailyMixTune(id);
      const limit = computeCutLimit(
        ctx.fullPool.length,
        decadeTracks.length,
        "wildcard",
        remainingForThis,
        available.length
      );
      const scored = decadeTracks
        .map((t) => {
          const base = 26 + (t.starred ? 12 : 0) + Math.min(18, (t.plays ?? 0) * 1.5);
          const noise = seededUnitNoise(`wc-era:${decade}:${t.id}:${ctx.dateKey}`, ctx.salt) * 16;
          return { t, score: scoreTrackWithMemories(t, base, noise, ctx.exposurePenalties, tune) };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.max(limit * 2, 32))
        .map((x) => x.t);
      const sequenced = sequenceMixWithFlow(scored, limit);
      if (sequenced.length === 0) continue;
      markUsed(sequenced, ctx.usedTrackIds);
      mixes.push(
        buildMixMeta(
          id,
          "wildcard",
          `${decade}s Throwback`,
          `Hand-picked ${decade}s cuts from your library`,
          `${decade}s`,
          WILDCARD_GRADIENTS.era,
          sequenced,
          ctx.dateKey,
          { cadence: "daily", tune }
        )
      );
    } else if (kindType === "deep_cuts") {
      const topArtists = rankCanonicalArtists(ctx.fullPool, ctx.history).slice(0, 12);
      const topArtistKeys = new Set<string>();
      for (const g of topArtists) {
        for (const k of g.allKeys) topArtistKeys.add(k);
      }
      const deepCuts = available.filter(
        (t) => (t.plays ?? 0) <= 2 && trackMatchesArtistKeys(t, topArtistKeys)
      );
      if (deepCuts.length < 4) continue;
      const id = "daily-wildcard-deep-cuts";
      const tune = ctx.tune ?? getDailyMixTune(id);
      const limit = computeCutLimit(
        ctx.fullPool.length,
        deepCuts.length,
        "wildcard",
        remainingForThis,
        available.length
      );
      const scored = deepCuts
        .map((t) => {
          const base = 30 + ((t.plays ?? 0) === 0 ? 12 : 6) + (t.starred ? 6 : 0);
          const noise = seededUnitNoise(`wc-deep:${t.id}:${ctx.dateKey}`, ctx.salt) * 16;
          return { t, score: scoreTrackWithMemories(t, base, noise, ctx.exposurePenalties, tune) };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.max(limit * 2, 32))
        .map((x) => x.t);
      const sequenced = sequenceMixWithFlow(scored, limit);
      if (sequenced.length === 0) continue;
      markUsed(sequenced, ctx.usedTrackIds);
      mixes.push(
        buildMixMeta(
          id,
          "wildcard",
          "Deep-Cut Crate",
          "Low-play album gems from your favorite artists",
          "Deep Cuts",
          WILDCARD_GRADIENTS.deep_cuts,
          sequenced,
          ctx.dateKey,
          { cadence: "daily", tune }
        )
      );
    } else if (kindType === "mood") {
      const isFocus = rightNowAvgEnergy >= 58;
      const targetEnergy = isFocus ? 34 : 82;
      const id = "daily-wildcard-mood";
      const tune = ctx.tune ?? getDailyMixTune(id);
      const limit = computeCutLimit(
        ctx.fullPool.length,
        available.length,
        "wildcard",
        remainingForThis,
        available.length
      );
      const scored = available
        .map((t) => {
          const e = estimateTrackEnergy(t);
          const diff = Math.abs(e - targetEnergy);
          let base = 46 - diff * 0.9;
          if (isFocus && (t.mood === "Focus" || t.mood === "Relax")) base += 10;
          if (!isFocus && (t.mood === "Energize" || t.mood === "Workout")) base += 10;
          const noise = seededUnitNoise(`wc-mood:${t.id}:${ctx.dateKey}`, ctx.salt) * 14;
          return { t, score: scoreTrackWithMemories(t, base, noise, ctx.exposurePenalties, tune) };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.max(limit * 2, 32))
        .map((x) => x.t);
      const sequenced = sequenceMixWithFlow(scored, limit);
      if (sequenced.length === 0) continue;
      markUsed(sequenced, ctx.usedTrackIds);
      mixes.push(
        buildMixMeta(
          id,
          "wildcard",
          isFocus ? "Deep Focus" : "High-Voltage Boost",
          isFocus
            ? "Calm, steady tracks to complement your current energy"
            : "Upbeat, high-energy surge to lift the pace",
          isFocus ? "Focus" : "High Voltage",
          WILDCARD_GRADIENTS.mood,
          sequenced,
          ctx.dateKey,
          { cadence: "daily", tune }
        )
      );
    }
  }

  return mixes;
}

// ============================================================================
// Persistence & Public Generation APIs
// ============================================================================

function persistDailyMixes(mixes: DailyMixCardData[]): void {
  cachedMixes = applyPrefsAndPinSort(mixes);
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(DAILY_MIXES_V3_STORAGE_KEY, JSON.stringify(cachedMixes));
    } catch {
      // ignore quota errors
    }
  }
  emitMixesChanged();
}

export function generateDailyMixes(
  tracks: Track[],
  options?: { now?: Date; salt?: number; preUsedTrackIds?: Set<string> }
): DailyMixCardData[] {
  if (!Array.isArray(tracks) || tracks.length === 0) return [];
  const now = options?.now ?? new Date();
  const dateKey = getDateKey(now);
  const salt = options?.salt ?? 0;
  const pool = tracks.filter(isAllowedCandidate);
  if (pool.length === 0) return [];

  const history = getPlayHistory();
  const profile = computeListenerBehaviorProfile(history, now);
  const prior = getFlowBehaviorPrior(profile, now);
  const exposurePenalties = buildExposurePenaltyMap(dateKey, salt);
  const usedTrackIds = new Set<string>(options?.preUsedTrackIds ?? []);

  const hasListeningBehavior =
    history.length > 0 || pool.some((t) => (t.plays ?? 0) > 0);
  const useExpandedV2Grid = pool.length >= 60 || hasListeningBehavior;

  const mixes: DailyMixCardData[] = [];

  if (!useExpandedV2Grid) {
    // Classic 6-cut layout for tiny unplayed libraries (< 60 tracks, zero plays)
    const baseCtx: CutBuildContext = {
      fullPool: pool,
      now,
      dateKey,
      salt,
      history,
      prior,
      exposurePenalties,
      usedTrackIds,
    };
    mixes.push(buildRightNowMix(baseCtx));
    mixes.push(buildDailyDiscoveryMix(baseCtx));
    mixes.push(buildFamiliarComfortMix(baseCtx));
    mixes.push(...buildGenreClusterMixes(baseCtx, 3));
  } else {
    // Full Behavior-Driven 8-to-9 Daily Cuts Grid
    const plannedTotal = 9;
    const makeCtx = (remaining: number): CutBuildContext => ({
      fullPool: pool,
      now,
      dateKey,
      salt,
      history,
      prior,
      exposurePenalties,
      usedTrackIds,
      remainingCuts: remaining,
    });

    const rightNow = buildRightNowMix(makeCtx(plannedTotal));
    mixes.push(rightNow);
    mixes.push(buildDailyDiscoveryMix(makeCtx(plannedTotal - 1)));
    mixes.push(buildFamiliarComfortMix(makeCtx(plannedTotal - 2)));

    const artistCut = buildBehaviorArtistCut(makeCtx(plannedTotal - 3));
    if (artistCut) mixes.push(artistCut);

    const albumCut = buildBehaviorAlbumCut(makeCtx(plannedTotal - 4));
    if (albumCut) mixes.push(albumCut);

    const clusters = buildGenreClusterMixes(makeCtx(4), 2);
    mixes.push(...clusters);

    const wildcards = buildWildcardMixes(makeCtx(2), rightNow.avgEnergy);
    mixes.push(...wildcards);
  }

  const nonEmpty = mixes.filter((m) => m.trackIds.length > 0);
  if (nonEmpty.length > 0) {
    recordExposureForDate(dateKey, nonEmpty);
  }
  return applyPrefsAndPinSort(nonEmpty);
}

export function loadOrGenerateDailyMixes(
  tracks: Track[],
  options?: { now?: Date }
): DailyMixCardData[] {
  if (!Array.isArray(tracks) || tracks.length === 0) return [];
  const now = options?.now ?? new Date();
  const dateKey = getDateKey(now);
  const currentBucket = getTimeOfDayBucket(now);

  if (!cachedMixes && typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(DAILY_MIXES_V3_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as DailyMixCardData[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          cachedMixes = parsed;
        }
      }
    } catch {
      // ignore
    }
  }

  const pool = tracks.filter(isAllowedCandidate);
  const validTrackIds = new Set(pool.map((t) => t.id));
  if (
    cachedMixes &&
    cachedMixes.length > 0 &&
    cachedMixes[0].generatedDate === dateKey &&
    validTrackIds.size > 0
  ) {
    let dirty = false;
    const history = getPlayHistory();
    const profile = computeListenerBehaviorProfile(history, now);
    const prior = getFlowBehaviorPrior(profile, now);
    const exposurePenalties = buildExposurePenaltyMap(dateKey, 0);

    const updated = cachedMixes
      .map((mix) => {
        if (mix.kind === "right_now" && mix.timeBucket !== currentBucket) {
          dirty = true;
          const otherIds = new Set<string>();
          for (const other of cachedMixes ?? []) {
            if (other.id !== mix.id) {
              for (const id of other.trackIds) otherIds.add(id);
            }
          }
          return buildRightNowMix({
            fullPool: pool,
            now,
            dateKey,
            salt: 0,
            history,
            prior,
            exposurePenalties,
            usedTrackIds: otherIds,
          });
        }
        const filteredIds = mix.trackIds.filter((id) => validTrackIds.has(id));
        if (filteredIds.length !== mix.trackIds.length) {
          dirty = true;
          return { ...mix, trackIds: filteredIds };
        }
        return mix;
      })
      .filter((mix) => mix.trackIds.length > 0);
    if (dirty) {
      persistDailyMixes(updated);
      return cachedMixes ?? updated;
    }
    return applyPrefsAndPinSort(cachedMixes);
  }

  const fresh = generateDailyMixes(tracks, { now });
  if (fresh.length > 0) {
    persistDailyMixes(fresh);
  }
  return cachedMixes ?? fresh;
}

export function regenerateAllDailyMixes(
  tracks: Track[],
  now = new Date()
): DailyMixCardData[] {
  const existing = cachedMixes ?? loadOrGenerateDailyMixes(tracks, { now });
  const pinnedSet = new Set(getPinnedDailyMixIds());
  const preservedPinned = existing.filter((m) => pinnedSet.has(m.id));

  // Protect pinned mixes and reserve their trackIds so regenerated cuts don't overlap them
  const preUsed = new Set<string>();
  for (const pm of preservedPinned) {
    for (const id of pm.trackIds) preUsed.add(id);
  }

  const salt = (Date.now() % 100000) + 1;
  const freshAll = generateDailyMixes(tracks, { now, salt, preUsedTrackIds: preUsed });
  const pinnedIds = new Set(preservedPinned.map((m) => m.id));
  const merged = [
    ...preservedPinned,
    ...freshAll.filter((m) => !pinnedIds.has(m.id)),
  ];
  persistDailyMixes(merged);
  return cachedMixes ?? merged;
}

export function regenerateSingleDailyMix(
  mixId: string,
  tracks: Track[],
  now = new Date()
): DailyMixCardData[] {
  const existing = loadOrGenerateDailyMixes(tracks, { now });
  const otherUsed = new Set<string>();
  for (const m of existing) {
    if (m.id !== mixId) {
      for (const id of m.trackIds) otherUsed.add(id);
    }
  }
  const salt = (Date.now() % 100000) + 1;
  const freshAll = generateDailyMixes(tracks, { now, salt, preUsedTrackIds: otherUsed });
  const replacement = freshAll.find((m) => m.id === mixId);
  if (!replacement) return existing;
  const next = existing.map((m) => (m.id === mixId ? replacement : m));
  persistDailyMixes(next);
  return cachedMixes ?? next;
}

// ============================================================================
// Weekly & Monthly Cuts (ISO Week YYYY-Www & Month YYYY-MM)
// ============================================================================

function persistWeeklyMonthlyCache(cache: WeeklyMonthlyCache): void {
  cachedWeeklyMonthly = {
    ...cache,
    weekly: applyPrefsAndPinSort(cache.weekly),
    monthly: applyPrefsAndPinSort(cache.monthly),
  };
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(WEEKLY_MONTHLY_MIXES_STORAGE_KEY, JSON.stringify(cachedWeeklyMonthly));
    } catch {
      // ignore
    }
  }
}

export function loadOrGenerateWeeklyMonthlyMixes(
  tracks: Track[],
  options?: { now?: Date }
): DailyMixCardData[] {
  if (!Array.isArray(tracks) || tracks.length === 0) return [];
  const pool = tracks.filter(isAllowedCandidate);
  if (pool.length === 0) return [];

  const now = options?.now ?? new Date();
  const weekKey = getIsoWeekKey(now);
  const monthKey = getMonthKey(now);

  if (!cachedWeeklyMonthly && typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(WEEKLY_MONTHLY_MIXES_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as WeeklyMonthlyCache;
        if (parsed && typeof parsed.weekKey === "string" && typeof parsed.monthKey === "string") {
          cachedWeeklyMonthly = parsed;
        }
      }
    } catch {
      // ignore
    }
  }

  const validIds = new Set(pool.map((t) => t.id));
  const history = getPlayHistory();
  const profile = computeListenerBehaviorProfile(history, now);
  const prior = getFlowBehaviorPrior(profile, now);
  const emptyExposure = new Map<string, number>();

  let weekly: DailyMixCardData[];
  let monthly: DailyMixCardData[];
  let dirty = false;

  if (cachedWeeklyMonthly && cachedWeeklyMonthly.weekKey === weekKey && cachedWeeklyMonthly.weekly.length > 0) {
    weekly = cachedWeeklyMonthly.weekly
      .map((m) => {
        const filtered = m.trackIds.filter((id) => validIds.has(id));
        if (filtered.length !== m.trackIds.length) {
          dirty = true;
          return { ...m, trackIds: filtered };
        }
        return m;
      })
      .filter((m) => m.trackIds.length > 0);
  } else {
    dirty = true;
    const usedWeekly = new Set<string>();
    const wCtx: CutBuildContext = {
      fullPool: pool,
      now,
      dateKey: weekKey,
      salt: 101,
      history,
      prior,
      exposurePenalties: emptyExposure,
      usedTrackIds: usedWeekly,
      remainingCuts: 2,
    };
    weekly = [
      buildDailyDiscoveryMix(wCtx, {
        id: "weekly-discovery",
        kind: "weekly_discovery",
        title: "Weekly Discovery",
        subtitle: `Fresh gems & sonic matches for ${weekKey}`,
        tagPrefix: "Weekly Fresh",
        seedKey: weekKey,
        cadence: "weekly",
        gradient: "from-teal-500/35 via-emerald-600/20 to-[#11121d]",
      }),
      buildFamiliarComfortMix(
        { ...wCtx, remainingCuts: 1 },
        {
          id: "weekly-comfort",
          kind: "weekly_comfort",
          title: "Weekly Comfort",
          subtitle: `Your go-to rotation & favorites for ${weekKey}`,
          tagPrefix: "Weekly Comfort",
          seedKey: weekKey,
          cadence: "weekly",
          gradient: "from-rose-500/35 via-pink-600/20 to-[#11121d]",
        }
      ),
    ].filter((m) => m.trackIds.length > 0);
  }

  if (cachedWeeklyMonthly && cachedWeeklyMonthly.monthKey === monthKey && cachedWeeklyMonthly.monthly.length > 0) {
    monthly = cachedWeeklyMonthly.monthly
      .map((m) => {
        const filtered = m.trackIds.filter((id) => validIds.has(id));
        if (filtered.length !== m.trackIds.length) {
          dirty = true;
          return { ...m, trackIds: filtered };
        }
        return m;
      })
      .filter((m) => m.trackIds.length > 0);
  } else {
    dirty = true;
    const usedMonthly = new Set<string>();
    const mCtx: CutBuildContext = {
      fullPool: pool,
      now,
      dateKey: monthKey,
      salt: 202,
      history,
      prior,
      exposurePenalties: emptyExposure,
      usedTrackIds: usedMonthly,
      remainingCuts: 2,
    };
    monthly = [
      buildDailyDiscoveryMix(mCtx, {
        id: "monthly-discovery",
        kind: "monthly_discovery",
        title: "Monthly Discovery",
        subtitle: `Deep catalog exploration for ${monthKey}`,
        tagPrefix: "Monthly Fresh",
        seedKey: monthKey,
        cadence: "monthly",
        gradient: "from-cyan-500/35 via-blue-600/20 to-[#11121d]",
      }),
      buildFamiliarComfortMix(
        { ...mCtx, remainingCuts: 1 },
        {
          id: "monthly-comfort",
          kind: "monthly_comfort",
          title: "Monthly Comfort",
          subtitle: `Your signature soundtrack for ${monthKey}`,
          tagPrefix: "Monthly Comfort",
          seedKey: monthKey,
          cadence: "monthly",
          gradient: "from-violet-600/35 via-rose-600/20 to-[#11121d]",
        }
      ),
    ].filter((m) => m.trackIds.length > 0);
  }

  if (dirty) {
    persistWeeklyMonthlyCache({ weekKey, weekly, monthKey, monthly });
  }

  return applyPrefsAndPinSort([...weekly, ...monthly]);
}

// ============================================================================
// Live Per-Mix Retune & Single-Track Swap
// ============================================================================

function retuneMixCard(
  mix: DailyMixCardData,
  tune: DailyMixTune,
  pool: Track[],
  otherUsedIds: Set<string>
): DailyMixCardData {
  // Score across the full pool with a gentle soft penalty for tracks in other mixes,
  // so explicit user Tune dials (Chill/Hype, Familiar/Fresh) always have full catalog reach.
  const targetLimit = Math.min(
    pool.length,
    Math.max(mix.trackIds.length, computeAdaptiveMixTargetSize(pool.length, pool.length, mix.kind))
  );

  // Preserve genre / artist / album affinity when retuning specialized cuts
  const artistKeys = mix.seedArtist ? new Set(resolveCanonicalArtistKeys(mix.seedArtist)) : null;

  const scored = pool
    .map((t) => {
      let base = 24;
      if (otherUsedIds.has(t.id)) {
        base -= 6;
      }
      if (artistKeys && trackMatchesArtistKeys(t, artistKeys)) {
        base += 16;
      } else if (mix.seedAlbumId && (t.albumId === mix.seedAlbumId || t.album.toLowerCase() === mix.seedAlbumId)) {
        base += 16;
      }
      const noise = seededUnitNoise(`retune:${mix.id}:${t.id}:${tune.discovery}:${tune.energy}`, 17) * 8;
      return {
        t,
        score: scoreTrackWithMemories(t, base, noise, undefined, tune),
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(targetLimit * 2, 40))
    .map((x) => x.t);

  const sequenced = sequenceMixWithFlow(scored, targetLimit);
  const tagPrefix = mix.vibeTag.split(" · ")[0] || mix.title;
  return buildMixMeta(
    mix.id,
    mix.kind,
    mix.title,
    mix.subtitle,
    tagPrefix,
    mix.accentGradient,
    sequenced,
    mix.generatedDate,
    {
      timeBucket: mix.timeBucket,
      contextBadge: mix.contextBadge,
      seedArtist: mix.seedArtist,
      seedAlbumId: mix.seedAlbumId,
      cadence: mix.cadence,
      tune,
    }
  );
}

export function setDailyMixTune(
  mixId: string,
  tune: DailyMixTune,
  tracks: Track[],
  now = new Date()
): DailyMixCardData[] {
  const allTunes = loadAllTunes();
  allTunes[mixId] = tune;
  saveAllTunes(allTunes);

  const pool = tracks.filter(isAllowedCandidate);
  if (pool.length === 0) {
    emitMixesChanged();
    return [];
  }

  // Check weekly/monthly cache first if mixId belongs there
  if (
    mixId.startsWith("weekly-") ||
    mixId.startsWith("monthly-")
  ) {
    const wm = loadOrGenerateWeeklyMonthlyMixes(tracks, { now });
    const target = wm.find((m) => m.id === mixId);
    if (target && cachedWeeklyMonthly) {
      const otherUsed = new Set<string>();
      for (const m of wm) {
        if (m.id !== mixId) {
          for (const id of m.trackIds) otherUsed.add(id);
        }
      }
      const retuned = retuneMixCard(target, tune, pool, otherUsed);
      const nextCache: WeeklyMonthlyCache = {
        ...cachedWeeklyMonthly,
        weekly: cachedWeeklyMonthly.weekly.map((m) => (m.id === mixId ? retuned : m)),
        monthly: cachedWeeklyMonthly.monthly.map((m) => (m.id === mixId ? retuned : m)),
      };
      persistWeeklyMonthlyCache(nextCache);
      emitMixesChanged();
      return applyPrefsAndPinSort([...nextCache.weekly, ...nextCache.monthly]);
    }
  }

  const existing = loadOrGenerateDailyMixes(tracks, { now });
  const target = existing.find((m) => m.id === mixId);
  if (!target) {
    emitMixesChanged();
    return existing;
  }

  const otherUsed = new Set<string>();
  for (const m of existing) {
    if (m.id !== mixId) {
      for (const id of m.trackIds) otherUsed.add(id);
    }
  }
  const retuned = retuneMixCard(target, tune, pool, otherUsed);
  const next = existing.map((m) => (m.id === mixId ? retuned : m));
  persistDailyMixes(next);
  return cachedMixes ?? next;
}

export function swapTrackInDailyMix(
  mixId: string,
  trackId: string,
  tracks: Track[]
): Track | null {
  const pool = tracks.filter(isAllowedCandidate);
  if (pool.length === 0) return null;
  const trackById = new Map(pool.map((t) => [t.id, t]));

  // Locate mix in daily cache or weekly/monthly cache
  let inWeeklyMonthly = false;
  let targetList: DailyMixCardData[] | null = cachedMixes;
  let mix = targetList?.find((m) => m.id === mixId) ?? null;

  if (!mix && cachedWeeklyMonthly) {
    const allWm = [...cachedWeeklyMonthly.weekly, ...cachedWeeklyMonthly.monthly];
    mix = allWm.find((m) => m.id === mixId) ?? null;
    if (mix) {
      inWeeklyMonthly = true;
      targetList = allWm;
    }
  }
  if (!mix || !targetList) return null;

  const slotIdx = mix.trackIds.indexOf(trackId);
  if (slotIdx < 0) return null;

  // Collect all used IDs in this mix (and sibling mixes) so replacement is strictly unused
  const usedInMix = new Set<string>(mix.trackIds);
  const usedAcrossAll = new Set<string>();
  for (const m of targetList) {
    for (const id of m.trackIds) usedAcrossAll.add(id);
  }
  usedAcrossAll.add(trackId);

  let candidates = pool.filter((t) => !usedAcrossAll.has(t.id));
  if (candidates.length === 0) {
    // Fallback: at least guarantee zero duplicate within this mix and never pick the removed track
    candidates = pool.filter((t) => !usedInMix.has(t.id) && t.id !== trackId);
  }
  if (candidates.length === 0) return null;

  const prevTrack = slotIdx > 0 ? trackById.get(mix.trackIds[slotIdx - 1]) : undefined;
  const nextTrack = slotIdx + 1 < mix.trackIds.length ? trackById.get(mix.trackIds[slotIdx + 1]) : undefined;
  const removedTrack = trackById.get(trackId);

  // Collect canonical artist keys of surrounding tracks to honor cooldown
  const nearbyArtistKeys = new Set<string>();
  const start = Math.max(0, slotIdx - ARTIST_COOLDOWN);
  const end = Math.min(mix.trackIds.length - 1, slotIdx + ARTIST_COOLDOWN);
  for (let i = start; i <= end; i++) {
    if (i === slotIdx) continue;
    const neighbor = trackById.get(mix.trackIds[i]);
    if (neighbor) {
      for (const k of getPrimaryArtistCanonicalKeys(neighbor)) {
        nearbyArtistKeys.add(k);
      }
    }
  }

  const prevKey = prevTrack ? inferCamelotKey(prevTrack) : null;
  const nextKey = nextTrack ? inferCamelotKey(nextTrack) : null;
  const refEnergy = prevTrack
    ? estimateTrackEnergy(prevTrack)
    : removedTrack
      ? estimateTrackEnergy(removedTrack)
      : mix.avgEnergy;
  const refBpm =
    (prevTrack?.bpm && prevTrack.bpm > 0 ? prevTrack.bpm : null) ??
    (removedTrack?.bpm && removedTrack.bpm > 0 ? removedTrack.bpm : null) ??
    mix.avgBpm;
  const removedGenres = removedTrack ? new Set(extractTrackGenreKeys(removedTrack)) : new Set<string>();
  const tune = mix.tune ?? getDailyMixTune(mixId);

  let bestCand = candidates[0];
  let bestScore = -Infinity;

  for (const cand of candidates) {
    let score = 20;
    const candKeys = getPrimaryArtistCanonicalKeys(cand);
    if (candKeys.some((k) => nearbyArtistKeys.has(k))) {
      score -= 60;
    }

    const candKey = inferCamelotKey(cand);
    if (prevKey) {
      const c = camelotCompatibility(prevKey, candKey);
      if (c === "exact") score += 16;
      else if (c === "adjacent" || c === "relative") score += 11;
    }
    if (nextKey) {
      const c = camelotCompatibility(candKey, nextKey);
      if (c === "exact") score += 12;
      else if (c === "adjacent" || c === "relative") score += 8;
    }

    if (refBpm && cand.bpm && cand.bpm > 0) {
      score += Math.max(-16, 14 - Math.abs(cand.bpm - refBpm) * 0.5);
    }
    score += Math.max(-14, 12 - Math.abs(estimateTrackEnergy(cand) - refEnergy) * 0.4);

    if (removedGenres.size > 0 && extractTrackGenreKeys(cand).some((g) => removedGenres.has(g))) {
      score += 10;
    }

    score = scoreTrackWithMemories(cand, score, 0, undefined, tune);
    if (score > bestScore) {
      bestScore = score;
      bestCand = cand;
    }
  }

  const nextTrackIds = [...mix.trackIds];
  nextTrackIds[slotIdx] = bestCand.id;
  const resolvedTracks = nextTrackIds
    .map((id) => trackById.get(id))
    .filter((t): t is Track => Boolean(t));

  const tagPrefix = mix.vibeTag.split(" · ")[0] || mix.title;
  const updatedMix = buildMixMeta(
    mix.id,
    mix.kind,
    mix.title,
    mix.subtitle,
    tagPrefix,
    mix.accentGradient,
    resolvedTracks,
    mix.generatedDate,
    {
      timeBucket: mix.timeBucket,
      contextBadge: mix.contextBadge,
      seedArtist: mix.seedArtist,
      seedAlbumId: mix.seedAlbumId,
      cadence: mix.cadence,
      tune: mix.tune,
    }
  );
  // Preserve exact trackIds array in case any track wasn't in trackById
  updatedMix.trackIds = nextTrackIds;

  if (inWeeklyMonthly && cachedWeeklyMonthly) {
    persistWeeklyMonthlyCache({
      ...cachedWeeklyMonthly,
      weekly: cachedWeeklyMonthly.weekly.map((m) => (m.id === mixId ? updatedMix : m)),
      monthly: cachedWeeklyMonthly.monthly.map((m) => (m.id === mixId ? updatedMix : m)),
    });
    emitMixesChanged();
  } else if (cachedMixes) {
    persistDailyMixes(cachedMixes.map((m) => (m.id === mixId ? updatedMix : m)));
  }

  return bestCand;
}

// ============================================================================
// Contextual Cuts Generators (Artist & Album Pages — 0..3 Smart Cards)
// ============================================================================

function cadenceBadgeLabel(mix: DailyMixCardData): string {
  if (mix.cadence === "weekly" || mix.kind === "weekly_discovery" || mix.kind === "weekly_comfort") {
    return "In Weekly Cut";
  }
  if (mix.cadence === "monthly" || mix.kind === "monthly_discovery" || mix.kind === "monthly_comfort") {
    return "In Monthly Cut";
  }
  return "In Today's Cut";
}

export function buildContextualCutsForArtist(
  artistName: string,
  artistTracks: Track[],
  allTracks: Track[],
  options?: {
    existingMixes?: DailyMixCardData[];
    isTopArtist?: boolean;
    now?: Date;
  }
): DailyMixCardData[] {
  const cleanName = (artistName || "").trim();
  if (!cleanName) return [];

  const now = options?.now ?? new Date();
  const dateKey = getDateKey(now);
  const allowedAll = allTracks.filter(isAllowedCandidate);
  const allowedArtistTracks = artistTracks.filter(isAllowedCandidate);
  const canonicalKeys = new Set(resolveCanonicalArtistKeys(cleanName));
  if (canonicalKeys.size === 0) canonicalKeys.add(cleanName.toLowerCase());

  const results: DailyMixCardData[] = [];
  const usedMixIds = new Set<string>();

  // 1. Surface any existing Daily/Weekly/Monthly cut featuring this artist
  if (options?.existingMixes && options.existingMixes.length > 0) {
    const trackById = new Map(allowedAll.map((t) => [t.id, t]));
    let bestExisting: { mix: DailyMixCardData; score: number } | null = null;

    for (const mix of options.existingMixes) {
      let score = 0;
      if (mix.seedArtist) {
        const seedKeys = resolveCanonicalArtistKeys(mix.seedArtist);
        if (seedKeys.some((k) => canonicalKeys.has(k))) {
          score += 100;
        }
      }
      let matchCount = 0;
      for (const id of mix.trackIds) {
        const t = trackById.get(id);
        if (t && trackMatchesArtistKeys(t, canonicalKeys)) {
          matchCount++;
        }
      }
      score += matchCount * 5;
      if (score > 0 && (!bestExisting || score > bestExisting.score)) {
        bestExisting = { mix, score };
      }
    }

    if (bestExisting) {
      usedMixIds.add(bestExisting.mix.id);
      results.push({
        ...bestExisting.mix,
        contextBadge: cadenceBadgeLabel(bestExisting.mix),
      });
    }
  }

  const slug = slugify(cleanName);
  const isTop = Boolean(options?.isTopArtist);

  // 2. "{Artist} & Friends" Artist Cut (if top artist or >= 6 tracks)
  if ((isTop || allowedArtistTracks.length >= 6) && allowedArtistTracks.length > 0 && results.length < 3) {
    const group: CanonicalArtistGroup = {
      canonicalKey: getPrimaryArtistCanonicalKey(cleanName),
      allKeys: canonicalKeys,
      displayName: cleanName,
      tracks: allowedArtistTracks,
      weight: allowedArtistTracks.length,
    };
    const friendsId = `ctx-artist-friends-${slug}`;
    if (!usedMixIds.has(friendsId)) {
      const limit = computeAdaptiveMixTargetSize(allowedAll.length, allowedAll.length, "artist_cut");
      const friendsCut = buildArtistCutForGroup(group, allowedAll, Math.min(limit, 35), {
        id: friendsId,
        title: `${cleanName} & Friends`,
        subtitle: `Signature ${cleanName} tracks blended with harmonic companions`,
        dateKey,
        salt: 31,
        cadence: "contextual",
        contextBadge: "Artist Cut",
      });
      if (friendsCut) {
        usedMixIds.add(friendsCut.id);
        results.push(friendsCut);
      }
    }
  }

  // 3. "{Artist} Deep Cuts" (if top artist or >= 8 tracks)
  if ((isTop || allowedArtistTracks.length >= 8) && allowedArtistTracks.length >= 3 && results.length < 3) {
    const deepId = `ctx-artist-deep-${slug}`;
    const sortedByLowPlays = [...allowedArtistTracks].sort(
      (a, b) => (a.plays ?? 0) - (b.plays ?? 0) || (b.starred ? 1 : 0) - (a.starred ? 1 : 0)
    );
    const lowPlaySubset = sortedByLowPlays.filter((t) => (t.plays ?? 0) <= 2);
    const source = lowPlaySubset.length >= 3 ? lowPlaySubset : sortedByLowPlays;
    const limit = Math.min(source.length, 25);
    const sequenced = sequenceMixWithFlow(source, limit);
    if (sequenced.length > 0) {
      results.push(
        buildMixMeta(
          deepId,
          "wildcard",
          `${cleanName} Deep Cuts`,
          `Underplayed album tracks & hidden gems by ${cleanName}`,
          "Deep Cuts",
          WILDCARD_GRADIENTS.deep_cuts,
          sequenced,
          dateKey,
          {
            seedArtist: cleanName,
            cadence: "contextual",
            contextBadge: "Deep Cuts",
          }
        )
      );
    }
  }

  return results.slice(0, 3);
}

export function buildContextualCutsForAlbum(
  album: { id: string; name: string; artist: string; year?: number; genre?: string },
  albumTracks: Track[],
  allTracks: Track[],
  options?: {
    existingMixes?: DailyMixCardData[];
    now?: Date;
  }
): DailyMixCardData[] {
  if (!album?.id || !album?.name) return [];

  const now = options?.now ?? new Date();
  const dateKey = getDateKey(now);
  const allowedAll = allTracks.filter(isAllowedCandidate);
  const allowedAlbumTracks = albumTracks.filter(isAllowedCandidate);
  const albumTrackIds = new Set(allowedAlbumTracks.map((t) => t.id));

  const results: DailyMixCardData[] = [];

  // 1. Any existing Daily/Weekly/Monthly cut containing tracks from this album
  if (options?.existingMixes && options.existingMixes.length > 0) {
    let bestExisting: { mix: DailyMixCardData; score: number } | null = null;
    for (const mix of options.existingMixes) {
      let score = mix.seedAlbumId === album.id ? 100 : 0;
      for (const id of mix.trackIds) {
        if (albumTrackIds.has(id)) score += 10;
      }
      if (score > 0 && (!bestExisting || score > bestExisting.score)) {
        bestExisting = { mix, score };
      }
    }
    if (bestExisting) {
      results.push({
        ...bestExisting.mix,
        contextBadge: cadenceBadgeLabel(bestExisting.mix),
      });
    }
  }

  // 2. "Inspired by {Album}" Album Centroid Cut
  const companionPool = allowedAll.filter((t) => !albumTrackIds.has(t.id));
  if (allowedAlbumTracks.length >= 2 && companionPool.length >= 4 && results.length < 3) {
    const limit = Math.min(
      35,
      computeAdaptiveMixTargetSize(allowedAll.length, allowedAll.length, "album_cut")
    );
    const inspiredCut = buildAlbumCutFromGroup(
      { id: album.id, name: album.name, artist: album.artist },
      allowedAlbumTracks,
      allowedAll,
      limit,
      {
        id: `ctx-album-inspired-${slugify(album.id)}`,
        title: `Inspired by ${album.name}`,
        subtitle: `Sonically matched around ${album.artist}'s ${album.name}`,
        dateKey,
        salt: 47,
        cadence: "contextual",
        contextBadge: "Album Cut",
      }
    );
    if (inspiredCut) {
      results.push(inspiredCut);
    }
  }

  // 3. "{Era/Genre} Sonic Match" if enough matching tracks
  if (allowedAlbumTracks.length > 0 && companionPool.length >= 8 && results.length < 3) {
    const centroid = computeAlbumCentroid(allowedAlbumTracks);
    const targetGenre = (album.genre || centroid.genres[0] || "").trim();
    const targetGenreKey = targetGenre.toLowerCase();
    const targetYear = album.year ?? centroid.avgYear ?? null;
    const targetDecade =
      targetYear && targetYear >= 1950 && targetYear <= 2030
        ? Math.floor(targetYear / 10) * 10
        : null;

    const genreMatches = targetGenreKey
      ? companionPool.filter((t) => extractTrackGenreKeys(t).includes(targetGenreKey))
      : [];
    const eraMatches = targetDecade
      ? companionPool.filter(
          (t) => typeof t.year === "number" && t.year >= targetDecade && t.year < targetDecade + 10
        )
      : [];

    let chosenPool: Track[] = [];
    let label = "";
    if (genreMatches.length >= 8) {
      chosenPool = genreMatches;
      label = targetGenre;
    } else if (eraMatches.length >= 8 && targetDecade) {
      chosenPool = eraMatches;
      label = `${targetDecade}s`;
    }

    if (chosenPool.length >= 8 && label) {
      const limit = Math.min(
        30,
        computeAdaptiveMixTargetSize(allowedAll.length, chosenPool.length, "cluster")
      );
      const scored = chosenPool
        .map((t) => {
          let base = 24;
          if (centroid.avgBpm && t.bpm && t.bpm > 0) {
            base += Math.max(0, 14 - Math.abs(t.bpm - centroid.avgBpm) * 0.45);
          }
          base += Math.max(0, 12 - Math.abs(estimateTrackEnergy(t) - centroid.avgEnergy) * 0.35);
          return { t, score: scoreTrackWithMemories(t, base, 0) };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, limit * 2)
        .map((x) => x.t);
      const sequenced = sequenceMixWithFlow(scored, limit);
      if (sequenced.length > 0) {
        results.push(
          buildMixMeta(
            `ctx-album-sonic-${slugify(album.id)}`,
            "cluster",
            `${label} Sonic Match`,
            `Companion ${label} tracks matched to ${album.name}'s vibe`,
            label,
            CLUSTER_GRADIENTS[1],
            sequenced,
            dateKey,
            {
              seedAlbumId: album.id,
              cadence: "contextual",
              contextBadge: "Sonic Match",
            }
          )
        );
      }
    }
  }

  return results.slice(0, 3);
}

// ============================================================================
// Test Reset Helper
// ============================================================================

export function resetDailyMixesCacheForTest(): void {
  cachedMixes = null;
  cachedWeeklyMonthly = null;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(DAILY_MIXES_V3_STORAGE_KEY);
      localStorage.removeItem(WEEKLY_MONTHLY_MIXES_STORAGE_KEY);
      localStorage.removeItem(DAILY_CUTS_EXPOSURE_KEY);
      localStorage.removeItem(DAILY_CUTS_TUNES_KEY);
      localStorage.removeItem(DAILY_CUTS_PINNED_KEY);
      localStorage.removeItem(DAILY_CUTS_HIDDEN_KEY);
    } catch {
      // ignore
    }
  }
  emitMixesChanged();
}

// ============================================================================
// Upgrade #8: Circadian Auto-Morphing Daily Cut (6×4h Windows + Behavior Priors)
// ============================================================================

export interface CircadianWindowMeta {
  bucket: TimeOfDayBucketId;
  label: string;
  hoursLabel: string;
  startHour: number;
  endHour: number;
  gradient: string;
  noun: string;
}

export const CIRCADIAN_WINDOWS: Record<TimeOfDayBucketId, CircadianWindowMeta> = {
  late_night: {
    bucket: "late_night",
    label: "Late Night",
    hoursLabel: "00–04",
    startHour: 0,
    endHour: 4,
    gradient: "from-indigo-900/55 via-violet-950/40 to-[#0e0f1a]",
    noun: "Drift",
  },
  early_morning: {
    bucket: "early_morning",
    label: "Dawn",
    hoursLabel: "04–08",
    startHour: 4,
    endHour: 8,
    gradient: "from-amber-700/40 via-rose-900/30 to-[#11121d]",
    noun: "Awakening",
  },
  morning: {
    bucket: "morning",
    label: "Morning",
    hoursLabel: "08–12",
    startHour: 8,
    endHour: 12,
    gradient: "from-sky-600/40 via-amber-500/20 to-[#11121d]",
    noun: "Momentum",
  },
  afternoon: {
    bucket: "afternoon",
    label: "Midday",
    hoursLabel: "12–16",
    startHour: 12,
    endHour: 16,
    gradient: "from-emerald-600/35 via-cyan-600/20 to-[#11121d]",
    noun: "Groove",
  },
  evening: {
    bucket: "evening",
    label: "Evening",
    hoursLabel: "16–20",
    startHour: 16,
    endHour: 20,
    gradient: "from-orange-600/40 via-fuchsia-700/25 to-[#11121d]",
    noun: "Glow",
  },
  night: {
    bucket: "night",
    label: "Night",
    hoursLabel: "20–24",
    startHour: 20,
    endHour: 24,
    gradient: "from-violet-700/45 via-indigo-800/30 to-[#0f101c]",
    noun: "Drift",
  },
};

export interface CircadianCutData extends DailyMixCardData {
  circadianBucket: TimeOfDayBucketId;
  windowLabel: string;
  windowHours: string;
  dayOfWeek: string;
  dayContext: "weekday" | "weekend";
  targetEnergy: number;
  topGenres: string[];
  nextRefreshAt: number;
}

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

function energyAdjectiveForTarget(energy: number): string {
  if (energy < 42) return "Mellow";
  if (energy < 56) return "Smooth";
  if (energy < 70) return "Warm";
  if (energy < 82) return "Upbeat";
  return "Electric";
}

export function getNextCircadianRefreshAt(now = new Date()): number {
  const bucket = getTimeOfDayBucket(now);
  const meta = CIRCADIAN_WINDOWS[bucket];
  const next = new Date(now.getTime());
  next.setMinutes(0, 0, 0);
  if (meta.endHour >= 24) {
    next.setHours(0, 0, 0, 0);
    next.setDate(next.getDate() + 1);
  } else {
    next.setHours(meta.endHour, 0, 0, 0);
  }
  return next.getTime();
}

/**
 * Generates the Circadian Auto-Morphing Daily Cut combining `energyMemoryStore`
 * (6×4h circadian buckets) and `playHistory` weekday/weekend Behavior Priors.
 */
export function buildCircadianDailyCut(
  tracks: Track[],
  options?: {
    now?: Date;
    playHistory?: readonly PlayHistoryEvent[];
    salt?: number;
  }
): CircadianCutData | null {
  if (!Array.isArray(tracks) || tracks.length === 0) return null;
  const pool = tracks.filter(isAllowedCandidate);
  if (pool.length === 0) return null;

  const now = options?.now ?? new Date();
  const dateKey = getDateKey(now);
  const salt = options?.salt ?? 0;
  const bucket = getTimeOfDayBucket(now);
  const meta = CIRCADIAN_WINDOWS[bucket];
  const dayOfWeek = WEEKDAY_NAMES[now.getDay()] ?? "Today";
  const dayContext: "weekday" | "weekend" =
    now.getDay() === 0 || now.getDay() === 6 ? "weekend" : "weekday";

  const circadianPts = getCircadianPresetPoints(now);
  const circadianEnergy = Math.round((circadianPts[0] + circadianPts[1]) / 2);

  const history = options?.playHistory ?? getPlayHistory();
  const profile = computeListenerBehaviorProfile(history, now);
  const prior = getFlowBehaviorPrior(profile, now);

  const targetEnergy =
    prior.targetEnergy !== null && prior.confidence > 0
      ? Math.round(circadianEnergy * (1 - prior.confidence * 0.4) + prior.targetEnergy * (prior.confidence * 0.4))
      : circadianEnergy;

  const limit = computeAdaptiveMixTargetSize(pool.length, pool.length, "right_now");

  const scored = pool
    .map((t) => {
      const e = estimateTrackEnergy(t);
      const energyDiff = Math.abs(e - targetEnergy);
      let base = 52 - energyDiff * 0.95 + (t.starred ? 6 : 0);

      const trackGenres = extractTrackGenreKeys(t);
      let bestGenrePrior = 0;
      for (const g of trackGenres) {
        const bonus = prior.preferredGenres[g];
        if (typeof bonus === "number" && bonus > bestGenrePrior) {
          bestGenrePrior = bonus;
        }
      }
      base += bestGenrePrior * 1.4;

      const noise = seededUnitNoise(`circadian:${dateKey}:${bucket}:${t.id}`, salt) * 12;
      return { t, score: scoreTrackWithMemories(t, base, noise) };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(limit * 2, 40))
    .map((x) => x.t);

  const sequenced = sequenceMixWithFlow(scored, limit);

  const genreCounts = new Map<string, { label: string; count: number }>();
  for (const t of sequenced) {
    const raw = (t.genre || t.genres?.[0] || "").trim();
    if (!raw) continue;
    const key = raw.toLowerCase();
    const cur = genreCounts.get(key) ?? { label: raw, count: 0 };
    cur.count += 1;
    genreCounts.set(key, cur);
  }
  const topGenres = Array.from(genreCounts.values())
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, 2)
    .map((g) => g.label);

  const adj = energyAdjectiveForTarget(targetEnergy);
  const genrePhrase =
    topGenres.length >= 2
      ? `${topGenres[0]} & ${topGenres[1]}`
      : topGenres.length === 1
        ? topGenres[0]
        : "Sonic";

  const title = `${dayOfWeek} ${meta.label} ${adj} ${genrePhrase} ${meta.noun}`;
  const subtitle = `${meta.hoursLabel} Circadian Cut · ${dayContext === "weekend" ? "Weekend" : "Weekday"} Flow · ~${targetEnergy}% energy`;

  const baseMeta = buildMixMeta(
    `circadian-cut-${bucket}`,
    "right_now",
    title,
    subtitle,
    `${meta.label} (${meta.hoursLabel})`,
    meta.gradient,
    sequenced,
    dateKey,
    { timeBucket: bucket, cadence: "daily" }
  );

  return {
    ...baseMeta,
    circadianBucket: bucket,
    windowLabel: meta.label,
    windowHours: meta.hoursLabel,
    dayOfWeek,
    dayContext,
    targetEnergy,
    topGenres,
    nextRefreshAt: getNextCircadianRefreshAt(now),
  };
}
