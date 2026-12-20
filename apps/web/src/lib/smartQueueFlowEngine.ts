/*
 * Gamify Queue & Flow Engine — Linear Queue & Flow Shuffle Orchestrator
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

import type { ArtistSummary, Track } from "../types/music";
import { camelotCompatibility, inferCamelotKey } from "./deepMixEngine";
import { getPlayHistory } from "./playHistory";
import {
  AUTO_QUEUE_FROZEN_BUFFER,
  AUTO_QUEUE_RERANK_WINDOW,
  buildSanitizedDebugReport,
  classifyDontRecommendRejection,
  clearQueueRejectionLog,
  computeEnergyCurveScore,
  computeSessionFeedbackAdjustment,
  detectTrackLanguage,
  estimateTrackEnergy,
  extractTrackTags,
  foldedBpmDistance,
  getCachedSonicMatches,
  getDontRecommendPenalty,
  getEnergyCurveProfile,
  getLastQueueRejectionLog,
  getSessionFeedbackState,
  isNonFlatEnergyCurve,
  loadDontRecommend,
  mergeSonicMatches,
  recordQueueRejection,
  type EnergyCurveProfile,
  type QueueRejectionEntry,
  type QueueRejectionReasonCode,
  type SanitizedDebugReport,
  type SessionFeedbackState,
  type SmartQueueMode,
} from "./smartQueueEngine";

export {
  buildSanitizedDebugReport,
  clearQueueRejectionLog,
  getLastQueueRejectionLog,
  recordQueueRejection,
  type QueueRejectionEntry,
  type QueueRejectionReasonCode,
  type SanitizedDebugReport,
};

export type ShuffleMode = "off" | "smart" | "random";

export type QueueEngineMode = "gamify_flow" | "gamify_classic" | "server_native";

export const QUEUE_ENGINE_MODE_STORAGE_KEY = "gamify_queue_engine_mode_v1";
export const QUEUE_ENGINE_CHANGED_EVENT = "gamify:queue-engine-changed";

export type FlowAnchorMode = "lock_vibe" | "balanced" | "wander";

export const FLOW_ANCHOR_MODE_STORAGE_KEY = "gamify_flow_anchor_mode_v1";

export const FLOW_BASE_ARTIST_COOLDOWN = 6;
export const FLOW_BASE_ALBUM_COOLDOWN = 10;
export const FLOW_FRESHNESS_WINDOW_HOURS = 72;

export const FLOW_ANCHOR_WEIGHTS: Record<
  FlowAnchorMode,
  { seedWeight: number; liveWeight: number; label: string; description: string }
> = {
  lock_vibe: {
    seedWeight: 0.85,
    liveWeight: 0.15,
    label: "Stay Close",
    description: "85% original seed / 15% live track — stays tightly anchored to your starting mood",
  },
  balanced: {
    seedWeight: 0.6,
    liveWeight: 0.4,
    label: "Adaptive",
    description:
      "Adapts seed/live anchor ratio to your Discovery mode (Familiar 75/25 · Balanced 60/40 · Discover 40/60 · Deep Cuts 35/65)",
  },
  wander: {
    seedWeight: 0.25,
    liveWeight: 0.75,
    label: "Wander",
    description: "25% original seed / 75% live track — drifts organically with each new song",
  },
};

export const ADAPTIVE_DISCOVERY_WEIGHTS: Record<
  SmartQueueMode,
  { seedWeight: number; liveWeight: number }
> = {
  familiar: { seedWeight: 0.75, liveWeight: 0.25 },
  balanced: { seedWeight: 0.6, liveWeight: 0.4 },
  discover: { seedWeight: 0.4, liveWeight: 0.6 },
  deep_cuts: { seedWeight: 0.35, liveWeight: 0.65 },
};

export const QUEUE_ENGINE_LABELS: Record<
  QueueEngineMode,
  { shortLabel: string; label: string; description: string }
> = {
  gamify_flow: {
    shortLabel: "Flow",
    label: "Gamify Flow",
    description: "Dual-anchor blending, adaptive artist cooldowns, 72h freshness & harmonic/tempo staircase",
  },
  gamify_classic: {
    shortLabel: "Classic",
    label: "Gamify Classic",
    description: "Classic Gamify multi-signal smart queue scoring",
  },
  server_native: {
    shortLabel: "Native",
    label: "Navidrome / AudioMuse-AI",
    description: "Direct server recommendation order with Don't Recommend filtering",
  },
};

let flowSessionSeed: Track | null = null;
const flowListeners = new Set<() => void>();
let isDispatchingEngineEvent = false;

function notifyFlowListeners(): void {
  for (const listener of flowListeners) {
    try {
      listener();
    } catch {
      // ignore subscriber errors
    }
  }
}

export function subscribeFlowEngine(listener: () => void): () => void {
  flowListeners.add(listener);
  return () => {
    flowListeners.delete(listener);
  };
}

function isValidQueueEngineMode(val: unknown): val is QueueEngineMode {
  return val === "gamify_flow" || val === "gamify_classic" || val === "server_native";
}

function isValidFlowAnchorMode(val: unknown): val is FlowAnchorMode {
  return val === "lock_vibe" || val === "balanced" || val === "wander";
}

export function loadQueueEngineMode(): QueueEngineMode {
  if (typeof localStorage === "undefined") return "gamify_flow";
  try {
    const raw = localStorage.getItem(QUEUE_ENGINE_MODE_STORAGE_KEY);
    if (isValidQueueEngineMode(raw)) {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return "gamify_flow";
}

export function saveQueueEngineMode(mode: QueueEngineMode): QueueEngineMode {
  const safeMode: QueueEngineMode = isValidQueueEngineMode(mode) ? mode : "gamify_flow";
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(QUEUE_ENGINE_MODE_STORAGE_KEY, safeMode);
    } catch {
      // ignore storage errors
    }
  }
  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    isDispatchingEngineEvent = true;
    try {
      window.dispatchEvent(new CustomEvent(QUEUE_ENGINE_CHANGED_EVENT, { detail: safeMode }));
    } finally {
      isDispatchingEngineEvent = false;
    }
  }
  notifyFlowListeners();
  return safeMode;
}

// Listen to SettingsModal / external engine mode switches
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener(QUEUE_ENGINE_CHANGED_EVENT, (evt: Event) => {
    if (isDispatchingEngineEvent) return;
    const detail = (evt as CustomEvent<unknown>).detail;
    if (isValidQueueEngineMode(detail) && typeof localStorage !== "undefined") {
      try {
        if (localStorage.getItem(QUEUE_ENGINE_MODE_STORAGE_KEY) !== detail) {
          localStorage.setItem(QUEUE_ENGINE_MODE_STORAGE_KEY, detail);
        }
      } catch {
        // ignore storage errors
      }
    }
    notifyFlowListeners();
  });
}

export function loadFlowAnchorMode(): FlowAnchorMode {
  if (typeof localStorage === "undefined") return "balanced";
  try {
    const raw = localStorage.getItem(FLOW_ANCHOR_MODE_STORAGE_KEY);
    if (isValidFlowAnchorMode(raw)) {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return "balanced";
}

export function saveFlowAnchorMode(mode: FlowAnchorMode): FlowAnchorMode {
  const safeMode: FlowAnchorMode = isValidFlowAnchorMode(mode) ? mode : "balanced";
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(FLOW_ANCHOR_MODE_STORAGE_KEY, safeMode);
    } catch {
      // ignore storage errors
    }
  }
  notifyFlowListeners();
  return safeMode;
}

export function getFlowAnchorWeights(
  mode: FlowAnchorMode = loadFlowAnchorMode(),
  smartQueueMode?: SmartQueueMode
): {
  seedWeight: number;
  liveWeight: number;
} {
  if (mode === "balanced" && smartQueueMode && ADAPTIVE_DISCOVERY_WEIGHTS[smartQueueMode]) {
    const adaptive = ADAPTIVE_DISCOVERY_WEIGHTS[smartQueueMode];
    return { seedWeight: adaptive.seedWeight, liveWeight: adaptive.liveWeight };
  }
  const entry = FLOW_ANCHOR_WEIGHTS[mode] ?? FLOW_ANCHOR_WEIGHTS.balanced;
  return { seedWeight: entry.seedWeight, liveWeight: entry.liveWeight };
}

export function setFlowSessionSeed(track: Track | null): void {
  flowSessionSeed = track;
  notifyFlowListeners();
}

export function getFlowSessionSeed(): Track | null {
  return flowSessionSeed;
}

export interface ArtistCooldownStats {
  isFavorite?: boolean;
  playCount?: number;
  rating?: number;
  albumCount?: number;
}

/**
 * Dynamically computes the artist cooldown gap (in tracks) before the same artist may repeat.
 * - Favorited, top-listened (`playCount >= 15`), high-rated (`rating >= 4`), or large-catalog
 *   (`albumCount >= 4`) artists relax down to **3–4 tracks** (never back-to-back!).
 * - Minor / unrated artists hold **6–8 track** cooldowns.
 */
