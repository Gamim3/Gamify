import type {
  LyricLine,
  MyxerMoveKind,
  MyxerStylePreset,
  MyxerTrackAnalysis,
  MyxerTransitionPlan,
  MyxerTuning,
  Track,
} from "../types/music";

export const MYXER_ANALYSIS_STORAGE_KEY = "emify_myxer_analysis_v1";
export const MYXER_PRESET_STORAGE_KEY = "emify_myxer_preset_v1";
export const MYXER_TUNING_STORAGE_KEY = "emify_myxer_tuning_v1";

export const DEFAULT_MYXER_TUNING: MyxerTuning = {
  earlyMixWindowSec: 10,
  smoothnessSec: 7,
  trimLongIntros: "auto",
};

export function sanitizeMyxerTuning(raw?: Partial<MyxerTuning> | null): MyxerTuning {
  const early =
    typeof raw?.earlyMixWindowSec === "number" && Number.isFinite(raw.earlyMixWindowSec)
      ? Math.max(0, Math.min(24, Math.round(raw.earlyMixWindowSec)))
      : DEFAULT_MYXER_TUNING.earlyMixWindowSec;
  const smooth =
    typeof raw?.smoothnessSec === "number" && Number.isFinite(raw.smoothnessSec)
      ? Math.max(3, Math.min(14, Math.round(raw.smoothnessSec * 2) / 2))
      : DEFAULT_MYXER_TUNING.smoothnessSec;
  const trim =
    raw?.trimLongIntros === "off" || raw?.trimLongIntros === "on" || raw?.trimLongIntros === "auto"
      ? raw.trimLongIntros
      : DEFAULT_MYXER_TUNING.trimLongIntros;
  return { earlyMixWindowSec: early, smoothnessSec: smooth, trimLongIntros: trim };
}

export function loadSavedMyxerTuning(): MyxerTuning {
  try {
    const raw = localStorage.getItem(MYXER_TUNING_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MYXER_TUNING };
    return sanitizeMyxerTuning(JSON.parse(raw) as Partial<MyxerTuning>);
  } catch {
    return { ...DEFAULT_MYXER_TUNING };
  }
}

export function saveMyxerTuning(tuning: MyxerTuning): void {
  try {
    localStorage.setItem(MYXER_TUNING_STORAGE_KEY, JSON.stringify(sanitizeMyxerTuning(tuning)));
  } catch {
    // ignore storage errors
  }
}
const MAX_CACHED_ANALYSES = 1500;

export const MYXER_PRESET_LABELS: Record<MyxerStylePreset, string> = {
  dynamic: "Smart Auto",
  vocal_relay: "Vocal Relay",
  club_smooth: "Club Beatlock",
  radio_tight: "Radio Drive",
  velvet_fade: "Velvet Lounge",
  power_drop: "Power Drop",
};

export const MYXER_PRESET_DESCRIPTIONS: Record<MyxerStylePreset, string> = {
  dynamic: "Adaptive ramp-down jump-in, ±7% beatlock & vocal-relay sub-bass swaps with zero echo",
  vocal_relay: "Trims long empty intros and ties Track B's first vocal right after Track A's last line",
  club_smooth: "Longer 8-bar phase-locked blends (up to ±8% BPM) with punchy downbeat sub-bass swaps",
  radio_tight: "Crisp 3–6s broadcast transitions right on the ramp-down knee so momentum never dips",
  velvet_fade: "Pure 1.0× natural pitch energy-riding S-curve fade with warm sub-bass handoff",
  power_drop: "Snappy 1–2 bar downbeat phrase switch right after Track A's final hook or vocal",
};

interface PresetConfig {
  maxStretchFrac: number;
  targetBlendBars: number;
  minBlendSec: number;
  maxBlendSec: number;
  maxEarlyWindowSec: number;
  postMixReturnBars: number;
  trimLongIntro: boolean;
}

const PRESET_CONFIGS: Record<MyxerStylePreset, PresetConfig> = {
  dynamic: {
    maxStretchFrac: 0.07,
    targetBlendBars: 5,
    minBlendSec: 4.5,
    maxBlendSec: 11.0,
    maxEarlyWindowSec: 14,
    postMixReturnBars: 8,
    trimLongIntro: false,
  },
  vocal_relay: {
    maxStretchFrac: 0.05,
    targetBlendBars: 4,
    minBlendSec: 4.0,
    maxBlendSec: 9.0,
    maxEarlyWindowSec: 16,
    postMixReturnBars: 6,
    trimLongIntro: true,
  },
  club_smooth: {
    maxStretchFrac: 0.08,
    targetBlendBars: 8,
    minBlendSec: 7.0,
    maxBlendSec: 14.0,
    maxEarlyWindowSec: 14,
    postMixReturnBars: 8,
    trimLongIntro: false,
  },
  radio_tight: {
    maxStretchFrac: 0.06,
    targetBlendBars: 4,
    minBlendSec: 3.5,
    maxBlendSec: 7.0,
    maxEarlyWindowSec: 16,
    postMixReturnBars: 6,
    trimLongIntro: true,
  },
  velvet_fade: {
    maxStretchFrac: 0.0,
    targetBlendBars: 6,
    minBlendSec: 6.0,
    maxBlendSec: 12.0,
    maxEarlyWindowSec: 12,
    postMixReturnBars: 0,
    trimLongIntro: false,
  },
  power_drop: {
    maxStretchFrac: 0.06,
    targetBlendBars: 2,
    minBlendSec: 2.2,
    maxBlendSec: 4.0,
    maxEarlyWindowSec: 14,
    postMixReturnBars: 4,
    trimLongIntro: true,
  },
};

export function loadSavedMyxerPreset(): MyxerStylePreset {
  try {
    const raw = localStorage.getItem(MYXER_PRESET_STORAGE_KEY);
    if (
      raw === "dynamic" ||
      raw === "vocal_relay" ||
      raw === "club_smooth" ||
      raw === "radio_tight" ||
      raw === "velvet_fade" ||
      raw === "power_drop"
    ) {
      return raw;
    }
    // Migrate legacy "vinyl_organic" preference seamlessly to zero-stretch "velvet_fade"
    if (raw === "vinyl_organic") {
      return "velvet_fade";
    }
  } catch {
    // ignore storage errors
  }
  return "dynamic";
}

export function saveMyxerPreset(preset: MyxerStylePreset): void {
  try {
    localStorage.setItem(MYXER_PRESET_STORAGE_KEY, preset);
  } catch {
    // ignore storage errors
  }
}

