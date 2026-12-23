import type { Track } from "../types/music";
import { estimatePerceivedEnergy } from "./acousticEnergy";

export type ParametricFilterType =
  | "peaking"
  | "lowshelf"
  | "highshelf"
  | "highpass"
  | "lowpass"
  | "notch";

export interface ParametricBand {
  id: string;
  enabled: boolean;
  type: ParametricFilterType;
  frequency: number; // 20..20000 Hz
  gainDb: number; // -24..+24 dB
  q: number; // 0.1..18
}

export interface AutoEqProfile {
  name: string;
  preampDb: number;
  bands: ParametricBand[];
}

export const DEFAULT_PARAMETRIC_BANDS: ParametricBand[] = [
  { id: "p1", enabled: true, type: "lowshelf", frequency: 80, gainDb: 0, q: 0.71 },
  { id: "p2", enabled: true, type: "peaking", frequency: 200, gainDb: 0, q: 1.0 },
  { id: "p3", enabled: true, type: "peaking", frequency: 500, gainDb: 0, q: 1.2 },
  { id: "p4", enabled: true, type: "peaking", frequency: 1200, gainDb: 0, q: 1.4 },
  { id: "p5", enabled: true, type: "peaking", frequency: 3000, gainDb: 0, q: 1.4 },
  { id: "p6", enabled: true, type: "peaking", frequency: 6000, gainDb: 0, q: 2.0 },
  { id: "p7", enabled: true, type: "highshelf", frequency: 10000, gainDb: 0, q: 0.71 },
];

