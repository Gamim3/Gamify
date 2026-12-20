/*
 * Gamify Queue & Flow Engine — Harmonic Camelot & Deep Mix Vector Engine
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

import { companionAuthHeaders } from "../store/clientContext";
import type { ServerConfig, Track } from "../types/music";
import { estimatePerceivedEnergy } from "./acousticEnergy";

export interface MoodVector {
  /** 0..100 */
  energy: number;
  /** 0..100 (happy / uplifting vs dark / melancholic) */
  valence: number;
  /** 0..100 */
  danceability: number;
  /** 0..100 */
  acousticness: number;
  /** Desired number of tracks */
  count: number;
  /** Order tracks smoothly by BPM & Camelot harmonic key */
  harmonicOrder: boolean;
}

export type CamelotCompatibility = "exact" | "adjacent" | "relative" | "neutral";

const KEY_TO_CAMELOT: Record<string, string> = {
  "abm": "1A", "g#m": "1A", "b": "1B",
  "ebm": "2A", "d#m": "2A", "f#": "2B", "gb": "2B",
  "bbm": "3A", "a#m": "3A", "db": "3B", "c#": "3B",
  "fm": "4A", "ab": "4B", "g#": "4B",
  "cm": "5A", "eb": "5B", "d#": "5B",
  "gm": "6A", "bb": "6B", "a#": "6B",
  "dm": "7A", "f": "7B",
  "am": "8A", "c": "8B",
  "em": "9A", "g": "9B",
  "bm": "10A", "d": "10B",
  "f#m": "11A", "gbm": "11A", "a": "11B",
  "c#m": "12A", "dbm": "12A", "e": "12B",
};

/**
 * Normalizes musical keys ("A minor", "Am", "8A", "C#m", "F major") into Camelot notation ("1A".."12B").
 */
export function normalizeToCamelot(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (/^(1[0-2]|[1-9])[AB]$/.test(upper)) {
    return upper;
  }
  const compact = trimmed
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/minor$/, "m")
    .replace(/min$/, "m")
    .replace(/major$/, "")
    .replace(/maj$/, "");
  return KEY_TO_CAMELOT[compact] ?? null;
}

/**
 * Deterministic fallback Camelot key derived from track metadata when tags lack `initialKey`.
 */
export function inferCamelotKey(track: Track): string {
  const fromTags = normalizeToCamelot(
    (track as Track & { musicalKey?: string; initialKey?: string }).musicalKey ??
      (track as Track & { initialKey?: string }).initialKey
  );
  if (fromTags) return fromTags;
  // Deterministic hash across 1A..12B so Camelot badges & harmonic sorting still work smoothly
  let h = 0;
  const seed = `${track.id}:${track.bpm ?? 0}:${track.genre ?? ""}`;
  for (let i = 0; i < seed.length; i++) {
    h = (Math.imul(h, 31) + seed.charCodeAt(i)) >>> 0;
  }
  const num = (h % 12) + 1;
  const letter = (h >> 4) % 2 === 0 ? "A" : "B";
  return `${num}${letter}`;
}

export function camelotCompatibility(a: string | null, b: string | null): CamelotCompatibility {
  if (!a || !b) return "neutral";
  if (a === b) return "exact";
  const na = parseInt(a.slice(0, -1), 10);
  const nb = parseInt(b.slice(0, -1), 10);
  const la = a.slice(-1);
  const lb = b.slice(-1);
  if (!Number.isFinite(na) || !Number.isFinite(nb)) return "neutral";
  if (na === nb && la !== lb) return "relative";
  const diff = Math.abs(na - nb);
  if (la === lb && (diff === 1 || diff === 11)) return "adjacent";
  return "neutral";
}

