/*
 * Gamify Queue & Flow Engine — MIR Psychoacoustic Perceived Energy Engine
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

/**
 * MIR-grounded Perceived Musical Energy Engine
 *
 * Decouples perceived energy from raw BPM (tempo != energy: an 85 BPM doom-metal
 * or heavy dubstep track is high-energy; a 140 BPM acoustic folk ballad or ambient
 * arpeggio is low-energy).
 *
 * Primary energy drivers (in priority order):
 * 1. Measured live audio descriptors (FFT RMS Loudness + Spectral Centroid + Spectral Flux)
 *    cached automatically as tracks play.
 * 2. Integrated loudness (ReplayGain track dB -> estimated LUFS) & Dynamic Density
 *    (Crest Factor derived from ReplayGain peak vs loudness).
 * 3. Timbre, instrumentation, genre, mood, and version cues (e.g., Acoustic/Unplugged vs Metal/Club).
 * 4. BPM is NOT linearly coupled to energy; it only acts as a tiny (±4) fallback when
 *    a track has zero loudness, zero genre/mood, and zero acoustic measurements.
 */

export interface MeasuredAcousticEnergy {
  /** Weighted perceived energy 0..100 */
  energy: number;
  /** Mean spectral RMS intensity 0..1 */
  loudness: number;
  /** Mean spectral centroid (timbral brightness) 0..1 */
  centroid: number;
  /** Mean positive spectral flux (onset/transient density) 0..1 */
  flux: number;
  /** Number of FFT frames accumulated */
  samples: number;
  updatedAt: number;
}

const STORAGE_KEY = "gamify_acoustic_energy_v1";
const MAX_CACHED_TRACKS = 4000;

let cacheLoaded = false;
const acousticCache = new Map<string, MeasuredAcousticEnergy>();
let lastPersistAt = 0;

// Per-track rolling state for live FFT flux calculation
let activeSampleTrackId: string | null = null;
let prevFftSnapshot: Float32Array | null = null;

function ensureCacheLoaded(): void {
  if (cacheLoaded) return;
  cacheLoaded = true;
  if (typeof localStorage === "undefined") return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, MeasuredAcousticEnergy>;
    if (!parsed || typeof parsed !== "object") return;
    for (const [id, entry] of Object.entries(parsed)) {
      if (
        entry &&
        typeof entry.energy === "number" &&
        Number.isFinite(entry.energy) &&
        typeof entry.samples === "number"
      ) {
        acousticCache.set(id, entry);
      }
    }
  } catch {
    // ignore corrupt storage
  }
}