export function computeAdaptiveArtistCooldown(
  _artistName: string,
  stats: ArtistCooldownStats = {}
): number {
  const isFavorite = stats.isFavorite === true;
  const playCount =
    typeof stats.playCount === "number" && Number.isFinite(stats.playCount)
      ? Math.max(0, stats.playCount)
      : 0;
  const rating =
    typeof stats.rating === "number" && Number.isFinite(stats.rating)
      ? Math.max(0, Math.min(5, stats.rating))
      : 0;
  const albumCount =
    typeof stats.albumCount === "number" && Number.isFinite(stats.albumCount)
      ? Math.max(0, Math.floor(stats.albumCount))
      : 0;

  let relaxation = 0;
  if (isFavorite) relaxation += 2;
  if (rating >= 5) relaxation += 2.5;
  else if (rating >= 4) relaxation += 2;
  if (playCount >= 15) relaxation += 2;
  else if (playCount >= 8) relaxation += 1;
  if (albumCount >= 8) relaxation += 2.5;
  else if (albumCount >= 4) relaxation += 2;

  if (relaxation >= 2) {
    // Favored / high-rated / top-listened / large-catalog -> 3 to 4 tracks (never < 3)
    const relaxed = Math.round(FLOW_BASE_ARTIST_COOLDOWN - relaxation);
    return Math.max(3, Math.min(4, relaxed));
  }

  // Minor / unrated / low-rated artists -> hold 6 to 8 tracks
  if (rating > 0 && rating <= 2) {
    return 8;
  }
  if (playCount === 0 && albumCount <= 1 && !isFavorite) {
    return 7;
  }
  return FLOW_BASE_ARTIST_COOLDOWN;
}

export function deriveArtistStatsMap(
  catalog: Track[],
  artists?: ArtistSummary[]
): Map<string, ArtistCooldownStats> {
  const map = new Map<
    string,
    { isFavorite: boolean; playCount: number; rating: number; albums: Set<string>; albumCountOverride: number }
  >();

  const ensure = (rawName: string) => {
    const key = rawName.trim().toLowerCase();
    let entry = map.get(key);
    if (!entry) {
      entry = { isFavorite: false, playCount: 0, rating: 0, albums: new Set(), albumCountOverride: 0 };
      map.set(key, entry);
    }
    return entry;
  };

  if (artists) {
    for (const a of artists) {
      if (!a.name?.trim()) continue;
      const entry = ensure(a.name);
      if ((a as { starred?: boolean }).starred) entry.isFavorite = true;
      if (typeof a.albumCount === "number" && a.albumCount > entry.albumCountOverride) {
        entry.albumCountOverride = a.albumCount;
      }
    }
  }

  for (const t of catalog) {
    if (!t.artist?.trim()) continue;
    const entry = ensure(t.artist);
    if (t.starred) entry.isFavorite = true;
    if (typeof t.plays === "number" && Number.isFinite(t.plays)) {
      entry.playCount += Math.max(0, t.plays);
    }
    if (typeof t.rating === "number" && Number.isFinite(t.rating) && t.rating > entry.rating) {
      entry.rating = t.rating;
    }
    const albKey = (t.albumId || t.album || "").trim().toLowerCase();
    if (albKey) entry.albums.add(albKey);
  }

  const out = new Map<string, ArtistCooldownStats>();
  for (const [key, v] of map.entries()) {
    out.set(key, {
      isFavorite: v.isFavorite,
      playCount: v.playCount,
      rating: v.rating,
      albumCount: Math.max(v.albumCountOverride, v.albums.size),
    });
  }
  return out;
}

/**
 * Computes a 72-hour recency decay penalty map (`trackId -> 0..52`) from timestamped play history.
 */
export function build72hFreshnessPenaltyMap(nowMs = Date.now()): Map<string, number> {
  const penalties = new Map<string, number>();
  const cutoff = nowMs - FLOW_FRESHNESS_WINDOW_HOURS * 3_600_000;
  const history = getPlayHistory(cutoff);
  for (const ev of history) {
    const ageHours = Math.max(0, (nowMs - ev.playedAt) / 3_600_000);
    if (ageHours > FLOW_FRESHNESS_WINDOW_HOURS) continue;
    // Smooth exponential-like decay over 72h: ~52 (<2h), ~32 (6h), ~20 (24h), ~10 (48h), ~4 (72h)
    let penalty: number;
    if (ageHours <= 2) penalty = 52;
    else if (ageHours <= 12) penalty = Math.round(44 - ((ageHours - 2) / 10) * 16);
    else if (ageHours <= 36) penalty = Math.round(28 - ((ageHours - 12) / 24) * 14);
    else penalty = Math.round(14 - ((ageHours - 36) / 36) * 10);

    const prev = penalties.get(ev.trackId) ?? 0;
    if (penalty > prev) {
      penalties.set(ev.trackId, Math.max(0, penalty));
    }
  }
  return penalties;
}

function countSetOverlap(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const item of a) {
    if (b.has(item)) n++;
  }
  return n;
}

function isMultiLanguageContext(tracks: Array<Track | null | undefined>): boolean {
  const langs = new Set<string>();
  for (const t of tracks) {
    if (!t) continue;
    langs.add(detectTrackLanguage(t));
    if (langs.size >= 2) return true;
  }
  return false;
}

/**
 * Single-anchor similarity score between `candidate` and `reference` track.
 */
export function computeTrackSimilarity(
  candidate: Track,
  reference: Track,
  options?: { relaxLanguage?: boolean; deferBpmBoost?: boolean }
): number {
  let score = 0;
  const refTags = extractTrackTags(reference);
  const candTags = extractTrackTags(candidate);

  const moodOverlap = countSetOverlap(refTags.moods, candTags.moods);
  if (moodOverlap > 0) score += Math.min(26, moodOverlap * 16);

  const genreOverlap = countSetOverlap(refTags.genres, candTags.genres);
  if (genreOverlap > 0) score += Math.min(28, genreOverlap * 16);

  const customOverlap = countSetOverlap(refTags.custom, candTags.custom);
  if (customOverlap > 0) score += Math.min(20, customOverlap * 12);

  // Energy proximity
  const energyDiff = Math.abs(estimateTrackEnergy(reference) - estimateTrackEnergy(candidate));
  score += Math.max(-14, Math.round(22 - energyDiff * 0.55));

  // Harmonic compatibility
  const harmonic = camelotCompatibility(inferCamelotKey(reference), inferCamelotKey(candidate));
  if (harmonic === "exact") score += 14;
  else if (harmonic === "adjacent") score += 11;
  else if (harmonic === "relative") score += 8;

  // Tempo proximity (folded for half/double-time)
  const bpmDiff = foldedBpmDistance(reference.bpm, candidate.bpm);
  const bpmScale = options?.deferBpmBoost ? 0.5 : 1.0;
  if (bpmDiff <= 12) {
    score += Math.round((14 - bpmDiff * 0.5) * bpmScale);
  } else if (bpmDiff > 25) {
    score -= Math.round(14 * bpmScale);
  }

  // Era cohesion
  if (reference.year && candidate.year && reference.year > 1900 && candidate.year > 1900) {
    const yearDiff = Math.abs(reference.year - candidate.year);
    if (yearDiff <= 5) score += 8;
    else if (yearDiff <= 12) score += 4;
    else if (yearDiff >= 25) score -= 4;
  }

  // Language cohesion (auto-relaxed for multi-language sessions)
  if (!options?.relaxLanguage) {
    const refLang = detectTrackLanguage(reference);
    const candLang = detectTrackLanguage(candidate);
    if (refLang === candLang) score += 18;
    else score -= 18;
  }

  return score;
}

/**
 * Dual-Anchor Blending:
 * `seedWeight * sim(candidate, originalSeed) + liveWeight * sim(candidate, currentTrack)`
 */
