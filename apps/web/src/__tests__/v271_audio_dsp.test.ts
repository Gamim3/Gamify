import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTOEQ_CATALOG_COUNT,
  getAllAutoEqCatalogEntries,
  getAutoEqProfileById,
  searchAutoEqCatalog,
} from "../data/autoeqCatalog";
import {
  buildSoftKneeLimiterCurve,
  clearUntaggedTrackGainCache,
  computeSmartCueInPlan,
  DualDeckAudioEngine,
  getCachedUntaggedTrackGain,
  LOUDNESS_OFFSET_STORAGE_KEY,
  MATCHED_LOUDNESS_TARGET_LUFS,
  measureAudioBufferLoudnessBs1770,
  measurePcmLoudnessBs1770,
  resolveMatchedDeckLoudness,
  scanSweetFadeEnvelope,
  scanSweetFadeEnvelopeFromAudioBuffer,
  setCachedMeasuredTrackLoudness,
  setCachedUntaggedTrackGain,
  softLimitTruePeak,
  SWEET_FADE_COLD_OPEN_GUARD_SEC,
  SWEET_FADE_MAX_HTTP_DECODE_BYTES,
  TRUE_PEAK_LIMITER_THRESHOLD,
  UNTAGGED_LUFS_CACHE_STORAGE_KEY,
  UNTAGGED_MAX_GAIN_DB,
  UNTAGGED_MIN_GAIN_DB,
  UntaggedLoudnessNormalizer,
} from "../lib/audioEngine";
import {
  getNativeBridge,
  type GamifyNativeBridge,
} from "../lib/nativeBridge";
import { biquadGainDbAtFreq } from "../components/ParametricEqGraph";
import { EQ_STORAGE_KEY, loadSavedEq } from "../store/slices/playbackSlice";
import {
  computeRbjBiquadCoefficients,
  evaluateParametricBandGainDb,
  normalizeWebAudioBiquadType,
  parseAutoEqText,
  type ParametricBand,
} from "../lib/parametricEq";
import {
  autoSwitchDspForOutput,
  buildOutputDspProfileFromEq,
  clearOutputDspProfiles,
  getOutputDspProfile,
  normalizeOutputProfileKey,
  OUTPUT_DSP_PROFILES_STORAGE_KEY,
  removeOutputDspProfile,
  resolveActiveOutputDescriptor,
  saveOutputDspProfile,
  syncBoundOutputDspForEq,
} from "../store/slices/audioSlice";
import type { EqSettings, Track } from "../types/music";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "t-1",
    title: "Test Track",
    artist: "Test Artist",
    album: "Test Album",
    durationSecs: 210,
    bpm: 124,
    genre: "Electronic",
    ...overrides,
  } as Track;
}

function makeEq(overrides: Partial<EqSettings> = {}): EqSettings {
  return {
    enabled: true,
    preset: "Flat",
    preampDb: 0,
    bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    replayGain: "track",
    playbackSpeed: 1,
    mode: "graphic",
    crossfeed: 0,
    stereoBalance: 0,
    monoDownmix: false,
    ...overrides,
  };
}