export const BUILTIN_AUTOEQ_PROFILES: AutoEqProfile[] = [
  {
    name: "Sony WH-1000XM5 (Harman)",
    preampDb: -5.4,
    bands: [
      { id: "xm5-1", enabled: true, type: "lowshelf", frequency: 105, gainDb: -4.2, q: 0.71 },
      { id: "xm5-2", enabled: true, type: "peaking", frequency: 230, gainDb: -3.1, q: 0.9 },
      { id: "xm5-3", enabled: true, type: "peaking", frequency: 980, gainDb: 2.2, q: 1.6 },
      { id: "xm5-4", enabled: true, type: "peaking", frequency: 2650, gainDb: 4.5, q: 1.9 },
      { id: "xm5-5", enabled: true, type: "peaking", frequency: 5400, gainDb: -2.4, q: 3.1 },
      { id: "xm5-6", enabled: true, type: "highshelf", frequency: 10000, gainDb: 2.8, q: 0.71 },
    ],
  },
  {
    name: "AirPods Pro 2 (Harman)",
    preampDb: -3.8,
    bands: [
      { id: "app2-1", enabled: true, type: "lowshelf", frequency: 85, gainDb: 1.8, q: 0.71 },
      { id: "app2-2", enabled: true, type: "peaking", frequency: 190, gainDb: -1.6, q: 1.1 },
      { id: "app2-3", enabled: true, type: "peaking", frequency: 1400, gainDb: -1.2, q: 1.8 },
      { id: "app2-4", enabled: true, type: "peaking", frequency: 3100, gainDb: 2.9, q: 2.1 },
      { id: "app2-5", enabled: true, type: "peaking", frequency: 6800, gainDb: -2.0, q: 3.5 },
      { id: "app2-6", enabled: true, type: "highshelf", frequency: 11000, gainDb: 1.5, q: 0.71 },
    ],
  },
  {
    name: "Sennheiser HD 650 (Harman)",
    preampDb: -6.1,
    bands: [
      { id: "hd650-1", enabled: true, type: "lowshelf", frequency: 105, gainDb: 5.5, q: 0.71 },
      { id: "hd650-2", enabled: true, type: "peaking", frequency: 185, gainDb: -2.1, q: 0.85 },
      { id: "hd650-3", enabled: true, type: "peaking", frequency: 1250, gainDb: -1.4, q: 1.7 },
      { id: "hd650-4", enabled: true, type: "peaking", frequency: 3500, gainDb: -1.6, q: 2.5 },
      { id: "hd650-5", enabled: true, type: "peaking", frequency: 5800, gainDb: 2.4, q: 3.0 },
      { id: "hd650-6", enabled: true, type: "highshelf", frequency: 10000, gainDb: 2.2, q: 0.71 },
    ],
  },
  {
    name: "Audio-Technica ATH-M50x (Harman)",
    preampDb: -4.9,
    bands: [
      { id: "m50x-1", enabled: true, type: "lowshelf", frequency: 95, gainDb: -2.5, q: 0.71 },
      { id: "m50x-2", enabled: true, type: "peaking", frequency: 260, gainDb: 2.6, q: 1.2 },
      { id: "m50x-3", enabled: true, type: "peaking", frequency: 1650, gainDb: -2.0, q: 1.9 },
      { id: "m50x-4", enabled: true, type: "peaking", frequency: 4100, gainDb: 3.8, q: 2.4 },
      { id: "m50x-5", enabled: true, type: "peaking", frequency: 8200, gainDb: -3.2, q: 4.0 },
      { id: "m50x-6", enabled: true, type: "highshelf", frequency: 11500, gainDb: 1.4, q: 0.71 },
    ],
  },
  {
    name: "Beyerdynamic DT 770 Pro (Harman)",
    preampDb: -5.8,
    bands: [
      { id: "dt770-1", enabled: true, type: "lowshelf", frequency: 90, gainDb: 2.4, q: 0.71 },
      { id: "dt770-2", enabled: true, type: "peaking", frequency: 210, gainDb: 3.4, q: 1.4 },
      { id: "dt770-3", enabled: true, type: "peaking", frequency: 3900, gainDb: 3.6, q: 2.2 },
      { id: "dt770-4", enabled: true, type: "peaking", frequency: 6100, gainDb: -3.8, q: 4.2 },
      { id: "dt770-5", enabled: true, type: "peaking", frequency: 8600, gainDb: -5.2, q: 4.5 },
      { id: "dt770-6", enabled: true, type: "highshelf", frequency: 12000, gainDb: -1.5, q: 0.71 },
    ],
  },
];

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function normalizeWebAudioBiquadType(code: unknown): ParametricFilterType {
  if (typeof code !== "string") return "peaking";
  const trimmed = code.trim();
  const lower = trimmed.toLowerCase();
  if (
    lower === "lowshelf" ||
    lower === "low_shelf" ||
    lower === "low-shelf" ||
    lower === "ls" ||
    lower === "lsc" ||
    lower === "lsq"
  ) {
    return "lowshelf";
  }
  if (
    lower === "highshelf" ||
    lower === "high_shelf" ||
    lower === "high-shelf" ||
    lower === "hs" ||
    lower === "hsc" ||
    lower === "hsq"
  ) {
    return "highshelf";
  }
  if (
    lower === "highpass" ||
    lower === "high_pass" ||
    lower === "high-pass" ||
    lower === "hp" ||
    lower === "hpf" ||
    lower === "hpq"
  ) {
    return "highpass";
  }
  if (
    lower === "lowpass" ||
    lower === "low_pass" ||
    lower === "low-pass" ||
    lower === "lp" ||
    lower === "lpf" ||
    lower === "lpq"
  ) {
    return "lowpass";
  }
  if (lower === "notch" || lower === "no") {
    return "notch";
  }
  return "peaking";
}

function mapFilterCode(code: string): ParametricFilterType {
  return normalizeWebAudioBiquadType(code);
}

export interface RbjBiquadCoefficients {
  b0: number;
  b1: number;
  b2: number;
  a0: number;
  a1: number;
  a2: number;
}

/**
 * Computes normalized RBJ Audio-EQ-Cookbook biquad coefficients for all 6 parametric filter types:
 * peaking, lowshelf, highshelf, highpass, lowpass, and notch.
 */