export function computeDualAnchorSimilarity(
  candidate: Track,
  originalSeed: Track | null,
  currentTrack: Track | null,
  anchorMode: FlowAnchorMode = loadFlowAnchorMode(),
  options?: { relaxLanguage?: boolean; deferBpmBoost?: boolean; smartQueueMode?: SmartQueueMode }
): {
  blended: number;
  seedSim: number;
  liveSim: number;
  seedWeight: number;
  liveWeight: number;
} {
  const { seedWeight, liveWeight } = getFlowAnchorWeights(anchorMode, options?.smartQueueMode);
  if (!originalSeed && !currentTrack) {
    return { blended: 0, seedSim: 0, liveSim: 0, seedWeight, liveWeight };
  }
  const effSeed = originalSeed ?? currentTrack!;
  const effLive = currentTrack ?? originalSeed!;
  const seedSim = computeTrackSimilarity(candidate, effSeed, options);
  const liveSim =
    effLive.id === effSeed.id ? seedSim : computeTrackSimilarity(candidate, effLive, options);
  const blended = seedWeight * seedSim + liveWeight * liveSim;
  return { blended, seedSim, liveSim, seedWeight, liveWeight };
}

export interface FlowStaircaseStepResult {
  score: number;
  bpmDiff: number;
  energyDiff: number;
  harmonic: ReturnType<typeof camelotCompatibility>;
}

/**
 * Pairwise Harmonic & Tempo Staircase step scorer:
 * - Rewards Camelot exact / ±1 adjacent / relative harmonic bridges
 * - Rewards smooth `<= 12 BPM` transitions and strongly penalizes `> 25 BPM` whiplash
 * - Rewards AudioMuse-AI sonic bridge links and era/language cohesion (auto-relaxed when multi-language)
 */
export function scoreFlowStaircaseStep(
  prev: Track,
  candidate: Track,
  options?: {
    prevSonicIds?: ReadonlySet<string>;
    relaxLanguage?: boolean;
    deferBpmBoost?: boolean;
  }
): FlowStaircaseStepResult {
  let score = 0;
  const bpmDiff = foldedBpmDistance(prev.bpm, candidate.bpm);
  const energyDiff = Math.abs(estimateTrackEnergy(prev) - estimateTrackEnergy(candidate));
  const harmonic = camelotCompatibility(inferCamelotKey(prev), inferCamelotKey(candidate));

  // Harmonic Camelot wheel continuity
  if (harmonic === "exact") score += 18;
  else if (harmonic === "adjacent") score += 16;
  else if (harmonic === "relative") score += 11;
  else score -= 6;

  // Tempo staircase: reward <= 12 BPM smooth steps, penalize > 25 BPM whiplash
  const bpmScale = options?.deferBpmBoost ? 0.6 : 1.0;
  if (bpmDiff <= 6) score += Math.round(24 * bpmScale);
  else if (bpmDiff <= 12) score += Math.round(18 * bpmScale);
  else if (bpmDiff <= 18) score += Math.round(4 * bpmScale);
  else if (bpmDiff <= 25) score -= Math.round(8 * bpmScale);
  else score -= Math.round(34 * bpmScale);

  // Energy continuity
  if (energyDiff <= 14) score += 14;
  else if (energyDiff <= 24) score += 6;
  else if (energyDiff > 36) score -= 14;

  // AudioMuse-AI sonic bridge directly from previous track
  if (options?.prevSonicIds?.has(candidate.id)) {
    score += 34;
  }

  // Era proximity
  if (prev.year && candidate.year && prev.year > 1900 && candidate.year > 1900) {
    const yearDiff = Math.abs(prev.year - candidate.year);
    if (yearDiff <= 5) score += 8;
    else if (yearDiff <= 12) score += 4;
  }

  // Language cohesion (auto-relaxed when multi-language)
  if (!options?.relaxLanguage) {
    const prevLang = detectTrackLanguage(prev);
    const candLang = detectTrackLanguage(candidate);
    if (prevLang === candLang) score += 16;
    else score -= 18;
  }

  return { score, bpmDiff, energyDiff, harmonic };
}

function computeModeBonus(candidate: Track, mode: SmartQueueMode): number {
  const plays = typeof candidate.plays === "number" && Number.isFinite(candidate.plays) ? candidate.plays : 0;
  switch (mode) {
    case "familiar":
      return Math.min(22, plays * 1.6) + (candidate.starred ? 10 : 0);
    case "discover":
      return (plays === 0 ? 30 : plays <= 2 ? 20 : plays >= 8 ? -16 : 0) + (candidate.starred ? -6 : 0);
    case "deep_cuts":
      return (plays <= 4 ? 26 : -Math.min(18, (plays - 4) * 1.5)) + (candidate.starred ? -4 : 0);
    case "balanced":
    default:
      return (plays <= 3 ? 8 : plays >= 20 ? -4 : 0) + (candidate.starred ? 3 : 0);
  }
}

export interface FlowQueueOptions {
  originalSeed?: Track | null;
  anchorMode?: FlowAnchorMode;
  artists?: ArtistSummary[];
  energyCurve?: EnergyCurveProfile | null;
  sessionFeedback?: SessionFeedbackState | null;
  sessionDepth?: number;
  nowMs?: number;
  jitter?: number;
}

/**
 * Builds a Gamify Flow queue batch using Dual-Anchor blending, Adaptive Artist/Album Cooldowns,
 * 72h Freshness Decay, and the Harmonic & Tempo Staircase Sequencer.
 */