function estimateTrackMood(track: Track): {
  energy: number;
  valence: number;
  danceability: number;
  acousticness: number;
} {
  const bpm = track.bpm && track.bpm > 0 ? track.bpm : 108;
  const text = `${track.genre ?? ""} ${(track.genres ?? []).join(" ")} ${track.mood ?? ""} ${track.title}`.toLowerCase();

  // Perceived energy is driven by loudness, dynamic density, timbre & measured acoustics — NOT raw BPM
  const energy = estimatePerceivedEnergy(track);
  let valence = 52;
  let danceability = Math.max(15, Math.min(95, 100 - Math.abs(bpm - 122) * 1.15));
  let acousticness = 35;

  if (/metal|punk|dnb|drum|hardstyle|techno|rock|edm|electro|dubstep|workout/.test(text)) {
    acousticness = Math.max(5, acousticness - 25);
  }
  if (/ambient|chill|lofi|lo-fi|sleep|piano|classical|acoustic|folk|ballad/.test(text)) {
    acousticness = Math.min(96, acousticness + 42);
    danceability = Math.max(12, danceability - 18);
  }
  if (/happy|pop|disco|funk|dance|house|summer|party|upbeat|synthwave/.test(text)) {
    valence = Math.min(96, valence + 26);
    danceability = Math.min(98, danceability + 20);
  }
  if (/sad|dark|melanchol|doom|goth|blues|emo|noir|night/.test(text)) {
    valence = Math.max(8, valence - 28);
  }
  if (/jazz|soul|indie|singer|unplugged/.test(text)) {
    acousticness = Math.min(92, acousticness + 24);
  }

  return { energy, valence, danceability, acousticness };
}

export interface DeepMixItem {
  track: Track;
  camelot: string;
  score: number;
  transitionFromPrev?: {
    bpmDelta: number | null;
    harmonic: CamelotCompatibility;
  };
}

function annotateTransitions(items: { track: Track; camelot: string; score: number }[]): DeepMixItem[] {
  return items.map((item, idx) => {
    if (idx === 0) return { ...item };
    const prev = items[idx - 1];
    const bpmDelta =
      item.track.bpm && prev.track.bpm ? Math.round(item.track.bpm - prev.track.bpm) : null;
    return {
      ...item,
      transitionFromPrev: {
        bpmDelta,
        harmonic: camelotCompatibility(prev.camelot, item.camelot),
      },
    };
  });
}

/**
 * Generates a mood-targeted Deep Mix and optionally orders it for smooth BPM & Camelot transitions.
 */
export function generateMoodDeepMix(tracks: Track[], mood: MoodVector): DeepMixItem[] {
  if (tracks.length === 0) return [];
  const limit = Math.max(4, Math.min(60, Math.round(mood.count) || 20));

  const scored = tracks.map((track) => {
    const est = estimateTrackMood(track);
    const dist =
      Math.abs(est.energy - mood.energy) * 1.15 +
      Math.abs(est.valence - mood.valence) +
      Math.abs(est.danceability - mood.danceability) +
      Math.abs(est.acousticness - mood.acousticness);
    const score = Math.max(0, Math.round(100 - dist / 4));
    return { track, camelot: inferCamelotKey(track), score };
  });

  scored.sort((a, b) => b.score - a.score);
  const pool = scored.slice(0, Math.min(scored.length, limit));

  if (!mood.harmonicOrder || pool.length <= 2) {
    return annotateTransitions(pool);
  }

  // Greedy nearest-neighbor harmonic + BPM chain starting from the highest-scoring track
  const remaining = [...pool];
  const ordered: typeof pool = [remaining.shift()!];

  while (remaining.length > 0) {
    const cur = ordered[ordered.length - 1];
    let bestIdx = 0;
    let bestCost = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      const compat = camelotCompatibility(cur.camelot, cand.camelot);
      const keyCost =
        compat === "exact" ? 0 : compat === "adjacent" ? 6 : compat === "relative" ? 10 : 28;
      const bpmCost =
        cur.track.bpm && cand.track.bpm ? Math.min(40, Math.abs(cur.track.bpm - cand.track.bpm)) : 12;
      const cost = keyCost + bpmCost;
      if (cost < bestCost) {
        bestCost = cost;
        bestIdx = i;
      }
    }
    ordered.push(remaining.splice(bestIdx, 1)[0]);
  }

  return annotateTransitions(ordered);
}

