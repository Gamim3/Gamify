/*
 * Gamify Queue & Flow Engine — Core Scoring, Reranking & Energy Curve System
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
import { estimatePerceivedEnergy } from "./acousticEnergy";
import { camelotCompatibility, inferCamelotKey } from "./deepMixEngine";
import {
  classifyPlayOutcome,
  computeEntityAffinity,
  getPlayHistory,
  INTERLUDE_MIN_DURATION_SECS,
  type PlayHistoryEvent,
  type PlayOutcome,
} from "./playHistory";
import {
  getEffectiveEnergyCurvePoints,
  recordEnergyCompletion,
  recordEnergyEarlySkip,
  recordEnergyManualPick,
  resetSessionEnergyAdaptation,
} from "./energyMemoryStore";
import {
  computePersistentSkipPenalty,
  recordPersistentSkip,
  recordSkipMemoryRedemption,
} from "./skipMemoryStore";

export type SmartQueueMode = "balanced" | "familiar" | "discover" | "deep_cuts";

const SMART_QUEUE_MODE_KEY = "gamify_smart_queue_mode_v1";
const DONT_RECOMMEND_STORAGE_KEY = "gamify_dont_recommend_v1";
export const ENERGY_CURVE_STORAGE_KEY = "gamify_energy_curve_v1";

export const EARLY_SKIP_RATIO_THRESHOLD = 0.2;
export const EARLY_SKIP_MAX_SECONDS = 30;
export const EARLY_SKIP_MIN_SECONDS = 2.0;
export const COMPLETION_RATIO_THRESHOLD = 0.8;

export const AUTO_QUEUE_FROZEN_BUFFER = 3;
export const AUTO_QUEUE_RERANK_WINDOW = 24;

export const SKIP_ARTIST_PENALTY = 28;
export const SKIP_ENERGY_BAND_PENALTY = 18;
export const SKIP_BPM_CLUSTER_PENALTY = 12;
export const SKIP_GENRE_PENALTY = 16;
export const SKIP_MOOD_PENALTY = 16;
export const SKIP_ERA_PENALTY = 10;
export const SKIP_LANGUAGE_PENALTY = 10;
export const SKIP_KEY_PENALTY = 8;

export const COMPLETION_BOOST_CAP = 12;
export const PASSIVE_COMPLETION_BOOST_CAP = 10;
export const COMPLETION_HISTORY_WINDOW = 4;
export const COMPLETION_DECAY_WEIGHTS = [1.0, 0.7, 0.45, 0.25] as const;
export const COMPLETION_MOOD_BOOST = 8;
export const COMPLETION_GENRE_BOOST = 6;
export const COMPLETION_BPM_CLUSTER_BOOST = 6;

export const SESSION_PENALTY_CEILING = 32;
export const MID_SKIP_TRACK_PENALTY = 8;
export const RAPID_BROWSE_WINDOW_MS = 20_000;
export const RAPID_BROWSE_SKIP_THRESHOLD = 4;
export const AFK_DAMPEN_MINUTES_THRESHOLD = 45;
export const AFK_LEARNING_WEIGHT = 0.25;

export type EnergyCurvePresetId =
  | "flat"
  | "build_up"
  | "peak_cool"
  | "late_night"
  | "adaptive"
  | "custom";

export const ENERGY_CURVE_LABELS = ["Warm-Up", "Peak", "Cruise", "Cooldown"] as const;

export interface EnergyCurvePreset {
  id: Exclude<EnergyCurvePresetId, "custom">;
  label: string;
  description: string;
  points: [number, number, number, number];
}

export const ENERGY_CURVE_PRESETS: EnergyCurvePreset[] = [
  {
    id: "flat",
    label: "Flat",
    description: "Steady, balanced energy across the whole session",
    points: [55, 55, 55, 55],
  },
  {
    id: "build_up",
    label: "Build Up",
    description: "Gradually escalates energy and tempo as the session deepens",
    points: [32, 54, 76, 92],
  },
  {
    id: "peak_cool",
    label: "Peak & Cool",
    description: "Warm start, high-energy peak, smooth wind-down",
    points: [38, 90, 68, 30],
  },
  {
    id: "late_night",
    label: "Late Night",
    description: "Mellow cruise easing into deep chill",
    points: [46, 36, 26, 18],
  },
  {
    id: "adaptive",
    label: "Adaptive",
    description: "Self-learning curve shaped by your Time-of-Day habits & live behavior",
    points: [46, 62, 74, 52],
  },
];

export type EnergyCurveLoopMode = "wave" | "hold";

export interface EnergyCurveProfile {
  presetId: EnergyCurvePresetId;
  /** Normalized 0..100 energy anchors: [Warm-Up, Peak, Cruise, Cooldown]. */
  points: [number, number, number, number];
  /** Track count spanned by a full arc from Warm-Up to Cooldown (legacy/finite fallback). */
  cycleLength: number;
  /** Real listening minutes spanned by one full infinite wave cycle (default 60m). */
  cycleDurationMinutes?: number;
  /** Infinite autoplay loop behavior: "wave" cycles smoothly every cycle; "hold" clamps at Cooldown. */
  loopMode?: EnergyCurveLoopMode;
}

export const DEFAULT_ENERGY_CURVE_PROFILE: EnergyCurveProfile = {
  presetId: "flat",
  points: [55, 55, 55, 55],
  cycleLength: 16,
  cycleDurationMinutes: 60,
  loopMode: "wave",
};

export type SkipIntentKind =
  | "instant_vibe"
  | "song_reject"
  | "standard"
  | "rapid_browse"
  | "mid_skip";

export interface RecentCompletionEntry {
  genres: string[];
  moods: string[];
  bpmCluster: number | null;
  /** True when recorded from passive autoplay rather than an active user signal. */
  isPassive?: boolean;
  /** Learning weight multiplier (1.0 normal, 0.25 AFK/sleep-timer dampened, 0 when fall-off reached). */
  weight?: number;
}

export interface SessionFeedbackState {
  skippedArtists: Record<string, number>;
  skippedEnergyBands: Record<number, number>;
  skippedBpmClusters: Record<number, number>;
  skippedGenres: Record<string, number>;
  skippedMoods: Record<string, number>;
  skippedEras: Record<string, number>;
  skippedLanguages: Record<string, number>;
  skippedKeys: Record<string, number>;
  boostedGenres: Record<string, number>;
  boostedMoods: Record<string, number>;
  boostedBpmClusters: Record<number, number>;
  recentCompletions: RecentCompletionEntry[];
  earlySkipCount: number;
  completionCount: number;
  replayCount: number;
  sessionTrackDepth: number;
  lastSkippedArtist: string | null;
  lastSkippedAt: number | null;
  /** v2.7.1 Dynamic Skip & Guardrail Telemetry */
  lastSkipIntent: SkipIntentKind | null;
  lastArtistAffinityMultiplier: number;
  consecutiveEarlySkips: number;
  rapidBrowseActive: boolean;
  /** v2.7.1 Weighted in-session penalty/boost maps (positive magnitudes). */
  skippedTracks?: Record<string, number>;
  skippedArtistPenalties?: Record<string, number>;
  skippedGenrePenalties?: Record<string, number>;
  skippedMoodPenalties?: Record<string, number>;
  skippedEnergyBandPenalties?: Record<number, number>;
  boostedTracks?: Record<string, number>;
  boostedArtists?: Record<string, number>;
  boostedAlbums?: Record<string, number>;
  recentSkipTimestamps?: number[];
  consecutivePassiveGenrePlays?: number;
  consecutivePassiveArtistPlays?: number;
  lastPassiveGenre?: string | null;
  lastPassiveArtist?: string | null;
}

function createEmptySessionFeedbackState(): SessionFeedbackState {
  return {
    skippedArtists: {},
    skippedEnergyBands: {},
    skippedBpmClusters: {},
    skippedGenres: {},
    skippedMoods: {},
    skippedEras: {},
    skippedLanguages: {},
    skippedKeys: {},
    boostedGenres: {},
    boostedMoods: {},
    boostedBpmClusters: {},
    recentCompletions: [],
    earlySkipCount: 0,
    completionCount: 0,
    replayCount: 0,
    sessionTrackDepth: 0,
    lastSkippedArtist: null,
    lastSkippedAt: null,
    lastSkipIntent: null,
    lastArtistAffinityMultiplier: 1.0,
    consecutiveEarlySkips: 0,
    rapidBrowseActive: false,
    skippedTracks: {},
    skippedArtistPenalties: {},
    skippedGenrePenalties: {},
    skippedMoodPenalties: {},
    skippedEnergyBandPenalties: {},
    boostedTracks: {},
    boostedArtists: {},
    boostedAlbums: {},
    recentSkipTimestamps: [],
    consecutivePassiveGenrePlays: 0,
    consecutivePassiveArtistPlays: 0,
    lastPassiveGenre: null,
    lastPassiveArtist: null,
  };
}

export type AutoQueuePipelineStage =
  | "idle"
  | "frozen_buffer"
  | "scoring"
  | "reranking"
  | "refilling";

let sessionFeedbackState: SessionFeedbackState = createEmptySessionFeedbackState();
let activeEnergyCurveProfile: EnergyCurveProfile | null = null;
let lastPipelineStage: AutoQueuePipelineStage = "idle";
let lastPipelineUpdatedAt = 0;
const feedbackListeners = new Set<() => void>();

function notifyFeedbackListeners(): void {
  for (const listener of feedbackListeners) {
    try {
      listener();
    } catch {
      // ignore subscriber errors
    }
  }
}

export function subscribeAutoQueueFeedback(listener: () => void): () => void {
  feedbackListeners.add(listener);
  return () => {
    feedbackListeners.delete(listener);
  };
}

export function getSessionFeedbackState(): SessionFeedbackState {
  return {
    skippedArtists: { ...sessionFeedbackState.skippedArtists },
    skippedEnergyBands: { ...sessionFeedbackState.skippedEnergyBands },
    skippedBpmClusters: { ...sessionFeedbackState.skippedBpmClusters },
    skippedGenres: { ...sessionFeedbackState.skippedGenres },
    skippedMoods: { ...sessionFeedbackState.skippedMoods },
    skippedEras: { ...sessionFeedbackState.skippedEras },
    skippedLanguages: { ...sessionFeedbackState.skippedLanguages },
    skippedKeys: { ...sessionFeedbackState.skippedKeys },
    boostedGenres: { ...sessionFeedbackState.boostedGenres },
    boostedMoods: { ...sessionFeedbackState.boostedMoods },
    boostedBpmClusters: { ...sessionFeedbackState.boostedBpmClusters },
    recentCompletions: sessionFeedbackState.recentCompletions.map((entry) => ({
      genres: [...entry.genres],
      moods: [...entry.moods],
      bpmCluster: entry.bpmCluster,
      ...(entry.isPassive !== undefined ? { isPassive: entry.isPassive } : {}),
      ...(entry.weight !== undefined ? { weight: entry.weight } : {}),
    })),
    earlySkipCount: sessionFeedbackState.earlySkipCount,
    completionCount: sessionFeedbackState.completionCount,
    replayCount: sessionFeedbackState.replayCount,
    sessionTrackDepth: sessionFeedbackState.sessionTrackDepth,
    lastSkippedArtist: sessionFeedbackState.lastSkippedArtist,
    lastSkippedAt: sessionFeedbackState.lastSkippedAt,
    lastSkipIntent: sessionFeedbackState.lastSkipIntent,
    lastArtistAffinityMultiplier: sessionFeedbackState.lastArtistAffinityMultiplier,
    consecutiveEarlySkips: sessionFeedbackState.consecutiveEarlySkips,
    rapidBrowseActive: sessionFeedbackState.rapidBrowseActive,
    skippedTracks: { ...(sessionFeedbackState.skippedTracks ?? {}) },
    skippedArtistPenalties: { ...(sessionFeedbackState.skippedArtistPenalties ?? {}) },
    skippedGenrePenalties: { ...(sessionFeedbackState.skippedGenrePenalties ?? {}) },
    skippedMoodPenalties: { ...(sessionFeedbackState.skippedMoodPenalties ?? {}) },
    skippedEnergyBandPenalties: { ...(sessionFeedbackState.skippedEnergyBandPenalties ?? {}) },
    boostedTracks: { ...(sessionFeedbackState.boostedTracks ?? {}) },
    boostedArtists: { ...(sessionFeedbackState.boostedArtists ?? {}) },
    boostedAlbums: { ...(sessionFeedbackState.boostedAlbums ?? {}) },
    recentSkipTimestamps: [...(sessionFeedbackState.recentSkipTimestamps ?? [])],
    consecutivePassiveGenrePlays: sessionFeedbackState.consecutivePassiveGenrePlays ?? 0,
    consecutivePassiveArtistPlays: sessionFeedbackState.consecutivePassiveArtistPlays ?? 0,
    lastPassiveGenre: sessionFeedbackState.lastPassiveGenre ?? null,
    lastPassiveArtist: sessionFeedbackState.lastPassiveArtist ?? null,
  };
}

export function resetSessionFeedback(): void {
  sessionFeedbackState = createEmptySessionFeedbackState();
  resetSessionEnergyAdaptation();
  lastPipelineStage = "idle";
  lastPipelineUpdatedAt = Date.now();
  notifyFeedbackListeners();
}

export function setSessionTrackDepth(depth: number): void {
  if (!Number.isFinite(depth)) return;
  sessionFeedbackState.sessionTrackDepth = Math.max(0, Math.floor(depth));
  notifyFeedbackListeners();
}

export function recordSessionTrackPlayed(): void {
  sessionFeedbackState.sessionTrackDepth += 1;
  notifyFeedbackListeners();
}

function clampEnergy(val: number): number {
  if (!Number.isFinite(val)) return 55;
  return Math.max(0, Math.min(100, Math.round(val)));
}

export function getEnergyBand(energy: number): number {
  const clamped = clampEnergy(energy);
  return Math.min(4, Math.floor(clamped / 20));
}

export function getBpmCluster(bpm?: number): number | null {
  if (typeof bpm !== "number" || !Number.isFinite(bpm) || bpm < 40) return null;
  return Math.round(bpm / 10) * 10;
}

export function getTrackEra(year?: number): string | null {
  if (typeof year !== "number" || !Number.isFinite(year) || year < 1900 || year > 2200) {
    return null;
  }
  return `${Math.floor(year / 10) * 10}s`;
}

export function normalizeTrackLanguage(language?: string | null): string | null {
  if (typeof language !== "string") return null;
  const clean = language.trim().toLowerCase();
  return clean.length >= 2 ? clean : null;
}

export function isEarlySkip(elapsedSec: number, durationSec: number): boolean {
  if (
    !Number.isFinite(elapsedSec) ||
    !Number.isFinite(durationSec) ||
    durationSec <= 0 ||
    elapsedSec < EARLY_SKIP_MIN_SECONDS
  ) {
    return false;
  }
  return elapsedSec < EARLY_SKIP_MAX_SECONDS && elapsedSec / durationSec < EARLY_SKIP_RATIO_THRESHOLD;
}

export function isTrackCompleted(elapsedSec: number, durationSec: number): boolean {
  if (!Number.isFinite(elapsedSec) || !Number.isFinite(durationSec) || durationSec <= 0) {
    return false;
  }
  return elapsedSec / durationSec >= COMPLETION_RATIO_THRESHOLD;
}

function detectMatchingEnergyPreset(points: [number, number, number, number]): EnergyCurvePresetId {
  for (const preset of ENERGY_CURVE_PRESETS) {
    if (
      preset.points[0] === points[0] &&
      preset.points[1] === points[1] &&
      preset.points[2] === points[2] &&
      preset.points[3] === points[3]
    ) {
      return preset.id;
    }
  }
  return "custom";
}

function normalizeEnergyCurveLoopMode(raw?: unknown): EnergyCurveLoopMode {
  return raw === "hold" ? "hold" : "wave";
}

function normalizeEnergyCurveProfile(raw: Partial<EnergyCurveProfile> | null | undefined): EnergyCurveProfile {
  const loopMode = normalizeEnergyCurveLoopMode(raw?.loopMode);
  if (!raw || !Array.isArray(raw.points) || raw.points.length !== 4) {
    return {
      presetId: DEFAULT_ENERGY_CURVE_PROFILE.presetId,
      points: [...DEFAULT_ENERGY_CURVE_PROFILE.points] as [number, number, number, number],
      cycleLength: DEFAULT_ENERGY_CURVE_PROFILE.cycleLength,
      loopMode,
    };
  }
  const points: [number, number, number, number] = [
    clampEnergy(Number(raw.points[0])),
    clampEnergy(Number(raw.points[1])),
    clampEnergy(Number(raw.points[2])),
    clampEnergy(Number(raw.points[3])),
  ];
  const cycleLength =
    typeof raw.cycleLength === "number" && Number.isFinite(raw.cycleLength)
      ? Math.max(4, Math.min(64, Math.round(raw.cycleLength)))
      : DEFAULT_ENERGY_CURVE_PROFILE.cycleLength;
  return {
    presetId: detectMatchingEnergyPreset(points),
    points,
    cycleLength,
    cycleDurationMinutes:
      typeof raw?.cycleDurationMinutes === "number" && Number.isFinite(raw.cycleDurationMinutes)
        ? Math.max(15, Math.min(180, Math.round(raw.cycleDurationMinutes)))
        : DEFAULT_ENERGY_CURVE_PROFILE.cycleDurationMinutes,
    loopMode,
  };
}