function persistCache(force = false): void {
  if (typeof localStorage === "undefined") return;
  const now = Date.now();
  if (!force && now - lastPersistAt < 8000) return;
  lastPersistAt = now;
  try {
    // Evict oldest entries if over cap
    if (acousticCache.size > MAX_CACHED_TRACKS) {
      const sorted = Array.from(acousticCache.entries()).sort(
        (a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0)
      );
      const dropCount = acousticCache.size - MAX_CACHED_TRACKS;
      for (let i = 0; i < dropCount; i++) {
        acousticCache.delete(sorted[i][0]);
      }
    }
    const obj: Record<string, MeasuredAcousticEnergy> = {};
    for (const [k, v] of acousticCache.entries()) {
      obj[k] = v;
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // ignore quota errors
  }
}

export function getMeasuredAcousticEnergy(trackId: string): MeasuredAcousticEnergy | null {
  if (!trackId) return null;
  ensureCacheLoaded();
  const entry = acousticCache.get(trackId);
  if (!entry || entry.samples < 3) return null;
  return entry;
}

/**
 * Feeds a live FFT magnitude frame (0..255 bins) from Web Audio / Native Visualizer
 * to measure true psychoacoustic energy:
 * - RMS Loudness (48%): overall acoustic power
 * - Spectral Centroid (27%): high-frequency brightness / harshness / edge
 * - Spectral Flux (25%): positive frame-to-frame transient & onset density
 */
export function recordLiveAcousticSample(trackId: string, bins: Uint8Array | number[]): void {
  if (!trackId || !bins || bins.length < 8) return;
  ensureCacheLoaded();

  const n = bins.length;
  let sumSq = 0;
  let weightedFreqSum = 0;
  let magSum = 0;

  const norm = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = Math.max(0, Math.min(1, (bins[i] ?? 0) / 255));
    norm[i] = v;
    sumSq += v * v;
    magSum += v;
    weightedFreqSum += v * (i / (n - 1));
  }

  const rms = Math.sqrt(sumSq / n);
  // Skip near-silent intros/outros/pauses so silence doesn't drag energy down
  if (rms < 0.035) {
    if (activeSampleTrackId !== trackId) {
      activeSampleTrackId = trackId;
      prevFftSnapshot = norm;
    }
    return;
  }

  const centroid = magSum > 0 ? weightedFreqSum / magSum : 0.35;

  let flux = 0.25;
  if (activeSampleTrackId === trackId && prevFftSnapshot && prevFftSnapshot.length === n) {
    let posDiff = 0;
    for (let i = 0; i < n; i++) {
      const d = norm[i] - prevFftSnapshot[i];
      if (d > 0) posDiff += d;
    }
    // Normalize positive spectral flux into 0..1
    flux = Math.min(1, (posDiff / n) * 5.2);
  }
  activeSampleTrackId = trackId;
  prevFftSnapshot = norm;

  // Map RMS (typical music 0.08..0.68), centroid (0.12..0.65), flux (0.04..0.75) to 0..1
  const loudnessNorm = Math.max(0, Math.min(1, (rms - 0.06) / 0.54));
  const centroidNorm = Math.max(0, Math.min(1, (centroid - 0.12) / 0.48));
  const fluxNorm = Math.max(0, Math.min(1, (flux - 0.04) / 0.58));

  const frameEnergy = Math.max(
    5,
    Math.min(100, Math.round((loudnessNorm * 0.48 + centroidNorm * 0.27 + fluxNorm * 0.25) * 100))
  );

  const existing = acousticCache.get(trackId);
  if (!existing) {
    acousticCache.set(trackId, {
      energy: frameEnergy,
      loudness: loudnessNorm,
      centroid: centroidNorm,
      flux: fluxNorm,
      samples: 1,
      updatedAt: Date.now(),
    });
  } else {
    const nextSamples = Math.min(80, existing.samples + 1);
    const alpha = 1 / nextSamples;
    acousticCache.set(trackId, {
      energy: Math.round(existing.energy * (1 - alpha) + frameEnergy * alpha),
      loudness: existing.loudness * (1 - alpha) + loudnessNorm * alpha,
      centroid: existing.centroid * (1 - alpha) + centroidNorm * alpha,
      flux: existing.flux * (1 - alpha) + fluxNorm * alpha,
      samples: nextSamples,
      updatedAt: Date.now(),
    });
  }

  persistCache(false);
}

