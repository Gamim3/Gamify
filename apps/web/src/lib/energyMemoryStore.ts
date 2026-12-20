/*
 * Gamify Queue & Flow Engine — Circadian & Adaptive Energy Memory Store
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

import type { EnergyCurveProfile } from "./smartQueueEngine";

export type TimeOfDayBucketId =
  | "late_night"
  | "early_morning"
  | "morning"
  | "afternoon"
  | "evening"
  | "night";

export interface EnergyBucketRecord {
  avgEnergy: number;
  sampleCount: number;
  updatedAt: number;
}

export interface EnergyMemorySnapshot {
  buckets: Partial<Record<TimeOfDayBucketId, EnergyBucketRecord>>;
  updatedAt: number;
}

const ENERGY_MEMORY_STORAGE_KEY = "gamify_energy_memory_v1";
const SESSION_BIAS_MAX = 25;

const BUCKET_META: Record<
  TimeOfDayBucketId,
  { label: string; defaultEnergy: number; startHour: number }
> = {
  late_night: { label: "Late Night", defaultEnergy: 34, startHour: 0 },
  early_morning: { label: "Early Morning", defaultEnergy: 42, startHour: 4 },
  morning: { label: "Morning", defaultEnergy: 56, startHour: 8 },
  afternoon: { label: "Afternoon", defaultEnergy: 64, startHour: 12 },
  evening: { label: "Evening", defaultEnergy: 72, startHour: 16 },
  night: { label: "Night", defaultEnergy: 50, startHour: 20 },
};

const BUCKET_ORDER: TimeOfDayBucketId[] = [
  "late_night",
  "early_morning",
  "morning",
  "afternoon",
  "evening",
  "night",
];

let memoryState: EnergyMemorySnapshot = loadEnergyMemory();
let sessionBias: [number, number, number, number] = [0, 0, 0, 0];
const listeners = new Set<() => void>();

function emitEnergyMemoryChange(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // ignore subscriber errors
    }
  }
}

export function subscribeEnergyMemory(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function clampEnergy(v: number): number {
  if (!Number.isFinite(v)) return 55;
  return Math.max(5, Math.min(98, Math.round(v)));
}

function clampBias(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(-SESSION_BIAS_MAX, Math.min(SESSION_BIAS_MAX, Math.round(v)));
}

export function getTimeOfDayBucket(now = new Date()): TimeOfDayBucketId {
  const hour = now.getHours();
  if (hour < 4) return "late_night";
  if (hour < 8) return "early_morning";
  if (hour < 12) return "morning";
  if (hour < 16) return "afternoon";
  if (hour < 20) return "evening";
  return "night";
}

export function getTimeOfDayBucketLabel(bucket: TimeOfDayBucketId): string {
  return BUCKET_META[bucket].label;
}

export function loadEnergyMemory(): EnergyMemorySnapshot {
  if (typeof localStorage === "undefined") {
    return { buckets: {}, updatedAt: 0 };
  }
  try {
    const raw = localStorage.getItem(ENERGY_MEMORY_STORAGE_KEY);
    if (!raw) return { buckets: {}, updatedAt: 0 };
    const parsed = JSON.parse(raw) as Partial<EnergyMemorySnapshot>;
    const buckets: Partial<Record<TimeOfDayBucketId, EnergyBucketRecord>> = {};
    if (parsed.buckets && typeof parsed.buckets === "object") {
      for (const id of BUCKET_ORDER) {
        const rec = (parsed.buckets as Record<string, EnergyBucketRecord | undefined>)[id];
        if (rec && Number.isFinite(rec.avgEnergy) && Number.isFinite(rec.sampleCount)) {
          buckets[id] = {
            avgEnergy: clampEnergy(rec.avgEnergy),
            sampleCount: Math.max(0, Math.min(10000, Math.round(rec.sampleCount))),
            updatedAt: Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
          };
        }
      }
    }
    return {
      buckets,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return { buckets: {}, updatedAt: 0 };
  }
}

function persistEnergyMemory(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(ENERGY_MEMORY_STORAGE_KEY, JSON.stringify(memoryState));
  } catch {
    // ignore quota errors
  }
}

export function getEnergyMemorySnapshot(): EnergyMemorySnapshot {
  return {
    buckets: { ...memoryState.buckets },
    updatedAt: memoryState.updatedAt,
  };
}

export function getSessionEnergyBias(): [number, number, number, number] {
  return [...sessionBias] as [number, number, number, number];
}

export function hasSessionEnergyAdaptation(): boolean {
  return sessionBias.some((delta) => Math.abs(delta) >= 2);
}

export function resetSessionEnergyAdaptation(): void {
  sessionBias = [0, 0, 0, 0];
  emitEnergyMemoryChange();
}

export function resetAllEnergyMemoryForTest(): void {
  memoryState = { buckets: {}, updatedAt: 0 };
  sessionBias = [0, 0, 0, 0];
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(ENERGY_MEMORY_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  emitEnergyMemoryChange();
}

function updateBucketEwma(
  bucket: TimeOfDayBucketId,
  observedEnergy: number,
  weight: number,
  nowMs: number
): void {
  const existing = memoryState.buckets[bucket];
  const base = existing?.avgEnergy ?? BUCKET_META[bucket].defaultEnergy;
  const count = existing?.sampleCount ?? 0;
  const alpha = count < 5 ? Math.min(0.45, weight * 1.4) : weight;
  const nextAvg = clampEnergy(base * (1 - alpha) + clampEnergy(observedEnergy) * alpha);
  memoryState = {
    buckets: {
      ...memoryState.buckets,
      [bucket]: {
        avgEnergy: nextAvg,
        sampleCount: Math.min(10000, count + 1),
        updatedAt: nowMs,
      },
    },
    updatedAt: nowMs,
  };
  persistEnergyMemory();
}

/**
 * Record an early skip (< 30%): gently pulls the current and next curve slots
 * away from the skipped track's energy and nudges the active time-of-day bucket.
 */