/**
 * Computes a Song-to-Song Transition Path from `startTrack` to `endTrack`.
 * Uses Companion `/api/v1/radio/song-path` when available, with deterministic local interpolation fallback.
 */
export async function buildTransitionPath(
  startTrack: Track,
  endTrack: Track,
  steps: number,
  allTracks: Track[],
  serverConfig: ServerConfig,
  companionConnected: boolean
): Promise<{ items: DeepMixItem[]; source: "audiomuse" | "local" }> {
  const cleanSteps = Math.max(3, Math.min(20, Math.round(steps) || 8));
  const base = serverConfig.companionUrl?.trim().replace(/\/+$/, "");

  if (base && companionConnected) {
    try {
      const res = await fetch(`${base}/api/v1/radio/song-path`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...companionAuthHeaders(serverConfig),
        },
        body: JSON.stringify({
          startTrackId: startTrack.id,
          endTrackId: endTrack.id,
          steps: cleanSteps,
        }),
      });
      if (res.ok) {
        const body = (await res.json()) as { trackIds?: string[]; tracks?: { id: string }[] };
        const byId = new Map(allTracks.map((t) => [t.id, t]));
        const ids = body.trackIds ?? body.tracks?.map((t) => t.id) ?? [];
        const resolved = ids
          .map((id) => byId.get(id))
          .filter((t): t is Track => Boolean(t));
        if (resolved.length >= 2) {
          return {
            items: annotateTransitions(
              resolved.map((t) => ({ track: t, camelot: inferCamelotKey(t), score: 100 }))
            ),
            source: "audiomuse",
          };
        }
      }
    } catch {
      // fall through to local interpolation
    }
  }

  // Local mood/BPM linear interpolation fallback
  const mStart = estimateTrackMood(startTrack);
  const mEnd = estimateTrackMood(endTrack);
  const used = new Set<string>([startTrack.id, endTrack.id]);
  const candidates = allTracks.filter((t) => !used.has(t.id));
  const middleCount = Math.max(0, cleanSteps - 2);
  const path: { track: Track; camelot: string; score: number }[] = [
    { track: startTrack, camelot: inferCamelotKey(startTrack), score: 100 },
  ];

  for (let s = 1; s <= middleCount && candidates.length > 0; s++) {
    const frac = s / (middleCount + 1);
    const targetE = mStart.energy + (mEnd.energy - mStart.energy) * frac;
    const targetV = mStart.valence + (mEnd.valence - mStart.valence) * frac;
    const targetD = mStart.danceability + (mEnd.danceability - mStart.danceability) * frac;
    const targetA = mStart.acousticness + (mEnd.acousticness - mStart.acousticness) * frac;
    const prevCamelot = path[path.length - 1].camelot;

    let bestIdx = 0;
    let bestCost = Infinity;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      const est = estimateTrackMood(c);
      const compat = camelotCompatibility(prevCamelot, inferCamelotKey(c));
      const keyBonus = compat === "exact" ? -8 : compat === "adjacent" ? -5 : compat === "relative" ? -3 : 0;
      const cost =
        Math.abs(est.energy - targetE) +
        Math.abs(est.valence - targetV) +
        Math.abs(est.danceability - targetD) +
        Math.abs(est.acousticness - targetA) +
        keyBonus;
      if (cost < bestCost) {
        bestCost = cost;
        bestIdx = i;
      }
    }
    const chosen = candidates.splice(bestIdx, 1)[0];
    path.push({
      track: chosen,
      camelot: inferCamelotKey(chosen),
      score: Math.max(50, Math.round(100 - bestCost / 4)),
    });
  }

  path.push({ track: endTrack, camelot: inferCamelotKey(endTrack), score: 100 });
  return { items: annotateTransitions(path), source: "local" };
}