export function loadEnergyCurveProfile(): EnergyCurveProfile {
  if (typeof localStorage === "undefined") {
    return normalizeEnergyCurveProfile(DEFAULT_ENERGY_CURVE_PROFILE);
  }
  try {
    const raw = localStorage.getItem(ENERGY_CURVE_STORAGE_KEY);
    if (!raw) return normalizeEnergyCurveProfile(DEFAULT_ENERGY_CURVE_PROFILE);
    return normalizeEnergyCurveProfile(JSON.parse(raw) as Partial<EnergyCurveProfile>);
  } catch {
    return normalizeEnergyCurveProfile(DEFAULT_ENERGY_CURVE_PROFILE);
  }
}

export function persistEnergyCurveProfile(profile: EnergyCurveProfile): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(ENERGY_CURVE_STORAGE_KEY, JSON.stringify(profile));
  } catch {
    // ignore storage errors
  }
}

export function getEnergyCurveProfile(): EnergyCurveProfile {
  if (!activeEnergyCurveProfile) {
    activeEnergyCurveProfile = loadEnergyCurveProfile();
  }
  return {
    presetId: activeEnergyCurveProfile.presetId,
    points: [...activeEnergyCurveProfile.points] as [number, number, number, number],
    cycleLength: activeEnergyCurveProfile.cycleLength,
    cycleDurationMinutes:
      activeEnergyCurveProfile.cycleDurationMinutes ??
      DEFAULT_ENERGY_CURVE_PROFILE.cycleDurationMinutes,
    loopMode: normalizeEnergyCurveLoopMode(activeEnergyCurveProfile.loopMode),
  };
}

export function setEnergyCurveProfile(
  profile: Partial<EnergyCurveProfile>
): EnergyCurveProfile {
  const current = getEnergyCurveProfile();
  const normalized = normalizeEnergyCurveProfile({
    ...current,
    ...profile,
    points: profile.points ?? current.points,
  });
  activeEnergyCurveProfile = normalized;
  persistEnergyCurveProfile(normalized);
  notifyFeedbackListeners();
  return getEnergyCurveProfile();
}

export function setEnergyCurveLoopMode(loopMode: EnergyCurveLoopMode): EnergyCurveProfile {
  return setEnergyCurveProfile({ loopMode: normalizeEnergyCurveLoopMode(loopMode) });
}

export function setEnergyCurveCycleDurationMinutes(minutes: number): EnergyCurveProfile {
  const safe = Number.isFinite(minutes) ? Math.max(15, Math.min(180, Math.round(minutes))) : 60;
  return setEnergyCurveProfile({ cycleDurationMinutes: safe });
}

export function applyEnergyCurvePreset(
  presetId: Exclude<EnergyCurvePresetId, "custom">
): EnergyCurveProfile {
  const preset =
    ENERGY_CURVE_PRESETS.find((p) => p.id === presetId) ?? ENERGY_CURVE_PRESETS[0];
  return setEnergyCurveProfile({
    presetId: preset.id,
    points: [...preset.points] as [number, number, number, number],
  });
}

export function resetEnergyCurveProfile(): EnergyCurveProfile {
  activeEnergyCurveProfile = normalizeEnergyCurveProfile(DEFAULT_ENERGY_CURVE_PROFILE);
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(ENERGY_CURVE_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
  }
  notifyFeedbackListeners();
  return getEnergyCurveProfile();
}

function cosineInterpolate(start: number, end: number, frac: number): number {
  const clamped = Math.max(0, Math.min(1, frac));
  const cosFrac = (1 - Math.cos(Math.PI * clamped)) / 2;
  return start + (end - start) * cosFrac;
}

/**
 * Interpolates target energy (0..100) and target BPM along the 4-point curve
 * (`Warm-Up -> Peak -> Cruise -> Cooldown`) for a given session track depth.
 * - Finite (`finiteTotalTracks > 0`): maps linearly `0..1` across `finiteTotalTracks`.
 * - Infinite (`!finiteTotalTracks`) & `loopMode !== "hold"`: cycles smoothly every `cycleLength`
 *   (default 16) tracks via cosine interpolation (`Warm-Up -> Peak -> Cruise -> Cooldown -> Warm-Up`).
 * - Infinite & `loopMode === "hold"`: clamps at `Cooldown` once reached.
 */
export function getEnergyCurveTargetForDepth(
  profile: EnergyCurveProfile,
  sessionDepth: number,
  finiteTotalTracks?: number
): { targetEnergy: number; targetBpm: number; phaseLabel: string; progress: number; loopMode: EnergyCurveLoopMode } {
  const cycle = Math.max(4, profile.cycleLength || DEFAULT_ENERGY_CURVE_PROFILE.cycleLength);
  const safeDepth = Number.isFinite(sessionDepth) ? Math.max(0, sessionDepth) : 0;
  const loopMode = normalizeEnergyCurveLoopMode(profile.loopMode);
  const isFinitePlaylist =
    typeof finiteTotalTracks === "number" && Number.isFinite(finiteTotalTracks) && finiteTotalTracks > 0;
  const effectivePoints = getEffectiveEnergyCurvePoints(profile).adaptedPoints;

  let targetEnergy: number;
  let progress: number;
  let phaseLabel: string;

  if (!isFinitePlaylist && loopMode !== "hold") {
    // Smooth periodic cosine wave every `cycle` (16) tracks:
    // seg 0: Warm-Up -> Peak, seg 1: Peak -> Cruise, seg 2: Cruise -> Cooldown, seg 3: Cooldown -> Warm-Up
    const pos = safeDepth % cycle;
    progress = pos / cycle;
    const scaled = progress * 4;
    const seg = Math.min(3, Math.floor(scaled));
    const frac = scaled - seg;
    const start = effectivePoints[seg] ?? 55;
    const end = effectivePoints[(seg + 1) % 4] ?? start;
    targetEnergy = clampEnergy(cosineInterpolate(start, end, frac));
    phaseLabel = ENERGY_CURVE_LABELS[seg] ?? ENERGY_CURVE_LABELS[0];
  } else {
    const span = isFinitePlaylist ? Math.max(1, finiteTotalTracks! - 1) : Math.max(1, cycle - 1);
    progress = isFinitePlaylist && finiteTotalTracks! <= 1
      ? 0
      : Math.max(0, Math.min(1, safeDepth / span));
    const scaled = progress * 3;
    const seg = Math.min(2, Math.floor(scaled));
    const frac = scaled - seg;
    const start = effectivePoints[seg] ?? 55;
    const end = effectivePoints[seg + 1] ?? start;
    targetEnergy = clampEnergy(start + (end - start) * frac);
    phaseLabel =
      progress < 0.2
        ? ENERGY_CURVE_LABELS[0]
        : progress < 0.5
          ? ENERGY_CURVE_LABELS[1]
          : progress < 0.8
            ? ENERGY_CURVE_LABELS[2]
            : ENERGY_CURVE_LABELS[3];
  }

  // Map 0..100 normalized energy smoothly across 72..148 BPM
  const targetBpm = Math.round(72 + (targetEnergy / 100) * 76);

  return { targetEnergy, targetBpm, phaseLabel, progress, loopMode };
}

/**
 * Time-based + self-learning Energy Curve evaluator for Infinite Play & Live Playhead UI.
 * Smoothly advances along real elapsed listening minutes (default 60m wave) and returns
 * both base & adapted points so the UI can show the dashed adapted ghost curve.
 */
export function evaluateEnergyCurveAtTime(
  profile: EnergyCurveProfile,
  elapsedSessionMinutes: number,
  options?: {
    finiteTotalTracks?: number;
    sessionDepth?: number;
    now?: Date;
  }
): {
  targetEnergy: number;
  targetBpm: number;
  phaseLabel: string;
  phaseIndex: number;
  progress: number;
  loopMode: EnergyCurveLoopMode;
  cycleDurationMinutes: number;
  basePoints: [number, number, number, number];
  adaptedPoints: [number, number, number, number];
  hasAdaptation: boolean;
  bucketLabel: string;
} {
  const loopMode = normalizeEnergyCurveLoopMode(profile.loopMode);
  const cycleDurationMinutes = Math.max(
    15,
    Math.min(180, profile.cycleDurationMinutes ?? DEFAULT_ENERGY_CURVE_PROFILE.cycleDurationMinutes ?? 60)
  );
  const effective = getEffectiveEnergyCurvePoints(profile, options?.now);
  const pts = effective.adaptedPoints;
  const isFinitePlaylist =
    typeof options?.finiteTotalTracks === "number" &&
    Number.isFinite(options.finiteTotalTracks) &&
    options.finiteTotalTracks > 0;

  let progress: number;
  let targetEnergy: number;
  let phaseIndex: number;
  let phaseLabel: string;

  if (isFinitePlaylist) {
    const depth = Math.max(0, options?.sessionDepth ?? 0);
    const span = Math.max(1, options!.finiteTotalTracks! - 1);
    progress = options!.finiteTotalTracks! <= 1 ? 0 : Math.max(0, Math.min(1, depth / span));
    const scaled = progress * 3;
    const seg = Math.min(2, Math.floor(scaled));
    const frac = scaled - seg;
    targetEnergy = clampEnergy((pts[seg] ?? 55) + ((pts[seg + 1] ?? 55) - (pts[seg] ?? 55)) * frac);
    phaseIndex = progress < 0.25 ? 0 : progress < 0.5 ? 1 : progress < 0.75 ? 2 : 3;
    phaseLabel = ENERGY_CURVE_LABELS[phaseIndex] ?? ENERGY_CURVE_LABELS[0];
  } else {
    const safeMin = Number.isFinite(elapsedSessionMinutes) ? Math.max(0, elapsedSessionMinutes) : 0;
    if (loopMode !== "hold") {
      progress = (safeMin % cycleDurationMinutes) / cycleDurationMinutes;
      const scaled = progress * 4;
      const seg = Math.min(3, Math.floor(scaled));
      const frac = scaled - seg;
      targetEnergy = clampEnergy(cosineInterpolate(pts[seg] ?? 55, pts[(seg + 1) % 4] ?? 55, frac));
      phaseIndex = seg;
      phaseLabel = ENERGY_CURVE_LABELS[seg] ?? ENERGY_CURVE_LABELS[0];
    } else {
      progress = Math.max(0, Math.min(1, safeMin / cycleDurationMinutes));
      const scaled = progress * 3;
      const seg = Math.min(2, Math.floor(scaled));
      const frac = scaled - seg;
      targetEnergy = clampEnergy((pts[seg] ?? 55) + ((pts[seg + 1] ?? 55) - (pts[seg] ?? 55)) * frac);
      phaseIndex = progress < 0.25 ? 0 : progress < 0.5 ? 1 : progress < 0.75 ? 2 : 3;
      phaseLabel = ENERGY_CURVE_LABELS[phaseIndex] ?? ENERGY_CURVE_LABELS[0];
    }
  }

  const targetBpm = Math.round(72 + (targetEnergy / 100) * 76);
  return {
    targetEnergy,
    targetBpm,
    phaseLabel,
    phaseIndex,
    progress,
    loopMode,
    cycleDurationMinutes,
    basePoints: effective.basePoints,
    adaptedPoints: effective.adaptedPoints,
    hasAdaptation: effective.hasAdaptation,
    bucketLabel: effective.bucketLabel,
  };
}

/**
 * Backward-compatible alias for `getEnergyCurveTargetForDepth`.
 */
export function evaluateEnergyCurveAtDepth(
  profile: EnergyCurveProfile,
  sessionDepth: number,
  finiteTotalTracks?: number
): { targetEnergy: number; targetBpm: number; phaseLabel: string; progress: number; loopMode: EnergyCurveLoopMode } {
  return getEnergyCurveTargetForDepth(profile, sessionDepth, finiteTotalTracks);
}

export function isNonFlatEnergyCurve(profile: EnergyCurveProfile | null | undefined): boolean {
  if (!profile) return false;
  return !(profile.presetId === "flat" && profile.points.every((p) => p === 55));
}

/**
 * Computes candidate score adjustment from the active 4-point Energy Curve profile.
 * Default neutral Flat [55, 55, 55, 55] returns 0 so unconfigured sessions stay neutral.
 *
 * Strictly matches perceived acoustic energy (loudness, dynamic density, timbre/mood/genre)
 * WITHOUT coupling energy to raw BPM — an 85 BPM heavy metal/bass track scores high on a
 * High Energy curve, and a 140 BPM acoustic ballad scores high on a Low Energy curve.
 */
export function computeEnergyCurveScore(
  candidate: Track,
  profile: EnergyCurveProfile,
  sessionDepth: number,
  finiteTotalTracks?: number
): number {
  if (!isNonFlatEnergyCurve(profile)) return 0;

  const { targetEnergy } = getEnergyCurveTargetForDepth(
    profile,
    sessionDepth,
    finiteTotalTracks
  );
  const candEnergy = estimateTrackEnergy(candidate);
  const energyDiff = Math.abs(candEnergy - targetEnergy);

  // Sculpted piecewise curve so the user's Energy Curve decisively shapes track selection
  // instead of being drowned out by sonic-match (+40..+58) or artist-affinity (+28) bonuses:
  // - Within 10 pts of target: strong reward (+55 down to +25)
  // - 10..20 pts off target: transitions sharply into penalty (+25 down to -15)
  // - >20 pts off target: steep penalty (-15 down to -140)
  let score: number;
  if (energyDiff <= 10) {
    score = 55 - energyDiff * 3.0;
  } else if (energyDiff <= 20) {
    score = 25 - (energyDiff - 10) * 4.0;
  } else {
    score = Math.max(-140, -15 - (energyDiff - 20) * 4.5);
  }

  // Directional guard: prevent calm tracks from hijacking High Peaks (>= 70%)
  // and prevent loud bangers from crashing Deep Cooldowns (<= 35%).
  if (targetEnergy >= 70 && candEnergy < targetEnergy - 15) {
    score -= 25;
  } else if (targetEnergy <= 35 && candEnergy > targetEnergy + 15) {
    score -= 25;
  }

  return Math.max(-165, Math.round(score));
}

/**
 * In-memory LRU cache of AudioMuse-AI / OpenSubsonic `getSimilarSongs2` results
 * keyed by seed track ID so dynamic queue mixing, infinite queue, and radio can
 * chain sonic embeddings continuously without redundant server calls.
 */
const SONIC_MATCH_CACHE_MAX = 60;
const sonicMatchCache = new Map<string, Track[]>();

export function cacheSonicMatches(seedTrackId: string, matches: Track[]): void {
  if (!seedTrackId || matches.length === 0) return;
  if (sonicMatchCache.has(seedTrackId)) {
    sonicMatchCache.delete(seedTrackId);
  }
  sonicMatchCache.set(seedTrackId, matches);
  while (sonicMatchCache.size > SONIC_MATCH_CACHE_MAX) {
    const oldestKey = sonicMatchCache.keys().next().value;
    if (oldestKey !== undefined) sonicMatchCache.delete(oldestKey);
    else break;
  }
}

export function getCachedSonicMatches(seedTrackId?: string | null): Track[] {
  if (!seedTrackId) return [];
  return sonicMatchCache.get(seedTrackId) ?? [];
}

export function clearSonicMatchCache(): void {
  sonicMatchCache.clear();
}

/**
 * Merges multiple AudioMuse-AI sonic match lists (preserving rank priority, deduplicating by ID).
 */
export function mergeSonicMatches(...lists: Track[][]): Track[] {
  const seen = new Set<string>();
  const merged: Track[] = [];
  for (const list of lists) {
    for (const track of list) {
      if (!seen.has(track.id)) {
        seen.add(track.id);
        merged.push(track);
      }
    }
  }
  return merged;
}

export type DontRecommendKind = "track" | "album" | "artist";

export interface DontRecommendEntry {
  kind: DontRecommendKind;
  key: string;
  active: boolean;
  updatedAt: number;
}

export interface DontRecommendSyncPayload {
  entries: DontRecommendEntry[];
  updatedAt: number;
}

export interface DontRecommendList {
  trackIds: string[];
  albumIds: string[];
  artistNames: string[];
}

interface StoredDontRecommendV2 extends DontRecommendList {
  entries?: DontRecommendEntry[];
  updatedAt?: number;
}

type DontRecommendSyncContextProvider = () => {
  companionBase: string;
  headers: Record<string, string>;
} | null;

let dontRecommendSyncContextProvider: DontRecommendSyncContextProvider | null = null;

export function registerDontRecommendSyncContext(
  provider: DontRecommendSyncContextProvider | null
): void {
  dontRecommendSyncContextProvider = provider;
}

function normalizeDontRecommendKey(kind: DontRecommendKind, rawKey: string): string {
  const trimmed = rawKey.trim();
  return kind === "artist" ? trimmed.toLowerCase() : trimmed;
}

function isValidDontRecommendEntry(val: unknown): val is DontRecommendEntry {
  if (!val || typeof val !== "object") return false;
  const e = val as Partial<DontRecommendEntry>;
  return (
    (e.kind === "track" || e.kind === "album" || e.kind === "artist") &&
    typeof e.key === "string" &&
    e.key.trim().length > 0 &&
    typeof e.active === "boolean" &&
    typeof e.updatedAt === "number" &&
    Number.isFinite(e.updatedAt)
  );
}