export function buildFlowQueueBatch(
  seed: Track | null,
  catalog: Track[],
  existingQueue: Track[],
  relatedTracks: Track[],
  mode: SmartQueueMode = "balanced",
  count = 12,
  options: FlowQueueOptions = {}
): Track[] {
  if (catalog.length === 0 || count <= 0) return [];

  const dontRec = loadDontRecommend();
  const existingIds = new Set(existingQueue.slice(-48).map((t) => t.id));
  if (seed) existingIds.add(seed.id);
  clearQueueRejectionLog();

  const originalSeed = options.originalSeed !== undefined ? options.originalSeed : (flowSessionSeed ?? seed);
  const anchorMode = options.anchorMode ?? loadFlowAnchorMode();
  const activeCurve =
    options.energyCurve !== undefined ? options.energyCurve : getEnergyCurveProfile();
  const feedback =
    options.sessionFeedback !== undefined ? options.sessionFeedback : getSessionFeedbackState();
  const baseDepth = options.sessionDepth ?? feedback?.sessionTrackDepth ?? 0;
  const deferBpmBoost =
    isNonFlatEnergyCurve(activeCurve) || mode === "discover" || mode === "deep_cuts";

  const combinedSonic = mergeSonicMatches(
    relatedTracks,
    getCachedSonicMatches(seed?.id),
    originalSeed && originalSeed.id !== seed?.id ? getCachedSonicMatches(originalSeed.id) : []
  );
  const sonicMatchRanks = new Map<string, number>();
  combinedSonic.forEach((t, idx) => {
    if (!sonicMatchRanks.has(t.id)) sonicMatchRanks.set(t.id, idx);
  });
  const relatedArtistNames = new Set(combinedSonic.map((t) => (t.artist || "").toLowerCase()));

  const recordDuplicate = (t: Track) => {
    recordQueueRejection({
      trackId: t.id,
      title: t.title,
      artist: t.artist,
      bpm: typeof t.bpm === "number" && Number.isFinite(t.bpm) ? t.bpm : null,
      key: inferCamelotKey(t),
      score: 0,
      reasonCode: "DUPLICATE_IN_QUEUE",
      detail: "Already present in recent queue window",
    });
  };

  const candidatesRaw: Track[] = [
    ...combinedSonic.filter((t) => {
      if (existingIds.has(t.id)) {
        recordDuplicate(t);
        return false;
      }
      return true;
    }),
    ...catalog.filter((t) => {
      if (existingIds.has(t.id)) {
        if (!seed || t.id !== seed.id) recordDuplicate(t);
        return false;
      }
      return true;
    }),
  ];
  const seenIds = new Set<string>();
  const uniquePool: Track[] = [];
  for (const t of candidatesRaw) {
    if (seenIds.has(t.id)) continue;
    const dontRecRejection = classifyDontRecommendRejection(t, dontRec);
    if (dontRecRejection || getDontRecommendPenalty(t, dontRec) > 0) {
      recordQueueRejection({
        trackId: t.id,
        title: t.title,
        artist: t.artist,
        bpm: typeof t.bpm === "number" && Number.isFinite(t.bpm) ? t.bpm : null,
        key: inferCamelotKey(t),
        score: -1000,
        reasonCode: dontRecRejection?.reasonCode ?? "DONT_RECOMMEND_TRACK",
        detail: dontRecRejection?.detail ?? "Filtered by Don't Recommend list",
      });
      seenIds.add(t.id);
      continue;
    }
    seenIds.add(t.id);
    uniquePool.push(t);
  }
  if (uniquePool.length === 0) return [];

  const artistStatsMap = deriveArtistStatsMap(catalog, options.artists);
  const freshnessMap = build72hFreshnessPenaltyMap(options.nowMs ?? Date.now());
  const relaxLanguage = isMultiLanguageContext([
    originalSeed,
    seed,
    ...existingQueue.slice(-4),
  ]);

  const jitterScale = typeof options.jitter === "number" ? options.jitter : 6;
  const scoredPool = uniquePool.map((cand) => {
    const dual = computeDualAnchorSimilarity(cand, originalSeed, seed, anchorMode, {
      relaxLanguage,
      deferBpmBoost,
      smartQueueMode: mode,
    });
    let baseScore = 40 + dual.blended + (jitterScale > 0 ? Math.random() * jitterScale : 0);

    const sonicRank = sonicMatchRanks.get(cand.id);
    if (sonicRank !== undefined) {
      baseScore += Math.max(36, Math.round(68 - sonicRank * 1.3));
    } else if (relatedArtistNames.has((cand.artist || "").toLowerCase())) {
      baseScore += 18;
    }

    const normArtist = (cand.artist || "").trim().toLowerCase();
    const aStats = artistStatsMap.get(normArtist);
    const artistCooldown = computeAdaptiveArtistCooldown(cand.artist || "", aStats);

    // 72h freshness decay (softened for favored / high-rated / large-catalog artists)
    const rawFreshness = freshnessMap.get(cand.id) ?? 0;
    const freshnessScale = artistCooldown <= 4 ? 0.55 : 1.0;
    const appliedFreshnessPenalty = Math.round(rawFreshness * freshnessScale);
    baseScore -= appliedFreshnessPenalty;

    if (feedback) {
      baseScore += computeSessionFeedbackAdjustment(cand, feedback, {
        energyCurve: activeCurve ?? getEnergyCurveProfile(),
        mode,
      });
    }
    baseScore += computeModeBonus(cand, mode);

    return {
      track: cand,
      baseScore,
      artistCooldown,
      appliedFreshnessPenalty,
      lastScore: baseScore,
      dominantReason: (appliedFreshnessPenalty >= 18
        ? { reasonCode: "RECENT_72H_DECAY" as QueueRejectionReasonCode, detail: `Played within 72h (-${appliedFreshnessPenalty} pts)` }
        : null) as { reasonCode: QueueRejectionReasonCode; detail: string } | null,
    };
  });

  // Greedy Harmonic & Tempo Staircase sequencer with adaptive artist/album cooldowns
  const remaining = [...scoredPool];
  const picked: Track[] = [];
  const timeline: Track[] = [...existingQueue.slice(-16)];
  if (seed && timeline[timeline.length - 1]?.id !== seed.id) {
    timeline.push(seed);
  }

  while (picked.length < count && remaining.length > 0) {
    const prev = timeline[timeline.length - 1] ?? null;
    const prevSonicIds = new Set((prev ? getCachedSonicMatches(prev.id) : []).map((t) => t.id));
    const slotDepth = baseDepth + picked.length;

    let bestIdx = 0;
    let bestScore = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i];
      const { track: cand, baseScore, artistCooldown } = item;
      let score = baseScore;
      let reason: { reasonCode: QueueRejectionReasonCode; detail: string } | null =
        item.appliedFreshnessPenalty >= 18
          ? { reasonCode: "RECENT_72H_DECAY", detail: `Played within 72h (-${item.appliedFreshnessPenalty} pts)` }
          : null;

      if (prev) {
        const step = scoreFlowStaircaseStep(prev, cand, {
          prevSonicIds,
          relaxLanguage,
          deferBpmBoost,
        });
        score += step.score;
        if (step.bpmDiff > 25 && !reason) {
          reason = {
            reasonCode: "BPM_WHIPLASH",
            detail: `Δ${Math.round(step.bpmDiff)} BPM jump exceeds 25 BPM staircase limit`,
          };
        }
      }

      if (activeCurve) {
        score += computeEnergyCurveScore(cand, activeCurve, slotDepth);
      }

      // Adaptive Artist Cooldown (never back-to-back!)
      const candArtist = (cand.artist || "").trim().toLowerCase();
      if (candArtist) {
        for (let dist = 1; dist <= artistCooldown && timeline.length - dist >= 0; dist++) {
          const histArtist = (timeline[timeline.length - dist]?.artist || "").trim().toLowerCase();
          if (histArtist === candArtist) {
            const penalty =
              dist === 1
                ? 140
                : Math.round(28 + (1 - (dist - 1) / artistCooldown) * 62);
            score -= penalty;
            reason = {
              reasonCode: "ARTIST_COOLDOWN",
              detail: `Artist "${cand.artist}" played ${dist} track${dist === 1 ? "" : "s"} ago (cooldown ${artistCooldown}t, -${penalty} pts)`,
            };
            break;
          }
        }
      }

      // 10-track Album Cooldown
      const candAlbum = (cand.albumId || cand.album || "").trim().toLowerCase();
      if (candAlbum) {
        for (let dist = 1; dist <= FLOW_BASE_ALBUM_COOLDOWN && timeline.length - dist >= 0; dist++) {
          const histTrack = timeline[timeline.length - dist];
          const histAlbum = (histTrack?.albumId || histTrack?.album || "").trim().toLowerCase();
          if (histAlbum === candAlbum) {
            const ratio = 1 - (dist - 1) / FLOW_BASE_ALBUM_COOLDOWN;
            const penalty = Math.round(18 + ratio * 52);
            score -= penalty;
            if (!reason) {
              reason = {
                reasonCode: "ALBUM_COOLDOWN",
                detail: `Album "${cand.album || candAlbum}" played ${dist} track${dist === 1 ? "" : "s"} ago (-${penalty} pts)`,
              };
            }
            break;
          }
        }
      }

      item.lastScore = score;
      if (reason) item.dominantReason = reason;

      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    const [chosen] = remaining.splice(bestIdx, 1);
    picked.push(chosen.track);
    timeline.push(chosen.track);
  }

  // Record unpicked candidates (cooldown, 72h decay, BPM whiplash, or below cutoff)
  const sortedRemaining = [...remaining].sort((a, b) => b.lastScore - a.lastScore);
  for (const item of sortedRemaining) {
    const reason = item.dominantReason ?? {
      reasonCode: "BELOW_CUTOFF" as QueueRejectionReasonCode,
      detail: `Scored ${Math.round(item.lastScore)} — below top ${count} Flow cutoff`,
    };
    recordQueueRejection({
      trackId: item.track.id,
      title: item.track.title,
      artist: item.track.artist,
      bpm: typeof item.track.bpm === "number" && Number.isFinite(item.track.bpm) ? item.track.bpm : null,
      key: inferCamelotKey(item.track),
      score: Math.round(item.lastScore),
      reasonCode: reason.reasonCode,
      detail: reason.detail,
    });
  }

  return picked;
}

export interface RerankFlowTailOptions {
  manualTrackIds?: ReadonlySet<string>;
  sonicMatches?: Track[];
  originalSeed?: Track | null;
  anchorMode?: FlowAnchorMode;
  artists?: ArtistSummary[];
  catalog?: Track[];
  sessionFeedback?: SessionFeedbackState;
  energyCurve?: EnergyCurveProfile;
  sessionDepth?: number;
  frozenBufferCount?: number;
  maxRerankWindow?: number;
  mode?: SmartQueueMode;
}

/**
 * Re-ranks steerable `#4+` tracks in Gamify Flow mode using Dual-Anchor blending,
 * Adaptive Artist/Album Cooldowns, and the Harmonic & Tempo Staircase Sequencer.
 * Strictly preserves `AUTO_QUEUE_FROZEN_BUFFER = 3` and `AUTO_QUEUE_RERANK_WINDOW = 24`.
 */
export interface ContextWindowAnalysis {
  isOutlier: boolean;
  reason: string | null;
  neighborCohesion: number;
  currentFit: number;
  lookbackCount: number;
  lookaheadCount: number;
  cohesiveAnchor: Track | null;
}

