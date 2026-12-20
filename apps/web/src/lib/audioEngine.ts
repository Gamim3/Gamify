import type {
  EqSettings,
  RepeatMode,
  ReplayGainMode,
  Track,
  TransitionMode,
  VocalPreset,
} from "../types/music";
import { recordLiveAcousticSample } from "./acousticEnergy";
import { isAndroidTauriRuntime, sendAutoDsp } from "./androidAutoBridge";
import { NativeAudioController } from "./nativeAudioController";
import { getNativeBridge, type NativeAudioStateSnapshot } from "./nativeBridge";
import { estimateTrackEnergy } from "./smartQueueEngine";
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
}

/**
 * Shared Smart Skipping & Smart Mixing cue-in planner:
 * Matches incoming track BPM & loudness to the outgoing track and calculates a
 * bar-aligned intro offset (typically 4–10s on upbeat tracks >= 90s) so quiet intros
 * don't kill the energy during Smart Skip or AutoMix transitions.
 */
export function computeSmartCueInPlan(
  outgoing: Track | null | undefined,
  incoming: Track | null | undefined,
  smartSkipEnabled = true,
  skippedWhileMixing = false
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
  const dur = incoming?.durationSecs ?? 0;
  const combinedEnergy = (outEnergy + inEnergy) / 2;
  if (smartSkipEnabled && skippedWhileMixing && dur >= 60) {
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
  activeDeck: "A" | "B";
  autoMixStatus: AutoMixTelemetry | null;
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
  private transitionMode: TransitionMode = "auto_mix";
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
  private deckAFilter: BiquadFilterNode | null = null;
  private deckBFilter: BiquadFilterNode | null = null;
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
      const filterA = ctx.createBiquadFilter();
      const filterB = ctx.createBiquadFilter();
      // Keep neutral filters as transparent highpass (20Hz) / lowpass (20kHz) with Q=0.707
      // instead of switching .type live from "allpass" (which resets IIR state and causes sub-bass thumps).
      filterA.type = "highpass";
      filterA.frequency.value = 20;
      filterA.Q.value = 0.707;
      filterB.type = "lowpass";
      filterB.frequency.value = 20000;
      filterB.Q.value = 0.707;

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

      sourceA.connect(filterA).connect(gainA).connect(vocalStage.input);
      sourceB.connect(filterB).connect(gainB).connect(vocalStage.input);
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

      const masterGain = ctx.createGain();
      masterGain.gain.value = this.getPerceptualGain();
      const playPauseFadeGain = ctx.createGain();
      playPauseFadeGain.gain.value = 1.0;

      prev.connect(masterGain);
      masterGain.connect(playPauseFadeGain);
      playPauseFadeGain.connect(ctx.destination);

      this.audioCtx = ctx;
      this.deckAGain = gainA;
      this.deckBGain = gainB;
      this.deckAFilter = filterA;
      this.deckBFilter = filterB;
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
    if (this.nativeAudio.isActive() && this.nativeAudio.getLatestFft()) {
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
    if (this.nativeAudio.isActive()) {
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

  private applyReplayGainToDecks() {
    const rgA = computeReplayGain(this.deckATrack, this.eqSettings.replayGain);
    const rgB = computeReplayGain(this.deckBTrack, this.eqSettings.replayGain);

    if (this.deckAGain) {
      this.deckAGain.gain.value = rgA.linearGain * this.deckAFade;
    }
    if (this.deckBGain) {
      this.deckBGain.gain.value = rgB.linearGain * this.deckBFade;
    }
    if (this.usingFallbackDeck && this.fallbackDeck) {
      const activeRg = computeReplayGain(this.currentTrack, this.eqSettings.replayGain);
      const scaledVol = this.getPerceptualGain() * Math.min(1, activeRg.linearGain);
      this.fallbackDeck.volume = Math.max(0, Math.min(1, scaledVol));
    }
  }

  private getDeckFade(deck: "A" | "B"): number {
    return deck === "A" ? this.deckAFade : this.deckBFade;
  }

  private isDeckSilent(deck: "A" | "B"): boolean {
    return !this.isPlaying || this.getDeckFade(deck) <= 0.001;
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

  private configureDeckFilterSafe(
    deck: "A" | "B",
    filter: BiquadFilterNode | null,
    desiredType: BiquadFilterType,
    freqHz: number,
    q = 0.707
  ): void {
    if (!filter) return;
    const silent = this.isDeckSilent(deck);
    if (filter.type !== desiredType && silent) {
      filter.type = desiredType;
      filter.Q.value = q;
      this.setFilterFrequencySmooth(filter, freqHz, true);
      return;
    }
    // Never switch BiquadFilterNode.type while audio is passing through (resets IIR state -> sub-bass thump).
    const targetFreq =
      filter.type === desiredType
        ? freqHz
        : filter.type === "highpass"
          ? 20
          : filter.type === "lowpass"
            ? 20000
            : freqHz;
    this.setFilterFrequencySmooth(filter, targetFreq, silent);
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

  private setDeckCrossfadeGain(deck: "A" | "B", fade: number) {
    const clamped = Math.max(0, Math.min(1, fade));
    if (deck === "A") {
      this.deckAFade = clamped;
      if (this.deckAGain) {
        const rg = computeReplayGain(this.deckATrack, this.eqSettings.replayGain);
        this.setAudioParamSmooth(this.deckAGain.gain, rg.linearGain * clamped, 0.006);
      }
    } else {
      this.deckBFade = clamped;
      if (this.deckBGain) {
        const rg = computeReplayGain(this.deckBTrack, this.eqSettings.replayGain);
        this.setAudioParamSmooth(this.deckBGain.gain, rg.linearGain * clamped, 0.006);
      }
    }
  }

  private resetSingleDeckFilter(
    deck: "A" | "B",
    filter: BiquadFilterNode | null,
    allowAllpassWhenSilent = false
  ) {
    if (!filter) return;
    const silent = this.isDeckSilent(deck);
    if (allowAllpassWhenSilent && silent) {
      filter.type = "allpass";
      this.setFilterFrequencySmooth(filter, 20000, true);
      return;
    }
    if (filter.type === "highpass") {
      this.setFilterFrequencySmooth(filter, 20, silent);
    } else if (filter.type === "lowpass") {
      this.setFilterFrequencySmooth(filter, 20000, silent);
    } else if (silent) {
      filter.type = deck === this.activeDeck ? "highpass" : "lowpass";
      filter.Q.value = 0.707;
      this.setFilterFrequencySmooth(filter, filter.type === "highpass" ? 20 : 20000, true);
    }
  }

  private resetDeckFilters(allowAllpassWhenSilent = false) {
    this.resetSingleDeckFilter("A", this.deckAFilter, allowAllpassWhenSilent);
    this.resetSingleDeckFilter("B", this.deckBFilter, allowAllpassWhenSilent);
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
        const rg = computeReplayGain(
          activeDeckId === "A" ? this.deckATrack : this.deckBTrack,
          this.eqSettings.replayGain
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
        this.resetSingleDeckFilter(activeDeckId, this.getActiveFilter(), false);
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
      this.eqNodes.forEach((node, idx) => {
        const pb = pBands[idx];
        if (active && pb && pb.enabled) {
          node.type = pb.type;
          node.frequency.value = Math.max(20, Math.min(20000, pb.frequency));
          node.Q.value = Math.max(0.1, Math.min(18, pb.q));
          node.gain.value = Math.max(-24, Math.min(24, pb.gainDb));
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
    this.nativeAudio.setEq(this.eqSettings);
    this.nativeAudio.setSpeed(this.playbackSpeed);
    if (isAndroidTauriRuntime()) {
      this.syncAndroidDsp(this.currentTrack);
    }
    this.emitDsp();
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
    this.nativeAudio.setTransition(this.transitionMode, this.autoMixDurationSec);
    this.emitDsp();
  }

  getDspSnapshot(): DspTelemetrySnapshot {
    const activeTrack =
      this.currentTrack ?? (this.activeDeck === "A" ? this.deckATrack : this.deckBTrack);
    const activeRg = computeReplayGain(activeTrack, this.eqSettings.replayGain);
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
      this.checkTransitionTrigger(deck);
      this.emit();
    });

    deck.addEventListener("ended", () => {
      if (this.activeDeck !== id || this.usingFallbackDeck) return;
      if (this.isTransitioning) return;

      // True Gapless handoff: promote the already-preloaded standby deck immediately
      // with zero src reload delay when in gapless mode or iOS direct `<audio>` mode.
      const iosDirect = this.isIosDirectMode();
      if (
        (this.transitionMode === "gapless" || iosDirect) &&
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
          this.resetSingleDeckFilter(this.activeDeck, this.getActiveFilter(), false);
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

  private getActiveFilter(): BiquadFilterNode | null {
    return this.activeDeck === "A" ? this.deckAFilter : this.deckBFilter;
  }

  private getStandbyFilter(): BiquadFilterNode | null {
    return this.activeDeck === "A" ? this.deckBFilter : this.deckAFilter;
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

  setTransitionMode(mode: TransitionMode) {
    this.transitionMode = mode;
    this.nativeAudio.setTransition(mode, this.autoMixDurationSec);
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
            deviceId: d.isDefault ? "default" : d.id,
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
    if (this.nativeAudio.isActive()) {
      return this.nativeAudio.setOutputDevice(this.audioOutputDeviceId || null);
    }
    return this.applySinkIdToTargets(this.audioOutputDeviceId);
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

    if (this.nativeAudio.isActive() && isNativeRustPlayableUrl(track?.streamUrl)) {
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
    }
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
        if (safeCue > 0.1) {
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

    // Native Rust (symphonia + cpal) playback path on Desktop Electron & Tauri
    if (!skipNative && this.nativeAudio.isActive() && isNativeRustPlayableUrl(track.streamUrl)) {
      const isNativeHandoff = autoPlay && this.handedOffTrackId === track.id && this.usingNativeRust;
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
      this.nativeAudio.setEq(this.eqSettings);
      this.nativeAudio.setKaraoke(this.karaokeSettings.enabled, this.karaokeSettings.attenuation);
      this.nativeAudio.setTransition(this.transitionMode, this.autoMixDurationSec);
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
      this.usingNativeRust = false;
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
      this.demoCurrentTime = 0;
      this.silenceNonActiveDecks(this.activeDeck);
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
    this.demoCurrentTime = 0;

    const active = this.getActiveDeckElement();
    const standby = this.getStandbyElement();
    this.silenceNonActiveDecks(this.activeDeck);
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
      (this.dynamicSkipEnabled || this.smartSkipEnabled) &&
      this.isPlaying &&
      !this.usingNativeRust &&
      !this.usingFallbackDeck &&
      !this.isIosDirectMode() &&
      (this.transitionMode === "auto_mix" || this.transitionMode === "smart_crossfade") &&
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
            ? computeSmartCueInPlan(this.currentTrack, track, true, wasMidMix).cueInSec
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
    const outFilter = this.getActiveFilter();
    const inFilter = this.getStandbyFilter();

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

    const rawCuePlan = computeSmartCueInPlan(outgoingTrack, track, this.smartSkipEnabled, wasMidMix);
    const effectiveCueInSec =
      typeof overrideCueInSec === "number" && Number.isFinite(overrideCueInSec)
        ? Math.max(0, overrideCueInSec)
        : isPrebuffered
          ? rawCuePlan.cueInSec
          : 0;
    const cuePlan = { ...rawCuePlan, cueInSec: effectiveCueInSec };
    const eqSweep = this.transitionMode === "auto_mix";
    // Snappier DJ-tight manual skip cap (default 1.6s, max 2.5s); natural end-of-track AutoMix keeps 4-8s blends.
    const MANUAL_SKIP_MAX_CROSSFADE_SEC = 2.5;
    const baseCrossfadeSecs = Math.max(
      0.5,
      Math.min(MANUAL_SKIP_MAX_CROSSFADE_SEC, this.dynamicSkipDurationSec)
    );
    // If skipped mid-mix, tighten fade slightly so the incoming energetic peak lands with zero silence
    const crossfadeSecs = wasMidMix ? Math.min(baseCrossfadeSecs, 1.2) : baseCrossfadeSecs;
    const nominalVol = this.getDeckNominalVolume();

    if (eqSweep && outFilter && inFilter) {
      // Never switch filter .type on the audible outgoing deck; incoming deck is silent (fade = 0).
      this.configureDeckFilterSafe(outgoingDeckId, outFilter, "highpass", 20, 0.707);
      this.configureDeckFilterSafe(incomingDeckId, inFilter, "lowpass", 900, 0.707);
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
      // Blend loudness-matched entry gain smoothly back to unity (1.0) over the crossfade
      const loudnessBlend = 1 + (cuePlan.loudnessMatchGain - 1) * (1 - p);

      outgoing.volume = outCurve * nominalVol;
      incoming.volume = Math.min(1, inCurve * nominalVol * loudnessBlend);
      this.setDeckCrossfadeGain(outgoingDeckId, outCurve);
      this.setDeckCrossfadeGain(incomingDeckId, Math.min(1.35, inCurve * loudnessBlend));

      if (eqSweep && outFilter && inFilter) {
        if (outFilter.type === "highpass") {
          this.setFilterFrequencySmooth(outFilter, 20 + p * 400);
        } else if (outFilter.type === "lowpass") {
          this.setFilterFrequencySmooth(outFilter, 20000 - Math.pow(p, 0.7) * 18800);
        }
        if (inFilter.type === "lowpass") {
          this.setFilterFrequencySmooth(inFilter, 900 + Math.pow(p, 1.6) * 19100);
        } else if (inFilter.type === "highpass") {
          this.setFilterFrequencySmooth(inFilter, 420 - p * 400);
        }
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
        this.resetSingleDeckFilter(incomingDeckId, inFilter, false);
        const deferredNext = this.pendingPreloadAfterTransition;
        this.pendingPreloadAfterTransition = null;
        this.silenceNonActiveDecks(incomingDeckId);
        this.resetSingleDeckFilter(outgoingDeckId, outFilter, false);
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
    if (this.usingNativeRust) {
      this.usingNativeRust = false;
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
      const rg = computeReplayGain(
        activeDeckId === "A" ? this.deckATrack : this.deckBTrack,
        this.eqSettings.replayGain
      );
      const nominalGain = rg.linearGain * (this.getDeckFade(activeDeckId) || 1.0);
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

    this.seekCrossfadeActive = true;
    this.activeDeck = incomingDeckId;
    this.setActiveDeckTrack(track);
    this.setStandbyDeckTrack(track);

    outgoing.volume = nominalVol;
    incoming.volume = 0;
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

      outgoing.volume = outCurve * nominalVol;
      incoming.volume = inCurve * nominalVol;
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
    const incomingFilter = incomingDeckId === "A" ? this.deckAFilter : this.deckBFilter;

    // Keep outgoing deck playing uninterrupted at full volume while staging standby at targetSec.
    this.clearDeckPauseTimer(incomingDeckId);
    incoming.pause();
    this.setStandbyDeckTrack(track);
    this.resetSingleDeckFilter(incomingDeckId, incomingFilter, false);
    incoming.volume = 0;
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
    const clamped = Math.max(0, Math.min(this.currentTrack.durationSecs || 0, timeSec));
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

  /** Jump to crossfade window before track end so user can immediately preview AutoMix! */
  previewAutoMixNow() {
    if (!this.currentTrack) return;
    const dur = this.usingNativeRust
      ? this.nativeDurationSec || this.currentTrack.durationSecs || 180
      : this.currentTrack.streamUrl && Number.isFinite(this.getActiveElement().duration)
        ? this.getActiveElement().duration
        : this.currentTrack.durationSecs || 180;
    const target = Math.max(0, dur - 9);
    this.seek(target);
    if (!this.isPlaying) {
      void this.togglePlay();
    }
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

    const plan = computeAutoMixPlan(
      this.transitionMode,
      this.currentTrack?.bpm,
      this.nextTrack?.bpm,
      this.autoMixDurationSec
    );
    if (plan.crossfadeSecs <= 0) return;

    const duration = deck.duration;
    if (!Number.isFinite(duration) || duration <= 12) return;

    const remaining = duration - deck.currentTime;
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
    const outFilter = this.getActiveFilter();
    const inFilter = this.getStandbyFilter();
    const incomingCorsOrigin = getCrossOriginKey(incomingTrack.streamUrl);

    this.clearDeckPauseTimer(outgoingDeckId);
    this.clearDeckPauseTimer(incomingDeckId);
    this.setStandbyDeckTrack(incomingTrack);
    this.setDeckCrossfadeGain(outgoingDeckId, 1.0);
    this.setDeckCrossfadeGain(incomingDeckId, 0.0);

    if (plan.eqSweep && outFilter && inFilter) {
      // Never switch filter .type on the audible outgoing deck; incoming deck is silent (fade = 0).
      this.configureDeckFilterSafe(outgoingDeckId, outFilter, "highpass", 20, 0.707);
      this.configureDeckFilterSafe(incomingDeckId, inFilter, "lowpass", 900, 0.707);
    }

    const cuePlan = computeSmartCueInPlan(
      this.currentTrack,
      incomingTrack,
      this.smartSkipEnabled
    );

    const matchesIncomingSrc =
      isSameTrackStreamUrl(incoming.src, incomingTrack.streamUrl) ||
      isSameTrackStreamUrl(incoming.getAttribute("src"), incomingTrack.streamUrl);
    if (!matchesIncomingSrc) {
      incoming.src = incomingTrack.streamUrl;
    }
    incoming.volume = 0;
    this.applyCueInWhenReady(incoming, cuePlan.cueInSec);
    const isWebKitGtk =
      typeof document !== "undefined" &&
      document.documentElement.dataset.webkitGtk === "true";
    // Apply BPM-matched entry tempo on Chromium/Web (skipping live rate changes on WebKitGTK/GStreamer)
    const entryRate =
      this.smartSkipEnabled && !isWebKitGtk
        ? this.playbackSpeed * cuePlan.stretchRatio
        : this.playbackSpeed;
    this.setElementPlaybackRate(incoming, entryRate);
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
            this.resetSingleDeckFilter(outgoingDeckId, outFilter, false);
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
      step++;
      const p = Math.min(1, step / steps);

      const nominalVol = this.getDeckNominalVolume();
      if (this.standbyCorsFailed) {
        outgoing.volume = nominalVol;
        incoming.volume = 0;
        this.setDeckCrossfadeGain(outgoingDeckId, 1.0);
        this.setDeckCrossfadeGain(incomingDeckId, 0.0);
        this.resetSingleDeckFilter(outgoingDeckId, outFilter, false);
      } else {
        // Equal-power crossfade + loudness-matched entry gain blending smoothly to unity
        const outCurve = Math.cos(p * Math.PI * 0.5);
        const inCurve = Math.sin(p * Math.PI * 0.5);
        const loudnessBlend = 1 + (cuePlan.loudnessMatchGain - 1) * (1 - p);
        outgoing.volume = outCurve * nominalVol;
        incoming.volume = Math.min(1, inCurve * nominalVol * loudnessBlend);
        this.setDeckCrossfadeGain(outgoingDeckId, outCurve);
        this.setDeckCrossfadeGain(incomingDeckId, Math.min(1.35, inCurve * loudnessBlend));

        // Sweeping EQ filters smoothly via setTargetAtTime so basslines never clash or pop
        if (plan.eqSweep && outFilter && inFilter) {
          if (outFilter.type === "highpass") {
            this.setFilterFrequencySmooth(outFilter, 20 + p * 400); // 20Hz -> 420Hz
          } else if (outFilter.type === "lowpass") {
            this.setFilterFrequencySmooth(outFilter, 20000 - Math.pow(p, 0.7) * 18800); // 20kHz -> 1200Hz
          }
          if (inFilter.type === "lowpass") {
            this.setFilterFrequencySmooth(inFilter, 900 + Math.pow(p, 1.6) * 19100); // 900Hz -> 20kHz
          } else if (inFilter.type === "highpass") {
            this.setFilterFrequencySmooth(inFilter, 420 - p * 400); // 420Hz -> 20Hz
          }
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

        this.standbyCorsFailed = false;
        this.activeDeck = incomingDeckId;
        this.currentTrack = handedOff;
        this.nextTrack = null;
        this.setDeckCrossfadeGain(incomingDeckId, 1.0);
        this.resetSingleDeckFilter(incomingDeckId, inFilter, false);
        this.silenceNonActiveDecks(incomingDeckId);
        this.resetSingleDeckFilter(outgoingDeckId, outFilter, false);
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
        activeDeck: this.activeDeck,
        autoMixStatus: this.autoMixStatus,
        dspSnapshot,
      });
    }
    for (const listener of this.dspListeners) {
      listener(dspSnapshot);
    }
  }
}

export const audioEngine = new DualDeckAudioEngine();
