import type {
  EqSettings,
  MyxerMoveKind,
  MyxerPreviewBadge,
  MyxerStylePreset,
  MyxerTransitionPlan,
  MyxerTuning,
  RepeatMode,
  ReplayGainMode,
  Track,
  TransitionMode,
  VocalPreset,
} from "../types/music";
import {
  analyzeTrackPcmForMyxer,
  computeMyxerPlan,
  getCachedMyxerAnalysis,
  hydrateCachedMyxerAnalysis,
  loadSavedMyxerPreset,
  loadSavedMyxerTuning,
  sanitizeMyxerTuning,
  saveCachedMyxerAnalysis,
  saveMyxerPreset,
  saveMyxerTuning,
} from "./myxerEngine";
import {
  gamifaiProfileToMyxerAnalysis,
  getCachedGamifaiProfile,
  isGamifyMixPlusEnabled,
} from "./gamifaiClient";
import { recordLiveAcousticSample } from "./acousticEnergy";
import { isAndroidTauriRuntime, sendAutoDsp } from "./androidAutoBridge";
import { IS_GAMIFY_LITE } from "./appFlavor";
import { NativeAudioController } from "./nativeAudioController";
import { getNativeBridge, type NativeAudioStateSnapshot } from "./nativeBridge";
import {
  computeRbjBiquadCoefficients,
  normalizeWebAudioBiquadType,
  type ParametricFilterType,
  type RbjBiquadCoefficients,
} from "./parametricEq";
import { estimateTrackEnergy } from "./smartQueueEngine";
import { syncBoundOutputDspForEq } from "../store/slices/audioSlice";
import {
  amountFromVocalPreset,
  clampVocalAmount,
  createVocalAttenuationStage,
  presetFromVocalAmount,
  type VocalAttenuationStage,
} from "./vocalAttenuation";

export const SEEK_MIX_STORAGE_KEY = "gamify_seek_mix_enabled_v1";

function loadSeekMixEnabled(): boolean {
  try {
    if (typeof localStorage === "undefined") return true;
    const raw = localStorage.getItem(SEEK_MIX_STORAGE_KEY);
    if (raw === "false" || raw === "0") return false;
    return true;
  } catch {
    return true;
  }
}

export const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;

export const EQ_PRESETS: Record<string, { preampDb: number; bands: number[] }> = {
  Flat: { preampDb: 0, bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  "Bass Boost": { preampDb: -2, bands: [5.5, 4.5, 3, 1.5, 0, 0, 0.5, 1, 1.5, 1] },
  "Vocal Clarity": { preampDb: -1, bands: [-2, -1.5, -0.5, 1, 2.5, 3.5, 3, 1.5, 0.5, -0.5] },
  Electronic: { preampDb: -2, bands: [4.5, 3.5, 1.5, 0, -1, 1, 2, 3, 4, 3.5] },
  "Headphone Warm (AutoEQ)": { preampDb: -1.5, bands: [2.5, 2, 1, -0.5, -1, 0, 1.5, 2.5, 1, -1] },
  "Late Night": { preampDb: -2, bands: [2, 1.5, 0.5, 0, -0.5, -0.5, -1, -1.5, -2.5, -3] },
};

export interface AutoMixTelemetry {
  outgoingBpm?: number;
  incomingBpm?: number;
  stretchRatio: number;
  progressPct: number;
  eqSweep: boolean;
  compatibilityScore: number;
  cueInSec?: number;
  loudnessDeltaDb?: number;
  myxerMove?: MyxerMoveKind;
  myxerLabel?: string;
  preset?: MyxerStylePreset;
  mode?: TransitionMode;
}

export const SWEET_FADE_INTRO_THRESHOLD_DB = -24;
export const SWEET_FADE_OUTRO_THRESHOLD_DB = -18;
export const SWEET_FADE_SILENCE_FLOOR_DB = -42;
export const SWEET_FADE_COLD_OPEN_GUARD_SEC = 0.35;
export const SWEET_FADE_HEAD_SCAN_SEC = 15;
export const SWEET_FADE_TAIL_SCAN_SEC = 20;
export const SWEET_FADE_WINDOW_MS = 50;
/** Hard byte ceiling for HTTP Sweet Fades probing so 50–150 MB remote FLACs are never re-downloaded. */
export const SWEET_FADE_MAX_HTTP_DECODE_BYTES = 12 * 1024 * 1024;
/** Hard byte ceiling for in-memory blob:/data: Sweet Fades probing. */
export const SWEET_FADE_MAX_BLOB_DECODE_BYTES = 20 * 1024 * 1024;

const LOSSLESS_LARGE_STREAM_SUFFIXES = new Set([
  "flac",
  "wav",
  "wave",
  "aif",
  "aiff",
  "alac",
  "ape",
  "wv",
  "dsf",
  "dff",
  "pcm",
]);

export interface SweetFadeEnvelope {
  /** First sustained 50 ms window crossing -24 dBFS in the first 15 s. */
  introOnsetSec: number;
  /** Last sustained 50 ms window above -18 dBFS in the final 20 s before tail silence. */
  outroDecaySec: number;
  /** Total scanned audio duration in seconds. */
  durationSec: number;
  /** True when introOnsetSec < 0.35s (immediate vocal/downbeat attack). */
  isColdOpen: boolean;
  /** Safe cue-in offset (0 when isColdOpen is true). */
  recommendedCueInSec: number;
  /** Real outro knee timestamp in seconds. */
  recommendedOutroStartSec: number;
}

/**
 * Fast head/tail envelope scanner over the first 15 s and final 20 s of interleaved PCM.
 * Computes intro onset (-24 dBFS), outro decay (-18 dBFS), and the <0.35s cold-open guard.
 */
export function scanSweetFadeEnvelope(
  samples: Float32Array | number[],
  sampleRate: number,
  channels = 2
): SweetFadeEnvelope {
  const sr = Math.max(8000, Math.round(Number.isFinite(sampleRate) ? sampleRate : 48000));
  const ch = Math.max(1, Math.round(Number.isFinite(channels) ? channels : 2));
  const totalFrames = Math.floor(samples.length / ch);
  const durationSec = totalFrames / sr;

  if (totalFrames <= 0) {
    return {
      introOnsetSec: 0,
      outroDecaySec: 0,
      durationSec: 0,
      isColdOpen: true,
      recommendedCueInSec: 0,
      recommendedOutroStartSec: 0,
    };
  }

  const winFrames = Math.max(1, Math.round((sr * SWEET_FADE_WINDOW_MS) / 1000));
  const introThreshLin = Math.pow(10, SWEET_FADE_INTRO_THRESHOLD_DB / 20);
  const outroThreshLin = Math.pow(10, SWEET_FADE_OUTRO_THRESHOLD_DB / 20);

  const windowRms = (startFrame: number, endFrame: number): number => {
    const startIdx = startFrame * ch;
    const endIdx = Math.min(samples.length, endFrame * ch);
    const count = endIdx - startIdx;
    if (count <= 0) return 0;
    let sumSq = 0;
    for (let i = startIdx; i < endIdx; i++) {
      const s = samples[i];
      if (Number.isFinite(s)) sumSq += s * s;
    }
    return Math.sqrt(sumSq / count);
  };

  // Head scan: first 15s for first sustained 50 ms window >= -24 dBFS
  const headLimitFrames = Math.min(totalFrames, Math.floor(SWEET_FADE_HEAD_SCAN_SEC * sr));
  let introOnsetSec = 0;
  let foundIntro = false;
  let frame = 0;
  while (frame + winFrames <= headLimitFrames) {
    if (windowRms(frame, frame + winFrames) >= introThreshLin) {
      introOnsetSec = frame / sr;
      foundIntro = true;
      break;
    }
    frame += winFrames;
  }
  if (!foundIntro && frame < headLimitFrames) {
    if (windowRms(frame, headLimitFrames) >= introThreshLin) {
      introOnsetSec = frame / sr;
    }
  }

  // Tail scan: final 20s (bounded to <= 50% of track length so mid-song bridges are never scanned)
  // backwards for last sustained 50 ms window >= -18 dBFS
  const maxTailFrames = Math.min(
    Math.floor(SWEET_FADE_TAIL_SCAN_SEC * sr),
    totalFrames >= winFrames * 4 ? Math.floor(totalFrames * 0.5) : totalFrames
  );
  const tailStartFrame = Math.max(0, totalFrames - maxTailFrames);
  let outroDecaySec = durationSec;
  let foundOutro = false;
  let endFrame = totalFrames;
  while (endFrame >= tailStartFrame + winFrames) {
    const startF = endFrame - winFrames;
    if (windowRms(startF, endFrame) >= outroThreshLin) {
      outroDecaySec = endFrame / sr;
      foundOutro = true;
      break;
    }
    endFrame = startF;
  }
  if (!foundOutro) {
    // Track tail is entirely below -18 dBFS (quiet ambient/classical outro vs dead silence).
    // Scan backwards for the -42 dBFS silence floor so audible quiet outros aren't chopped early.
    const silenceFloorLin = Math.pow(10, SWEET_FADE_SILENCE_FLOOR_DB / 20);
    let scanEnd = totalFrames;
    let foundAudibleTail = false;
    while (scanEnd >= tailStartFrame + winFrames) {
      const startF = scanEnd - winFrames;
      if (windowRms(startF, scanEnd) >= silenceFloorLin) {
        outroDecaySec = scanEnd / sr;
        foundAudibleTail = true;
        break;
      }
      scanEnd = startF;
    }
    if (!foundAudibleTail) {
      outroDecaySec = tailStartFrame / sr;
    }
  }

  const isColdOpen = introOnsetSec < SWEET_FADE_COLD_OPEN_GUARD_SEC;
  const recommendedCueInSec = isColdOpen ? 0 : Math.round(introOnsetSec * 100) / 100;
  const roundedIntro = Math.round(introOnsetSec * 100) / 100;
  const roundedOutro = Math.round(outroDecaySec * 100) / 100;

  return {
    introOnsetSec: roundedIntro,
    outroDecaySec: roundedOutro,
    durationSec: Math.round(durationSec * 100) / 100,
    isColdOpen,
    recommendedCueInSec,
    recommendedOutroStartSec: roundedOutro,
  };
}

/**
 * Zero-full-allocation scanner over a decoded Web Audio `AudioBuffer`.
 * Inspects ONLY the first 15 s and final 20 s directly from planar channel buffers
 * instead of allocating/copying an entire multi-minute interleaved Float32Array on the main thread.
 */
export function scanSweetFadeEnvelopeFromAudioBuffer(buffer: AudioBuffer): SweetFadeEnvelope {
  const sr = Math.max(8000, Math.round(Number.isFinite(buffer.sampleRate) ? buffer.sampleRate : 48000));
  const ch = Math.max(1, Math.min(2, buffer.numberOfChannels || 1));
  const totalFrames = Math.max(0, buffer.length || 0);
  const durationSec = totalFrames / sr;

  if (totalFrames <= 0) {
    return {
      introOnsetSec: 0,
      outroDecaySec: 0,
      durationSec: 0,
      isColdOpen: true,
      recommendedCueInSec: 0,
      recommendedOutroStartSec: 0,
    };
  }

  const left = buffer.getChannelData(0);
  const right = ch > 1 ? buffer.getChannelData(1) : left;
  const winFrames = Math.max(1, Math.round((sr * SWEET_FADE_WINDOW_MS) / 1000));
  const introThreshLin = Math.pow(10, SWEET_FADE_INTRO_THRESHOLD_DB / 20);
  const outroThreshLin = Math.pow(10, SWEET_FADE_OUTRO_THRESHOLD_DB / 20);

  const planarWindowRms = (startFrame: number, endFrame: number): number => {
    const sF = Math.max(0, startFrame);
    const eF = Math.min(totalFrames, endFrame);
    const frames = eF - sF;
    if (frames <= 0) return 0;
    let sumSq = 0;
    if (ch === 1) {
      for (let i = sF; i < eF; i++) {
        const s = left[i];
        if (Number.isFinite(s)) sumSq += s * s;
      }
      return Math.sqrt(sumSq / frames);
    }
    for (let i = sF; i < eF; i++) {
      const l = left[i];
      const r = right[i];
      if (Number.isFinite(l)) sumSq += l * l;
      if (Number.isFinite(r)) sumSq += r * r;
    }
    return Math.sqrt(sumSq / (frames * 2));
  };

  const headLimitFrames = Math.min(totalFrames, Math.floor(SWEET_FADE_HEAD_SCAN_SEC * sr));
  let introOnsetSec = 0;
  let foundIntro = false;
  let frame = 0;
  while (frame + winFrames <= headLimitFrames) {
    if (planarWindowRms(frame, frame + winFrames) >= introThreshLin) {
      introOnsetSec = frame / sr;
      foundIntro = true;
      break;
    }
    frame += winFrames;
  }
  if (!foundIntro && frame < headLimitFrames) {
    if (planarWindowRms(frame, headLimitFrames) >= introThreshLin) {
      introOnsetSec = frame / sr;
    }
  }

  const maxTailFrames = Math.min(
    Math.floor(SWEET_FADE_TAIL_SCAN_SEC * sr),
    totalFrames >= winFrames * 4 ? Math.floor(totalFrames * 0.5) : totalFrames
  );
  const tailStartFrame = Math.max(0, totalFrames - maxTailFrames);
  let outroDecaySec = durationSec;
  let foundOutro = false;
  let endFrame = totalFrames;
  while (endFrame >= tailStartFrame + winFrames) {
    const startF = endFrame - winFrames;
    if (planarWindowRms(startF, endFrame) >= outroThreshLin) {
      outroDecaySec = endFrame / sr;
      foundOutro = true;
      break;
    }
    endFrame = startF;
  }
  if (!foundOutro) {
    const silenceFloorLin = Math.pow(10, SWEET_FADE_SILENCE_FLOOR_DB / 20);
    let scanEnd = totalFrames;
    let foundAudibleTail = false;
    while (scanEnd >= tailStartFrame + winFrames) {
      const startF = scanEnd - winFrames;
      if (planarWindowRms(startF, scanEnd) >= silenceFloorLin) {
        outroDecaySec = scanEnd / sr;
        foundAudibleTail = true;
        break;
      }
      scanEnd = startF;
    }
    if (!foundAudibleTail) {
      outroDecaySec = tailStartFrame / sr;
    }
  }

  const isColdOpen = introOnsetSec < SWEET_FADE_COLD_OPEN_GUARD_SEC;
  const recommendedCueInSec = isColdOpen ? 0 : Math.round(introOnsetSec * 100) / 100;
  const roundedIntro = Math.round(introOnsetSec * 100) / 100;
  const roundedOutro = Math.round(outroDecaySec * 100) / 100;

  return {
    introOnsetSec: roundedIntro,
    outroDecaySec: roundedOutro,
    durationSec: Math.round(durationSec * 100) / 100,
    isColdOpen,
    recommendedCueInSec,
    recommendedOutroStartSec: roundedOutro,
  };
}

export const UNTAGGED_TARGET_LUFS = -14;
export const UNTAGGED_MIN_GAIN_DB = -9;
export const UNTAGGED_MAX_GAIN_DB = 1.5;
export const UNTAGGED_SLEW_DOWN_DB_PER_SEC = 0.5;
export const UNTAGGED_SLEW_UP_DB_PER_SEC = 0.25;
export const UNTAGGED_MAX_SLEW_DB_PER_SEC = UNTAGGED_SLEW_DOWN_DB_PER_SEC;
export const UNTAGGED_ABSOLUTE_GATE_LUFS = -40;
export const UNTAGGED_RELATIVE_GATE_DB = -10;
export const UNTAGGED_UPWARD_LOCK_SEC = 10;
export const UNTAGGED_SILENCE_GATE_RAW_DB = -56;
export const UNTAGGED_SILENCE_GATE_LUFS = -55;
export const TRUE_PEAK_LIMITER_THRESHOLD = 0.98;
export const UNTAGGED_LUFS_CACHE_STORAGE_KEY = "emify_untagged_lufs_cache_v1";
const UNTAGGED_LUFS_CACHE_MAX_ENTRIES = 500;

export const MATCHED_LOUDNESS_TARGET_LUFS = -16.0;
export const MATCHED_LOUDNESS_MIN_GAIN_DB = -14.0;
export const MATCHED_LOUDNESS_MAX_GAIN_DB = 12.0;
export const MATCHED_LOUDNESS_TRANSIENT_HEADROOM_DB = 4.0;
export const MATCHED_LOUDNESS_CONTINUITY_MAX_JUMP_LU = 1.5;
export const MATCHED_LOUDNESS_ANCHOR_DRIFT_PER_TRACK_LU = 1.0;
export const MATCHED_LOUDNESS_COLD_FALLBACK_DB = -3.0;
export const LOUDNESS_OFFSET_STORAGE_KEY = "emify_loudness_offset_db_v1";

export function loadSavedLoudnessOffsetDb(): number {
  if (typeof localStorage === "undefined") return 0;
  try {
    const raw = localStorage.getItem(LOUDNESS_OFFSET_STORAGE_KEY);
    if (!raw) return 0;
    const val = Number(raw);
    return Number.isFinite(val) ? Math.max(-6, Math.min(6, Math.round(val * 2) / 2)) : 0;
  } catch {
    return 0;
  }
}

export function saveLoudnessOffsetDb(db: number): number {
  const safe = Number.isFinite(db) ? Math.max(-6, Math.min(6, Math.round(db * 2) / 2)) : 0;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(LOUDNESS_OFFSET_STORAGE_KEY, String(safe));
    } catch {
      // ignore storage quota errors
    }
  }
  return safe;
}

export interface CachedUntaggedTrackLoudness {
  gainDb: number;
  estimatedLufs: number;
  loudnessRangeLu?: number;
  truePeakLinear?: number;
  source?: "companion" | "probe" | "runtime";
  updatedAt: number;
}

const untaggedLufsMemCache = new Map<string, CachedUntaggedTrackLoudness>();
let untaggedLufsCacheHydrated = false;

function hydrateUntaggedLufsCache(): void {
  if (untaggedLufsCacheHydrated) return;
  untaggedLufsCacheHydrated = true;
  if (typeof localStorage === "undefined") return;
  try {
    const raw = localStorage.getItem(UNTAGGED_LUFS_CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, Partial<CachedUntaggedTrackLoudness>>;
    if (!parsed || typeof parsed !== "object") return;
    const entries = Object.entries(parsed)
      .filter(
        ([id, v]) =>
          Boolean(id) &&
          v &&
          typeof v.gainDb === "number" &&
          Number.isFinite(v.gainDb)
      )
      .sort((a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0))
      .slice(-UNTAGGED_LUFS_CACHE_MAX_ENTRIES);
    for (const [id, v] of entries) {
      untaggedLufsMemCache.set(id, {
        gainDb: Math.max(UNTAGGED_MIN_GAIN_DB, Math.min(UNTAGGED_MAX_GAIN_DB, v.gainDb!)),
        estimatedLufs:
          typeof v.estimatedLufs === "number" && Number.isFinite(v.estimatedLufs)
            ? v.estimatedLufs
            : UNTAGGED_TARGET_LUFS - v.gainDb!,
        loudnessRangeLu:
          typeof v.loudnessRangeLu === "number" && Number.isFinite(v.loudnessRangeLu) && v.loudnessRangeLu >= 0
            ? v.loudnessRangeLu
            : undefined,
        truePeakLinear:
          typeof v.truePeakLinear === "number" && Number.isFinite(v.truePeakLinear) && v.truePeakLinear > 0
            ? v.truePeakLinear
            : undefined,
        source:
          v.source === "companion" || v.source === "probe" || v.source === "runtime"
            ? v.source
            : undefined,
        updatedAt: typeof v.updatedAt === "number" && Number.isFinite(v.updatedAt) ? v.updatedAt : Date.now(),
      });
    }
  } catch {
    // ignore corrupt storage
  }
}

function persistUntaggedLufsCache(): void {
  if (typeof localStorage === "undefined") return;
  try {
    const out: Record<string, CachedUntaggedTrackLoudness> = {};
    for (const [k, v] of untaggedLufsMemCache.entries()) {
      out[k] = v;
    }
    localStorage.setItem(UNTAGGED_LUFS_CACHE_STORAGE_KEY, JSON.stringify(out));
  } catch {
    // ignore quota/private-mode errors
  }
}

export function getCachedUntaggedTrackGain(
  trackId: string | null | undefined
): CachedUntaggedTrackLoudness | null {
  if (!trackId) return null;
  hydrateUntaggedLufsCache();
  const hit = untaggedLufsMemCache.get(trackId);
  if (!hit) return null;
  // Refresh LRU recency
  untaggedLufsMemCache.delete(trackId);
  untaggedLufsMemCache.set(trackId, hit);
  return hit;
}

export function setCachedUntaggedTrackGain(
  trackId: string | null | undefined,
  gainDb: number,
  estimatedLufs: number
): void {
  if (!trackId || !Number.isFinite(gainDb)) return;
  hydrateUntaggedLufsCache();
  const clampedGain = Math.max(UNTAGGED_MIN_GAIN_DB, Math.min(UNTAGGED_MAX_GAIN_DB, gainDb));
  const safeLufs = Number.isFinite(estimatedLufs) ? estimatedLufs : UNTAGGED_TARGET_LUFS - clampedGain;
  untaggedLufsMemCache.delete(trackId);
  untaggedLufsMemCache.set(trackId, {
    gainDb: Math.round(clampedGain * 100) / 100,
    estimatedLufs: Math.round(safeLufs * 100) / 100,
    updatedAt: Date.now(),
  });
  while (untaggedLufsMemCache.size > UNTAGGED_LUFS_CACHE_MAX_ENTRIES) {
    const oldestKey = untaggedLufsMemCache.keys().next().value;
    if (oldestKey === undefined) break;
    untaggedLufsMemCache.delete(oldestKey);
  }
  persistUntaggedLufsCache();
}

export function setCachedMeasuredTrackLoudness(
  trackId: string | null | undefined,
  measurement: {
    integratedLufs: number;
    loudnessRangeLu?: number | null;
    truePeakLinear?: number | null;
    source?: "companion" | "probe" | "runtime";
  }
): void {
  if (
    !trackId ||
    !Number.isFinite(measurement.integratedLufs) ||
    measurement.integratedLufs <= -70 ||
    measurement.integratedLufs >= 10
  ) {
    return;
  }
  hydrateUntaggedLufsCache();
  const safeLufs = Math.round(measurement.integratedLufs * 100) / 100;
  const legacyGain = Math.max(
    UNTAGGED_MIN_GAIN_DB,
    Math.min(UNTAGGED_MAX_GAIN_DB, MATCHED_LOUDNESS_TARGET_LUFS - safeLufs)
  );
  const safeLra =
    typeof measurement.loudnessRangeLu === "number" &&
    Number.isFinite(measurement.loudnessRangeLu) &&
    measurement.loudnessRangeLu >= 0
      ? Math.round(measurement.loudnessRangeLu * 100) / 100
      : undefined;
  const safePeak =
    typeof measurement.truePeakLinear === "number" &&
    Number.isFinite(measurement.truePeakLinear) &&
    measurement.truePeakLinear > 0
      ? Math.round(Math.min(4.0, Math.max(0.0001, measurement.truePeakLinear)) * 10000) / 10000
      : undefined;
  untaggedLufsMemCache.delete(trackId);
  untaggedLufsMemCache.set(trackId, {
    gainDb: Math.round(legacyGain * 100) / 100,
    estimatedLufs: safeLufs,
    loudnessRangeLu: safeLra,
    truePeakLinear: safePeak,
    source: measurement.source ?? "probe",
    updatedAt: Date.now(),
  });
  while (untaggedLufsMemCache.size > UNTAGGED_LUFS_CACHE_MAX_ENTRIES) {
    const oldestKey = untaggedLufsMemCache.keys().next().value;
    if (oldestKey === undefined) break;
    untaggedLufsMemCache.delete(oldestKey);
  }
  persistUntaggedLufsCache();
}

export function clearUntaggedTrackGainCache(): void {
  untaggedLufsMemCache.clear();
  untaggedLufsCacheHydrated = false;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(UNTAGGED_LUFS_CACHE_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

/**
 * 0.98 (-0.17 dBFS) soft-knee tanh true-peak limiter matching `crates/emify-audio/src/dsp.rs`.
 */
export function softLimitTruePeak(x: number): number {
  if (!Number.isFinite(x)) return 0;
  const ax = Math.abs(x);
  if (ax <= TRUE_PEAK_LIMITER_THRESHOLD) return x;
  const knee = 1 - TRUE_PEAK_LIMITER_THRESHOLD;
  return Math.sign(x) * (TRUE_PEAK_LIMITER_THRESHOLD + knee * Math.tanh((ax - TRUE_PEAK_LIMITER_THRESHOLD) / knee));
}

export function buildSoftKneeLimiterCurve(
  samples = 4096,
  inputScale = 1.0
): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(new ArrayBuffer(samples * 4));
  const scale = Number.isFinite(inputScale) && inputScale > 0 ? inputScale : 1.0;
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / (samples - 1) - 1;
    // When preceded by a 1/scale pre-gain (e.g. 0.5x = -6 dB with scale=2.0),
    // |y| <= 0.98 passes through 100% bit-linearly (1.000x) with zero pumping,
    // while transient peaks up to +6 dB (2.0x) round asymptotically below 1.0.
    curve[i] = softLimitTruePeak(x * scale);
  }
  return curve;
}

/**
 * Cumulative integrated-LUFS loudness normalizer for untagged tracks (ITU-R BS.1770 relative gate).
 * Targets -14 LUFS without mid-song sliding-window pumping:
 * - Absolute gate at -40 LUFS (-56 dBFS raw RMS) ignores silence & ultra-quiet passages.
 * - Relative gate at -10 dB below running loudest block prevents quiet verses/bridges from pulling LUFS down.
 * - Clamped to [-9, +1.5] dB with gentle asymmetric slew (<= 0.5 dB/s down, <= 0.25 dB/s up).
 * - Once >= 10 s of active audio has been integrated on a track, upward gain is locked so it can NEVER swell louder mid-song.
 * - Followed by a 0.98 (-0.17 dBFS) soft-knee tanh true-peak limiter.
 */
export class UntaggedLoudnessNormalizer {
  private framesInBucket = 0;
  private bucketRawSumSq = 0;
  private bucketKSumSq = 0;
  private integratedPowerSum = 0;
  private activeIntegratedSec = 0;
  private peakBlockLufs = Number.NEGATIVE_INFINITY;
  private upwardLocked = false;
  private bucketFrames: number;
  private sampleRate: number;
  private currentGainDb = 0;
  private currentGainLinear = 1;
  private estimatedLufs = UNTAGGED_TARGET_LUFS;

  // Sample-rate-aware ITU-R BS.1770 K-weighting RBJ biquad coefficients & DF2T state (44.1k–192k safe)
  private shelfCoeffs!: RbjBiquadCoefficients;
  private hpCoeffs!: RbjBiquadCoefficients;
  private shelfZ1 = 0;
  private shelfZ2 = 0;
  private hpZ1 = 0;
  private hpZ2 = 0;

  constructor(sampleRate = 48000) {
    this.sampleRate = this.sanitizeSampleRate(sampleRate);
    this.bucketFrames = Math.max(1, Math.round(this.sampleRate * 0.1));
    this.recomputeKWeightingFilters();
  }

  private sanitizeSampleRate(sr: number): number {
    if (!Number.isFinite(sr)) return 48000;
    return Math.max(8000, Math.min(384000, sr));
  }

  private recomputeKWeightingFilters(): void {
    this.shelfCoeffs = computeRbjBiquadCoefficients(
      { enabled: true, type: "highshelf", frequency: 1681.974, gainDb: 4.0, q: 0.707 },
      this.sampleRate
    );
    this.hpCoeffs = computeRbjBiquadCoefficients(
      { enabled: true, type: "highpass", frequency: 38.135, gainDb: 0, q: 0.5 },
      this.sampleRate
    );
  }

  setSampleRate(sampleRate: number): void {
    const sr = this.sanitizeSampleRate(sampleRate);
    if (Math.abs(sr - this.sampleRate) > 1) {
      this.sampleRate = sr;
      this.bucketFrames = Math.max(1, Math.round(this.sampleRate * 0.1));
      this.recomputeKWeightingFilters();
      this.reset();
    }
  }

  getSampleRate(): number {
    return this.sampleRate;
  }

  reset(): void {
    this.framesInBucket = 0;
    this.bucketRawSumSq = 0;
    this.bucketKSumSq = 0;
    this.integratedPowerSum = 0;
    this.activeIntegratedSec = 0;
    this.peakBlockLufs = Number.NEGATIVE_INFINITY;
    this.upwardLocked = false;
    this.currentGainDb = 0;
    this.currentGainLinear = 1;
    this.estimatedLufs = UNTAGGED_TARGET_LUFS;
    this.shelfZ1 = 0;
    this.shelfZ2 = 0;
    this.hpZ1 = 0;
    this.hpZ2 = 0;
  }

  /**
   * Seed the normalizer from a cached per-track gain so replaying a track starts at the
   * settled gain from 0.0 s with upward gain already locked (zero song-change swell).
   */
  seedCachedGainDb(gainDb: number, estimatedLufs?: number): void {
    this.reset();
    const clamped = Number.isFinite(gainDb)
      ? Math.max(UNTAGGED_MIN_GAIN_DB, Math.min(UNTAGGED_MAX_GAIN_DB, gainDb))
      : 0;
    this.currentGainDb = clamped;
    this.currentGainLinear = Math.pow(10, clamped / 20);
    this.upwardLocked = true;
    if (typeof estimatedLufs === "number" && Number.isFinite(estimatedLufs)) {
      this.estimatedLufs = estimatedLufs;
    }
  }

  getCurrentGainDb(): number {
    return this.currentGainDb;
  }

  getCurrentGainLinear(): number {
    return this.currentGainLinear;
  }

  getEstimatedLufs(): number {
    return this.estimatedLufs;
  }

  getActiveIntegratedSec(): number {
    return this.activeIntegratedSec;
  }

  isUpwardLocked(): boolean {
    return this.upwardLocked;
  }

  private filterKWeightMono(x: number): number {
    const sc = this.shelfCoeffs;
    const sOut = sc.b0 * x + this.shelfZ1;
    this.shelfZ1 = sc.b1 * x - sc.a1 * sOut + this.shelfZ2;
    this.shelfZ2 = sc.b2 * x - sc.a2 * sOut;

    const hc = this.hpCoeffs;
    const hOut = hc.b0 * sOut + this.hpZ1;
    this.hpZ1 = hc.b1 * sOut - hc.a1 * hOut + this.hpZ2;
    this.hpZ2 = hc.b2 * sOut - hc.a2 * hOut;

    if (!Number.isFinite(hOut)) {
      this.shelfZ1 = 0;
      this.shelfZ2 = 0;
      this.hpZ1 = 0;
      this.hpZ2 = 0;
      return 0;
    }
    return hOut;
  }

  private advanceBlock(blockCount: number, blockDurationSec: number): void {
    const safeCount = Math.max(1, blockCount);
    const safeDur = Number.isFinite(blockDurationSec)
      ? Math.max(0.01, Math.min(1.0, blockDurationSec))
      : 0.1;
    const curRawMeanSq = Math.max(1e-18, this.bucketRawSumSq / safeCount);
    const curRawDb = 10 * Math.log10(curRawMeanSq);
    const curKMeanSq = Math.max(1e-18, this.bucketKSumSq / safeCount);
    const curKLufs = -0.691 + 10 * Math.log10(curKMeanSq);
    this.bucketRawSumSq = 0;
    this.bucketKSumSq = 0;

    // 1. Absolute gate: ignore digital silence, -60 dBFS noise floor, and < -40 LUFS passages.
    if (curRawDb <= UNTAGGED_SILENCE_GATE_RAW_DB || curKLufs < UNTAGGED_ABSOLUTE_GATE_LUFS) {
      return;
    }

    if (curKLufs > this.peakBlockLufs) {
      this.peakBlockLufs = curKLufs;
    }

    // 2. ITU-R BS.1770 relative gate: ignore blocks > 10 dB below the track's loudest block
    // so quiet verses/bridges NEVER pull the integrated track LUFS down or pump gain up.
    if (curKLufs < this.peakBlockLufs + UNTAGGED_RELATIVE_GATE_DB) {
      return;
    }

    this.integratedPowerSum += curKMeanSq * safeDur;
    this.activeIntegratedSec += safeDur;
    if (this.activeIntegratedSec >= UNTAGGED_UPWARD_LOCK_SEC) {
      this.upwardLocked = true;
    }

    const meanSq = Math.max(1e-12, this.integratedPowerSum / this.activeIntegratedSec);
    const lufs = -0.691 + 10 * Math.log10(meanSq);
    this.estimatedLufs = lufs;

    let targetDb = Math.max(
      UNTAGGED_MIN_GAIN_DB,
      Math.min(UNTAGGED_MAX_GAIN_DB, UNTAGGED_TARGET_LUFS - lufs)
    );
    if (this.upwardLocked && targetDb > this.currentGainDb) {
      targetDb = this.currentGainDb;
    }

    const maxDownStep = UNTAGGED_SLEW_DOWN_DB_PER_SEC * safeDur;
    const maxUpStep = this.upwardLocked ? 0 : UNTAGGED_SLEW_UP_DB_PER_SEC * safeDur;
    const delta = Math.max(-maxDownStep, Math.min(maxUpStep, targetDb - this.currentGainDb));
    this.currentGainDb = Math.max(
      UNTAGGED_MIN_GAIN_DB,
      Math.min(UNTAGGED_MAX_GAIN_DB, this.currentGainDb + delta)
    );
    this.currentGainLinear = Math.pow(10, this.currentGainDb / 20);
  }

  /**
   * Observes a Web Audio time-domain frame (mono or interleaved) spanning `durationSec`
   * and returns the updated slewed linear gain.
   */
  observeFrame(samples: Float32Array | number[], durationSec = 0.1): number {
    if (!samples || samples.length === 0) return this.currentGainLinear;
    let sumSq = 0;
    let rawSumSq = 0;
    let count = 0;
    for (let i = 0; i < samples.length; i++) {
      const s = Number.isFinite(samples[i]) ? samples[i] : 0;
      rawSumSq += s * s;
      const kWeighted = this.filterKWeightMono(s);
      sumSq += kWeighted * kWeighted;
      count += 1;
    }
    this.bucketRawSumSq += rawSumSq;
    this.bucketKSumSq += sumSq;
    this.advanceBlock(count, durationSec);
    return this.currentGainLinear;
  }

  /**
   * Processes interleaved stereo PCM samples in-place with K-weighted cumulative integrated LUFS gain
   * and 0.98 soft-knee tanh true-peak limiting.
   */
  processInterleavedStereo(samples: Float32Array): Float32Array {
    for (let i = 0; i + 1 < samples.length; i += 2) {
      const l = Number.isFinite(samples[i]) ? samples[i] : 0;
      const r = Number.isFinite(samples[i + 1]) ? samples[i + 1] : 0;
      const rawPower = 0.5 * (l * l + r * r);
      const mono = 0.5 * (l + r);
      const kWeighted = this.filterKWeightMono(mono);

      const power = kWeighted * kWeighted;
      this.bucketRawSumSq += rawPower;
      this.bucketKSumSq += power;
      this.framesInBucket += 1;

      if (this.framesInBucket >= this.bucketFrames) {
        const count = this.framesInBucket;
        this.framesInBucket = 0;
        this.advanceBlock(count, count / this.sampleRate);
      }

      samples[i] = softLimitTruePeak(l * this.currentGainLinear);
      samples[i + 1] = softLimitTruePeak(r * this.currentGainLinear);
    }
    return samples;
  }
}

export interface SmartCueInPlan {
  /** Phrase-aligned intro offset in seconds (0 for short/ambient tracks or when disabled). */
  cueInSec: number;
  /** BPM-matched entry tempo ratio (0.94..1.06) to keep groove locked across transitions. */
  stretchRatio: number;
  /** Perceived loudness delta (outgoing - incoming in dB) for level-matched entry. */
  loudnessDeltaDb: number;
  /** Linear gain multiplier applied on entry (0.78..1.28) to prevent volume drops/spikes. */
  loudnessMatchGain: number;
  /** 0..100 overall BPM + energy compatibility score. */
  compatibilityScore: number;
  /** Real Sweet Fades intro onset knee in seconds (when scanned in Gamify Full). */
  introOnsetSec?: number;
  /** Real Sweet Fades outro decay knee in seconds (when scanned in Gamify Full). */
  outroDecaySec?: number;
  /** True when the <0.35s cold-open guard forced cueInSec = 0. */
  coldOpenGuardTriggered?: boolean;
}

/**
 * Shared Smart Skipping & Smart Mixing cue-in planner:
 * Matches incoming track BPM & loudness to the outgoing track and calculates a
 * real Sweet Fades envelope offset (or bar-aligned fallback) so quiet intros
 * don't kill the energy while cold-open vocals (< 0.35s) are never clipped.
 */
export function computeSmartCueInPlan(
  outgoing: Track | null | undefined,
  incoming: Track | null | undefined,
  smartSkipEnabled = true,
  skippedWhileMixing = false,
  incomingEnvelope?: SweetFadeEnvelope | null
): SmartCueInPlan {
  const outEnergy = estimateTrackEnergy(outgoing);
  const inEnergy = estimateTrackEnergy(incoming);
  const outBpm = outgoing?.bpm && outgoing.bpm > 40 ? outgoing.bpm : undefined;
  const inBpm = incoming?.bpm && incoming.bpm > 40 ? incoming.bpm : undefined;

  let stretchRatio = 1.0;
  let bpmDiff = 6;
  if (outBpm && inBpm) {
    let raw = outBpm / inBpm;
    if (raw > 1.7) raw /= 2;
    else if (raw < 0.6) raw *= 2;
    stretchRatio = Math.max(0.94, Math.min(1.06, Math.round(raw * 1000) / 1000));
    bpmDiff = Math.abs(outBpm - inBpm);
  }

  // Loudness matching via ReplayGain dB when available, else energy proxy
  const outRg = finiteNumber(outgoing?.replayGainTrackDb);
  const inRg = finiteNumber(incoming?.replayGainTrackDb);
  const loudnessDeltaDb =
    outRg !== null && inRg !== null
      ? Math.max(-6, Math.min(6, Math.round((inRg - outRg) * 10) / 10))
      : Math.max(-3, Math.min(3, Math.round(((outEnergy - inEnergy) / 25) * 10) / 10));
  const loudnessMatchGain = Math.max(
    0.78,
    Math.min(1.28, Math.pow(10, loudnessDeltaDb / 20))
  );

  // Beat/bar-aligned intro cue-in: skip past quiet intros on non-ambient tracks >= 75s.
  // When skipping mid-mix, jump further into a louder energetic peak so there is zero silence gap.
  let cueInSec = 0;
  let coldOpenGuardTriggered = false;
  const dur = incoming?.durationSecs ?? 0;
  const combinedEnergy = (outEnergy + inEnergy) / 2;

  if (!IS_GAMIFY_LITE && incomingEnvelope && !skippedWhileMixing) {
    if (incomingEnvelope.introOnsetSec < SWEET_FADE_COLD_OPEN_GUARD_SEC) {
      // Cold-Open Guard: never clip immediate vocals/downbeats
      cueInSec = 0;
      coldOpenGuardTriggered = true;
    } else if (smartSkipEnabled) {
      const maxSafeEnvelopeCue = dur > 0 ? Math.min(SWEET_FADE_HEAD_SCAN_SEC, dur * 0.18) : SWEET_FADE_HEAD_SCAN_SEC;
      cueInSec = Math.round(Math.min(maxSafeEnvelopeCue, incomingEnvelope.introOnsetSec) * 100) / 100;
    }
  } else if (smartSkipEnabled && skippedWhileMixing && dur >= 60) {
    const effectiveBpm = inBpm ?? outBpm ?? 120;
    const barSecs = (60 / effectiveBpm) * 4;
    const peakTargetBars = combinedEnergy >= 60 ? 8 : 6;
    const rawPeak = Math.max(14, barSecs * peakTargetBars);
    const maxPeakCue = Math.min(24, dur * 0.24);
    cueInSec = Math.round(Math.min(maxPeakCue, rawPeak) * 10) / 10;
  } else if (smartSkipEnabled && dur >= 75 && (combinedEnergy >= 44 || (inBpm ?? 0) >= 100)) {
    const effectiveBpm = inBpm ?? outBpm ?? 120;
    const barSecs = (60 / effectiveBpm) * 4;
    // High-energy tracks cue 2 bars in (~4s); moderate/untagged tracks cue 1.5–2 bars in (~4–4.5s)
    const targetBars = combinedEnergy >= 65 ? 2.25 : 1.75;
    const maxSafeCue = Math.min(12, dur * 0.1);
    cueInSec = Math.round(Math.min(maxSafeCue, Math.max(3.0, barSecs * targetBars)) * 10) / 10;
  }

  const energyDiff = Math.abs(outEnergy - inEnergy);
  const compatibilityScore = Math.round(
    Math.max(40, Math.min(100, 100 - bpmDiff * 1.8 - energyDiff * 0.45))
  );

  return {
    cueInSec,
    stretchRatio,
    loudnessDeltaDb,
    loudnessMatchGain,
    compatibilityScore,
    ...(!IS_GAMIFY_LITE && incomingEnvelope
      ? {
          introOnsetSec: incomingEnvelope.introOnsetSec,
          outroDecaySec: incomingEnvelope.outroDecaySec,
          coldOpenGuardTriggered,
        }
      : {}),
  };
}

export interface ReplayGainResult {
  mode: ReplayGainMode;
  appliedDb: number;
  linearGain: number;
  peak: number | null;
  clippingPrevented: boolean;
  source: "track" | "album" | "none";
}

export type DspActivePath =
  | "native_rust_bit_perfect"
  | "native_rust_dsp"
  | "web_audio_dsp"
  | "direct_html_audio"
  | "demo_simulation"
  | "idle";
export type DspFallbackReason =
  | "ok"
  | "cors_fallback"
  | "ios_direct_audio"
  | "no_audio_context"
  | "demo_simulation"
  | "idle";

export interface IosEnvironmentOverride {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
  displayModeStandalone?: boolean;
}

/**
 * Pure helper detecting iPhone, iPad, iPod, and iPadOS desktop-mode devices.
 */
export function isIosDevice(override?: IosEnvironmentOverride): boolean {
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const ua = override?.userAgent ?? nav?.userAgent ?? "";
  const platform = override?.platform ?? nav?.platform ?? "";
  const maxTouchPoints = override?.maxTouchPoints ?? nav?.maxTouchPoints ?? 0;
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  // iPadOS 13+ desktop mode reports Macintosh/MacIntel with multi-touch support
  if ((platform === "MacIntel" || /Macintosh/i.test(ua)) && maxTouchPoints > 1) return true;
  return false;
}

/**
 * Pure helper detecting whether the app is running as an installed standalone PWA.
 */
export function isStandalonePwa(override?: IosEnvironmentOverride): boolean {
  if (override?.standalone === true || override?.displayModeStandalone === true) {
    return true;
  }
  const nav =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { standalone?: boolean })
      : undefined;
  if (override?.standalone !== undefined) {
    if (override.standalone) return true;
  } else if (nav?.standalone === true) {
    return true;
  }
  if (override?.displayModeStandalone !== undefined) {
    return override.displayModeStandalone;
  }
  if (typeof window !== "undefined") {
    try {
      if (window.matchMedia?.("(display-mode: standalone)").matches) return true;
    } catch {
      // ignore matchMedia errors
    }
  }
  return false;
}