/**
 * Inspects a ±2 track context window around `currentIndex` to detect if the current track
 * is an odd-one-out outlier compared to its surrounding neighbors.
 */
export function detectContextOutlier(
  queue: Track[],
  currentIndex: number
): ContextWindowAnalysis {
  if (!queue.length || currentIndex < 0 || currentIndex >= queue.length) {
    return {
      isOutlier: false,
      reason: null,
      neighborCohesion: 0,
      currentFit: 0,
      lookbackCount: 0,
      lookaheadCount: 0,
      cohesiveAnchor: null,
    };
  }
  const current = queue[currentIndex];
  const back: Track[] = [];
  for (let i = Math.max(0, currentIndex - 2); i < currentIndex; i++) {
    if (queue[i]) back.push(queue[i]);
  }
  const ahead: Track[] = [];
  for (let i = currentIndex + 1; i <= Math.min(queue.length - 1, currentIndex + 2); i++) {
    if (queue[i]) ahead.push(queue[i]);
  }
  const neighbors = [...back, ...ahead];
  if (neighbors.length < 2) {
    return {
      isOutlier: false,
      reason: null,
      neighborCohesion: 0,
      currentFit: 0,
      lookbackCount: back.length,
      lookaheadCount: ahead.length,
      cohesiveAnchor: back[back.length - 1] ?? null,
    };
  }

  let pairSum = 0;
  let pairCount = 0;
  for (let i = 0; i < neighbors.length; i++) {
    for (let j = i + 1; j < neighbors.length; j++) {
      pairSum += computeTrackSimilarity(neighbors[i], neighbors[j]);
      pairCount += 1;
    }
  }
  const neighborCohesion = pairCount > 0 ? Math.round((pairSum / pairCount) * 10) / 10 : 0;

  let fitSum = 0;
  for (const n of neighbors) {
    fitSum += computeTrackSimilarity(current, n);
  }
  const currentFit = Math.round((fitSum / neighbors.length) * 10) / 10;

  const avgNeighborBpm = (() => {
    const bpms = neighbors.map((n) => n.bpm).filter((b): b is number => Boolean(b && b >= 40));
    return bpms.length > 0 ? bpms.reduce((a, b) => a + b, 0) / bpms.length : null;
  })();
  const largeBpmJump =
    Boolean(current.bpm && current.bpm >= 40 && avgNeighborBpm !== null) &&
    foldedBpmDistance(current.bpm, avgNeighborBpm!) > 30;

  const isLowFitOutlier = neighborCohesion >= 24 && currentFit < neighborCohesion * 0.55;
  const isBpmOutlier = largeBpmJump && currentFit < 18;
  const isOutlier = isLowFitOutlier || isBpmOutlier;
  const reason = isLowFitOutlier
    ? `Fit ${currentFit} vs neighbor cohesion ${neighborCohesion}`
    : isBpmOutlier
      ? `Large BPM jump (${Math.round(current.bpm ?? 0)} vs ~${Math.round(avgNeighborBpm ?? 0)} BPM)`
      : null;

  const cohesiveAnchor = back[back.length - 1] ?? ahead[0] ?? null;

  return {
    isOutlier,
    reason,
    neighborCohesion,
    currentFit,
    lookbackCount: back.length,
    lookaheadCount: ahead.length,
    cohesiveAnchor,
  };
}

function scoreLookaheadBridge(prev: Track | null, cand: Track, nextPinned: Track | null): number {
  if (!prev || !nextPinned) return 0;
  let bonus = 0;
  if (prev.bpm && prev.bpm >= 40 && cand.bpm && cand.bpm >= 40 && nextPinned.bpm && nextPinned.bpm >= 40) {
    const lo = Math.min(prev.bpm, nextPinned.bpm);
    const hi = Math.max(prev.bpm, nextPinned.bpm);
    if (cand.bpm >= lo - 6 && cand.bpm <= hi + 6) {
      bonus += 10;
    } else if (foldedBpmDistance(cand.bpm, nextPinned.bpm) > 25) {
      bonus -= 8;
    }
  }
  const nextHarmonic = camelotCompatibility(inferCamelotKey(cand), inferCamelotKey(nextPinned));
  if (nextHarmonic === "exact" || nextHarmonic === "adjacent") bonus += 8;
  else if (nextHarmonic === "relative") bonus += 5;
  return bonus;
}

export function rerankFlowQueueTail(
  queue: Track[],
  activeIndex: number,
  options: RerankFlowTailOptions = {}
): Track[] {
  if (activeIndex < -1 || queue.length <= activeIndex + 2) return [...queue];

  const safeActiveIdx = Math.max(-1, Math.min(queue.length - 1, activeIndex));
  const frozenCount =
    typeof options.frozenBufferCount === "number" && Number.isFinite(options.frozenBufferCount)
      ? Math.max(0, Math.floor(options.frozenBufferCount))
      : AUTO_QUEUE_FROZEN_BUFFER;
  const maxMovableWindow =
    typeof options.maxRerankWindow === "number" && Number.isFinite(options.maxRerankWindow)
      ? Math.max(1, Math.floor(options.maxRerankWindow))
      : AUTO_QUEUE_RERANK_WINDOW;

  const head = queue.slice(0, safeActiveIdx + 1);
  const frozenStart = safeActiveIdx + 1;
  const frozenEnd = Math.min(queue.length, frozenStart + frozenCount);
  const frozenSlice = queue.slice(frozenStart, frozenEnd);

  const movableStart = frozenEnd;
  const movableEnd = Math.min(queue.length, movableStart + maxMovableWindow);
  const tail = queue.slice(movableStart, movableEnd);
  const afterWindow = queue.slice(movableEnd);
  if (tail.length <= 1) return [...queue];

  const manualIds = options.manualTrackIds;
  const pinnedBySlot = new Map<number, Track>();
  const autoTracks: Track[] = [];
  for (let i = 0; i < tail.length; i++) {
    const t = tail[i];
    if (manualIds?.has(t.id)) {
      pinnedBySlot.set(i, t);
    } else {
      autoTracks.push(t);
    }
  }
  if (autoTracks.length <= 1) return [...queue];

  const currentTrack = safeActiveIdx >= 0 ? (queue[safeActiveIdx] ?? null) : null;
  const originalSeed =
    options.originalSeed !== undefined ? options.originalSeed : (flowSessionSeed ?? currentTrack);
  const anchorMode = options.anchorMode ?? loadFlowAnchorMode();
  const feedback = options.sessionFeedback ?? getSessionFeedbackState();
  const curve = options.energyCurve ?? getEnergyCurveProfile();
  const baseDepth = options.sessionDepth ?? feedback.sessionTrackDepth;
  const mode = options.mode;
  const deferBpmBoost =
    isNonFlatEnergyCurve(curve) || mode === "discover" || mode === "deep_cuts";

  const combinedSonic = mergeSonicMatches(
    options.sonicMatches ?? [],
    getCachedSonicMatches(currentTrack?.id)
  );
  const anchorSonicRanks = new Map<string, number>();
  combinedSonic.forEach((t, idx) => {
    if (!anchorSonicRanks.has(t.id)) anchorSonicRanks.set(t.id, idx);
  });

  const artistStatsMap = deriveArtistStatsMap(options.catalog ?? queue, options.artists);
  const relaxLanguage = isMultiLanguageContext([
    originalSeed,
    currentTrack,
    ...frozenSlice,
  ]);
  const dontRec = loadDontRecommend();

  const remaining = [...autoTracks];
  const resultTail: Track[] = [];
  const timeline: Track[] = [...(currentTrack ? [currentTrack] : []), ...frozenSlice];

  const contextAnalysis = detectContextOutlier(queue, safeActiveIdx);
  const effectiveLiveAnchor =
    contextAnalysis.isOutlier && contextAnalysis.cohesiveAnchor
      ? contextAnalysis.cohesiveAnchor
      : currentTrack;

  for (let slot = 0; slot < tail.length; slot++) {
    const pinned = pinnedBySlot.get(slot);
    if (pinned) {
      resultTail.push(pinned);
      timeline.push(pinned);
      continue;
    }

    const prev = timeline[timeline.length - 1] ?? null;
    const prev2 = timeline.length >= 2 ? timeline[timeline.length - 2] : null;
    const nextPinned = pinnedBySlot.get(slot + 1) ?? pinnedBySlot.get(slot + 2) ?? null;
    const prevSonicIds = new Set((prev ? getCachedSonicMatches(prev.id) : []).map((t) => t.id));
    const slotDepth = baseDepth + frozenSlice.length + slot;

    let bestIdx = 0;
    let bestScore = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      const dual = computeDualAnchorSimilarity(cand, originalSeed, effectiveLiveAnchor, anchorMode, {
        relaxLanguage,
        deferBpmBoost,
        smartQueueMode: mode,
      });
      let score = dual.blended * 0.65;
      if (contextAnalysis.isOutlier && currentTrack && effectiveLiveAnchor !== currentTrack) {
        score += computeTrackSimilarity(cand, currentTrack, { relaxLanguage, deferBpmBoost }) * 0.15;
      }

      if (prev) {
        score += scoreFlowStaircaseStep(prev, cand, {
          prevSonicIds,
          relaxLanguage,
          deferBpmBoost,
        }).score;
      }
      if (prev2) {
        score +=
          scoreFlowStaircaseStep(prev2, cand, {
            relaxLanguage,
            deferBpmBoost,
          }).score * 0.28;
      }
      if (nextPinned) {
        score += scoreLookaheadBridge(prev, cand, nextPinned);
      }

      const anchorRank = anchorSonicRanks.get(cand.id);
      if (anchorRank !== undefined) {
        score += Math.max(14, Math.round(36 - anchorRank * 1.2));
      }

      const normArtist = (cand.artist || "").trim().toLowerCase();
      const artistCooldown = computeAdaptiveArtistCooldown(
        cand.artist || "",
        artistStatsMap.get(normArtist)
      );
      if (normArtist) {
        for (let dist = 1; dist <= artistCooldown && timeline.length - dist >= 0; dist++) {
          if ((timeline[timeline.length - dist]?.artist || "").trim().toLowerCase() === normArtist) {
            score -= dist === 1 ? 140 : Math.round(24 + (1 - (dist - 1) / artistCooldown) * 56);
            break;
          }
        }
      }

      const candAlbum = (cand.albumId || cand.album || "").trim().toLowerCase();
      if (candAlbum) {
        for (let dist = 1; dist <= FLOW_BASE_ALBUM_COOLDOWN && timeline.length - dist >= 0; dist++) {
          const hist = timeline[timeline.length - dist];
          if ((hist?.albumId || hist?.album || "").trim().toLowerCase() === candAlbum) {
            score -= Math.round(16 + (1 - (dist - 1) / FLOW_BASE_ALBUM_COOLDOWN) * 44);
            break;
          }
        }
      }

      score -= getDontRecommendPenalty(cand, dontRec);
      score += computeSessionFeedbackAdjustment(cand, feedback, { energyCurve: curve, mode });
      score += computeEnergyCurveScore(cand, curve, slotDepth);

      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    const [chosen] = remaining.splice(bestIdx, 1);
    resultTail.push(chosen);
    timeline.push(chosen);
  }

  return [...head, ...frozenSlice, ...resultTail, ...afterWindow];
}

