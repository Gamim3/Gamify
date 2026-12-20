/*
 * Gamify Queue & Flow Engine — Daily Cuts Generator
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
} from "./energyMemoryStore";
import { buildUnplayedGems, getPlayHistory } from "./playHistory";
import { computePersistentSkipPenalty } from "./skipMemoryStore";
import {
  estimateTrackEnergy,
  isDontRecommendArtist,
  isDontRecommendTrack,
} from "./smartQueueEngine";

export type DailyMixKind =
  | "lookback"
  | "right_now"
  | "daily_discovery"
  | "familiar_comfort"
  | "cluster";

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
}

const DAILY_MIXES_V3_STORAGE_KEY = "gamify_daily_mixes_v3";
const MIX_TARGET_SIZE = 25;
const ARTIST_COOLDOWN = 3;

const CLUSTER_GRADIENTS = [
  "from-violet-600/35 via-fuchsia-600/20 to-[#11121d]",
  "from-sky-500/35 via-indigo-600/20 to-[#11121d]",
  "from-emerald-500/35 via-teal-600/20 to-[#11121d]",
];

const listeners = new Set<() => void>();
let cachedMixes: DailyMixCardData[] | null = null;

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

function isAllowedCandidate(track: Track): boolean {
  if (!track?.id) return false;
  if (isDontRecommendTrack(track.id)) return false;
  if (isDontRecommendArtist(track.artist)) return false;
  return true;
}

function scoreTrackWithSkipMemory(track: Track, baseScore: number, seedNoise: number): number {
  const skip = computePersistentSkipPenalty(track);
  // skip.total is negative (or 0)
  return baseScore + skip.total * 1.4 + seedNoise;
}

function seededUnitNoise(str: string, salt: number): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000) / 1000;
}

/**
 * Sequences a pool of candidate tracks using Gamify Harmonic Flow:
 * - Minimizes BPM jumps & favors compatible Camelot keys
 * - Enforces a minimum 3-track artist cooldown (no back-to-back same artist)
 */