/**
 * Pure helper detecting iOS Safari (iPhone/iPad/iPod + iPadOS desktop mode)
 * or an installed iOS standalone PWA, where Web Audio AudioContext suspends
 * on screen lock and direct `<audio>` playback keeps lock-screen audio alive.
 */
export function isIosPwaOrSafari(override?: IosEnvironmentOverride): boolean {
  if (!isIosDevice(override)) return false;
  if (isStandalonePwa(override)) return true;
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const ua = override?.userAgent ?? nav?.userAgent ?? "";
  return /Safari|AppleWebKit|CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
}

/**
 * Pure helper detecting iOS Safari running in a browser tab (NOT installed as a standalone PWA).
 */
export function isIosNonStandaloneSafari(override?: IosEnvironmentOverride): boolean {
  if (!isIosDevice(override) || isStandalonePwa(override)) return false;
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const ua = override?.userAgent ?? nav?.userAgent ?? "";
  return /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
}

export interface MediaSessionPositionParams {
  duration: number;
  position: number;
  playbackRate?: number;
}

/**
 * Builds a sanitized MediaPositionState payload safe for Safari/iOS WebKit
 * (duration must be finite > 0, position clamped within [0, duration], playbackRate > 0).
 */
export function buildMediaSessionPositionState(
  params: MediaSessionPositionParams
): MediaPositionState | null {
  if (!Number.isFinite(params.duration) || params.duration <= 0) return null;
  const rawPos = Number.isFinite(params.position) ? params.position : 0;
  const position = Math.max(0, Math.min(params.duration, rawPos));
  const rawRate = params.playbackRate;
  const playbackRate =
    typeof rawRate === "number" && Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1;
  return {
    duration: params.duration,
    playbackRate,
    position,
  };
}

/**
 * Safely calls `mediaSession.setPositionState` with clamped values.
 */
export function applyMediaSessionPositionState(
  params: MediaSessionPositionParams,
  mediaSession?: Pick<MediaSession, "setPositionState"> | null
): boolean {
  const target =
    mediaSession !== undefined
      ? mediaSession
      : typeof navigator !== "undefined" && "mediaSession" in navigator
        ? navigator.mediaSession
        : null;
  if (!target || typeof target.setPositionState !== "function") return false;
  const state = buildMediaSessionPositionState(params);
  if (!state) return false;
  try {
    target.setPositionState(state);
    return true;
  } catch {
    return false;
  }
}

export interface MediaSessionActionMap {
  play?: MediaSessionActionHandler;
  pause?: MediaSessionActionHandler;
  nexttrack?: MediaSessionActionHandler;
  previoustrack?: MediaSessionActionHandler;
  seekto?: MediaSessionActionHandler;
}

/**
 * Registers core MediaSession action handlers safely across browsers including iOS Safari.
 */
export function registerMediaSessionActionHandlers(
  handlers: MediaSessionActionMap,
  mediaSession?: Pick<MediaSession, "setActionHandler"> | null
): MediaSessionAction[] {
  const target =
    mediaSession !== undefined
      ? mediaSession
      : typeof navigator !== "undefined" && "mediaSession" in navigator
        ? navigator.mediaSession
        : null;
  if (!target || typeof target.setActionHandler !== "function") return [];
  const registered: MediaSessionAction[] = [];
  const actions: Array<keyof MediaSessionActionMap> = [
    "play",
    "pause",
    "nexttrack",
    "previoustrack",
    "seekto",
  ];
  for (const action of actions) {
    const handler = handlers[action];
    if (!handler) continue;
    try {
      target.setActionHandler(action, handler);
      registered.push(action);
    } catch {
      // ignore unsupported MediaSession actions
    }
  }
  return registered;
}

export interface DspTelemetrySnapshot {
  dspAvailable: boolean;
  activePath: DspActivePath;
  fallbackReason: DspFallbackReason;
  corsBlocked: boolean;
  audioContextState: AudioContextState | "unavailable";
  sampleRateHz: number | null;
  activeDeck: "A" | "B";
  isTransitioning: boolean;
  transitionMode: TransitionMode;
  autoMixDurationSec: number;
  playbackSpeed: number;
  eqEnabled: boolean;
  eqPreset: string;
  preampDb: number;
  replayGainMode: ReplayGainMode;
  replayGainAppliedDb: number;
  replayGainLinear: number;
  replayGainClippingPrevented: boolean;
  loudnessOffsetDb?: number;
  effectiveTargetLufs?: number;
  karaokeEnabled: boolean;
  vocalAttenuation: number;
  vocalPreset: VocalPreset;
  karaokeBypassed: boolean;
  signalChain: string[];
  nativeAudioAvailable?: boolean;
  nativeAudioEnabled?: boolean;
  bitPerfectEnabled?: boolean;
  exclusiveModeEnabled?: boolean;
  bitPerfectActive?: boolean;
  nativeCodec?: string | null;
  nativeDecoderBackend?: "symphonia" | "ffmpeg_fallback" | null;
  nativeSourceSampleRateHz?: number | null;
  nativeOutputDeviceName?: string | null;
}