/**
 * `server_native` Mode Helper:
 * Uses Navidrome `getSimilarSongs2` / AudioMuse-AI sonic matches directly in exact server order,
 * filtering out `DontRecommend` bans and duplicates while preserving the Frozen Next-3 buffer.
 */
export function buildServerNativeBatch(
  seed: Track | null,
  catalog: Track[],
  existingQueue: Track[],
  relatedTracks: Track[],
  count = 12
): Track[] {
  if (count <= 0) return [];

  const dontRec = loadDontRecommend();
  const excludedIds = new Set(existingQueue.slice(-48).map((t) => t.id));
  if (seed) excludedIds.add(seed.id);
  clearQueueRejectionLog();

  // Preserve exact server order from relatedTracks / cached getSimilarSongs2 sonic matches
  const serverOrdered = mergeSonicMatches(relatedTracks, getCachedSonicMatches(seed?.id));
  const picked: Track[] = [];
  const seen = new Set<string>(excludedIds);

  const tryPush = (track: Track): boolean => {
    if (seen.has(track.id)) {
      if (!seed || track.id !== seed.id) {
        recordQueueRejection({
          trackId: track.id,
          title: track.title,
          artist: track.artist,
          bpm: typeof track.bpm === "number" && Number.isFinite(track.bpm) ? track.bpm : null,
          key: inferCamelotKey(track),
          score: 0,
          reasonCode: "DUPLICATE_IN_QUEUE",
          detail: "Already present in queue",
        });
      }
      return false;
    }
    const dontRecRej = classifyDontRecommendRejection(track, dontRec);
    if (dontRecRej || getDontRecommendPenalty(track, dontRec) > 0) {
      recordQueueRejection({
        trackId: track.id,
        title: track.title,
        artist: track.artist,
        bpm: typeof track.bpm === "number" && Number.isFinite(track.bpm) ? track.bpm : null,
        key: inferCamelotKey(track),
        score: -1000,
        reasonCode: dontRecRej?.reasonCode ?? "DONT_RECOMMEND_TRACK",
        detail: dontRecRej?.detail ?? "Filtered by Don't Recommend list",
      });
      seen.add(track.id);
      return false;
    }
    seen.add(track.id);
    picked.push(track);
    return true;
  };

  for (const track of serverOrdered) {
    if (picked.length >= count) break;
    tryPush(track);
  }

  // Only pad from catalog if server matches didn't fill `count`
  if (picked.length < count) {
    for (const track of catalog) {
      if (picked.length >= count) break;
      tryPush(track);
    }
  }

  return picked;
}

export interface SmartShuffleOptions {
  artists?: ArtistSummary[];
  energyCurve?: EnergyCurveProfile | null;
  sessionFeedback?: SessionFeedbackState | null;
  nowMs?: number;
  /** Optional deterministic RNG returning [0, 1) for testing; defaults to Math.random. */
  rng?: () => number;
  /** Controlled randomness jitter scale so repeated shuffles never produce identical order (default 10). */
  jitter?: number;
  mode?: SmartQueueMode;
}

/**
 * Computes a normalized 0..1 familiarity score for a track using playCount, starred, rating, and local playHistory.
 */
export function computeTrackFamiliarityScore(
  track: Track,
  historyCounts?: ReadonlyMap<string, number>
): number {
  const localPlays = historyCounts?.get(track.id) ?? 0;
  const totalPlays = (track.plays ?? 0) + localPlays;
  let score = Math.min(0.65, Math.log2(1 + totalPlays) * 0.16);
  if (track.starred) score += 0.25;
  if (track.rating && track.rating >= 4) score += 0.15;
  else if (track.rating && track.rating >= 3) score += 0.06;
  return Math.max(0, Math.min(1, Math.round(score * 100) / 100));
}

/**
 * Stratified familiarity pacing for Smart Shuffle tied to Discovery Mode:
 * - `familiar`: leads with familiar tracks and evenly distributes familiar songs across the playlist
 * - `discover` / `deep_cuts`: reverses it — leads with fresh/unplayed tracks while spacing familiar anchors
 * - `balanced`: neutral familiarity pacing
 */
function scoreSmartShuffleFamiliarityPacing(
  familiarity: number,
  slotIdx: number,
  mode: SmartQueueMode
): number {
  if (mode === "balanced") return 0;
  const wave = 0.5 + 0.5 * Math.cos((slotIdx * 2 * Math.PI) / 3);
  if (mode === "familiar") {
    const target = slotIdx <= 1 ? 0.92 : 0.45 + wave * 0.5;
    return Math.round((1 - Math.abs(familiarity - target)) * 28 - 10 + familiarity * 12);
  }
  const target =
    slotIdx <= 1
      ? 0.08
      : mode === "deep_cuts"
        ? 0.05 + (1 - wave) * 0.35
        : 0.12 + (1 - wave) * 0.45;
  return Math.round((1 - Math.abs(familiarity - target)) * 28 - 10 + (1 - familiarity) * 12);
}

/**
 * Builds a Smart Shuffle permutation strictly over indices `0..tracks.length - 1` of the given playlist.
 * - **Strict Playlist Pool**: Zero outside tracks injected mid-playlist.
 * - **Fresh Seed + 72h Freshness Jitter**: When `anchorIndex < 0`, selects an opening seed weighted
 *   toward tracks not played in the last 72 hours, plus controlled jitter so repeated shuffles vary.
 * - **Full Flow Integration**: Maps active 4-point Energy Curve linearly `0..1` across `tracks.length`,
 *   applies Adaptive Artist/Album Cooldowns, Harmonic & Tempo Staircase (`Camelot ±1` + `<= 12 BPM`),
 *   and live session skip-steering.
 */