function deriveDontRecommendList(entries: DontRecommendEntry[]): DontRecommendList {
  const trackIds: string[] = [];
  const albumIds: string[] = [];
  const artistNames: string[] = [];
  const seenTrack = new Set<string>();
  const seenAlbum = new Set<string>();
  const seenArtist = new Set<string>();

  for (const entry of entries) {
    if (!entry.active) continue;
    const normKey = normalizeDontRecommendKey(entry.kind, entry.key);
    if (!normKey) continue;
    if (entry.kind === "track" && !seenTrack.has(normKey)) {
      seenTrack.add(normKey);
      trackIds.push(normKey);
    } else if (entry.kind === "album" && !seenAlbum.has(normKey)) {
      seenAlbum.add(normKey);
      albumIds.push(normKey);
    } else if (entry.kind === "artist" && !seenArtist.has(normKey)) {
      seenArtist.add(normKey);
      artistNames.push(normKey);
    }
  }

  return { trackIds, albumIds, artistNames };
}

export function loadDontRecommendEntries(): DontRecommendEntry[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(DONT_RECOMMEND_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<StoredDontRecommendV2>;
    if (Array.isArray(parsed.entries)) {
      const normalized = parsed.entries
        .filter(isValidDontRecommendEntry)
        .map((e) => ({
          kind: e.kind,
          key: normalizeDontRecommendKey(e.kind, e.key),
          active: e.active,
          updatedAt: Math.floor(e.updatedAt),
        }))
        .filter((e) => e.key.length > 0);
      return mergeDontRecommendEntries(normalized, []);
    }

    // Auto-migrate legacy gamify_dont_recommend_v1 ({ trackIds, albumIds, artistNames })
    const now = Date.now();
    const migrated: DontRecommendEntry[] = [];
    if (Array.isArray(parsed.trackIds)) {
      for (const id of parsed.trackIds) {
        if (typeof id === "string" && id.trim()) {
          migrated.push({ kind: "track", key: id.trim(), active: true, updatedAt: now });
        }
      }
    }
    if (Array.isArray(parsed.albumIds)) {
      for (const id of parsed.albumIds) {
        if (typeof id === "string" && id.trim()) {
          migrated.push({ kind: "album", key: id.trim(), active: true, updatedAt: now });
        }
      }
    }
    if (Array.isArray(parsed.artistNames)) {
      for (const name of parsed.artistNames) {
        if (typeof name === "string" && name.trim()) {
          migrated.push({
            kind: "artist",
            key: name.trim().toLowerCase(),
            active: true,
            updatedAt: now,
          });
        }
      }
    }
    const merged = mergeDontRecommendEntries(migrated, []);
    if (merged.length > 0) {
      persistDontRecommendEntries(merged);
    }
    return merged;
  } catch {
    return [];
  }
}