export function computeRbjBiquadCoefficients(
  band: Pick<ParametricBand, "enabled" | "type" | "frequency" | "gainDb" | "q">,
  sampleRate = 48_000
): RbjBiquadCoefficients {
  const identity: RbjBiquadCoefficients = { b0: 1, b1: 0, b2: 0, a0: 1, a1: 0, a2: 0 };
  if (!band || !band.enabled) return identity;
  const sr = Number.isFinite(sampleRate) ? Math.max(8_000, sampleRate) : 48_000;
  if (!Number.isFinite(band.frequency)) {
    return identity;
  }
  // Clamp frequency strictly to [20 Hz, 0.49 * sampleRate] and Q >= 0.05 so Nyquist/zero-Q never produces unstable poles
  const f0 = clamp(band.frequency, 20, Math.max(20, sr * 0.49));
  const q = clamp(Number.isFinite(band.q) ? band.q : 0.707, 0.05, 18);
  const gainDb = clamp(Number.isFinite(band.gainDb) ? band.gainDb : 0, -24, 24);
  const filterType = normalizeWebAudioBiquadType(band.type);

  const w0 = (2 * Math.PI * f0) / sr;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * q);

  let b0 = 1;
  let b1 = 0;
  let b2 = 0;
  let a0 = 1;
  let a1 = 0;
  let a2 = 0;

  if (filterType === "peaking") {
    if (Math.abs(gainDb) < 0.01) return identity;
    const A = Math.pow(10, gainDb / 40);
    b0 = 1 + alpha * A;
    b1 = -2 * cosW0;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cosW0;
    a2 = 1 - alpha / A;
  } else if (filterType === "lowshelf") {
    if (Math.abs(gainDb) < 0.01) return identity;
    const A = Math.pow(10, gainDb / 40);
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha);
    b1 = 2 * A * (A - 1 - (A + 1) * cosW0);
    b2 = A * (A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha);
    a0 = A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha;
    a1 = -2 * (A - 1 + (A + 1) * cosW0);
    a2 = A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha;
  } else if (filterType === "highshelf") {
    if (Math.abs(gainDb) < 0.01) return identity;
    const A = Math.pow(10, gainDb / 40);
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha);
    b1 = -2 * A * (A - 1 + (A + 1) * cosW0);
    b2 = A * (A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha);
    a0 = A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha;
    a1 = 2 * (A - 1 - (A + 1) * cosW0);
    a2 = A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha;
  } else if (filterType === "highpass") {
    b0 = (1 + cosW0) * 0.5;
    b1 = -(1 + cosW0);
    b2 = (1 + cosW0) * 0.5;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  } else if (filterType === "lowpass") {
    b0 = (1 - cosW0) * 0.5;
    b1 = 1 - cosW0;
    b2 = (1 - cosW0) * 0.5;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  } else if (filterType === "notch") {
    b0 = 1;
    b1 = -2 * cosW0;
    b2 = 1;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  }

  if (!Number.isFinite(a0) || Math.abs(a0) < 1e-12) return identity;
  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = a1 / a0;
  const na2 = a2 / a0;
  if (
    !Number.isFinite(nb0) ||
    !Number.isFinite(nb1) ||
    !Number.isFinite(nb2) ||
    !Number.isFinite(na1) ||
    !Number.isFinite(na2)
  ) {
    return identity;
  }
  return {
    b0: nb0,
    b1: nb1,
    b2: nb2,
    a0: 1,
    a1: na1,
    a2: na2,
  };
}

/**
 * Evaluates the exact digital magnitude response (in dB) of a parametric band at `freqHz`.
 */
export function evaluateParametricBandGainDb(
  band: Pick<ParametricBand, "enabled" | "type" | "frequency" | "gainDb" | "q">,
  freqHz: number,
  sampleRate = 48_000
): number {
  const sr = Number.isFinite(sampleRate) ? Math.max(8_000, sampleRate) : 48_000;
  if (!Number.isFinite(freqHz)) return 0;
  const c = computeRbjBiquadCoefficients(band, sr);
  const w = (2 * Math.PI * clamp(freqHz, 1, sr * 0.499)) / sr;
  const cw = Math.cos(w);
  const sw = Math.sin(w);
  const c2w = Math.cos(2 * w);
  const s2w = Math.sin(2 * w);

  const numRe = c.b0 + c.b1 * cw + c.b2 * c2w;
  const numIm = -(c.b1 * sw + c.b2 * s2w);
  const denRe = c.a0 + c.a1 * cw + c.a2 * c2w;
  const denIm = -(c.a1 * sw + c.a2 * s2w);

  const numSq = numRe * numRe + numIm * numIm;
  const denSq = Math.max(1e-12, denRe * denRe + denIm * denIm);
  return 10 * Math.log10(Math.max(1e-12, numSq / denSq));
}

/**
 * Parses standard AutoEQ / Squiglink / EqualizerAPO ParametricEQ `.txt` text:
 *   Preamp: -6.2 dB
 *   Filter 1: ON PK Fc 105 Hz Gain -2.3 dB Q 0.71
 *   Filter 2: ON LSC Fc 105 Hz Gain 5.5 dB Q 0.70
 */