export function buildSmartShuffleOrder(
  tracks: Track[],
  anchorIndex: number,
  options: SmartShuffleOptions = {}
): number[] {
  const total = tracks.length;
  if (total === 0) return [];
  if (total === 1) return [0];

  const rng = options.rng ?? Math.random;
  const mode: SmartQueueMode = options.mode ?? "balanced";
  const jitterScale = typeof options.jitter === "number" && Number.isFinite(options.jitter) ? options.jitter : 10;
  const freshnessMap = build72hFreshnessPenaltyMap(options.nowMs ?? Date.now());
  const artistStatsMap = deriveArtistStatsMap(tracks, options.artists);
  const activeCurve =
    options.energyCurve !== undefined ? options.energyCurve : getEnergyCurveProfile();
  const feedback =
    options.sessionFeedback !== undefined ? options.sessionFeedback : getSessionFeedbackState();
  const dontRec = loadDontRecommend();
  const relaxLanguage = isMultiLanguageContext(tracks.slice(0, 8));
  const deferBpmBoost = isNonFlatEnergyCurve(activeCurve) || mode === "discover" || mode === "deep_cuts";

  const historyCounts = new Map<string, number>();
  for (const ev of getPlayHistory()) {
    historyCounts.set(ev.trackId, (historyCounts.get(ev.trackId) ?? 0) + 1);
  }
  const candFamiliarity = new Float64Array(total);
  for (let i = 0; i < total; i++) {
    candFamiliarity[i] = computeTrackFamiliarityScore(tracks[i], historyCounts);
  }

  // Pick opening seed (respects Familiar vs Discover/Deep Cuts)
  let openingIdx: number;
  if (anchorIndex >= 0 && anchorIndex < total) {
    openingIdx = anchorIndex;
  } else {
    const weights: number[] = new Array(total);
    let totalWeight = 0;
    for (let i = 0; i < total; i++) {
      const pen = freshnessMap.get(tracks[i].id) ?? 0;
      let w = Math.max(0.08, 1 - pen / 58);
      if (mode === "familiar") {
        w *= 0.25 + candFamiliarity[i] * 2.2;
      } else if (mode === "discover" || mode === "deep_cuts") {
        w *= 0.25 + (1 - candFamiliarity[i]) * 2.2;
      }
      weights[i] = w;
      totalWeight += w;
    }
    let roll = rng() * totalWeight;
    openingIdx = total - 1;
    for (let i = 0; i < total; i++) {
      roll -= weights[i];
      if (roll <= 0) {
        openingIdx = i;
        break;
      }
    }
  }

  // Precompute per-track jitter and cooldown metadata
  const remaining: number[] = [];
  const candJitter = new Float64Array(total);
  const candArtistCooldown = new Int32Array(total);
  const candFreshnessPen = new Int32Array(total);
  const candFeedbackAdj = new Int32Array(total);
  const candDontRecPen = new Int32Array(total);

  for (let i = 0; i < total; i++) {
    if (i !== openingIdx) remaining.push(i);
    candJitter[i] = jitterScale > 0 ? (rng() - 0.5) * jitterScale : 0;
    const t = tracks[i];
    const normArtist = (t.artist || "").trim().toLowerCase();
    const cooldown = computeAdaptiveArtistCooldown(t.artist || "", artistStatsMap.get(normArtist));
    candArtistCooldown[i] = cooldown;
    const rawFresh = freshnessMap.get(t.id) ?? 0;
    candFreshnessPen[i] = Math.round(rawFresh * (cooldown <= 4 ? 0.45 : 0.75));
    candFeedbackAdj[i] = feedback
      ? computeSessionFeedbackAdjustment(t, feedback, {
          energyCurve: activeCurve ?? getEnergyCurveProfile(),
        })
      : 0;
    candDontRecPen[i] = getDontRecommendPenalty(t, dontRec);
  }

  // Shuffle remaining array first so bounded candidate sampling on huge playlists (>80 tracks) is unbiased
  for (let i = remaining.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [remaining[i], remaining[j]] = [remaining[j], remaining[i]];
  }

  const picked: number[] = [openingIdx];
  const timeline: Track[] = [tracks[openingIdx]];
  // Bound per-slot scan window for very large playlists (>80 tracks) so 1500-track stress queues stay instant
  const maxEvalWindow = total > 80 ? 48 : remaining.length;

  while (remaining.length > 0) {
    const prev = timeline[timeline.length - 1];
    const slotIdx = picked.length;
    const evalLimit = Math.min(remaining.length, maxEvalWindow);

    let bestPos = 0;
    let bestScore = -Infinity;

    for (let p = 0; p < evalLimit; p++) {
      const idx = remaining[p];
      const cand = tracks[idx];
      let score = candJitter[idx] + candFeedbackAdj[idx] - candFreshnessPen[idx] - candDontRecPen[idx];

      // Harmonic & Tempo Staircase + Familiarity-Stratified Discovery Pacing
      score += scoreFlowStaircaseStep(prev, cand, {
        relaxLanguage,
        deferBpmBoost,
      }).score;
      score += scoreSmartShuffleFamiliarityPacing(candFamiliarity[idx], slotIdx, mode);

      // 4-point Energy Curve mapped linearly 0..1 across playlist length
      if (activeCurve) {
        score += computeEnergyCurveScore(cand, activeCurve, slotIdx, total);
      }

      // Adaptive Artist Cooldown
      const artistCooldown = candArtistCooldown[idx];
      const candArtist = (cand.artist || "").trim().toLowerCase();
      if (candArtist) {
        for (let dist = 1; dist <= artistCooldown && timeline.length - dist >= 0; dist++) {
          const histArtist = (timeline[timeline.length - dist]?.artist || "").trim().toLowerCase();
          if (histArtist === candArtist) {
            score -=
              dist === 1
                ? 140
                : Math.round(24 + (1 - (dist - 1) / artistCooldown) * 58);
            break;
          }
        }
      }

      // 10-track Album Cooldown
      const candAlbum = (cand.albumId || cand.album || "").trim().toLowerCase();
      if (candAlbum) {
        for (let dist = 1; dist <= FLOW_BASE_ALBUM_COOLDOWN && timeline.length - dist >= 0; dist++) {
          const hist = timeline[timeline.length - dist];
          if ((hist?.albumId || hist?.album || "").trim().toLowerCase() === candAlbum) {
            score -= Math.round(16 + (1 - (dist - 1) / FLOW_BASE_ALBUM_COOLDOWN) * 44);
            break;
          }
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestPos = p;
      }
    }

    const chosenIdx = remaining[bestPos];
    // O(1) swap-pop for large arrays when order of remaining doesn't matter
    remaining[bestPos] = remaining[remaining.length - 1];
    remaining.pop();
    picked.push(chosenIdx);
    timeline.push(tracks[chosenIdx]);
  }

  return picked;
}

/**
 * Live re-ranks the remaining `#4+` tracks of a Smart-Shuffled playlist order on early skip
 * or Energy Curve change while strictly locking history (`0..currentCursor`) and the
 * **Frozen Next-3 Buffer** (`currentCursor + 1 .. currentCursor + 3`).
 */
export function rerankSmartShuffleOrder(
  tracks: Track[],
  currentOrder: number[],
  currentCursor: number,
  options: SmartShuffleOptions & { frozenBufferCount?: number } = {}
): number[] {
  const total = tracks.length;
  if (total <= 1 || currentOrder.length !== total) return [...currentOrder];

  const safeCursor = Math.max(0, Math.min(total - 1, currentCursor));
  const frozenCount =
    typeof options.frozenBufferCount === "number" && Number.isFinite(options.frozenBufferCount)
      ? Math.max(0, Math.floor(options.frozenBufferCount))
      : AUTO_QUEUE_FROZEN_BUFFER;

  const lockedEnd = Math.min(total, safeCursor + 1 + frozenCount);
  const lockedPrefix = currentOrder.slice(0, lockedEnd);
  const movableIndices = currentOrder.slice(lockedEnd);
  if (movableIndices.length <= 1) return [...currentOrder];

  const mode: SmartQueueMode = options.mode ?? "balanced";
  const activeCurve =
    options.energyCurve !== undefined ? options.energyCurve : getEnergyCurveProfile();
  const feedback =
    options.sessionFeedback !== undefined ? options.sessionFeedback : getSessionFeedbackState();
  const artistStatsMap = deriveArtistStatsMap(tracks, options.artists);
  const freshnessMap = build72hFreshnessPenaltyMap(options.nowMs ?? Date.now());
  const dontRec = loadDontRecommend();
  const timeline: Track[] = lockedPrefix.slice(-16).map((idx) => tracks[idx]).filter(Boolean);
  const relaxLanguage = isMultiLanguageContext(timeline.slice(-6));
  const deferBpmBoost = isNonFlatEnergyCurve(activeCurve) || mode === "discover" || mode === "deep_cuts";
  const historyCounts = new Map<string, number>();
  for (const ev of getPlayHistory()) {
    historyCounts.set(ev.trackId, (historyCounts.get(ev.trackId) ?? 0) + 1);
  }

  const remaining = [...movableIndices];
  const rerankedTail: number[] = [];

  while (remaining.length > 0) {
    const prev = timeline[timeline.length - 1] ?? null;
    const slotIdx = lockedPrefix.length + rerankedTail.length;

    let bestPos = 0;
    let bestScore = -Infinity;

    for (let p = 0; p < remaining.length; p++) {
      const idx = remaining[p];
      const cand = tracks[idx];
      let score = 0;

      if (prev) {
        score += scoreFlowStaircaseStep(prev, cand, {
          relaxLanguage,
          deferBpmBoost,
        }).score;
      }
      score += scoreSmartShuffleFamiliarityPacing(
        computeTrackFamiliarityScore(cand, historyCounts),
        slotIdx,
        mode
      );

      if (activeCurve) {
        score += computeEnergyCurveScore(cand, activeCurve, slotIdx, total);
      }

      if (feedback) {
        score += computeSessionFeedbackAdjustment(cand, feedback, {
          energyCurve: activeCurve ?? getEnergyCurveProfile(),
        });
      }

      const normArtist = (cand.artist || "").trim().toLowerCase();
      const artistCooldown = computeAdaptiveArtistCooldown(
        cand.artist || "",
        artistStatsMap.get(normArtist)
      );
      const rawFresh = freshnessMap.get(cand.id) ?? 0;
      score -= Math.round(rawFresh * (artistCooldown <= 4 ? 0.45 : 0.75));
      score -= getDontRecommendPenalty(cand, dontRec);

      if (normArtist) {
        for (let dist = 1; dist <= artistCooldown && timeline.length - dist >= 0; dist++) {
          const histArtist = (timeline[timeline.length - dist]?.artist || "").trim().toLowerCase();
          if (histArtist === normArtist) {
            score -=
              dist === 1
                ? 140
                : Math.round(24 + (1 - (dist - 1) / artistCooldown) * 58);
            break;
          }
        }
      }

      const candAlbum = (cand.albumId || cand.album || "").trim().toLowerCase();
      if (candAlbum) {
        for (let dist = 1; dist <= FLOW_BASE_ALBUM_COOLDOWN && timeline.length - dist >= 0; dist++) {
          const hist = timeline[timeline.length - dist];
          if ((hist?.albumId || hist?.album || "").trim().toLowerCase() === candAlbum) {
            score -= Math.round(16 + (1 - (dist - 1) / FLOW_BASE_ALBUM_COOLDOWN) * 44);
            break;
          }
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestPos = p;
      }
    }

    const [chosenIdx] = remaining.splice(bestPos, 1);
    rerankedTail.push(chosenIdx);
    timeline.push(tracks[chosenIdx]);
  }

  return [...lockedPrefix, ...rerankedTail];
}

export interface FlowDiagnosticsSnapshot {
  engineMode: QueueEngineMode;
  engineLabel: string;
  dualAnchorActive: boolean;
  discoveryMode: SmartQueueMode;
  anchorMode: FlowAnchorMode;
  anchorLabel: string;
  seedWeight: number;
  liveWeight: number;
  originalSeed: { id: string; title: string; artist: string } | null;
  adaptiveCooldowns: Array<{ artist: string; cooldown: number; relaxed: boolean }>;
  staircaseSteps: Array<{
    index: number;
    trackId: string;
    title: string;
    bpmDelta: number | null;
    harmonic: ReturnType<typeof camelotCompatibility> | null;
  }>;
  avgBpmDelta: number | null;
  maxBpmDelta: number | null;
  contextWindow: {
    isOutlier: boolean;
    reason: string | null;
    neighborCohesion: number;
    currentFit: number;
    lookbackCount: number;
    lookaheadCount: number;
  };
}

/**
 * Live Flow engine telemetry for `DevInspectorView`:
 * active Queue Engine Subsystem, Dual-Anchor weights, Adaptive Artist Cooldowns,
 * and Staircase BPM step deltas across upcoming queue transitions.
 */
export function getFlowEngineDiagnostics(
  queue: Track[],
  queueIndex: number,
  catalog: Track[] = [],
  artists?: ArtistSummary[],
  smartQueueMode: SmartQueueMode = "balanced"
): FlowDiagnosticsSnapshot {
  const engineMode = loadQueueEngineMode();
  const dualAnchorActive = engineMode === "gamify_flow";
  const anchorMode = loadFlowAnchorMode();
  const { seedWeight, liveWeight } = getFlowAnchorWeights(anchorMode, smartQueueMode);
  const artistStatsMap = deriveArtistStatsMap(catalog.length > 0 ? catalog : queue, artists);

  const safeIdx = Math.max(0, Math.min(queue.length - 1, queueIndex));
  const upcomingSlice = queue.length > 0 ? queue.slice(safeIdx + 1, safeIdx + 16) : [];
  const sampleArtists = queue.length > 0 ? queue.slice(safeIdx, safeIdx + 10) : [];

  const seenArtists = new Set<string>();
  const adaptiveCooldowns: Array<{ artist: string; cooldown: number; relaxed: boolean }> = [];
  for (const t of sampleArtists) {
    const rawName = (t.artist || "").trim();
    const norm = rawName.toLowerCase();
    if (!norm || seenArtists.has(norm)) continue;
    seenArtists.add(norm);
    const cooldown = computeAdaptiveArtistCooldown(rawName, artistStatsMap.get(norm));
    adaptiveCooldowns.push({
      artist: rawName,
      cooldown,
      relaxed: cooldown <= 4,
    });
    if (adaptiveCooldowns.length >= 6) break;
  }

  const staircaseSteps: FlowDiagnosticsSnapshot["staircaseSteps"] = [];
  let deltaSum = 0;
  let deltaCount = 0;
  let maxBpmDelta: number | null = null;

  for (let offset = 0; offset < upcomingSlice.length; offset++) {
    const track = upcomingSlice[offset];
    const index = safeIdx + 1 + offset;
    const prev = index > 0 ? queue[index - 1] : null;
    const hasBothBpms =
      Boolean(prev?.bpm && prev.bpm >= 40) && Boolean(track.bpm && track.bpm >= 40);
    const bpmDelta = hasBothBpms ? Math.round(foldedBpmDistance(prev!.bpm, track.bpm)) : null;
    const harmonic = prev
      ? camelotCompatibility(inferCamelotKey(prev), inferCamelotKey(track))
      : null;

    if (bpmDelta !== null) {
      deltaSum += bpmDelta;
      deltaCount += 1;
      maxBpmDelta = maxBpmDelta === null ? bpmDelta : Math.max(maxBpmDelta, bpmDelta);
    }

    staircaseSteps.push({
      index,
      trackId: track.id,
      title: track.title,
      bpmDelta,
      harmonic,
    });
  }

  const contextAnalysis = detectContextOutlier(queue, safeIdx);

  return {
    engineMode,
    engineLabel: QUEUE_ENGINE_LABELS[engineMode].label,
    dualAnchorActive,
    discoveryMode: smartQueueMode,
    anchorMode,
    anchorLabel: FLOW_ANCHOR_WEIGHTS[anchorMode].label,
    seedWeight,
    liveWeight,
    originalSeed: flowSessionSeed
      ? { id: flowSessionSeed.id, title: flowSessionSeed.title, artist: flowSessionSeed.artist }
      : null,
    adaptiveCooldowns,
    staircaseSteps,
    avgBpmDelta: deltaCount > 0 ? Math.round((deltaSum / deltaCount) * 10) / 10 : null,
    maxBpmDelta,
    contextWindow: {
      isOutlier: contextAnalysis.isOutlier,
      reason: contextAnalysis.reason,
      neighborCohesion: contextAnalysis.neighborCohesion,
      currentFit: contextAnalysis.currentFit,
      lookbackCount: contextAnalysis.lookbackCount,
      lookaheadCount: contextAnalysis.lookaheadCount,
    },
  };
}