export function sequenceMixWithFlow(
  candidates: Track[],
  limit = MIX_TARGET_SIZE
): Track[] {
  if (candidates.length <= 1) return candidates.slice(0, limit);
  const remaining = [...candidates];
  const result: Track[] = [remaining.shift()!];

  while (result.length < limit && remaining.length > 0) {
    const prev = result[result.length - 1];
    const prevKey = inferCamelotKey(prev);
    const prevBpm = prev.bpm && prev.bpm > 0 ? prev.bpm : null;
    const prevEnergy = estimateTrackEnergy(prev);
    const recentArtists = new Set(
      result
        .slice(-ARTIST_COOLDOWN)
        .map((t) => (t.artist || "").trim().toLowerCase())
        .filter(Boolean)
    );

    let bestIdx = 0;
    let bestScore = -Infinity;
    const windowSize = Math.min(remaining.length, 32);

    for (let i = 0; i < windowSize; i++) {
      const cand = remaining[i];
      const normArtist = (cand.artist || "").trim().toLowerCase();
      let score = -i * 0.4; // gently preserve priority ranking

      if (normArtist && recentArtists.has(normArtist)) {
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

function buildMixMeta(
  id: string,
  kind: DailyMixKind,
  title: string,
  subtitle: string,
  tagPrefix: string,
  accentGradient: string,
  tracks: Track[],
  generatedDate: string,
  timeBucket?: string
): DailyMixCardData {
  const covers: string[] = [];
  const seenCovers = new Set<string>();
  let bpmSum = 0;
  let bpmCount = 0;
  let energySum = 0;

  for (const t of tracks) {
    if (t.coverArtUrl && !seenCovers.has(t.coverArtUrl) && covers.length < 4) {
      seenCovers.add(t.coverArtUrl);
      covers.push(t.coverArtUrl);
    }
    if (typeof t.bpm === "number" && Number.isFinite(t.bpm) && t.bpm > 0) {
      bpmSum += t.bpm;
      bpmCount++;
    }
    energySum += estimateTrackEnergy(t);
  }

  const avgBpm = bpmCount > 0 ? Math.round(bpmSum / bpmCount) : null;
  const avgEnergy = tracks.length > 0 ? Math.round(energySum / tracks.length) : 55;
  const bpmPart = avgBpm ? `~${avgBpm} BPM · ` : "";
  const vibeTag = `${tagPrefix} · ${bpmPart}${tracks.length} tracks`;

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
    timeBucket,
  };
}

function buildRightNowMix(
  pool: Track[],
  now: Date,
  dateKey: string,
  salt: number
): DailyMixCardData {
  const bucket = getTimeOfDayBucket(now);
  const bucketLabel = getTimeOfDayBucketLabel(bucket);
  const circadianPts = getCircadianPresetPoints(now);
  const targetEnergy = Math.round((circadianPts[0] + circadianPts[1]) / 2);

  const scored = pool
    .map((t) => {
      const energyDiff = Math.abs(estimateTrackEnergy(t) - targetEnergy);
      const base = 50 - energyDiff * 0.9 + (t.starred ? 6 : 0);
      const noise = seededUnitNoise(`right_now:${t.id}:${dateKey}`, salt) * 14;
      return { t, score: scoreTrackWithSkipMemory(t, base, noise) };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, MIX_TARGET_SIZE * 2)
    .map((x) => x.t);

  const sequenced = sequenceMixWithFlow(scored, MIX_TARGET_SIZE);
  return buildMixMeta(
    "daily-right-now",
    "right_now",
    `Right Now · ${bucketLabel}`,
    `Tuned to your ${bucketLabel.toLowerCase()} energy profile (~${targetEnergy}% energy)`,
    bucketLabel,
    "from-orange-500/35 via-amber-500/20 to-[#11121d]",
    sequenced,
    dateKey,
    bucket
  );
}

function buildDailyDiscoveryMix(
  pool: Track[],
  dateKey: string,
  salt: number
): DailyMixCardData {
  const history = getPlayHistory();
  const recent72h = new Set(
    history
      .filter((ev) => Date.now() - ev.playedAt < 72 * 3600 * 1000)
      .map((ev) => ev.trackId)
  );
  const unplayedSet = new Set(buildUnplayedGems(pool, MIX_TARGET_SIZE * 3).map((t) => t.id));

  const scored = pool
    .map((t) => {
      const plays = t.plays ?? 0;
      let base = plays === 0 ? 42 : plays <= 2 ? 32 : Math.max(0, 18 - plays * 2);
      if (unplayedSet.has(t.id)) base += 18;
      if (recent72h.has(t.id)) base -= 35;
      const noise = seededUnitNoise(`discovery:${t.id}:${dateKey}`, salt) * 18;
      return { t, score: scoreTrackWithSkipMemory(t, base, noise) };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, MIX_TARGET_SIZE * 2)
    .map((x) => x.t);

  const sequenced = sequenceMixWithFlow(scored, MIX_TARGET_SIZE);
  return buildMixMeta(
    "daily-discovery",
    "daily_discovery",
    "Daily Discovery",
    "Fresh unheard gems & deep cuts tailored to your taste",
    "Fresh Cuts",
    "from-emerald-500/35 via-cyan-500/20 to-[#11121d]",
    sequenced,
    dateKey
  );
}

function buildFamiliarComfortMix(
  pool: Track[],
  dateKey: string,
  salt: number
): DailyMixCardData {
  const scored = pool
    .map((t) => {
      const plays = t.plays ?? 0;
      const base = (t.starred ? 35 : 0) + Math.min(45, plays * 3.5);
      const noise = seededUnitNoise(`familiar:${t.id}:${dateKey}`, salt) * 12;
      return { t, score: scoreTrackWithSkipMemory(t, base, noise) };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, MIX_TARGET_SIZE * 2)
    .map((x) => x.t);

  const sequenced = sequenceMixWithFlow(scored, MIX_TARGET_SIZE);
  return buildMixMeta(
    "daily-familiar",
    "familiar_comfort",
    "Familiar Comfort",
    "Your loved favorites & reliable go-to tracks in smooth flow",
    "Favorites",
    "from-rose-500/35 via-violet-600/20 to-[#11121d]",
    sequenced,
    dateKey
  );
}

function buildGenreClusterMixes(
  pool: Track[],
  dateKey: string,
  salt: number
): DailyMixCardData[] {
  const genreCounts = new Map<string, { label: string; tracks: Track[]; weight: number }>();
  for (const t of pool) {
    const rawGenre = (t.genre || "").trim();
    if (!rawGenre) continue;
    const key = rawGenre.toLowerCase();
    const cur = genreCounts.get(key) ?? { label: rawGenre, tracks: [], weight: 0 };
    cur.tracks.push(t);
    cur.weight += 1 + (t.plays ?? 0) * 0.4 + (t.starred ? 2 : 0);
    genreCounts.set(key, cur);
  }

  const topGenres = Array.from(genreCounts.values())
    .filter((g) => g.tracks.length >= 4)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 3);

  const mixes: DailyMixCardData[] = topGenres.map((g, idx) => {
    const scored = g.tracks
      .map((t) => {
        const base = 25 + (t.starred ? 12 : 0) + Math.min(20, (t.plays ?? 0) * 1.5);
        const noise = seededUnitNoise(`cluster:${g.label}:${t.id}:${dateKey}`, salt) * 16;
        return { t, score: scoreTrackWithSkipMemory(t, base, noise) };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, MIX_TARGET_SIZE * 2)
      .map((x) => x.t);

    const sequenced = sequenceMixWithFlow(scored, MIX_TARGET_SIZE);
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
    return buildMixMeta(
      `daily-cluster-${idx + 1}`,
      "cluster",
      `${g.label} Mix`,
      sampleArtists.length > 0 ? `Featuring ${sampleArtists.join(", ")}` : `Curated ${g.label} flow`,
      g.label,
      CLUSTER_GRADIENTS[idx % CLUSTER_GRADIENTS.length],
      sequenced,
      dateKey
    );
  });

  // Pad up to 3 cluster mixes if library has sparse genre tags using energy bands
  const fallbackBands = [
    { id: "daily-cluster-chill", title: "Chill & Mellow Mix", min: 0, max: 45, tag: "Chill" },
    { id: "daily-cluster-groove", title: "Mid-Tempo Groove Mix", min: 45, max: 72, tag: "Groove" },
    { id: "daily-cluster-high", title: "High-Energy Pulse Mix", min: 72, max: 100, tag: "High Energy" },
  ];
  let fbIdx = 0;
  while (mixes.length < 3 && fbIdx < fallbackBands.length && pool.length > 0) {
    const band = fallbackBands[fbIdx++];
    const matching = pool.filter((t) => {
      const e = estimateTrackEnergy(t);
      return e >= band.min && e <= band.max;
    });
    const sourcePool = matching.length >= 3 ? matching : pool;
    const sequenced = sequenceMixWithFlow(
      [...sourcePool]
        .sort(
          (a, b) =>
            seededUnitNoise(`${band.id}:${b.id}:${dateKey}`, salt) -
            seededUnitNoise(`${band.id}:${a.id}:${dateKey}`, salt)
        )
        .slice(0, MIX_TARGET_SIZE * 2),
      MIX_TARGET_SIZE
    );
    mixes.push(
      buildMixMeta(
        band.id,
        "cluster",
        band.title,
        `Harmonic ${band.tag.toLowerCase()} selection from your library`,
        band.tag,
        CLUSTER_GRADIENTS[(mixes.length) % CLUSTER_GRADIENTS.length],
        sequenced,
        dateKey
      )
    );
  }

  return mixes;
}

function persistDailyMixes(mixes: DailyMixCardData[]): void {
  cachedMixes = mixes;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(DAILY_MIXES_V3_STORAGE_KEY, JSON.stringify(mixes));
    } catch {
      // ignore quota errors
    }
  }
  emitMixesChanged();
}

export function generateDailyMixes(
  tracks: Track[],
  options?: { now?: Date; salt?: number }
): DailyMixCardData[] {
  const now = options?.now ?? new Date();
  const dateKey = getDateKey(now);
  const salt = options?.salt ?? 0;
  const pool = tracks.filter(isAllowedCandidate);
  if (pool.length === 0) return [];

  const mixes: DailyMixCardData[] = [
    buildRightNowMix(pool, now, dateKey, salt),
    buildDailyDiscoveryMix(pool, dateKey, salt),
    buildFamiliarComfortMix(pool, dateKey, salt),
    ...buildGenreClusterMixes(pool, dateKey, salt),
  ].filter((m) => m.trackIds.length > 0);

  return mixes;
}

export function loadOrGenerateDailyMixes(
  tracks: Track[],
  options?: { now?: Date }
): DailyMixCardData[] {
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

  const validTrackIds = new Set(tracks.filter(isAllowedCandidate).map((t) => t.id));
  if (
    cachedMixes &&
    cachedMixes.length > 0 &&
    cachedMixes[0].generatedDate === dateKey &&
    validTrackIds.size > 0
  ) {
    // Check if "Right Now" bucket shifted or any Don't Recommend tracks need pruning
    let dirty = false;
    const updated = cachedMixes.map((mix) => {
      if (mix.kind === "right_now" && mix.timeBucket !== currentBucket) {
        dirty = true;
        return buildRightNowMix(tracks.filter(isAllowedCandidate), now, dateKey, 0);
      }
      const filteredIds = mix.trackIds.filter((id) => validTrackIds.has(id));
      if (filteredIds.length !== mix.trackIds.length) {
        dirty = true;
        return { ...mix, trackIds: filteredIds };
      }
      return mix;
    });
    if (dirty) {
      persistDailyMixes(updated);
      return updated;
    }
    return cachedMixes;
  }

  const fresh = generateDailyMixes(tracks, { now });
  if (fresh.length > 0) {
    persistDailyMixes(fresh);
  }
  return fresh;
}

export function regenerateAllDailyMixes(
  tracks: Track[],
  now = new Date()
): DailyMixCardData[] {
  const fresh = generateDailyMixes(tracks, { now, salt: Date.now() % 100000 });
  persistDailyMixes(fresh);
  return fresh;
}

export function regenerateSingleDailyMix(
  mixId: string,
  tracks: Track[],
  now = new Date()
): DailyMixCardData[] {
  const existing = loadOrGenerateDailyMixes(tracks, { now });
  const freshAll = generateDailyMixes(tracks, { now, salt: Date.now() % 100000 });
  const replacement = freshAll.find((m) => m.id === mixId);
  if (!replacement) return existing;
  const next = existing.map((m) => (m.id === mixId ? replacement : m));
  persistDailyMixes(next);
  return next;
}

export function resetDailyMixesCacheForTest(): void {
  cachedMixes = null;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(DAILY_MIXES_V3_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  emitMixesChanged();
}