export function parseAutoEqText(rawText: string, fallbackName = "AutoEQ Import"): AutoEqProfile | null {
  if (!rawText || typeof rawText !== "string") return null;
  const lines = rawText.split(/\r?\n/);
  let preampDb = 0;
  let parsedName = fallbackName;
  const bands: ParametricBand[] = [];

  for (const lineRaw of lines) {
    const line = lineRaw.trim();
    if (!line) continue;

    // Optional comment header carrying headphone name
    if (line.startsWith("#")) {
      const candidate = line.replace(/^#+\s*/, "").trim();
      if (candidate.length >= 2 && candidate.length <= 64 && parsedName === fallbackName) {
        parsedName = candidate;
      }
      continue;
    }

    const preampMatch = line.match(/^Preamp:\s*([+-]?\d+(?:\.\d+)?)\s*dB/i);
    if (preampMatch) {
      const val = Number(preampMatch[1]);
      if (Number.isFinite(val)) preampDb = clamp(val, -24, 24);
      continue;
    }

    const filterMatch = line.match(
      /^Filter\s*\d*\s*:\s*(ON|OFF)\s+(PK|PEAKING|LSC|LSQ|LS|LOWSHELF|HSC|HSQ|HS|HIGHSHELF|HPQ|HPF|HP|HIGHPASS|LPQ|LPF|LP|LOWPASS|NO|NOTCH)\s+Fc\s+(\d+(?:\.\d+)?)\s*Hz(?:\s+Gain\s+([+-]?\d+(?:\.\d+)?)\s*dB)?(?:\s+Q\s+(\d+(?:\.\d+)?))?/i
    );
    if (filterMatch && bands.length < 10) {
      const enabled = filterMatch[1].toUpperCase() === "ON";
      const type = mapFilterCode(filterMatch[2]);
      const freq = Number(filterMatch[3]);
      const gain = filterMatch[4] !== undefined ? Number(filterMatch[4]) : 0;
      const q = filterMatch[5] !== undefined ? Number(filterMatch[5]) : 0.71;
      if (Number.isFinite(freq) && Number.isFinite(gain) && Number.isFinite(q)) {
        bands.push({
          id: `autoeq-${bands.length + 1}`,
          enabled,
          type,
          frequency: Math.round(clamp(freq, 20, 20000)),
          gainDb: Math.round(clamp(gain, -24, 24) * 10) / 10,
          q: Math.round(clamp(q, 0.05, 18) * 100) / 100,
        });
      }
    }
  }

  if (bands.length === 0) return null;
  return {
    name: parsedName,
    preampDb: Math.round(preampDb * 10) / 10,
    bands,
  };
}

/**
 * Generates a deterministic, musically shaped waveform bar array (`0.12..1.0`)
 * for a track so the Waveform Seekbar renders instantaneously without full-file decoding.
 */
export function generateTrackWaveformBars(track: Track | null | undefined, barCount = 72): number[] {
  const count = Math.max(16, Math.min(160, Math.round(barCount)));
  const seedStr = track ? `${track.id}:${track.title}:${track.artist}:${track.durationSecs}` : "idle";
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }

  const nextRand = () => {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    return ((h >>> 0) % 1000) / 1000;
  };

  const energyFactor = clamp((estimatePerceivedEnergy(track) - 10) / 85, 0, 1);
  const bars: number[] = [];

  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    // Musical song structure envelope: intro ramp -> verse -> chorus peak -> bridge -> final chorus -> outro
    const intro = Math.min(1, t / 0.08);
    const outro = Math.min(1, (1 - t) / 0.08);
    const structure =
      0.58 +
      0.24 * Math.sin(t * Math.PI * 3.1 - 0.5) +
      0.14 * Math.cos(t * Math.PI * 7.2 + energyFactor * 2.0);
    const transient = 0.25 + 0.75 * nextRand();
    const raw = (0.35 + 0.65 * structure) * (0.65 + 0.35 * transient) * Math.min(intro, outro);
    const energyLift = 0.82 + energyFactor * 0.24;
    bars.push(Math.round(clamp(raw * energyLift, 0.14, 1.0) * 100) / 100);
  }

  return bars;
}