export interface KaraokeEngineSettings {
  enabled: boolean;
  attenuation: number;
  preset: VocalPreset;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function finitePositive(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export function computeReplayGain(
  track: Track | null | undefined,
  mode: ReplayGainMode
): ReplayGainResult {
  if (!track || mode === "off") {
    return {
      mode,
      appliedDb: 0,
      linearGain: 1,
      peak: null,
      clippingPrevented: false,
      source: "none",
    };
  }

  const trackDb = finiteNumber(track.replayGainTrackDb);
  const albumDb = finiteNumber(track.replayGainAlbumDb);
  const trackPeak = finitePositive(track.replayGainTrackPeak);
  const albumPeak = finitePositive(track.replayGainAlbumPeak);

  let db: number | null = null;
  let peak: number | null = null;
  let source: "track" | "album" | "none" = "none";

  if (mode === "track") {
    if (trackDb !== null) {
      db = trackDb;
      source = "track";
    } else if (albumDb !== null) {
      db = albumDb;
      source = "album";
    }
    peak = trackPeak ?? albumPeak;
  } else {
    if (albumDb !== null) {
      db = albumDb;
      source = "album";
    } else if (trackDb !== null) {
      db = trackDb;
      source = "track";
    }
    peak = albumPeak ?? trackPeak;
  }

  if (db === null) {
    return {
      mode,
      appliedDb: 0,
      linearGain: 1,
      peak: null,
      clippingPrevented: false,
      source: "none",
    };
  }

  const clampedDb = Math.max(-24, Math.min(18, db));
  let linear = Math.pow(10, clampedDb / 20);
  let appliedDb = clampedDb;
  let clippingPrevented = false;

  if (peak !== null && peak > 0 && linear * peak > 1.0) {
    linear = 1.0 / peak;
    appliedDb = 20 * Math.log10(linear);
    clippingPrevented = true;
  } else if (peak === null && linear > 2.0) {
    linear = 2.0;
    appliedDb = 20 * Math.log10(linear);
    clippingPrevented = true;
  }

  if (!Number.isFinite(linear) || linear <= 0) {
    return {
      mode,
      appliedDb: 0,
      linearGain: 1,
      peak,
      clippingPrevented: false,
      source: "none",
    };
  }

  return {
    mode,
    appliedDb,
    linearGain: linear,
    peak,
    clippingPrevented,
    source,
  };
}

export function computeReplayGainLinear(
  track: Track | null | undefined,
  mode: ReplayGainMode
): number {
  return computeReplayGain(track, mode).linearGain;
}

export interface MeasuredTrackLoudness {
  integratedLufs: number;
  loudnessRangeLu: number;
  truePeakLinear: number;
  source?: "companion" | "probe" | "cache";
}

export interface MatchedDeckLoudnessResult {
  mode: ReplayGainMode;
  appliedDb: number;
  linearGain: number;
  targetLufs: number;
  perceivedLufs: number | null;
  effectiveLufs: number | null;
  peak: number | null;
  loudnessRangeLu: number | null;
  clippingPrevented: boolean;
  continuityClamped: boolean;
  source: "track_tag" | "album_tag" | "companion" | "probe" | "cache" | "cold_fallback" | "none";
}

/**
 * Fast client-side ITU-R BS.1770 K-weighted PCM loudness probe (integrated LUFS, LRA, true peak).
 * Used as an offline/Companion-less fallback during `preloadNext()` so quiet & loud untagged
 * tracks are accurately measured BEFORE frame 0 without blindly attenuating quiet songs.
 */
export function measurePcmLoudnessBs1770(
  pcmInterleaved: Float32Array,
  sampleRate: number,
  channels = 2
): { integratedLufs: number; loudnessRangeLu: number; truePeakLinear: number } | null {
  const sr = Number.isFinite(sampleRate) && sampleRate >= 8000 ? sampleRate : 48000;
  const ch = Math.max(1, Math.min(2, Math.floor(channels)));
  const totalFrames = Math.floor(pcmInterleaved.length / ch);
  if (totalFrames < Math.floor(sr * 0.2)) return null;

  // Stage 1: ITU-R BS.1770 pre-filter high-shelf (+4 dB @ 1681.97 Hz, Q = 0.707175)
  const shelfFc = Math.min(1681.974450955533, sr * 0.45);
  const shelfW0 = (2 * Math.PI * shelfFc) / sr;
  const shelfCos = Math.cos(shelfW0);
  const shelfSin = Math.sin(shelfW0);
  const shelfA = Math.pow(10, 4.0 / 40.0);
  const shelfAlpha = shelfSin / (2 * 0.7071752369554196);
  const shelfBeta = 2 * Math.sqrt(shelfA) * shelfAlpha;
  const sa0 = (shelfA + 1) - (shelfA - 1) * shelfCos + shelfBeta;
  const sb0 = (shelfA * ((shelfA + 1) + (shelfA - 1) * shelfCos + shelfBeta)) / sa0;
  const sb1 = (-2 * shelfA * ((shelfA - 1) + (shelfA + 1) * shelfCos)) / sa0;
  const sb2 = (shelfA * ((shelfA + 1) + (shelfA - 1) * shelfCos - shelfBeta)) / sa0;
  const sa1 = (2 * ((shelfA - 1) - (shelfA + 1) * shelfCos)) / sa0;
  const sa2 = ((shelfA + 1) - (shelfA - 1) * shelfCos - shelfBeta) / sa0;

  // Stage 2: RLB high-pass (38.135 Hz, Q = 0.500327)
  const hpW0 = (2 * Math.PI * 38.13547087602444) / sr;
  const hpCos = Math.cos(hpW0);
  const hpSin = Math.sin(hpW0);
  const hpAlpha = hpSin / (2 * 0.5003270373238773);
  const ha0 = 1 + hpAlpha;
  const hb0 = ((1 + hpCos) * 0.5) / ha0;
  const hb1 = -(1 + hpCos) / ha0;
  const hb2 = ((1 + hpCos) * 0.5) / ha0;
  const ha1 = (-2 * hpCos) / ha0;
  const ha2 = (1 - hpAlpha) / ha0;

  // 100 ms sub-blocks -> 400 ms sliding BS.1770 gating blocks (75% overlap)
  const hopFrames = Math.max(1, Math.round(sr * 0.1));
  const subEnergies: number[] = [];
  let truePeak = 0;

  let s1L = 0, s2L = 0, s1R = 0, s2R = 0;
  let h1L = 0, h2L = 0, h1R = 0, h2R = 0;
  let accEnergy = 0;
  let accFrames = 0;

  for (let f = 0; f < totalFrames; f++) {
    const rawL = pcmInterleaved[f * ch];
    const rawR = ch > 1 ? pcmInterleaved[f * ch + 1] : rawL;
    const l = Number.isFinite(rawL) ? rawL : 0;
    const r = Number.isFinite(rawR) ? rawR : 0;
    const absMax = Math.max(Math.abs(l), Math.abs(r));
    if (absMax > truePeak) truePeak = absMax;

    // Shelf L/R (Direct Form II Transposed)
    const yl1 = sb0 * l + s1L;
    s1L = sb1 * l - sa1 * yl1 + s2L;
    s2L = sb2 * l - sa2 * yl1;

    const yr1 = sb0 * r + s1R;
    s1R = sb1 * r - sa1 * yr1 + s2R;
    s2R = sb2 * r - sa2 * yr1;

    // RLB HP L/R
    const yl = hb0 * yl1 + h1L;
    h1L = hb1 * yl1 - ha1 * yl + h2L;
    h2L = hb2 * yl1 - ha2 * yl;

    const yr = hb0 * yr1 + h1R;
    h1R = hb1 * yr1 - ha1 * yr + h2R;
    h2R = hb2 * yr1 - ha2 * yr;

    // BS.1770 stereo sum of mean-square channels (channel weights G_L = G_R = 1.0)
    accEnergy += yl * yl + yr * yr;
    accFrames++;

    if (accFrames >= hopFrames) {
      subEnergies.push(accEnergy / accFrames);
      accEnergy = 0;
      accFrames = 0;
    }
  }
  if (accFrames > hopFrames * 0.4) {
    subEnergies.push(accEnergy / accFrames);
  }
  if (subEnergies.length === 0 || truePeak < 1e-5) return null;

  // Build 400 ms blocks (4 consecutive 100 ms sub-blocks)
  const blockEnergies: number[] = [];
  if (subEnergies.length < 4) {
    const mean = subEnergies.reduce((a, b) => a + b, 0) / subEnergies.length;
    if (mean > 1e-12) blockEnergies.push(mean);
  } else {
    for (let i = 0; i <= subEnergies.length - 4; i++) {
      const z = (subEnergies[i] + subEnergies[i + 1] + subEnergies[i + 2] + subEnergies[i + 3]) * 0.25;
      if (z > 1e-12) blockEnergies.push(z);
    }
  }

  // Absolute gate (-70 LUFS)
  const absGated = blockEnergies.filter((z) => -0.691 + 10 * Math.log10(z) > -70);
  if (absGated.length === 0) return null;

  const ungatedMean = absGated.reduce((a, b) => a + b, 0) / absGated.length;
  const relThresholdLufs = -0.691 + 10 * Math.log10(ungatedMean) - 10;
  const relGated = absGated.filter((z) => -0.691 + 10 * Math.log10(z) >= relThresholdLufs);
  const finalBlocks = relGated.length > 0 ? relGated : absGated;
  const finalMean = finalBlocks.reduce((a, b) => a + b, 0) / finalBlocks.length;
  const integratedLufs = -0.691 + 10 * Math.log10(Math.max(finalMean, 1e-12));
  if (!Number.isFinite(integratedLufs) || integratedLufs <= -70 || integratedLufs >= 10) {
    return null;
  }

  // Loudness Range (LRA): 95th - 10th percentile of blocks above (I - 20 LU)
  const lraCandidates = absGated
    .map((z) => -0.691 + 10 * Math.log10(z))
    .filter((lu) => lu >= integratedLufs - 20)
    .sort((a, b) => a - b);
  let loudnessRangeLu = 0;
  if (lraCandidates.length >= 4) {
    const p10 = lraCandidates[Math.floor(lraCandidates.length * 0.1)];
    const p95 = lraCandidates[Math.min(lraCandidates.length - 1, Math.floor(lraCandidates.length * 0.95))];
    loudnessRangeLu = Math.max(0, Math.min(30, p95 - p10));
  }

  return {
    integratedLufs: Math.round(integratedLufs * 100) / 100,
    loudnessRangeLu: Math.round(loudnessRangeLu * 100) / 100,
    truePeakLinear: Math.round(Math.min(4.0, Math.max(0.0001, truePeak)) * 10000) / 10000,
  };
}

export function measureAudioBufferLoudnessBs1770(
  buffer: AudioBuffer
): { integratedLufs: number; loudnessRangeLu: number; truePeakLinear: number } | null {
  if (!buffer || buffer.length === 0 || buffer.numberOfChannels === 0) return null;
  const sr = buffer.sampleRate || 48000;
  const ch = Math.min(2, buffer.numberOfChannels);
  const left = buffer.getChannelData(0);
  const right = ch > 1 ? buffer.getChannelData(1) : left;

  // Sample up to 3 representative body slices (total <= 30s) for sub-5ms probing on long tracks
  const maxFramesTotal = Math.min(buffer.length, Math.floor(sr * 30));
  const interleaved = new Float32Array(maxFramesTotal * 2);
  if (buffer.length <= maxFramesTotal) {
    for (let i = 0; i < buffer.length; i++) {
      interleaved[i * 2] = left[i];
      interleaved[i * 2 + 1] = right[i];
    }
  } else {
    const sliceLen = Math.floor(maxFramesTotal / 3);
    const starts = [
      Math.floor(buffer.length * 0.15),
      Math.floor(buffer.length * 0.45),
      Math.floor(buffer.length * 0.72),
    ];
    let outIdx = 0;
    for (const start of starts) {
      const end = Math.min(buffer.length, start + sliceLen);
      for (let i = start; i < end && outIdx + 1 < interleaved.length; i++) {
        interleaved[outIdx++] = left[i];
        interleaved[outIdx++] = right[i];
      }
    }
  }
  return measurePcmLoudnessBs1770(interleaved, sr, 2);
}

/**
 * Bidirectional `-16.0 LUFS` perceived loudness solver (`[-14.0 dB, +12.0 dB]`) with:
 * - LRA dynamic-contour term (`I + 0.25 * max(0, lra - 8)`)
 * - `+4.0 dB` transient limiter headroom (`maxLinear = 1.585 / peak`, caught by the `0.98` soft-knee tanh limiter)
 * - `±1.5 LU` song-to-song continuity anchor (`1.0 LU` max drift per track toward target)
 */
export function resolveMatchedDeckLoudness(
  track: Track | null | undefined,
  prevEffectiveLufs: number | null | undefined,
  mode: ReplayGainMode,
  eqSettings?: (Partial<EqSettings> & { loudnessOffsetDb?: number }) | null,
  measuredOverride?: Partial<MeasuredTrackLoudness> | null
): MatchedDeckLoudnessResult {
  const rawOffset = eqSettings?.loudnessOffsetDb;
  const offsetDb =
    typeof rawOffset === "number" && Number.isFinite(rawOffset)
      ? Math.max(-6, Math.min(6, rawOffset))
      : 0;
  const baseTargetLufs = MATCHED_LOUDNESS_TARGET_LUFS + offsetDb;

  if (!track || mode === "off") {
    return {
      mode,
      appliedDb: 0,
      linearGain: 1,
      targetLufs: baseTargetLufs,
      perceivedLufs: null,
      effectiveLufs: null,
      peak: null,
      loudnessRangeLu: null,
      clippingPrevented: false,
      continuityClamped: false,
      source: "none",
    };
  }

  const trackDb = finiteNumber(track.replayGainTrackDb);
  const albumDb = finiteNumber(track.replayGainAlbumDb);
  const trackPeak = finitePositive(track.replayGainTrackPeak);
  const albumPeak = finitePositive(track.replayGainAlbumPeak);

  let rgDb: number | null = null;
  let rgPeak: number | null = null;
  let tagSource: "track_tag" | "album_tag" | null = null;

  if (mode === "track") {
    if (trackDb !== null) {
      rgDb = trackDb;
      tagSource = "track_tag";
    } else if (albumDb !== null) {
      rgDb = albumDb;
      tagSource = "album_tag";
    }
    rgPeak = trackPeak ?? albumPeak;
  } else {
    if (albumDb !== null) {
      rgDb = albumDb;
      tagSource = "album_tag";
    } else if (trackDb !== null) {
      rgDb = trackDb;
      tagSource = "track_tag";
    }
    rgPeak = albumPeak ?? trackPeak;
  }

  const cached = track.id ? getCachedUntaggedTrackGain(track.id) : null;
  const overrideLufs =
    typeof measuredOverride?.integratedLufs === "number" &&
    Number.isFinite(measuredOverride.integratedLufs) &&
    measuredOverride.integratedLufs > -70 &&
    measuredOverride.integratedLufs < 10
      ? measuredOverride.integratedLufs
      : null;
  const cachedLufs =
    cached &&
    Number.isFinite(cached.estimatedLufs) &&
    cached.estimatedLufs > -70 &&
    cached.estimatedLufs < 10
      ? cached.estimatedLufs
      : null;

  let integratedLufs: number | null = null;
  let lra = 0;
  let peak: number | null = rgPeak;
  let source: MatchedDeckLoudnessResult["source"] = "none";

  if (rgDb !== null && tagSource !== null) {
    // Convert ReplayGain 2.0 (-18.0 LUFS ref) to unified integrated LUFS scale
    integratedLufs = -18.0 - rgDb;
    lra =
      finiteNumber(measuredOverride?.loudnessRangeLu) ??
      finiteNumber(cached?.loudnessRangeLu) ??
      0;
    peak =
      rgPeak ??
      finitePositive(measuredOverride?.truePeakLinear) ??
      finitePositive(cached?.truePeakLinear);
    source = tagSource;
  } else if (overrideLufs !== null) {
    integratedLufs = overrideLufs;
    lra = finiteNumber(measuredOverride?.loudnessRangeLu) ?? 0;
    peak = finitePositive(measuredOverride?.truePeakLinear);
    source = measuredOverride?.source ?? "companion";
  } else if (cachedLufs !== null) {
    integratedLufs = cachedLufs;
    lra = finiteNumber(cached?.loudnessRangeLu) ?? 0;
    peak = finitePositive(cached?.truePeakLinear);
    source = cached?.source === "companion" ? "companion" : cached?.source === "probe" ? "probe" : "cache";
  } else {
    // Cold fallback: neither tag, Companion, nor PCM pre-probe available yet -> gentle -3.0 dB trim
    const appliedDb = Math.max(
      MATCHED_LOUDNESS_MIN_GAIN_DB,
      Math.min(MATCHED_LOUDNESS_MAX_GAIN_DB, MATCHED_LOUDNESS_COLD_FALLBACK_DB + offsetDb)
    );
    return {
      mode,
      appliedDb,
      linearGain: Math.pow(10, appliedDb / 20),
      targetLufs: baseTargetLufs,
      perceivedLufs: null,
      effectiveLufs: null,
      peak: null,
      loudnessRangeLu: null,
      clippingPrevented: false,
      continuityClamped: false,
      source: "cold_fallback",
    };
  }

  const safeLra = Number.isFinite(lra) && lra > 0 ? lra : 0;
  const perceivedLufs = integratedLufs + 0.25 * Math.max(0, safeLra - 8);

  let desiredTargetLufs = baseTargetLufs;
  let continuityClamped = false;
  if (typeof prevEffectiveLufs === "number" && Number.isFinite(prevEffectiveLufs)) {
    const drift = baseTargetLufs - prevEffectiveLufs;
    const clampedDrift = Math.max(
      -MATCHED_LOUDNESS_ANCHOR_DRIFT_PER_TRACK_LU,
      Math.min(MATCHED_LOUDNESS_ANCHOR_DRIFT_PER_TRACK_LU, drift)
    );
    const anchored = prevEffectiveLufs + clampedDrift;
    desiredTargetLufs = Math.max(
      prevEffectiveLufs - MATCHED_LOUDNESS_CONTINUITY_MAX_JUMP_LU,
      Math.min(prevEffectiveLufs + MATCHED_LOUDNESS_CONTINUITY_MAX_JUMP_LU, anchored)
    );
    continuityClamped = Math.abs(desiredTargetLufs - baseTargetLufs) > 1e-4;
  }

  const desiredGainDb = desiredTargetLufs - perceivedLufs;
  let appliedDb = Math.max(
    MATCHED_LOUDNESS_MIN_GAIN_DB,
    Math.min(MATCHED_LOUDNESS_MAX_GAIN_DB, desiredGainDb)
  );
  let linearGain = Math.pow(10, appliedDb / 20);
  let clippingPrevented = false;

  if (peak !== null && peak > 0) {
    const transientHeadroomLinear = Math.pow(10, MATCHED_LOUDNESS_TRANSIENT_HEADROOM_DB / 20);
    const maxLinear = transientHeadroomLinear / peak;
    if (linearGain > maxLinear) {
      linearGain = maxLinear;
      appliedDb = Math.max(
        MATCHED_LOUDNESS_MIN_GAIN_DB,
        Math.min(MATCHED_LOUDNESS_MAX_GAIN_DB, 20 * Math.log10(Math.max(linearGain, 1e-6)))
      );
      linearGain = Math.pow(10, appliedDb / 20);
      clippingPrevented = true;
    }
  }

  const effectiveLufs = perceivedLufs + appliedDb;
  return {
    mode,
    appliedDb,
    linearGain,
    targetLufs: desiredTargetLufs,
    perceivedLufs,
    effectiveLufs,
    peak,
    loudnessRangeLu: safeLra > 0 ? safeLra : null,
    clippingPrevented,
    continuityClamped,
    source,
  };
}

export function computeAutoMixPlan(
  mode: TransitionMode,
  outgoingBpm?: number,
  incomingBpm?: number,
  baseDurationSec = 7
): {
  crossfadeSecs: number;
  stretchRatio: number;
  eqSweep: boolean;
  compatibilityScore: number;
} {
  const base = Number.isFinite(baseDurationSec)
    ? Math.max(1, Math.min(20, Math.round(baseDurationSec)))
    : 7;

  if (mode === "off" || mode === "gapless") {
    return { crossfadeSecs: 0, stretchRatio: 1.0, eqSweep: false, compatibilityScore: 100 };
  }
  if (mode === "smart_crossfade") {
    const smartSecs = base === 7 ? 4.5 : Math.max(1, Math.round(base * 0.65 * 10) / 10);
    return { crossfadeSecs: smartSecs, stretchRatio: 1.0, eqSweep: false, compatibilityScore: 85 };
  }

  let stretchRatio = 1.0;
  let bpmDiff = 6;
  if (outgoingBpm && incomingBpm && outgoingBpm > 40 && incomingBpm > 40) {
    let raw = outgoingBpm / incomingBpm;
    if (raw > 1.7) raw /= 2;
    else if (raw < 0.6) raw *= 2;
    stretchRatio = Math.max(0.94, Math.min(1.06, raw));
    bpmDiff = Math.abs(outgoingBpm - incomingBpm);
  }

  const crossfadeSecs =
    bpmDiff <= 4 ? Math.min(20, base + 2) : bpmDiff <= 10 ? base : Math.max(1, base - 2);
  const compatibilityScore = Math.round(Math.max(45, Math.min(100, 100 - bpmDiff * 2.5)));
  return { crossfadeSecs, stretchRatio, eqSweep: true, compatibilityScore };
}

function isNativeRustPlayableUrl(url: string | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim().toLowerCase();
  if (!trimmed) return false;
  // Native Rust daemon cannot open Chromium in-memory blob:/data: URLs — play those via Web Audio
  if (trimmed.startsWith("blob:") || trimmed.startsWith("data:")) return false;
  return true;
}

function getCrossOriginKey(url: string): string | null {
  if (!url || url.startsWith("blob:") || url.startsWith("data:")) return null;
  if (typeof window === "undefined") return null;
  try {
    const parsed = new URL(url, window.location.href);
    if (parsed.origin === window.location.origin) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export type EngineListener = (state: {
  currentTime: number;
  duration: number;
  isPlaying: boolean;
  isTransitioning: boolean;
  isPreparingTransition?: boolean;
  activeDeck: "A" | "B";
  autoMixStatus: AutoMixTelemetry | null;
  nextMyxerPreview?: MyxerPreviewBadge | null;
  dspSnapshot?: DspTelemetrySnapshot;
}) => void;

/**
 * Dual-Deck Web Audio Engine for Emify Web/PWA (mirrors crates/emify-audio).
 * - Deck A & B each have dedicated BiquadFilter (highpass/lowpass EQ sweep) + ReplayGain Gain nodes
 *   for Apple Music-style AutoMix beat-matched tempo-ramping & bass-clean crossfades.
 * - Followed by Mid/Side Karaoke Vocal Attenuation DSP, Master Preamp, and 10-Band Graphic Equalizer.
 * - Includes untainted HTMLAudioElement CORS fallback when streams lack Access-Control-Allow-Origin.
 */
/**
 * Compares two stream URLs for track identity while ignoring Navidrome/Subsonic's
 * rotating random salt (`s`) and token (`t`) auth parameters.
 * Guarantees we never mistake one track's buffered audio for another track!
 */
function isSameTrackStreamUrl(
  actualSrc: string | null | undefined,
  expectedUrl: string | null | undefined
): boolean {
  if (!actualSrc || !expectedUrl) return false;
  if (actualSrc === expectedUrl) return true;
  try {
    const base = typeof window !== "undefined" ? window.location.origin : "http://localhost";
    const a = new URL(actualSrc, base);
    const b = new URL(expectedUrl, base);
    a.searchParams.delete("s");
    a.searchParams.delete("t");
    b.searchParams.delete("s");
    b.searchParams.delete("t");
    a.searchParams.sort();
    b.searchParams.sort();
    return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}

export class DualDeckAudioEngine {
  private deckA: HTMLAudioElement;
  private deckB: HTMLAudioElement;
  private fallbackDeck: HTMLAudioElement | null = null;
  private mprisKeepaliveAudio: HTMLAudioElement | null = null;
  private lastMediaSessionPosSyncAt = 0;
  private lastMediaSessionState: MediaSessionPlaybackState = "none";
  private usingFallbackDeck = false;
  private corsBlockedOrigins = new Set<string>();

  private activeDeck: "A" | "B" = "A";
  private isPlaying = false;
  private wantsPlay = false;
  private isTransitioning = false;
  private standbyCorsFailed = false;
  private repeatMode: RepeatMode = "off";
  private transitionMode: TransitionMode = IS_GAMIFY_LITE ? "auto_mix" : "myxer";
  private autoMixDurationSec = 7;
  private playPauseFadeEnabled = true;
  private playPauseFadeMs = 320;
  private dynamicSkipEnabled = true;
  private dynamicSkipDurationSec = 1.6;
  private smartSkipEnabled = true;
  private seekMixEnabled = true;
  private seekMixTimer: number | null = null;
  private seekMixRestoreTimer: number | null = null;
  private seekMixCleanup: (() => void) | null = null;
  private seekMixActive = false;
  private seekOpId = 0;
  private seekCrossfadeTimer: number | null = null;
  private seekCrossfadeActive = false;
  private audioOutputDeviceId = "";
  private outputDeviceListeners = new Set<(deviceId: string) => void>();
  private sweetFadeCache = new Map<string, SweetFadeEnvelope>();
  private sweetFadeInFlight = new Set<string>();
  private untaggedNormalizer = new UntaggedLoudnessNormalizer(48000);
  private untaggedLoudnessGain: GainNode | null = null;
  private loudnessOffsetDb = loadSavedLoudnessOffsetDb();
  private lastEffectiveLufs: number | null = null;
  private deckEffectiveLufs: Record<"A" | "B", number | null> = { A: null, B: null };
  private loudnessProbeInFlight = new Set<string>();
  private measuredLoudnessMem = new Map<string, MeasuredTrackLoudness>();
  private companionLoudnessProvider:
    | (() => { companionBase: string; headers: Record<string, string> } | null)
    | null = null;
  private volume = 0.82;
  private playbackSpeed = 1.0;
  private currentTrack: Track | null = null;
  private nextTrack: Track | null = null;
  private deckATrack: Track | null = null;
  private deckBTrack: Track | null = null;
  private handedOffTrackId: string | null = null;
  private transitioningIntoTrackId: string | null = null;
  private pendingPreloadAfterTransition: Track | null = null;
  private autoMixStatus: AutoMixTelemetry | null = null;

  // Web Audio DSP Graph (lazy initialized on user gesture)
  private audioCtx: AudioContext | null = null;
  private deckAGain: GainNode | null = null;
  private deckBGain: GainNode | null = null;
  // Symmetric fixed-type HPF + LPF per deck (never mutate .type -> identical A->B & B->A response)
  private deckAHp: BiquadFilterNode | null = null;
  private deckALp: BiquadFilterNode | null = null;
  private deckBHp: BiquadFilterNode | null = null;
  private deckBLp: BiquadFilterNode | null = null;
  // Locked per-deck loudness gain (computed once per track load/standby probe; never mutated per crossfade tick)
  private deckLockedGain: Record<"A" | "B", number> = { A: 1.0, B: 1.0 };
  // Gamify Myxer (AutoMix v2): per-deck 3-band isolator EQ & shared tempo-synced Echo-Out bus
  private deckALow: BiquadFilterNode | null = null;
  private deckAMid: BiquadFilterNode | null = null;
  private deckAHigh: BiquadFilterNode | null = null;
  private deckBLow: BiquadFilterNode | null = null;
  private deckBMid: BiquadFilterNode | null = null;
  private deckBHigh: BiquadFilterNode | null = null;
  private deckAEchoSend: GainNode | null = null;
  private deckBEchoSend: GainNode | null = null;
  private echoFeedbackGain: GainNode | null = null;
  private myxerPreset: MyxerStylePreset = loadSavedMyxerPreset();
  private myxerTuning: MyxerTuning = loadSavedMyxerTuning();
  private gamifyMixPlusEnabled: boolean = isGamifyMixPlusEnabled();
  private shuffleEnabled = false;
  private nextMyxerPlan: MyxerTransitionPlan | null = null;
  private myxerProbeInFlight = new Set<string>();
  private myxerOutroBuffers = new Map<string, { buffer: AudioBuffer; offsetSec: number }>();
  private myxerLoopSource: AudioBufferSourceNode | null = null;
  private myxerLoopGain: GainNode | null = null;
  private myxerLiveTrackId: string | null = null;
  private myxerBodyRmsDb: number | null = null;
  private myxerBodyRmsSamples = 0;
  private myxerRampDownSinceMs: number | null = null;
  private myxerTimeDomainBuf: Float32Array<ArrayBuffer> | null = null;
  private postMixTempoTimer: number | null = null;
  private vocalStage: VocalAttenuationStage | null = null;
  private preampNode: GainNode | null = null;
  private eqNodes: BiquadFilterNode[] = [];
  private directLLGain: GainNode | null = null;
  private directRRGain: GainNode | null = null;
  private crossLRGain: GainNode | null = null;
  private crossRLGain: GainNode | null = null;
  private stereoPannerNode: StereoPannerNode | null = null;
  private analyserNode: AnalyserNode | null = null;
  private analyserBuffer: Uint8Array<ArrayBuffer> | null = null;
  private lastAcousticSampleAt = 0;
  private masterGain: GainNode | null = null;
  private playPauseFadeGain: GainNode | null = null;
  private playPauseFadeTimer: number | null = null;
  private fallbackFadeTimer: number | null = null;
  private deckAFade = 1.0;
  private deckBFade = 1.0;
  private dspStatus: { available: boolean; reason: DspFallbackReason } = {
    available: false,
    reason: "idle",
  };

  private eqSettings: EqSettings = {
    enabled: false,
    preset: "Flat",
    preampDb: 0,
    bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    replayGain: "track",
    playbackSpeed: 1.0,
  };

  private karaokeSettings: KaraokeEngineSettings = {
    enabled: false,
    attenuation: 0,
    preset: "original",
  };

  // Demo mode simulation timer when track has no streamUrl
  private demoTimer: number | null = null;
  private demoCurrentTime = 0;
  private fadeTimer: number | null = null;
  private deckPauseTimers: Record<"A" | "B", number | null> = { A: null, B: null };
  private playbackOpId = 0;

  private listeners = new Set<EngineListener>();
  private dspListeners = new Set<(snapshot: DspTelemetrySnapshot) => void>();
  private onTrackEndedCallback: (() => void) | null = null;

  // Native Rust (symphonia + cpal) playback controller (Desktop Electron & Tauri)
  private nativeAudio: NativeAudioController;
  private usingNativeRust = false;
  private trayAttachedNative = false;
  private nativePositionSec = 0;
  private nativeDurationSec = 0;
  private nativeLastState: NativeAudioStateSnapshot | null = null;

  private iosDirectOverride: boolean | undefined;

  constructor(options?: { iosDirectAudio?: boolean }) {
    this.iosDirectOverride = options?.iosDirectAudio;
    this.seekMixEnabled = loadSeekMixEnabled();
    this.deckA = new Audio();
    this.deckB = new Audio();
    if (!this.isIosDirectMode()) {
      this.deckA.crossOrigin = "anonymous";
      this.deckB.crossOrigin = "anonymous";
    } else {
      this.prepareElementForIosDirectAudio(this.deckA);
      this.prepareElementForIosDirectAudio(this.deckB);
    }
    this.deckA.preload = "auto";
    this.deckB.preload = "auto";

    this.attachDeckEvents(this.deckA, "A");
    this.attachDeckEvents(this.deckB, "B");
    this.installDefaultMediaSessionHandlers();

    this.nativeAudio = new NativeAudioController({
      onState: (snap) => {
        this.nativeLastState = snap;
        if (this.usingNativeRust) {
          this.isPlaying = snap.isPlaying;
          this.activeDeck = snap.activeDeck;
          this.isTransitioning = snap.isTransitioning;
          this.nativePositionSec = snap.positionSecs;
          if (snap.durationSecs > 0) {
            this.nativeDurationSec = snap.durationSecs;
          }
          this.emit();
        } else {
          this.emitDsp();
        }
      },
      onTrackEnded: () => {
        if (!this.usingNativeRust) return;
        if (this.repeatMode === "one" && this.currentTrack) {
          void this.nativeAudio.seek(0).then(() => this.nativeAudio.play());
          return;
        }
        if (this.trayAttachedNative && !this.shouldUseNativeAudio()) {
          this.trayAttachedNative = false;
          this.usingNativeRust = false;
          this.handedOffTrackId = null;
          this.nativeAudio.detachLiveTraySession();
        }
        this.isPlaying = false;
        this.emit();
        this.onTrackEndedCallback?.();
      },
      onTrackAdvanced: (_fromId, toId) => {
        if (!this.usingNativeRust) return;
        this.handedOffTrackId = toId;
        this.onTrackEndedCallback?.();
      },
      onError: (message) => {
        // If native Rust daemon fails asynchronously (e.g. Windows WASAPI / TLS / decode error),
        // seamlessly fall back to Web Audio instead of staying stuck/silent.
        if (this.usingNativeRust && this.currentTrack && this.wantsPlay) {
          console.warn("[Gamify] Native audio error, falling back to Web Audio:", message);
          this.usingNativeRust = false;
          const fallbackTrack = this.currentTrack;
          void this.nativeAudio.stop();
          void this.loadAndPlayWebAudioFallback(fallbackTrack, true);
        }
        this.emitDsp();
      },
    });
  }

  isNativeAudioAvailable(): boolean {
    return this.nativeAudio.isAvailable();
  }

  isNativeAudioEnabled(): boolean {
    return this.nativeAudio.isEnabled();
  }

  setNativeAudioEnabled(enabled: boolean): void {
    this.nativeAudio.setEnabled(enabled);
    if (!enabled && this.usingNativeRust) {
      this.usingNativeRust = false;
      this.isPlaying = false;
    }
    this.emitDsp();
  }

  isBitPerfectEnabled(): boolean {
    return this.nativeAudio.isBitPerfect();
  }

  async setBitPerfectEnabled(enabled: boolean): Promise<void> {
    await this.nativeAudio.setBitPerfect(enabled);
    this.emitDsp();
  }

  async setExclusiveModeEnabled(enabled: boolean): Promise<void> {
    await this.nativeAudio.setExclusiveMode(enabled);
    this.emitDsp();
  }

  private isIosDirectMode(): boolean {
    return this.iosDirectOverride !== undefined ? this.iosDirectOverride : isIosPwaOrSafari();
  }

  isUsingIosDirectAudio(): boolean {
    return this.isIosDirectMode() && !this.usingNativeRust;
  }

  private prepareElementForIosDirectAudio(el: HTMLAudioElement): void {
    try {
      el.removeAttribute("crossorigin");
      el.crossOrigin = null;
    } catch {
      // ignore
    }
    try {
      (el as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
      el.setAttribute("playsinline", "");
    } catch {
      // ignore
    }
  }

  private installDefaultMediaSessionHandlers(): void {
    registerMediaSessionActionHandlers({
      play: () => {
        if (!this.isPlaying) void this.togglePlay();
      },
      pause: () => {
        if (this.isPlaying) this.pause();
      },
      nexttrack: () => {
        this.onTrackEndedCallback?.();
      },
      previoustrack: () => {
        this.seek(0);
      },
      seekto: (details) => {
        if (typeof details.seekTime === "number" && Number.isFinite(details.seekTime)) {
          this.seek(details.seekTime);
        }
      },
    });
  }

  private ensureDspGraph() {
    if (this.isIosDirectMode()) return;
    if (this.audioCtx || typeof window === "undefined") return;
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) {
        this.dspStatus = { available: false, reason: "no_audio_context" };
        return;
      }
      const ctx = new AudioCtx();

      const sourceA = ctx.createMediaElementSource(this.deckA);
      const sourceB = ctx.createMediaElementSource(this.deckB);

      const gainA = ctx.createGain();
      const gainB = ctx.createGain();
      // Symmetric fixed-type HPF (idle 10 Hz) + LPF (idle 22 kHz) per deck.
      // Create deckAHp [0] and deckBLp [1] first to preserve mock.biquads[0..1] test ordering.
      const deckAHp = ctx.createBiquadFilter();
      deckAHp.type = "highpass";
      deckAHp.frequency.value = 10;
      deckAHp.Q.value = 0.707;
      const deckBLp = ctx.createBiquadFilter();
      deckBLp.type = "lowpass";
      deckBLp.frequency.value = 22000;
      deckBLp.Q.value = 0.707;

      const deckALp = ctx.createBiquadFilter();
      deckALp.type = "lowpass";
      deckALp.frequency.value = 22000;
      deckALp.Q.value = 0.707;
      const deckBHp = ctx.createBiquadFilter();
      deckBHp.type = "highpass";
      deckBHp.frequency.value = 10;
      deckBHp.Q.value = 0.707;

      const preamp = ctx.createGain();

      const filters = EQ_FREQUENCIES.map((freq, idx) => {
        const node = ctx.createBiquadFilter();
        node.type =
          idx === 0 ? "lowshelf" : idx === EQ_FREQUENCIES.length - 1 ? "highshelf" : "peaking";
        node.frequency.value = freq;
        node.Q.value = 1.4;
        node.gain.value = 0;
        return node;
      });

      const vocalStage = createVocalAttenuationStage(ctx, {
        enabled: this.karaokeSettings.enabled,
        amount: this.karaokeSettings.attenuation,
        preset: this.karaokeSettings.preset,
      });

      const makeIsoBand = (type: BiquadFilterType, freq: number, q = 0.9) => {
        const node = ctx.createBiquadFilter();
        node.type = type;
        node.frequency.value = freq;
        node.Q.value = q;
        node.gain.value = 0;
        return node;
      };
      const deckALow = makeIsoBand("lowshelf", 160, 0.707);
      const deckAMid = makeIsoBand("peaking", 1400, 0.9);
      const deckAHigh = makeIsoBand("highshelf", 4000, 0.707);
      const deckBLow = makeIsoBand("lowshelf", 160, 0.707);
      const deckBMid = makeIsoBand("peaking", 1400, 0.9);
      const deckBHigh = makeIsoBand("highshelf", 4000, 0.707);

      sourceA
        .connect(deckAHp)
        .connect(deckALp)
        .connect(deckALow)
        .connect(deckAMid)
        .connect(deckAHigh)
        .connect(gainA)
        .connect(vocalStage.input);
      sourceB
        .connect(deckBHp)
        .connect(deckBLp)
        .connect(deckBLow)
        .connect(deckBMid)
        .connect(deckBHigh)
        .connect(gainB)
        .connect(vocalStage.input);

      // Shared tempo-synced Echo-Out delay send for Gamify Myxer (silent when sends = 0)
      if (!IS_GAMIFY_LITE && typeof ctx.createDelay === "function") {
        const sendA = ctx.createGain();
        const sendB = ctx.createGain();
        sendA.gain.value = 0;
        sendB.gain.value = 0;
        const delay = ctx.createDelay(1.0);
        delay.delayTime.value = 0.25;
        const echoHp = ctx.createBiquadFilter();
        echoHp.type = "highpass";
        echoHp.frequency.value = 320;
        const fb = ctx.createGain();
        fb.gain.value = 0;
        const wet = ctx.createGain();
        wet.gain.value = 0.32;

        // Pre-fader send (tapped before deckAGain/deckBGain) so fading out dry deck
        // still feeds a lush, uninterrupted tempo-synced echo tail.
        deckAHigh.connect(sendA);
        deckBHigh.connect(sendB);
        sendA.connect(delay);
        sendB.connect(delay);
        delay.connect(echoHp);
        echoHp.connect(fb);
        fb.connect(delay);
        echoHp.connect(wet);
        wet.connect(vocalStage.input);

        this.deckAEchoSend = sendA;
        this.deckBEchoSend = sendB;
        this.echoFeedbackGain = fb;
      }

      this.deckAHp = deckAHp;
      this.deckALp = deckALp;
      this.deckBHp = deckBHp;
      this.deckBLp = deckBLp;
      this.deckALow = deckALow;
      this.deckAMid = deckAMid;
      this.deckAHigh = deckAHigh;
      this.deckBLow = deckBLow;
      this.deckBMid = deckBMid;
      this.deckBHigh = deckBHigh;

      vocalStage.output.connect(preamp);

      let prev: AudioNode = preamp;
      for (const f of filters) {
        prev.connect(f);
        prev = f;
      }

      // Audiophile Headphone Crossfeed + Mono Downmix + Stereo Balance stage
      if (
        typeof ctx.createChannelSplitter === "function" &&
        typeof ctx.createChannelMerger === "function"
      ) {
        const splitter = ctx.createChannelSplitter(2);
        const merger = ctx.createChannelMerger(2);
        const directLL = ctx.createGain();
        const directRR = ctx.createGain();
        const crossLR = ctx.createGain();
        const crossRL = ctx.createGain();
        const crossFilterL = ctx.createBiquadFilter();
        const crossFilterR = ctx.createBiquadFilter();
        crossFilterL.type = "lowpass";
        crossFilterL.frequency.value = 700;
        crossFilterR.type = "lowpass";
        crossFilterR.frequency.value = 700;

        directLL.gain.value = 1;
        directRR.gain.value = 1;
        crossLR.gain.value = 0;
        crossRL.gain.value = 0;

        prev.connect(splitter);
        splitter.connect(directLL, 0);
        splitter.connect(directRR, 1);
        splitter.connect(crossFilterL, 0);
        crossFilterL.connect(crossLR);
        splitter.connect(crossFilterR, 1);
        crossFilterR.connect(crossRL);

        directLL.connect(merger, 0, 0);
        crossRL.connect(merger, 0, 0);
        directRR.connect(merger, 0, 1);
        crossLR.connect(merger, 0, 1);

        this.directLLGain = directLL;
        this.directRRGain = directRR;
        this.crossLRGain = crossLR;
        this.crossRLGain = crossRL;
        prev = merger;
      }

      if (typeof ctx.createStereoPanner === "function") {
        const panner = ctx.createStereoPanner();
        panner.pan.value = 0;
        prev.connect(panner);
        prev = panner;
        this.stereoPannerNode = panner;
      }

      if (typeof ctx.createAnalyser === "function") {
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.82;
        prev.connect(analyser);
        prev = analyser;
        this.analyserNode = analyser;
        this.analyserBuffer = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      }

      if (!IS_GAMIFY_LITE) {
        const untaggedGain = ctx.createGain();
        untaggedGain.gain.value = 1.0;
        prev.connect(untaggedGain);
        prev = untaggedGain;
        this.untaggedLoudnessGain = untaggedGain;

        if (typeof ctx.createWaveShaper === "function") {
          // 0.5x (-6 dB) pre-scale into 2x-scaled soft-knee curve:
          // 100% bit-linear (1.000x) for |y| <= 0.98 with zero pumping,
          // and smooth asymptotic true-peak rounding up to +6 dB (2.0x) headroom.
          const limiterPreScale = ctx.createGain();
          limiterPreScale.gain.value = 0.5;
          const limiter = ctx.createWaveShaper();
          limiter.curve = buildSoftKneeLimiterCurve(8192, 2.0);
          limiter.oversample = "2x";
          prev.connect(limiterPreScale);
          limiterPreScale.connect(limiter);
          prev = limiter;
        }
      }

      const masterGain = ctx.createGain();
      masterGain.gain.value = this.getPerceptualGain();
      const playPauseFadeGain = ctx.createGain();
      playPauseFadeGain.gain.value = 1.0;

      prev.connect(masterGain);
      masterGain.connect(playPauseFadeGain);
      playPauseFadeGain.connect(ctx.destination);

      this.audioCtx = ctx;
      this.untaggedNormalizer.setSampleRate(ctx.sampleRate || 48000);
      this.deckAGain = gainA;
      this.deckBGain = gainB;
      this.vocalStage = vocalStage;
      this.preampNode = preamp;
      this.eqNodes = filters;
      this.masterGain = masterGain;
      this.playPauseFadeGain = playPauseFadeGain;
      this.dspStatus = { available: true, reason: "ok" };

      // Keep deck HTMLAudioElement volumes at unity when Web Audio masterGain is active
      // so volume changes happen in <5ms inside AudioContext without GStreamer buffer lag.
      if (!this.isTransitioning) {
        this.deckA.volume = 1;
        this.deckB.volume = 1;
      }

      this.applyEqToNodes();
      this.applyReplayGainToDecks();
      if (this.audioOutputDeviceId) {
        void this.applySinkIdToTargets(this.audioOutputDeviceId);
      }
    } catch {
      this.dspStatus = { available: false, reason: "no_audio_context" };
    }
  }

  private androidFftBuffer = new Uint8Array(32);

  setVisualizerActive(active: boolean): void {
    this.nativeAudio.setVisualizerActive(active);
  }

  private readAndroidVisualizerFft(): Uint8Array | null {
    if (typeof window === "undefined") return null;
    const bridge = (window as unknown as { GamifyAndroidSystem?: { getFftBins?: () => string } })
      .GamifyAndroidSystem;
    if (!bridge?.getFftBins) return null;
    try {
      const csv = bridge.getFftBins();
      if (!csv || typeof csv !== "string") return null;
      const parts = csv.split(",");
      if (parts.length < 4) return null;
      if (this.androidFftBuffer.length !== parts.length) {
        this.androidFftBuffer = new Uint8Array(parts.length);
      }
      let hasEnergy = false;
      for (let i = 0; i < parts.length; i++) {
        const val = Math.max(0, Math.min(255, Number(parts[i]) || 0));
        this.androidFftBuffer[i] = val;
        if (val > 2) hasEnergy = true;
      }
      return hasEnergy ? this.androidFftBuffer : null;
    } catch {
      return null;
    }
  }

  getFftSource(): "native_rust" | "android_visualizer" | "web_analyser" | "synthetic" {
    if ((this.nativeAudio.isSessionActive() || this.usingNativeRust) && this.nativeAudio.getLatestFft()) {
      return "native_rust";
    }
    if (this.readAndroidVisualizerFft()) {
      return "android_visualizer";
    }
    if (this.analyserNode && this.analyserBuffer && !this.usingFallbackDeck) {
      return "web_analyser";
    }
    return "synthetic";
  }

  getFrequencyData(): Uint8Array | null {
    // 1. Native Rust `emify-audio` real-time 32-band FFT spectrum
    if (this.nativeAudio.isSessionActive() || this.usingNativeRust) {
      const nativeFft = this.nativeAudio.getLatestFft();
      if (nativeFft) return nativeFft;
    }
    // 2. Android hardware Visualizer API attached to ExoPlayer's audioSessionId
    const androidFft = this.readAndroidVisualizerFft();
    if (androidFft) return androidFft;
    // 3. Web Audio AnalyserNode
    if (!this.analyserNode || !this.analyserBuffer) return null;
    this.analyserNode.getByteFrequencyData(this.analyserBuffer);
    return this.analyserBuffer;
  }

  private getOrCreateFallbackDeck(): HTMLAudioElement {
    if (this.fallbackDeck) return this.fallbackDeck;
    const fb = new Audio();
    fb.preload = "auto";

    fb.addEventListener("timeupdate", () => {
      if (!this.usingFallbackDeck) return;
      this.emit();
    });

    fb.addEventListener("ended", () => {
      if (!this.usingFallbackDeck || this.isTransitioning) return;
      this.onTrackEndedCallback?.();
    });

    this.fallbackDeck = fb;
    return fb;
  }

  getLoudnessOffsetDb(): number {
    return this.loudnessOffsetDb;
  }

  setLoudnessOffsetDb(db: number): void {
    const next = saveLoudnessOffsetDb(db);
    if (Math.abs(next - this.loudnessOffsetDb) < 1e-4) return;
    this.loudnessOffsetDb = next;
    this.applyReplayGainToDecks();
    this.emitDsp();
  }

  private resolveDeckGainForPlayback(
    track: Track | null | undefined,
    deck: "A" | "B",
    prevEffectiveLufs?: number | null
  ): { appliedDb: number; linearGain: number; clippingPrevented: boolean; effectiveLufs: number | null } {
    const mode = this.eqSettings.replayGain;
    if (!track || mode === "off") {
      this.deckEffectiveLufs[deck] = null;
      return { appliedDb: 0, linearGain: 1, clippingPrevented: false, effectiveLufs: null };
    }

    const rawRg = computeReplayGain(track, mode);
    if (IS_GAMIFY_LITE) {
      const eff = rawRg.source !== "none" ? -18.0 : null;
      this.deckEffectiveLufs[deck] = eff;
      return {
        appliedDb: rawRg.appliedDb,
        linearGain: rawRg.linearGain,
        clippingPrevented: rawRg.clippingPrevented,
        effectiveLufs: eff,
      };
    }

    const measured = track.id ? this.measuredLoudnessMem.get(track.id) ?? null : null;
    const resolved = resolveMatchedDeckLoudness(
      track,
      prevEffectiveLufs,
      mode,
      { ...this.eqSettings, loudnessOffsetDb: this.loudnessOffsetDb },
      measured
    );
    this.deckEffectiveLufs[deck] = resolved.effectiveLufs;
    return {
      appliedDb: resolved.appliedDb,
      linearGain: resolved.linearGain,
      clippingPrevented: resolved.clippingPrevented,
      effectiveLufs: resolved.effectiveLufs,
    };
  }

  private applyReplayGainToDecks(onlyStandby = false) {
    const activeDeck = this.activeDeck;
    const standbyDeck: "A" | "B" = activeDeck === "A" ? "B" : "A";
    const activeTrack = activeDeck === "A" ? this.deckATrack : this.deckBTrack;
    const standbyTrack = standbyDeck === "A" ? this.deckATrack : this.deckBTrack;

    const activeRes = this.resolveDeckGainForPlayback(
      activeTrack,
      activeDeck,
      this.lastEffectiveLufs
    );
    const standbyAnchor = activeRes.effectiveLufs ?? this.lastEffectiveLufs;
    const standbyRes = this.resolveDeckGainForPlayback(standbyTrack, standbyDeck, standbyAnchor);

    const rgA = activeDeck === "A" ? activeRes : standbyRes;
    const rgB = activeDeck === "B" ? activeRes : standbyRes;
    const updateA = !onlyStandby || activeDeck !== "A";
    const updateB = !onlyStandby || activeDeck !== "B";

    if (updateA) {
      this.deckLockedGain.A = rgA.linearGain;
    }
    if (updateB) {
      this.deckLockedGain.B = rgB.linearGain;
    }

    if (this.deckAGain && updateA) {
      const targetA = this.deckLockedGain.A * this.deckAFade;
      if (this.audioCtx && typeof this.deckAGain.gain.cancelScheduledValues === "function") {
        try {
          this.deckAGain.gain.cancelScheduledValues(this.audioCtx.currentTime);
        } catch {
          // ignore
        }
      }
      this.deckAGain.gain.value = targetA;
    }
    if (this.deckBGain && updateB) {
      const targetB = this.deckLockedGain.B * this.deckBFade;
      if (this.audioCtx && typeof this.deckBGain.gain.cancelScheduledValues === "function") {
        try {
          this.deckBGain.gain.cancelScheduledValues(this.audioCtx.currentTime);
        } catch {
          // ignore
        }
      }
      this.deckBGain.gain.value = targetB;
    }
    // Keep shared post-mix untaggedLoudnessGain fixed at unity 1.0 (zero mid-song/crossfade slewing)
    if (this.untaggedLoudnessGain) {
      this.untaggedLoudnessGain.gain.value = 1.0;
    }
    if (this.usingFallbackDeck && this.fallbackDeck) {
      const scaledVol = this.getPerceptualGain() * Math.min(1, activeRes.linearGain);
      this.fallbackDeck.volume = Math.max(0, Math.min(1, scaledVol));
    }
  }

  private getDeckFade(deck: "A" | "B"): number {
    return deck === "A" ? this.deckAFade : this.deckBFade;
  }

  private setAudioParamSmooth(
    param: AudioParam,
    target: number,
    timeConstantSec: number
  ): void {
    if (
      this.audioCtx &&
      this.audioCtx.state === "running" &&
      typeof param.setTargetAtTime === "function"
    ) {
      try {
        const now = this.audioCtx.currentTime;
        if (typeof param.cancelScheduledValues === "function") {
          param.cancelScheduledValues(now);
        }
        param.setTargetAtTime(target, now, timeConstantSec);
        return;
      } catch {
        // Fall through to raw .value assignment in mocked/non-AudioContext tests
      }
    }
    param.value = target;
  }

  private setFilterFrequencySmooth(
    filter: BiquadFilterNode,
    freqHz: number,
    immediate = false
  ): void {
    const safeFreq = Math.max(20, Math.min(20000, freqHz));
    if (immediate) {
      if (this.audioCtx && typeof filter.frequency.cancelScheduledValues === "function") {
        try {
          filter.frequency.cancelScheduledValues(this.audioCtx.currentTime);
        } catch {
          // ignore
        }
      }
      filter.frequency.value = safeFreq;
      return;
    }
    this.setAudioParamSmooth(filter.frequency, safeFreq, 0.015);
  }

  private silenceNonActiveDecks(keepDeck: "A" | "B" | "fallback" | "none"): void {
    if (keepDeck !== "A") {
      this.clearDeckPauseTimer("A");
      this.deckA.pause();
      try {
        this.deckA.volume = 0;
      } catch {
        // HTMLMediaElement.volume is read-only on iOS Safari
      }
      this.setDeckCrossfadeGain("A", 0);
    }
    if (keepDeck !== "B") {
      this.clearDeckPauseTimer("B");
      this.deckB.pause();
      try {
        this.deckB.volume = 0;
      } catch {
        // HTMLMediaElement.volume is read-only on iOS Safari
      }
      this.setDeckCrossfadeGain("B", 0);
    }
    if (keepDeck !== "fallback" && this.fallbackDeck) {
      this.fallbackDeck.pause();
      try {
        this.fallbackDeck.volume = 0;
      } catch {
        // ignore
      }
    }
  }

  private clearDeckPauseTimer(deck: "A" | "B"): void {
    const timer = this.deckPauseTimers[deck];
    if (timer !== null) {
      window.clearTimeout(timer);
      this.deckPauseTimers[deck] = null;
    }
  }

  private fadeOutAndPauseDeck(
    deck: "A" | "B",
    el: HTMLAudioElement,
    resetTime = false,
    onPaused?: () => void,
    forceMicroFade = false
  ): void {
    this.clearDeckPauseTimer(deck);
    const isAudible = forceMicroFade || (this.isPlaying && this.getDeckFade(deck) > 0.001);

    if (!isAudible || !this.audioCtx || this.audioCtx.state !== "running") {
      this.setDeckCrossfadeGain(deck, 0);
      el.pause();
      if (resetTime) {
        try {
          el.currentTime = 0;
        } catch {
          // ignore
        }
      }
      onPaused?.();
      return;
    }

    // Ramp outgoing deck gain smoothly to 0 (~18ms exponential decay, tau=0.006)
    // and wait 20ms before calling el.pause() so the DAC never sees a hard step-to-zero discontinuity.
    this.setDeckCrossfadeGain(deck, 0);
    const expectedSrc = el.src;
    this.deckPauseTimers[deck] = window.setTimeout(() => {
      this.deckPauseTimers[deck] = null;
      if (this.activeDeck !== deck && el.src === expectedSrc) {
        el.pause();
        if (resetTime) {
          try {
            el.currentTime = 0;
          } catch {
            // ignore
          }
        }
      }
      onPaused?.();
    }, 20);
  }

  private latchLastEffectiveLufs(eff: number | null | undefined): void {
    if (typeof eff !== "number" || !Number.isFinite(eff)) return;
    const target = MATCHED_LOUDNESS_TARGET_LUFS + this.loudnessOffsetDb;
    // Prevent a single quiet peak-capped outlier track from poisoning subsequent songs
    this.lastEffectiveLufs = Math.max(target - 1.5, Math.min(target + 1.5, eff));
  }

  private getDeckHp(deck: "A" | "B"): BiquadFilterNode | null {
    return deck === "A" ? this.deckAHp : this.deckBHp;
  }

  private getDeckLp(deck: "A" | "B"): BiquadFilterNode | null {
    return deck === "A" ? this.deckALp : this.deckBLp;
  }

  private assertDeckNeutral(deck: "A" | "B", allowAllpassWhenSilent = false): void {
    const cancelAndSet = (param: AudioParam | undefined | null, value: number) => {
      if (!param) return;
      if (this.audioCtx && typeof param.cancelScheduledValues === "function") {
        try {
          param.cancelScheduledValues(this.audioCtx.currentTime);
        } catch {
          // ignore
        }
      }
      param.value = value;
    };
    const hp = this.getDeckHp(deck);
    const lp = this.getDeckLp(deck);
    const silent = !this.isPlaying || this.getDeckFade(deck) <= 0.001;
    if (hp) {
      if (allowAllpassWhenSilent && silent) {
        hp.type = "allpass";
        cancelAndSet(hp.frequency, 20000);
      } else {
        if (hp.type !== "highpass" && silent) hp.type = "highpass";
        cancelAndSet(hp.frequency, 10);
      }
    }
    if (lp) {
      if (allowAllpassWhenSilent && silent) {
        lp.type = "allpass";
        cancelAndSet(lp.frequency, 20000);
      } else {
        if (lp.type !== "lowpass" && silent) lp.type = "lowpass";
        cancelAndSet(lp.frequency, 22000);
      }
    }
    cancelAndSet((deck === "A" ? this.deckALow : this.deckBLow)?.gain, 0);
    cancelAndSet((deck === "A" ? this.deckAMid : this.deckBMid)?.gain, 0);
    cancelAndSet((deck === "A" ? this.deckAHigh : this.deckBHigh)?.gain, 0);
    cancelAndSet((deck === "A" ? this.deckAEchoSend : this.deckBEchoSend)?.gain, 0);
  }

  private setDeckCrossfadeGain(deck: "A" | "B", fade: number) {
    const clamped = Math.max(0, Math.min(1, fade));
    if (deck === "A") {
      this.deckAFade = clamped;
      if (this.deckAGain) {
        // Use locked per-deck loudness gain — never re-resolve or mutate LUFS mid-crossfade
        this.setAudioParamSmooth(this.deckAGain.gain, this.deckLockedGain.A * clamped, 0.006);
      }
    } else {
      this.deckBFade = clamped;
      if (this.deckBGain) {
        this.setAudioParamSmooth(this.deckBGain.gain, this.deckLockedGain.B * clamped, 0.006);
      }
    }
  }

  private resetDeckFilters(allowAllpassWhenSilent = false) {
    this.assertDeckNeutral("A", allowAllpassWhenSilent);
    this.assertDeckNeutral("B", allowAllpassWhenSilent);
    this.deckAFade = 1.0;
    this.deckBFade = 1.0;
    this.applyReplayGainToDecks();
  }

  /**
   * Maps linear UI slider [0..1] to a perceptual (logarithmic-like) audio gain curve
   * matching Spotify / Feishin / PipeWire (50% slider ≈ -13.2 dB instead of -6 dB).
   */
  private getPerceptualGain(vol = this.volume): number {
    if (!Number.isFinite(vol) || vol <= 0) return 0;
    const clamped = Math.max(0, Math.min(1, vol));
    return Math.pow(clamped, 2.2);
  }

  private getDeckNominalVolume(): number {
    return this.masterGain && !this.usingFallbackDeck ? 1.0 : this.getPerceptualGain();
  }

  private clearPlayPauseFade() {
    if (this.playPauseFadeTimer !== null) {
      window.clearTimeout(this.playPauseFadeTimer);
      this.playPauseFadeTimer = null;
    }
    if (this.fallbackFadeTimer !== null) {
      window.clearInterval(this.fallbackFadeTimer);
      this.fallbackFadeTimer = null;
    }
  }

  private clearSeekMixTimers(restoreNominal = false) {
    this.seekOpId++;
    if (this.seekMixTimer !== null) {
      window.clearTimeout(this.seekMixTimer);
      this.seekMixTimer = null;
    }
    if (this.seekMixRestoreTimer !== null) {
      window.clearTimeout(this.seekMixRestoreTimer);
      this.seekMixRestoreTimer = null;
    }
    if (this.seekCrossfadeTimer !== null) {
      window.clearInterval(this.seekCrossfadeTimer);
      this.seekCrossfadeTimer = null;
    }
    if (this.seekMixCleanup) {
      const cleanup = this.seekMixCleanup;
      this.seekMixCleanup = null;
      cleanup();
    }
    if (this.seekCrossfadeActive) {
      this.seekCrossfadeActive = false;
      if (!this.usingFallbackDeck) {
        const activeDeckId = this.activeDeck;
        const standbyDeckId: "A" | "B" = activeDeckId === "A" ? "B" : "A";
        const standby = this.getStandbyElement();
        this.fadeOutAndPauseDeck(standbyDeckId, standby, false);
        this.setDeckCrossfadeGain(activeDeckId, 1.0);
        this.getActiveDeckElement().volume = this.getDeckNominalVolume();
      }
    }
    if (restoreNominal && this.seekMixActive) {
      this.seekMixActive = false;
      const activeDeckId = this.activeDeck;
      const gainNode = activeDeckId === "A" ? this.deckAGain : this.deckBGain;
      if (gainNode) {
        const rg = this.resolveDeckGainForPlayback(
          activeDeckId === "A" ? this.deckATrack : this.deckBTrack,
          activeDeckId,
          this.lastEffectiveLufs
        );
        const nominalGain = rg.linearGain * (this.getDeckFade(activeDeckId) || 1.0);
        this.setAudioParamSmooth(gainNode.gain, nominalGain, 0.028);
      }
    } else {
      this.seekMixActive = false;
    }
  }

  private currentFadeMultiplier = 1.0;

  private setFadeGainImmediate(value: number) {
    const clamped = Math.max(0, Math.min(1, value));
    this.currentFadeMultiplier = clamped;
    if (this.playPauseFadeGain) {
      const param = this.playPauseFadeGain.gain;
      if (this.audioCtx && typeof param.cancelScheduledValues === "function") {
        try {
          const now = this.audioCtx.currentTime;
          param.cancelScheduledValues(now);
          if (typeof param.setValueAtTime === "function") {
            param.setValueAtTime(clamped, now);
          }
        } catch {
          // ignore mock/unsupported AudioParam methods
        }
      }
      param.value = clamped;
    }
  }

  private rampFadeGain(
    target: number,
    durationMs: number,
    onDone?: () => void
  ) {
    this.clearPlayPauseFade();
    const clampedTarget = Math.max(0, Math.min(1, target));
    const startVal = this.currentFadeMultiplier;
    if (durationMs <= 0 || Math.abs(clampedTarget - startVal) < 1e-3) {
      this.setFadeGainImmediate(clampedTarget);
      onDone?.();
      return;
    }

    // Prefer sample-accurate Web Audio linearRampToValueAtTime (zero step clicks/pops)
    // anchored with setValueAtTime(startVal, now) so it works across Chromium, Firefox, and WebKit.
    const param = this.playPauseFadeGain?.gain;
    if (
      param &&
      this.audioCtx &&
      this.audioCtx.state === "running" &&
      typeof param.setValueAtTime === "function" &&
      typeof param.linearRampToValueAtTime === "function"
    ) {
      try {
        const now = this.audioCtx.currentTime;
        const durSec = durationMs / 1000;
        if (typeof param.cancelScheduledValues === "function") {
          param.cancelScheduledValues(now);
        }
        param.setValueAtTime(startVal, now);
        param.linearRampToValueAtTime(clampedTarget, now + durSec);
        this.currentFadeMultiplier = clampedTarget;
        if (onDone) {
          // Wait an extra 25ms after reaching 0 so the audio output buffer drains cleanly before pause()
          this.playPauseFadeTimer = window.setTimeout(() => {
            this.playPauseFadeTimer = null;
            onDone();
          }, durationMs + 25);
        }
        return;
      } catch {
        // fall through to timer ramp
      }
    }

    const steps = Math.max(8, Math.round(durationMs / 16));
    const stepMs = Math.max(12, Math.round(durationMs / steps));
    let s = 0;
    this.fallbackFadeTimer = window.setInterval(() => {
      s++;
      const t = Math.min(1, s / steps);
      const eased = 0.5 - 0.5 * Math.cos(t * Math.PI);
      const nextVal = startVal + (clampedTarget - startVal) * eased;
      this.setFadeGainImmediate(nextVal);
      if (s >= steps) {
        this.clearPlayPauseFade();
        this.setFadeGainImmediate(clampedTarget);
        if (onDone) {
          this.playPauseFadeTimer = window.setTimeout(() => {
            this.playPauseFadeTimer = null;
            onDone();
          }, 25);
        }
      }
    }, stepMs);
  }

  private cancelActiveTransition(resetStandbyTime = false): boolean {
    this.clearFadeTimer();
    this.clearPostMixTempoTimer();
    this.resetMyxerDspState();
    this.standbyCorsFailed = false;
    const hadTransition =
      this.isTransitioning ||
      this.autoMixStatus !== null ||
      this.transitioningIntoTrackId !== null;
    if (!hadTransition) return false;

    this.isTransitioning = false;
    this.transitioningIntoTrackId = null;
    this.autoMixStatus = null;

    if (!this.usingFallbackDeck) {
      const activeDeckId: "A" | "B" = this.activeDeck;
      const active = this.getActiveDeckElement();
      const standby = this.getStandbyElement();
      this.setElementPlaybackRate(standby, this.playbackSpeed);
      this.silenceNonActiveDecks(activeDeckId);
      if (resetStandbyTime) {
        try {
          standby.currentTime = 0;
        } catch {
          // ignore
        }
      }
      if (this.currentTrack?.streamUrl) {
        active.volume = this.getDeckNominalVolume();
        this.setElementPlaybackRate(active, this.playbackSpeed);
        this.setDeckCrossfadeGain(activeDeckId, 1.0);
        this.assertDeckNeutral("A");
        this.assertDeckNeutral("B");
      }
    } else {
      this.silenceNonActiveDecks("fallback");
    }
    return true;
  }

  /**
   * Only writes `playbackRate` when the value actually changed.
   * On WebKitGTK/GStreamer (Linux Tauri/Flatpak) and Safari, assigning `playbackRate`
   * triggers a flushing pipeline seek (GST_SEEK_FLAG_FLUSH) that causes an audible
   * micro-skip even when the rate is unchanged or stepped incrementally.
   */
  private setElementPlaybackRate(el: HTMLAudioElement, rate: number) {
    const safeRate =
      typeof rate === "number" && Number.isFinite(rate) && rate > 0
        ? Math.max(0.25, Math.min(4, rate))
        : 1.0;
    try {
      if (Math.abs(el.defaultPlaybackRate - safeRate) > 1e-4) {
        el.defaultPlaybackRate = safeRate;
      }
    } catch {
      // Ignore in environments where defaultPlaybackRate is read-only
    }
    try {
      const pitchEl = el as HTMLAudioElement & {
        preservesPitch?: boolean;
        webkitPreservesPitch?: boolean;
        mozPreservesPitch?: boolean;
      };
      if ("preservesPitch" in pitchEl && pitchEl.preservesPitch !== true) {
        pitchEl.preservesPitch = true;
      }
      if ("webkitPreservesPitch" in pitchEl && pitchEl.webkitPreservesPitch !== true) {
        pitchEl.webkitPreservesPitch = true;
      }
    } catch {
      // ignore
    }
    if (Math.abs(el.playbackRate - safeRate) > 1e-4) {
      el.playbackRate = safeRate;
    }
  }

  private applyEqToNodes() {
    if (!this.preampNode || this.eqNodes.length === 0) return;
    const active = this.eqSettings.enabled;
    const safePreamp = Number.isFinite(this.eqSettings.preampDb)
      ? Math.max(-24, Math.min(24, this.eqSettings.preampDb))
      : 0;
    const preampGain = active ? Math.pow(10, safePreamp / 20) : 1.0;
    this.preampNode.gain.value = preampGain;

    const isParametric =
      this.eqSettings.mode === "parametric" &&
      Array.isArray(this.eqSettings.parametricBands) &&
      this.eqSettings.parametricBands.length > 0;

    if (isParametric) {
      const pBands = this.eqSettings.parametricBands!;
      const sr =
        this.audioCtx && Number.isFinite(this.audioCtx.sampleRate) && this.audioCtx.sampleRate > 0
          ? Math.max(8000, this.audioCtx.sampleRate)
          : 48000;
      const maxNyquistFreq = Math.max(20, sr * 0.49);
      this.eqNodes.forEach((node, idx) => {
        const pb = pBands[idx];
        if (active && pb && pb.enabled) {
          const filterType: ParametricFilterType = normalizeWebAudioBiquadType(pb.type);
          const isGainlessFilter =
            filterType === "highpass" || filterType === "lowpass" || filterType === "notch";
          const safeFreq = Number.isFinite(pb.frequency)
            ? Math.max(20, Math.min(maxNyquistFreq, pb.frequency))
            : 1000;
          const safeQ = Number.isFinite(pb.q) ? Math.max(0.05, Math.min(18, pb.q)) : 0.707;
          const safeGain = Number.isFinite(pb.gainDb)
            ? Math.max(-24, Math.min(24, pb.gainDb))
            : 0;
          node.type = filterType as BiquadFilterType;
          node.frequency.value = safeFreq;
          node.Q.value = safeQ;
          node.gain.value = isGainlessFilter ? 0 : safeGain;
        } else {
          node.type = "peaking";
          node.gain.value = 0;
        }
      });
    } else {
      this.eqNodes.forEach((node, idx) => {
        node.type =
          idx === 0 ? "lowshelf" : idx === EQ_FREQUENCIES.length - 1 ? "highshelf" : "peaking";
        node.frequency.value = EQ_FREQUENCIES[idx];
        node.Q.value = 1.4;
        const bandVal = this.eqSettings.bands[idx];
        node.gain.value =
          active && typeof bandVal === "number" && Number.isFinite(bandVal)
            ? Math.max(-24, Math.min(24, bandVal))
            : 0;
      });
    }

    // Apply Mono Downmix / Headphone Crossfeed matrix
    if (this.directLLGain && this.directRRGain && this.crossLRGain && this.crossRLGain) {
      if (this.eqSettings.monoDownmix) {
        this.directLLGain.gain.value = 0.5;
        this.directRRGain.gain.value = 0.5;
        this.crossLRGain.gain.value = 0.5;
        this.crossRLGain.gain.value = 0.5;
      } else {
        const cf = Math.max(0, Math.min(1, Number(this.eqSettings.crossfeed) || 0));
        this.directLLGain.gain.value = 1 - cf * 0.18;
        this.directRRGain.gain.value = 1 - cf * 0.18;
        this.crossLRGain.gain.value = cf * 0.35;
        this.crossRLGain.gain.value = cf * 0.35;
      }
    }

    // Apply Stereo Balance (-1..+1)
    if (this.stereoPannerNode) {
      const bal = Math.max(-1, Math.min(1, Number(this.eqSettings.stereoBalance) || 0));
      this.stereoPannerNode.pan.value = bal;
    }
  }

  applyEqSettings(settings: EqSettings) {
    if (!settings || typeof settings !== "object") return;

    const fallbackSpeed =
      typeof this.playbackSpeed === "number" &&
      Number.isFinite(this.playbackSpeed) &&
      this.playbackSpeed > 0
        ? Math.max(0.25, Math.min(4, this.playbackSpeed))
        : 1.0;
    const safeSpeed =
      typeof settings.playbackSpeed === "number" &&
      Number.isFinite(settings.playbackSpeed) &&
      settings.playbackSpeed > 0
        ? Math.max(0.25, Math.min(4, settings.playbackSpeed))
        : fallbackSpeed;

    const fallbackPreampDb =
      typeof this.eqSettings.preampDb === "number" && Number.isFinite(this.eqSettings.preampDb)
        ? Math.max(-24, Math.min(24, this.eqSettings.preampDb))
        : 0;
    const safePreampDb =
      typeof settings.preampDb === "number" && Number.isFinite(settings.preampDb)
        ? Math.max(-24, Math.min(24, settings.preampDb))
        : fallbackPreampDb;

    const safeBands = EQ_FREQUENCIES.map((_, idx) => {
      const candidate = Array.isArray(settings.bands) ? settings.bands[idx] : undefined;
      if (typeof candidate === "number" && Number.isFinite(candidate)) {
        return Math.max(-24, Math.min(24, candidate));
      }
      const prev = Array.isArray(this.eqSettings.bands) ? this.eqSettings.bands[idx] : undefined;
      return typeof prev === "number" && Number.isFinite(prev) ? Math.max(-24, Math.min(24, prev)) : 0;
    });

    const safeReplayGain: ReplayGainMode =
      settings.replayGain === "off" ||
      settings.replayGain === "track" ||
      settings.replayGain === "album"
        ? settings.replayGain
        : this.eqSettings.replayGain;

    const safeCrossfeed =
      typeof settings.crossfeed === "number" && Number.isFinite(settings.crossfeed)
        ? Math.max(0, Math.min(1, settings.crossfeed))
        : (this.eqSettings.crossfeed ?? 0);
    const safeBalance =
      typeof settings.stereoBalance === "number" && Number.isFinite(settings.stereoBalance)
        ? Math.max(-1, Math.min(1, settings.stereoBalance))
        : (this.eqSettings.stereoBalance ?? 0);
    const safeMono =
      typeof settings.monoDownmix === "boolean"
        ? settings.monoDownmix
        : Boolean(this.eqSettings.monoDownmix);
    const safeMode: "graphic" | "parametric" =
      settings.mode === "parametric" || settings.mode === "graphic"
        ? settings.mode
        : (this.eqSettings.mode ?? "graphic");
    const safeParametricBands = Array.isArray(settings.parametricBands)
      ? settings.parametricBands.slice(0, 10)
      : this.eqSettings.parametricBands;

    this.eqSettings = {
      enabled: Boolean(settings.enabled),
      preset:
        typeof settings.preset === "string" && settings.preset.length > 0
          ? settings.preset
          : this.eqSettings.preset,
      preampDb: safePreampDb,
      bands: safeBands,
      replayGain: safeReplayGain,
      playbackSpeed: safeSpeed,
      mode: safeMode,
      parametricBands: safeParametricBands,
      crossfeed: safeCrossfeed,
      stereoBalance: safeBalance,
      monoDownmix: safeMono,
    };
    this.playbackSpeed = safeSpeed;
    this.setElementPlaybackRate(this.deckA, this.playbackSpeed);
    this.setElementPlaybackRate(this.deckB, this.playbackSpeed);
    if (this.fallbackDeck) {
      this.setElementPlaybackRate(this.fallbackDeck, this.playbackSpeed);
    }
    this.applyEqToNodes();
    this.applyReplayGainToDecks();
    this.syncUntaggedLoudnessState();
    this.syncNativeEqSettings();
    this.nativeAudio.setSpeed(this.playbackSpeed);
    if (!IS_GAMIFY_LITE) {
      syncBoundOutputDspForEq(this.eqSettings);
    }
    if (isAndroidTauriRuntime()) {
      this.syncAndroidDsp(this.currentTrack);
    }
    this.emitDsp();
  }

  /**
   * Sends full 6-filter Parametric EQ (`peaking | lowshelf | highshelf | highpass | lowpass | notch`),
   * 10-band Graphic EQ, Preamp, Crossfeed, Stereo Balance, Mono Downmix, and ReplayGain to Native Rust (`emify-audio`).
   */
  private syncNativeEqSettings(): void {
    if (!this.nativeAudio.isAvailable()) return;
    const api = getNativeBridge().audioEngine;
    if (!api) return;

    const pBands = Array.isArray(this.eqSettings.parametricBands)
      ? this.eqSettings.parametricBands.slice(0, 16).map((b, idx) => ({
          id: typeof b?.id === "string" && b.id.length > 0 ? b.id : `p-${idx + 1}`,
          enabled: Boolean(b?.enabled),
          type: normalizeWebAudioBiquadType(b?.type),
          frequency:
            typeof b?.frequency === "number" && Number.isFinite(b.frequency)
              ? Math.max(20, Math.min(20000, b.frequency))
              : 1000,
          gainDb:
            typeof b?.gainDb === "number" && Number.isFinite(b.gainDb)
              ? Math.max(-24, Math.min(24, b.gainDb))
              : 0,
          q:
            typeof b?.q === "number" && Number.isFinite(b.q)
              ? Math.max(0.05, Math.min(18, b.q))
              : 0.707,
        }))
      : [];

    if (api.setEq) {
      const payload = {
        enabled: Boolean(this.eqSettings.enabled),
        preampDb: Number.isFinite(this.eqSettings.preampDb)
          ? Math.max(-24, Math.min(24, this.eqSettings.preampDb))
          : 0,
        bands: EQ_FREQUENCIES.map((_, idx) => {
          const v = this.eqSettings.bands[idx];
          return typeof v === "number" && Number.isFinite(v) ? Math.max(-24, Math.min(24, v)) : 0;
        }),
        preset:
          typeof this.eqSettings.preset === "string" && this.eqSettings.preset.trim().length > 0
            ? this.eqSettings.preset
            : "Flat",
        mode: this.eqSettings.mode === "parametric" ? ("parametric" as const) : ("graphic" as const),
        parametricBands: pBands,
        crossfeed:
          typeof this.eqSettings.crossfeed === "number" && Number.isFinite(this.eqSettings.crossfeed)
            ? Math.max(0, Math.min(1, this.eqSettings.crossfeed))
            : 0,
        stereoBalance:
          typeof this.eqSettings.stereoBalance === "number" &&
          Number.isFinite(this.eqSettings.stereoBalance)
            ? Math.max(-1, Math.min(1, this.eqSettings.stereoBalance))
            : 0,
        monoDownmix: Boolean(this.eqSettings.monoDownmix),
      };
      void api.setEq(payload as Parameters<NonNullable<typeof api.setEq>>[0]).catch(() => {});
    }
    if (api.setReplayGainMode) {
      void api.setReplayGainMode(this.eqSettings.replayGain).catch(() => {});
    }
  }

  syncAndroidDsp(track: Track | null) {
    if (!isAndroidTauriRuntime()) return;
    const rg = computeReplayGain(track, this.eqSettings.replayGain);
    sendAutoDsp({
      ...this.eqSettings,
      replayGainDb: rg.appliedDb,
      replayGainPeak: rg.peak ?? 0,
    });
  }

  setKaraokeSettings(patch: {
    enabled?: boolean;
    attenuation?: number;
    preset?: VocalPreset;
  }) {
    let nextAttenuation = this.karaokeSettings.attenuation;
    let nextPreset = this.karaokeSettings.preset;
    let nextEnabled = this.karaokeSettings.enabled;

    if (patch.attenuation !== undefined && Number.isFinite(patch.attenuation)) {
      nextAttenuation = clampVocalAmount(patch.attenuation);
      nextPreset = patch.preset ?? presetFromVocalAmount(nextAttenuation);
    } else if (patch.preset !== undefined) {
      nextPreset = patch.preset;
      nextAttenuation = amountFromVocalPreset(patch.preset);
    }

    if (patch.enabled !== undefined) {
      nextEnabled = Boolean(patch.enabled);
    }

    this.karaokeSettings = {
      enabled: nextEnabled,
      attenuation: nextAttenuation,
      preset: nextPreset,
    };

    this.vocalStage?.update({
      enabled: nextEnabled,
      amount: nextAttenuation,
      preset: nextPreset,
    });
    this.nativeAudio.setKaraoke(nextEnabled, nextAttenuation);
    this.emitDsp();
  }

  setAutoMixDurationSec(sec: number) {
    if (typeof sec !== "number" || !Number.isFinite(sec)) return;
    this.autoMixDurationSec = Math.max(1, Math.min(20, Math.round(sec)));
    this.nativeAudio.setTransition(
      this.transitionMode === "myxer" ? "auto_mix" : this.transitionMode,
      this.autoMixDurationSec
    );
    this.refreshNextMyxerPlan();
    this.emitDsp();
  }

  getDspSnapshot(): DspTelemetrySnapshot {
    const activeTrack =
      this.currentTrack ?? (this.activeDeck === "A" ? this.deckATrack : this.deckBTrack);
    const activeRg = this.resolveDeckGainForPlayback(
      activeTrack,
      this.activeDeck,
      this.lastEffectiveLufs
    );
    const vocalState = this.vocalStage?.getState();
    const karaokeBypassed = vocalState
      ? vocalState.bypassed
      : !this.karaokeSettings.enabled || this.karaokeSettings.attenuation <= 0.005;

    let activePath: DspActivePath = "idle";
    let fallbackReason: DspFallbackReason = "idle";
    let dspAvailable = this.dspStatus.available;
    let corsBlocked = false;

    const nativeSnap = this.nativeLastState;
    const nativeAvailable = this.nativeAudio.isAvailable();
    const nativeEnabled = this.nativeAudio.isEnabled();
    const bitPerfectEnabled = this.nativeAudio.isBitPerfect();

    if (!this.currentTrack) {
      activePath = "idle";
      fallbackReason = "idle";
    } else if (!this.currentTrack.streamUrl) {
      activePath = "demo_simulation";
      fallbackReason = "demo_simulation";
      dspAvailable = false;
    } else if (this.usingNativeRust) {
      activePath = bitPerfectEnabled ? "native_rust_bit_perfect" : "native_rust_dsp";
      fallbackReason = "ok";
      dspAvailable = true;
    } else if (this.usingFallbackDeck) {
      activePath = "direct_html_audio";
      fallbackReason = "cors_fallback";
      dspAvailable = false;
      corsBlocked = true;
    } else if (this.isIosDirectMode()) {
      activePath = "direct_html_audio";
      fallbackReason = "ios_direct_audio";
      dspAvailable = false;
    } else if (this.audioCtx && this.dspStatus.available) {
      activePath = "web_audio_dsp";
      fallbackReason = "ok";
      dspAvailable = true;
    } else {
      activePath = "direct_html_audio";
      fallbackReason = "no_audio_context";
      dspAvailable = false;
    }

    const signalChain: string[] =
      activePath === "native_rust_bit_perfect" || activePath === "native_rust_dsp"
        ? nativeSnap?.signalChain?.length
          ? nativeSnap.signalChain
          : [
              `Symphonia/Native (${nativeSnap?.codec ?? "PCM"})`,
              bitPerfectEnabled ? "Bit-Perfect Direct DAC" : "Rust DSP -> cpal DAC",
            ]
        : activePath === "web_audio_dsp"
        ? [
            `Deck ${this.activeDeck}`,
            "AutoMix Filter",
            `ReplayGain (${activeRg.appliedDb >= 0 ? "+" : ""}${activeRg.appliedDb.toFixed(1)} dB)`,
            karaokeBypassed
              ? "Vocal DSP (Bypassed)"
              : `Vocal DSP (${Math.round(this.karaokeSettings.attenuation * 100)}%)`,
            `Preamp (${this.eqSettings.enabled ? `${this.eqSettings.preampDb.toFixed(1)} dB` : "0.0 dB"})`,
            `10-Band GEQ (${this.eqSettings.enabled ? this.eqSettings.preset : "Bypassed"})`,
            "AudioDestination",
          ]
        : activePath === "direct_html_audio"
          ? fallbackReason === "ios_direct_audio"
            ? [
                "Direct HTMLAudioElement (iOS Lock-Screen Mode)",
                "Gapless Dual-Deck Pre-Buffer",
                `Volume ReplayGain (${activeRg.appliedDb.toFixed(1)} dB)`,
              ]
            : [
                corsBlocked
                  ? "Untainted HTMLAudioElement (CORS Fallback)"
                  : "Direct HTMLAudioElement",
                `Volume ReplayGain (${activeRg.appliedDb.toFixed(1)} dB)`,
              ]
          : activePath === "demo_simulation"
            ? ["Demo Timer Simulation"]
            : ["Idle"];

    return {
      dspAvailable,
      activePath,
      fallbackReason,
      corsBlocked,
      audioContextState: this.usingNativeRust
        ? "running"
        : this.audioCtx
          ? this.audioCtx.state
          : "unavailable",
      sampleRateHz: this.usingNativeRust
        ? (nativeSnap?.outputSampleRate ?? 48000)
        : (this.audioCtx?.sampleRate ?? null),
      activeDeck: this.activeDeck,
      isTransitioning: this.isTransitioning,
      transitionMode: this.transitionMode,
      autoMixDurationSec: this.autoMixDurationSec,
      playbackSpeed: this.playbackSpeed,
      eqEnabled: this.eqSettings.enabled,
      eqPreset: this.eqSettings.preset,
      preampDb: this.eqSettings.preampDb,
      replayGainMode: this.eqSettings.replayGain,
      replayGainAppliedDb: activeRg.appliedDb,
      replayGainLinear: activeRg.linearGain,
      replayGainClippingPrevented: activeRg.clippingPrevented,
      loudnessOffsetDb: this.loudnessOffsetDb,
      effectiveTargetLufs: MATCHED_LOUDNESS_TARGET_LUFS + this.loudnessOffsetDb,
      karaokeEnabled: this.karaokeSettings.enabled,
      vocalAttenuation: this.karaokeSettings.attenuation,
      vocalPreset: this.karaokeSettings.preset,
      karaokeBypassed,
      signalChain,
      nativeAudioAvailable: nativeAvailable,
      nativeAudioEnabled: nativeEnabled,
      bitPerfectEnabled,
      exclusiveModeEnabled: this.nativeAudio.isExclusiveMode(),
      bitPerfectActive: Boolean(nativeSnap?.bitPerfectActive),
      nativeCodec: nativeSnap?.codec ?? null,
      nativeDecoderBackend: nativeSnap?.decoderBackend ?? null,
      nativeSourceSampleRateHz: nativeSnap?.sourceSampleRate ?? null,
      nativeOutputDeviceName: nativeSnap?.outputDeviceName ?? null,
    };
  }

  private attachDeckEvents(deck: HTMLAudioElement, id: "A" | "B") {
    deck.addEventListener("timeupdate", () => {
      if (this.activeDeck !== id || this.usingFallbackDeck) return;
      this.tickUntaggedLoudnessFallback();
      this.checkTransitionTrigger(deck);
      this.emit();
    });

    deck.addEventListener("ended", () => {
      if (this.activeDeck !== id || this.usingFallbackDeck) return;
      if (this.isTransitioning) return;

      // True Gapless handoff: promote the already-preloaded standby deck immediately
      // with zero src reload delay when in gapless mode or iOS direct `<audio>` mode.
      const iosDirect = this.isIosDirectMode();
      const myxerGaplessAlbum =
        this.transitionMode === "myxer" && this.nextMyxerPlan?.move === "gapless_album";
      if (
        (this.transitionMode === "gapless" || myxerGaplessAlbum || iosDirect) &&
        this.repeatMode !== "one" &&
        this.nextTrack?.streamUrl
      ) {
        const standby = this.getStandbyElement();
        const incomingId: "A" | "B" = this.activeDeck === "A" ? "B" : "A";
        const corsOrigin = getCrossOriginKey(this.nextTrack.streamUrl);
        const matchesSrc =
          isSameTrackStreamUrl(standby.src, this.nextTrack.streamUrl) ||
          isSameTrackStreamUrl(standby.getAttribute("src"), this.nextTrack.streamUrl);
        if (
          matchesSrc &&
          (iosDirect || !(corsOrigin && this.corsBlockedOrigins.has(corsOrigin)))
        ) {
          const handedOff = this.nextTrack;
          this.activeDeck = incomingId;
          this.currentTrack = handedOff;
          this.nextTrack = null;
          this.handedOffTrackId = handedOff.id;
          this.setActiveDeckTrack(handedOff);
          this.syncUntaggedLoudnessState(true);
          this.silenceNonActiveDecks(incomingId);
          this.setDeckCrossfadeGain(incomingId, 1.0);
          this.resetDeckFilters();
          standby.currentTime = 0;
          standby.volume = this.getDeckNominalVolume();
          this.setElementPlaybackRate(standby, this.playbackSpeed);
          Promise.resolve(standby.play()).catch(() => {});
          this.updateMediaSession(handedOff);
          this.emit();
          this.onTrackEndedCallback?.();
          return;
        }
      }

      this.onTrackEndedCallback?.();
    });

    deck.addEventListener("error", () => {
      if (this.usingFallbackDeck) return;
      const errCode = deck.error?.code;
      const isCorsOrSourceFailure =
        errCode === 4 || errCode === 2 || (deck.error == null && deck.crossOrigin === "anonymous");

      if (this.activeDeck !== id) {
        if (!isCorsOrSourceFailure) return;
        const standbyTrack = id === "A" ? this.deckATrack : this.deckBTrack;
        if (!standbyTrack?.streamUrl) return;
        const corsOrigin = getCrossOriginKey(standbyTrack.streamUrl);
        if (!corsOrigin) return;
        this.corsBlockedOrigins.add(corsOrigin);
        if (this.isTransitioning) {
          this.standbyCorsFailed = true;
          const active = this.getActiveDeckElement();
          active.volume = this.getDeckNominalVolume();
          this.assertDeckNeutral(this.activeDeck);
        }
        return;
      }

      if (!this.currentTrack?.streamUrl) {
        if (errCode !== 1) {
          this.wantsPlay = false;
          this.isPlaying = false;
          deck.pause();
          this.emit();
        }
        return;
      }
      const corsOrigin = getCrossOriginKey(this.currentTrack.streamUrl);
      if (!corsOrigin || !isCorsOrSourceFailure || this.isIosDirectMode()) {
        if (errCode !== 1) {
          this.wantsPlay = false;
          this.isPlaying = false;
          deck.pause();
          this.emit();
        }
        return;
      }
      this.corsBlockedOrigins.add(corsOrigin);
      const opId = ++this.playbackOpId;
      void this.playViaFallbackDeck(
        this.currentTrack,
        opId,
        this.wantsPlay || this.isPlaying,
        Number.isFinite(deck.currentTime) ? deck.currentTime : 0
      );
    });
  }

  private async playViaFallbackDeck(
    track: Track,
    opId: number,
    autoPlay: boolean,
    resumeTime = 0
  ) {
    if (!track.streamUrl || opId !== this.playbackOpId) return;

    this.clearFadeTimer();
    this.isTransitioning = false;
    this.standbyCorsFailed = false;
    this.autoMixStatus = null;
    this.silenceNonActiveDecks("fallback");
    this.usingFallbackDeck = true;

    const fb = this.getOrCreateFallbackDeck();
    fb.src = track.streamUrl;
    this.setElementPlaybackRate(fb, this.playbackSpeed);
    fb.currentTime = Math.max(0, resumeTime);

    const rg = computeReplayGain(track, this.eqSettings.replayGain);
    fb.volume = Math.max(0, Math.min(1, this.getPerceptualGain() * Math.min(1, rg.linearGain)));

    if (autoPlay) {
      try {
        await fb.play();
        if (opId !== this.playbackOpId) {
          if (
            !this.wantsPlay ||
            !this.currentTrack?.streamUrl ||
            fb !== this.getActiveElement()
          ) {
            fb.pause();
          }
          return;
        }
        this.isPlaying = true;
      } catch {
        if (opId !== this.playbackOpId) return;
        this.isPlaying = false;
        this.wantsPlay = false;
      }
    } else {
      this.isPlaying = false;
    }

    if (opId !== this.playbackOpId) return;
    this.updateMediaSession(track);
    this.emit();
  }

  private getActiveElement(): HTMLAudioElement {
    if (this.usingFallbackDeck && this.fallbackDeck) {
      return this.fallbackDeck;
    }
    return this.activeDeck === "A" ? this.deckA : this.deckB;
  }

  private getActiveDeckElement(): HTMLAudioElement {
    return this.activeDeck === "A" ? this.deckA : this.deckB;
  }

  private getStandbyElement(): HTMLAudioElement {
    return this.activeDeck === "A" ? this.deckB : this.deckA;
  }

  private setActiveDeckTrack(track: Track | null) {
    if (this.activeDeck === "A") {
      this.deckATrack = track;
    } else {
      this.deckBTrack = track;
    }
  }

  private setStandbyDeckTrack(track: Track | null) {
    if (this.activeDeck === "A") {
      this.deckBTrack = track;
    } else {
      this.deckATrack = track;
    }
  }

  subscribe(listener: EngineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeDsp(listener: (snapshot: DspTelemetrySnapshot) => void): () => void {
    this.dspListeners.add(listener);
    return () => this.dspListeners.delete(listener);
  }

  isHandedOffTrack(trackId: string): boolean {
    return Boolean(trackId && this.handedOffTrackId === trackId);
  }

  setOnTrackEnded(cb: () => void) {
    this.onTrackEndedCallback = cb;
  }

  private shouldUseNativeAudio(): boolean {
    if (!this.nativeAudio.isActive()) return false;
    // Never hijack Myxer v3 into Native Rust audio unless user explicitly enabled
    // Bit-Perfect or Exclusive DAC mode.
    if (
      this.transitionMode === "myxer" &&
      !this.nativeAudio.isBitPerfect() &&
      !this.nativeAudio.isExclusiveMode()
    ) {
      return false;
    }
    return true;
  }

  setTransitionMode(mode: TransitionMode) {
    const resolved: TransitionMode = IS_GAMIFY_LITE && mode === "myxer" ? "auto_mix" : mode;
    this.transitionMode = resolved;
    if (
      resolved !== "myxer" ||
      this.nativeAudio.isBitPerfect() ||
      this.nativeAudio.isExclusiveMode()
    ) {
      this.nativeAudio.setTransition(
        resolved === "myxer" ? "auto_mix" : resolved,
        this.autoMixDurationSec
      );
    }
    this.refreshNextMyxerPlan();
    this.emit();
  }

  getMyxerPreset(): MyxerStylePreset {
    return this.myxerPreset;
  }

  setMyxerPreset(preset: MyxerStylePreset) {
    this.myxerPreset = preset;
    saveMyxerPreset(preset);
    this.refreshNextMyxerPlan();
    this.emit();
  }

  getMyxerTuning(): MyxerTuning {
    return { ...this.myxerTuning };
  }

  setMyxerTuning(patch: Partial<MyxerTuning>): MyxerTuning {
    this.myxerTuning = sanitizeMyxerTuning({ ...this.myxerTuning, ...patch });
    saveMyxerTuning(this.myxerTuning);
    this.refreshNextMyxerPlan();
    this.emit();
    return { ...this.myxerTuning };
  }

  getGamifyMixPlusEnabled(): boolean {
    return this.gamifyMixPlusEnabled;
  }

  setGamifyMixPlusEnabled(enabled: boolean) {
    const resolved = IS_GAMIFY_LITE ? false : Boolean(enabled);
    if (this.gamifyMixPlusEnabled === resolved) return;
    this.gamifyMixPlusEnabled = resolved;
    if (this.transitionMode === "myxer") {
      this.refreshNextMyxerPlan();
      this.emit();
    }
  }

  setShuffleEnabled(shuffle: boolean) {
    const next = Boolean(shuffle);
    if (this.shuffleEnabled === next) return;
    this.shuffleEnabled = next;
    this.refreshNextMyxerPlan();
    this.emit();
  }

  getNextMyxerPreview(): MyxerPreviewBadge | null {
    if (IS_GAMIFY_LITE || this.transitionMode !== "myxer" || !this.nextMyxerPlan) {
      return null;
    }
    return {
      move: this.nextMyxerPlan.move,
      preset: this.nextMyxerPlan.preset,
      label: this.nextMyxerPlan.label,
      bpmDeltaPct: this.nextMyxerPlan.bpmDeltaPct,
      incomingTrackId: this.nextTrack?.id,
    };
  }

  private clearPostMixTempoTimer() {
    if (this.postMixTempoTimer !== null) {
      window.clearInterval(this.postMixTempoTimer);
      this.postMixTempoTimer = null;
    }
  }

  private stopMyxerLoopOut() {
    if (this.myxerLoopSource) {
      try {
        this.myxerLoopSource.stop();
        this.myxerLoopSource.disconnect();
      } catch {
        // ignore
      }
      this.myxerLoopSource = null;
    }
    if (this.myxerLoopGain) {
      try {
        this.myxerLoopGain.disconnect();
      } catch {
        // ignore
      }
      this.myxerLoopGain = null;
    }
  }

  private setDeckIsoBands(deck: "A" | "B", lowDb: number, midDb: number, highDb: number, tc = 0.02) {
    const low = deck === "A" ? this.deckALow : this.deckBLow;
    const mid = deck === "A" ? this.deckAMid : this.deckBMid;
    const high = deck === "A" ? this.deckAHigh : this.deckBHigh;
    if (low) this.setAudioParamSmooth(low.gain, lowDb, tc);
    if (mid) this.setAudioParamSmooth(mid.gain, midDb, tc);
    if (high) this.setAudioParamSmooth(high.gain, highDb, tc);
  }

  private resetMyxerDspState() {
    const zeroNode = (node: AudioParam | undefined | null) => {
      if (!node) return;
      if (this.audioCtx && typeof node.cancelScheduledValues === "function") {
        try {
          node.cancelScheduledValues(this.audioCtx.currentTime);
        } catch {
          // ignore
        }
      }
      node.value = 0;
    };
    zeroNode(this.deckALow?.gain);
    zeroNode(this.deckAMid?.gain);
    zeroNode(this.deckAHigh?.gain);
    zeroNode(this.deckBLow?.gain);
    zeroNode(this.deckBMid?.gain);
    zeroNode(this.deckBHigh?.gain);
    zeroNode(this.deckAEchoSend?.gain);
    zeroNode(this.deckBEchoSend?.gain);
    zeroNode(this.echoFeedbackGain?.gain);
    this.stopMyxerLoopOut();
  }

  private refreshNextMyxerPlan() {
    if (
      IS_GAMIFY_LITE ||
      this.transitionMode !== "myxer" ||
      !this.currentTrack ||
      !this.nextTrack
    ) {
      this.nextMyxerPlan = null;
      return;
    }
    const useMixPlus = this.gamifyMixPlusEnabled;
    const outGamifai = useMixPlus ? getCachedGamifaiProfile(this.currentTrack.id) : null;
    const inGamifai = useMixPlus ? getCachedGamifaiProfile(this.nextTrack.id) : null;
    const outAnalysis = outGamifai
      ? gamifaiProfileToMyxerAnalysis(outGamifai)
      : getCachedMyxerAnalysis(this.currentTrack.id, this.currentTrack.durationSecs || 0);
    const inAnalysis = inGamifai
      ? gamifaiProfileToMyxerAnalysis(inGamifai)
      : getCachedMyxerAnalysis(this.nextTrack.id, this.nextTrack.durationSecs || 0);
    this.nextMyxerPlan = computeMyxerPlan({
      outgoing: this.currentTrack,
      incoming: this.nextTrack,
      outgoingAnalysis: outAnalysis,
      incomingAnalysis: inAnalysis,
      preset: this.myxerPreset,
      shuffleEnabled: this.shuffleEnabled,
      baseDurationSec: this.autoMixDurationSec,
      mixPlusEnabled: useMixPlus,
      tuning: this.myxerTuning,
    });
  }

  private async probeTrackMyxerAnalysis(track: Track): Promise<void> {
    if (IS_GAMIFY_LITE || !track.id || !track.streamUrl) return;
    if (this.myxerProbeInFlight.has(track.id)) return;
    // Gamify Mix+: skip full-file HTTP decode when server GamifAI profile is already cached
    if (this.transitionMode === "myxer" && this.gamifyMixPlusEnabled) {
      const gamifai = getCachedGamifaiProfile(track.id);
      if (gamifai) {
        if (this.currentTrack?.id === track.id || this.nextTrack?.id === track.id) {
          this.refreshNextMyxerPlan();
          this.emit();
        }
        return;
      }
    }
    const cached =
      getCachedMyxerAnalysis(track.id, track.durationSecs || 0) ??
      (await hydrateCachedMyxerAnalysis(track.id, track.durationSecs || 0));
    if (cached && (!cached.abruptEnding || this.myxerOutroBuffers.has(track.id))) {
      return;
    }
    const isBlobOrData =
      track.streamUrl.startsWith("blob:") || track.streamUrl.startsWith("data:");
    if (!isBlobOrData && LOSSLESS_LARGE_STREAM_SUFFIXES.has((track.suffix ?? "").toLowerCase())) {
      return;
    }

    this.myxerProbeInFlight.add(track.id);
    try {
      const resp = await fetch(track.streamUrl);
      if (!resp.ok) return;
      const contentLen = Number(resp.headers.get("content-length") ?? "0");
      const maxBytes = isBlobOrData
        ? SWEET_FADE_MAX_BLOB_DECODE_BYTES
        : SWEET_FADE_MAX_HTTP_DECODE_BYTES;
      if (contentLen > maxBytes) return;
      const buf = await resp.arrayBuffer();
      if (buf.byteLength === 0 || buf.byteLength > maxBytes) return;

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = this.audioCtx ?? new AudioCtx();
      const decoded = await ctx.decodeAudioData(buf.slice(0));
      const ch0 = decoded.getChannelData(0);
      const analysis = analyzeTrackPcmForMyxer(track, ch0, decoded.sampleRate);
      saveCachedMyxerAnalysis(analysis);

      if (analysis.abruptEnding) {
        // Crop to only the final 10 seconds so loop-out uses ~3.5 MiB instead of full-track PCM
        const tailFrames = Math.min(decoded.length, Math.ceil(decoded.sampleRate * 10));
        const startFrame = Math.max(0, decoded.length - tailFrames);
        const tailBuf = ctx.createBuffer(
          decoded.numberOfChannels,
          tailFrames,
          decoded.sampleRate
        );
        for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
          const srcData = decoded.getChannelData(ch);
          tailBuf.copyToChannel(srcData.subarray(startFrame, startFrame + tailFrames), ch, 0);
        }
        const offsetSec = startFrame / decoded.sampleRate;
        this.myxerOutroBuffers.set(track.id, { buffer: tailBuf, offsetSec });
        if (this.myxerOutroBuffers.size > 6) {
          const oldestKey = this.myxerOutroBuffers.keys().next().value;
          if (oldestKey) this.myxerOutroBuffers.delete(oldestKey);
        }
      }

      if (this.currentTrack?.id === track.id || this.nextTrack?.id === track.id) {
        this.refreshNextMyxerPlan();
        this.emit();
      }
    } catch {
      // ignore decode/CORS errors — heuristic Myxer plan still works seamlessly
    } finally {
      this.myxerProbeInFlight.delete(track.id);
    }
  }

  setPlayPauseFade(enabled: boolean, durationMs?: number) {
    this.playPauseFadeEnabled = Boolean(enabled);
    if (typeof durationMs === "number" && Number.isFinite(durationMs)) {
      this.playPauseFadeMs = Math.max(0, Math.min(2000, Math.round(durationMs)));
    }
  }

  setDynamicSkip(enabled: boolean, durationSec?: number) {
    this.dynamicSkipEnabled = Boolean(enabled);
    if (typeof durationSec === "number" && Number.isFinite(durationSec)) {
      this.dynamicSkipDurationSec = Math.max(0.5, Math.min(8, Math.round(durationSec * 2) / 2));
    }
  }

  getAudioOutputDeviceId(): string {
    return this.audioOutputDeviceId;
  }

  static isOutputDeviceSelectionSupported(): boolean {
    if (typeof window === "undefined") return false;
    if (getNativeBridge().audioEngine?.available) return true;
    const AudioProto = typeof HTMLMediaElement !== "undefined" ? HTMLMediaElement.prototype : null;
    const CtxProto = typeof AudioContext !== "undefined" ? AudioContext.prototype : null;
    return Boolean(
      (AudioProto && "setSinkId" in AudioProto) ||
        (CtxProto && "setSinkId" in CtxProto)
    );
  }

  static async listAudioOutputDevices(
    requestPermission = false
  ): Promise<Array<{ deviceId: string; label: string }>> {
    const nativeAudioApi = getNativeBridge().audioEngine;
    if (nativeAudioApi?.available && nativeAudioApi.listOutputDevices) {
      try {
        const nativeDevs = await nativeAudioApi.listOutputDevices();
        if (nativeDevs.length > 0) {
          return nativeDevs.map((d) => ({
            deviceId: d.id,
            label: d.isDefault ? `${d.name} (Default)` : d.name,
          }));
        }
      } catch {
        // fall through to Web MediaDevices
      }
    }
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
      return [];
    }
    try {
      let devices = await navigator.mediaDevices.enumerateDevices();
      let rawOutputs = devices.filter((d) => d.kind === "audiooutput");
      const labelsHidden =
        rawOutputs.length <= 1 || rawOutputs.every((d) => !d.label || d.deviceId === "");

      if (requestPermission && labelsHidden) {
        const md = navigator.mediaDevices as MediaDevices & {
          selectAudioOutput?: () => Promise<MediaDeviceInfo>;
        };
        if (typeof md.selectAudioOutput === "function") {
          try {
            await md.selectAudioOutput();
            devices = await navigator.mediaDevices.enumerateDevices();
            rawOutputs = devices.filter((d) => d.kind === "audiooutput");
          } catch {
            // user cancelled or unsupported
          }
        } else if (typeof navigator.mediaDevices.getUserMedia === "function") {
          try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            stream.getTracks().forEach((t) => t.stop());
            devices = await navigator.mediaDevices.enumerateDevices();
            rawOutputs = devices.filter((d) => d.kind === "audiooutput");
          } catch {
            // permission denied; return whatever enumerateDevices gave us
          }
        }
      }

      const seen = new Set<string>();
      const outputs: Array<{ deviceId: string; label: string }> = [];
      for (let idx = 0; idx < rawOutputs.length; idx++) {
        const d = rawOutputs[idx];
        const key = d.deviceId || "default";
        if (seen.has(key)) continue;
        seen.add(key);
        outputs.push({
          deviceId: d.deviceId,
          label:
            d.label ||
            (d.deviceId === "default" || d.deviceId === ""
              ? "System Default Output"
              : d.deviceId === "communications"
                ? "System Communications"
                : `Audio Output ${idx + 1}`),
        });
      }
      return outputs;
    } catch {
      return [];
    }
  }

  private async applySinkIdToTargets(deviceId: string): Promise<{ ok: boolean; error?: string }> {
    const targetId = deviceId === "default" ? "" : deviceId;
    let applied = false;
    let lastErr: string | undefined;

    const ctx = this.audioCtx as (AudioContext & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (ctx && typeof ctx.setSinkId === "function") {
      try {
        await ctx.setSinkId(targetId);
        applied = true;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }

    const elements = [this.deckA, this.deckB, this.fallbackDeck].filter(
      (el): el is HTMLAudioElement => Boolean(el)
    );
    for (const el of elements) {
      const mediaEl = el as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
      if (typeof mediaEl.setSinkId === "function") {
        try {
          await mediaEl.setSinkId(targetId);
          applied = true;
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
        }
      }
    }

    return applied || !lastErr ? { ok: true } : { ok: false, error: lastErr };
  }

  async setAudioOutputDevice(deviceId: string): Promise<{ ok: boolean; error?: string }> {
    this.audioOutputDeviceId = deviceId || "";
    this.outputDeviceListeners.forEach((cb) => {
      try {
        cb(this.audioOutputDeviceId);
      } catch {
        // ignore listener errors
      }
    });
    if (this.nativeAudio.isActive()) {
      return this.nativeAudio.setOutputDevice(this.audioOutputDeviceId || null);
    }
    return this.applySinkIdToTargets(this.audioOutputDeviceId);
  }

  subscribeOutputDevice(listener: (deviceId: string) => void): () => void {
    this.outputDeviceListeners.add(listener);
    return () => {
      this.outputDeviceListeners.delete(listener);
    };
  }

  setTrackSweetFadeEnvelope(trackId: string, envelope: SweetFadeEnvelope): void {
    if (IS_GAMIFY_LITE || !trackId) return;
    if (this.sweetFadeCache.size > 256) {
      const firstKey = this.sweetFadeCache.keys().next().value;
      if (firstKey !== undefined) this.sweetFadeCache.delete(firstKey);
    }
    this.sweetFadeCache.set(trackId, envelope);
  }

  getTrackSweetFadeEnvelope(trackId: string | null | undefined): SweetFadeEnvelope | null {
    if (IS_GAMIFY_LITE || !trackId) return null;
    return this.sweetFadeCache.get(trackId) ?? null;
  }

  /**
   * Non-blocking, byte-bounded background Sweet Fades envelope scanner.
   * - NEVER blocks track start on the main thread (runs asynchronously with deduplicated cache).
   * - NEVER re-downloads 50–150 MB remote FLAC/WAV/DSD files over HTTP (rejects large/lossless HTTP
   *   streams upfront and enforces a strict streaming byte cap with `AbortController`).
   * - Gracefully falls back (returns `null` without throwing) on CORS, missing decode context, or oversize streams.
   */
  async probeTrackSweetFade(
    track: Track | null | undefined,
    options?: {
      allowHttpFetch?: boolean;
      decodeAudioData?: (arrayBuffer: ArrayBuffer) => Promise<AudioBuffer>;
      fetchImpl?: typeof fetch;
    }
  ): Promise<SweetFadeEnvelope | null> {
    if (IS_GAMIFY_LITE || !track?.id || !track.streamUrl) return null;
    const cached = this.sweetFadeCache.get(track.id);
    if (cached) return cached;
    if (this.sweetFadeInFlight.has(track.id)) return null;

    const url = track.streamUrl.trim();
    if (!url) return null;

    const isBlobOrData = url.startsWith("blob:") || url.startsWith("data:");
    const isHttp = url.startsWith("http://") || url.startsWith("https://") || url.startsWith("/");

    if (!isBlobOrData && !isHttp) return null;
    if (!isBlobOrData && options?.allowHttpFetch === false) return null;

    const corsOrigin = getCrossOriginKey(url);
    if (corsOrigin && this.corsBlockedOrigins.has(corsOrigin)) {
      return null;
    }

    const maxBytes = isBlobOrData
      ? SWEET_FADE_MAX_BLOB_DECODE_BYTES
      : SWEET_FADE_MAX_HTTP_DECODE_BYTES;

    // 1. Metadata byte-size & lossless Hi-Res guard: NEVER fetch a 50–150 MB remote FLAC over HTTP!
    if (typeof track.sizeBytes === "number" && Number.isFinite(track.sizeBytes)) {
      if (track.sizeBytes > maxBytes) {
        return null;
      }
    } else if (!isBlobOrData) {
      const extFromUrl = url
        .split("?")[0]
        .split(".")
        .pop()
        ?.toLowerCase();
      const suffix = (track.suffix || extFromUrl || "").trim().toLowerCase();
      if (LOSSLESS_LARGE_STREAM_SUFFIXES.has(suffix) || (track.durationSecs ?? 0) > 420) {
        return null;
      }
    }

    const decodeFn =
      options?.decodeAudioData ??
      (this.audioCtx && typeof this.audioCtx.decodeAudioData === "function"
        ? (ab: ArrayBuffer) => this.audioCtx!.decodeAudioData(ab)
        : null);
    if (!decodeFn) return null;

    const fetcher =
      options?.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : null);
    if (!fetcher) return null;

    this.sweetFadeInFlight.add(track.id);
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    try {
      const resp = await fetcher(url, controller ? { signal: controller.signal } : undefined);
      if (!resp || !resp.ok) {
        controller?.abort();
        return null;
      }

      const contentLenHeader = resp.headers?.get?.("content-length");
      if (contentLenHeader !== null && contentLenHeader !== undefined && contentLenHeader !== "") {
        const contentLen = Number(contentLenHeader);
        if (Number.isFinite(contentLen) && contentLen > maxBytes) {
          controller?.abort();
          return null;
        }
      } else if (!isBlobOrData && typeof track.sizeBytes !== "number") {
        const ct = (resp.headers?.get?.("content-type") || "").toLowerCase();
        if (
          ct.includes("flac") ||
          ct.includes("wav") ||
          ct.includes("wave") ||
          ct.includes("aiff")
        ) {
          controller?.abort();
          return null;
        }
      }

      let arrayBuf: ArrayBuffer;
      if (resp.body && typeof resp.body.getReader === "function") {
        const reader = resp.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              controller?.abort();
              try {
                await reader.cancel();
              } catch {
                // ignore reader cancel error
              }
              return null;
            }
            chunks.push(value);
          }
        }
        const merged = new Uint8Array(totalBytes);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        arrayBuf = merged.buffer;
      } else {
        arrayBuf = await resp.arrayBuffer();
        if (arrayBuf.byteLength > maxBytes) {
          return null;
        }
      }

      if (arrayBuf.byteLength === 0) return null;
      const decoded = await decodeFn(arrayBuf);
      const envelope = scanSweetFadeEnvelopeFromAudioBuffer(decoded);
      this.setTrackSweetFadeEnvelope(track.id, envelope);
      const probedLoudness = measureAudioBufferLoudnessBs1770(decoded);
      if (probedLoudness) {
        this.measuredLoudnessMem.set(track.id, { ...probedLoudness, source: "probe" });
        setCachedMeasuredTrackLoudness(track.id, { ...probedLoudness, source: "probe" });
        const activeAudible =
          this.isPlaying && this.getActiveDeckElement().currentTime > 0.35;
        this.applyReplayGainToDecks(activeAudible);
      }
      return envelope;
    } catch {
      return null;
    } finally {
      this.sweetFadeInFlight.delete(track.id);
    }
  }