export function recordEnergyEarlySkip(
  trackEnergy: number,
  activePhaseIdx: number,
  targetEnergy: number,
  now = new Date()
): void {
  const idx = Math.max(0, Math.min(3, Math.floor(activePhaseIdx)));
  const diff = trackEnergy - targetEnergy;
  // If user skipped a track higher energy than target (or high overall), pull down; if calmer, pull up
  const push = diff >= 0 ? -Math.max(5, Math.min(12, Math.abs(diff) * 0.4 + 4)) : Math.max(5, Math.min(12, Math.abs(diff) * 0.4 + 4));
  sessionBias[idx] = clampBias(sessionBias[idx] + push);
  if (idx + 1 < 4) {
    sessionBias[idx + 1] = clampBias(sessionBias[idx + 1] + push * 0.65);
  }
  const bucket = getTimeOfDayBucket(now);
  updateBucketEwma(bucket, clampEnergy(targetEnergy + push), 0.12, now.getTime());
  emitEnergyMemoryChange();
}

/**
 * Record a manual track pick: re-anchors the active curve slot toward the chosen track's energy.
 */
export function recordEnergyManualPick(
  trackEnergy: number,
  activePhaseIdx: number,
  basePointEnergy: number,
  now = new Date()
): void {
  const idx = Math.max(0, Math.min(3, Math.floor(activePhaseIdx)));
  const desiredDelta = clampBias((trackEnergy - basePointEnergy) * 0.6);
  sessionBias[idx] = clampBias(sessionBias[idx] * 0.4 + desiredDelta * 0.6);
  const bucket = getTimeOfDayBucket(now);
  updateBucketEwma(bucket, trackEnergy, 0.22, now.getTime());
  emitEnergyMemoryChange();
}

/**
 * Record a track completion (>= 75%): reinforces the time-of-day bucket and
 * gently relaxes transient skip bias back toward equilibrium.
 */