export function resetAcousticEnergyCacheForTest(): void {
  acousticCache.clear();
  cacheLoaded = true;
  activeSampleTrackId = null;
  prevFftSnapshot = null;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

const EXTREME_HIGH_ENERGY_GENRE_RE =
  /(hardcore|hardstyle|thrash|death\s*metal|metalcore|deathcore|grindcore|doom\s*metal|heavy\s*metal|djent|dubstep|brostep|drum\s*&?\s*bass|dnb|neurofunk|breakcore|gabber|industrial|punk|hard\s*rock|phonk|hyperpop|speedcore)/i;

const HIGH_ENERGY_GENRE_RE =
  /(metal|rock|j-?rock|edm|techno|house|trance|electro|dance|trap|hip-?hop|rap|funk|disco|ska|grunge|synthwave|big\s*room|future\s*bass|bass|club|rave|electronic|pop\s*punk)/i;

const VERY_LOW_ENERGY_GENRE_RE =
  /(ambient|sleep|meditation|drone|classical|solo\s*piano|piano|lullaby|new\s*age|acoustic|folk|ballad|lo-?fi|chillout|chill|downtempo|bossa\s*nova|chamber|minimal|soundscape|study)/i;

const MODERATE_LOW_ENERGY_GENRE_RE =
  /(jazz|soul|r&b|rnb|singer-?songwriter|indie\s*folk|dream\s*pop|vaporwave|trip-?hop|easy\s*listening|soft\s*rock|slow)/i;

const LOW_ENERGY_TITLE_CUE_RE =
  /\b(acoustic|unplugged|piano\s*version|stripped|ambient|lullaby|slowed|reverb|ballad|interlude|outro|soft|quiet|gentle|sleep)\b/i;

const HIGH_ENERGY_TITLE_CUE_RE =
  /\b(club\s*mix|hardstyle|heavy|festival|vip\s*mix|vip|bootleg|sped\s*up|nightcore|rave|metal\s*version|rock\s*version|anthem|remix)\b/i;

/**
 * Estimates a track's perceived musical energy (5..100) using psychoacoustic signals:
 * 1. Measured live audio energy (Loudness + Spectral Centroid + Spectral Flux) if available
 * 2. Integrated Loudness (ReplayGain dB) & Dynamic Density (Crest Factor from Peak vs LUFS)
 * 3. Genre/instrumentation timbre priors, explicit mood tags, and track title cues
 * 4. BPM is NOT linearly coupled to energy (only a tiny ±4 fallback if zero other signals exist)
 */
export function estimatePerceivedEnergy(track: Track | null | undefined): number {
  if (!track) return 52;

  let energy = 52;
  let hasStrongSignal = false;

  // 1. Explicit mood tag
  const mood = (track.mood || "").toLowerCase();
  if (mood) {
    if (/(workout|aggressive|intense|hype|party|energetic)/i.test(mood)) {
      energy += 22;
      hasStrongSignal = true;
    } else if (/(energize|upbeat|happy|driving|epic)/i.test(mood)) {
      energy += 16;
      hasStrongSignal = true;
    } else if (/(relax|late\s*night|calm|sleep|peaceful|ambient|mellow)/i.test(mood)) {
      energy -= 20;
      hasStrongSignal = true;
    } else if (/(focus|study|chill|melanchol|sad)/i.test(mood)) {
      energy -= 13;
      hasStrongSignal = true;
    }
  }

  // 2. Genre & multi-genre timbre/instrumentation priors
  const genreText = [track.genre ?? "", ...(track.genres ?? [])].join(" ").trim();
  if (genreText) {
    if (EXTREME_HIGH_ENERGY_GENRE_RE.test(genreText)) {
      energy += 24;
      hasStrongSignal = true;
    } else if (HIGH_ENERGY_GENRE_RE.test(genreText)) {
      energy += 14;
      hasStrongSignal = true;
    } else if (VERY_LOW_ENERGY_GENRE_RE.test(genreText)) {
      energy -= 22;
      hasStrongSignal = true;
    } else if (MODERATE_LOW_ENERGY_GENRE_RE.test(genreText)) {
      energy -= 10;
      hasStrongSignal = true;
    }
  }

  // 3. Title / version cues (distinguishes e.g. 140 BPM Acoustic vs 140 BPM Club Mix)
  const titleText = `${track.title ?? ""} ${track.album ?? ""}`;
  if (LOW_ENERGY_TITLE_CUE_RE.test(titleText)) {
    energy -= 18;
    hasStrongSignal = true;
  } else if (HIGH_ENERGY_TITLE_CUE_RE.test(titleText)) {
    energy += 11;
    hasStrongSignal = true;
  }

  // 4. ReplayGain Integrated Loudness (LUFS) & Dynamic Density (Crest Factor)
  // ReplayGain reference is -18 LUFS: negative trackGain means a louder, denser master.
  if (typeof track.replayGainTrackDb === "number" && Number.isFinite(track.replayGainTrackDb)) {
    hasStrongSignal = true;
    const estimatedLufs = -18 - track.replayGainTrackDb; // e.g. RG -10 dB => -8 LUFS (very loud)
    // Center around -14 LUFS: +2.6 pts per dB louder, clamped to [-18, +22]
    const loudnessDelta = Math.max(-18, Math.min(22, (estimatedLufs - -14) * 2.6));
    energy += loudnessDelta;

    // Dynamic Range / Crest Factor when peak is available:
    // Dense compressed mixes (crest <= 8 dB) feel punchier/higher energy than wide dynamic tracks (>= 16 dB)
    if (
      typeof track.replayGainTrackPeak === "number" &&
      Number.isFinite(track.replayGainTrackPeak) &&
      track.replayGainTrackPeak > 0.01
    ) {
      const peakDb = 20 * Math.log10(track.replayGainTrackPeak);
      const crestFactorDb = peakDb - estimatedLufs;
      const densityDelta = Math.max(-8, Math.min(9, (12 - crestFactorDb) * 1.3));
      energy += densityDelta;
    }
  }

  // 5. Fallback ONLY: if a track has zero loudness, zero genre, zero mood, and zero title cues,
  // allow a tiny ±4 tie-breaker from BPM (never a strong linear BPM=energy coupling).
  if (!hasStrongSignal && typeof track.bpm === "number" && Number.isFinite(track.bpm) && track.bpm > 40) {
    const bpmNorm = Math.max(0, Math.min(1, (track.bpm - 75) / 95));
    energy += (bpmNorm - 0.5) * 8;
  }

  const metadataEnergy = Math.max(5, Math.min(100, Math.round(energy)));

  // 6. Real Measured Acoustic Energy (from live FFT playback) takes priority (75% weight)
  const measured = getMeasuredAcousticEnergy(track.id);
  if (measured) {
    return Math.max(5, Math.min(100, Math.round(measured.energy * 0.75 + metadataEnergy * 0.25)));
  }

  return metadataEnergy;
}