function persistDontRecommendEntries(entries: DontRecommendEntry[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    const derived = deriveDontRecommendList(entries);
    const payload: StoredDontRecommendV2 = {
      ...derived,
      entries,
      updatedAt: Date.now(),
    };
    localStorage.setItem(DONT_RECOMMEND_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage errors
  }
}

export function saveDontRecommendEntries(entries: DontRecommendEntry[]): DontRecommendEntry[] {
  const normalized = mergeDontRecommendEntries(entries, []);
  persistDontRecommendEntries(normalized);
  notifyFeedbackListeners();
  return normalized;
}

/**
 * Last-Write-Wins (LWW) merge per `(kind, key)`: highest `updatedAt` wins so both
 * bans (`active: true`) and un-bans (`active: false` tombstones) sync cleanly across devices.
 */
export function mergeDontRecommendEntries(
  local: DontRecommendEntry[],
  remote: DontRecommendEntry[]
): DontRecommendEntry[] {
  const byComposite = new Map<string, DontRecommendEntry>();

  const upsert = (raw: DontRecommendEntry) => {
    if (!isValidDontRecommendEntry(raw)) return;
    const key = normalizeDontRecommendKey(raw.kind, raw.key);
    if (!key) return;
    const candidate: DontRecommendEntry = {
      kind: raw.kind,
      key,
      active: Boolean(raw.active),
      updatedAt: Math.floor(raw.updatedAt),
    };
    const composite = `${candidate.kind}::${candidate.key}`;
    const existing = byComposite.get(composite);
    if (!existing) {
      byComposite.set(composite, candidate);
      return;
    }
    if (candidate.updatedAt > existing.updatedAt) {
      byComposite.set(composite, candidate);
    } else if (candidate.updatedAt === existing.updatedAt && candidate.active !== existing.active) {
      // Deterministic tie-breaker when timestamps are identical
      byComposite.set(composite, { ...candidate, active: existing.active || candidate.active });
    }
  };

  for (const item of local) upsert(item);
  for (const item of remote) upsert(item);

  return Array.from(byComposite.values()).sort((a, b) => {
    if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
    return a.key.localeCompare(b.key);
  });
}

/**
 * Account-synced persistent "Don't Recommend" sync with Gamify Companion:
 * 1. GET /api/v1/preferences/dont-recommend
 * 2. LWW-merge remote tombstones with local entries
 * 3. Persist merged entries locally
 * 4. PUT /api/v1/preferences/dont-recommend
 * Graceful no-op when offline or no Companion URL is configured.
 */
export async function syncDontRecommendWithCompanion(
  companionBase?: string | null,
  headers?: Record<string, string>
): Promise<DontRecommendEntry[] | null> {
  const base = companionBase?.trim().replace(/\/+$/, "") ?? "";
  if (!base || typeof fetch === "undefined") {
    return null;
  }
  const url = `${base}/api/v1/preferences/dont-recommend`;
  const baseHeaders: Record<string, string> = { ...(headers ?? {}) };

  try {
    const getRes = await fetch(url, {
      method: "GET",
      headers: baseHeaders,
    });
    if (!getRes.ok) {
      return null;
    }
    const remoteBody = (await getRes.json().catch(() => null)) as
      | Partial<DontRecommendSyncPayload>
      | null;
    const remoteEntries = Array.isArray(remoteBody?.entries)
      ? remoteBody.entries.filter(isValidDontRecommendEntry)
      : [];

    const localEntries = loadDontRecommendEntries();
    const merged = mergeDontRecommendEntries(localEntries, remoteEntries);
    persistDontRecommendEntries(merged);
    notifyFeedbackListeners();

    const payload: DontRecommendSyncPayload = {
      entries: merged,
      updatedAt: Date.now(),
    };
    await fetch(url, {
      method: "PUT",
      headers: {
        ...baseHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    }).catch(() => {});

    return merged;
  } catch {
    return null;
  }
}

function triggerBackgroundDontRecommendSync(): void {
  if (!dontRecommendSyncContextProvider) return;
  try {
    const ctx = dontRecommendSyncContextProvider();
    if (ctx && ctx.companionBase) {
      void syncDontRecommendWithCompanion(ctx.companionBase, ctx.headers);
    }
  } catch {
    // ignore background sync errors
  }
}

export function loadDontRecommend(): DontRecommendList {
  const entries = loadDontRecommendEntries();
  return deriveDontRecommendList(entries);
}

export function clearDontRecommend(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(DONT_RECOMMEND_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function isDontRecommendTrack(trackId: string): boolean {
  return loadDontRecommend().trackIds.includes(trackId);
}

export function isDontRecommendAlbum(albumId: string): boolean {
  return loadDontRecommend().albumIds.includes(albumId);
}

export function isDontRecommendArtist(artistName: string): boolean {
  const norm = artistName.trim().toLowerCase();
  return norm.length > 0 && loadDontRecommend().artistNames.includes(norm);
}

function toggleDontRecommendEntry(kind: DontRecommendKind, rawKey: string): boolean {
  const normKey = normalizeDontRecommendKey(kind, rawKey);
  if (!normKey) return false;
  const entries = loadDontRecommendEntries();
  const idx = entries.findIndex((e) => e.kind === kind && e.key === normKey);
  const existing = idx >= 0 ? entries[idx] : null;
  const nextActive = !(existing?.active === true);
  const nextUpdatedAt = Math.max(Date.now(), (existing?.updatedAt ?? 0) + 1);
  const nextEntry: DontRecommendEntry = {
    kind,
    key: normKey,
    active: nextActive,
    updatedAt: nextUpdatedAt,
  };
  const updated =
    idx >= 0
      ? entries.map((e, i) => (i === idx ? nextEntry : e))
      : [...entries, nextEntry];
  persistDontRecommendEntries(updated);
  notifyFeedbackListeners();
  triggerBackgroundDontRecommendSync();
  return nextActive;
}

export function toggleDontRecommendTrack(trackId: string): boolean {
  return toggleDontRecommendEntry("track", trackId);
}

export function toggleDontRecommendAlbum(albumId: string): boolean {
  return toggleDontRecommendEntry("album", albumId);
}

export function toggleDontRecommendArtist(artistName: string): boolean {
  return toggleDontRecommendEntry("artist", artistName);
}

/**
 * Heavy penalty (-150) applied in Smart Queue, Infinite Queue, and Radio when a track,
 * its album, or its artist is marked "Don't Recommend".
 */
export function getDontRecommendPenalty(
  track: Track | null | undefined,
  list: DontRecommendList = loadDontRecommend()
): number {
  if (!track) return 0;
  if (list.trackIds.includes(track.id)) return 150;
  if (track.albumId && list.albumIds.includes(track.albumId)) return 150;
  const normArtist = (track.artist || "").trim().toLowerCase();
  if (normArtist && list.artistNames.includes(normArtist)) return 150;
  return 0;
}

export const SMART_QUEUE_MODES: Array<{
  id: SmartQueueMode;
  label: string;
  description: string;
}> = [
  {
    id: "balanced",
    label: "Balanced",
    description: "Matches energy, BPM & key with fresh similar artists",
  },
  {
    id: "familiar",
    label: "Familiar",
    description: "More songs & artists you already love, without repeats",
  },
  {
    id: "discover",
    label: "Discover",
    description: "Surfaces unheard & low-play tracks matching your current vibe",
  },
  {
    id: "deep_cuts",
    label: "Deep Cuts",
    description: "Lesser-played album cuts from related artists & genres",
  },
];

export function loadSmartQueueMode(): SmartQueueMode {
  if (typeof localStorage === "undefined") return "balanced";
  try {
    const raw = localStorage.getItem(SMART_QUEUE_MODE_KEY);
    if (
      raw === "balanced" ||
      raw === "familiar" ||
      raw === "discover" ||
      raw === "deep_cuts"
    ) {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return "balanced";
}

export function persistSmartQueueMode(mode: SmartQueueMode): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SMART_QUEUE_MODE_KEY, mode);
  } catch {
    // ignore storage errors
  }
}

function finiteOr(val: number | undefined, fallback: number): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

/**
 * Extracts normalized multi-genre, mood, and custom tags from a Track for tag-similarity scoring.
 */
export function extractTrackTags(track: Track | null | undefined): {
  genres: Set<string>;
  moods: Set<string>;
  custom: Set<string>;
} {
  const genres = new Set<string>();
  const moods = new Set<string>();
  const custom = new Set<string>();
  if (!track) return { genres, moods, custom };

  const addSplit = (target: Set<string>, raw?: string) => {
    if (!raw) return;
    for (const part of raw.split(/[;,/|]+/)) {
      const clean = part.trim().toLowerCase();
      if (clean.length >= 2) target.add(clean);
    }
  };

  addSplit(genres, track.genre);
  if (Array.isArray(track.genres)) {
    for (const g of track.genres) addSplit(genres, g);
  }

  addSplit(moods, track.mood);
  if (Array.isArray(track.moods)) {
    for (const m of track.moods) addSplit(moods, m);
  }

  if (Array.isArray(track.tags)) {
    for (const t of track.tags) addSplit(custom, t);
  }

  return { genres, moods, custom };
}

function countSetOverlap(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const item of a) {
    if (b.has(item)) n++;
  }
  return n;
}

/**
 * Lightweight, zero-dependency language detector for tracks using explicit language tags,
 * Unicode script detection (Japanese/Korean/Chinese/Cyrillic/Arabic/Greek),
 * genre/custom tag hints (J-Pop/Anime/K-Pop/Nederpop/Latin/French/German), and common stop-words.
 */
export function detectTrackLanguage(track: Track | null | undefined): string {
  if (!track) return "en";

  const tagged = track.language?.trim().toLowerCase();
  if (tagged && tagged.length >= 2) {
    return tagged.slice(0, 2);
  }

  const text = `${track.title || ""} ${track.artist || ""} ${track.album || ""}`;
  const tagCorpus = [
    track.genre || "",
    ...(track.genres ?? []),
    ...(track.tags ?? []),
  ]
    .join(" ")
    .toLowerCase();

  // 1. Unicode script detection (highest confidence)
  if (/[\u3040-\u309F\u30A0-\u30FF]/.test(text)) return "ja";
  if (/[\uAC00-\uD7AF\u1100-\u11FF]/.test(text)) return "ko";
  if (/[\u4E00-\u9FFF]/.test(text)) return "zh";
  if (/[\u0400-\u04FF]/.test(text)) return "ru";
  if (/[\u0600-\u06FF]/.test(text)) return "ar";
  if (/[\u0370-\u03FF]/.test(text)) return "el";

  // 2. Genre & custom tag hints
  if (/(j-?pop|j-?rock|anime|anisong|vocaloid|city\s*pop|touhou|shibuya|japanese)/i.test(tagCorpus)) {
    return "ja";
  }
  if (/(k-?pop|k-?rock|k-?r&b|k-?hip|korean)/i.test(tagCorpus)) {
    return "ko";
  }
  if (/(nederpop|dutch|nederlands)/i.test(tagCorpus)) {
    return "nl";
  }
  if (/(latin|reggaeton|salsa|bachata|spanish|español|corrido|cumbia)/i.test(tagCorpus)) {
    return "es";
  }
  if (/(french|chanson|français)/i.test(tagCorpus)) {
    return "fr";
  }
  if (/(german|deutsch|schlager|neue deutsche)/i.test(tagCorpus)) {
    return "de";
  }

  // 3. Lightweight Latin-script word hints on title
  const lowerTitle = ` ${(track.title || "").toLowerCase()} `;
  if (/\b(kimi|kokoro|yume|sekai|hikari|sora|yoru|sakura|ai\s+no|no\s+uta)\b/.test(lowerTitle)) {
    return "ja";
  }
  if (/\b(het|een|niet|jij|mijn|voor|zonder|altijd|liefde|wereld)\b/.test(lowerTitle)) {
    return "nl";
  }
  if (/\b(que|por|con|para|amor|corazón|noche|vida|siempre|contigo)\b/.test(lowerTitle)) {
    return "es";
  }
  if (/\b(les|des|pour|avec|dans|mon|ton|je\s+t|amour|nuit|coeur|cœur)\b/.test(lowerTitle)) {
    return "fr";
  }
  if (/\b(und|nicht|ich|dich|mich|liebe|nacht|welt|herz|über)\b/.test(lowerTitle)) {
    return "de";
  }

  return "en";
}

/**
 * Estimates a track's perceived energy (5..100) using our MIR psychoacoustic model:
 * live measured audio (RMS loudness + spectral centroid + spectral flux),
 * ReplayGain loudness & dynamic density (crest factor), and genre/mood/version timbre cues.
 * BPM is intentionally decoupled from energy.
 */
export function estimateTrackEnergy(track: Track | null | undefined): number {
  return estimatePerceivedEnergy(track);
}

/**
 * Computes BPM distance with DJ half-time / double-time folding (e.g. 85 BPM ~ 170 BPM).
 */
export function foldedBpmDistance(bpmA?: number, bpmB?: number): number {
  if (!bpmA || !bpmB || bpmA < 40 || bpmB < 40) return 14;
  const direct = Math.abs(bpmA - bpmB);
  const half = Math.abs(bpmA - bpmB * 0.5);
  const dbl = Math.abs(bpmA - bpmB * 2);
  return Math.min(direct, half, dbl);
}

/**
 * Returns a map of trackId -> recency penalty (0..45) from the timestamped play history DB.
 */
export function buildAntiRepeatPenaltyMap(nowMs = Date.now()): Map<string, number> {
  const penalties = new Map<string, number>();
  const sixHoursAgo = nowMs - 6 * 3_600_000;
  const twoHoursAgo = nowMs - 2 * 3_600_000;
  const history = getPlayHistory(sixHoursAgo);
  for (const ev of history) {
    const penalty = ev.playedAt >= twoHoursAgo ? 45 : 22;
    const prev = penalties.get(ev.trackId) ?? 0;
    if (penalty > prev) {
      penalties.set(ev.trackId, penalty);
    }
  }
  return penalties;
}

export interface TransitionFlowScore {
  score: number;
  bpmDiff: number;
  energyDiff: number;
  harmonic: ReturnType<typeof camelotCompatibility>;
}

/**
 * Scores how smoothly `candidate` flows directly after `prev` (harmonic key, BPM, energy, genre/mood).
 */
export function scoreTransitionFlow(
  prev: Track,
  candidate: Track,
  options?: { deferBpmBoost?: boolean }
): TransitionFlowScore {
  let score = 0;
  const bpmDiff = foldedBpmDistance(prev.bpm, candidate.bpm);
  const energyDiff = Math.abs(estimateTrackEnergy(prev) - estimateTrackEnergy(candidate));
  const harmonic = camelotCompatibility(inferCamelotKey(prev), inferCamelotKey(candidate));

  // Moods, multi-genres, custom tags, vibe/energy, era, and language are the primary drivers.
  // BPM is only a gentle bonus (0..+5, never penalized) since AutoMix handles tempo matching.
  const prevTags = extractTrackTags(prev);
  const candTags = extractTrackTags(candidate);

  const moodOverlap = countSetOverlap(prevTags.moods, candTags.moods);
  if (moodOverlap > 0) {
    score += Math.min(28, moodOverlap * 18);
  }

  const genreOverlap = countSetOverlap(prevTags.genres, candTags.genres);
  if (genreOverlap > 0) {
    score += Math.min(28, genreOverlap * 16);
  }

  const customTagOverlap = countSetOverlap(prevTags.custom, candTags.custom);
  if (customTagOverlap > 0) {
    score += Math.min(24, customTagOverlap * 14);
  }

  // Era / release year proximity bonus
  if (prev.year && candidate.year && prev.year > 1900 && candidate.year > 1900) {
    const yearDiff = Math.abs(prev.year - candidate.year);
    if (yearDiff <= 5) score += 8;
    else if (yearDiff <= 12) score += 4;
  }

  const rawEnergyFlow = Math.max(-12, 22 - energyDiff * 0.6);
  // When a sculpted non-flat Energy Curve is active, damp previous-track energy inertia
  // so climbing from Warm-Up (50%) -> Peak (75%) isn't penalized for leaving the old energy level.
  score += options?.deferBpmBoost ? rawEnergyFlow * 0.2 : rawEnergyFlow;

  if (harmonic === "exact") score += 14;
  else if (harmonic === "adjacent") score += 10;
  else if (harmonic === "relative") score += 8;

  const rawBpmBonus = Math.max(0, 5 - bpmDiff * 0.25);
  score += options?.deferBpmBoost ? rawBpmBonus * 0.5 : rawBpmBonus;

  // Same-language priority (prevents jarring language switches unless catalog requires it)
  const prevLang = detectTrackLanguage(prev);
  const candLang = detectTrackLanguage(candidate);
  if (prevLang === candLang) {
    score += 26;
  } else {
    score -= 22;
  }

  return { score, bpmDiff, energyDiff, harmonic };
}

export function recordEarlySkipFeedback(
  track: Track | null | undefined,
  elapsedSec: number,
  durationSec?: number
): boolean {
  if (!Number.isFinite(elapsedSec) || elapsedSec < EARLY_SKIP_MIN_SECONDS) {
    return false;
  }
  const effectiveDur =
    typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0
      ? durationSec
      : (track?.durationSecs ?? 0);
  if (!track || !isEarlySkip(elapsedSec, effectiveDur)) {
    return false;
  }

  const normArtist = (track.artist || "").trim().toLowerCase();
  if (normArtist) {
    sessionFeedbackState.skippedArtists[normArtist] =
      (sessionFeedbackState.skippedArtists[normArtist] ?? 0) + 1;
  }

  const energyBand = getEnergyBand(estimateTrackEnergy(track));
  sessionFeedbackState.skippedEnergyBands[energyBand] =
    (sessionFeedbackState.skippedEnergyBands[energyBand] ?? 0) + 1;

  const bpmCluster = getBpmCluster(track.bpm);
  if (bpmCluster !== null) {
    sessionFeedbackState.skippedBpmClusters[bpmCluster] =
      (sessionFeedbackState.skippedBpmClusters[bpmCluster] ?? 0) + 1;
  }

  const tags = extractTrackTags(track);
  for (const genre of tags.genres) {
    sessionFeedbackState.skippedGenres[genre] =
      (sessionFeedbackState.skippedGenres[genre] ?? 0) + 1;
  }
  for (const mood of tags.moods) {
    sessionFeedbackState.skippedMoods[mood] =
      (sessionFeedbackState.skippedMoods[mood] ?? 0) + 1;
  }

  const era = getTrackEra(track.year);
  if (era) {
    sessionFeedbackState.skippedEras[era] =
      (sessionFeedbackState.skippedEras[era] ?? 0) + 1;
  }

  const lang = normalizeTrackLanguage(track.language);
  if (lang) {
    sessionFeedbackState.skippedLanguages[lang] =
      (sessionFeedbackState.skippedLanguages[lang] ?? 0) + 1;
  }

  const camelotKey = inferCamelotKey(track);
  if (camelotKey) {
    sessionFeedbackState.skippedKeys[camelotKey] =
      (sessionFeedbackState.skippedKeys[camelotKey] ?? 0) + 1;
  }

  sessionFeedbackState.earlySkipCount += 1;
  sessionFeedbackState.consecutiveEarlySkips += 1;
  sessionFeedbackState.lastSkippedArtist = track.artist || null;
  sessionFeedbackState.lastSkippedAt = Date.now();
  sessionFeedbackState.lastSkipIntent =
    elapsedSec <= 8 ? "instant_vibe" : elapsedSec >= 15 ? "song_reject" : "standard";
  recordPersistentSkip(track, {
    genres: Array.from(tags.genres),
    moods: Array.from(tags.moods),
    energyBand,
  });
  const curCurve = getEnergyCurveProfile();
  const curTarget = getEnergyCurveTargetForDepth(curCurve, sessionFeedbackState.sessionTrackDepth);
  const phaseIdx = Math.min(3, Math.floor(curTarget.progress * 4));
  recordEnergyEarlySkip(estimateTrackEnergy(track), phaseIdx, curTarget.targetEnergy);
  notifyFeedbackListeners();
  return true;
}

export function recordCompletionFeedback(
  track: Track | null | undefined,
  elapsedSec: number,
  durationSec?: number,
  options?: { isReplay?: boolean }
): boolean {
  if (!track) return false;
  const effectiveDur =
    typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0
      ? durationSec
      : track.durationSecs;
  const isReplay = options?.isReplay === true;
  if (!isReplay && !isTrackCompleted(elapsedSec, effectiveDur)) {
    return false;
  }

  const tags = extractTrackTags(track);
  const bpmCluster = getBpmCluster(track.bpm);

  // Rolling window of the last 4 completed tracks (newest first) for decaying completion boost
  sessionFeedbackState.recentCompletions = [
    { genres: Array.from(tags.genres), moods: Array.from(tags.moods), bpmCluster },
    ...sessionFeedbackState.recentCompletions,
  ].slice(0, COMPLETION_HISTORY_WINDOW);

  // Keep summary maps synchronized with the active rolling 4-track window
  const nextBoostedGenres: Record<string, number> = {};
  const nextBoostedMoods: Record<string, number> = {};
  const nextBoostedBpmClusters: Record<number, number> = {};
  for (const entry of sessionFeedbackState.recentCompletions) {
    for (const genre of entry.genres) {
      nextBoostedGenres[genre] = (nextBoostedGenres[genre] ?? 0) + 1;
    }
    for (const mood of entry.moods) {
      nextBoostedMoods[mood] = (nextBoostedMoods[mood] ?? 0) + 1;
    }
    if (entry.bpmCluster !== null) {
      nextBoostedBpmClusters[entry.bpmCluster] =
        (nextBoostedBpmClusters[entry.bpmCluster] ?? 0) + 1;
    }
  }
  sessionFeedbackState.boostedGenres = nextBoostedGenres;
  sessionFeedbackState.boostedMoods = nextBoostedMoods;
  sessionFeedbackState.boostedBpmClusters = nextBoostedBpmClusters;

  // Softly clear/reduce prior skip penalties for this artist & matching vibes when user completes or replays
  const normArtist = (track.artist || "").trim().toLowerCase();
  if (normArtist && sessionFeedbackState.skippedArtists[normArtist]) {
    delete sessionFeedbackState.skippedArtists[normArtist];
  }
  const completedEnergyBand = getEnergyBand(estimateTrackEnergy(track));
  if (sessionFeedbackState.skippedEnergyBands[completedEnergyBand]) {
    const nextCount = sessionFeedbackState.skippedEnergyBands[completedEnergyBand] - 1;
    if (nextCount <= 0) delete sessionFeedbackState.skippedEnergyBands[completedEnergyBand];
    else sessionFeedbackState.skippedEnergyBands[completedEnergyBand] = nextCount;
  }
  for (const genre of tags.genres) {
    if (sessionFeedbackState.skippedGenres[genre]) {
      const nextCount = sessionFeedbackState.skippedGenres[genre] - 1;
      if (nextCount <= 0) delete sessionFeedbackState.skippedGenres[genre];
      else sessionFeedbackState.skippedGenres[genre] = nextCount;
    }
  }
  for (const mood of tags.moods) {
    if (sessionFeedbackState.skippedMoods[mood]) {
      const nextCount = sessionFeedbackState.skippedMoods[mood] - 1;
      if (nextCount <= 0) delete sessionFeedbackState.skippedMoods[mood];
      else sessionFeedbackState.skippedMoods[mood] = nextCount;
    }
  }
  recordSkipMemoryRedemption(track, isReplay ? "replay" : "completed", {
    genres: Array.from(tags.genres),
    moods: Array.from(tags.moods),
    energyBand: completedEnergyBand,
  });
  recordEnergyCompletion(estimateTrackEnergy(track));

  sessionFeedbackState.completionCount += 1;
  sessionFeedbackState.consecutiveEarlySkips = 0;
  sessionFeedbackState.rapidBrowseActive = false;
  if (isReplay) {
    sessionFeedbackState.replayCount += 1;
  }
  notifyFeedbackListeners();
  return true;
}

/**
 * Maps normalized logarithmic entity affinity (`0..1`) to a mode-scaled score contribution:
 * - `balanced`: `0..+18`
 * - `familiar`: `0..+28`
 * - `discover`: `-8..+4` (gentle inversion so unfamiliar gems surface)
 * - `deep_cuts`: `-4..+6`
 */
export function scoreModeScaledAffinity(affinityScore: number, mode: SmartQueueMode): number {
  const a = Number.isFinite(affinityScore) ? Math.max(0, Math.min(1, affinityScore)) : 0;
  switch (mode) {
    case "familiar":
      return Math.round(a * 28);
    case "discover":
      return Math.round(4 - a * 12);
    case "deep_cuts":
      return Math.round(6 - a * 10);
    case "balanced":
    default:
      return Math.round(a * 18);
  }
}

export interface TrackPlayOutcomeOptions {
  isReplay?: boolean;
  isManualPick?: boolean;
  isStarred?: boolean;
  hadSeekBack?: boolean;
  /** Explicitly mark whether this completion came from passive autoplay. */
  isPassiveAutoplay?: boolean;
  sleepTimerActive?: boolean;
  afkMinutes?: number;
  excludedPlaylist?: boolean;
  /** Optional explicit history array for affinity lookup (defaults to getPlayHistory()). */
  history?: readonly PlayHistoryEvent[];
  nowMs?: number;
}

export interface TrackPlayOutcomeResult {
  outcome: PlayOutcome;
  ignored: boolean;
  ignoreReason?: "interlude" | "excluded_playlist" | "accidental_tap";
  learningWeight: number;
  skipIntent?: SkipIntentKind;
  artistAffinityMultiplier?: number;
  rapidBrowseActive: boolean;
  consecutiveEarlySkips: number;
}

function syncRecentCompletionMaps(): void {
  const nextBoostedGenres: Record<string, number> = {};
  const nextBoostedMoods: Record<string, number> = {};
  const nextBoostedBpmClusters: Record<number, number> = {};
  for (const entry of sessionFeedbackState.recentCompletions) {
    for (const genre of entry.genres) {
      nextBoostedGenres[genre] = (nextBoostedGenres[genre] ?? 0) + 1;
    }
    for (const mood of entry.moods) {
      nextBoostedMoods[mood] = (nextBoostedMoods[mood] ?? 0) + 1;
    }
    if (entry.bpmCluster !== null) {
      nextBoostedBpmClusters[entry.bpmCluster] =
        (nextBoostedBpmClusters[entry.bpmCluster] ?? 0) + 1;
    }
  }
  sessionFeedbackState.boostedGenres = nextBoostedGenres;
  sessionFeedbackState.boostedMoods = nextBoostedMoods;
  sessionFeedbackState.boostedBpmClusters = nextBoostedBpmClusters;
}

/**
 * Unified 4-Zone Play-Outcome & Dynamic Learning Engine (v2.7.1):
 * - Interlude Guard (`< 60s`): ignored for vibe/skip learning.
 * - Excluded Playlist Guard: skips Flow learning (`0x`).
 * - AFK / Sleep-Timer Dampener (`sleepTimerActive` or `afkMinutes > 45`): scales weight to `0.25x`.
 * - Early Skip (`< 20%` or `< 30s`, `>= 2s`):
 *   * Rapid-Browse Guard (`>= 4` skips within `20s`): pauses persistent skip writes & applies a single gentle vibe pivot.
 *   * Affinity-scaled artist penalty (`0.30x..1.0x`), shifting 60% of dampened delta onto Track + Energy/Mood.
 *   * Timing intent (`2–8s` `instant_vibe` 1.3x Energy/Mood & 0.75x Artist; `15–30s` `song_reject` 1.3x Track & 0.75x Genre/Mood).
 *   * `2+` consecutive early skips apply `1.5x` vibe pivot; cumulative genre/mood/energy penalties capped at `-32`.
 * - Mid Skip (`20%–55%`): `-8` track-only penalty (no artist/genre/mood/energy punishment).
 * - Neutral (`55%–84%`): no penalty.
 * - Full Play (`>= 85%`) / Replay:
 *   * Splits Passive Autoplay (`+3` Track / `+4` Vibe, cap `+10`, 4-track decay, falls off after `3+` consecutive passive plays of same genre/artist)
 *     vs Active Signals (Replay / Star / Manual Pick / Seek-Back: `+10..+15` Track, `+6` Artist, `+5` Album, `+8` Mood, `+6` Genre)
 *     + skip redemption & resets `consecutiveEarlySkips`.
 */
export function recordTrackPlayOutcome(
  track: Track | null | undefined,
  listenedSecs: number,
  durationSecs?: number,
  opts?: TrackPlayOutcomeOptions
): TrackPlayOutcomeResult {
  if (!track) {
    return {
      outcome: "neutral",
      ignored: true,
      learningWeight: 0,
      rapidBrowseActive: sessionFeedbackState.rapidBrowseActive,
      consecutiveEarlySkips: sessionFeedbackState.consecutiveEarlySkips,
    };
  }

  const effectiveDur =
    typeof durationSecs === "number" && Number.isFinite(durationSecs) && durationSecs > 0
      ? durationSecs
      : (track.durationSecs ?? 0);

  if (!Number.isFinite(effectiveDur) || effectiveDur < INTERLUDE_MIN_DURATION_SECS) {
    return {
      outcome: "neutral",
      ignored: true,
      ignoreReason: "interlude",
      learningWeight: 0,
      rapidBrowseActive: sessionFeedbackState.rapidBrowseActive,
      consecutiveEarlySkips: sessionFeedbackState.consecutiveEarlySkips,
    };
  }

  const safeListened = Number.isFinite(listenedSecs) ? Math.max(0, listenedSecs) : 0;
  const outcome = classifyPlayOutcome(safeListened, effectiveDur, opts?.isReplay === true);

  if (opts?.excludedPlaylist) {
    return {
      outcome,
      ignored: true,
      ignoreReason: "excluded_playlist",
      learningWeight: 0,
      rapidBrowseActive: sessionFeedbackState.rapidBrowseActive,
      consecutiveEarlySkips: sessionFeedbackState.consecutiveEarlySkips,
    };
  }

  const isAfkDampened =
    Boolean(opts?.sleepTimerActive) ||
    (typeof opts?.afkMinutes === "number" &&
      Number.isFinite(opts.afkMinutes) &&
      opts.afkMinutes > AFK_DAMPEN_MINUTES_THRESHOLD);
  const learningWeight = isAfkDampened ? AFK_LEARNING_WEIGHT : 1.0;
  const nowMs = opts?.nowMs ?? Date.now();

  const tags = extractTrackTags(track);
  const trackEnergy = estimateTrackEnergy(track);
  const energyBand = getEnergyBand(trackEnergy);
  const bpmCluster = getBpmCluster(track.bpm);
  const normArtist = (track.artist || "").trim().toLowerCase();
  const normAlbum = (track.album || "").trim().toLowerCase();

  // Ensure optional maps exist on state
  sessionFeedbackState.skippedTracks = sessionFeedbackState.skippedTracks ?? {};
  sessionFeedbackState.skippedArtistPenalties = sessionFeedbackState.skippedArtistPenalties ?? {};
  sessionFeedbackState.skippedGenrePenalties = sessionFeedbackState.skippedGenrePenalties ?? {};
  sessionFeedbackState.skippedMoodPenalties = sessionFeedbackState.skippedMoodPenalties ?? {};
  sessionFeedbackState.skippedEnergyBandPenalties =
    sessionFeedbackState.skippedEnergyBandPenalties ?? {};
  sessionFeedbackState.boostedTracks = sessionFeedbackState.boostedTracks ?? {};
  sessionFeedbackState.boostedArtists = sessionFeedbackState.boostedArtists ?? {};
  sessionFeedbackState.boostedAlbums = sessionFeedbackState.boostedAlbums ?? {};
  sessionFeedbackState.recentSkipTimestamps = sessionFeedbackState.recentSkipTimestamps ?? [];

  // 1. EARLY SKIP (<20% or <30s, >=2s)
  if (outcome === "early_skip") {
    const recentTs = sessionFeedbackState.recentSkipTimestamps.filter(
      (ts) => nowMs - ts <= RAPID_BROWSE_WINDOW_MS
    );
    recentTs.push(nowMs);
    sessionFeedbackState.recentSkipTimestamps = recentTs;

    sessionFeedbackState.earlySkipCount += 1;
    sessionFeedbackState.consecutiveEarlySkips += 1;
    sessionFeedbackState.lastSkippedArtist = track.artist || null;
    sessionFeedbackState.lastSkippedAt = nowMs;

    // Rapid-Browse Guard (>=4 skips within 20s): pause persistent skip writes & apply single gentle pivot
    if (recentTs.length >= RAPID_BROWSE_SKIP_THRESHOLD) {
      sessionFeedbackState.rapidBrowseActive = true;
      sessionFeedbackState.lastSkipIntent = "rapid_browse";

      const gentlePivot = Math.max(2, Math.round(8 * learningWeight));
      sessionFeedbackState.skippedEnergyBands[energyBand] =
        (sessionFeedbackState.skippedEnergyBands[energyBand] ?? 0) + 1;
      sessionFeedbackState.skippedEnergyBandPenalties[energyBand] = Math.min(
        SESSION_PENALTY_CEILING,
        (sessionFeedbackState.skippedEnergyBandPenalties[energyBand] ?? 0) + gentlePivot
      );
      for (const mood of tags.moods) {
        sessionFeedbackState.skippedMoods[mood] = (sessionFeedbackState.skippedMoods[mood] ?? 0) + 1;
        sessionFeedbackState.skippedMoodPenalties[mood] = Math.min(
          SESSION_PENALTY_CEILING,
          (sessionFeedbackState.skippedMoodPenalties[mood] ?? 0) + gentlePivot
        );
      }

      notifyFeedbackListeners();
      return {
        outcome: "early_skip",
        ignored: false,
        learningWeight,
        skipIntent: "rapid_browse",
        artistAffinityMultiplier: sessionFeedbackState.lastArtistAffinityMultiplier,
        rapidBrowseActive: true,
        consecutiveEarlySkips: sessionFeedbackState.consecutiveEarlySkips,
      };
    }

    sessionFeedbackState.rapidBrowseActive = false;

    const history = opts?.history ?? getPlayHistory();
    const affinity = computeEntityAffinity(track, history);
    const mult = affinity.skipPenaltyMultiplier;
    sessionFeedbackState.lastArtistAffinityMultiplier = mult;

    let intent: SkipIntentKind = "standard";
    let vibeIntentScale = 1.0;
    let artistIntentScale = 1.0;
    let trackIntentScale = 1.0;

    if (safeListened >= 2 && safeListened <= 8) {
      intent = "instant_vibe";
      vibeIntentScale = 1.3;
      artistIntentScale = 0.75;
    } else if (safeListened >= 15 && safeListened <= 30) {
      intent = "song_reject";
      trackIntentScale = 1.3;
      vibeIntentScale = 0.75;
    }
    sessionFeedbackState.lastSkipIntent = intent;

    const consecutiveVibeScale = sessionFeedbackState.consecutiveEarlySkips >= 2 ? 1.5 : 1.0;

    const baseArtistPen = SKIP_ARTIST_PENALTY;
    const effectiveArtistDelta = baseArtistPen * mult * artistIntentScale * learningWeight;
    const dampenedShift = (1 - mult) * baseArtistPen * 0.6 * learningWeight;
    const trackShift = dampenedShift * 0.5;
    const vibeShift = dampenedShift * 0.5;

    const trackDelta = 16 * trackIntentScale * learningWeight + trackShift;
    const energyDelta =
      SKIP_ENERGY_BAND_PENALTY * vibeIntentScale * consecutiveVibeScale * learningWeight + vibeShift;
    const moodDelta =
      SKIP_MOOD_PENALTY * vibeIntentScale * consecutiveVibeScale * learningWeight + vibeShift;
    const genreDelta =
      SKIP_GENRE_PENALTY * vibeIntentScale * consecutiveVibeScale * learningWeight;

    if (normArtist) {
      sessionFeedbackState.skippedArtists[normArtist] =
        (sessionFeedbackState.skippedArtists[normArtist] ?? 0) + 1;
      sessionFeedbackState.skippedArtistPenalties[normArtist] = Math.min(
        40,
        Math.round((sessionFeedbackState.skippedArtistPenalties[normArtist] ?? 0) + effectiveArtistDelta)
      );
    }

    if (track.id) {
      sessionFeedbackState.skippedTracks[track.id] = Math.min(
        40,
        Math.round((sessionFeedbackState.skippedTracks[track.id] ?? 0) + trackDelta)
      );
    }

    sessionFeedbackState.skippedEnergyBands[energyBand] =
      (sessionFeedbackState.skippedEnergyBands[energyBand] ?? 0) + 1;
    sessionFeedbackState.skippedEnergyBandPenalties[energyBand] = Math.min(
      SESSION_PENALTY_CEILING,
      Math.round((sessionFeedbackState.skippedEnergyBandPenalties[energyBand] ?? 0) + energyDelta)
    );

    if (bpmCluster !== null) {
      sessionFeedbackState.skippedBpmClusters[bpmCluster] =
        (sessionFeedbackState.skippedBpmClusters[bpmCluster] ?? 0) + 1;
    }

    for (const genre of tags.genres) {
      sessionFeedbackState.skippedGenres[genre] = (sessionFeedbackState.skippedGenres[genre] ?? 0) + 1;
      sessionFeedbackState.skippedGenrePenalties[genre] = Math.min(
        SESSION_PENALTY_CEILING,
        Math.round((sessionFeedbackState.skippedGenrePenalties[genre] ?? 0) + genreDelta)
      );
    }

    for (const mood of tags.moods) {
      sessionFeedbackState.skippedMoods[mood] = (sessionFeedbackState.skippedMoods[mood] ?? 0) + 1;
      sessionFeedbackState.skippedMoodPenalties[mood] = Math.min(
        SESSION_PENALTY_CEILING,
        Math.round((sessionFeedbackState.skippedMoodPenalties[mood] ?? 0) + moodDelta)
      );
    }

    const era = getTrackEra(track.year);
    if (era) {
      sessionFeedbackState.skippedEras[era] = (sessionFeedbackState.skippedEras[era] ?? 0) + 1;
    }
    const lang = normalizeTrackLanguage(track.language);
    if (lang) {
      sessionFeedbackState.skippedLanguages[lang] =
        (sessionFeedbackState.skippedLanguages[lang] ?? 0) + 1;
    }
    const camelotKey = inferCamelotKey(track);
    if (camelotKey) {
      sessionFeedbackState.skippedKeys[camelotKey] =
        (sessionFeedbackState.skippedKeys[camelotKey] ?? 0) + 1;
    }

    recordPersistentSkip(track, {
      genres: Array.from(tags.genres),
      moods: Array.from(tags.moods),
      energyBand,
      nowMs,
      artistWeight: Math.max(0.1, Math.round(mult * artistIntentScale * learningWeight * 100) / 100),
      trackWeight: Math.max(0.1, Math.round(trackIntentScale * learningWeight * 100) / 100),
      vibeWeight: Math.max(0.1, Math.round(0.75 * vibeIntentScale * learningWeight * 100) / 100),
    });

    if (!isAfkDampened) {
      const curCurve = getEnergyCurveProfile();
      const curTarget = getEnergyCurveTargetForDepth(curCurve, sessionFeedbackState.sessionTrackDepth);
      const phaseIdx = Math.min(3, Math.floor(curTarget.progress * 4));
      recordEnergyEarlySkip(trackEnergy, phaseIdx, curTarget.targetEnergy);
    }

    notifyFeedbackListeners();
    return {
      outcome: "early_skip",
      ignored: false,
      learningWeight,
      skipIntent: intent,
      artistAffinityMultiplier: mult,
      rapidBrowseActive: false,
      consecutiveEarlySkips: sessionFeedbackState.consecutiveEarlySkips,
    };
  }

  // 2. MID SKIP (20%–55%): light -8 track-only penalty, no artist/genre/mood/energy punishment
  if (outcome === "mid_skip") {
    sessionFeedbackState.lastSkipIntent = "mid_skip";
    sessionFeedbackState.rapidBrowseActive = false;
    const trackPen = Math.max(1, Math.round(MID_SKIP_TRACK_PENALTY * learningWeight));
    if (track.id) {
      sessionFeedbackState.skippedTracks[track.id] = Math.min(
        24,
        (sessionFeedbackState.skippedTracks[track.id] ?? 0) + trackPen
      );
    }
    notifyFeedbackListeners();
    return {
      outcome: "mid_skip",
      ignored: false,
      learningWeight,
      skipIntent: "mid_skip",
      rapidBrowseActive: false,
      consecutiveEarlySkips: sessionFeedbackState.consecutiveEarlySkips,
    };
  }

  // 3. NEUTRAL (55%–84% or <2s accidental tap): no penalty
  if (outcome === "neutral") {
    if (safeListened < EARLY_SKIP_MIN_SECONDS) {
      return {
        outcome: "neutral",
        ignored: true,
        ignoreReason: "accidental_tap",
        learningWeight,
        rapidBrowseActive: sessionFeedbackState.rapidBrowseActive,
        consecutiveEarlySkips: sessionFeedbackState.consecutiveEarlySkips,
      };
    }
    sessionFeedbackState.rapidBrowseActive = false;
    return {
      outcome: "neutral",
      ignored: false,
      learningWeight,
      rapidBrowseActive: false,
      consecutiveEarlySkips: sessionFeedbackState.consecutiveEarlySkips,
    };
  }

  // 4. FULL PLAY (>=85%) / REPLAY
  sessionFeedbackState.consecutiveEarlySkips = 0;
  sessionFeedbackState.rapidBrowseActive = false;
  sessionFeedbackState.recentSkipTimestamps = [];

  const isReplay = outcome === "replay" || opts?.isReplay === true;
  const isActiveSignal = Boolean(
    isReplay ||
      opts?.isStarred ||
      opts?.isManualPick ||
      opts?.hadSeekBack ||
      opts?.isPassiveAutoplay === false
  );

  let effectiveCompletionWeight = learningWeight;

  if (!isActiveSignal) {
    // Passive Autoplay completion: +3 Track / +4 Vibe, cap +10, falls off after 3+ consecutive passive plays of same genre/artist
    const primaryGenre = Array.from(tags.genres)[0] ?? null;
    if (normArtist && normArtist === sessionFeedbackState.lastPassiveArtist) {
      sessionFeedbackState.consecutivePassiveArtistPlays =
        (sessionFeedbackState.consecutivePassiveArtistPlays ?? 0) + 1;
    } else {
      sessionFeedbackState.lastPassiveArtist = normArtist || null;
      sessionFeedbackState.consecutivePassiveArtistPlays = normArtist ? 1 : 0;
    }
    if (primaryGenre && primaryGenre === sessionFeedbackState.lastPassiveGenre) {
      sessionFeedbackState.consecutivePassiveGenrePlays =
        (sessionFeedbackState.consecutivePassiveGenrePlays ?? 0) + 1;
    } else {
      sessionFeedbackState.lastPassiveGenre = primaryGenre;
      sessionFeedbackState.consecutivePassiveGenrePlays = primaryGenre ? 1 : 0;
    }

    const passiveFalloff =
      (sessionFeedbackState.consecutivePassiveArtistPlays ?? 0) > 3 ||
      (sessionFeedbackState.consecutivePassiveGenrePlays ?? 0) > 3;

    if (passiveFalloff) {
      effectiveCompletionWeight = 0;
    } else if (track.id) {
      const passiveTrackBoost = Math.round(3 * learningWeight);
      if (passiveTrackBoost > 0) {
        sessionFeedbackState.boostedTracks[track.id] = Math.min(
          PASSIVE_COMPLETION_BOOST_CAP,
          Math.max(sessionFeedbackState.boostedTracks[track.id] ?? 0, passiveTrackBoost)
        );
      }
    }
  } else {
    // Active signal (Replay / Star / Manual Pick / Seek-Back): reset passive streak & apply full boost
    sessionFeedbackState.consecutivePassiveArtistPlays = 0;
    sessionFeedbackState.consecutivePassiveGenrePlays = 0;
    sessionFeedbackState.lastPassiveArtist = null;
    sessionFeedbackState.lastPassiveGenre = null;

    const baseTrackBoost = isReplay || opts?.isStarred ? 15 : 10;
    if (track.id) {
      sessionFeedbackState.boostedTracks[track.id] = Math.min(
        15,
        Math.max(
          sessionFeedbackState.boostedTracks[track.id] ?? 0,
          Math.round(baseTrackBoost * learningWeight)
        )
      );
    }
    if (normArtist) {
      sessionFeedbackState.boostedArtists[normArtist] = Math.min(
        12,
        Math.max(sessionFeedbackState.boostedArtists[normArtist] ?? 0, Math.round(6 * learningWeight))
      );
    }
    if (normAlbum) {
      sessionFeedbackState.boostedAlbums[normAlbum] = Math.min(
        10,
        Math.max(sessionFeedbackState.boostedAlbums[normAlbum] ?? 0, Math.round(5 * learningWeight))
      );
    }
  }

  if (effectiveCompletionWeight > 0) {
    sessionFeedbackState.recentCompletions = [
      {
        genres: Array.from(tags.genres),
        moods: Array.from(tags.moods),
        bpmCluster,
        isPassive: !isActiveSignal,
        weight: effectiveCompletionWeight,
      },
      ...sessionFeedbackState.recentCompletions,
    ].slice(0, COMPLETION_HISTORY_WINDOW);
    syncRecentCompletionMaps();
  }

  // Clear / soften in-session skip penalties on completion / active signal
  if (track.id && sessionFeedbackState.skippedTracks[track.id]) {
    delete sessionFeedbackState.skippedTracks[track.id];
  }
  if (normArtist) {
    delete sessionFeedbackState.skippedArtists[normArtist];
    delete sessionFeedbackState.skippedArtistPenalties[normArtist];
  }
  if (sessionFeedbackState.skippedEnergyBands[energyBand]) {
    const nextCount = sessionFeedbackState.skippedEnergyBands[energyBand] - 1;
    if (nextCount <= 0) {
      delete sessionFeedbackState.skippedEnergyBands[energyBand];
      delete sessionFeedbackState.skippedEnergyBandPenalties[energyBand];
    } else {
      sessionFeedbackState.skippedEnergyBands[energyBand] = nextCount;
      sessionFeedbackState.skippedEnergyBandPenalties[energyBand] = Math.max(
        0,
        Math.round((sessionFeedbackState.skippedEnergyBandPenalties[energyBand] ?? 0) * 0.5)
      );
    }
  }
  for (const genre of tags.genres) {
    if (sessionFeedbackState.skippedGenres[genre]) {
      const nextCount = sessionFeedbackState.skippedGenres[genre] - 1;
      if (nextCount <= 0) {
        delete sessionFeedbackState.skippedGenres[genre];
        delete sessionFeedbackState.skippedGenrePenalties[genre];
      } else {
        sessionFeedbackState.skippedGenres[genre] = nextCount;
        sessionFeedbackState.skippedGenrePenalties[genre] = Math.max(
          0,
          Math.round((sessionFeedbackState.skippedGenrePenalties[genre] ?? 0) * 0.5)
        );
      }
    }
  }
  for (const mood of tags.moods) {
    if (sessionFeedbackState.skippedMoods[mood]) {
      const nextCount = sessionFeedbackState.skippedMoods[mood] - 1;
      if (nextCount <= 0) {
        delete sessionFeedbackState.skippedMoods[mood];
        delete sessionFeedbackState.skippedMoodPenalties[mood];
      } else {
        sessionFeedbackState.skippedMoods[mood] = nextCount;
        sessionFeedbackState.skippedMoodPenalties[mood] = Math.max(
          0,
          Math.round((sessionFeedbackState.skippedMoodPenalties[mood] ?? 0) * 0.5)
        );
      }
    }
  }

  const redemptionReason: "completed" | "manual_play" | "replay" = isReplay
    ? "replay"
    : opts?.isManualPick
      ? "manual_play"
      : "completed";
  if (!isAfkDampened || isActiveSignal) {
    recordSkipMemoryRedemption(track, redemptionReason, {
      genres: Array.from(tags.genres),
      moods: Array.from(tags.moods),
      energyBand,
      nowMs,
    });
  }
  if (!isAfkDampened) {
    recordEnergyCompletion(trackEnergy);
  }

  sessionFeedbackState.completionCount += 1;
  if (isReplay) {
    sessionFeedbackState.replayCount += 1;
  }
  notifyFeedbackListeners();

  return {
    outcome,
    ignored: false,
    learningWeight,
    rapidBrowseActive: false,
    consecutiveEarlySkips: 0,
  };
}

/**
 * Called when the user explicitly clicks to play a track:
 * immediately forgives any active persistent or in-session skip penalty for that track & artist.
 */
export function recordManualPlayRedemption(track: Track | null | undefined): boolean {
  if (!track) return false;
  const tags = extractTrackTags(track);
  const trackEnergy = estimateTrackEnergy(track);
  const energyBand = getEnergyBand(trackEnergy);
  const curCurve = getEnergyCurveProfile();
  const curTarget = getEnergyCurveTargetForDepth(curCurve, sessionFeedbackState.sessionTrackDepth);
  const phaseIdx = Math.min(3, Math.floor(curTarget.progress * 4));
  recordEnergyManualPick(trackEnergy, phaseIdx, curCurve.points[phaseIdx] ?? 55);
  const normArtist = (track.artist || "").trim().toLowerCase();
  let sessionChanged = false;
  if (normArtist && sessionFeedbackState.skippedArtists[normArtist]) {
    delete sessionFeedbackState.skippedArtists[normArtist];
    sessionChanged = true;
  }
  const persistentChanged = recordSkipMemoryRedemption(track, "manual_play", {
    genres: Array.from(tags.genres),
    moods: Array.from(tags.moods),
    energyBand,
  });
  if (sessionChanged || persistentChanged) {
    notifyFeedbackListeners();
  }
  return sessionChanged || persistentChanged;
}

export interface SessionFeedbackAdjustmentOptions {
  energyCurve?: EnergyCurveProfile | null;
  mode?: SmartQueueMode;
}

/**
 * Computes candidate score delta from the live in-memory session feedback loop:
 * - Early skip penalty: artist (-28), energy band (-18), genre (-16), mood (-16),
 *   BPM cluster (-12), era (-10), language (-10), harmonic Camelot key (-8).
 * - Completion / replay boost: rolling 4-track window with exponential decay
 *   (1.0, 0.7, 0.45, 0.25) across moods (+8), genres (+6), and BPM cluster (+6),
 *   strictly capped at +12 total so dynamic play stays in control.
 * - When a non-flat EnergyCurveProfile is active or mode is discover/deep_cuts,
 *   the previous-track BPM boost is halved so Energy Curve tempo progression leads.
 */
export function computeSessionFeedbackAdjustment(
  candidate: Track,
  feedback: SessionFeedbackState = sessionFeedbackState,
  options?: SessionFeedbackAdjustmentOptions
): number {
  let delta = 0;

  const normArtist = (candidate.artist || "").trim().toLowerCase();
  const normAlbum = (candidate.album || "").trim().toLowerCase();
  const energyBand = getEnergyBand(estimateTrackEnergy(candidate));
  const candTags = extractTrackTags(candidate);

  const persistentPen = computePersistentSkipPenalty(candidate, {
    genres: Array.from(candTags.genres),
    moods: Array.from(candTags.moods),
    energyBand,
  });

  const weightedArtistPen = normArtist ? (feedback.skippedArtistPenalties?.[normArtist] ?? 0) : 0;
  const inSessionArtistPen =
    weightedArtistPen > 0
      ? -weightedArtistPen
      : normArtist && (feedback.skippedArtists[normArtist] ?? 0) > 0
        ? -SKIP_ARTIST_PENALTY
        : 0;
  // Take the stronger (more negative) of in-session vs escalated persistent artist penalty (no double-counting a 1st skip)
  delta += Math.min(inSessionArtistPen, persistentPen.artistPenalty);

  // Track-level penalty: supports mid_skip (-8 track-only), weighted early_skip track penalty, and persistent track strikes
  const inSessionTrackPen = candidate.id ? -(feedback.skippedTracks?.[candidate.id] ?? 0) : 0;
  if (inSessionTrackPen < 0) {
    delta += Math.min(inSessionTrackPen, persistentPen.trackPenalty);
  } else if (persistentPen.trackStrikes > 1 || inSessionArtistPen === 0) {
    delta += persistentPen.trackPenalty;
  }

  const weightedEnergyPen = feedback.skippedEnergyBandPenalties?.[energyBand] ?? 0;
  const inSessionEnergyPen =
    weightedEnergyPen > 0
      ? -Math.min(SESSION_PENALTY_CEILING, weightedEnergyPen)
      : (feedback.skippedEnergyBands[energyBand] ?? 0) > 0
        ? -SKIP_ENERGY_BAND_PENALTY
        : 0;

  const bpmCluster = getBpmCluster(candidate.bpm);
  if (bpmCluster !== null && (feedback.skippedBpmClusters[bpmCluster] ?? 0) > 0) {
    delta -= SKIP_BPM_CLUSTER_PENALTY;
  }

  let inSessionGenrePen = 0;
  if (feedback.skippedGenres) {
    for (const genre of candTags.genres) {
      const wPen = feedback.skippedGenrePenalties?.[genre] ?? 0;
      if (wPen > 0) {
        inSessionGenrePen = Math.min(inSessionGenrePen, -Math.min(SESSION_PENALTY_CEILING, wPen));
      } else if ((feedback.skippedGenres[genre] ?? 0) > 0) {
        inSessionGenrePen = Math.min(inSessionGenrePen, -SKIP_GENRE_PENALTY);
      }
    }
  }
  let inSessionMoodPen = 0;
  if (feedback.skippedMoods) {
    for (const mood of candTags.moods) {
      const wPen = feedback.skippedMoodPenalties?.[mood] ?? 0;
      if (wPen > 0) {
        inSessionMoodPen = Math.min(inSessionMoodPen, -Math.min(SESSION_PENALTY_CEILING, wPen));
      } else if ((feedback.skippedMoods[mood] ?? 0) > 0) {
        inSessionMoodPen = Math.min(inSessionMoodPen, -SKIP_MOOD_PENALTY);
      }
    }
  }
  const inSessionVibePen = inSessionEnergyPen + inSessionGenrePen + inSessionMoodPen;
  delta += inSessionVibePen !== 0 ? Math.min(inSessionVibePen, persistentPen.vibePenalty) : persistentPen.vibePenalty;

  const era = getTrackEra(candidate.year);
  if (era && (feedback.skippedEras?.[era] ?? 0) > 0) {
    delta -= SKIP_ERA_PENALTY;
  }

  const lang = normalizeTrackLanguage(candidate.language);
  if (lang && (feedback.skippedLanguages?.[lang] ?? 0) > 0) {
    delta -= SKIP_LANGUAGE_PENALTY;
  }

  const camelotKey = inferCamelotKey(candidate);
  if (camelotKey && (feedback.skippedKeys?.[camelotKey] ?? 0) > 0) {
    delta -= SKIP_KEY_PENALTY;
  }

  const activeCurve =
    options && options.energyCurve !== undefined ? options.energyCurve : getEnergyCurveProfile();
  const deferBpmBoost =
    isNonFlatEnergyCurve(activeCurve) ||
    options?.mode === "discover" ||
    options?.mode === "deep_cuts";
  const bpmBoostScale = deferBpmBoost ? 0.5 : 1.0;

  let rawCompletionBoost = 0;
  let allPassive = true;

  if (Array.isArray(feedback.recentCompletions) && feedback.recentCompletions.length > 0) {
    const windowSize = Math.min(
      feedback.recentCompletions.length,
      COMPLETION_DECAY_WEIGHTS.length
    );
    for (let i = 0; i < windowSize; i++) {
      const entry = feedback.recentCompletions[i];
      const decayWeight = COMPLETION_DECAY_WEIGHTS[i];
      const entryWeight = entry.weight ?? 1.0;
      if (entryWeight <= 0) continue;
      const w = decayWeight * entryWeight;
      if (entry.isPassive) {
        const moodMatch = entry.moods.some((m) => candTags.moods.has(m));
        const genreMatch = Array.isArray(entry.genres) && entry.genres.some((g) => candTags.genres.has(g));
        if (moodMatch || genreMatch) {
          rawCompletionBoost += 4 * w;
        }
      } else {
        allPassive = false;
        if (entry.moods.some((m) => candTags.moods.has(m))) {
          rawCompletionBoost += COMPLETION_MOOD_BOOST * w;
        }
        if (Array.isArray(entry.genres) && entry.genres.some((g) => candTags.genres.has(g))) {
          rawCompletionBoost += COMPLETION_GENRE_BOOST * w;
        }
        if (bpmCluster !== null && entry.bpmCluster !== null && entry.bpmCluster === bpmCluster) {
          rawCompletionBoost += COMPLETION_BPM_CLUSTER_BOOST * w * bpmBoostScale;
        }
      }
    }
  } else {
    allPassive = false;
    for (const mood of candTags.moods) {
      if ((feedback.boostedMoods[mood] ?? 0) > 0) {
        rawCompletionBoost += COMPLETION_MOOD_BOOST;
        break;
      }
    }
    if (feedback.boostedGenres) {
      for (const genre of candTags.genres) {
        if ((feedback.boostedGenres[genre] ?? 0) > 0) {
          rawCompletionBoost += COMPLETION_GENRE_BOOST;
          break;
        }
      }
    }
    if (bpmCluster !== null && (feedback.boostedBpmClusters[bpmCluster] ?? 0) > 0) {
      rawCompletionBoost += COMPLETION_BPM_CLUSTER_BOOST * bpmBoostScale;
    }
  }

  if (rawCompletionBoost > 0) {
    const cap = allPassive ? PASSIVE_COMPLETION_BOOST_CAP : COMPLETION_BOOST_CAP;
    delta += Math.min(cap, Math.round(rawCompletionBoost));
  }

  // Track / Artist / Album positive boosts from active/passive completions
  if (candidate.id && (feedback.boostedTracks?.[candidate.id] ?? 0) > 0) {
    delta += feedback.boostedTracks![candidate.id];
  }
  if (normArtist && (feedback.boostedArtists?.[normArtist] ?? 0) > 0) {
    delta += feedback.boostedArtists![normArtist];
  }
  if (normAlbum && (feedback.boostedAlbums?.[normAlbum] ?? 0) > 0) {
    delta += feedback.boostedAlbums![normAlbum];
  }

  return delta;
}

export interface SmartQueueScoringContext {
  sessionFeedback?: SessionFeedbackState | null;
  energyCurve?: EnergyCurveProfile | null;
  sessionDepth?: number;
}

/**
 * Scores a candidate track for smart queue / infinite queue generation.
 * Prioritizes sonic similarity, energy/mood continuity, and similar-artist discovery
 * instead of blindly over-weighting starred favorites.
 */
export function scoreSmartQueueCandidate(
  seed: Track | null,
  candidate: Track,
  mode: SmartQueueMode,
  relatedInput: Set<string> | Map<string, number>,
  antiRepeatPenalties: Map<string, number>,
  jitter = 0,
  relatedArtistNames?: Set<string>,
  scoringContext?: SmartQueueScoringContext
): number {
  let score = 40 + jitter;
  const plays = finiteOr(candidate.plays, 0);

  const isRankMap = relatedInput instanceof Map;
  const sonicRank = isRankMap
    ? relatedInput.get(candidate.id)
    : relatedInput.has(candidate.id)
      ? 0
      : undefined;
  const isSonicMatch = sonicRank !== undefined;

  const curve =
    scoringContext && scoringContext.energyCurve !== undefined
      ? scoringContext.energyCurve
      : getEnergyCurveProfile();
  const effectiveCurveForBpmDefer = curve ?? getEnergyCurveProfile();
  const deferBpmBoost =
    isNonFlatEnergyCurve(effectiveCurveForBpmDefer) ||
    mode === "discover" ||
    mode === "deep_cuts";

  if (seed) {
    const flow = scoreTransitionFlow(seed, candidate, { deferBpmBoost });
    score += flow.score;
    const isSameArtist = candidate.artist.toLowerCase() === seed.artist.toLowerCase();
    if (isSameArtist) {
      // Listeners who pick a song generally like the artist too — give positive seed-artist affinity
      // while selectBalancedSequence's escalating artist/album repeat penalties prevent clustering
      if (isSonicMatch) {
        const rankBoost = Math.max(38, Math.round(58 - sonicRank * 1.1));
        score += mode === "discover" ? Math.round(rankBoost * 0.5) : rankBoost;
      } else {
        score += mode === "discover" ? 14 : 38;
      }
    } else if (isSonicMatch) {
      // Heavy rank-weighted boost for AudioMuse-AI / OpenSubsonic sonic matches by other artists
      const rankBoost = Math.max(46, Math.round(74 - sonicRank * 1.4));
      score += rankBoost;
    } else if (relatedArtistNames?.has(candidate.artist.toLowerCase())) {
      // Secondary boost for other tracks by artists surfaced in AudioMuse-AI sonic matches
      score += 22;
    }
  } else if (isSonicMatch) {
    score += Math.max(42, Math.round(64 - sonicRank * 1.2));
  }

  // Anti-repeat memory from timestamped play history + heavy Don't Recommend penalty
  const repeatPenalty = antiRepeatPenalties.get(candidate.id) ?? 0;
  score -= repeatPenalty;
  score -= getDontRecommendPenalty(candidate);

  // Live session feedback loop (early-skip steering & capped decaying completion boost)
  const feedback =
    scoringContext && scoringContext.sessionFeedback !== undefined
      ? scoringContext.sessionFeedback
      : sessionFeedbackState;
  if (feedback) {
    score += computeSessionFeedbackAdjustment(candidate, feedback, {
      energyCurve: effectiveCurveForBpmDefer,
      mode,
    });
  }

  // 4-point Vibe & Energy Curve modulation (defaults neutral on untouched Flat profile)
  if (curve) {
    const depth =
      scoringContext?.sessionDepth ?? feedback?.sessionTrackDepth ?? sessionFeedbackState.sessionTrackDepth;
    score += computeEnergyCurveScore(candidate, curve, depth);
  }

  // Dynamic mode tuning (YouTube Music-inspired)
  switch (mode) {
    case "familiar":
      score += Math.min(24, plays * 1.8) + (candidate.starred ? 10 : 0);
      break;
    case "discover":
      if (plays === 0) score += 32;
      else if (plays <= 2) score += 22;
      else if (plays >= 8) score -= 18;
      if (candidate.starred) score -= 6;
      break;
    case "deep_cuts":
      if (plays <= 4) score += 28;
      else score -= Math.min(20, (plays - 4) * 1.6);
      if (candidate.starred) score -= 4;
      break;
    case "balanced":
    default:
      // Subtle discovery nudge + tiny favorite tie-breaker so queues stay lively & varied
      if (plays <= 3) score += 10;
      else if (plays >= 20) score -= 4;
      if (candidate.starred) score += 3;
      break;
  }

  return score;
}

export interface SequenceSelectionOptions {
  seed: Track | null;
  historyContext: Track[];
  relatedArtistNames?: Set<string>;
  sonicMatchIds?: Set<string>;
  relaxDiscoveryStreak?: boolean;
  energyCurve?: EnergyCurveProfile | null;
  sessionDepth?: number;
}

/**
 * Dynamically builds a well-paced track sequence with:
 * - Escalating artist repetition penalty (recency + total occurrences)
 * - Escalating album repetition penalty (recency + total occurrences)
 * - Positive boost for related / similar artists
 * - Anti-clustering guard preventing too many favorited songs OR too many unheard/random songs in a row
 * - Smooth transition flow (mood, genre, vibe, language, harmonic key)
 */
export function selectBalancedSequence(
  scoredCandidates: Array<{ track: Track; baseScore: number }>,
  count: number,
  options: SequenceSelectionOptions
): Track[] {
  const {
    seed,
    historyContext,
    relatedArtistNames,
    sonicMatchIds,
    relaxDiscoveryStreak = false,
    energyCurve,
    sessionDepth,
  } = options;
  if (scoredCandidates.length === 0 || count <= 0) return [];

  const remaining = [...scoredCandidates];
  const picked: Track[] = [];
  const timeline: Track[] = [...historyContext];
  if (seed && timeline[timeline.length - 1]?.id !== seed.id) {
    timeline.push(seed);
  }

  const artistCounts = new Map<string, number>();
  const albumCounts = new Map<string, number>();
  for (const t of timeline.slice(-16)) {
    const a = t.artist.toLowerCase();
    artistCounts.set(a, (artistCounts.get(a) ?? 0) + 1);
    const alb = (t.album || "").toLowerCase();
    if (alb) albumCounts.set(alb, (albumCounts.get(alb) ?? 0) + 1);
  }

  const seedArtist = seed?.artist.toLowerCase() ?? "";
  const artistRecencyPenalties = [0, 65, 42, 26, 14];
  const albumRecencyPenalties = [0, 55, 32, 16];

  while (picked.length < count && remaining.length > 0) {
    const prev = timeline[timeline.length - 1] ?? null;

    // Count trailing favorite streak & trailing unheard/random streak
    let starredStreak = 0;
    for (let i = timeline.length - 1; i >= Math.max(0, timeline.length - 4); i--) {
      if (timeline[i]?.starred) starredStreak++;
      else break;
    }

    let unheardStreak = 0;
    for (let i = timeline.length - 1; i >= Math.max(0, timeline.length - 4); i--) {
      const t = timeline[i];
      if (t && !t.starred && (t.plays ?? 0) <= 1) unheardStreak++;
      else break;
    }

    // Track how many picks have elapsed since the last AudioMuse-AI sonic match so sonic matches
    // weave smoothly throughout the entire queue instead of only clumping at the start
    let tracksSinceSonicMatch = 0;
    if (sonicMatchIds && sonicMatchIds.size > 0) {
      for (let i = picked.length - 1; i >= Math.max(0, picked.length - 4); i--) {
        if (sonicMatchIds.has(picked[i].id)) break;
        tracksSinceSonicMatch++;
      }
    }

    let bestIdx = 0;
    let bestScore = -Infinity;

    const deferBpmBoost = isNonFlatEnergyCurve(energyCurve) || relaxDiscoveryStreak;

    for (let i = 0; i < remaining.length; i++) {
      const { track: cand, baseScore } = remaining[i];
      let score = baseScore;

      if (prev) {
        score += scoreTransitionFlow(prev, cand, { deferBpmBoost }).score * 0.45;
      }

      // Per-slot Energy Curve modulation so each pick advances along the sculpted arc
      if (energyCurve) {
        const slotDepth = (sessionDepth ?? sessionFeedbackState.sessionTrackDepth) + picked.length;
        score += computeEnergyCurveScore(cand, energyCurve, slotDepth);
      }

      const candArtist = cand.artist.toLowerCase();
      const candAlbum = (cand.album || "").toLowerCase();

      // Positive boost for tracks from AudioMuse-AI sonic matches & related / similar artists
      if (sonicMatchIds?.has(cand.id)) {
        score += 18;
        if (tracksSinceSonicMatch >= 2) score += 40;
        else if (tracksSinceSonicMatch === 1) score += 22;
      }
      if (relatedArtistNames?.has(candArtist) && candArtist !== seedArtist) {
        score += 28;
      }

      // Escalating artist repetition penalty (recency + cumulative count)
      const aCount = artistCounts.get(candArtist) ?? 0;
      if (aCount > 0) {
        score -= aCount * 22;
      }
      for (let dist = 1; dist <= 4 && timeline.length - dist >= 0; dist++) {
        if (timeline[timeline.length - dist]?.artist.toLowerCase() === candArtist) {
          score -= artistRecencyPenalties[dist];
          break;
        }
      }

      // Escalating album repetition penalty (recency + cumulative count)
      if (candAlbum) {
        const albCount = albumCounts.get(candAlbum) ?? 0;
        if (albCount > 0) {
          score -= albCount * 16;
        }
        for (let dist = 1; dist <= 3 && timeline.length - dist >= 0; dist++) {
          if ((timeline[timeline.length - dist]?.album || "").toLowerCase() === candAlbum) {
            score -= albumRecencyPenalties[dist];
            break;
          }
        }
      }

      // Anti-clustering: avoid too many favorited songs back-to-back
      if (cand.starred) {
        if (starredStreak >= 3) score -= 45;
        else if (starredStreak === 2) score -= 24;
      }

      // Anti-clustering: avoid too many completely unheard/random songs back-to-back
      const isUnheard = !cand.starred && (cand.plays ?? 0) <= 1;
      if (isUnheard) {
        const scale = relaxDiscoveryStreak ? 0.5 : 1.0;
        if (unheardStreak >= 3) score -= Math.round(42 * scale);
        else if (unheardStreak === 2) score -= Math.round(22 * scale);
      }

      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    const [chosen] = remaining.splice(bestIdx, 1);
    picked.push(chosen.track);
    timeline.push(chosen.track);

    const aKey = chosen.track.artist.toLowerCase();
    artistCounts.set(aKey, (artistCounts.get(aKey) ?? 0) + 1);
    const albKey = (chosen.track.album || "").toLowerCase();
    if (albKey) {
      albumCounts.set(albKey, (albumCounts.get(albKey) ?? 0) + 1);
    }
  }

  return picked;
}

/**
 * Generates a dynamic, energy-matched, artist/album-spaced smart queue batch.
 */
export function buildSmartQueueBatch(
  seed: Track | null,
  catalog: Track[],
  existingQueue: Track[],
  relatedTracks: Track[],
  mode: SmartQueueMode = "balanced",
  count = 12
): Track[] {
  if (catalog.length === 0 || count <= 0) return [];

  const existingIds = new Set(existingQueue.slice(-40).map((t) => t.id));
  if (seed) existingIds.add(seed.id);
  const dontRec = loadDontRecommend();
  clearQueueRejectionLog();

  // Merge caller-supplied related tracks with cached AudioMuse-AI sonic matches for seed
  const combinedSonic = mergeSonicMatches(relatedTracks, getCachedSonicMatches(seed?.id));
  const sonicMatchRanks = new Map<string, number>();
  combinedSonic.forEach((t, idx) => {
    if (!sonicMatchRanks.has(t.id)) sonicMatchRanks.set(t.id, idx);
  });
  const sonicMatchIds = new Set(sonicMatchRanks.keys());
  const relatedArtistNames = new Set(combinedSonic.map((t) => t.artist.toLowerCase()));
  const antiRepeat = buildAntiRepeatPenaltyMap();

  const candidatesRaw: Track[] = [
    ...combinedSonic.filter((t) => {
      if (existingIds.has(t.id)) {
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
        return false;
      }
      return true;
    }),
    ...catalog.filter((t) => !existingIds.has(t.id)),
  ];
  const pool =
    candidatesRaw.length > 0
      ? candidatesRaw
      : catalog.filter((t) => !seed || t.id !== seed.id);

  // Deduplicate by track ID
  const seenIds = new Set<string>();
  const uniquePool: Track[] = [];
  for (const t of pool) {
    if (!seenIds.has(t.id)) {
      const dontRecReason = classifyDontRecommendRejection(t, dontRec);
      if (dontRecReason) {
        recordQueueRejection({
          trackId: t.id,
          title: t.title,
          artist: t.artist,
          bpm: typeof t.bpm === "number" && Number.isFinite(t.bpm) ? t.bpm : null,
          key: inferCamelotKey(t),
          score: -1000,
          reasonCode: dontRecReason.reasonCode,
          detail: dontRecReason.detail,
        });
      }
      seenIds.add(t.id);
      uniquePool.push(t);
    }
  }

  const activeCurve = getEnergyCurveProfile();
  const baseDepth = sessionFeedbackState.sessionTrackDepth;
  const scored = uniquePool.map((t) => ({
    track: t,
    baseScore: scoreSmartQueueCandidate(
      seed,
      t,
      mode,
      sonicMatchRanks,
      antiRepeat,
      Math.random() * 12,
      relatedArtistNames,
      {
        sessionFeedback: sessionFeedbackState,
        // Per-slot curve scoring is applied in selectBalancedSequence so each position tracks depth
        energyCurve: null,
        sessionDepth: baseDepth,
      }
    ),
  }));

  lastPipelineStage = "refilling";
  lastPipelineUpdatedAt = Date.now();

  const selected = selectBalancedSequence(scored, count, {
    seed,
    historyContext: existingQueue.slice(-12),
    relatedArtistNames,
    sonicMatchIds,
    relaxDiscoveryStreak: mode === "discover" || mode === "deep_cuts",
    energyCurve: activeCurve,
    sessionDepth: baseDepth,
  });

  const selectedIds = new Set(selected.map((t) => t.id));
  for (const item of scored) {
    if (selectedIds.has(item.track.id)) continue;
    recordQueueRejection({
      trackId: item.track.id,
      title: item.track.title,
      artist: item.track.artist,
      bpm: typeof item.track.bpm === "number" && Number.isFinite(item.track.bpm) ? item.track.bpm : null,
      key: inferCamelotKey(item.track),
      score: Math.round(item.baseScore),
      reasonCode: "BELOW_CUTOFF",
      detail: `Ranked below top ${count} batch cutoff`,
    });
  }

  return selected;
}

export interface RerankTailOptions {
  /** Tracks pinned in their original tail slots (e.g. manually queued via Play Next / Add to Queue). */
  manualTrackIds?: ReadonlySet<string>;
  /** AudioMuse-AI sonic matches for preserving harmonic/sonic affinity. */
  sonicMatches?: Track[];
  /** Explicit session feedback snapshot (defaults to live in-memory state). */
  sessionFeedback?: SessionFeedbackState;
  /** Explicit energy curve profile (defaults to active saved curve). */
  energyCurve?: EnergyCurveProfile;
  /** Starting session track depth for the first unplayed tail slot. */
  sessionDepth?: number;
  /** Number of immediately upcoming tracks after `activeIndex` frozen untouched (default: 3). */
  frozenBufferCount?: number;
  /** Max movable auto-queue tail slice re-ranked for O(1) bounded speed (default: 24). */
  maxRerankWindow?: number;
  /** Active SmartQueueMode for completion BPM boost deferral. */
  mode?: SmartQueueMode;
}

/**
 * Re-ranks the movable auto-queued tail of `queue` after the frozen Next-N buffer
 * (`activeIndex + 1 .. activeIndex + frozenBufferCount`, default 3), capping the movable
 * window to 24 tracks (`activeIndex + 4 .. activeIndex + 27`) so large queues stay O(1)
 * bounded and instant. Keeps current track, history, frozen buffer, manually queued tracks,
 * and tracks beyond the movable window untouched.
 */
export function rerankAutoQueueTail(
  queue: Track[],
  activeIndex: number,
  options: RerankTailOptions = {}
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

  const anchor = safeActiveIdx >= 0 ? (queue[safeActiveIdx] ?? null) : null;
  const feedback = options.sessionFeedback ?? sessionFeedbackState;
  const curve = options.energyCurve ?? getEnergyCurveProfile();
  const baseDepth = options.sessionDepth ?? feedback.sessionTrackDepth;
  const mode = options.mode;
  const deferBpmBoost =
    isNonFlatEnergyCurve(curve) || mode === "discover" || mode === "deep_cuts";

  const combinedSonic = mergeSonicMatches(
    options.sonicMatches ?? [],
    getCachedSonicMatches(anchor?.id)
  );
  const anchorSonicRanks = new Map<string, number>();
  combinedSonic.forEach((t, idx) => {
    if (!anchorSonicRanks.has(t.id)) anchorSonicRanks.set(t.id, idx);
  });

  const remaining = [...autoTracks];
  const resultTail: Track[] = [];
  const timeline: Track[] = [...(anchor ? [anchor] : []), ...frozenSlice];

  for (let slot = 0; slot < tail.length; slot++) {
    const pinned = pinnedBySlot.get(slot);
    if (pinned) {
      resultTail.push(pinned);
      timeline.push(pinned);
      continue;
    }

    const prev = timeline[timeline.length - 1] ?? null;
    const recentArtists = new Set(timeline.slice(-3).map((t) => (t.artist || "").toLowerCase()));
    const lastAlbum = (prev?.album || "").toLowerCase();
    const prevSonicIds = new Set((prev ? getCachedSonicMatches(prev.id) : []).map((t) => t.id));
    const slotDepth = baseDepth + frozenSlice.length + slot;
    const isNearAnchor = slot < 4;

    let bestIdx = 0;
    let bestScore = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      let score = prev ? scoreTransitionFlow(prev, cand, { deferBpmBoost }).score : 0;

      if (prevSonicIds.has(cand.id)) score += 32;
      const anchorRank = anchorSonicRanks.get(cand.id);
      if (anchorRank !== undefined) {
        const basePull = Math.max(18, Math.round(42 - anchorRank * 1.4));
        score += isNearAnchor ? basePull : Math.round(basePull * 0.45);
      }

      if (recentArtists.has((cand.artist || "").toLowerCase())) score -= 28;
      if (lastAlbum && (cand.album || "").toLowerCase() === lastAlbum) score -= 18;
      score -= getDontRecommendPenalty(cand);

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

  lastPipelineStage = "reranking";
  lastPipelineUpdatedAt = Date.now();

  return [...head, ...frozenSlice, ...resultTail, ...afterWindow];
}

/**
 * Re-orders upcoming tracks for optimal AudioMuse-AI sonic match continuity,
 * harmonic key, mood & energy flow while preserving artist/album spacing.
 */
export function optimizeQueueOrder(
  anchor: Track | null,
  upcoming: Track[],
  sonicMatches: Track[] = []
): Track[] {
  if (upcoming.length <= 1) return [...upcoming];

  const combinedSonic = mergeSonicMatches(sonicMatches, getCachedSonicMatches(anchor?.id));
  const anchorSonicRanks = new Map<string, number>();
  combinedSonic.forEach((t, idx) => {
    if (!anchorSonicRanks.has(t.id)) anchorSonicRanks.set(t.id, idx);
  });

  const remaining = [...upcoming];
  const ordered: Track[] = [];
  let prev: Track | null = anchor;

  if (!prev) {
    ordered.push(remaining.shift()!);
    prev = ordered[0];
  }

  while (remaining.length > 0) {
    const recentArtists = new Set(
      [...(prev ? [prev] : []), ...ordered.slice(-2)].map((t) => t.artist.toLowerCase())
    );
    const lastAlbum = (prev?.album || "").toLowerCase();
    const prevSonicMatches = prev ? getCachedSonicMatches(prev.id) : [];
    const prevSonicIds = new Set(prevSonicMatches.map((t) => t.id));
    const isNearAnchor = ordered.length < 4;

    let bestIdx = 0;
    let bestScore = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      let flowScore = prev ? scoreTransitionFlow(prev, cand).score : 0;

      // Direct AudioMuse-AI sonic link from previous track
      if (prevSonicIds.has(cand.id)) {
        flowScore += 36;
      }
      // Pull top AudioMuse-AI sonic matches for the anchor track earlier in the mix
      const anchorRank = anchorSonicRanks.get(cand.id);
      if (anchorRank !== undefined) {
        const basePull = Math.max(18, Math.round(42 - anchorRank * 1.4));
        flowScore += isNearAnchor ? basePull : Math.round(basePull * 0.45);
      }

      if (recentArtists.has(cand.artist.toLowerCase())) flowScore -= 28;
      if (lastAlbum && (cand.album || "").toLowerCase() === lastAlbum) flowScore -= 18;
      flowScore -= getDontRecommendPenalty(cand);
      flowScore += computeSessionFeedbackAdjustment(cand, sessionFeedbackState);
      flowScore += computeEnergyCurveScore(
        cand,
        getEnergyCurveProfile(),
        sessionFeedbackState.sessionTrackDepth + ordered.length
      );

      if (flowScore > bestScore) {
        bestScore = flowScore;
        bestIdx = i;
      }
    }

    const [next] = remaining.splice(bestIdx, 1);
    ordered.push(next);
    prev = next;
  }

  return ordered;
}

export interface AutoQueueUpcomingScoreRow {
  index: number;
  trackId: string;
  title: string;
  artist: string;
  frozen: boolean;
  bpm: number | null;
  key: string;
  genres: string[];
  flow: number;
  sonic: number;
  modePts: number;
  curvePts: number;
  steeringPts: number;
  total: number;
}

export interface AutoQueuePipelineTrace {
  stage: AutoQueuePipelineStage;
  updatedAt: number;
  mode: SmartQueueMode;
  energyCurve: EnergyCurveProfile & {
    profile: EnergyCurveProfile;
    sessionDepth: number;
    targetEnergy: number;
    targetBpm: number;
    phaseLabel: string;
    progress: number;
  };
  steering: {
    earlySkipCount: number;
    completionCount: number;
    avoidedArtists: string[];
    avoidedGenres: string[];
    avoidedMoods: string[];
    avoidedEras: string[];
    avoidedLanguages: string[];
    avoidedBpmClusters: number[];
    avoidedKeys: string[];
  };
  frozenTrackIds: string[];
  upcomingScores: AutoQueueUpcomingScoreRow[];
}

export interface AutoQueuePipelineTraceOptions {
  mode?: SmartQueueMode;
  relatedTracks?: Track[];
  sessionFeedback?: SessionFeedbackState;
  energyCurve?: EnergyCurveProfile;
  sessionDepth?: number;
  stageOverride?: AutoQueuePipelineStage;
  maxUpcoming?: number;
}

function computeModePoints(candidate: Track, mode: SmartQueueMode): number {
  const plays = finiteOr(candidate.plays, 0);
  let pts = 0;
  switch (mode) {
    case "familiar":
      pts += Math.min(24, plays * 1.8) + (candidate.starred ? 10 : 0);
      break;
    case "discover":
      if (plays === 0) pts += 32;
      else if (plays <= 2) pts += 22;
      else if (plays >= 8) pts -= 18;
      if (candidate.starred) pts -= 6;
      break;
    case "deep_cuts":
      if (plays <= 4) pts += 28;
      else pts -= Math.min(20, (plays - 4) * 1.6);
      if (candidate.starred) pts -= 4;
      break;
    case "balanced":
    default:
      if (plays <= 3) pts += 10;
      else if (plays >= 20) pts -= 4;
      if (candidate.starred) pts += 3;
      break;
  }
  return Math.round(pts);
}

/**
 * Returns a structured live trace of the Auto-Queue scoring, energy curve,
 * skip-steering avoidance state, frozen Next-3 buffer, and per-track score breakdown
 * for the upcoming tracks (up to 15 by default).
 */
export function getAutoQueuePipelineTrace(
  queue: Track[],
  queueIndex: number,
  options: AutoQueuePipelineTraceOptions = {}
): AutoQueuePipelineTrace {
  const now = Date.now();
  const mode = options.mode ?? loadSmartQueueMode();
  const feedback = options.sessionFeedback ?? sessionFeedbackState;
  const curve = options.energyCurve ?? getEnergyCurveProfile();
  const sessionDepth = options.sessionDepth ?? feedback.sessionTrackDepth;
  const curveEval = evaluateEnergyCurveAtDepth(curve, sessionDepth);
  const maxUpcoming =
    typeof options.maxUpcoming === "number" && Number.isFinite(options.maxUpcoming)
      ? Math.max(1, Math.min(30, Math.floor(options.maxUpcoming)))
      : 15;

  const hasValidCurrent = queue.length > 0 && queueIndex >= 0 && queueIndex < queue.length;
  const seed = hasValidCurrent ? queue[queueIndex] : null;
  const upcomingStart = hasValidCurrent ? queueIndex + 1 : 0;
  const upcomingSlice = hasValidCurrent
    ? queue.slice(upcomingStart, upcomingStart + maxUpcoming)
    : [];

  const frozenTrackIds = upcomingSlice
    .slice(0, AUTO_QUEUE_FROZEN_BUFFER)
    .map((track) => track.id);

  let stage: AutoQueuePipelineStage;
  if (options.stageOverride) {
    stage = options.stageOverride;
  } else if (!hasValidCurrent || upcomingSlice.length === 0) {
    stage = "idle";
  } else if (
    (lastPipelineStage === "reranking" || lastPipelineStage === "refilling") &&
    now - lastPipelineUpdatedAt < 8_000
  ) {
    stage = lastPipelineStage;
  } else if (upcomingSlice.length <= AUTO_QUEUE_FROZEN_BUFFER) {
    stage = "frozen_buffer";
  } else {
    stage = "scoring";
  }

  const combinedSonic = mergeSonicMatches(
    options.relatedTracks ?? [],
    getCachedSonicMatches(seed?.id)
  );
  const sonicRanks = new Map<string, number>();
  combinedSonic.forEach((t, idx) => {
    if (!sonicRanks.has(t.id)) sonicRanks.set(t.id, idx);
  });
  const relatedArtistNames = new Set(combinedSonic.map((t) => (t.artist || "").toLowerCase()));
  const antiRepeat = buildAntiRepeatPenaltyMap(now);
  const deferBpmBoost =
    isNonFlatEnergyCurve(curve) || mode === "discover" || mode === "deep_cuts";

  const upcomingScores: AutoQueueUpcomingScoreRow[] = upcomingSlice.map((track, offset) => {
    const index = upcomingStart + offset;
    const prev = index > 0 ? queue[index - 1] : seed;
    const frozen = offset < AUTO_QUEUE_FROZEN_BUFFER;
    const flow = prev ? Math.round(scoreTransitionFlow(prev, track, { deferBpmBoost }).score) : 0;

    const sonicRank = sonicRanks.get(track.id);
    const isSonicMatch = sonicRank !== undefined;
    let sonic = 0;
    if (seed) {
      const isSameArtist =
        (track.artist || "").toLowerCase() === (seed.artist || "").toLowerCase();
      if (isSameArtist) {
        if (isSonicMatch) {
          const rankBoost = Math.max(38, Math.round(58 - sonicRank * 1.1));
          sonic = mode === "discover" ? Math.round(rankBoost * 0.5) : rankBoost;
        } else {
          sonic = mode === "discover" ? 14 : 38;
        }
      } else if (isSonicMatch) {
        sonic = Math.max(46, Math.round(74 - sonicRank * 1.4));
      } else if (relatedArtistNames.has((track.artist || "").toLowerCase())) {
        sonic = 22;
      }
    } else if (isSonicMatch) {
      sonic = Math.max(42, Math.round(64 - sonicRank * 1.2));
    }

    const modePts = computeModePoints(track, mode);
    const curvePts = computeEnergyCurveScore(track, curve, sessionDepth + offset);
    const steeringPts = computeSessionFeedbackAdjustment(track, feedback, {
      energyCurve: curve,
      mode,
    });
    const repeatPenalty = antiRepeat.get(track.id) ?? 0;
    const dontRecPenalty = getDontRecommendPenalty(track);
    const total = Math.round(
      40 + flow + sonic + modePts + curvePts + steeringPts - repeatPenalty - dontRecPenalty
    );

    const tags = extractTrackTags(track);
    return {
      index,
      trackId: track.id,
      title: track.title,
      artist: track.artist,
      frozen,
      bpm: typeof track.bpm === "number" && Number.isFinite(track.bpm) ? track.bpm : null,
      key: inferCamelotKey(track),
      genres: Array.from(tags.genres),
      flow,
      sonic,
      modePts,
      curvePts,
      steeringPts,
      total,
    };
  });

  const activeKeys = (record?: Record<string, number>): string[] =>
    record
      ? Object.entries(record)
          .filter(([, count]) => count > 0)
          .sort((a, b) => b[1] - a[1])
          .map(([k]) => k)
      : [];

  const avoidedBpmClusters = Object.entries(feedback.skippedBpmClusters ?? {})
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => Number(k))
    .filter((n) => Number.isFinite(n));

  return {
    stage,
    updatedAt: Math.max(now, lastPipelineUpdatedAt),
    mode,
    energyCurve: {
      ...curve,
      loopMode: curveEval.loopMode,
      profile: {
        presetId: curve.presetId,
        points: [...curve.points] as [number, number, number, number],
        cycleLength: curve.cycleLength,
        loopMode: curveEval.loopMode,
      },
      sessionDepth,
      targetEnergy: curveEval.targetEnergy,
      targetBpm: curveEval.targetBpm,
      phaseLabel: curveEval.phaseLabel,
      progress: curveEval.progress,
    },
    steering: {
      earlySkipCount: feedback.earlySkipCount,
      completionCount: feedback.completionCount,
      avoidedArtists: activeKeys(feedback.skippedArtists),
      avoidedGenres: activeKeys(feedback.skippedGenres),
      avoidedMoods: activeKeys(feedback.skippedMoods),
      avoidedEras: activeKeys(feedback.skippedEras),
      avoidedLanguages: activeKeys(feedback.skippedLanguages),
      avoidedBpmClusters,
      avoidedKeys: activeKeys(feedback.skippedKeys),
    },
    frozenTrackIds,
    upcomingScores,
  };
}

export type QueueRejectionReasonCode =
  | "DONT_RECOMMEND_ARTIST"
  | "DONT_RECOMMEND_TRACK"
  | "DONT_RECOMMEND_ALBUM"
  | "ARTIST_COOLDOWN"
  | "ALBUM_COOLDOWN"
  | "RECENT_72H_DECAY"
  | "BPM_WHIPLASH"
  | "DUPLICATE_IN_QUEUE"
  | "BELOW_CUTOFF";

export interface QueueRejectionEntry {
  trackId: string;
  title: string;
  artist: string;
  bpm: number | null;
  key: string;
  score: number;
  reasonCode: QueueRejectionReasonCode;
  detail: string;
  groupedCount?: number;
  timestamp: number;
}

export const MAX_QUEUE_REJECTION_LOG = 40;

let lastQueueRejectionLog: QueueRejectionEntry[] = [];
const lastRejectionDedupKeys = new Set<string>();
const lastRejectionGroupIndex = new Map<
  string,
  { idx: number; count: number; baseDetail: string; label: string }
>();

export function clearQueueRejectionLog(): void {
  lastQueueRejectionLog = [];
  lastRejectionDedupKeys.clear();
  lastRejectionGroupIndex.clear();
}

export function recordQueueRejection(
  entry: Omit<QueueRejectionEntry, "timestamp"> & { timestamp?: number }
): void {
  const dedupKey = `${entry.trackId}::${entry.reasonCode}`;
  if (lastRejectionDedupKeys.has(dedupKey)) return;
  lastRejectionDedupKeys.add(dedupKey);

  // Collapse repeated DONT_RECOMMEND_ARTIST / DONT_RECOMMEND_ALBUM tracks into 1 summary row
  // per blocked artist/album so one blocked artist with 30+ songs doesn't drown out Cooldown,
  // 72h Decay, and Below Cutoff diagnostics in the Dev Inspector.
  if (
    entry.reasonCode === "DONT_RECOMMEND_ARTIST" ||
    entry.reasonCode === "DONT_RECOMMEND_ALBUM"
  ) {
    const groupKey =
      entry.reasonCode === "DONT_RECOMMEND_ARTIST"
        ? `DONT_RECOMMEND_ARTIST::${(entry.artist || "").trim().toLowerCase()}`
        : `DONT_RECOMMEND_ALBUM::${entry.detail.trim().toLowerCase()}`;
    const existing = lastRejectionGroupIndex.get(groupKey);
    if (existing) {
      existing.count += 1;
      const row = lastQueueRejectionLog[existing.idx];
      if (row) {
        row.groupedCount = existing.count;
        row.title =
          entry.reasonCode === "DONT_RECOMMEND_ARTIST"
            ? `${existing.label} (${existing.count} tracks blocked)`
            : `${existing.label} (${existing.count} tracks blocked)`;
        row.detail = `${existing.baseDetail} — ${existing.count} tracks blocked`;
      }
      return;
    }
    if (lastQueueRejectionLog.length >= MAX_QUEUE_REJECTION_LOG) return;
    const idx = lastQueueRejectionLog.length;
    const label =
      entry.reasonCode === "DONT_RECOMMEND_ARTIST"
        ? entry.artist || entry.title
        : entry.title;
    lastRejectionGroupIndex.set(groupKey, {
      idx,
      count: 1,
      baseDetail: entry.detail,
      label,
    });
    lastQueueRejectionLog.push({
      trackId: entry.trackId,
      title: entry.title,
      artist: entry.artist,
      bpm: typeof entry.bpm === "number" && Number.isFinite(entry.bpm) ? Math.round(entry.bpm) : null,
      key: entry.key || "—",
      score: Number.isFinite(entry.score) ? Math.round(entry.score) : 0,
      reasonCode: entry.reasonCode,
      detail: entry.detail,
      groupedCount: 1,
      timestamp: typeof entry.timestamp === "number" && Number.isFinite(entry.timestamp)
        ? entry.timestamp
        : Date.now(),
    });
    return;
  }

  if (lastQueueRejectionLog.length >= MAX_QUEUE_REJECTION_LOG) return;
  lastQueueRejectionLog.push({
    trackId: entry.trackId,
    title: entry.title,
    artist: entry.artist,
    bpm: typeof entry.bpm === "number" && Number.isFinite(entry.bpm) ? Math.round(entry.bpm) : null,
    key: entry.key || "—",
    score: Number.isFinite(entry.score) ? Math.round(entry.score) : 0,
    reasonCode: entry.reasonCode,
    detail: entry.detail,
    timestamp: typeof entry.timestamp === "number" && Number.isFinite(entry.timestamp)
      ? entry.timestamp
      : Date.now(),
  });
}

export function getLastQueueRejectionLog(): QueueRejectionEntry[] {
  return lastQueueRejectionLog.map((e) => ({ ...e }));
}

export function classifyDontRecommendRejection(
  track: Track,
  list: DontRecommendList = loadDontRecommend()
): { reasonCode: "DONT_RECOMMEND_TRACK" | "DONT_RECOMMEND_ALBUM" | "DONT_RECOMMEND_ARTIST"; detail: string } | null {
  if (list.trackIds.includes(track.id)) {
    return { reasonCode: "DONT_RECOMMEND_TRACK", detail: `Track "${track.title}" is in Don't Recommend list` };
  }
  if (track.albumId && list.albumIds.includes(track.albumId)) {
    return { reasonCode: "DONT_RECOMMEND_ALBUM", detail: `Album "${track.album || track.albumId}" is in Don't Recommend list` };
  }
  const normArtist = (track.artist || "").trim().toLowerCase();
  if (normArtist && list.artistNames.includes(normArtist)) {
    return { reasonCode: "DONT_RECOMMEND_ARTIST", detail: `Artist "${track.artist}" is in Don't Recommend list` };
  }
  return null;
}

const SENSITIVE_KEY_PATTERN =
  /token|password|passwd|secret|auth|cookie|apikey|api_key|salt|credential|sessionkey|authorization/i;
const PRIVATE_URL_KEY_PATTERN =
  /navidromeurl|companionurl|serverurl|baseurl|streamurl|coverarturl|devdocsbaseurl|endpoint|host/i;
const PRIVATE_URL_VALUE_PATTERN =
  /https?:\/\/(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|\[::1\]|[a-z0-9.-]+\.(?:local|lan|internal|home|ts\.net|corp|intranet))(?::\d+)?(?:\/[^\s"']*)?/gi;
const CREDENTIAL_PARAM_PATTERN = /([?&])(p|t|s|u|token|password|apikey|api_key|auth|secret)=[^&\s"']*/gi;
const BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;

function sanitizeDebugString(value: string): string {
  return value
    .replace(BEARER_PATTERN, "$1 [REDACTED]")
    .replace(PRIVATE_URL_VALUE_PATTERN, "[REDACTED_URL]")
    .replace(CREDENTIAL_PARAM_PATTERN, "$1$2=[REDACTED]");
}

function sanitizeDebugValue(value: unknown, keyName?: string, depth = 0): unknown {
  if (depth > 10) return "[TRUNCATED]";
  if (keyName) {
    if (SENSITIVE_KEY_PATTERN.test(keyName)) {
      return "[REDACTED]";
    }
    if (PRIVATE_URL_KEY_PATTERN.test(keyName) && typeof value === "string" && value.trim().length > 0) {
      return "[REDACTED_URL]";
    }
  }
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeDebugString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDebugValue(item, undefined, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "function") continue;
      out[k] = sanitizeDebugValue(v, k, depth + 1);
    }
    return out;
  }
  return String(value);
}

export interface SanitizedDebugReport {
  markdown: string;
  json: Record<string, unknown>;
}

/**
 * Builds a 1-click GitHub/support-ready sanitized Debug Report (Markdown + JSON)
 * strictly scrubbed of auth tokens, passwords, credential query params, and private server URLs.
 */
export function buildSanitizedDebugReport(
  snapshot: Record<string, unknown>
): SanitizedDebugReport {
  const sanitizedRaw = sanitizeDebugValue({
    generatedAt: typeof snapshot.generatedAt === "string" ? snapshot.generatedAt : new Date().toISOString(),
    ...snapshot,
  }) as Record<string, unknown>;

  const trace = (sanitizedRaw.trace ?? {}) as Partial<AutoQueuePipelineTrace>;
  const flow = (sanitizedRaw.flowDiagnostics ?? {}) as Record<string, unknown>;
  const telemetry = (sanitizedRaw.telemetry ?? {}) as Record<string, unknown>;
  const rejections = Array.isArray(sanitizedRaw.rejections)
    ? (sanitizedRaw.rejections as QueueRejectionEntry[])
    : getLastQueueRejectionLog().map((r) => sanitizeDebugValue(r) as QueueRejectionEntry);

  const lines: string[] = [
    "# Gamify Auto-Queue Debug Report",
    "",
    `- **Generated At**: ${String(sanitizedRaw.generatedAt ?? new Date().toISOString())}`,
    `- **Queue Engine**: ${String(flow.engineLabel ?? flow.engineMode ?? "unknown")} (\`${String(flow.engineMode ?? "unknown")}\`)`,
    `- **Dual-Anchor**: ${String(flow.anchorLabel ?? flow.anchorMode ?? "balanced")}`,
    `- **Shuffle Mode**: \`${String(sanitizedRaw.shuffleMode ?? telemetry.shuffleMode ?? "off")}\``,
    `- **Smart Queue Mode**: \`${String(trace.mode ?? "balanced")}\``,
    `- **Pipeline Stage**: \`${String(trace.stage ?? "idle")}\``,
  ];

  if (trace.energyCurve) {
    lines.push(
      `- **Energy Curve**: \`${trace.energyCurve.presetId}\` · Loop: \`${trace.energyCurve.loopMode ?? "wave"}\` · Phase: ${trace.energyCurve.phaseLabel} · Target: ${trace.energyCurve.targetEnergy} energy / ${trace.energyCurve.targetBpm} BPM (depth ${trace.energyCurve.sessionDepth})`
    );
  }

  if (trace.steering) {
    lines.push(
      `- **Skip-Steering**: ${trace.steering.earlySkipCount} early skips · ${trace.steering.completionCount} completions`
    );
  }

  lines.push(
    "",
    "## Runtime Telemetry",
    `- **Audio Path**: \`${String(telemetry.audioPath ?? "unknown")}\` (${String(telemetry.sampleRateHz ?? "n/a")} Hz)`,
    `- **Transition Mode**: \`${String(telemetry.transitionMode ?? "unknown")}\` · isTransitioning: \`${String(telemetry.isTransitioning ?? false)}\``,
    `- **Realtime WS**: \`${String(telemetry.wsStatus ?? "unknown")}\` · Clock Offset: ${String(telemetry.clockOffsetMs ?? 0)} ms · Play History: ${String(telemetry.playHistoryCount ?? 0)}`,
    ""
  );

  const upcoming = Array.isArray(trace.upcomingScores) ? trace.upcomingScores : [];
  if (upcoming.length > 0) {
    lines.push(
      `## Upcoming Queue Scores (${upcoming.length})`,
      "| # | Zone | Track | Artist | BPM / Key | Flow | MuseAI | Curve | Steering | Total |",
      "|---|---|---|---|---|---:|---:|---:|---:|---:|"
    );
    upcoming.slice(0, 15).forEach((row, idx) => {
      const zone = row.frozen ? "Frozen" : "Steerable";
      const bpmKey = `${row.bpm ? `${Math.round(row.bpm)} BPM` : "—"} / ${row.key || "—"}`;
      lines.push(
        `| +${idx + 1} | ${zone} | ${String(row.title).replace(/\|/g, "/")} | ${String(row.artist).replace(/\|/g, "/")} | ${bpmKey} | ${row.flow} | ${row.sonic} | ${row.curvePts} | ${row.steeringPts} | **${row.total}** |`
      );
    });
    lines.push("");
  }

  lines.push(`## Rejected & Filtered Candidates (${rejections.length})`);
  if (rejections.length === 0) {
    lines.push("_No rejected candidates recorded in the last pass._");
  } else {
    lines.push(
      "| Track | Artist | BPM / Key | Score | Reason | Detail |",
      "|---|---|---|---:|---|---|"
    );
    rejections.slice(0, MAX_QUEUE_REJECTION_LOG).forEach((rej) => {
      const bpmKey = `${rej.bpm ? `${Math.round(rej.bpm)} BPM` : "—"} / ${rej.key || "—"}`;
      lines.push(
        `| ${String(rej.title).replace(/\|/g, "/")} | ${String(rej.artist).replace(/\|/g, "/")} | ${bpmKey} | ${rej.score} | \`${rej.reasonCode}\` | ${String(rej.detail).replace(/\|/g, "/")} |`
      );
    });
  }

  const finalJson: Record<string, unknown> = {
    ...sanitizedRaw,
    rejections,
  };

  return {
    markdown: lines.join("\n"),
    json: finalJson,
  };
}