describe("v2.7.1 Wave 1 — Audio Engine, Sweet Fades & Audiophile DSP", () => {
  beforeEach(() => {
    if (typeof localStorage !== "undefined") {
      localStorage.clear();
    }
    clearOutputDspProfiles();
  });

  describe("1. Real Envelope Sweet Fades (-24 dB intro, -18 dB outro, <0.35s cold-open guard)", () => {
    it("detects intro onset (-24 dB) and outro decay (-18 dB) knees accurately", () => {
      const sr = 8000;
      const totalSecs = 25;
      const totalFrames = sr * totalSecs;
      const pcm = new Float32Array(totalFrames * 2);

      // 3.0s silence -> 18.0s loud 440 Hz tone -> 4.0s silence tail
      for (let f = 3 * sr; f < 21 * sr; f++) {
        const s = 0.5 * Math.sin((2 * Math.PI * 440 * f) / sr);
        pcm[f * 2] = s;
        pcm[f * 2 + 1] = s;
      }

      const env = scanSweetFadeEnvelope(pcm, sr, 2);
      expect(env.isColdOpen).toBe(false);
      expect(Math.abs(env.introOnsetSec - 3.0)).toBeLessThanOrEqual(0.1);
      expect(Math.abs(env.recommendedCueInSec - 3.0)).toBeLessThanOrEqual(0.1);
      expect(Math.abs(env.outroDecaySec - 21.0)).toBeLessThanOrEqual(0.1);

      const plan = computeSmartCueInPlan(makeTrack({ id: "out" }), makeTrack({ id: "in" }), true, false, env);
      expect(plan.coldOpenGuardTriggered).toBe(false);
      expect(Math.abs(plan.cueInSec - 3.0)).toBeLessThanOrEqual(0.1);
      expect(plan.outroDecaySec).toBe(env.outroDecaySec);
    });

    it("enforces < 0.35s cold-open guard forcing cueInSec = 0 so immediate vocals are never clipped", () => {
      const sr = 8000;
      const totalFrames = sr * 10;
      const pcm = new Float32Array(totalFrames * 2);

      // Cold-open vocal onset at 0.15s (< 0.35s)
      const startFrame = Math.floor(0.15 * sr);
      for (let f = startFrame; f < totalFrames; f++) {
        const s = 0.45 * Math.sin((2 * Math.PI * 880 * f) / sr);
        pcm[f * 2] = s;
        pcm[f * 2 + 1] = s;
      }

      const env = scanSweetFadeEnvelope(pcm, sr, 2);
      expect(env.isColdOpen).toBe(true);
      expect(env.introOnsetSec).toBeLessThan(SWEET_FADE_COLD_OPEN_GUARD_SEC);
      expect(env.recommendedCueInSec).toBe(0);

      const plan = computeSmartCueInPlan(makeTrack({ id: "out" }), makeTrack({ id: "in" }), true, false, env);
      expect(plan.coldOpenGuardTriggered).toBe(true);
      expect(plan.cueInSec).toBe(0);

      // Explicit mid-mix skip (`skippedWhileMixing = true`) MUST still jump to energetic peak cue-in
      const midMixPlan = computeSmartCueInPlan(
        makeTrack({ id: "out", bpm: 126 }),
        makeTrack({ id: "in", bpm: 126, durationSecs: 210 }),
        true,
        true,
        env
      );
      expect(midMixPlan.cueInSec).toBeGreaterThanOrEqual(14);
    });

    it("never triggers early outro fade-out on a quiet mid-song bridge and scans AudioBuffer planar channels directly", () => {
      const sr = 8000;
      const totalSecs = 60;
      const totalFrames = sr * totalSecs;
      const left = new Float32Array(totalFrames);
      const right = new Float32Array(totalFrames);

      // 2s intro silence -> loud verse (2..22s) -> quiet -50 dBFS bridge (22..36s) -> loud final chorus (36..57s) -> 3s tail silence
      for (let f = 2 * sr; f < 57 * sr; f++) {
        const amp = f >= 22 * sr && f < 36 * sr ? 0.003 : 0.45;
        const s = amp * Math.sin((2 * Math.PI * 440 * f) / sr);
        left[f] = s;
        right[f] = s;
      }

      const mockAudioBuffer = {
        sampleRate: sr,
        numberOfChannels: 2,
        length: totalFrames,
        duration: totalSecs,
        getChannelData: (c: number) => (c === 0 ? left : right),
      } as unknown as AudioBuffer;

      const env = scanSweetFadeEnvelopeFromAudioBuffer(mockAudioBuffer);
      expect(Math.abs(env.introOnsetSec - 2.0)).toBeLessThanOrEqual(0.1);
      expect(Math.abs(env.outroDecaySec - 57.0)).toBeLessThanOrEqual(0.1);
    });

    it("never re-downloads 50–150 MB remote FLACs over HTTP and aborts oversized HTTP streams cleanly", async () => {
      const engine = new DualDeckAudioEngine();
      const fetchSpy = vi.fn();
      const decodeSpy = vi.fn();

      // 1. 85 MB remote FLAC metadata -> skipped immediately with ZERO network calls
      const remoteFlac = makeTrack({
        id: "flac-85mb",
        suffix: "flac",
        sizeBytes: 85 * 1024 * 1024,
        streamUrl: "https://navidrome.local/rest/stream?id=flac-85mb",
      });
      const resFlac = await engine.probeTrackSweetFade(remoteFlac, {
        allowHttpFetch: true,
        fetchImpl: fetchSpy as unknown as typeof fetch,
        decodeAudioData: decodeSpy,
      });
      expect(resFlac).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(decodeSpy).not.toHaveBeenCalled();

      // 2. Unknown-size remote FLAC without sizeBytes -> skipped upfront with ZERO network calls
      const unknownSizeFlac = makeTrack({
        id: "flac-unknown",
        suffix: "flac",
        streamUrl: "https://navidrome.local/rest/stream?id=flac-unknown",
      });
      const resUnknown = await engine.probeTrackSweetFade(unknownSizeFlac, {
        allowHttpFetch: true,
        fetchImpl: fetchSpy as unknown as typeof fetch,
        decodeAudioData: decodeSpy,
      });
      expect(resUnknown).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();

      // 3. HTTP stream reporting oversized Content-Length (> 12 MiB) -> aborted before reading body
      let capturedSignal: AbortSignal | undefined;
      const oversizeFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return {
          ok: true,
          headers: new Headers({ "content-length": String(SWEET_FADE_MAX_HTTP_DECODE_BYTES + 1024) }),
          arrayBuffer: vi.fn(async () => new ArrayBuffer(0)),
        } as unknown as Response;
      });
      const mp3Oversize = makeTrack({
        id: "mp3-huge",
        suffix: "mp3",
        streamUrl: "https://navidrome.local/rest/stream?id=mp3-huge",
      });
      const resOversize = await engine.probeTrackSweetFade(mp3Oversize, {
        allowHttpFetch: true,
        fetchImpl: oversizeFetch as unknown as typeof fetch,
        decodeAudioData: decodeSpy,
      });
      expect(resOversize).toBeNull();
      expect(capturedSignal?.aborted).toBe(true);
      expect(decodeSpy).not.toHaveBeenCalled();
    });
  });

  describe("2. Per-Output Auto-Switching EQ / DSP Profiles", () => {
    it("normalizes sink/dac/cast keys and persists profiles in emify_output_dsp_profiles_v1", () => {
      expect(normalizeOutputProfileKey("sink", "USB-DAC-1")).toBe("sink:usb-dac-1");
      expect(normalizeOutputProfileKey("dac", "Focusrite Scarlett 2i2")).toBe(
        "dac:focusrite_scarlett_2i2"
      );
      expect(normalizeOutputProfileKey("cast", "living-room-tv")).toBe("cast:living-room-tv");

      const desc = resolveActiveOutputDescriptor({
        sinkId: "default",
        nativeOutputDeviceName: "Schiit Modi+",
      });
      expect(desc.kind).toBe("dac");
      expect(desc.key).toBe("dac:schiit_modi");

      const eq = makeEq({
        enabled: true,
        mode: "parametric",
        preset: "Sennheiser HD 650 (Harman)",
        preampDb: -6.1,
        crossfeed: 0.35,
      });
      const profile = buildOutputDspProfileFromEq(desc.key, desc.label, eq);
      saveOutputDspProfile(desc.key, profile);

      const raw = localStorage.getItem(OUTPUT_DSP_PROFILES_STORAGE_KEY);
      expect(raw).toBeTruthy();
      expect(getOutputDspProfile(desc.key)?.autoeqPresetName).toBe("Sennheiser HD 650 (Harman)");
    });

    it("auto-switches DSP settings when switching between bound outputs", () => {
      const hpKey = normalizeOutputProfileKey("sink", "headphones-sink");
      const spkKey = normalizeOutputProfileKey("sink", "studio-monitors");

      saveOutputDspProfile(
        hpKey,
        buildOutputDspProfileFromEq(
          hpKey,
          "Headphones",
          makeEq({
            enabled: true,
            mode: "parametric",
            preset: "Sony WH-1000XM5 (Harman)",
            preampDb: -5.4,
            crossfeed: 0.4,
          })
        )
      );
      saveOutputDspProfile(
        spkKey,
        buildOutputDspProfileFromEq(
          spkKey,
          "Studio Monitors",
          makeEq({
            enabled: false,
            mode: "graphic",
            preset: "Flat",
            preampDb: 0,
            crossfeed: 0,
          })
        )
      );

      let currentEq = makeEq();
      const applyPatch = vi.fn((patch: Partial<EqSettings>) => {
        currentEq = { ...currentEq, ...patch };
      });

      const appliedHp = autoSwitchDspForOutput(hpKey, currentEq, applyPatch);
      expect(appliedHp?.preset).toBe("Sony WH-1000XM5 (Harman)");
      expect(currentEq.preampDb).toBe(-5.4);
      expect(currentEq.crossfeed).toBe(0.4);
      expect(currentEq.enabled).toBe(true);

      const appliedSpk = autoSwitchDspForOutput(spkKey, currentEq, applyPatch);
      expect(appliedSpk?.preset).toBe("Flat");
      expect(currentEq.enabled).toBe(false);
      expect(currentEq.crossfeed).toBe(0);

      removeOutputDspProfile(hpKey);
      expect(getOutputDspProfile(hpKey)).toBeNull();
    });

    it("restores unbound baseline DSP profile when switching from a bound output to an unbound output", () => {
      const hpKey = normalizeOutputProfileKey("sink", "headphones-a");
      const unboundSpkKey = normalizeOutputProfileKey("sink", "speakers-b-unbound");

      // Bound Output A has +8 dB bass boost headphone EQ + crossfeed
      saveOutputDspProfile(
        hpKey,
        buildOutputDspProfileFromEq(
          hpKey,
          "Headphones A",
          makeEq({
            enabled: true,
            mode: "graphic",
            preset: "Headphone +8dB",
            preampDb: -6,
            bands: [8, 8, 5, 0, 0, 0, 0, 2, 3, 2],
            crossfeed: 0.45,
          })
        )
      );

      // Start on unbound baseline (Flat, disabled, 0 crossfeed)
      let currentEq = makeEq({
        enabled: false,
        mode: "graphic",
        preset: "Flat",
        preampDb: 0,
        bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        crossfeed: 0,
      });
      const updateEq = vi.fn((patch: Partial<EqSettings>) => {
        currentEq = { ...currentEq, ...patch };
      });

      // Switch to Output A (bound) -> applies +8 dB headphone EQ
      autoSwitchDspForOutput(hpKey, currentEq, updateEq);
      expect(currentEq.enabled).toBe(true);
      expect(currentEq.bands[0]).toBe(8);
      expect(currentEq.crossfeed).toBe(0.45);

      // Switch to Output B (UNBOUND) -> MUST restore baseline Flat instead of leaving +8 dB stuck!
      const restored = autoSwitchDspForOutput(unboundSpkKey, currentEq, updateEq);
      expect(restored).not.toBeNull();
      expect(currentEq.enabled).toBe(false);
      expect(currentEq.preset).toBe("Flat");
      expect(currentEq.preampDb).toBe(0);
      expect(currentEq.bands).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      expect(currentEq.crossfeed).toBe(0);
    });

    it("auto-syncs live user EQ/Parametric/Preamp/Crossfeed edits on a bound output and forwards HP/LP/Notch to Native Rust", () => {
      const originalNative = (window as unknown as { __GAMIFY_NATIVE__?: GamifyNativeBridge })
        .__GAMIFY_NATIVE__;
      const setEqSpy = vi.fn().mockResolvedValue(undefined);
      const setRgSpy = vi.fn().mockResolvedValue(undefined);

      (window as unknown as { __GAMIFY_NATIVE__?: GamifyNativeBridge }).__GAMIFY_NATIVE__ = {
        platform: "electron",
        isDesktop: true,
        window: {
          minimize: vi.fn(),
          toggleMaximize: vi.fn(),
          close: vi.fn(),
          startDragging: vi.fn(),
          setTitle: vi.fn(),
        },
        discordRpc: { update: vi.fn(), clear: vi.fn(), status: vi.fn() },
        offlineFs: { available: false },
        companionSidecar: { available: false },
        audioEngine: {
          available: true,
          getState: vi.fn().mockResolvedValue({ available: true }),
          setEq: setEqSpy,
          setReplayGainMode: setRgSpy,
        },
      };

      try {
        const engine = new DualDeckAudioEngine();
        const dacKey = normalizeOutputProfileKey("dac", "Topping DX3 Pro+");
        const unboundKey = normalizeOutputProfileKey("dac", "HDMI Monitor");

        saveOutputDspProfile(
          dacKey,
          buildOutputDspProfileFromEq(
            dacKey,
            "Topping DX3 Pro+",
            makeEq({
              enabled: true,
              mode: "parametric",
              preset: "Initial AutoEQ",
              preampDb: -4.0,
              crossfeed: 0.25,
              parametricBands: [
                { id: "b1", enabled: true, type: "highpass", frequency: 32, gainDb: 0, q: 0.71 },
                { id: "b2", enabled: true, type: "notch", frequency: 6200, gainDb: 0, q: 4.5 },
                { id: "b3", enabled: true, type: "lowpass", frequency: 17500, gainDb: 0, q: 0.71 },
              ],
            })
          )
        );

        let currentEq = makeEq({ enabled: false, preset: "Flat" });
        const updateEq = (patch: Partial<EqSettings>) => {
          currentEq = { ...currentEq, ...patch };
          engine.applyEqSettings(currentEq);
        };

        // 1. Switch to bound DAC -> Native Rust receives exact "highpass", "notch", "lowpass", preamp, crossfeed
        autoSwitchDspForOutput(dacKey, currentEq, updateEq);
        expect(setEqSpy).toHaveBeenCalled();
        const nativePayload = setEqSpy.mock.calls[setEqSpy.mock.calls.length - 1][0];
        expect(nativePayload.mode).toBe("parametric");
        expect(nativePayload.preampDb).toBe(-4.0);
        expect(nativePayload.crossfeed).toBe(0.25);
        expect(nativePayload.parametricBands.map((b: { type: string }) => b.type)).toEqual([
          "highpass",
          "notch",
          "lowpass",
        ]);

        // 2. User tweaks preampDb (-2.5) and crossfeed (0.55) while bound DAC is active
        updateEq({ preampDb: -2.5, crossfeed: 0.55 });
        syncBoundOutputDspForEq(currentEq);

        // 3. Switch away to unbound HDMI monitor -> restores Flat baseline
        autoSwitchDspForOutput(unboundKey, currentEq, updateEq);
        expect(currentEq.enabled).toBe(false);
        expect(currentEq.crossfeed).toBe(0);

        // 4. Switch BACK to bound DAC -> preserves user's tweaked -2.5 dB preamp & 0.55 crossfeed!
        autoSwitchDspForOutput(dacKey, currentEq, updateEq);
        expect(currentEq.enabled).toBe(true);
        expect(currentEq.preampDb).toBe(-2.5);
        expect(currentEq.crossfeed).toBe(0.55);
      } finally {
        if (originalNative === undefined) {
          delete (window as unknown as { __GAMIFY_NATIVE__?: GamifyNativeBridge }).__GAMIFY_NATIVE__;
        } else {
          (window as unknown as { __GAMIFY_NATIVE__?: GamifyNativeBridge }).__GAMIFY_NATIVE__ =
            originalNative;
        }
      }
    });
  });

  describe("3. Untagged Track Loudness Fallback (-14 LUFS, [-9, +1.5] dB cumulative integrated, zero mid-song pumping)", () => {
    it("attenuates hot untagged audio and gently boosts quiet untagged audio within [-9, +1.5] dB", () => {
      const sr = 8000;
      const hotNorm = new UntaggedLoudnessNormalizer(sr);
      const hotPcm = new Float32Array(sr * 12 * 2);
      for (let i = 0; i < sr * 12; i++) {
        const s = 0.9 * Math.sin((2 * Math.PI * 1000 * i) / sr);
        hotPcm[i * 2] = s;
        hotPcm[i * 2 + 1] = s;
      }
      hotNorm.processInterleavedStereo(hotPcm);
      expect(hotNorm.getCurrentGainDb()).toBeLessThan(-4);
      expect(hotNorm.getCurrentGainDb()).toBeGreaterThanOrEqual(UNTAGGED_MIN_GAIN_DB - 0.01);
      expect(hotNorm.isUpwardLocked()).toBe(true);
      for (let i = 0; i < hotPcm.length; i++) {
        expect(Math.abs(hotPcm[i])).toBeLessThanOrEqual(1.0);
      }

      const quietNorm = new UntaggedLoudnessNormalizer(sr);
      const quietPcm = new Float32Array(sr * 8 * 2);
      for (let i = 0; i < sr * 8; i++) {
        const s = 0.04 * Math.sin((2 * Math.PI * 1000 * i) / sr);
        quietPcm[i * 2] = s;
        quietPcm[i * 2 + 1] = s;
      }
      quietNorm.processInterleavedStereo(quietPcm);
      expect(quietNorm.getCurrentGainDb()).toBeGreaterThan(1.0);
      expect(quietNorm.getCurrentGainDb()).toBeLessThanOrEqual(UNTAGGED_MAX_GAIN_DB + 0.01);
      expect(UNTAGGED_MAX_GAIN_DB).toBeLessThanOrEqual(1.5);
    });

    it("guarantees ZERO mid-song upward pumping when a loud chorus drops into a quiet bridge and caches settled per-track gain", () => {
      clearUntaggedTrackGainCache();
      const sr = 8000;
      const norm = new UntaggedLoudnessNormalizer(sr);

      // 12s loud chorus (~-3 LUFS) -> attenuates smoothly & locks upward gain (>= 10s active)
      const chorus = new Float32Array(sr * 12 * 2);
      for (let i = 0; i < sr * 12; i++) {
        const s = 0.85 * Math.sin((2 * Math.PI * 1000 * i) / sr);
        chorus[i * 2] = s;
        chorus[i * 2 + 1] = s;
      }
      norm.processInterleavedStereo(chorus);
      const gainAfterChorus = norm.getCurrentGainDb();
      expect(gainAfterChorus).toBeLessThan(-4);
      expect(norm.isUpwardLocked()).toBe(true);

      // 15s quiet verse/bridge (~-22 LUFS, > 10 dB below chorus) -> gain MUST NEVER pump upward!
      const quietBridge = new Float32Array(sr * 15 * 2);
      for (let i = 0; i < sr * 15; i++) {
        const s = 0.08 * Math.sin((2 * Math.PI * 1000 * i) / sr);
        quietBridge[i * 2] = s;
        quietBridge[i * 2 + 1] = s;
      }
      norm.processInterleavedStereo(quietBridge);
      expect(norm.getCurrentGainDb()).toBeLessThanOrEqual(gainAfterChorus + 1e-4);

      // Per-track LRU cache persists to emify_untagged_lufs_cache_v1 & seeds replay at settled gain from 0.0s
      setCachedUntaggedTrackGain("track-hot-1", gainAfterChorus, norm.getEstimatedLufs());
      expect(localStorage.getItem(UNTAGGED_LUFS_CACHE_STORAGE_KEY)).toContain("track-hot-1");
      const cached = getCachedUntaggedTrackGain("track-hot-1");
      expect(cached).not.toBeNull();
      expect(cached!.gainDb).toBeCloseTo(gainAfterChorus, 1);

      const replayNorm = new UntaggedLoudnessNormalizer(sr);
      replayNorm.seedCachedGainDb(cached!.gainDb, cached!.estimatedLufs);
      expect(replayNorm.getCurrentGainDb()).toBeCloseTo(gainAfterChorus, 1);
      expect(replayNorm.isUpwardLocked()).toBe(true);
    });

    it("soft-knee tanh true-peak limiter preserves <= 0.98 and caps spikes <= 1.0", () => {
      expect(softLimitTruePeak(0.5)).toBe(0.5);
      expect(softLimitTruePeak(-TRUE_PEAK_LIMITER_THRESHOLD)).toBe(-TRUE_PEAK_LIMITER_THRESHOLD);
      expect(softLimitTruePeak(0.99)).toBeGreaterThan(TRUE_PEAK_LIMITER_THRESHOLD);
      expect(softLimitTruePeak(0.99)).toBeLessThan(1.0);
      expect(softLimitTruePeak(2.5)).toBeLessThanOrEqual(1.0);
      expect(softLimitTruePeak(-5.0)).toBeGreaterThanOrEqual(-1.0);
    });

    it("activates fallback ONLY when REPLAYGAIN_* tags are absent", () => {
      const engine = new DualDeckAudioEngine();
      engine.applyEqSettings(makeEq({ replayGain: "track" }));

      const untagged = makeTrack({ id: "untagged" });
      const tagged = makeTrack({ id: "tagged", replayGainTrackDb: -4.2, replayGainTrackPeak: 0.95 });

      expect(engine.isUntaggedLoudnessFallbackActive(untagged)).toBe(true);
      expect(engine.isUntaggedLoudnessFallbackActive(tagged)).toBe(false);

      engine.applyEqSettings(makeEq({ replayGain: "off" }));
      expect(engine.isUntaggedLoudnessFallbackActive(untagged)).toBe(false);
    });

    it("gates digital silence and -60 dBFS noise floor (0.0 dB gain) and treats 0.0 dB ReplayGain as a valid tag", () => {
      // 1. 0.0 dB ReplayGain tag MUST NOT be treated as falsy/untagged!
      const engine = new DualDeckAudioEngine();
      engine.applyEqSettings(makeEq({ replayGain: "track" }));
      const zeroTrackRg = makeTrack({ id: "rg-zero-track", replayGainTrackDb: 0 });
      expect(engine.isUntaggedLoudnessFallbackActive(zeroTrackRg)).toBe(false);

      engine.applyEqSettings(makeEq({ replayGain: "album" }));
      const zeroAlbumRg = makeTrack({ id: "rg-zero-album", replayGainAlbumDb: 0 });
      expect(engine.isUntaggedLoudnessFallbackActive(zeroAlbumRg)).toBe(false);

      // 2. Digital silence & -60 dBFS noise floor across 44.1k..192k + NaN/Inf safety
      for (const sr of [44100, 48000, 96000, 192000]) {
        const norm = new UntaggedLoudnessNormalizer(sr);
        const silence = new Float32Array(sr * 3 * 2); // 3s silence
        norm.processInterleavedStereo(silence);
        expect(norm.getCurrentGainDb()).toBe(0);

        // 3s of -60 dBFS RMS noise floor (amp 0.0014 -> -60.08 dBFS RMS)
        const noiseFloor = new Float32Array(sr * 3 * 2);
        for (let i = 0; i < sr * 3; i++) {
          const s = 0.0014 * Math.sin((2 * Math.PI * 3000 * i) / sr);
          noiseFloor[i * 2] = s;
          noiseFloor[i * 2 + 1] = -s;
        }
        norm.processInterleavedStereo(noiseFloor);
        expect(norm.getCurrentGainDb()).toBe(0);

        // NaN / Inf safety
        const bad = new Float32Array([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.5]);
        norm.processInterleavedStereo(bad);
        for (const v of bad) {
          expect(Number.isFinite(v)).toBe(true);
          expect(Math.abs(v)).toBeLessThanOrEqual(1.0);
        }
      }
    });
  });

  describe("4. Expanded Parametric EQ Filters (HP/LP/Notch) & Bundled Offline AutoEQ Catalog", () => {
    it("computes accurate RBJ frequency responses for HighPass, LowPass, and Notch", () => {
      const hp: ParametricBand = {
        id: "hp",
        enabled: true,
        type: "highpass",
        frequency: 1000,
        gainDb: 0,
        q: 0.707,
      };
      expect(evaluateParametricBandGainDb(hp, 100)).toBeLessThan(-25);
      expect(Math.abs(evaluateParametricBandGainDb(hp, 6000))).toBeLessThan(0.5);

      const lp: ParametricBand = {
        id: "lp",
        enabled: true,
        type: "lowpass",
        frequency: 1000,
        gainDb: 0,
        q: 0.707,
      };
      expect(Math.abs(evaluateParametricBandGainDb(lp, 100))).toBeLessThan(0.5);
      expect(evaluateParametricBandGainDb(lp, 8000)).toBeLessThan(-25);

      const notch: ParametricBand = {
        id: "no",
        enabled: true,
        type: "notch",
        frequency: 1000,
        gainDb: 0,
        q: 4.0,
      };
      expect(evaluateParametricBandGainDb(notch, 1000)).toBeLessThan(-30);
      expect(Math.abs(evaluateParametricBandGainDb(notch, 200))).toBeLessThan(0.5);
      expect(Math.abs(evaluateParametricBandGainDb(notch, 5000))).toBeLessThan(0.5);
    });

    it("parses EqualizerAPO .txt files containing HP, LP, and Notch filters", () => {
      const raw = [
        "# Studio HP/LP/Notch Chain",
        "Preamp: -3.5 dB",
        "Filter 1: ON HP Fc 35 Hz Q 0.71",
        "Filter 2: ON NO Fc 6000 Hz Q 5.0",
        "Filter 3: ON LP Fc 16500 Hz Q 0.71",
        "Filter 4: ON PK Fc 250 Hz Gain -2.0 dB Q 1.4",
      ].join("\n");

      const parsed = parseAutoEqText(raw);
      expect(parsed).not.toBeNull();
      expect(parsed!.name).toBe("Studio HP/LP/Notch Chain");
      expect(parsed!.preampDb).toBe(-3.5);
      expect(parsed!.bands.map((b) => b.type)).toEqual(["highpass", "notch", "lowpass", "peaking"]);
    });

    it("bundles >= 500 offline AutoEQ headphone/IEM presets with instant fuzzy search", () => {
      expect(AUTOEQ_CATALOG_COUNT).toBeGreaterThanOrEqual(500);
      expect(getAllAutoEqCatalogEntries().length).toBeGreaterThanOrEqual(500);

      const hd650 = searchAutoEqCatalog("hd 650");
      expect(hd650.length).toBeGreaterThan(0);
      expect(hd650[0].name).toContain("Sennheiser HD 650");

      const blessing = searchAutoEqCatalog("moondrop blessing 3");
      expect(blessing.length).toBeGreaterThan(0);
      expect(blessing[0].brand).toBe("Moondrop");
      expect(blessing[0].bands.length).toBeGreaterThanOrEqual(5);

      const profile = getAutoEqProfileById(blessing[0].id);
      expect(profile).not.toBeNull();
      expect(profile!.bands.length).toBe(blessing[0].bands.length);
    });

    it("clamps Nyquist frequencies (20 Hz..0.49*sr) and low Q (>= 0.05) with stable poles and maps Web Audio BiquadFilterNode types", async () => {
      // Near/above Nyquist at 44.1 kHz (Nyquist = 22,050 Hz -> max clamped = 21,609 Hz) and Q = 0
      for (const type of ["highpass", "lowpass", "notch", "peaking", "lowshelf", "highshelf"] as const) {
        const coeffsHigh = computeRbjBiquadCoefficients(
          { enabled: true, type, frequency: 40_000, gainDb: 6, q: 0 },
          44_100
        );
        const coeffsLow = computeRbjBiquadCoefficients(
          { enabled: true, type, frequency: -50, gainDb: -6, q: 0.01 },
          44_100
        );
        for (const c of [coeffsHigh, coeffsLow]) {
          expect(Number.isFinite(c.b0)).toBe(true);
          expect(Number.isFinite(c.b1)).toBe(true);
          expect(Number.isFinite(c.b2)).toBe(true);
          expect(Number.isFinite(c.a1)).toBe(true);
          expect(Number.isFinite(c.a2)).toBe(true);
          // Jury stability criterion for 2nd-order real IIR denominator 1 + a1*z^-1 + a2*z^-2:
          // |a2| < 1 and |a1| < 1 + a2 guarantees both poles lie strictly inside the unit circle!
          expect(Math.abs(c.a2)).toBeLessThan(1);
          expect(Math.abs(c.a1)).toBeLessThan(1 + c.a2 + 1e-9);
        }
      }

      // LowPass at 30,000 Hz on 44.1 kHz clamps to 21,609 Hz (actively attenuates near Nyquist instead of bypassing to identity)
      const nyquistLp = computeRbjBiquadCoefficients(
        { enabled: true, type: "lowpass", frequency: 30_000, gainDb: 0, q: 0.707 },
        44_100
      );
      expect(nyquistLp.b0).not.toBe(1);

      expect(normalizeWebAudioBiquadType("HighPass")).toBe("highpass");
      expect(normalizeWebAudioBiquadType("HPQ")).toBe("highpass");
      expect(normalizeWebAudioBiquadType("LowPass")).toBe("lowpass");
      expect(normalizeWebAudioBiquadType("LPF")).toBe("lowpass");
      expect(normalizeWebAudioBiquadType("Notch")).toBe("notch");
      expect(normalizeWebAudioBiquadType("NO")).toBe("notch");

      // Verify live Web Audio BiquadFilterNode mapping & Nyquist/Q clamping on DualDeckAudioEngine
      const origAudioContext = window.AudioContext;
      const createdBiquads: Array<{
        type: string;
        frequency: { value: number };
        Q: { value: number };
        gain: { value: number };
        connect: ReturnType<typeof vi.fn>;
      }> = [];
      class MockAudioContext {
        sampleRate = 44100;
        state = "running";
        currentTime = 0;
        destination = {};
        resume = vi.fn().mockResolvedValue(undefined);
        createMediaElementSource = vi.fn(() => ({
          connect: vi.fn().mockReturnThis(),
        }));
        createGain = vi.fn(() => {
          const g = { gain: { value: 1 }, connect: vi.fn((n: unknown) => n) };
          return g;
        });
        createBiquadFilter = vi.fn(() => {
          const f = {
            type: "peaking",
            frequency: { value: 350 },
            Q: { value: 1 },
            gain: { value: 0 },
            connect: vi.fn((n: unknown) => n),
          };
          createdBiquads.push(f);
          return f;
        });
      }
      window.AudioContext = MockAudioContext as unknown as typeof AudioContext;
      try {
        const eng = new DualDeckAudioEngine({ iosDirectAudio: false });
        await eng.loadAndPlay(
          makeTrack({ id: "biquad-test", streamUrl: "https://navidrome.local/stream.mp3" }),
          false
        );
        eng.applyEqSettings(
          makeEq({
            enabled: true,
            mode: "parametric",
            preset: "HP-LP-Notch",
            parametricBands: [
              { id: "p1", enabled: true, type: "highpass", frequency: 5, gainDb: 12, q: 0.01 },
              { id: "p2", enabled: true, type: "lowpass", frequency: 30000, gainDb: 9, q: 0.05 },
              { id: "p3", enabled: true, type: "notch", frequency: 4000, gainDb: -6, q: 4.0 },
            ],
          })
        );
        // Filter 0 & 1 are deckA/deckB AutoMix filters; EQ nodes start after vocalStage biquads
        const hpNode = createdBiquads.find((n) => n.type === "highpass" && n.Q.value === 0.05);
        const lpNode = createdBiquads.find(
          (n) => n.type === "lowpass" && Math.abs(n.frequency.value - 44100 * 0.49) < 1
        );
        const notchNode = createdBiquads.find((n) => n.type === "notch" && n.frequency.value === 4000);
        expect(hpNode).toBeDefined();
        expect(hpNode!.frequency.value).toBe(20);
        expect(hpNode!.gain.value).toBe(0);
        expect(lpNode).toBeDefined();
        expect(lpNode!.Q.value).toBe(0.05);
        expect(lpNode!.gain.value).toBe(0);
        expect(notchNode).toBeDefined();
        expect(notchNode!.gain.value).toBe(0);
      } finally {
        window.AudioContext = origAudioContext;
      }
    });

    it("persists HP/LP/Notch across loadSavedEq reload, evaluates gainless curves in ParametricEqGraph, and forwards full Tauri setEq IPC", async () => {
      // 1. loadSavedEq reload hydration preserves highpass, lowpass, notch, and Q >= 0.05
      const savedPayload: EqSettings = makeEq({
        enabled: true,
        mode: "parametric",
        preset: "Studio Sub-Cut & Notch",
        preampDb: -3.2,
        crossfeed: 0.35,
        stereoBalance: -0.15,
        monoDownmix: false,
        parametricBands: [
          { id: "hp1", enabled: true, type: "highpass", frequency: 35, gainDb: 0, q: 0.71 },
          { id: "no1", enabled: true, type: "notch", frequency: 6000, gainDb: 0, q: 5.0 },
          { id: "lp1", enabled: true, type: "lowpass", frequency: 16500, gainDb: 0, q: 0.05 },
          { id: "pk1", enabled: true, type: "peaking", frequency: 250, gainDb: -2.5, q: 1.4 },
        ],
      });
      localStorage.setItem(EQ_STORAGE_KEY, JSON.stringify(savedPayload));

      const hydrated = loadSavedEq();
      expect(hydrated.enabled).toBe(true);
      expect(hydrated.mode).toBe("parametric");
      expect(hydrated.preampDb).toBe(-3.2);
      expect(hydrated.crossfeed).toBe(0.35);
      expect(hydrated.parametricBands?.map((b) => b.type)).toEqual([
        "highpass",
        "notch",
        "lowpass",
        "peaking",
      ]);
      expect(hydrated.parametricBands?.[2]?.q).toBe(0.05);

      // 2. ParametricEqGraph's biquadGainDbAtFreq delegates to evaluateParametricBandGainDb
      // so gainless HP/LP/Notch bands (gainDb === 0) render real attenuation curves instead of flat 0 dB!
      const hpBand: ParametricBand = {
        id: "g-hp",
        enabled: true,
        type: "highpass",
        frequency: 400,
        gainDb: 0,
        q: 0.707,
      };
      const lpBand: ParametricBand = {
        id: "g-lp",
        enabled: true,
        type: "lowpass",
        frequency: 3000,
        gainDb: 0,
        q: 0.707,
      };
      const notchBand: ParametricBand = {
        id: "g-no",
        enabled: true,
        type: "notch",
        frequency: 1000,
        gainDb: 0,
        q: 4.0,
      };
      expect(biquadGainDbAtFreq(hpBand, 50)).toBe(evaluateParametricBandGainDb(hpBand, 50, 48_000));
      expect(biquadGainDbAtFreq(hpBand, 50)).toBeLessThan(-25);
      expect(Math.abs(biquadGainDbAtFreq(hpBand, 4000))).toBeLessThan(0.3);

      expect(biquadGainDbAtFreq(lpBand, 15_000)).toBe(
        evaluateParametricBandGainDb(lpBand, 15_000, 48_000)
      );
      expect(biquadGainDbAtFreq(lpBand, 15_000)).toBeLessThan(-20);
      expect(Math.abs(biquadGainDbAtFreq(lpBand, 200))).toBeLessThan(0.3);

      expect(biquadGainDbAtFreq(notchBand, 1000)).toBe(
        evaluateParametricBandGainDb(notchBand, 1000, 48_000)
      );
      expect(biquadGainDbAtFreq(notchBand, 1000)).toBeLessThan(-30);

      // 3. Tauri Desktop nativeBridge.audioEngine.setEq forwards mode, parametricBands, crossfeed, stereoBalance, monoDownmix
      const w = window as unknown as {
        __GAMIFY_NATIVE__?: GamifyNativeBridge;
        __TAURI_INTERNALS__?: { invoke?: ReturnType<typeof vi.fn> };
      };
      const origNative = w.__GAMIFY_NATIVE__;
      const origTauri = w.__TAURI_INTERNALS__;
      const tauriInvokeSpy = vi.fn().mockResolvedValue(undefined);
      delete w.__GAMIFY_NATIVE__;
      w.__TAURI_INTERNALS__ = { invoke: tauriInvokeSpy };

      try {
        const bridge = getNativeBridge();
        expect(bridge.platform).toBe("tauri_desktop");
        await bridge.audioEngine?.setEq?.({
          enabled: true,
          preampDb: -4.5,
          bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
          preset: "Tauri HP/LP/Notch",
          mode: "parametric",
          parametricBands: hydrated.parametricBands,
          crossfeed: 0.4,
          stereoBalance: -0.2,
          monoDownmix: true,
        });
        expect(tauriInvokeSpy).toHaveBeenCalledWith("native_audio_set_eq", {
          config: expect.objectContaining({
            enabled: true,
            preampDb: -4.5,
            preset: "Tauri HP/LP/Notch",
            mode: "parametric",
            crossfeed: 0.4,
            stereoBalance: -0.2,
            monoDownmix: true,
            parametricBands: expect.arrayContaining([
              expect.objectContaining({ type: "highpass", frequency: 35 }),
              expect.objectContaining({ type: "notch", frequency: 6000 }),
              expect.objectContaining({ type: "lowpass", frequency: 16500, q: 0.05 }),
            ]),
          }),
        });
      } finally {
        if (origNative === undefined) delete w.__GAMIFY_NATIVE__;
        else w.__GAMIFY_NATIVE__ = origNative;
        if (origTauri === undefined) delete w.__TAURI_INTERNALS__;
        else w.__TAURI_INTERNALS__ = origTauri;
      }
    });
  });

  describe("5. Song-to-Song Matched Loudness (-16 LUFS Continuity Engine, +4 dB Limiter Headroom & BS.1770 Pre-Probe)", () => {
    it("matches -7 LUFS hot tracks and -24 LUFS quiet dynamic tracks with +4 dB transient headroom and ±1.5 LU continuity", () => {
      clearUntaggedTrackGainCache();

      // 1. Hot modern master (-7 LUFS, LRA 5, peak 1.0) -> attenuated -9.0 dB to -16.0 LUFS
      const hotTrack = makeTrack({ id: "hot-pop" });
      const hotRes = resolveMatchedDeckLoudness(hotTrack, null, "track", makeEq(), {
        integratedLufs: -7.0,
        loudnessRangeLu: 5.0,
        truePeakLinear: 1.0,
        source: "companion",
      });
      expect(hotRes.appliedDb).toBeCloseTo(-9.0, 2);
      expect(hotRes.effectiveLufs).toBeCloseTo(MATCHED_LOUDNESS_TARGET_LUFS, 2);
      expect(hotRes.clippingPrevented).toBe(false);

      // 2. Quiet dynamic 80s/acoustic track (-24 LUFS, LRA 14, single snare transient peak 0.98)
      // Perceived LUFS = -24 + 0.25 * (14 - 8) = -22.5 -> desires +6.5 dB.
      // With +4.0 dB transient limiter headroom (1.585 / 0.98 = +4.17 dB), gets > +4.0 dB instead of +0.17 dB starvation!
      const quietSnare = makeTrack({ id: "quiet-80s-snare" });
      const snareRes = resolveMatchedDeckLoudness(
        quietSnare,
        hotRes.effectiveLufs,
        "track",
        makeEq(),
        {
          integratedLufs: -24.0,
          loudnessRangeLu: 14.0,
          truePeakLinear: 0.98,
          source: "companion",
        }
      );
      expect(snareRes.appliedDb).toBeGreaterThan(4.0);
      expect(snareRes.clippingPrevented).toBe(true);
      expect(softLimitTruePeak(0.98 * snareRes.linearGain)).toBeLessThanOrEqual(1.0);

      // 3. Quiet track with moderate peak (0.65) gets full +6.5 dB boost -> matches hot track within ±1.0 LU
      const quietClean = makeTrack({ id: "quiet-acoustic" });
      const cleanRes = resolveMatchedDeckLoudness(
        quietClean,
        hotRes.effectiveLufs,
        "track",
        makeEq(),
        {
          integratedLufs: -24.0,
          loudnessRangeLu: 14.0,
          truePeakLinear: 0.65,
          source: "companion",
        }
      );
      expect(cleanRes.appliedDb).toBeCloseTo(6.5, 2);
      expect(Math.abs(cleanRes.effectiveLufs! - hotRes.effectiveLufs!)).toBeLessThanOrEqual(1.0);

      // 4. Continuity anchor: when previous track ended at -18.5 LUFS, next track drifts max +1.0 LU (<= ±1.5 LU)
      const anchored = resolveMatchedDeckLoudness(hotTrack, -18.5, "track", makeEq(), {
        integratedLufs: -7.0,
        loudnessRangeLu: 5.0,
        truePeakLinear: 1.0,
        source: "companion",
      });
      expect(anchored.continuityClamped).toBe(true);
      expect(anchored.effectiveLufs).toBeCloseTo(-17.5, 2);
      expect(Math.abs(anchored.effectiveLufs! - -18.5)).toBeLessThanOrEqual(1.5);

      // 5. Loudness Target / Makeup Offset (+3.0 dB -> -13.0 LUFS target)
      const boosted = resolveMatchedDeckLoudness(
        hotTrack,
        null,
        "track",
        { ...makeEq(), loudnessOffsetDb: 3.0 },
        {
          integratedLufs: -7.0,
          loudnessRangeLu: 5.0,
          truePeakLinear: 1.0,
          source: "companion",
        }
      );
      expect(boosted.targetLufs).toBeCloseTo(-13.0, 2);
      expect(boosted.appliedDb).toBeCloseTo(-6.0, 2);

      // 6. Cold fallback when completely unmeasured -> gentle -3.0 dB safety trim
      const cold = resolveMatchedDeckLoudness(makeTrack({ id: "unmeasured-cold" }), null, "track");
      expect(cold.source).toBe("cold_fallback");
      expect(cold.appliedDb).toBeCloseTo(-3.0, 2);
    });

    it("measures hot vs quiet PCM via client-side K-weighted BS.1770 probe without blindly attenuating quiet tracks", () => {
      const sr = 8000;
      const frames = sr * 4;
      const hotPcm = new Float32Array(frames * 2);
      const quietPcm = new Float32Array(frames * 2);
      for (let i = 0; i < frames; i++) {
        const sHot = 0.7 * Math.sin((2 * Math.PI * 1000 * i) / sr);
        const sQuiet = 0.08 * Math.sin((2 * Math.PI * 1000 * i) / sr);
        hotPcm[i * 2] = sHot;
        hotPcm[i * 2 + 1] = sHot;
        quietPcm[i * 2] = sQuiet;
        quietPcm[i * 2 + 1] = sQuiet;
      }

      const hotMeas = measurePcmLoudnessBs1770(hotPcm, sr, 2);
      const quietMeas = measurePcmLoudnessBs1770(quietPcm, sr, 2);
      expect(hotMeas).not.toBeNull();
      expect(quietMeas).not.toBeNull();
      expect(hotMeas!.integratedLufs).toBeGreaterThan(-10);
      expect(quietMeas!.integratedLufs).toBeLessThan(-20);

      // Verify AudioBuffer wrapper produces matching measurement and resolves to POSITIVE boost for quiet track
      const quietLeft = new Float32Array(frames);
      const quietRight = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        quietLeft[i] = quietPcm[i * 2];
        quietRight[i] = quietPcm[i * 2 + 1];
      }
      const bufMeas = measureAudioBufferLoudnessBs1770({
        sampleRate: sr,
        numberOfChannels: 2,
        length: frames,
        duration: 4,
        getChannelData: (c: number) => (c === 0 ? quietLeft : quietRight),
      } as unknown as AudioBuffer);
      expect(bufMeas).not.toBeNull();
      const quietResolved = resolveMatchedDeckLoudness(
        makeTrack({ id: "quiet-probed" }),
        null,
        "track",
        makeEq(),
        { ...bufMeas!, source: "probe" }
      );
      expect(quietResolved.appliedDb).toBeGreaterThan(5.0);
    });

    it("keeps post-mix untaggedLoudnessGain fixed at 1.0, applies independent per-deck static gains, and probes Companion /api/v1/library/loudness", async () => {
      clearUntaggedTrackGainCache();
      const origAudioContext = window.AudioContext;
      const createdGains: Array<{ gain: { value: number }; connect: ReturnType<typeof vi.fn> }> = [];
      class MockAudioContext {
        sampleRate = 48000;
        state = "running";
        currentTime = 0;
        destination = {};
        resume = vi.fn().mockResolvedValue(undefined);
        createMediaElementSource = vi.fn(() => ({ connect: vi.fn((n: unknown) => n) }));
        createGain = vi.fn(() => {
          const g = { gain: { value: 1 }, connect: vi.fn((n: unknown) => n) };
          createdGains.push(g);
          return g;
        });
        createBiquadFilter = vi.fn(() => ({
          type: "peaking",
          frequency: { value: 350 },
          Q: { value: 1 },
          gain: { value: 0 },
          connect: vi.fn((n: unknown) => n),
        }));
      }
      window.AudioContext = MockAudioContext as unknown as typeof AudioContext;

      try {
        const engine = new DualDeckAudioEngine({ iosDirectAudio: false });
        // Seed track A as hot (-7 LUFS) and query Companion for quiet track B (-23 LUFS)
        setCachedMeasuredTrackLoudness("untagged-hot-a", {
          integratedLufs: -7.0,
          loudnessRangeLu: 5.0,
          truePeakLinear: 0.99,
          source: "companion",
        });

        const trackA = makeTrack({
          id: "untagged-hot-a",
          streamUrl: "https://navidrome.local/stream-a.mp3",
          path: "Pop/Hot.mp3",
        });
        const trackB = makeTrack({
          id: "untagged-quiet-b",
          streamUrl: "https://navidrome.local/stream-b.mp3",
          path: "Acoustic/Quiet.mp3",
        });

        await engine.loadAndPlay(trackA, false);
        engine.preloadNext(trackB);

        const companionFetch = vi.fn(async () => ({
          ok: true,
          json: async () => [
            {
              trackId: "untagged-quiet-b",
              integratedLufs: -23.0,
              loudnessRangeLu: 12.0,
              truePeakLinear: 0.65,
              cached: true,
            },
          ],
        }));

        const probed = await engine.probeTrackLoudness(trackB, {
          companionBaseUrl: "http://127.0.0.1:4534",
          fetchImpl: companionFetch as unknown as typeof fetch,
        });
        expect(probed).not.toBeNull();
        expect(probed!.integratedLufs).toBe(-23.0);
        expect(companionFetch).toHaveBeenCalledTimes(1);

        // Deck A (hot -7 LUFS -> -9 dB = ~0.355) & Deck B (quiet -23 LUFS, LRA 12 -> +6 dB = ~1.995)
        const deckAGain = createdGains[0];
        const deckBGain = createdGains[1];
        expect(deckAGain.gain.value).toBeCloseTo(Math.pow(10, -9 / 20), 2);
        expect(deckBGain.gain.value).toBeCloseTo(Math.pow(10, 6 / 20), 2);

        // Shared post-mix untaggedLoudnessGain MUST stay strictly at unity 1.0 even after tick
        engine.tickUntaggedLoudnessFallback();
        const untaggedGainNode = (engine as unknown as { untaggedLoudnessGain: { gain: { value: number } } | null })
          .untaggedLoudnessGain;
        expect(untaggedGainNode?.gain.value).toBe(1.0);

        // Loudness offset persists and updates DSP snapshot
        engine.setLoudnessOffsetDb(2.5);
        expect(localStorage.getItem(LOUDNESS_OFFSET_STORAGE_KEY)).toBe("2.5");
        expect(engine.getDspSnapshot().loudnessOffsetDb).toBe(2.5);
        expect(engine.getDspSnapshot().effectiveTargetLufs).toBe(-13.5);
        engine.setLoudnessOffsetDb(0);
      } finally {
        window.AudioContext = origAudioContext;
      }
    });

    it("provides 100% bit-linear pass-through up to -0.17 dBFS and smooth +6 dB headroom limiting without clipping", () => {
      const curve = buildSoftKneeLimiterCurve(8192, 2.0);
      const sampleAt = (y: number) => {
        // Pre-scaled by 0.5x into [-1, +1] WaveShaper domain
        const x = Math.max(-1, Math.min(1, y * 0.5));
        const idx = Math.round(((x + 1) * 0.5) * (curve.length - 1));
        return curve[idx];
      };
      // Normal audio <= 0.95 is bit-linear unity (zero pumping / zero distortion)
      expect(sampleAt(0.5)).toBeCloseTo(0.5, 3);
      expect(sampleAt(0.95)).toBeCloseTo(0.95, 3);
      expect(sampleAt(-0.8)).toBeCloseTo(-0.8, 3);
      // Transient peaks up to +5.6 dB (1.9x) round smoothly below 1.0 instead of brick-wall clipping
      expect(sampleAt(1.5)).toBeGreaterThan(0.98);
      expect(sampleAt(1.5)).toBeLessThanOrEqual(1.0);
      expect(sampleAt(1.9)).toBeLessThanOrEqual(1.0);
    });

    it("batches up to 5 upcoming untagged tracks in a single prewarmQueueLoudness request and never jumps active deck gain mid-song", async () => {
      clearUntaggedTrackGainCache();
      const origAudioContext = window.AudioContext;
      const createdGains: Array<{ gain: { value: number }; connect: ReturnType<typeof vi.fn> }> = [];
      class MockAudioContext {
        sampleRate = 48000;
        state = "running";
        currentTime = 0;
        destination = {};
        resume = vi.fn().mockResolvedValue(undefined);
        createMediaElementSource = vi.fn(() => ({ connect: vi.fn((n: unknown) => n) }));
        createGain = vi.fn(() => {
          const g = { gain: { value: 1 }, connect: vi.fn((n: unknown) => n) };
          createdGains.push(g);
          return g;
        });
        createBiquadFilter = vi.fn(() => ({
          type: "peaking",
          frequency: { value: 350 },
          Q: { value: 1 },
          gain: { value: 0 },
          connect: vi.fn((n: unknown) => n),
        }));
      }
      window.AudioContext = MockAudioContext as unknown as typeof AudioContext;

      try {
        const engine = new DualDeckAudioEngine();
        const activeTrack = makeTrack({
          id: "active-untagged",
          path: "/music/active.flac",
          streamUrl: "https://navidrome.example.com/rest/stream.view?id=active",
        });
        await engine.loadAndPlay(activeTrack, true);

        // Simulate active deck already 2.0s into playback
        const deckAEl = (engine as unknown as { deckA: HTMLAudioElement }).deckA;
        Object.defineProperty(deckAEl, "currentTime", { value: 2.0, configurable: true });
        const deckAGain = createdGains[0];
        const gainBeforeProbe = deckAGain.gain.value;

        const batchFetch = vi.fn(async () => ({
          ok: true,
          json: async () => [
            { trackId: "active-untagged", integratedLufs: -7.0, loudnessRangeLu: 5, truePeakLinear: 0.98 },
            { trackId: "q-1", integratedLufs: -11.0, loudnessRangeLu: 6, truePeakLinear: 0.95 },
            { trackId: "q-2", integratedLufs: -20.0, loudnessRangeLu: 11, truePeakLinear: 0.7 },
          ],
        }));

        // Probing active track mid-song caches result without jumping audible active deck gain
        await engine.probeTrackLoudness(activeTrack, {
          companionBaseUrl: "http://127.0.0.1:4534",
          fetchImpl: batchFetch as unknown as typeof fetch,
        });
        expect(deckAGain.gain.value).toBeCloseTo(gainBeforeProbe, 4);

        // Batch pre-warm up to 5 upcoming tracks in 1 single Companion call
        const upcoming = [
          makeTrack({ id: "q-1", path: "/music/q1.flac" }),
          makeTrack({ id: "q-2", path: "/music/q2.flac" }),
        ];
        const warmed = await engine.prewarmQueueLoudness(upcoming, {
          companionBaseUrl: "http://127.0.0.1:4534",
          fetchImpl: batchFetch as unknown as typeof fetch,
        });
        expect(warmed).toBe(2);
      } finally {
        window.AudioContext = origAudioContext;
      }
    });
  });
});