// ---------------------------------------------------------------------------
// Local LRU Cache for Track Beatgrid / Phrase / Vocal Analysis
// ---------------------------------------------------------------------------

let memCache: Map<string, MyxerTrackAnalysis> | null = null;

function makeCacheKey(trackId: string, durationSec: number): string {
  const durBucket = Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec) : 0;
  return `${trackId}:${durBucket}`;
}

function loadCacheMap(): Map<string, MyxerTrackAnalysis> {
  if (memCache) return memCache;
  memCache = new Map();
  try {
    const raw = localStorage.getItem(MYXER_ANALYSIS_STORAGE_KEY);
    if (!raw) return memCache;
    const parsed = JSON.parse(raw) as Record<string, MyxerTrackAnalysis>;
    if (parsed && typeof parsed === "object") {
      for (const [k, v] of Object.entries(parsed)) {
        if (v && typeof v.trackId === "string" && Number.isFinite(v.bpm)) {
          memCache.set(k, v);
        }
      }
    }
  } catch {
    // ignore corrupt cache
  }
  return memCache;
}

function persistCacheMap(map: Map<string, MyxerTrackAnalysis>): void {
  try {
    if (map.size > MAX_CACHED_ANALYSES) {
      const sorted = [...map.entries()].sort(
        (a, b) => (a[1].analyzedAt ?? 0) - (b[1].analyzedAt ?? 0)
      );
      const excess = map.size - MAX_CACHED_ANALYSES;
      for (let i = 0; i < excess; i++) {
        map.delete(sorted[i][0]);
      }
    }
    const obj: Record<string, MyxerTrackAnalysis> = {};
    for (const [k, v] of map.entries()) {
      obj[k] = v;
    }
    localStorage.setItem(MYXER_ANALYSIS_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // ignore quota errors
  }
}

interface NativeCatalogMyxerBridge {
  upsertMyxerAnalysis?: (
    trackId: string,
    durationSec: number,
    analysis: MyxerTrackAnalysis
  ) => Promise<void> | void;
  getMyxerAnalysis?: (
    trackId: string,
    durationSec?: number
  ) => Promise<MyxerTrackAnalysis | null> | MyxerTrackAnalysis | null;
}

function getNativeCatalogMyxerBridge(): NativeCatalogMyxerBridge | null {
  if (typeof window === "undefined") return null;
  const nativeObj = (
    window as unknown as {
      __GAMIFY_NATIVE__?: { catalog?: NativeCatalogMyxerBridge };
    }
  ).__GAMIFY_NATIVE__;
  const catalog = nativeObj?.catalog;
  if (
    catalog &&
    (typeof catalog.upsertMyxerAnalysis === "function" ||
      typeof catalog.getMyxerAnalysis === "function")
  ) {
    return catalog;
  }
  return null;
}

const nativeMyxerHydrateInFlight = new Set<string>();

export function getCachedMyxerAnalysis(
  trackId: string | undefined,
  durationSec: number
): MyxerTrackAnalysis | null {
  if (!trackId) return null;
  const map = loadCacheMap();
  const key = makeCacheKey(trackId, durationSec);
  const hit = map.get(key);
  if (hit) {
    // Touch LRU timestamp in memory
    hit.analyzedAt = Date.now();
    return hit;
  }
  // When native SQLite catalog is available, opportunistically hydrate into memCache in the background
  const bridge = getNativeCatalogMyxerBridge();
  if (bridge?.getMyxerAnalysis && !nativeMyxerHydrateInFlight.has(key)) {
    nativeMyxerHydrateInFlight.add(key);
    void Promise.resolve(bridge.getMyxerAnalysis(trackId, durationSec))
      .then((row) => {
        if (row && typeof row.trackId === "string" && Number.isFinite(row.bpm)) {
          loadCacheMap().set(key, { ...row, analyzedAt: row.analyzedAt ?? Date.now() });
        }
      })
      .catch(() => {})
      .finally(() => {
        nativeMyxerHydrateInFlight.delete(key);
      });
  }
  return null;
}

export async function hydrateCachedMyxerAnalysis(
  trackId: string | undefined,
  durationSec: number
): Promise<MyxerTrackAnalysis | null> {
  if (!trackId) return null;
  const memHit = getCachedMyxerAnalysis(trackId, durationSec);
  if (memHit) return memHit;
  const bridge = getNativeCatalogMyxerBridge();
  if (!bridge?.getMyxerAnalysis) return null;
  try {
    const row = await Promise.resolve(bridge.getMyxerAnalysis(trackId, durationSec));
    if (row && typeof row.trackId === "string" && Number.isFinite(row.bpm)) {
      const hydrated = { ...row, analyzedAt: row.analyzedAt ?? Date.now() };
      loadCacheMap().set(makeCacheKey(trackId, durationSec), hydrated);
      return hydrated;
    }
  } catch {
    // ignore native bridge errors
  }
  return null;
}

export function saveCachedMyxerAnalysis(analysis: MyxerTrackAnalysis): void {
  if (!analysis.trackId) return;
  const map = loadCacheMap();
  const entry: MyxerTrackAnalysis = {
    ...analysis,
    analyzedAt: Date.now(),
  };
  map.set(makeCacheKey(analysis.trackId, analysis.durationSec), entry);
  const bridge = getNativeCatalogMyxerBridge();
  if (bridge?.upsertMyxerAnalysis) {
    // Mirror to native SQLite catalog instead of bloating localStorage
    void Promise.resolve(
      bridge.upsertMyxerAnalysis(analysis.trackId, analysis.durationSec, entry)
    ).catch(() => {});
    return;
  }
  persistCacheMap(map);
}

export function resetMyxerCacheForTest(): void {
  memCache = new Map();
  try {
    localStorage.removeItem(MYXER_ANALYSIS_STORAGE_KEY);
    localStorage.removeItem(MYXER_PRESET_STORAGE_KEY);
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Camelot Key Compatibility
// ---------------------------------------------------------------------------

const CAMELOT_REGEX = /^(\d{1,2})([AB])$/i;

export function parseCamelotKey(raw?: string | null): { num: number; mode: "A" | "B" } | null {
  if (!raw) return null;
  const match = raw.trim().match(CAMELOT_REGEX);
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isInteger(num) || num < 1 || num > 12) return null;
  const mode = match[2].toUpperCase() as "A" | "B";
  return { num, mode };
}

/**
 * Returns harmonic distance on the Camelot wheel:
 * 0 = exact match, 1 = +/-1 step or relative A/B, 2 = energy boost (+2), 3+ = clash.
 */
export function computeCamelotDistance(
  keyA?: string | null,
  keyB?: string | null
): number | null {
  const a = parseCamelotKey(keyA);
  const b = parseCamelotKey(keyB);
  if (!a || !b) return null;
  const ringDiff = Math.min((a.num - b.num + 12) % 12, (b.num - a.num + 12) % 12);
  if (a.mode === b.mode) return ringDiff;
  return ringDiff === 0 ? 1 : ringDiff + 1;
}

// ---------------------------------------------------------------------------
// Half-Time / Double-Time BPM Solver
// ---------------------------------------------------------------------------

export interface MyxerTempoMatch {
  initialPlaybackRate: number;
  bpmDeltaPct: number;
  isHalfOrDoubleTime: boolean;
  withinStretchCap: boolean;
  effectiveOutgoingBpm: number | null;
  effectiveIncomingBpm: number | null;
}

export function resolveMyxerTempoMatch(
  outgoingBpm: number | undefined | null,
  incomingBpm: number | undefined | null,
  maxStretchFrac = 0.05
): MyxerTempoMatch {
  const outValid = typeof outgoingBpm === "number" && Number.isFinite(outgoingBpm) && outgoingBpm > 40;
  const inValid = typeof incomingBpm === "number" && Number.isFinite(incomingBpm) && incomingBpm > 40;

  if (!outValid || !inValid) {
    return {
      initialPlaybackRate: 1.0,
      bpmDeltaPct: 0,
      isHalfOrDoubleTime: false,
      withinStretchCap: true,
      effectiveOutgoingBpm: outValid ? outgoingBpm! : null,
      effectiveIncomingBpm: inValid ? incomingBpm! : null,
    };
  }

  // Evaluate 1x, half-time (0.5x), and double-time (2x) candidates
  const candidates = [
    { ratio: outgoingBpm! / incomingBpm!, halfOrDouble: false },
    { ratio: outgoingBpm! / (incomingBpm! * 2), halfOrDouble: true },
    { ratio: outgoingBpm! / (incomingBpm! * 0.5), halfOrDouble: true },
  ];

  let best = candidates[0];
  let bestDelta = Math.abs(best.ratio - 1);
  for (let i = 1; i < candidates.length; i++) {
    const d = Math.abs(candidates[i].ratio - 1);
    if (d < bestDelta) {
      best = candidates[i];
      bestDelta = d;
    }
  }

  const withinStretchCap = bestDelta <= maxStretchFrac;
  const clampedRate = withinStretchCap
    ? Math.round(Math.max(1 - maxStretchFrac, Math.min(1 + maxStretchFrac, best.ratio)) * 1000) /
      1000
    : 1.0;

  return {
    initialPlaybackRate: clampedRate,
    bpmDeltaPct: Math.round((best.ratio - 1) * 1000) / 10,
    isHalfOrDoubleTime: best.halfOrDouble,
    withinStretchCap,
    effectiveOutgoingBpm: outgoingBpm!,
    effectiveIncomingBpm: incomingBpm!,
  };
}

// ---------------------------------------------------------------------------
// Consecutive Gapless Album Guard
// ---------------------------------------------------------------------------

function normalizeAlbumKey(str?: string): string {
  return (str ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

export function isConsecutiveAlbumTransition(
  outgoing: Track | null | undefined,
  incoming: Track | null | undefined,
  shuffleEnabled: boolean
): boolean {
  if (shuffleEnabled || !outgoing || !incoming) return false;
  if (outgoing.id === incoming.id) return false;

  const sameAlbumId =
    Boolean(outgoing.albumId && incoming.albumId) && outgoing.albumId === incoming.albumId;
  const sameAlbumName =
    Boolean(outgoing.album && incoming.album) &&
    normalizeAlbumKey(outgoing.album) === normalizeAlbumKey(incoming.album) &&
    normalizeAlbumKey(outgoing.artist) === normalizeAlbumKey(incoming.artist);

  if (!sameAlbumId && !sameAlbumName) return false;

  const outDisc = outgoing.discNumber ?? 1;
  const inDisc = incoming.discNumber ?? 1;
  if (outDisc !== inDisc) return false;

  if (
    typeof outgoing.trackNumber === "number" &&
    typeof incoming.trackNumber === "number" &&
    outgoing.trackNumber > 0 &&
    incoming.trackNumber > 0
  ) {
    return incoming.trackNumber === outgoing.trackNumber + 1;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Hybrid Lyrics + Spectral PCM Beatgrid / Phrase / Vocal Analyzer
// ---------------------------------------------------------------------------

export function extractVocalBoundsFromLyrics(
  lines: LyricLine[] | null | undefined
): { firstVocalSec: number | null; lastVocalSec: number | null } {
  if (!lines || lines.length === 0) {
    return { firstVocalSec: null, lastVocalSec: null };
  }
  const vocalLines = lines.filter((l) => {
    const text = (l.text ?? "").trim();
    if (!text) return false;
    // Skip pure instrumental markers like "♪", "...", "[Instrumental]"
    if (/^[♪♫•.\-\s[\]()]+$/.test(text)) return false;
    if (/^\[?\s*(instrumental|intro|outro|interlude)\s*\]?$/i.test(text)) return false;
    return Number.isFinite(l.timeSec) && l.timeSec >= 0;
  });
  if (vocalLines.length === 0) {
    return { firstVocalSec: null, lastVocalSec: null };
  }
  const firstVocalSec = vocalLines[0].timeSec;
  const last = vocalLines[vocalLines.length - 1];
  const lastVocalSec =
    typeof last.endSec === "number" && Number.isFinite(last.endSec) && last.endSec > last.timeSec
      ? last.endSec
      : last.timeSec + 3.2;
  return { firstVocalSec, lastVocalSec };
}

/**
 * Detects exact beatgrid downbeat offset (in seconds, within [0, beatPeriodSec))
 * by folding positive frame-to-frame energy onset flux onto a phase histogram.
 */
export function detectBeatGridOffsetSec(
  samples: Float32Array,
  sampleRate: number,
  bpm: number
): number {
  if (!samples.length || sampleRate <= 0 || !Number.isFinite(bpm) || bpm <= 40) {
    return 0;
  }
  const beatPeriodSec = 60 / bpm;
  const hopSamples = Math.max(128, Math.round(sampleRate * 0.01)); // 10ms hop
  const frameCount = Math.floor(samples.length / hopSamples);
  if (frameCount < 20) return 0;

  const bins = 64;
  const phaseHist = new Float32Array(bins);
  let prevEnergy = 0;

  for (let f = 0; f < frameCount; f++) {
    const start = f * hopSamples;
    let sumSq = 0;
    for (let i = 0; i < hopSamples; i++) {
      const s = samples[start + i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / hopSamples);
    const flux = Math.max(0, rms - prevEnergy);
    prevEnergy = rms;

    if (flux > 0.002) {
      const tSec = (start + hopSamples * 0.5) / sampleRate;
      const phase = ((tSec % beatPeriodSec) + beatPeriodSec) % beatPeriodSec;
      const bin = Math.min(bins - 1, Math.floor((phase / beatPeriodSec) * bins));
      phaseHist[bin] += flux;
    }
  }

  let bestBin = 0;
  let bestScore = -1;
  for (let b = 0; b < bins; b++) {
    // 3-bin circular smoothing window to stabilize peak
    const score =
      phaseHist[(b - 1 + bins) % bins] * 0.25 +
      phaseHist[b] +
      phaseHist[(b + 1) % bins] * 0.25;
    if (score > bestScore) {
      bestScore = score;
      bestBin = b;
    }
  }

  return Math.round(((bestBin + 0.5) / bins) * beatPeriodSec * 1000) / 1000;
}

/**
 * Simple zero-crossing + high-pass-difference spectral vocal energy proxy (300Hz–3.5kHz)
 * across 250ms windows, used when synced lyrics aren't cached.
 */
function detectSpectralVocalWindows(
  samples: Float32Array,
  sampleRate: number
): {
  firstVocalSec: number | null;
  lastVocalSec: number | null;
  coldOpen: boolean;
  abruptEnding: boolean;
  introOnsetSec: number;
  outroDecaySec: number;
  outroRampDownSec: number | null;
} {
  const winSamples = Math.max(256, Math.round(sampleRate * 0.25));
  const totalWindows = Math.floor(samples.length / winSamples);
  const totalDurSec = samples.length / Math.max(1, sampleRate);
  if (totalWindows < 4) {
    return {
      firstVocalSec: null,
      lastVocalSec: null,
      coldOpen: false,
      abruptEnding: false,
      introOnsetSec: 0,
      outroDecaySec: totalDurSec,
      outroRampDownSec: null,
    };
  }

  const rmsArr = new Float32Array(totalWindows);
  const vocalScoreArr = new Float32Array(totalWindows);
  let maxRms = 0;

  for (let w = 0; w < totalWindows; w++) {
    const offset = w * winSamples;
    let sumSq = 0;
    let zc = 0;
    let prev = samples[offset];
    for (let i = 1; i < winSamples; i++) {
      const cur = samples[offset + i];
      sumSq += cur * cur;
      if ((cur >= 0 && prev < 0) || (cur < 0 && prev >= 0)) zc++;
      prev = cur;
    }
    const rms = Math.sqrt(sumSq / winSamples);
    rmsArr[w] = rms;
    if (rms > maxRms) maxRms = rms;

    // Zero-crossing rate between ~600Hz and ~4500Hz correlates with vocal formants vs pure sub-bass
    const zcrHz = (zc / (winSamples / sampleRate)) * 0.5;
    const isVocalBand = zcrHz >= 320 && zcrHz <= 3600 ? 1 : 0.2;
    vocalScoreArr[w] = rms * isVocalBand;
  }

  if (maxRms < 0.005) {
    return {
      firstVocalSec: null,
      lastVocalSec: null,
      coldOpen: false,
      abruptEnding: false,
      introOnsetSec: 0,
      outroDecaySec: totalDurSec,
      outroRampDownSec: null,
    };
  }

  const coldOpen = rmsArr[0] > maxRms * 0.35 || rmsArr[1] > maxRms * 0.45;
  const tailRms = (rmsArr[totalWindows - 1] + rmsArr[totalWindows - 2]) * 0.5;
  const abruptEnding = tailRms > maxRms * 0.38;

  // Intro onset (first audible window > 4% of peak)
  let introOnsetSec = 0;
  for (let w = 0; w < totalWindows; w++) {
    if (rmsArr[w] >= maxRms * 0.04) {
      introOnsetSec = Math.round(w * 0.25 * 100) / 100;
      break;
    }
  }

  // Body RMS reference (median over middle 20%..75%)
  const bodyStart = Math.floor(totalWindows * 0.2);
  const bodyEnd = Math.max(bodyStart + 1, Math.floor(totalWindows * 0.75));
  const bodySlice = Array.from(rmsArr.subarray(bodyStart, bodyEnd)).sort((a, b) => a - b);
  const bodyRefRms = bodySlice[Math.floor(bodySlice.length * 0.65)] || maxRms * 0.5;

  // Outro decay (last strong window >= 28% of body reference)
  let outroDecaySec = totalDurSec;
  for (let w = totalWindows - 1; w >= 0; w--) {
    if (rmsArr[w] >= bodyRefRms * 0.28) {
      outroDecaySec = Math.round(Math.min(totalDurSec, (w + 1) * 0.25) * 100) / 100;
      break;
    }
  }

  // Sustained outro ramp-down knee (<= -4.0 dB = 0.63x bodyRefRms sustained in final 28s)
  let outroRampDownSec: number | null = null;
  if (!abruptEnding && bodyRefRms > 0.01) {
    const minRampW = Math.max(
      Math.floor(totalWindows * 0.72),
      Math.floor(Math.max(0, totalDurSec - 28) / 0.25)
    );
    const dropThresh = bodyRefRms * 0.63;
    const reboundThresh = bodyRefRms * 0.78;
    const endW = Math.min(totalWindows - 1, Math.ceil(outroDecaySec / 0.25));
    for (let w = minRampW; w <= endW; w++) {
      if (rmsArr[w] <= dropThresh) {
        let sustained = true;
        const checkEnd = Math.min(endW + 1, w + 4);
        for (let k = w; k < checkEnd; k++) {
          if (rmsArr[k] > reboundThresh) {
            sustained = false;
            break;
          }
        }
        if (sustained) {
          outroRampDownSec = Math.round(Math.min(outroDecaySec, w * 0.25) * 100) / 100;
          break;
        }
      }
    }
  }

  const vocalThreshold = maxRms * 0.24;
  let firstVocalSec: number | null = null;
  let lastVocalSec: number | null = null;

  for (let w = 0; w < totalWindows; w++) {
    if (vocalScoreArr[w] >= vocalThreshold) {
      if (firstVocalSec === null) firstVocalSec = Math.round(w * 0.25 * 100) / 100;
      lastVocalSec = Math.round((w + 1) * 0.25 * 100) / 100;
    }
  }

  return {
    firstVocalSec,
    lastVocalSec,
    coldOpen,
    abruptEnding,
    introOnsetSec,
    outroDecaySec,
    outroRampDownSec,
  };
}

/**
 * Analyzes mono PCM samples (full track or intro/outro window) + optional synced lyrics
 * into a cacheable `MyxerTrackAnalysis` record.
 */
export function analyzeTrackPcmForMyxer(
  track: Pick<Track, "id" | "bpm" | "durationSecs">,
  samples: Float32Array,
  sampleRate: number,
  syncedLyrics?: LyricLine[] | null
): MyxerTrackAnalysis {
  const bpm =
    typeof track.bpm === "number" && Number.isFinite(track.bpm) && track.bpm > 40
      ? track.bpm
      : 120;
  const durationSec =
    track.durationSecs && track.durationSecs > 0
      ? track.durationSecs
      : samples.length / Math.max(1, sampleRate);
  const barSec = (60 / bpm) * 4;

  const beatGridOffsetSec = detectBeatGridOffsetSec(samples, sampleRate, bpm);
  const spectral = detectSpectralVocalWindows(samples, sampleRate);
  const lyricBounds = extractVocalBoundsFromLyrics(syncedLyrics);

  const firstVocalSec = lyricBounds.firstVocalSec ?? spectral.firstVocalSec;
  const lastVocalSec = lyricBounds.lastVocalSec ?? spectral.lastVocalSec;

  // Phrase boundaries aligned to 4-bar multiples
  const rawIntroEnd =
    firstVocalSec !== null
      ? Math.max(0, firstVocalSec)
      : Math.min(durationSec * 0.2, barSec * 4);
  const introBars = Math.max(0, Math.min(8, Math.round(rawIntroEnd / barSec)));
  const introPhraseEndSec = Math.round((beatGridOffsetSec + introBars * barSec) * 100) / 100;

  const rawOutroStart =
    lastVocalSec !== null && lastVocalSec < durationSec - 2
      ? Math.min(durationSec - 2, lastVocalSec)
      : Math.max(0, durationSec - barSec * 4);
  const outroPhraseStartSec = Math.round(Math.max(0, rawOutroStart) * 100) / 100;

  return {
    trackId: track.id,
    durationSec,
    bpm,
    beatGridOffsetSec,
    introOnsetSec: spectral.introOnsetSec,
    introPhraseEndSec: spectral.coldOpen ? 0 : Math.min(durationSec * 0.25, introPhraseEndSec),
    outroPhraseStartSec,
    outroRampDownSec: spectral.outroRampDownSec,
    outroDecaySec: spectral.outroDecaySec,
    firstVocalSec,
    lastVocalSec,
    coldOpen: spectral.coldOpen,
    abruptEnding: spectral.abruptEnding,
    source: lyricBounds.firstVocalSec !== null ? "pcm+lyrics" : "pcm",
    analyzedAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Master Myxer Transition Planner
// ---------------------------------------------------------------------------

export interface ComputeMyxerPlanInput {
  outgoing: Track;
  incoming: Track;
  outgoingAnalysis?: MyxerTrackAnalysis | null;
  incomingAnalysis?: MyxerTrackAnalysis | null;
  preset?: MyxerStylePreset;
  shuffleEnabled?: boolean;
  baseDurationSec?: number;
  mixPlusEnabled?: boolean;
  tuning?: Partial<MyxerTuning> | null;
}

export function computeMyxerPlan({
  outgoing,
  incoming,
  outgoingAnalysis,
  incomingAnalysis,
  preset = "dynamic",
  shuffleEnabled = false,
  baseDurationSec = 8,
  mixPlusEnabled = false,
  tuning,
}: ComputeMyxerPlanInput): MyxerTransitionPlan {
  const mixPlus = mixPlusEnabled === true;
  const cfg = PRESET_CONFIGS[preset] ?? PRESET_CONFIGS.dynamic;
  const effectiveTuning = sanitizeMyxerTuning(tuning);
  const trimIntroActive =
    effectiveTuning.trimLongIntros === "on"
      ? true
      : effectiveTuning.trimLongIntros === "off"
        ? false
        : cfg.trimLongIntro;
  const outDur = outgoingAnalysis?.durationSec ?? outgoing.durationSecs ?? 180;
  const outBpm = outgoingAnalysis?.bpm ?? (outgoing.bpm && outgoing.bpm > 40 ? outgoing.bpm : null);
  const inBpm = incomingAnalysis?.bpm ?? (incoming.bpm && incoming.bpm > 40 ? incoming.bpm : null);

  // 1. Respect Gapless Consecutive Album Playback
  if (isConsecutiveAlbumTransition(outgoing, incoming, shuffleEnabled)) {
    return {
      move: "gapless_album",
      preset,
      label: "Gapless Album",
      crossfadeSecs: 0,
      mixOutSec: Math.max(0, outDur),
      cueInSec: 0,
      bassSwapAtFraction: 0.5,
      initialPlaybackRate: 1.0,
      postMixReturnBars: 0,
      bpmDeltaPct: 0,
      isHalfOrDoubleTime: false,
      vocalDuckDb: 0,
      echoDelaySec: 0.25,
      echoFeedback: 0,
      loopBeatCount: 0,
      compatibilityScore: 100,
      harmonicDistance: 0,
      outgoingBpm: outBpm,
      incomingBpm: inBpm,
    };
  }

  // 2. Half-Time / Double-Time BPM & Camelot Compatibility
  const tempo = resolveMyxerTempoMatch(outBpm, inBpm, cfg.maxStretchFrac);
  const harmonicDistance = computeCamelotDistance(outgoing.camelotKey, incoming.camelotKey);
  const keyClash = harmonicDistance !== null && harmonicDistance >= 3;
  const bpmForTiming = outBpm ?? inBpm ?? 120;
  const beatSec = 60 / bpmForTiming;
  const barSec = beatSec * 4;
  const inDur = incomingAnalysis?.durationSec ?? incoming.durationSecs ?? 180;
  const inBeatSec = 60 / (inBpm ?? bpmForTiming);

  // 3. Beat Confidence & Structural Flags
  const coldOpen = Boolean(incomingAnalysis?.coldOpen);
  const abruptEnding = Boolean(outgoingAnalysis?.abruptEnding);
  const outBeatConf =
    typeof outgoingAnalysis?.beatConfidence === "number" &&
    Number.isFinite(outgoingAnalysis.beatConfidence)
      ? outgoingAnalysis.beatConfidence
      : 0.7;
  const inBeatConf =
    typeof incomingAnalysis?.beatConfidence === "number" &&
    Number.isFinite(incomingAnalysis.beatConfidence)
      ? incomingAnalysis.beatConfidence
      : 0.7;
  const lowBeatConfidence = mixPlus && (outBeatConf < 0.25 || inBeatConf < 0.25);
  const canBeatlock =
    cfg.maxStretchFrac > 0 && tempo.withinStretchCap && !lowBeatConfidence;

  const outLastVocal =
    typeof outgoingAnalysis?.lastVocalSec === "number" &&
    Number.isFinite(outgoingAnalysis.lastVocalSec)
      ? outgoingAnalysis.lastVocalSec
      : null;
  const inFirstVocal =
    typeof incomingAnalysis?.firstVocalSec === "number" &&
    Number.isFinite(incomingAnalysis.firstVocalSec)
      ? incomingAnalysis.firstVocalSec
      : null;
  const introOnset = Math.max(
    0,
    Math.min(inDur * 0.15, incomingAnalysis?.introOnsetSec ?? 0)
  );
  const inHasInstrumentalRunway =
    !coldOpen && inFirstVocal !== null && inFirstVocal >= introOnset + 2.5;
  const inColdVocal =
    coldOpen || (inFirstVocal !== null && inFirstVocal < introOnset + 2.5);

  // 4. Choose Zero-Echo DJ Move
  let move: MyxerMoveKind;
  if (
    preset === "power_drop" ||
    (inColdVocal && !canBeatlock && abruptEnding)
  ) {
    move = "hard_cut";
  } else if (abruptEnding && canBeatlock && !keyClash) {
    move = "loop_out_extend";
  } else if (preset === "velvet_fade" || !canBeatlock) {
    move = "energy_glide";
  } else if (
    preset === "vocal_relay" ||
    (outLastVocal !== null && inFirstVocal !== null)
  ) {
    move = "vocal_relay";
  } else {
    move = "harmonic_blend";
  }

  // 5. Base Blend Duration (bar-quantized, scaled by user smoothnessSec & preset)
  const smoothnessScale = effectiveTuning.smoothnessSec / DEFAULT_MYXER_TUNING.smoothnessSec;
  const tunedMinBlend = Math.max(2.0, Math.round(cfg.minBlendSec * smoothnessScale * 10) / 10);
  const tunedMaxBlend = Math.max(
    tunedMinBlend + 1.0,
    Math.min(16.0, Math.round(cfg.maxBlendSec * smoothnessScale * 10) / 10)
  );
  let crossfadeSecs: number;
  if (move === "hard_cut") {
    crossfadeSecs =
      preset === "power_drop"
        ? Math.max(tunedMinBlend, Math.min(tunedMaxBlend, Math.round(barSec * 1.5 * smoothnessScale * 10) / 10))
        : Math.max(2.2, Math.min(4.0, Math.round(barSec * smoothnessScale * 10) / 10));
  } else if (move === "loop_out_extend") {
    crossfadeSecs = Math.max(
      tunedMinBlend,
      Math.min(tunedMaxBlend, Math.round(barSec * 4 * smoothnessScale * 10) / 10)
    );
  } else {
    const desiredBars =
      baseDurationSec !== 8
        ? Math.max(2, Math.min(16, Math.round(baseDurationSec / barSec)))
        : Math.max(2, Math.round(cfg.targetBlendBars * smoothnessScale));
    crossfadeSecs = Math.max(
      tunedMinBlend,
      Math.min(tunedMaxBlend, Math.round(desiredBars * barSec * 10) / 10)
    );
  }

  const maxSafeFade = Math.max(1.8, Math.min(outDur * 0.25, inDur * 0.25));
  crossfadeSecs = Math.min(crossfadeSecs, Math.round(maxSafeFade * 10) / 10);

  // Gamify Mix+: boundary outroEnergy vs introEnergy smoothness adjustment
  const hasMixPlusEnergy =
    mixPlus &&
    move !== "hard_cut" &&
    typeof outgoingAnalysis?.outroEnergy === "number" &&
    Number.isFinite(outgoingAnalysis.outroEnergy) &&
    typeof incomingAnalysis?.introEnergy === "number" &&
    Number.isFinite(incomingAnalysis.introEnergy);
  const mixPlusEnergyDrop = hasMixPlusEnergy
    ? outgoingAnalysis!.outroEnergy! - incomingAnalysis!.introEnergy!
    : 0;
  if (hasMixPlusEnergy) {
    if (mixPlusEnergyDrop >= 20) {
      crossfadeSecs = Math.max(
        cfg.minBlendSec,
        Math.min(crossfadeSecs, Math.round(crossfadeSecs * 0.88 * 10) / 10)
      );
    } else if (mixPlusEnergyDrop <= -20 && !inColdVocal) {
      crossfadeSecs = Math.max(
        cfg.minBlendSec,
        Math.min(crossfadeSecs, Math.round(crossfadeSecs * 0.92 * 10) / 10)
      );
    }
  }

  // 6. Coupled Ramp-Down Anchor (mixOutSec) + Vocal-Relay Choreography (cueInSec + crossfadeSecs)
  // Calm-track / musical-break guard: if Track A is naturally calm (low bodyEnergy) or has no
  // real outro energy drop (calm throughout, not actually ramping down), never cut it early!
  const outBodyEnergy =
    typeof outgoingAnalysis?.bodyEnergy === "number" && Number.isFinite(outgoingAnalysis.bodyEnergy)
      ? outgoingAnalysis.bodyEnergy
      : null;
  const outOutroEnergy =
    typeof outgoingAnalysis?.outroEnergy === "number" && Number.isFinite(outgoingAnalysis.outroEnergy)
      ? outgoingAnalysis.outroEnergy
      : null;
  const isCalmOutgoing =
    (outBodyEnergy !== null && outBodyEnergy < 52) ||
    (outBodyEnergy !== null && outOutroEnergy !== null && outBodyEnergy - outOutroEnergy < 16);

  const effectiveEarlyWindow =
    isCalmOutgoing
      ? 0
      : tuning?.earlyMixWindowSec !== undefined
        ? effectiveTuning.earlyMixWindowSec
        : Math.min(cfg.maxEarlyWindowSec, effectiveTuning.earlyMixWindowSec);

  // On calm tracks, never let outroDecaySec chop off quiet acoustic/ambient endings (> 5s from end)
  const maxAllowedDecayTrim = isCalmOutgoing ? 5.0 : 18.0;
  const rawAudibleEnd =
    typeof outgoingAnalysis?.outroDecaySec === "number" &&
    Number.isFinite(outgoingAnalysis.outroDecaySec) &&
    outgoingAnalysis.outroDecaySec > outDur * 0.72 &&
    outDur - outgoingAnalysis.outroDecaySec <= maxAllowedDecayTrim
      ? Math.min(outDur, outgoingAnalysis.outroDecaySec)
      : outDur;
  const naturalMixOutSec = Math.max(0, rawAudibleEnd - crossfadeSecs);
  const minMixOutSec =
    effectiveEarlyWindow <= 0
      ? naturalMixOutSec
      : Math.max(
          outDur * 0.78,
          rawAudibleEnd - Math.max(crossfadeSecs + 2.5, effectiveEarlyWindow)
        );
  const maxMixOutSec = Math.max(minMixOutSec, rawAudibleEnd - Math.min(tunedMinBlend, crossfadeSecs));

  // Collect valid early ramp-down / post-vocal anchor candidates in [minMixOutSec, maxMixOutSec]
  // Skip early jump-in on instrumental-only tracks (outLastVocal === null) unless outro is truly dying down
  const anchorCandidates: number[] = [];
  if (effectiveEarlyWindow > 0) {
    const hasRealOutroFade =
      outOutroEnergy === null || outOutroEnergy < 35 || (outBodyEnergy !== null && outBodyEnergy - outOutroEnergy >= 22);
    if (
      hasRealOutroFade &&
      typeof outgoingAnalysis?.outroRampDownSec === "number" &&
      Number.isFinite(outgoingAnalysis.outroRampDownSec) &&
      outgoingAnalysis.outroRampDownSec >= minMixOutSec &&
      outgoingAnalysis.outroRampDownSec <= maxMixOutSec
    ) {
      anchorCandidates.push(outgoingAnalysis.outroRampDownSec);
    }
    if (
      outLastVocal !== null &&
      outLastVocal >= minMixOutSec - 1.5 &&
      outLastVocal <= rawAudibleEnd - 1.5
    ) {
      const postVocalAnchor = Math.max(
        minMixOutSec,
        Math.min(maxMixOutSec, outLastVocal + Math.min(barSec * 0.5, 1.4))
      );
      anchorCandidates.push(postVocalAnchor);
    }
  }

  let mixOutSec =
    anchorCandidates.length > 0
      ? Math.max(minMixOutSec, Math.min(...anchorCandidates))
      : naturalMixOutSec;

  // Cue-In + Crossfade Vocal-Relay Alignment
  let cueInSec = introOnset;
  if (inHasInstrumentalRunway && inFirstVocal !== null) {
    const rawRunway = Math.max(0, inFirstVocal - introOnset);
    const maxRunway = trimIntroActive
      ? preset === "vocal_relay" || preset === "radio_tight"
        ? Math.min(tunedMaxBlend, Math.max(tunedMinBlend, barSec * 3.5))
        : tunedMaxBlend + 1.5
      : tunedMaxBlend + 3.0;

    if (trimIntroActive && rawRunway > maxRunway) {
      // Trim overly long empty intro only when intro trimming is active
      const targetLead = Math.min(tunedMaxBlend * 0.88, Math.max(tunedMinBlend, barSec * 3));
      cueInSec = Math.max(introOnset, Math.min(inDur * 0.22, inFirstVocal - targetLead));
    } else if (
      incomingAnalysis &&
      incomingAnalysis.introPhraseEndSec > crossfadeSecs + barSec &&
      trimIntroActive
    ) {
      cueInSec = Math.max(
        introOnset,
        Math.min(inDur * 0.18, incomingAnalysis.introPhraseEndSec - crossfadeSecs)
      );
    }

    const effectiveLeadToVocal = Math.max(0.5, inFirstVocal - cueInSec);
    // Align fade length so Track B's firstVocalSec arrives at ~88% of crossfade (right as Track A clears)
    if (move !== "hard_cut") {
      const alignedFade = Math.round((effectiveLeadToVocal / 0.88) * 10) / 10;
      crossfadeSecs = Math.max(
        tunedMinBlend,
        Math.min(tunedMaxBlend, Math.min(maxSafeFade, alignedFade))
      );
    }

    // Never let Track B's first vocal step on Track A's last sung line if Track A sings into the window
    if (outLastVocal !== null && outLastVocal >= mixOutSec) {
      const projectedInVocalAt = mixOutSec + effectiveLeadToVocal;
      if (projectedInVocalAt < outLastVocal + 0.6) {
        const neededShift = outLastVocal + 0.6 - projectedInVocalAt;
        mixOutSec = Math.min(rawAudibleEnd - Math.min(2.2, crossfadeSecs), mixOutSec + neededShift);
      }
    }
  } else if (inColdVocal) {
    // Cold-open vocals on Track B: never chop opening lyrics, wait for Track A's vocals to finish
    cueInSec = introOnset;
    if (
      outLastVocal !== null &&
      outLastVocal >= minMixOutSec - 2.0 &&
      outLastVocal < rawAudibleEnd - 1.5 &&
      mixOutSec < outLastVocal + 0.35
    ) {
      mixOutSec = Math.min(rawAudibleEnd - 1.8, outLastVocal + 0.35);
    }
    if (move !== "hard_cut") {
      crossfadeSecs = Math.max(
        Math.min(tunedMinBlend, 3.2),
        Math.min(5.0, crossfadeSecs)
      );
    }
  } else if (incomingAnalysis && incomingAnalysis.introPhraseEndSec > crossfadeSecs + barSec) {
    // Pure instrumental Track B: trim excessive silence/long drone intro only when trimIntroActive
    cueInSec = trimIntroActive
      ? Math.max(introOnset, Math.min(inDur * 0.18, incomingAnalysis.introPhraseEndSec - crossfadeSecs))
      : introOnset;
  }

  // If mixOutSec jumped in slightly early on a ramp-down, stretch crossfadeSecs to ride out the tail
  // gracefully rather than chopping Track A off prematurely!
  const remainingFromMixOut = Math.max(1.2, rawAudibleEnd - mixOutSec);
  if (move !== "hard_cut" && remainingFromMixOut > crossfadeSecs + 2.5) {
    const gentleTailRide = Math.min(tunedMaxBlend, Math.min(maxSafeFade, remainingFromMixOut - 1.0));
    if (gentleTailRide > crossfadeSecs) {
      crossfadeSecs = Math.round(gentleTailRide * 10) / 10;
    }
  }
  if (crossfadeSecs > remainingFromMixOut) {
    crossfadeSecs = Math.round(Math.max(1.2, remainingFromMixOut) * 10) / 10;
  }

  // Gamify Mix+: when outgoing tail is much louder than incoming quiet intro (>= +20 energy),
  // preserve more of the quiet intro and gently tighten overlap so it isn't buried.
  if (hasMixPlusEnergy && mixPlusEnergyDrop >= 20) {
    crossfadeSecs = Math.max(
      Math.min(cfg.minBlendSec, 3.0),
      Math.round(crossfadeSecs * 0.85 * 10) / 10
    );
  }

  // Beatgrid Phase Quantization (Track A mixOutSec & Track B cueInSec)
  if (outgoingAnalysis && outBeatConf >= 0.45 && beatSec > 0.25) {
    const offset = outgoingAnalysis.beatGridOffsetSec;
    const beatsFromOffset = Math.round((mixOutSec - offset) / beatSec);
    const quantized = offset + beatsFromOffset * beatSec;
    if (quantized >= minMixOutSec - beatSec && quantized <= rawAudibleEnd - 1.0) {
      mixOutSec = quantized;
    }
  }
  if (incomingAnalysis && !inColdVocal && inBeatConf >= 0.45 && inBeatSec > 0.25 && cueInSec > 0.2) {
    const inOffset = incomingAnalysis.beatGridOffsetSec;
    const inBeats = Math.round((cueInSec - inOffset) / inBeatSec);
    const quantizedCue = inOffset + inBeats * inBeatSec;
    if (quantizedCue >= 0 && quantizedCue <= inDur * 0.22) {
      cueInSec = quantizedCue;
    }
  }
  if (hasMixPlusEnergy && mixPlusEnergyDrop >= 20 && cueInSec > 0) {
    cueInSec = Math.max(0, cueInSec * 0.5);
  }

  mixOutSec = Math.round(Math.max(0, Math.min(outDur - 1.0, mixOutSec)) * 100) / 100;
  cueInSec = Math.round(Math.max(0, Math.min(inDur * 0.22, cueInSec)) * 100) / 100;

  // 7. Gentle Vocal Clash Guard (-2.5 dB outgoing mid-tuck only if vocals still briefly intersect)
  const outHasVocalsDuringMix = outLastVocal !== null && outLastVocal > mixOutSec + 0.4;
  const inHasVocalsDuringMix =
    inFirstVocal !== null && inFirstVocal - cueInSec < crossfadeSecs - 0.4;
  const vocalDuckDb =
    move !== "hard_cut" && outHasVocalsDuringMix && inHasVocalsDuringMix ? -2.5 : 0;

  // 8. Bar-quantized downbeat sub-bass swap point (closest bar boundary near midpoint)
  const barsInFade = Math.max(1, Math.round(crossfadeSecs / barSec));
  const swapBar = Math.max(1, Math.floor(barsInFade / 2));
  const bassSwapAtFraction =
    move === "energy_glide"
      ? 0.45
      : Math.max(0.25, Math.min(0.75, swapBar / barsInFade));

  // 9. Compatibility score & concise live UI label
  const bpmPenalty = Math.min(45, Math.abs(tempo.bpmDeltaPct) * 3.5);
  const keyPenalty = harmonicDistance === null ? 0 : harmonicDistance <= 1 ? 0 : harmonicDistance * 8;
  const compatibilityScore = Math.round(Math.max(40, Math.min(100, 100 - bpmPenalty - keyPenalty)));

  const deltaStr =
    !canBeatlock
      ? ""
      : Math.abs(tempo.bpmDeltaPct) >= 0.3
        ? ` · ${tempo.bpmDeltaPct > 0 ? "+" : ""}${tempo.bpmDeltaPct.toFixed(1)}% BPM`
        : tempo.isHalfOrDoubleTime
          ? " · ½× Beat Lock"
          : "";

  let label: string;
  switch (move) {
    case "harmonic_blend":
      label = `${barsInFade}-bar Beatlock${deltaStr}`;
      break;
    case "vocal_relay":
      label = `Vocal Relay · ${barsInFade}-bar${deltaStr}`;
      break;
    case "energy_glide":
      label =
        preset === "velvet_fade"
          ? `Velvet Glide · ${crossfadeSecs.toFixed(0)}s`
          : `Ramp-Down Glide · ${crossfadeSecs.toFixed(0)}s`;
      break;
    case "hard_cut":
      label = preset === "power_drop" ? "Power Drop Switch" : "Downbeat Switch";
      break;
    case "loop_out_extend":
      label = `4-beat Loop Extend${deltaStr}`;
      break;
  }

  return {
    move,
    preset,
    label,
    crossfadeSecs,
    mixOutSec,
    cueInSec,
    bassSwapAtFraction,
    initialPlaybackRate:
      move === "energy_glide" || move === "hard_cut" || !canBeatlock
        ? 1.0
        : tempo.initialPlaybackRate,
    postMixReturnBars:
      move === "energy_glide" || move === "hard_cut" || !canBeatlock ? 0 : cfg.postMixReturnBars,
    bpmDeltaPct: tempo.bpmDeltaPct,
    isHalfOrDoubleTime: tempo.isHalfOrDoubleTime,
    vocalDuckDb,
    echoDelaySec: 0,
    echoFeedback: 0,
    loopBeatCount: move === "loop_out_extend" ? 4 : 0,
    compatibilityScore,
    harmonicDistance,
    outgoingBpm: outBpm,
    incomingBpm: inBpm,
  };
}