export function recordEnergyCompletion(
  trackEnergy: number,
  now = new Date()
): void {
  const bucket = getTimeOfDayBucket(now);
  updateBucketEwma(bucket, trackEnergy, 0.18, now.getTime());
  sessionBias = sessionBias.map((d) =>
    Math.abs(d) <= 1 ? 0 : Math.round(d * 0.85)
  ) as [number, number, number, number];
  emitEnergyMemoryChange();
}

/**
 * Generates a natural 4-point wave anchored around the user's learned Time-of-Day
 * energy memory (and transitions smoothly toward the next 4-hour bucket).
 */
export function getCircadianPresetPoints(now = new Date()): [number, number, number, number] {
  const curBucket = getTimeOfDayBucket(now);
  const curIdx = BUCKET_ORDER.indexOf(curBucket);
  const nextBucket = BUCKET_ORDER[(curIdx + 1) % BUCKET_ORDER.length];
  const curEnergy =
    memoryState.buckets[curBucket]?.avgEnergy ?? BUCKET_META[curBucket].defaultEnergy;
  const nextEnergy =
    memoryState.buckets[nextBucket]?.avgEnergy ?? BUCKET_META[nextBucket].defaultEnergy;

  return [
    clampEnergy(curEnergy - 8),
    clampEnergy(curEnergy + 4),
    clampEnergy(Math.max(curEnergy, nextEnergy) + 10),
    clampEnergy(nextEnergy - 4),
  ];
}

export function getEffectiveEnergyCurvePoints(
  profile: EnergyCurveProfile,
  now = new Date()
): {
  basePoints: [number, number, number, number];
  adaptedPoints: [number, number, number, number];
  hasAdaptation: boolean;
  bucketLabel: string;
} {
  const bucket = getTimeOfDayBucket(now);
  const basePoints: [number, number, number, number] =
    profile.presetId === "adaptive"
      ? getCircadianPresetPoints(now)
      : ([...profile.points] as [number, number, number, number]);

  const adaptedPoints = basePoints.map((pt, i) =>
    clampEnergy(pt + sessionBias[i])
  ) as [number, number, number, number];

  return {
    basePoints,
    adaptedPoints,
    hasAdaptation: hasSessionEnergyAdaptation(),
    bucketLabel: getTimeOfDayBucketLabel(bucket),
  };
}

export async function hydrateEnergyMemoryFromCompanion(
  companionUrl: string,
  authHeaders: Record<string, string>
): Promise<void> {
  const cleanUrl = (companionUrl || "").trim().replace(/\/+$/, "");
  if (!cleanUrl) return;
  try {
    const resp = await fetch(`${cleanUrl}/api/v1/preferences/energy-memory`, {
      headers: authHeaders,
    });
    if (!resp.ok) return;
    const remote = (await resp.json()) as EnergyMemorySnapshot;
    if (remote?.buckets && typeof remote.buckets === "object") {
      const merged: Partial<Record<TimeOfDayBucketId, EnergyBucketRecord>> = {
        ...memoryState.buckets,
      };
      for (const id of BUCKET_ORDER) {
        const rem = remote.buckets[id];
        const loc = merged[id];
        if (rem && (!loc || rem.updatedAt > loc.updatedAt)) {
          merged[id] = rem;
        }
      }
      memoryState = {
        buckets: merged,
        updatedAt: Math.max(memoryState.updatedAt, remote.updatedAt ?? 0),
      };
      persistEnergyMemory();
      emitEnergyMemoryChange();
    }
  } catch {
    // Companion offline
  }
}

export async function syncEnergyMemoryToCompanion(
  companionUrl: string,
  authHeaders: Record<string, string>
): Promise<void> {
  const cleanUrl = (companionUrl || "").trim().replace(/\/+$/, "");
  if (!cleanUrl) return;
  try {
    await fetch(`${cleanUrl}/api/v1/preferences/energy-memory`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
      },
      body: JSON.stringify(memoryState),
    });
  } catch {
    // best-effort sync
  }
}