  setCompanionLoudnessProvider(
    provider: (() => { companionBase: string; headers: Record<string, string> } | null) | null
  ): void {
    this.companionLoudnessProvider = provider;
  }

  /**
   * Batch pre-warms Companion SQLite ebur128 loudness for up to 5 upcoming untagged tracks
   * in a single HTTP request so every track enters standby with exact LUFS locked before frame 0.
   */
  async prewarmQueueLoudness(
    tracks: Track[],
    options?: {
      companionBaseUrl?: string | null;
      companionHeaders?: Record<string, string>;
      fetchImpl?: typeof fetch;
    }
  ): Promise<number> {
    if (IS_GAMIFY_LITE || this.eqSettings.replayGain === "off" || !Array.isArray(tracks) || tracks.length === 0) {
      return 0;
    }
    const fetcher =
      options?.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : null);
    if (!fetcher) return 0;

    const providerCtx = this.companionLoudnessProvider?.() ?? null;
    const rawBase = options?.companionBaseUrl ?? providerCtx?.companionBase ?? null;
    const base = typeof rawBase === "string" ? rawBase.trim().replace(/\/+$/, "") : "";
    if (!base) return 0;

    const pending: Array<{ trackId: string; path: string }> = [];
    for (const tr of tracks.slice(0, 5)) {
      if (!tr?.id || !tr.path || tr.source === "local_private") continue;
      if (!this.isUntaggedLoudnessFallbackActive(tr)) continue;
      if (this.measuredLoudnessMem.has(tr.id) || this.loudnessProbeInFlight.has(tr.id)) continue;
      const localHit = getCachedUntaggedTrackGain(tr.id);
      if (localHit && (localHit.source === "companion" || localHit.source === "probe")) {
        this.measuredLoudnessMem.set(tr.id, {
          integratedLufs: localHit.estimatedLufs,
          loudnessRangeLu: localHit.loudnessRangeLu ?? 0,
          truePeakLinear: localHit.truePeakLinear ?? 1.0,
          source: localHit.source,
        });
        continue;
      }
      pending.push({ trackId: tr.id, path: tr.path });
    }
    if (pending.length === 0) return 0;

    for (const item of pending) this.loudnessProbeInFlight.add(item.trackId);
    try {
      const resp = await fetcher(`${base}/api/v1/library/loudness`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(providerCtx?.headers ?? {}),
          ...(options?.companionHeaders ?? {}),
        },
        body: JSON.stringify({ tracks: pending }),
      });
      if (!resp || !resp.ok) return 0;
      const items = (await resp.json()) as Array<{
        trackId?: string;
        integratedLufs?: number | null;
        loudnessRangeLu?: number | null;
        truePeakLinear?: number | null;
      }>;
      if (!Array.isArray(items)) return 0;

      let cachedCount = 0;
      let standbyMatched = false;
      const pendingIds = new Set(pending.map((p) => p.trackId));
      const standbyTrack = this.activeDeck === "A" ? this.deckBTrack : this.deckATrack;
      for (const it of items) {
        if (
          it?.trackId &&
          pendingIds.has(it.trackId) &&
          typeof it.integratedLufs === "number" &&
          Number.isFinite(it.integratedLufs) &&
          it.integratedLufs > -70 &&
          it.integratedLufs < 10
        ) {
          const measured: MeasuredTrackLoudness = {
            integratedLufs: it.integratedLufs,
            loudnessRangeLu:
              typeof it.loudnessRangeLu === "number" && Number.isFinite(it.loudnessRangeLu)
                ? it.loudnessRangeLu
                : 0,
            truePeakLinear:
              typeof it.truePeakLinear === "number" &&
              Number.isFinite(it.truePeakLinear) &&
              it.truePeakLinear > 0
                ? it.truePeakLinear
                : 1.0,
            source: "companion",
          };
          this.measuredLoudnessMem.set(it.trackId, measured);
          setCachedMeasuredTrackLoudness(it.trackId, { ...measured, source: "companion" });
          cachedCount++;
          if (standbyTrack?.id === it.trackId) {
            standbyMatched = true;
          }
        }
      }
      if (standbyMatched) {
        this.applyReplayGainToDecks(true);
      }
      return cachedCount;
    } catch {
      return 0;
    } finally {
      for (const item of pending) this.loudnessProbeInFlight.delete(item.trackId);
    }
  }

  /**
   * Non-blocking pre-transition loudness probe for untagged tracks:
   * 1. Instant hit from in-memory or `emify_untagged_lufs_cache_v1`.
   * 2. Queries Companion `POST /api/v1/library/loudness` when configured & track has a server path.
   * 3. Falls back to fast offline client-side K-weighted BS.1770 PCM pre-probe so quiet/loud
   *    untagged tracks lock their matched per-deck gain BEFORE frame 0.
   */
  async probeTrackLoudness(
    track: Track | null | undefined,
    options?: {
      companionBaseUrl?: string | null;
      companionHeaders?: Record<string, string>;
      allowHttpPcmFallback?: boolean;
      fetchImpl?: typeof fetch;
      decodeAudioData?: (arrayBuffer: ArrayBuffer) => Promise<AudioBuffer>;
    }
  ): Promise<MeasuredTrackLoudness | null> {
    if (IS_GAMIFY_LITE || !track?.id) return null;

    const memHit = this.measuredLoudnessMem.get(track.id);
    if (memHit) return memHit;

    const localHit = getCachedUntaggedTrackGain(track.id);
    if (
      localHit &&
      Number.isFinite(localHit.estimatedLufs) &&
      localHit.estimatedLufs > -70 &&
      localHit.estimatedLufs < 10 &&
      (localHit.source === "companion" || localHit.source === "probe")
    ) {
      const m: MeasuredTrackLoudness = {
        integratedLufs: localHit.estimatedLufs,
        loudnessRangeLu: localHit.loudnessRangeLu ?? 0,
        truePeakLinear: localHit.truePeakLinear ?? 1.0,
        source: localHit.source,
      };
      this.measuredLoudnessMem.set(track.id, m);
      return m;
    }

    const hasExplicitOverrides = Boolean(
      options?.companionBaseUrl || options?.fetchImpl || options?.decodeAudioData
    );
    if (!hasExplicitOverrides && this.loudnessProbeInFlight.has(track.id)) return null;
    this.loudnessProbeInFlight.add(track.id);

    const fetcher =
      options?.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : null);

    try {
      // 1. Try Companion SQLite ebur128 cache / endpoint (prefer live authenticated provider)
      const providerCtx = this.companionLoudnessProvider?.() ?? null;
      const rawBase =
        options?.companionBaseUrl ??
        providerCtx?.companionBase ??
        (typeof localStorage !== "undefined"
          ? (() => {
              try {
                const rawCfg = localStorage.getItem("emify_server_config_v1");
                if (!rawCfg) return null;
                const parsed = JSON.parse(rawCfg) as { companionUrl?: string };
                return parsed?.companionUrl ?? null;
              } catch {
                return null;
              }
            })()
          : null);
      const base = typeof rawBase === "string" ? rawBase.trim().replace(/\/+$/, "") : "";
      const authHeaders = {
        ...(providerCtx?.headers ?? {}),
        ...(options?.companionHeaders ?? {}),
      };

      if (fetcher && base && track.path && track.source !== "local_private") {
        try {
          const resp = await fetcher(`${base}/api/v1/library/loudness`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...authHeaders,
            },
            body: JSON.stringify({
              tracks: [{ trackId: track.id, path: track.path }],
            }),
          });
          if (resp && resp.ok) {
            const items = (await resp.json()) as Array<{
              trackId?: string;
              integratedLufs?: number | null;
              loudnessRangeLu?: number | null;
              truePeakLinear?: number | null;
            }>;
            const match = Array.isArray(items)
              ? items.find((it) => it?.trackId === track.id) ?? items[0]
              : null;
            if (
              match &&
              typeof match.integratedLufs === "number" &&
              Number.isFinite(match.integratedLufs) &&
              match.integratedLufs > -70 &&
              match.integratedLufs < 10
            ) {
              const measured: MeasuredTrackLoudness = {
                integratedLufs: match.integratedLufs,
                loudnessRangeLu:
                  typeof match.loudnessRangeLu === "number" && Number.isFinite(match.loudnessRangeLu)
                    ? match.loudnessRangeLu
                    : 0,
                truePeakLinear:
                  typeof match.truePeakLinear === "number" &&
                  Number.isFinite(match.truePeakLinear) &&
                  match.truePeakLinear > 0
                    ? match.truePeakLinear
                    : 1.0,
                source: "companion",
              };
              this.measuredLoudnessMem.set(track.id, measured);
              setCachedMeasuredTrackLoudness(track.id, { ...measured, source: "companion" });
              // Never jump volume mid-song on the currently playing active deck;
              // update standby deck immediately (pre-frame-0) and cache for future plays.
              const activeAudible =
                this.isPlaying && this.getActiveDeckElement().currentTime > 0.35;
              this.applyReplayGainToDecks(activeAudible);
              return measured;
            }
          }
        } catch {
          // Offline or Companion unreachable — fall through to client-side BS.1770 PCM pre-probe
        }
      }

      // 2. Offline / Companion-less fast BS.1770 PCM pre-probe (reuses safe Sweet-Fade byte-cap guard)
      if (track.streamUrl) {
        const allowHttp =
          options?.allowHttpPcmFallback ??
          (track.streamUrl.startsWith("blob:") || track.streamUrl.startsWith("data:"));
        await this.probeTrackSweetFade(track, {
          allowHttpFetch: allowHttp,
          fetchImpl: options?.fetchImpl,
          decodeAudioData: options?.decodeAudioData,
        });
        const fromProbe = this.measuredLoudnessMem.get(track.id);
        if (fromProbe) return fromProbe;
      }

      return null;
    } finally {
      this.loudnessProbeInFlight.delete(track.id);
    }
  }

  private syncUntaggedLoudnessState(resetForNewTrack = false): void {
    if (IS_GAMIFY_LITE) return;

    // Fix shared post-mix untaggedLoudnessGain strictly at unity 1.0 (zero mid-song/crossfade slewing).
    // All per-deck loudness matching happens statically on deckAGain & deckBGain from frame 0.
    if (this.untaggedLoudnessGain) {
      this.untaggedLoudnessGain.gain.value = 1.0;
    }

    if (resetForNewTrack) {
      const prevEff = this.deckEffectiveLufs[this.activeDeck];
      this.latchLastEffectiveLufs(prevEff);
      this.untaggedNormalizer.reset();
      this.applyReplayGainToDecks();
      if (
        this.currentTrack &&
        this.isUntaggedLoudnessFallbackActive(this.currentTrack)
      ) {
        void this.probeTrackLoudness(this.currentTrack);
      }
    }
  }

  isUntaggedLoudnessFallbackActive(track: Track | null | undefined = this.currentTrack): boolean {
    if (IS_GAMIFY_LITE || !track || this.eqSettings.replayGain === "off") return false;
    return computeReplayGain(track, this.eqSettings.replayGain).source === "none";
  }

  tickUntaggedLoudnessFallback(): void {
    // Shared post-mix untaggedLoudnessGain stays strictly at unity 1.0 (no post-mix AGC slewing).
    if (IS_GAMIFY_LITE || !this.untaggedLoudnessGain) return;
    if (Math.abs(this.untaggedLoudnessGain.gain.value - 1.0) > 1e-4) {
      this.untaggedLoudnessGain.gain.value = 1.0;
    }
  }

  setSmartSkipEnabled(enabled: boolean) {
    this.smartSkipEnabled = Boolean(enabled);
  }

  isSmartSkipEnabled(): boolean {
    return this.smartSkipEnabled;
  }

  setSeekMixEnabled(enabled: boolean) {
    this.seekMixEnabled = Boolean(enabled);
    if (!this.seekMixEnabled) {
      this.clearSeekMixTimers(true);
    }
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(SEEK_MIX_STORAGE_KEY, this.seekMixEnabled ? "true" : "false");
      }
    } catch {
      // Ignore storage quota or private browsing errors
    }
  }

  getSeekMixEnabled(): boolean {
    return this.seekMixEnabled;
  }

  setRepeatMode(mode: RepeatMode) {
    this.repeatMode = mode;
    if (mode === "one" && (this.isTransitioning || this.autoMixStatus !== null)) {
      const cancelled = this.cancelActiveTransition(true);
      if (cancelled) {
        this.emit();
      }
    }
  }

  setVolume(vol: number) {
    if (!Number.isFinite(vol)) return;
    this.volume = Math.max(0, Math.min(1, vol));
    const gainTarget = this.getPerceptualGain();
    this.nativeAudio.setVolume(gainTarget);
    if (this.usingNativeRust) return;
    if (this.masterGain && !this.usingFallbackDeck) {
      const param = this.masterGain.gain;
      if (
        this.audioCtx &&
        this.audioCtx.state === "running" &&
        typeof param.setValueAtTime === "function" &&
        typeof param.linearRampToValueAtTime === "function"
      ) {
        try {
          const now = this.audioCtx.currentTime;
          if (typeof param.cancelScheduledValues === "function") {
            param.cancelScheduledValues(now);
          }
          param.setValueAtTime(param.value, now);
          param.linearRampToValueAtTime(gainTarget, now + 0.015);
          return;
        } catch {
          // fall through to direct value
        }
      }
      param.value = gainTarget;
      return;
    }
    if (!this.isTransitioning) {
      if (this.usingFallbackDeck && this.fallbackDeck) {
        const rg = computeReplayGain(this.currentTrack, this.eqSettings.replayGain);
        this.fallbackDeck.volume = Math.max(
          0,
          Math.min(1, gainTarget * Math.min(1, rg.linearGain))
        );
      } else {
        this.getActiveDeckElement().volume = gainTarget;
      }
    }
  }

  private shouldYieldToNativeAndroidAuto(track: Track | null | undefined): boolean {
    return isAndroidTauriRuntime() && track?.source !== "local_private";
  }

  preloadNext(track: Track | null) {
    if (this.shouldYieldToNativeAndroidAuto(track)) {
      this.nextTrack = track;
      return;
    }

    const standbyEl = this.getStandbyElement();
    const currentStandbyTrack = this.activeDeck === "A" ? this.deckBTrack : this.deckATrack;
    const standbyAlreadyLoadedSameTrack =
      Boolean(track?.id) &&
      Boolean(track?.streamUrl) &&
      currentStandbyTrack?.id === track?.id &&
      (isSameTrackStreamUrl(standbyEl.src, track?.streamUrl) ||
        isSameTrackStreamUrl(standbyEl.getAttribute("src"), track?.streamUrl));

    // Only skip reloading if the standby audio element ACTUALLY holds this exact track's stream URL
    // (ignoring Subsonic's rotating s/t auth params). Never trust `this.nextTrack` alone!
    if (standbyAlreadyLoadedSameTrack || (!track?.streamUrl && !this.nextTrack?.streamUrl && this.nextTrack?.id === track?.id)) {
      if (track) {
        this.nextTrack = track;
        this.setStandbyDeckTrack(track);
      }
      return;
    }

    const sameTrack = Boolean(track?.id) && this.nextTrack?.id === track?.id;

    // If we are in the middle of a Smart/Dynamic Skip crossfade (including while waiting for
    // the incoming track to start playing), the "standby" deck is currently playing the OUTGOING
    // track! Defer loading `track` onto standby until the crossfade finishes so we never abort
    // or hard-cut the outgoing track.
    if (this.transitioningIntoTrackId && this.transitioningIntoTrackId === this.currentTrack?.id) {
      this.nextTrack = track;
      this.pendingPreloadAfterTransition = track;
      return;
    }

    // Defer staging onto standby while a dual-deck seek crossfade is actively using standby.
    if (this.seekCrossfadeActive) {
      this.nextTrack = track;
      return;
    }

    // If the upcoming track changed during an end-of-track AutoMix (e.g. user reordered queue),
    // clear any stale handoff marker and abort the stale crossfade into the old track.
    if (!sameTrack) {
      if (this.handedOffTrackId && this.handedOffTrackId !== track?.id) {
        this.handedOffTrackId = null;
      }
      if (this.isTransitioning) {
        const cancelled = this.cancelActiveTransition(true);
        if (cancelled) {
          this.emit();
        }
      }
    }

    this.nextTrack = track;
    this.setStandbyDeckTrack(track);
    this.applyReplayGainToDecks();

    if (this.shouldUseNativeAudio() && isNativeRustPlayableUrl(track?.streamUrl)) {
      void this.nativeAudio.preloadNext(track!);
      return;
    }

    if (this.usingFallbackDeck) return;
    const iosDirect = this.isIosDirectMode();
    if (!iosDirect && track?.streamUrl) {
      const corsOrigin = getCrossOriginKey(track.streamUrl);
      if (corsOrigin && this.corsBlockedOrigins.has(corsOrigin)) return;
    }

    const standby = this.getStandbyElement();
    if (iosDirect) {
      this.prepareElementForIosDirectAudio(standby);
    }
    if (!track?.streamUrl) {
      if (!this.isTransitioning) {
        standby.pause();
        if (standby.hasAttribute("src")) {
          standby.removeAttribute("src");
          standby.load();
        }
      }
      return;
    }

    if (
      !isSameTrackStreamUrl(standby.src, track.streamUrl) &&
      !isSameTrackStreamUrl(standby.getAttribute("src"), track.streamUrl)
    ) {
      const standbyDeckId: "A" | "B" = this.activeDeck === "A" ? "B" : "A";
      this.clearDeckPauseTimer(standbyDeckId);
      standby.pause();
      standby.src = track.streamUrl;
      standby.currentTime = 0;
      this.setElementPlaybackRate(standby, this.playbackSpeed);
      standby.load();
      // Pre-cue standby during preload when Smart Skip / AutoMix / Myxer expects a cue-in offset
      // so the browser buffers from the exact entry point ahead of time (zero transition-start seek stall).
      if (
        (this.transitionMode === "auto_mix" || this.transitionMode === "myxer") &&
        this.currentTrack &&
        this.smartSkipEnabled
      ) {
        const preCuePlan = computeSmartCueInPlan(
          this.currentTrack,
          track,
          this.smartSkipEnabled,
          false,
          this.getTrackSweetFadeEnvelope(track.id)
        );
        if (preCuePlan.cueInSec > 0.35) {
          this.applyCueInWhenReady(standby, preCuePlan.cueInSec);
        }
      }
      if (track.streamUrl.startsWith("blob:") || track.streamUrl.startsWith("data:")) {
        void this.probeTrackSweetFade(track, { allowHttpFetch: false });
      }
      if (!IS_GAMIFY_LITE && this.isUntaggedLoudnessFallbackActive(track)) {
        void this.probeTrackLoudness(track);
      }
      if (!IS_GAMIFY_LITE && this.transitionMode === "myxer") {
        void this.probeTrackMyxerAnalysis(track);
        if (this.currentTrack) {
          void this.probeTrackMyxerAnalysis(this.currentTrack);
        }
      }
    }
    this.refreshNextMyxerPlan();
    this.emit();
  }

  private applyCueInWhenReady(el: HTMLAudioElement, cueInSec: number): void {
    if (!Number.isFinite(cueInSec) || cueInSec <= 0.1) {
      try {
        el.currentTime = 0;
      } catch {
        // ignore
      }
      return;
    }

    const applySeek = () => {
      try {
        const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null;
        const safeCue = dur !== null ? Math.min(cueInSec, dur * 0.15) : cueInSec;
        if (safeCue > 0.1 && Math.abs(el.currentTime - safeCue) > 0.4) {
          el.currentTime = safeCue;
        }
      } catch {
        // ignore seek errors before metadata
      }
    };

    if (el.readyState >= 1) {
      applySeek();
      return;
    }

    // Browsers ignore currentTime assignment when readyState === 0 (HAVE_NOTHING),
    // so apply the cue-in offset the moment loadedmetadata fires.
    const onMeta = () => {
      el.removeEventListener("loadedmetadata", onMeta);
      applySeek();
    };
    el.addEventListener("loadedmetadata", onMeta, { once: true });
  }

  getCurrentTime(): number {
    if (!this.currentTrack || !this.isPlaying) return Number.NaN;
    if (this.usingNativeRust) {
      return Number.isFinite(this.nativePositionSec) && this.nativePositionSec >= 0
        ? this.nativePositionSec
        : 0;
    }
    if (this.currentTrack.streamUrl) {
      const t = this.getActiveElement().currentTime;
      return Number.isFinite(t) && t >= 0 ? t : 0;
    }
    return Number.isFinite(this.demoCurrentTime) && this.demoCurrentTime >= 0
      ? this.demoCurrentTime
      : 0;
  }

  /**
   * Zero-blip reopen from Electron True Tray Destroy:
   * Attaches the UI controls, progress bar, seek/volume, and FFT to the already-playing
   * `emify-audio-daemon` track without restarting or interrupting audio. As soon as the track
   * ends or the user starts another track, `DualDeckAudioEngine` releases back to WebAudio
   * Myxer v3 (unless Bit-Perfect/Exclusive mode is explicitly enabled).
   */
  isUsingNativeRust(): boolean {
    return this.usingNativeRust;
  }

  attachToLiveNativeTrayPlayback(track: Track, positionSecs: number, isPlaying: boolean): void {
    this.playbackOpId++;
    this.stopDemoTimer();
    this.clearFadeTimer();
    this.clearSeekMixTimers(false);
    this.clearPlayPauseFade();
    this.silenceNonActiveDecks("none");
    this.usingFallbackDeck = false;
    this.isTransitioning = false;
    this.transitioningIntoTrackId = null;
    this.autoMixStatus = null;
    this.trayAttachedNative = true;
    this.usingNativeRust = true;
    this.handedOffTrackId = track.id;
    this.currentTrack = track;
    this.setActiveDeckTrack(track);
    this.isPlaying = Boolean(isPlaying);
    this.wantsPlay = Boolean(isPlaying);
    this.nativePositionSec =
      Number.isFinite(positionSecs) && positionSecs >= 0 ? positionSecs : 0;
    this.nativeDurationSec = track.durationSecs || 0;
    this.nativeAudio.attachToLiveTraySession(Boolean(isPlaying));
    this.updateMediaSession(track, this.nativePositionSec);
    this.emit();
  }

  private async loadAndPlayWebAudioFallback(track: Track, autoPlay = true) {
    return this.loadAndPlay(track, autoPlay, true);
  }

  async loadAndPlay(track: Track, autoPlay = true, skipNative = false, startPositionSec = 0) {
    if (this.shouldYieldToNativeAndroidAuto(track)) {
      // On Android Tauri, GamifyMediaLibraryService's ExoPlayer owns playback & audio focus.
      // Never initialize WebView AudioContext or <audio> elements here, or Chromium will steal
      // Android Audio Focus and silence the car head unit.
      this.currentTrack = track;
      this.wantsPlay = false;
      this.isPlaying = false;
      this.syncAndroidDsp(track);
      return;
    }
    const opId = ++this.playbackOpId;
    this.wantsPlay = autoPlay;

    // If we are already attached to a live tray daemon session for this exact track, keep playing seamlessly!
    if (
      !skipNative &&
      this.trayAttachedNative &&
      this.usingNativeRust &&
      autoPlay &&
      this.handedOffTrackId === track.id
    ) {
      this.handedOffTrackId = null;
      this.currentTrack = track;
      this.setActiveDeckTrack(track);
      this.isPlaying = true;
      this.updateMediaSession(track, this.nativePositionSec);
      this.emit();
      return;
    }

    // Native Rust (symphonia + cpal) playback path on Desktop Electron & Tauri
    if (!skipNative && this.shouldUseNativeAudio() && isNativeRustPlayableUrl(track.streamUrl)) {
      const isNativeHandoff = autoPlay && this.handedOffTrackId === track.id && this.usingNativeRust;
      this.trayAttachedNative = false;
      this.handedOffTrackId = null;
      this.stopDemoTimer();
      this.clearFadeTimer();
      this.silenceNonActiveDecks("none");
      this.usingFallbackDeck = false;
      this.currentTrack = track;
      this.setActiveDeckTrack(track);
      this.nativeDurationSec = track.durationSecs || 0;

      if (isNativeHandoff) {
        this.usingNativeRust = true;
        this.isPlaying = true;
        this.updateMediaSession(track, this.nativePositionSec);
        this.emit();
        return;
      }

      this.nativeAudio.setVolume(this.getPerceptualGain());
      this.syncNativeEqSettings();
      this.nativeAudio.setKaraoke(this.karaokeSettings.enabled, this.karaokeSettings.attenuation);
      this.nativeAudio.setTransition(
        this.transitionMode === "myxer" ? "auto_mix" : this.transitionMode,
        this.autoMixDurationSec
      );
      this.nativeAudio.setSpeed(this.playbackSpeed);

      const safeStart = Number.isFinite(startPositionSec) && startPositionSec > 0 ? startPositionSec : undefined;
      const started = await this.nativeAudio.loadAndPlay(track, autoPlay, safeStart);
      if (opId !== this.playbackOpId) return;
      if (started) {
        this.usingNativeRust = true;
        this.nativePositionSec = safeStart ?? 0;
        this.isPlaying = autoPlay;
        this.updateMediaSession(track, this.nativePositionSec);
        this.emit();
        return;
      }
      // If native daemon failed to load, gracefully fall through to Web Audio!
      this.usingNativeRust = false;
    } else if (this.usingNativeRust) {
      this.trayAttachedNative = false;
      this.usingNativeRust = false;
      this.handedOffTrackId = null;
      this.nativeAudio.detachLiveTraySession();
      void this.nativeAudio.stop();
    }

    const activeDeckEl = this.getActiveDeckElement();
    const handoffCorsOrigin = track.streamUrl ? getCrossOriginKey(track.streamUrl) : null;
    const isAutoMixHandoff =
      autoPlay &&
      !this.usingFallbackDeck &&
      Boolean(track.streamUrl) &&
      !(handoffCorsOrigin && this.corsBlockedOrigins.has(handoffCorsOrigin)) &&
      this.handedOffTrackId === track.id &&
      Boolean(activeDeckEl.src);

    if (isAutoMixHandoff) {
      this.handedOffTrackId = null;
      this.stopDemoTimer();
      this.clearFadeTimer();
      this.isTransitioning = false;
      this.standbyCorsFailed = false;
      this.autoMixStatus = null;
      this.currentTrack = track;
      this.setActiveDeckTrack(track);
      this.syncUntaggedLoudnessState(true);
      this.demoCurrentTime = 0;
      this.silenceNonActiveDecks(this.activeDeck);
      this.setDeckCrossfadeGain(this.activeDeck, 1.0);
      this.assertDeckNeutral(this.activeDeck);
      this.applyReplayGainToDecks();

      activeDeckEl.volume = this.getDeckNominalVolume();
      this.setElementPlaybackRate(activeDeckEl, this.playbackSpeed);
      if (activeDeckEl.paused) {
        try {
          await activeDeckEl.play();
          if (opId !== this.playbackOpId) {
            if (
              !this.wantsPlay ||
              !this.currentTrack?.streamUrl ||
              activeDeckEl !== this.getActiveElement()
            ) {
              activeDeckEl.pause();
            }
            return;
          }
          this.isPlaying = true;
        } catch {
          if (opId !== this.playbackOpId || this.usingFallbackDeck) return;
          this.isPlaying = false;
        }
      } else {
        this.isPlaying = true;
      }

      if (opId !== this.playbackOpId) return;
      this.updateMediaSession(track);
      this.emit();
      return;
    }

    this.handedOffTrackId = null;
    this.clearSeekMixTimers(false);
    this.clearPlayPauseFade();
    this.setFadeGainImmediate(1.0);
    this.stopDemoTimer();
    this.clearFadeTimer();
    this.clearDeckPauseTimer("A");
    this.clearDeckPauseTimer("B");
    this.isTransitioning = false;
    this.transitioningIntoTrackId = null;
    this.standbyCorsFailed = false;
    this.autoMixStatus = null;
    this.currentTrack = track;
    this.setActiveDeckTrack(track);
    this.syncUntaggedLoudnessState(true);
    this.demoCurrentTime = 0;

    const active = this.getActiveDeckElement();
    const standby = this.getStandbyElement();
    this.silenceNonActiveDecks(this.activeDeck);
    this.setDeckCrossfadeGain(this.activeDeck, 1.0);
    this.assertDeckNeutral(this.activeDeck);
    this.resetDeckFilters();

    if (track.streamUrl) {
      const iosDirect = this.isIosDirectMode();
      const corsOrigin = getCrossOriginKey(track.streamUrl);
      if (!iosDirect && corsOrigin && this.corsBlockedOrigins.has(corsOrigin)) {
        await this.playViaFallbackDeck(track, opId, autoPlay, 0);
        return;
      }

      this.usingFallbackDeck = false;
      this.fallbackDeck?.pause();
      if (iosDirect) {
        // Bypass Web Audio AudioContext on iOS Safari / standalone PWA so lock-screen playback stays alive.
        this.prepareElementForIosDirectAudio(active);
        this.prepareElementForIosDirectAudio(standby);
      } else {
        this.ensureDspGraph();
        if (this.audioCtx?.state === "suspended") {
          this.audioCtx.resume().catch(() => {});
        }
      }

      active.src = track.streamUrl;
      if (track.streamUrl.startsWith("blob:") || track.streamUrl.startsWith("data:")) {
        void this.probeTrackSweetFade(track, { allowHttpFetch: false });
      }
      try {
        active.volume = iosDirect
          ? Math.max(
              0,
              Math.min(
                1,
                this.getPerceptualGain() *
                  Math.min(
                    1,
                    computeReplayGain(track, this.eqSettings.replayGain).linearGain
                  )
              )
            )
          : this.getDeckNominalVolume();
      } catch {
        // HTMLMediaElement.volume is read-only on iOS Safari
      }
      this.setElementPlaybackRate(active, this.playbackSpeed);
      this.applyCueInWhenReady(active, startPositionSec);

      if (autoPlay) {
        try {
          await active.play();
          if (opId !== this.playbackOpId) {
            if (
              !this.wantsPlay ||
              !this.currentTrack?.streamUrl ||
              active !== this.getActiveElement()
            ) {
              active.pause();
            }
            return;
          }
          this.isPlaying = true;
        } catch (err) {
          if (opId !== this.playbackOpId || this.usingFallbackDeck) return;
          const errName = err instanceof Error ? err.name : "";
          if (!iosDirect && errName !== "NotAllowedError" && errName !== "AbortError" && corsOrigin) {
            this.corsBlockedOrigins.add(corsOrigin);
            await this.playViaFallbackDeck(track, opId, true, 0);
            return;
          }
          this.isPlaying = false;
        }
      } else {
        this.isPlaying = false;
        this.wantsPlay = false;
      }
    } else {
      this.usingFallbackDeck = false;
      this.fallbackDeck?.pause();
      active.pause();
      active.removeAttribute("src");
      this.isPlaying = autoPlay;
      if (autoPlay) {
        this.startDemoTimer();
      }
    }

    if (opId !== this.playbackOpId) return;
    this.updateMediaSession(track);
    this.emit();
  }

  /**
   * Dynamic Skip: transitions immediately to `track` using the active mixing mode:
   * - `auto_mix`: equal-power crossfade + sweeping bass-swap EQ filters over `dynamicSkipDurationSec`
   * - `smart_crossfade`: equal-power crossfade over `dynamicSkipDurationSec`
   * - `gapless` / `off` (or when paused / fallback / disabled): instant `loadAndPlay`
   */
  async crossfadeToTrack(track: Track, autoPlay = true, overrideCueInSec?: number) {
    if (this.shouldYieldToNativeAndroidAuto(track)) {
      this.currentTrack = track;
      this.wantsPlay = false;
      this.isPlaying = false;
      this.syncAndroidDsp(track);
      return;
    }
    const canMixSkip =
      autoPlay &&
      (this.dynamicSkipEnabled || this.smartSkipEnabled || this.transitionMode === "myxer") &&
      this.isPlaying &&
      !this.usingNativeRust &&
      !this.usingFallbackDeck &&
      !this.isIosDirectMode() &&
      (this.transitionMode === "auto_mix" ||
        this.transitionMode === "myxer" ||
        this.transitionMode === "smart_crossfade") &&
      Boolean(this.currentTrack?.streamUrl) &&
      Boolean(track.streamUrl) &&
      track.id !== this.currentTrack?.id;

    const wasMidMix = this.isTransitioning;
    const incomingCorsOrigin = track.streamUrl ? getCrossOriginKey(track.streamUrl) : null;
    if (!canMixSkip || (incomingCorsOrigin && this.corsBlockedOrigins.has(incomingCorsOrigin))) {
      // Even when falling back to direct loadAndPlay (e.g. Native Rust Audio or Gapless mode),
      // still honor Smart Skipping's energy cue-in offset (or Jamify clock-synced override) when enabled!
      const fallbackCue =
        typeof overrideCueInSec === "number" && Number.isFinite(overrideCueInSec)
          ? Math.max(0, overrideCueInSec)
          : autoPlay && this.smartSkipEnabled && track.id !== this.currentTrack?.id
            ? computeSmartCueInPlan(
                this.currentTrack,
                track,
                true,
                wasMidMix,
                this.getTrackSweetFadeEnvelope(track.id)
              ).cueInSec
            : 0;
      await this.loadAndPlay(track, autoPlay, false, fallbackCue);
      return;
    }

    const opId = ++this.playbackOpId;
    this.wantsPlay = true;
    this.handedOffTrackId = null;
    this.clearSeekMixTimers(false);
    this.clearPlayPauseFade();
    this.setFadeGainImmediate(1.0);
    this.cancelActiveTransition(true);
    this.stopDemoTimer();

    this.ensureDspGraph();
    if (this.audioCtx?.state === "suspended") {
      this.audioCtx.resume().catch(() => {});
    }

    const outgoingTrack = this.currentTrack;
    const outgoingDeckId: "A" | "B" = this.activeDeck;
    const incomingDeckId: "A" | "B" = this.activeDeck === "A" ? "B" : "A";
    const outgoing = this.getActiveDeckElement();
    const incoming = this.getStandbyElement();

    this.clearDeckPauseTimer(outgoingDeckId);
    this.clearDeckPauseTimer(incomingDeckId);

    // Detect whether the standby deck ACTUALLY buffered this exact track (HAVE_CURRENT_DATA or better).
    // Compares stream URLs ignoring Subsonic's rotating `s`/`t` query params so a different track's
    // audio on standby can NEVER be mistaken for `track`!
    const matchesIncomingSrc =
      isSameTrackStreamUrl(incoming.src, track.streamUrl) ||
      isSameTrackStreamUrl(incoming.getAttribute("src"), track.streamUrl);
    const isPrebuffered = matchesIncomingSrc && incoming.readyState >= 2;

    // Keep this.activeDeck on outgoingDeckId while awaiting incoming.play() so any rapid
    // second skip or cancellation knows which deck is ACTUALLY audible.
    // Do NOT reset untaggedLoudnessGain here while the outgoing deck is still audible —
    // resetting it mid-crossfade would snap an attenuated hot track back to 0 dB (sudden volume spike!).
    // syncUntaggedLoudnessState(true) runs cleanly once the crossfade hands off to incomingDeckId.
    this.currentTrack = track;
    this.setStandbyDeckTrack(track);
    this.demoCurrentTime = 0;
    this.isTransitioning = false;
    this.transitioningIntoTrackId = track.id;
    this.pendingPreloadAfterTransition = null;
    this.standbyCorsFailed = false;
    this.autoMixStatus = null;
    this.setDeckCrossfadeGain(outgoingDeckId, 1.0);
    this.setDeckCrossfadeGain(incomingDeckId, 0.0);

    const rawCuePlan = computeSmartCueInPlan(
      outgoingTrack,
      track,
      this.smartSkipEnabled,
      wasMidMix,
      this.getTrackSweetFadeEnvelope(track.id)
    );
    const effectiveCueInSec =
      typeof overrideCueInSec === "number" && Number.isFinite(overrideCueInSec)
        ? Math.max(0, overrideCueInSec)
        : isPrebuffered
          ? rawCuePlan.cueInSec
          : 0;
    const cuePlan = { ...rawCuePlan, cueInSec: effectiveCueInSec };
    const eqSweep = this.transitionMode === "auto_mix" || this.transitionMode === "myxer";
    // Snappier DJ-tight manual skip cap (default 1.6s, max 2.5s); natural end-of-track AutoMix keeps 4-8s blends.
    const MANUAL_SKIP_MAX_CROSSFADE_SEC = 2.5;
    const baseCrossfadeSecs = Math.max(
      0.5,
      Math.min(MANUAL_SKIP_MAX_CROSSFADE_SEC, this.dynamicSkipDurationSec)
    );
    // If skipped mid-mix, tighten fade slightly so the incoming energetic peak lands with zero silence
    const crossfadeSecs = wasMidMix ? Math.min(baseCrossfadeSecs, 1.2) : baseCrossfadeSecs;
    const nominalVol = this.getDeckNominalVolume();

    const outgoingHp = this.getDeckHp(outgoingDeckId);
    const incomingLp = this.getDeckLp(incomingDeckId);
    this.assertDeckNeutral(outgoingDeckId);
    this.assertDeckNeutral(incomingDeckId);
    if (eqSweep && outgoingHp && incomingLp) {
      this.setFilterFrequencySmooth(outgoingHp, 10, true);
      this.setFilterFrequencySmooth(incomingLp, 1100, true);
    }

    if (!matchesIncomingSrc) {
      incoming.src = track.streamUrl!;
    }
    incoming.volume = 0;
    if (cuePlan.cueInSec > 0.1) {
      this.applyCueInWhenReady(incoming, cuePlan.cueInSec);
    } else if (matchesIncomingSrc) {
      try {
        incoming.currentTime = 0;
      } catch {
        // ignore
      }
    }
    const isWebKitGtk =
      typeof document !== "undefined" &&
      document.documentElement.dataset.webkitGtk === "true";
    const entryRate =
      this.smartSkipEnabled && !isWebKitGtk
        ? this.playbackSpeed * cuePlan.stretchRatio
        : this.playbackSpeed;
    this.setElementPlaybackRate(incoming, entryRate);

    this.updateMediaSession(track);
    this.emit();

    const COLD_PLAY_TIMEOUT_MS = 2800;
    let timedOut = false;
    let playTimeoutId: number | null = null;
    try {
      if (isPrebuffered) {
        await incoming.play();
      } else {
        const playPromise = Promise.resolve(incoming.play());
        const raceResult = await Promise.race([
          playPromise.then(() => "ready" as const),
          new Promise<"timeout">((resolve) => {
            playTimeoutId = window.setTimeout(() => {
              playTimeoutId = null;
              resolve("timeout");
            }, COLD_PLAY_TIMEOUT_MS);
          }),
        ]);
        if (playTimeoutId !== null) {
          window.clearTimeout(playTimeoutId);
          playTimeoutId = null;
        }
        if (raceResult === "timeout") {
          timedOut = true;
          // Prevent unhandled rejection if the stalled play() later rejects
          playPromise.catch(() => {});
        }
      }
      if (opId !== this.playbackOpId) {
        const reusedByCurrentOp =
          this.wantsPlay &&
          this.currentTrack?.id !== track.id &&
          (this.activeDeck === incomingDeckId ||
            this.transitioningIntoTrackId === this.currentTrack?.id) &&
          isSameTrackStreamUrl(incoming.src, this.currentTrack?.streamUrl);
        if (!reusedByCurrentOp) {
          incoming.pause();
          try {
            incoming.volume = 0;
          } catch {
            // ignore
          }
          this.setDeckCrossfadeGain(incomingDeckId, 0);
        }
        return;
      }
      if (timedOut) {
        this.isTransitioning = false;
        this.transitioningIntoTrackId = null;
        this.autoMixStatus = null;
        const deferredNext = this.pendingPreloadAfterTransition;
        this.pendingPreloadAfterTransition = null;
        this.silenceNonActiveDecks("none");
        void this.loadAndPlay(track, true, false, 0);
        if (deferredNext) {
          this.preloadNext(deferredNext);
        }
        return;
      }
      if (
        (isPrebuffered || typeof overrideCueInSec === "number") &&
        cuePlan.cueInSec > 0.5 &&
        incoming.currentTime < cuePlan.cueInSec - 0.75
      ) {
        this.applyCueInWhenReady(incoming, cuePlan.cueInSec);
      }
      this.isPlaying = true;
    } catch (err) {
      if (playTimeoutId !== null) {
        window.clearTimeout(playTimeoutId);
        playTimeoutId = null;
      }
      if (opId !== this.playbackOpId) {
        const reusedByCurrentOp =
          this.wantsPlay &&
          this.currentTrack?.id !== track.id &&
          (this.activeDeck === incomingDeckId ||
            this.transitioningIntoTrackId === this.currentTrack?.id) &&
          isSameTrackStreamUrl(incoming.src, this.currentTrack?.streamUrl);
        if (!reusedByCurrentOp) {
          incoming.pause();
          try {
            incoming.volume = 0;
          } catch {
            // ignore
          }
          this.setDeckCrossfadeGain(incomingDeckId, 0);
        }
        return;
      }
      const errName = err instanceof Error ? err.name : "";
      if (errName !== "NotAllowedError" && errName !== "AbortError" && incomingCorsOrigin) {
        this.corsBlockedOrigins.add(incomingCorsOrigin);
        this.isTransitioning = false;
        this.transitioningIntoTrackId = null;
        this.autoMixStatus = null;
        this.silenceNonActiveDecks("fallback");
        this.resetDeckFilters();
        await this.playViaFallbackDeck(track, opId, true, 0);
        return;
      }
      this.isTransitioning = false;
      this.transitioningIntoTrackId = null;
      this.autoMixStatus = null;
      const deferredNext = this.pendingPreloadAfterTransition;
      this.pendingPreloadAfterTransition = null;
      if (errName !== "NotAllowedError") {
        // Recover from transient standby AbortError / media stall by falling back directly to loadAndPlay
        // instead of stalling silently on the newly selected track!
        this.silenceNonActiveDecks("none");
        this.resetDeckFilters();
        await this.loadAndPlay(track, true, false, 0);
        if (deferredNext) {
          this.preloadNext(deferredNext);
        }
        return;
      }
      this.silenceNonActiveDecks(outgoingDeckId);
      this.resetDeckFilters();
      this.isPlaying = false;
      this.emit();
      return;
    }

    // incoming.play() resolved cleanly and opId is still current: promote activeDeck and start the ramp!
    this.activeDeck = incomingDeckId;
    this.setActiveDeckTrack(track);
    this.isTransitioning = true;
    const isMyxerMode = this.transitionMode === "myxer";
    this.autoMixStatus = {
      outgoingBpm: outgoingTrack?.bpm,
      incomingBpm: track.bpm,
      stretchRatio: cuePlan.stretchRatio,
      progressPct: 0,
      eqSweep,
      compatibilityScore: cuePlan.compatibilityScore,
      cueInSec: cuePlan.cueInSec,
      loudnessDeltaDb: cuePlan.loudnessDeltaDb,
      mode: this.transitionMode,
      ...(isMyxerMode
        ? {
            myxerLabel: "Quick Mix",
            preset: this.myxerPreset,
          }
        : {}),
    };
    this.emit();

    const steps = Math.max(12, Math.round(crossfadeSecs * 15));
    const intervalMs = (crossfadeSecs * 1000) / steps;
    let step = 0;

    this.clearFadeTimer();
    this.fadeTimer = window.setInterval(() => {
      if (!this.isTransitioning || opId !== this.playbackOpId) {
        this.clearFadeTimer();
        return;
      }
      step++;
      const p = Math.min(1, step / steps);
      const outCurve = Math.cos(p * Math.PI * 0.5);
      const inCurve = Math.sin(p * Math.PI * 0.5);
      // Disable double loudnessBlend when ReplayGain / Matched Loudness already matches both decks
      const loudnessBlend =
        this.eqSettings.replayGain !== "off"
          ? 1.0
          : 1 + (cuePlan.loudnessMatchGain - 1) * (1 - p);

      outgoing.volume = outCurve * nominalVol;
      incoming.volume = Math.min(1, inCurve * nominalVol * loudnessBlend);
      this.setDeckCrossfadeGain(outgoingDeckId, outCurve);
      this.setDeckCrossfadeGain(incomingDeckId, Math.min(1.0, inCurve * loudnessBlend));

      if (eqSweep && outgoingHp && incomingLp) {
        this.setFilterFrequencySmooth(outgoingHp, 10 + p * 270); // 10Hz -> 280Hz
        this.setFilterFrequencySmooth(incomingLp, 1100 + Math.pow(p, 1.5) * 20900); // 1.1kHz -> 22kHz
      }

      this.autoMixStatus = {
        outgoingBpm: outgoingTrack?.bpm,
        incomingBpm: track.bpm,
        stretchRatio: cuePlan.stretchRatio,
        progressPct: Math.round(p * 100),
        eqSweep,
        compatibilityScore: cuePlan.compatibilityScore,
        cueInSec: cuePlan.cueInSec,
        loudnessDeltaDb: cuePlan.loudnessDeltaDb,
        mode: this.transitionMode,
        ...(isMyxerMode
          ? {
              myxerLabel: "Quick Mix",
              preset: this.myxerPreset,
            }
          : {}),
      };
      this.emit();

      if (step >= steps) {
        this.clearFadeTimer();
        this.setElementPlaybackRate(incoming, this.playbackSpeed);
        incoming.volume = this.getDeckNominalVolume();
        this.isTransitioning = false;
        this.transitioningIntoTrackId = null;
        this.autoMixStatus = null;
        this.setDeckCrossfadeGain(incomingDeckId, 1.0);
        this.assertDeckNeutral(incomingDeckId);
        const deferredNext = this.pendingPreloadAfterTransition;
        this.pendingPreloadAfterTransition = null;
        this.silenceNonActiveDecks(incomingDeckId);
        this.assertDeckNeutral(outgoingDeckId);
        if (deferredNext) {
          this.preloadNext(deferredNext);
        }
        this.emit();
      }
    }, intervalMs);
  }

  hasLoadedTrack(trackId: string): boolean {
    if (!trackId || this.currentTrack?.id !== trackId) return false;
    if (!this.currentTrack.streamUrl) return true; // demo track
    if (this.usingNativeRust) return true;
    const active = this.getActiveElement();
    return Boolean(active.getAttribute("src"));
  }

  async togglePlay() {
    if (!this.currentTrack) return;
    if (this.shouldYieldToNativeAndroidAuto(this.currentTrack)) {
      return;
    }
    const opId = ++this.playbackOpId;
    if (this.usingNativeRust && this.currentTrack.streamUrl) {
      if (this.isPlaying) {
        this.wantsPlay = false;
        this.isPlaying = false;
        await this.nativeAudio.pause();
      } else {
        this.wantsPlay = true;
        this.isPlaying = true;
        await this.nativeAudio.play();
      }
      if (opId !== this.playbackOpId) return;
      this.emit();
      return;
    }
    if (this.currentTrack.streamUrl) {
      if (!this.isPlaying && !this.getActiveElement().getAttribute("src")) {
        await this.loadAndPlay(this.currentTrack, true, false, this.nativePositionSec);
        return;
      }
      if (this.isPlaying) {
        this.wantsPlay = false;
        this.clearSeekMixTimers(false);
        this.clearPlayPauseFade();
        this.cancelActiveTransition();
        const active = this.getActiveElement();
        this.isPlaying = false;
        this.emit();

        if (!this.isIosDirectMode() && this.playPauseFadeEnabled && this.playPauseFadeMs > 0) {
          const fadeMs = this.playPauseFadeMs;
          if (this.playPauseFadeGain && this.audioCtx && !this.usingFallbackDeck) {
            this.rampFadeGain(0.0, fadeMs, () => {
              if (opId !== this.playbackOpId || this.wantsPlay) return;
              // Pause while gain stays at 0.0 (never snap back to 1.0 before audio buffer drains!)
              active.pause();
            });
          } else {
            const startVol = active.volume;
            const steps = Math.max(6, Math.round(fadeMs / 25));
            let s = 0;
            this.fallbackFadeTimer = window.setInterval(() => {
              if (opId !== this.playbackOpId || this.wantsPlay) {
                this.clearPlayPauseFade();
                return;
              }
              s++;
              active.volume = Math.max(0, startVol * (1 - s / steps));
              if (s >= steps) {
                this.clearPlayPauseFade();
                active.pause();
                active.volume = startVol;
              }
            }, Math.max(16, Math.round(fadeMs / steps)));
          }
        } else {
          active.pause();
        }
        return;
      }

      this.wantsPlay = true;
      this.clearPlayPauseFade();
      if (!this.usingFallbackDeck && !this.isIosDirectMode()) {
        this.ensureDspGraph();
        if (this.audioCtx?.state === "suspended") {
          await this.audioCtx.resume().catch(() => {});
          if (opId !== this.playbackOpId) return;
        }
      }
      const active = this.getActiveElement();
      const corsOrigin = getCrossOriginKey(this.currentTrack.streamUrl);
      const useFade = !this.isIosDirectMode() && this.playPauseFadeEnabled && this.playPauseFadeMs > 0;
      const targetVol = this.usingFallbackDeck
        ? Math.max(
            0,
            Math.min(
              1,
              this.getPerceptualGain() *
                Math.min(
                  1,
                  computeReplayGain(this.currentTrack, this.eqSettings.replayGain).linearGain
                )
            )
          )
        : this.getDeckNominalVolume();

      if (useFade) {
        if (this.playPauseFadeGain && this.audioCtx && !this.usingFallbackDeck) {
          if (active.paused) {
            this.setFadeGainImmediate(0.0);
          }
        } else if (active.paused) {
          active.volume = 0;
        }
      } else {
        this.setFadeGainImmediate(1.0);
        active.volume = targetVol;
      }

      try {
        if (active.readyState === 0 && active.getAttribute("src")) {
          active.load();
        }
        await active.play();
        if (opId !== this.playbackOpId) {
          if (
            !this.wantsPlay ||
            !this.currentTrack?.streamUrl ||
            active !== this.getActiveElement()
          ) {
            active.pause();
          }
          return;
        }
        this.isPlaying = true;
        if (useFade) {
          const fadeMs = this.playPauseFadeMs;
          if (this.playPauseFadeGain && this.audioCtx && !this.usingFallbackDeck) {
            this.rampFadeGain(1.0, fadeMs);
          } else {
            const steps = Math.max(6, Math.round(fadeMs / 25));
            let s = 0;
            this.fallbackFadeTimer = window.setInterval(() => {
              if (opId !== this.playbackOpId || !this.wantsPlay) {
                this.clearPlayPauseFade();
                return;
              }
              s++;
              active.volume = Math.min(targetVol, targetVol * (s / steps));
              if (s >= steps) {
                this.clearPlayPauseFade();
                active.volume = targetVol;
              }
            }, Math.max(16, Math.round(fadeMs / steps)));
          }
        }
      } catch (err) {
        if (opId !== this.playbackOpId || active !== this.getActiveElement()) return;
        this.setFadeGainImmediate(1.0);
        active.volume = targetVol;
        const errName = err instanceof Error ? err.name : "";
        if (
          !this.usingFallbackDeck &&
          !this.isIosDirectMode() &&
          errName !== "NotAllowedError" &&
          errName !== "AbortError" &&
          corsOrigin
        ) {
          this.corsBlockedOrigins.add(corsOrigin);
          await this.playViaFallbackDeck(
            this.currentTrack,
            opId,
            true,
            Number.isFinite(active.currentTime) ? active.currentTime : 0
          );
          return;
        }
        this.isPlaying = false;
        this.wantsPlay = false;
      }
    } else {
      this.isPlaying = !this.isPlaying;
      this.wantsPlay = this.isPlaying;
      if (this.isPlaying) {
        this.startDemoTimer();
      } else {
        this.cancelActiveTransition();
        this.stopDemoTimer();
      }
    }
    if (opId !== this.playbackOpId) return;
    this.emit();
  }

  pause() {
    this.playbackOpId++;
    this.wantsPlay = false;
    this.clearPlayPauseFade();
    this.clearSeekMixTimers(true);
    this.setFadeGainImmediate(1.0);
    const cancelled = this.cancelActiveTransition();
    if (this.usingNativeRust) {
      this.silenceNonActiveDecks("none");
      void this.nativeAudio.pause();
      if (this.trayAttachedNative && !this.shouldUseNativeAudio()) {
        this.trayAttachedNative = false;
        this.usingNativeRust = false;
        this.handedOffTrackId = null;
        this.nativeAudio.detachLiveTraySession();
      }
      this.isPlaying = false;
      this.emit();
      return;
    }
    this.silenceNonActiveDecks(this.usingFallbackDeck ? "fallback" : this.activeDeck);
    if (!this.isPlaying) {
      this.getActiveElement().pause();
      this.stopDemoTimer();
      if (cancelled) {
        this.resetDeckFilters(true);
        this.emit();
      }
      return;
    }
    if (this.currentTrack?.streamUrl) {
      this.getActiveElement().pause();
    } else {
      this.stopDemoTimer();
    }
    this.isPlaying = false;
    if (cancelled) {
      this.resetDeckFilters(true);
    }
    this.emit();
  }

  stop() {
    this.playbackOpId++;
    this.wantsPlay = false;
    this.handedOffTrackId = null;
    this.clearPlayPauseFade();
    this.clearSeekMixTimers(false);
    this.setFadeGainImmediate(1.0);
    this.stopDemoTimer();
    this.clearFadeTimer();
    this.clearDeckPauseTimer("A");
    this.clearDeckPauseTimer("B");
    this.isTransitioning = false;
    this.transitioningIntoTrackId = null;
    this.standbyCorsFailed = false;
    this.repeatMode = "off";
    this.activeDeck = "A";
    this.autoMixStatus = null;
    this.isPlaying = false;
    this.currentTrack = null;
    this.nextTrack = null;
    this.deckATrack = null;
    this.deckBTrack = null;
    this.demoCurrentTime = 0;
    this.usingFallbackDeck = false;
    this.syncUntaggedLoudnessState(true);
    if (this.usingNativeRust || this.trayAttachedNative) {
      this.trayAttachedNative = false;
      this.usingNativeRust = false;
      this.nativeAudio.detachLiveTraySession();
      void this.nativeAudio.stop();
    }
    this.nativePositionSec = 0;
    this.nativeDurationSec = 0;
    this.resetDeckFilters(true);
    this.silenceNonActiveDecks("none");
    this.deckA.removeAttribute("src");
    this.deckB.removeAttribute("src");
    if (this.fallbackDeck) {
      this.fallbackDeck.removeAttribute("src");
    }
    if (this.mprisKeepaliveAudio) {
      this.mprisKeepaliveAudio.pause();
      try {
        this.mprisKeepaliveAudio.currentTime = 0;
      } catch {
        // ignore seek reset on unloaded audio
      }
    }
    if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
      navigator.mediaSession.metadata = null;
      try {
        navigator.mediaSession.playbackState = "none";
      } catch {
        // ignore
      }
      this.lastMediaSessionState = "none";
    }
    this.emit();
  }

  private performSingleDeckSmoothSeek(
    el: HTMLAudioElement,
    activeDeckId: "A" | "B",
    activeGain: GainNode,
    clamped: number
  ) {
    // Cancel any pending prior seek-mix timer cleanly so rapid timeline dragging never stacks.
    this.clearSeekMixTimers(false);
    this.seekMixActive = true;

    const now = this.audioCtx!.currentTime;
    if (typeof activeGain.gain.cancelScheduledValues === "function") {
      activeGain.gain.cancelScheduledValues(now);
    }
    activeGain.gain.setTargetAtTime(0.02, now, 0.018);

    el.currentTime = clamped;

    const opId = this.seekOpId;
    const playbackOp = this.playbackOpId;
    let seekedFired = false;
    let dipWindowDone = false;
    let restored = false;

    const restoreGain = () => {
      if (restored) return;
      restored = true;
      if (this.seekMixTimer !== null) {
        window.clearTimeout(this.seekMixTimer);
        this.seekMixTimer = null;
      }
      if (this.seekMixRestoreTimer !== null) {
        window.clearTimeout(this.seekMixRestoreTimer);
        this.seekMixRestoreTimer = null;
      }
      if (this.seekMixCleanup) {
        const cleanup = this.seekMixCleanup;
        this.seekMixCleanup = null;
        cleanup();
      }
      this.seekMixActive = false;
      if (
        opId !== this.seekOpId ||
        playbackOp !== this.playbackOpId ||
        this.activeDeck !== activeDeckId ||
        !this.currentTrack
      ) {
        return;
      }
      const gainNode = activeDeckId === "A" ? this.deckAGain : this.deckBGain;
      if (!gainNode) return;
      const lockedGain =
        Number.isFinite(this.deckLockedGain[activeDeckId]) && this.deckLockedGain[activeDeckId] > 0
          ? this.deckLockedGain[activeDeckId]
          : computeReplayGain(
              activeDeckId === "A" ? this.deckATrack : this.deckBTrack,
              this.eqSettings.replayGain
            ).linearGain;
      const nominalGain = lockedGain * (this.getDeckFade(activeDeckId) || 1.0);
      if (
        this.audioCtx &&
        this.audioCtx.state === "running" &&
        typeof gainNode.gain.setTargetAtTime === "function"
      ) {
        const tNow = this.audioCtx.currentTime;
        if (typeof gainNode.gain.cancelScheduledValues === "function") {
          gainNode.gain.cancelScheduledValues(tNow);
        }
        gainNode.gain.setTargetAtTime(nominalGain, tNow, 0.028);
      } else {
        gainNode.gain.value = nominalGain;
      }
    };

    const onSeeked = () => {
      seekedFired = true;
      if (dipWindowDone) {
        restoreGain();
      }
    };

    el.addEventListener("seeked", onSeeked, { once: true });
    this.seekMixCleanup = () => {
      el.removeEventListener("seeked", onSeeked);
    };

    // Hold dip for ~55ms while seeking settles, then smoothly ramp back in (~90ms, tau=0.028).
    this.seekMixTimer = window.setTimeout(() => {
      this.seekMixTimer = null;
      dipWindowDone = true;
      if (seekedFired) {
        restoreGain();
      } else {
        this.seekMixRestoreTimer = window.setTimeout(() => {
          this.seekMixRestoreTimer = null;
          restoreGain();
        }, 90);
      }
    }, 55);

    this.emit();
  }

  private retriggerPreloadAfterDualDeckSeek(standbyDeckId: "A" | "B") {
    if (this.activeDeck === standbyDeckId) return;
    const queuedNext = this.nextTrack;
    if (queuedNext) {
      this.nextTrack = null;
      this.setStandbyDeckTrack(null);
      this.preloadNext(queuedNext);
    } else {
      this.setStandbyDeckTrack(null);
    }
  }

  private runDualDeckSeekCrossfade(
    opId: number,
    playbackOp: number,
    outgoingDeckId: "A" | "B",
    incomingDeckId: "A" | "B",
    outgoing: HTMLAudioElement,
    incoming: HTMLAudioElement,
    track: Track
  ) {
    const CROSSFADE_MS = 280;
    const STEPS = 14;
    const intervalMs = Math.round(CROSSFADE_MS / STEPS); // 20ms per step
    const nominalVol = this.getDeckNominalVolume();
    const seekWebAudioActive = Boolean(
      this.audioCtx?.state === "running" && this.deckAGain && this.deckBGain && !this.usingFallbackDeck
    );

    // Copy outgoing deck's exact locked ReplayGain/LUFS attenuation onto incoming deck
    // so seeking within the same track NEVER jumps from normalized gain to 1.0 (0 dBFS)!
    this.deckLockedGain[incomingDeckId] = this.deckLockedGain[outgoingDeckId];
    this.deckEffectiveLufs[incomingDeckId] = this.deckEffectiveLufs[outgoingDeckId];

    this.seekCrossfadeActive = true;
    this.activeDeck = incomingDeckId;
    this.setActiveDeckTrack(track);
    this.setStandbyDeckTrack(track);

    if (seekWebAudioActive) {
      outgoing.volume = 1;
      incoming.volume = 1;
    } else {
      outgoing.volume = nominalVol;
      incoming.volume = 0;
    }
    this.setDeckCrossfadeGain(outgoingDeckId, 1.0);
    this.setDeckCrossfadeGain(incomingDeckId, 0.0);
    this.emit();

    let step = 0;
    this.seekCrossfadeTimer = window.setInterval(() => {
      if (
        !this.seekCrossfadeActive ||
        opId !== this.seekOpId ||
        playbackOp !== this.playbackOpId ||
        !this.isPlaying
      ) {
        if (this.seekCrossfadeTimer !== null) {
          window.clearInterval(this.seekCrossfadeTimer);
          this.seekCrossfadeTimer = null;
        }
        return;
      }

      step++;
      const p = Math.min(1, step / STEPS);
      const outCurve = Math.cos(p * Math.PI * 0.5);
      const inCurve = Math.sin(p * Math.PI * 0.5);

      if (seekWebAudioActive) {
        outgoing.volume = 1;
        incoming.volume = 1;
      } else {
        outgoing.volume = outCurve * nominalVol;
        incoming.volume = inCurve * nominalVol;
      }
      this.setDeckCrossfadeGain(outgoingDeckId, outCurve);
      this.setDeckCrossfadeGain(incomingDeckId, inCurve);

      if (step >= STEPS) {
        if (this.seekCrossfadeTimer !== null) {
          window.clearInterval(this.seekCrossfadeTimer);
          this.seekCrossfadeTimer = null;
        }
        this.seekCrossfadeActive = false;
        incoming.volume = this.getDeckNominalVolume();
        this.setDeckCrossfadeGain(incomingDeckId, 1.0);
        this.applyReplayGainToDecks();
        this.silenceNonActiveDecks(incomingDeckId);
        if (opId === this.seekOpId && playbackOp === this.playbackOpId) {
          this.retriggerPreloadAfterDualDeckSeek(outgoingDeckId);
        }
        this.emit();
      }
    }, intervalMs);
  }

  private performDualDeckCrossfadeSeek(targetSec: number) {
    this.clearSeekMixTimers(false);
    const opId = this.seekOpId;
    const playbackOp = this.playbackOpId;
    const track = this.currentTrack;
    if (!track?.streamUrl) return;

    const outgoingDeckId: "A" | "B" = this.activeDeck;
    const incomingDeckId: "A" | "B" = outgoingDeckId === "A" ? "B" : "A";
    const outgoing = outgoingDeckId === "A" ? this.deckA : this.deckB;
    const incoming = incomingDeckId === "A" ? this.deckA : this.deckB;

    // Keep outgoing deck playing uninterrupted at full volume while staging standby at targetSec.
    this.clearDeckPauseTimer(incomingDeckId);
    incoming.pause();
    this.setStandbyDeckTrack(track);
    this.deckLockedGain[incomingDeckId] = this.deckLockedGain[outgoingDeckId];
    this.deckEffectiveLufs[incomingDeckId] = this.deckEffectiveLufs[outgoingDeckId];
    this.assertDeckNeutral(incomingDeckId);
    const inGainNode = incomingDeckId === "A" ? this.deckAGain : this.deckBGain;
    if (inGainNode && this.audioCtx) {
      try {
        inGainNode.gain.cancelScheduledValues(this.audioCtx.currentTime);
      } catch {
        // ignore
      }
      inGainNode.gain.value = 0;
    }
    incoming.volume =
      this.audioCtx?.state === "running" && this.deckAGain && this.deckBGain && !this.usingFallbackDeck
        ? 1
        : 0;
    this.setDeckCrossfadeGain(incomingDeckId, 0.0);
    this.setElementPlaybackRate(incoming, this.playbackSpeed);

    const needsSrcChange =
      incoming.src !== track.streamUrl && incoming.getAttribute("src") !== track.streamUrl;
    if (needsSrcChange) {
      incoming.src = track.streamUrl;
      incoming.load();
    }
    try {
      incoming.currentTime = targetSec;
    } catch {
      // Browser may defer currentTime until loadedmetadata
    }

    const SEEK_STANDBY_TIMEOUT_MS = 350;
    let settled = false;
    let timeoutId: number | null = null;

    const onLoadedMetadata = () => {
      if (settled || opId !== this.seekOpId) return;
      if (Math.abs(incoming.currentTime - targetSec) > 0.5) {
        try {
          incoming.currentTime = targetSec;
        } catch {
          // ignore
        }
      }
    };

    const cleanupWait = () => {
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
        timeoutId = null;
      }
      incoming.removeEventListener("canplay", onCanPlay);
      incoming.removeEventListener("error", onError);
      incoming.removeEventListener("loadedmetadata", onLoadedMetadata);
    };

    const fallbackToSingleDeck = () => {
      if (settled) return;
      settled = true;
      cleanupWait();
      this.seekMixCleanup = null;
      incoming.pause();
      incoming.volume = 0;
      this.setDeckCrossfadeGain(incomingDeckId, 0.0);
      if (opId !== this.seekOpId || playbackOp !== this.playbackOpId || !this.currentTrack) {
        return;
      }
      this.retriggerPreloadAfterDualDeckSeek(incomingDeckId);

      const activeEl = this.getActiveElement();
      const activeGain = this.activeDeck === "A" ? this.deckAGain : this.deckBGain;
      if (
        this.seekMixEnabled &&
        this.isPlaying &&
        activeGain &&
        this.audioCtx &&
        this.audioCtx.state === "running" &&
        typeof activeGain.gain.setTargetAtTime === "function"
      ) {
        this.performSingleDeckSmoothSeek(activeEl, this.activeDeck, activeGain, targetSec);
      } else {
        activeEl.currentTime = targetSec;
        this.emit();
      }
    };

    const startCrossfade = () => {
      if (settled) return;
      settled = true;
      cleanupWait();
      this.seekMixCleanup = null;
      if (
        opId !== this.seekOpId ||
        playbackOp !== this.playbackOpId ||
        !this.currentTrack ||
        !this.isPlaying
      ) {
        incoming.pause();
        incoming.volume = 0;
        this.setDeckCrossfadeGain(incomingDeckId, 0.0);
        return;
      }
      this.runDualDeckSeekCrossfade(
        opId,
        playbackOp,
        outgoingDeckId,
        incomingDeckId,
        outgoing,
        incoming,
        track
      );
    };

    const tryPlayStandby = () => {
      if (settled || opId !== this.seekOpId || playbackOp !== this.playbackOpId) return;
      if (Math.abs(incoming.currentTime - targetSec) > 0.5) {
        try {
          incoming.currentTime = targetSec;
        } catch {
          // ignore
        }
      }
      let playResult: Promise<void> | undefined;
      try {
        playResult = incoming.play();
      } catch {
        fallbackToSingleDeck();
        return;
      }
      Promise.resolve(playResult)
        .then(() => {
          if (settled || opId !== this.seekOpId || playbackOp !== this.playbackOpId) {
            if (this.activeDeck !== incomingDeckId) {
              incoming.pause();
            }
            return;
          }
          startCrossfade();
        })
        .catch(() => {
          fallbackToSingleDeck();
        });
    };

    const onCanPlay = () => {
      tryPlayStandby();
    };

    const onError = () => {
      fallbackToSingleDeck();
    };

    this.seekMixCleanup = () => {
      settled = true;
      cleanupWait();
      if (this.activeDeck !== incomingDeckId) {
        incoming.pause();
        incoming.volume = 0;
        this.setDeckCrossfadeGain(incomingDeckId, 0.0);
      }
    };

    timeoutId = window.setTimeout(() => {
      timeoutId = null;
      fallbackToSingleDeck();
    }, SEEK_STANDBY_TIMEOUT_MS);

    if (incoming.readyState >= 2) {
      tryPlayStandby();
    } else {
      incoming.addEventListener("loadedmetadata", onLoadedMetadata, { once: true });
      incoming.addEventListener("canplay", onCanPlay, { once: true });
      incoming.addEventListener("error", onError, { once: true });
    }
  }

  seek(timeSec: number) {
    if (!this.currentTrack || !Number.isFinite(timeSec)) return;
    const elDur = this.currentTrack.streamUrl
      ? (() => {
          const d = this.getActiveElement().duration;
          return Number.isFinite(d) && d > 0 ? d : 0;
        })()
      : 0;
    const maxDur = Math.max(
      this.usingNativeRust ? this.nativeDurationSec || 0 : 0,
      elDur,
      this.currentTrack.durationSecs || 0
    );
    const clamped = maxDur > 0 ? Math.max(0, Math.min(maxDur, timeSec)) : Math.max(0, timeSec);
    const wasTransitioning =
      this.isTransitioning ||
      this.autoMixStatus !== null ||
      this.transitioningIntoTrackId !== null;
    this.cancelActiveTransition(true);
    this.lastMediaSessionPosSyncAt = 0;
    if (this.usingNativeRust && this.currentTrack.streamUrl) {
      this.clearSeekMixTimers(false);
      this.nativePositionSec = clamped;
      void this.nativeAudio.seek(clamped);
      this.emit();
      return;
    }
    if (this.currentTrack.streamUrl) {
      const el = this.getActiveElement();
      const currentTime = Number.isFinite(el.currentTime) ? el.currentTime : 0;
      const jumpDelta = Math.abs(clamped - currentTime);
      const activeDeckId = this.activeDeck;
      const activeGain = !this.usingFallbackDeck
        ? activeDeckId === "A"
          ? this.deckAGain
          : this.deckBGain
        : null;

      const canSmoothSeek =
        this.seekMixEnabled &&
        this.isPlaying &&
        !this.usingNativeRust &&
        !this.isIosDirectMode() &&
        !this.usingFallbackDeck &&
        !wasTransitioning &&
        Boolean(activeGain) &&
        Boolean(this.audioCtx) &&
        this.audioCtx!.state === "running" &&
        typeof activeGain!.gain.setTargetAtTime === "function";

      if (canSmoothSeek && jumpDelta > 2.0) {
        this.performDualDeckCrossfadeSeek(clamped);
        return;
      }

      if (canSmoothSeek && jumpDelta > 0.35) {
        this.performSingleDeckSmoothSeek(el, activeDeckId, activeGain!, clamped);
        return;
      }

      this.clearSeekMixTimers(true);
      el.currentTime = clamped;
    } else {
      this.clearSeekMixTimers(false);
      this.demoCurrentTime = clamped;
    }
    this.emit();
  }

  /** Jump to crossfade window before track end so user can immediately preview AutoMix / Myxer! */
  previewAutoMixNow() {
    if (!this.currentTrack) return;
    const dur = this.usingNativeRust
      ? this.nativeDurationSec || this.currentTrack.durationSecs || 180
      : this.currentTrack.streamUrl && Number.isFinite(this.getActiveElement().duration)
        ? this.getActiveElement().duration
        : this.currentTrack.durationSecs || 180;
    let target = Math.max(0, dur - 9);
    if (this.transitionMode === "myxer" && !IS_GAMIFY_LITE) {
      if (!this.nextMyxerPlan) {
        this.refreshNextMyxerPlan();
      }
      if (this.nextMyxerPlan && this.nextMyxerPlan.move !== "gapless_album") {
        target = Math.max(0, Math.min(dur - 3, this.nextMyxerPlan.mixOutSec - 2.5));
      }
    }
    this.seek(target);
    if (!this.isPlaying) {
      void this.togglePlay();
    }
  }

  /**
   * Zero-cost live active-deck RMS watchdog for Myxer v3:
   * learns the track's body RMS (20%..72%) and detects sustained ramp-down knees
   * (<= bodyRmsDb - 4.5 dB for >= 900ms) inside the final 28s so even v1/unindexed
   * tracks trigger Track B early when they start dying down.
   */
  private sampleLiveMyxerRampDown(
    trackId: string,
    currentTime: number,
    duration: number
  ): boolean {
    if (this.myxerLiveTrackId !== trackId) {
      this.myxerLiveTrackId = trackId;
      this.myxerBodyRmsDb = null;
      this.myxerBodyRmsSamples = 0;
      this.myxerRampDownSinceMs = null;
    }
    if (!this.analyserNode || !this.isPlaying || this.isTransitioning) {
      return false;
    }
    const fftLen = this.analyserNode.fftSize || 128;
    if (!this.myxerTimeDomainBuf || this.myxerTimeDomainBuf.length !== fftLen) {
      this.myxerTimeDomainBuf = new Float32Array(new ArrayBuffer(fftLen * 4));
    }
    let sumSq = 0;
    if (typeof this.analyserNode.getFloatTimeDomainData === "function") {
      this.analyserNode.getFloatTimeDomainData(this.myxerTimeDomainBuf);
      for (let i = 0; i < this.myxerTimeDomainBuf.length; i++) {
        const s = this.myxerTimeDomainBuf[i];
        sumSq += s * s;
      }
    } else if (typeof this.analyserNode.getByteTimeDomainData === "function" && this.analyserBuffer) {
      this.analyserNode.getByteTimeDomainData(this.analyserBuffer);
      for (let i = 0; i < this.analyserBuffer.length; i++) {
        const s = (this.analyserBuffer[i] - 128) / 128;
        sumSq += s * s;
      }
    } else {
      return false;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, this.myxerTimeDomainBuf.length));
    const db = 20 * Math.log10(Math.max(1e-5, rms));

    const frac = duration > 0 ? currentTime / duration : 0;
    // Learn steady body loudness between 20% and 72% of the song
    if (frac >= 0.2 && frac <= 0.72 && db > -40) {
      this.myxerBodyRmsDb =
        this.myxerBodyRmsDb === null ? db : this.myxerBodyRmsDb * 0.88 + db * 0.12;
      this.myxerBodyRmsSamples++;
      this.myxerRampDownSinceMs = null;
      return false;
    }

    // Monitor for sustained ramp-down knee inside user's earlyMixWindowSec (disabled if 0s)
    const earlyWindow = this.myxerTuning.earlyMixWindowSec;
    if (earlyWindow <= 0) {
      this.myxerRampDownSinceMs = null;
      return false;
    }
    // Calm-track guard: naturally quiet/acoustic tracks (bodyRmsDb < -22 dB) must NEVER be cut early by RMS dips
    if (this.myxerBodyRmsDb !== null && this.myxerBodyRmsDb < -22) {
      this.myxerRampDownSinceMs = null;
      return false;
    }
    const minWatchSec = Math.max(duration * 0.8, duration - Math.min(earlyWindow, 14));
    if (
      currentTime >= minWatchSec &&
      this.myxerBodyRmsDb !== null &&
      this.myxerBodyRmsSamples >= 6
    ) {
      // Require an unmistakable -10.5 dB true fade-out sustained >= 2.4s so 1-2s musical breaks never end a song early
      const dropThresh = Math.max(-48, this.myxerBodyRmsDb - 10.5);
      if (db <= dropThresh && db > -54) {
        const now = Date.now();
        if (this.myxerRampDownSinceMs === null) {
          this.myxerRampDownSinceMs = now;
        }
        return now - this.myxerRampDownSinceMs >= 2400;
      } else if (db > dropThresh + 2.0) {
        this.myxerRampDownSinceMs = null;
      }
    }
    return false;
  }

  private checkTransitionTrigger(deck: HTMLAudioElement) {
    if (
      this.usingFallbackDeck ||
      this.isIosDirectMode() ||
      this.isTransitioning ||
      this.seekCrossfadeActive ||
      this.repeatMode === "one" ||
      !this.nextTrack?.streamUrl
    ) {
      return;
    }
    const corsOrigin = getCrossOriginKey(this.nextTrack.streamUrl);
    if (corsOrigin && this.corsBlockedOrigins.has(corsOrigin)) return;

    if (this.transitionMode === "myxer" && !IS_GAMIFY_LITE && this.currentTrack) {
      if (!this.nextMyxerPlan) {
        this.refreshNextMyxerPlan();
      }
      const myxerPlan = this.nextMyxerPlan;
      if (!myxerPlan || myxerPlan.move === "gapless_album") {
        // Respect consecutive album tracks with clean gapless handoff
        return;
      }
      const duration = deck.duration;
      if (!Number.isFinite(duration) || duration <= 12) return;
      const outgoingEnv = this.getTrackSweetFadeEnvelope(this.currentTrack?.id);
      const outGamifai = this.gamifyMixPlusEnabled
        ? getCachedGamifaiProfile(this.currentTrack.id)
        : null;
      const isCalmTrack = Boolean(outGamifai && outGamifai.bodyEnergy < 52);
      const maxSweetFadeTrim = isCalmTrack ? 4.5 : SWEET_FADE_TAIL_SCAN_SEC;
      const effectiveEndSec =
        outgoingEnv &&
        outgoingEnv.outroDecaySec > 0 &&
        outgoingEnv.outroDecaySec < duration - 0.5
          ? Math.min(duration, Math.max(duration - maxSweetFadeTrim, outgoingEnv.outroDecaySec))
          : duration;

      // 1. Honor Myxer v3's beat-quantized ramp-down / vocal-relay mixOutSec bounded by earlyMixWindowSec
      const earlyWindow = isCalmTrack ? 0 : this.myxerTuning.earlyMixWindowSec;
      const fallbackMixOut = Math.max(0, effectiveEndSec - myxerPlan.crossfadeSecs);
      const minProtectedSec =
        earlyWindow <= 0
          ? fallbackMixOut
          : Math.max(duration * 0.78, effectiveEndSec - Math.max(myxerPlan.crossfadeSecs + 2.5, earlyWindow));
      const plannedMixOut =
        Number.isFinite(myxerPlan.mixOutSec) && myxerPlan.mixOutSec > 0
          ? Math.max(minProtectedSec, Math.min(effectiveEndSec - 1.5, myxerPlan.mixOutSec))
          : fallbackMixOut;
      const effectiveMixOutSec = Math.min(plannedMixOut, fallbackMixOut);

      if (deck.currentTime >= effectiveMixOutSec && deck.currentTime < duration - 0.25) {
        this.triggerDualDeckMyxer(myxerPlan);
        return;
      }

      // 2. Live active-deck ramp-down watchdog (catches early fade-outs on v1 / unindexed tracks)
      const liveRampDown = this.sampleLiveMyxerRampDown(
        this.currentTrack.id,
        deck.currentTime,
        duration
      );
      if (liveRampDown && deck.currentTime >= minProtectedSec && deck.currentTime < duration - 1.2) {
        this.triggerDualDeckMyxer(myxerPlan);
      }
      return;
    }

    const plan = computeAutoMixPlan(
      this.transitionMode,
      this.currentTrack?.bpm,
      this.nextTrack?.bpm,
      this.autoMixDurationSec
    );
    if (plan.crossfadeSecs <= 0) return;

    const duration = deck.duration;
    if (!Number.isFinite(duration) || duration <= 12) return;

    const outgoingEnv = this.getTrackSweetFadeEnvelope(this.currentTrack?.id);
    const effectiveEndSec =
      !IS_GAMIFY_LITE &&
      outgoingEnv &&
      outgoingEnv.outroDecaySec > 0 &&
      outgoingEnv.outroDecaySec < duration - 0.5
        ? Math.min(duration, Math.max(duration - SWEET_FADE_TAIL_SCAN_SEC, outgoingEnv.outroDecaySec))
        : duration;

    const remaining = effectiveEndSec - deck.currentTime;
    if (remaining > 0 && remaining <= plan.crossfadeSecs) {
      this.triggerDualDeckAutoMix(plan);
    }
  }

  private triggerDualDeckAutoMix(plan: {
    crossfadeSecs: number;
    stretchRatio: number;
    eqSweep: boolean;
    compatibilityScore: number;
  }) {
    const incomingTrack = this.nextTrack;
    if (this.repeatMode === "one" || !incomingTrack?.streamUrl) return;
    const opId = this.playbackOpId;
    this.isTransitioning = true;
    this.standbyCorsFailed = false;

    const outgoingDeckId: "A" | "B" = this.activeDeck;
    const incomingDeckId: "A" | "B" = this.activeDeck === "A" ? "B" : "A";
    const outgoing = this.getActiveDeckElement();
    const incoming = this.getStandbyElement();
    const outgoingHp = this.getDeckHp(outgoingDeckId);
    const incomingLp = this.getDeckLp(incomingDeckId);
    const incomingCorsOrigin = getCrossOriginKey(incomingTrack.streamUrl);

    this.clearDeckPauseTimer(outgoingDeckId);
    this.clearDeckPauseTimer(incomingDeckId);
    this.setStandbyDeckTrack(incomingTrack);
    this.applyReplayGainToDecks(true);
    this.assertDeckNeutral(outgoingDeckId);
    this.assertDeckNeutral(incomingDeckId);
    this.setDeckCrossfadeGain(outgoingDeckId, 1.0);
    this.setDeckCrossfadeGain(incomingDeckId, 0.0);

    if (plan.eqSweep && outgoingHp && incomingLp) {
      this.setFilterFrequencySmooth(outgoingHp, 10, true);
      this.setFilterFrequencySmooth(incomingLp, 1100, true);
    }

    const cuePlan = computeSmartCueInPlan(
      this.currentTrack,
      incomingTrack,
      this.smartSkipEnabled,
      false,
      this.getTrackSweetFadeEnvelope(incomingTrack.id)
    );

    const matchesIncomingSrc =
      isSameTrackStreamUrl(incoming.src, incomingTrack.streamUrl) ||
      isSameTrackStreamUrl(incoming.getAttribute("src"), incomingTrack.streamUrl);
    if (!matchesIncomingSrc) {
      incoming.src = incomingTrack.streamUrl;
    }
    const autoMixWebAudioActive = Boolean(
      this.audioCtx?.state === "running" && this.deckAGain && this.deckBGain && !this.usingFallbackDeck
    );
    if (this.audioCtx) {
      const inGain = incomingDeckId === "A" ? this.deckAGain : this.deckBGain;
      if (inGain) {
        try {
          inGain.gain.cancelScheduledValues(this.audioCtx.currentTime);
        } catch {
          // ignore
        }
        inGain.gain.value = 0;
      }
    }
    incoming.volume = autoMixWebAudioActive ? 1 : 0;
    this.applyCueInWhenReady(incoming, cuePlan.cueInSec);
    const isWebKitGtk =
      typeof document !== "undefined" &&
      document.documentElement.dataset.webkitGtk === "true";
    // Skip micro-stretches (< 1.2%) to avoid browser WSOLA artifacts; return smoothly inside the fade.
    const needsTempoMatch =
      this.smartSkipEnabled && !isWebKitGtk && Math.abs(cuePlan.stretchRatio - 1.0) >= 0.012;
    const entryRate = needsTempoMatch
      ? this.playbackSpeed * cuePlan.stretchRatio
      : this.playbackSpeed;
    this.setElementPlaybackRate(incoming, entryRate);
    let incomingPlayResolved = false;
    const transitionStartedAt = Date.now();
    const silenceIfStaleIncoming = () => {
      const reusedByCurrentOp =
        this.wantsPlay &&
        this.currentTrack?.id !== incomingTrack.id &&
        (this.activeDeck === incomingDeckId ||
          this.transitioningIntoTrackId === this.currentTrack?.id) &&
        isSameTrackStreamUrl(incoming.src, this.currentTrack?.streamUrl);
      if (!reusedByCurrentOp) {
        incoming.pause();
        try {
          incoming.volume = 0;
        } catch {
          // ignore
        }
        this.setDeckCrossfadeGain(incomingDeckId, 0);
      }
    };
    Promise.resolve(incoming.play())
      .then(() => {
        incomingPlayResolved = true;
        if (opId !== this.playbackOpId || !this.isTransitioning) {
          silenceIfStaleIncoming();
        }
      })
      .catch((err) => {
        if (opId !== this.playbackOpId) {
          silenceIfStaleIncoming();
          return;
        }
        const errName = err instanceof Error ? err.name : "";
        if (errName !== "NotAllowedError" && errName !== "AbortError" && incomingCorsOrigin) {
          this.corsBlockedOrigins.add(incomingCorsOrigin);
          if (this.isTransitioning && this.nextTrack?.id === incomingTrack.id) {
            this.standbyCorsFailed = true;
            outgoing.volume = this.getDeckNominalVolume();
            this.assertDeckNeutral(outgoingDeckId);
          }
        }
      });

    const steps = 36;
    const intervalMs = (plan.crossfadeSecs * 1000) / steps;
    let step = 0;

    this.clearFadeTimer();
    this.fadeTimer = window.setInterval(() => {
      if (!this.isTransitioning || opId !== this.playbackOpId) {
        this.clearFadeTimer();
        if (opId !== this.playbackOpId) {
          silenceIfStaleIncoming();
        }
        return;
      }

      // Zero Dead-Air Gate: hold outgoing deck at 100% until incoming.play() resolves
      // (or 1200ms watchdog elapses / outgoing has < 1.2s remaining).
      if (!this.standbyCorsFailed && step === 0) {
        const waitedMs = Date.now() - transitionStartedAt;
        const outRemaining =
          Number.isFinite(outgoing.duration) && outgoing.duration > 0
            ? outgoing.duration - outgoing.currentTime
            : 10;
        if (!incomingPlayResolved && waitedMs < 1200 && outRemaining > 1.2) {
          return;
        }
      }

      step++;
      const p = Math.min(1, step / steps);

      const nominalVol = this.getDeckNominalVolume();
      if (this.standbyCorsFailed) {
        outgoing.volume = nominalVol;
        incoming.volume = 0;
        this.setDeckCrossfadeGain(outgoingDeckId, 1.0);
        this.setDeckCrossfadeGain(incomingDeckId, 0.0);
        this.assertDeckNeutral(outgoingDeckId);
      } else {
        const outCurve = Math.cos(p * Math.PI * 0.5);
        const inCurve = Math.sin(p * Math.PI * 0.5);
        // Never apply double loudnessBlend when ReplayGain / Matched Loudness already matches decks
        const loudnessBlend =
          this.eqSettings.replayGain !== "off"
            ? 1.0
            : 1 + (cuePlan.loudnessMatchGain - 1) * (1 - p);

        if (autoMixWebAudioActive) {
          outgoing.volume = 1;
          incoming.volume = 1;
        } else {
          outgoing.volume = outCurve * nominalVol;
          incoming.volume = Math.min(1, inCurve * nominalVol * loudnessBlend);
        }
        this.setDeckCrossfadeGain(outgoingDeckId, outCurve);
        this.setDeckCrossfadeGain(incomingDeckId, Math.min(1.0, inCurve * loudnessBlend));

        // Symmetric gentle HPF-out / LPF-in (identical on A->B and B->A)
        if (plan.eqSweep && outgoingHp && incomingLp) {
          this.setFilterFrequencySmooth(outgoingHp, 10 + p * 270); // 10Hz -> 280Hz
          this.setFilterFrequencySmooth(incomingLp, 1100 + Math.pow(p, 1.5) * 20900); // 1.1kHz -> 22kHz
        }

        // Glide playbackRate smoothly back to native 1.0x during p = 0.55..1.0 so solo playback
        // is 100% native 1.0x PCM with zero mid-verse WSOLA vocal/treble snap!
        if (needsTempoMatch && p >= 0.55) {
          const rp = Math.min(1, (p - 0.55) / 0.45);
          const curRate = entryRate + (this.playbackSpeed - entryRate) * rp;
          this.setElementPlaybackRate(incoming, curRate);
        }
      }

      this.autoMixStatus = {
        outgoingBpm: this.currentTrack?.bpm,
        incomingBpm: this.nextTrack?.bpm,
        stretchRatio: cuePlan.stretchRatio,
        progressPct: Math.round(p * 100),
        eqSweep: plan.eqSweep,
        compatibilityScore: cuePlan.compatibilityScore,
        cueInSec: cuePlan.cueInSec,
        loudnessDeltaDb: cuePlan.loudnessDeltaDb,
      };
      this.emit();

      if (step >= steps) {
        this.clearFadeTimer();
        this.setElementPlaybackRate(incoming, this.playbackSpeed);
        incoming.volume = this.getDeckNominalVolume();

        const handedOff = this.nextTrack;
        const handedOffCorsOrigin = handedOff?.streamUrl
          ? getCrossOriginKey(handedOff.streamUrl)
          : null;
        const needsCorsFallback = Boolean(
          this.standbyCorsFailed ||
            (handedOffCorsOrigin && this.corsBlockedOrigins.has(handedOffCorsOrigin))
        );

        this.latchLastEffectiveLufs(this.deckEffectiveLufs[outgoingDeckId]);
        this.standbyCorsFailed = false;
        this.activeDeck = incomingDeckId;
        this.currentTrack = handedOff;
        this.nextTrack = null;
        this.syncUntaggedLoudnessState(true);
        this.setDeckCrossfadeGain(incomingDeckId, 1.0);
        this.applyReplayGainToDecks();
        this.assertDeckNeutral(incomingDeckId);
        this.silenceNonActiveDecks(incomingDeckId);
        this.assertDeckNeutral(outgoingDeckId);
        this.isTransitioning = false;
        this.autoMixStatus = null;

        if (needsCorsFallback && handedOff) {
          incoming.pause();
          this.handedOffTrackId = null;
          const opIdBeforeCallback = this.playbackOpId;
          try {
            this.onTrackEndedCallback?.();
          } finally {
            this.handedOffTrackId = null;
          }
          if (this.playbackOpId === opIdBeforeCallback && this.currentTrack?.id === handedOff.id) {
            void this.playViaFallbackDeck(
              handedOff,
              ++this.playbackOpId,
              this.wantsPlay || this.isPlaying,
              0
            );
          }
        } else {
          this.handedOffTrackId = handedOff?.id ?? null;
          try {
            this.onTrackEndedCallback?.();
          } finally {
            this.handedOffTrackId = null;
          }
        }
      }
    }, intervalMs);
  }

  /**
   * Gamify Myxer (AutoMix v2): executes beatgrid-aligned, phrase-aware DJ moves
   * (3-band downbeat bass swap, vocal mid-band ducking, tempo-synced Echo-Out,
   * resonant Filter Sweep, Downbeat Hard Cut, 4-beat Loop-Out Extend, and
   * 8-bar key-locked post-mix tempo return).
   */
  private triggerDualDeckMyxer(plan: MyxerTransitionPlan) {
    const incomingTrack = this.nextTrack;
    const outgoingTrack = this.currentTrack;
    if (this.repeatMode === "one" || !incomingTrack?.streamUrl) return;

    const opId = this.playbackOpId;
    this.isTransitioning = true;
    this.standbyCorsFailed = false;
    this.clearPostMixTempoTimer();
    this.stopMyxerLoopOut();

    const outgoingDeckId: "A" | "B" = this.activeDeck;
    const incomingDeckId: "A" | "B" = this.activeDeck === "A" ? "B" : "A";
    const outgoing = this.getActiveDeckElement();
    const incoming = this.getStandbyElement();
    const outgoingHp = this.getDeckHp(outgoingDeckId);
    const incomingCorsOrigin = getCrossOriginKey(incomingTrack.streamUrl);

    this.clearDeckPauseTimer(outgoingDeckId);
    this.clearDeckPauseTimer(incomingDeckId);
    this.setStandbyDeckTrack(incomingTrack);
    this.applyReplayGainToDecks(true);
    this.assertDeckNeutral(outgoingDeckId);
    this.assertDeckNeutral(incomingDeckId);
    this.setDeckCrossfadeGain(outgoingDeckId, 1.0);
    this.setDeckCrossfadeGain(incomingDeckId, 0.0);

    // Prepare initial clean deck EQ state (zero echo, zero muffled LPF/HPF; <160 Hz sub-bass handoff only)
    this.resetMyxerDspState();
    const safeVocalDuckDb = plan.vocalDuckDb < 0 ? Math.max(-2.5, plan.vocalDuckDb) : 0;
    if (
      plan.move === "harmonic_blend" ||
      plan.move === "vocal_relay" ||
      plan.move === "energy_glide" ||
      plan.move === "loop_out_extend" ||
      plan.move === "hard_cut"
    ) {
      // Gentle incoming sub-bass tuck (-9 dB at 160 Hz) while keeping vocals & highs 100% open (0 dB)
      this.setDeckIsoBands(incomingDeckId, -9, 0, 0, 0.015);
      this.setDeckIsoBands(outgoingDeckId, 0, 0, 0, 0.015);
    }

    // Optional 4-beat Loop-Out Extend buffer source when outgoing track has an abrupt ending
    if (
      plan.move === "loop_out_extend" &&
      outgoingTrack?.id &&
      this.audioCtx &&
      this.vocalStage
    ) {
      const outroEntry = this.myxerOutroBuffers.get(outgoingTrack.id);
      const outroBuf = outroEntry?.buffer;
      if (outroEntry && outroBuf && outroBuf.duration > 3) {
        try {
          const bpm = plan.outgoingBpm ?? 120;
          const loopLen = Math.min(4.0, Math.max(1.2, (60 / bpm) * plan.loopBeatCount));
          const fullDur = outroEntry.offsetSec + outroBuf.duration;
          const fullLoopEnd = Math.max(outroEntry.offsetSec + loopLen + 0.1, fullDur - 0.15);
          const loopEnd = Math.min(
            outroBuf.duration,
            Math.max(loopLen + 0.1, fullLoopEnd - outroEntry.offsetSec)
          );
          const loopStart = Math.max(0, loopEnd - loopLen);
          const src = this.audioCtx.createBufferSource();
          src.buffer = outroBuf;
          src.loop = true;
          src.loopStart = loopStart;
          src.loopEnd = loopEnd;
          const loopGain = this.audioCtx.createGain();
          loopGain.gain.value = 0.0;
          src.connect(loopGain);
          if (outgoingHp) {
            loopGain.connect(outgoingHp);
          } else {
            loopGain.connect(this.vocalStage.input);
          }
          src.start(0, loopStart);
          this.setAudioParamSmooth(loopGain.gain, 0.55, 0.08);
          this.myxerLoopSource = src;
          this.myxerLoopGain = loopGain;
        } catch {
          this.stopMyxerLoopOut();
        }
      }
    }

    const fallbackCuePlan = computeSmartCueInPlan(
      outgoingTrack,
      incomingTrack,
      this.smartSkipEnabled,
      false,
      this.getTrackSweetFadeEnvelope(incomingTrack.id)
    );
    const effectiveCueInSec = plan.cueInSec > 0.1 ? plan.cueInSec : fallbackCuePlan.cueInSec;

    const matchesIncomingSrc =
      isSameTrackStreamUrl(incoming.src, incomingTrack.streamUrl) ||
      isSameTrackStreamUrl(incoming.getAttribute("src"), incomingTrack.streamUrl);
    if (!matchesIncomingSrc) {
      incoming.src = incomingTrack.streamUrl;
    }
    const myxerWebAudioActive = Boolean(
      this.audioCtx?.state === "running" && this.deckAGain && this.deckBGain && !this.usingFallbackDeck
    );
    // Ensure incoming deck gain is immediately 0 before play() so there is zero entry pop
    if (this.audioCtx) {
      const inGain = incomingDeckId === "A" ? this.deckAGain : this.deckBGain;
      if (inGain) {
        try {
          inGain.gain.cancelScheduledValues(this.audioCtx.currentTime);
        } catch {
          // ignore
        }
        inGain.gain.value = 0;
      }
    }
    incoming.volume = myxerWebAudioActive ? 1 : 0;
    this.applyCueInWhenReady(incoming, effectiveCueInSec);

    const isWebKitGtk =
      typeof document !== "undefined" &&
      document.documentElement.dataset.webkitGtk === "true";
    // Skip micro-stretches (< 1.2%) so Chromium doesn't engage WSOLA unnecessarily
    const needsMyxerTempo =
      !isWebKitGtk && Math.abs(plan.initialPlaybackRate - 1.0) >= 0.012;
    const entryRate = needsMyxerTempo
      ? this.playbackSpeed * plan.initialPlaybackRate
      : this.playbackSpeed;
    this.setElementPlaybackRate(incoming, entryRate);
    let incomingPlayResolved = false;
    const transitionStartedAt = Date.now();

    const silenceIfStaleIncoming = () => {
      const reusedByCurrentOp =
        this.wantsPlay &&
        this.currentTrack?.id !== incomingTrack.id &&
        (this.activeDeck === incomingDeckId ||
          this.transitioningIntoTrackId === this.currentTrack?.id) &&
        isSameTrackStreamUrl(incoming.src, this.currentTrack?.streamUrl);
      if (!reusedByCurrentOp) {
        incoming.pause();
        try {
          incoming.volume = 0;
        } catch {
          // ignore
        }
        this.setDeckCrossfadeGain(incomingDeckId, 0);
      }
    };

    Promise.resolve(incoming.play())
      .then(() => {
        incomingPlayResolved = true;
        if (opId !== this.playbackOpId || !this.isTransitioning) {
          silenceIfStaleIncoming();
        }
      })
      .catch((err) => {
        if (opId !== this.playbackOpId) {
          silenceIfStaleIncoming();
          return;
        }
        const errName = err instanceof Error ? err.name : "";
        if (errName !== "NotAllowedError" && errName !== "AbortError" && incomingCorsOrigin) {
          this.corsBlockedOrigins.add(incomingCorsOrigin);
          if (this.isTransitioning && this.nextTrack?.id === incomingTrack.id) {
            this.standbyCorsFailed = true;
            outgoing.volume = this.getDeckNominalVolume();
            this.resetMyxerDspState();
            this.assertDeckNeutral(outgoingDeckId);
          }
        }
      });

    const fadeSec = Math.max(1.2, plan.crossfadeSecs);
    const steps = plan.move === "hard_cut" ? 24 : 40;
    const intervalMs = (fadeSec * 1000) / steps;
    let step = 0;
    let bassSwapped = false;

    this.clearFadeTimer();
    this.fadeTimer = window.setInterval(() => {
      if (!this.isTransitioning || opId !== this.playbackOpId) {
        this.clearFadeTimer();
        if (opId !== this.playbackOpId) {
          silenceIfStaleIncoming();
        }
        return;
      }

      // Zero Dead-Air & Slow-Load Grace Gate:
      // Never start ramping or prematurely skip while the incoming deck is still actively
      // buffering a slow track (e.g. lossless FLAC over WAN). Hold outgoing at 100% until
      // incoming.play() resolves AND has audio data (readyState >= 2), up to 12s grace.
      const waitedMs = Date.now() - transitionStartedAt;
      const incomingReady = incomingPlayResolved && incoming.readyState >= 2;
      const incomingStillLoading =
        !incomingReady && incoming.networkState !== 3 /* NETWORK_NO_SOURCE */;
      if (!this.standbyCorsFailed && step === 0 && incomingStillLoading) {
        const outRemaining =
          Number.isFinite(outgoing.duration) && outgoing.duration > 0
            ? outgoing.duration - outgoing.currentTime
            : 10;
        if (waitedMs < 12_000 && outRemaining > 0.35) {
          return;
        }
        // If outgoing reached its end while incoming is still buffering, pause outgoing
        // cleanly and keep waiting up to 15s rather than skipping the slow-loading track.
        if (waitedMs < 15_000) {
          if (!outgoing.paused && outRemaining <= 0.35) {
            outgoing.pause();
          }
          return;
        }
      }

      // Guard final handoff: do not promote & fire onTrackEnded while incoming still has no data
      if (
        !this.standbyCorsFailed &&
        step >= steps - 1 &&
        incomingStillLoading &&
        waitedMs < 15_000
      ) {
        return;
      }

      step++;
      const p = Math.min(1, step / steps);
      const nominalVol = this.getDeckNominalVolume();

      if (this.standbyCorsFailed) {
        outgoing.volume = nominalVol;
        incoming.volume = 0;
        this.setDeckCrossfadeGain(outgoingDeckId, 1.0);
        this.setDeckCrossfadeGain(incomingDeckId, 0.0);
        this.resetMyxerDspState();
      } else {
        // Compute silky zero-echo S-curve equal-power crossfade across all blend moves
        const s = 0.5 - 0.5 * Math.cos(Math.PI * p);
        let outCurve = Math.cos(s * Math.PI * 0.5);
        let inCurve = Math.sin(s * Math.PI * 0.5);

        if (plan.move === "hard_cut") {
          // Crisp overlapping Power Drop switch (zero silent gap, smooth decisive handoff)
          outCurve = Math.cos(Math.min(1, p * 1.05) * Math.PI * 0.5);
          inCurve = Math.sin(Math.min(1, p * 1.1) * Math.PI * 0.5);
        }

        if (myxerWebAudioActive) {
          outgoing.volume = 1;
          incoming.volume = 1;
        } else {
          outgoing.volume = outCurve * nominalVol;
          incoming.volume = inCurve * nominalVol;
        }
        this.setDeckCrossfadeGain(outgoingDeckId, outCurve);
        this.setDeckCrossfadeGain(incomingDeckId, inCurve);

        if (this.myxerLoopGain) {
          this.setAudioParamSmooth(this.myxerLoopGain.gain, Math.max(0, 0.55 * (1 - p)), 0.04);
        }

        // Smooth <160 Hz Sub-Bass Glide (180ms time constant, -9 dB — silky handoff with zero thump)
        if (!bassSwapped && p >= plan.bassSwapAtFraction) {
          bassSwapped = true;
          this.setDeckIsoBands(outgoingDeckId, -9, safeVocalDuckDb, 0, 0.18);
          this.setDeckIsoBands(incomingDeckId, 0, 0, 0, 0.18);
        } else if (!bassSwapped && safeVocalDuckDb < 0 && p >= 0.25) {
          this.setDeckIsoBands(outgoingDeckId, 0, safeVocalDuckDb, 0, 0.12);
        }

        // Glide playbackRate smoothly back to native 1.0x across p = 0.55..1.0 INSIDE the fade
        // so solo playback is 100% native 1.0x PCM with zero mid-verse WSOLA brightness snap!
        if (needsMyxerTempo && p >= 0.55) {
          const rp = Math.min(1, (p - 0.55) / 0.45);
          const curRate = entryRate + (this.playbackSpeed - entryRate) * rp;
          this.setElementPlaybackRate(incoming, curRate);
        }
      }

      this.autoMixStatus = {
        outgoingBpm: plan.outgoingBpm ?? undefined,
        incomingBpm: plan.incomingBpm ?? undefined,
        stretchRatio: plan.initialPlaybackRate,
        progressPct: Math.round(p * 100),
        eqSweep: plan.move !== "hard_cut",
        compatibilityScore: plan.compatibilityScore,
        cueInSec: plan.cueInSec,
        myxerMove: plan.move,
        myxerLabel: plan.label,
        preset: plan.preset,
      };
      this.emit();

      if (step >= steps) {
        this.clearFadeTimer();
        this.setElementPlaybackRate(incoming, this.playbackSpeed);
        incoming.volume = this.getDeckNominalVolume();

        const handedOff = this.nextTrack;
        const handedOffCorsOrigin = handedOff?.streamUrl
          ? getCrossOriginKey(handedOff.streamUrl)
          : null;
        const needsCorsFallback = Boolean(
          this.standbyCorsFailed ||
            (handedOffCorsOrigin && this.corsBlockedOrigins.has(handedOffCorsOrigin))
        );

        this.latchLastEffectiveLufs(this.deckEffectiveLufs[outgoingDeckId]);
        this.standbyCorsFailed = false;
        this.activeDeck = incomingDeckId;
        this.currentTrack = handedOff;
        this.nextTrack = null;
        this.nextMyxerPlan = null;
        this.syncUntaggedLoudnessState(true);
        this.setDeckCrossfadeGain(incomingDeckId, 1.0);
        this.applyReplayGainToDecks();
        this.resetMyxerDspState();
        this.assertDeckNeutral(incomingDeckId);
        this.silenceNonActiveDecks(incomingDeckId);
        this.assertDeckNeutral(outgoingDeckId);
        this.isTransitioning = false;
        this.autoMixStatus = null;

        if (needsCorsFallback && handedOff) {
          incoming.pause();
          this.handedOffTrackId = null;
          const opIdBeforeCallback = this.playbackOpId;
          try {
            this.onTrackEndedCallback?.();
          } finally {
            this.handedOffTrackId = null;
          }
          if (this.playbackOpId === opIdBeforeCallback && this.currentTrack?.id === handedOff.id) {
            void this.playViaFallbackDeck(
              handedOff,
              ++this.playbackOpId,
              this.wantsPlay || this.isPlaying,
              0
            );
          }
        } else {
          this.handedOffTrackId = handedOff?.id ?? null;
          try {
            this.onTrackEndedCallback?.();
          } finally {
            this.handedOffTrackId = null;
          }
        }
      }
    }, intervalMs);
  }

  private startDemoTimer() {
    this.stopDemoTimer();
    this.demoTimer = window.setInterval(() => {
      if (!this.currentTrack || !this.isPlaying) return;
      this.demoCurrentTime += 0.25 * this.playbackSpeed;
      const dur = this.currentTrack.durationSecs || 180;
      const plan = computeAutoMixPlan(
        this.transitionMode,
        this.currentTrack.bpm,
        this.nextTrack?.bpm,
        this.autoMixDurationSec
      );
      const remaining = dur - this.demoCurrentTime;

      if (
        this.repeatMode !== "one" &&
        plan.crossfadeSecs > 0 &&
        remaining <= plan.crossfadeSecs &&
        remaining > 0
      ) {
        const p = Math.min(1, Math.max(0, 1 - remaining / plan.crossfadeSecs));
        this.isTransitioning = true;
        this.autoMixStatus = {
          outgoingBpm: this.currentTrack.bpm,
          incomingBpm: this.nextTrack?.bpm,
          stretchRatio: plan.stretchRatio + (1 - plan.stretchRatio) * p,
          progressPct: Math.round(p * 100),
          eqSweep: plan.eqSweep,
          compatibilityScore: plan.compatibilityScore,
        };
      } else {
        this.isTransitioning = false;
        this.autoMixStatus = null;
      }

      if (this.demoCurrentTime >= dur) {
        this.demoCurrentTime = 0;
        this.isTransitioning = false;
        this.autoMixStatus = null;
        this.activeDeck = this.activeDeck === "A" ? "B" : "A";
        this.onTrackEndedCallback?.();
      } else {
        this.emit();
      }
    }, 250);
  }

  private stopDemoTimer() {
    if (this.demoTimer !== null) {
      window.clearInterval(this.demoTimer);
      this.demoTimer = null;
    }
  }

  private clearFadeTimer() {
    if (this.fadeTimer !== null) {
      window.clearInterval(this.fadeTimer);
      this.fadeTimer = null;
    }
  }

  private ensureMprisKeepaliveAudio(): HTMLAudioElement | null {
    if (this.mprisKeepaliveAudio) {
      if (
        typeof document !== "undefined" &&
        document.body &&
        !this.mprisKeepaliveAudio.isConnected
      ) {
        document.body.appendChild(this.mprisKeepaliveAudio);
      }
      return this.mprisKeepaliveAudio;
    }
    if (typeof Audio === "undefined" || typeof btoa === "undefined") return null;
    try {
      // 0.2 seconds of 44.1kHz mono 16-bit signed PCM ultrasonic 19.5kHz sine at -50dBFS (~104 LSB).
      // Pure digital silence is ignored by Chromium's AudioStreamMonitor (-72dBFS silence floor),
      // causing MediaSessionService / Linux MPRIS2 / Windows SMTC to drop audio focus while
      // Native Rust Audio outputs directly to cpal. 19.5kHz at -50dBFS is inaudible to humans,
      // loops seamlessly (exactly 3900 cycles in 0.2s), and reliably maintains OS media focus.
      const sampleRate = 44100;
      const numSamples = 8820; // 0.2s
      const dataBytes = numSamples * 2;
      const buffer = new Uint8Array(44 + dataBytes);
      const view = new DataView(buffer.buffer);
      const writeStr = (offset: number, str: string) => {
        for (let i = 0; i < str.length; i++) buffer[offset + i] = str.charCodeAt(i);
      };
      writeStr(0, "RIFF");
      view.setUint32(4, 36 + dataBytes, true);
      writeStr(8, "WAVE");
      writeStr(12, "fmt ");
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true); // PCM
      view.setUint16(22, 1, true); // Mono
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 2, true); // byteRate = sampleRate * channels * bitsPerSample/8
      view.setUint16(32, 2, true); // blockAlign
      view.setUint16(34, 16, true); // 16-bit signed PCM
      writeStr(36, "data");
      view.setUint32(40, dataBytes, true);
      const freqHz = 19500;
      const peakAmplitude = 104; // ~-50 dBFS peak (-53 dBFS RMS)
      const twoPiFOverSr = (2 * Math.PI * freqHz) / sampleRate;
      for (let i = 0; i < numSamples; i++) {
        const sample = Math.round(Math.sin(i * twoPiFOverSr) * peakAmplitude);
        view.setInt16(44 + i * 2, sample, true);
      }
      let binary = "";
      for (let i = 0; i < buffer.length; i++) binary += String.fromCharCode(buffer[i]);
      const audio = new Audio(`data:audio/wav;base64,${btoa(binary)}`);
      audio.loop = true;
      audio.muted = false;
      audio.volume = 1;
      audio.preload = "auto";
      if (typeof document !== "undefined" && document.body) {
        audio.style.display = "none";
        audio.setAttribute("aria-hidden", "true");
        audio.dataset.gamifyMprisKeepalive = "1";
        document.body.appendChild(audio);
      }
      this.mprisKeepaliveAudio = audio;
      return audio;
    } catch {
      return null;
    }
  }

  private syncOsMediaSession(currentTime: number, duration: number, force = false) {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;

    const desiredState: MediaSessionPlaybackState = !this.currentTrack
      ? "none"
      : this.isPlaying
        ? "playing"
        : "paused";

    const stateChanged = desiredState !== this.lastMediaSessionState;
    if (stateChanged || force) {
      this.lastMediaSessionState = desiredState;
      try {
        navigator.mediaSession.playbackState = desiredState;
      } catch {
        // ignore unsupported browser
      }
    }

    // Keep OS media controls (Linux MPRIS2 / Windows SMTC) alive when Native Rust Audio is active
    if (this.usingNativeRust && this.isPlaying) {
      const keepalive = this.ensureMprisKeepaliveAudio();
      if (keepalive && keepalive.paused) {
        keepalive.play().catch(() => {});
      }
    } else if (this.mprisKeepaliveAudio && !this.mprisKeepaliveAudio.paused) {
      this.mprisKeepaliveAudio.pause();
    }

    const now = Date.now();
    if (
      (force || stateChanged || now - this.lastMediaSessionPosSyncAt >= 1000) &&
      this.currentTrack &&
      Number.isFinite(duration) &&
      duration > 0
    ) {
      const synced = applyMediaSessionPositionState({
        duration,
        playbackRate: this.playbackSpeed || 1,
        position: currentTime,
      });
      if (synced) {
        this.lastMediaSessionPosSyncAt = now;
      }
    }
  }

  private updateMediaSession(track: Track, initialPositionSec = 0) {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    if (typeof MediaMetadata !== "undefined") {
      const artwork: MediaImage[] = track.coverArtUrl
        ? [
            { src: track.coverArtUrl, sizes: "192x192" },
            { src: track.coverArtUrl, sizes: "512x512" },
          ]
        : [];
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: track.album,
        artwork,
      });
    }
    this.syncOsMediaSession(initialPositionSec, track.durationSecs || 0, true);
  }

  private emitDsp() {
    const dspSnapshot = this.getDspSnapshot();
    for (const listener of this.dspListeners) {
      listener(dspSnapshot);
    }
  }

  private emit() {
    const active = this.getActiveElement();
    const currentTime = this.usingNativeRust
      ? this.nativePositionSec
      : this.currentTrack?.streamUrl
        ? active.currentTime
        : this.demoCurrentTime;
    const duration = this.usingNativeRust
      ? this.nativeDurationSec || this.currentTrack?.durationSecs || 0
      : this.currentTrack?.streamUrl && Number.isFinite(active.duration)
        ? active.duration
        : this.currentTrack?.durationSecs ?? 0;
    const dspSnapshot = this.getDspSnapshot();
    this.syncOsMediaSession(currentTime, duration);

    // Periodically measure real psychoacoustic energy (Loudness + Spectral Centroid + Spectral Flux)
    // during active playback body (skip first/last 5s fade zones).
    if (
      this.isPlaying &&
      !this.isTransitioning &&
      this.currentTrack?.id &&
      currentTime >= 5 &&
      (duration <= 15 || currentTime <= duration - 5)
    ) {
      const nowMs = Date.now();
      if (nowMs - this.lastAcousticSampleAt >= 1500) {
        this.lastAcousticSampleAt = nowMs;
        const fft = this.getFrequencyData();
        if (fft) {
          recordLiveAcousticSample(this.currentTrack.id, fft);
        }
      }
    }

    for (const listener of this.listeners) {
      listener({
        currentTime,
        duration,
        isPlaying: this.isPlaying,
        isTransitioning: this.isTransitioning,
        isPreparingTransition: Boolean(this.transitioningIntoTrackId),
        activeDeck: this.activeDeck,
        autoMixStatus: this.autoMixStatus,
        nextMyxerPreview: this.getNextMyxerPreview(),
        dspSnapshot,
      });
    }
    for (const listener of this.dspListeners) {
      listener(dspSnapshot);
    }
  }
}

export const audioEngine = new DualDeckAudioEngine();
