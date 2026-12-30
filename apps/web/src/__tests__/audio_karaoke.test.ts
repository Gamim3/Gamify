import { createElement } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EqualizerModal } from "../components/EqualizerModal";
import {
  computeLyricTiming,
  KaraokeStage,
  LYRICS_OFFSETS_STORAGE_KEY,
  parseLrcText,
  resolveTrackLyrics,
} from "../components/KaraokeStage";
import { NowPlayingOverlay } from "../components/NowPlayingOverlay";
import {
  audioEngine,
  computeAutoMixPlan,
  computeReplayGain,
  computeReplayGainLinear,
  DualDeckAudioEngine,
} from "../lib/audioEngine";
import { DEMO_TRACKS } from "../lib/demoData";
import { importLocalAudioFiles } from "../lib/localLibrary";
import {
  amountFromVocalPreset,
  clampVocalAmount,
  computeVocalAttenuationGains,
  createVocalAttenuationStage,
  presetFromVocalAmount,
} from "../lib/vocalAttenuation";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";

interface MockGainNode {
  kind: "gain";
  gain: {
    value: number;
    cancelScheduledValues: ReturnType<typeof vi.fn>;
    setTargetAtTime: ReturnType<typeof vi.fn>;
  };
  channelCount: number;
  channelCountMode: ChannelCountMode;
  channelInterpretation: ChannelInterpretation;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

interface MockBiquadNode {
  kind: "biquad";
  type: BiquadFilterType;
  frequency: { value: number };
  Q: { value: number };
  gain: { value: number };
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

function createMockAudioContext(state: AudioContextState = "running") {
  const gains: MockGainNode[] = [];
  const biquads: MockBiquadNode[] = [];
  const splitters: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  const mergers: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  const sources: Array<{
    mediaElement: HTMLMediaElement;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];

  class MockAudioContext {
    state: AudioContextState = state;
    currentTime = 0;
    sampleRate = 48000;
    destination = { kind: "destination" };

    resume = vi.fn().mockImplementation(async () => {
      this.state = "running";
    });

    createMediaElementSource = vi.fn((mediaElement: HTMLMediaElement) => {
      const node = {
        mediaElement,
        connect: vi.fn((dest: unknown) => dest),
        disconnect: vi.fn(),
      };
      sources.push(node);
      return node;
    });

    createGain = vi.fn(() => {
      const node: MockGainNode = {
        kind: "gain",
        gain: {
          value: 1,
          cancelScheduledValues: vi.fn(),
          setTargetAtTime: vi.fn(),
        },
        channelCount: 2,
        channelCountMode: "max",
        channelInterpretation: "speakers",
        connect: vi.fn((dest: unknown) => dest),
        disconnect: vi.fn(),
      };
      gains.push(node);
      return node;
    });

    createBiquadFilter = vi.fn(() => {
      const node: MockBiquadNode = {
        kind: "biquad",
        type: "allpass",
        frequency: { value: 350 },
        Q: { value: 1 },
        gain: { value: 0 },
        connect: vi.fn((dest: unknown) => dest),
        disconnect: vi.fn(),
      };
      biquads.push(node);
      return node;
    });

    createChannelSplitter = vi.fn(() => {
      const node = {
        connect: vi.fn((dest: unknown) => dest),
        disconnect: vi.fn(),
      };
      splitters.push(node);
      return node;
    });

    createChannelMerger = vi.fn(() => {
      const node = {
        connect: vi.fn((dest: unknown) => dest),
        disconnect: vi.fn(),
      };
      mergers.push(node);
      return node;
    });
  }

  vi.stubGlobal("AudioContext", MockAudioContext);

  return { MockAudioContext, gains, biquads, splitters, mergers, sources };
}

function makeStreamTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: overrides.id ?? "stream-track-1",
    title: overrides.title ?? "Midnight Signal",
    artist: overrides.artist ?? "Aurora Synth",
    album: overrides.album ?? "Neon Dreams",
    durationSecs: overrides.durationSecs ?? 180,
    bpm: overrides.bpm ?? 120,
    palette: overrides.palette ?? ["#7c3aed", "#38bdf8", "#0f172a"],
    source: overrides.source ?? "navidrome",
    streamUrl: overrides.streamUrl ?? "https://navidrome.example.com/rest/stream.view?id=1",
    syncedLyrics: overrides.syncedLyrics ?? DEMO_TRACKS[0].syncedLyrics,
    ...overrides,
  };
}

function stubSpyAudio() {
  const createdAudioElements: HTMLAudioElement[] = [];
  const NativeAudio = globalThis.Audio;
  vi.stubGlobal(
    "Audio",
    class SpyAudio extends NativeAudio {
      constructor(src?: string) {
        super(src);
        this.play = vi.fn().mockResolvedValue(undefined);
        this.pause = vi.fn();
        this.load = vi.fn();
        createdAudioElements.push(this);
      }
    }
  );
  return createdAudioElements;
}

function resetStoreForDemo() {
  audioEngine.stop();
  localStorage.clear();
  sessionStorage.clear();
  useEmifyStore.setState(useEmifyStore.getInitialState(), true);
  useEmifyStore.getState().enterDemoMode();
}

describe("M3 — Audio DSP, Karaoke Stage, NowPlayingOverlay & EqualizerModal", () => {
  beforeEach(() => {
    resetStoreForDemo();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    audioEngine.stop();
  });

  describe("1. Vocal Attenuation DSP Math & Web Audio Graph (vocalAttenuation.ts)", () => {
    it("bypasses cleanly with unity dry gain and zero cancellation when disabled or attenuation = 0", () => {
      const gDisabled = computeVocalAttenuationGains(0.8, false);
      expect(gDisabled.bypassed).toBe(true);
      expect(gDisabled.enabled).toBe(false);
      expect(gDisabled.dryGain).toBe(1);
      expect(gDisabled.midCancelGain).toBe(0);
      expect(gDisabled.bassPreserveGain).toBe(0);
      expect(gDisabled.airPreserveGain).toBe(0);

      const gZero = computeVocalAttenuationGains(0, true);
      expect(gZero.bypassed).toBe(true);
      expect(gZero.midCancelGain).toBe(0);

      const gTiny = computeVocalAttenuationGains(0.004, true);
      expect(gTiny.bypassed).toBe(true);
      expect(gTiny.effectiveAmount).toBe(0);
    });

    it("computes monotonic mid-cancellation across presets while preserving bass, air, and stereo side", () => {
      const g0 = computeVocalAttenuationGains(0, true);
      const g50 = computeVocalAttenuationGains(0.5, true);
      const g70 = computeVocalAttenuationGains(0.7, true);
      const g100 = computeVocalAttenuationGains(1.0, true);

      expect(g0.midCancelGain).toBe(0);
      expect(g50.midCancelGain).toBeCloseTo(0.5, 4);
      expect(g70.midCancelGain).toBeCloseTo(0.7, 4);
      expect(g100.midCancelGain).toBeCloseTo(1.0, 4);
      expect(g0.midCancelGain).toBeLessThan(g50.midCancelGain);
      expect(g50.midCancelGain).toBeLessThan(g70.midCancelGain);
      expect(g70.midCancelGain).toBeLessThan(g100.midCancelGain);

      expect(g50.bassPreserveGain).toBeGreaterThan(0);
      expect(g100.bassPreserveGain).toBeGreaterThan(0);
      expect(g100.airPreserveGain).toBeGreaterThan(0);
      expect(g100.sidePassGain).toBe(1);

      expect(clampVocalAmount(Number.NaN)).toBe(0);
      expect(clampVocalAmount(-0.5)).toBe(0);
      expect(clampVocalAmount(2.5)).toBe(1);
      expect(presetFromVocalAmount(0.02)).toBe("original");
      expect(presetFromVocalAmount(0.7)).toBe("lead_reduced");
      expect(presetFromVocalAmount(0.95)).toBe("instrumental");
      expect(amountFromVocalPreset("lead_reduced")).toBe(0.7);
      expect(amountFromVocalPreset("instrumental")).toBe(1);
    });

    it("constructs ChannelSplitter/ChannelMerger/Bandpass(1300Hz, Q=0.36) graph and disposes cleanly", () => {
      const mock = createMockAudioContext("running");
      const ctx = new mock.MockAudioContext() as unknown as AudioContext;

      const stage = createVocalAttenuationStage(ctx, { enabled: false, amount: 0 });
      expect(mock.splitters).toHaveLength(1);
      expect(mock.mergers).toHaveLength(1);
      expect(ctx.createChannelSplitter).toHaveBeenCalledWith(2);
      expect(ctx.createChannelMerger).toHaveBeenCalledWith(2);

      const bp = stage.nodes.vocalBandpass as unknown as MockBiquadNode;
      expect(bp.type).toBe("bandpass");
      expect(bp.frequency.value).toBe(1300);
      expect(bp.Q.value).toBeCloseTo(0.36, 4);

      const cancel = stage.nodes.cancelGain as unknown as MockGainNode;
      expect(cancel.gain.value).toBe(0);

      const midWeightL = stage.nodes.midWeightL as unknown as MockGainNode;
      const midWeightR = stage.nodes.midWeightR as unknown as MockGainNode;
      const directGainL = stage.nodes.directGainL as unknown as MockGainNode;
      const directGainR = stage.nodes.directGainR as unknown as MockGainNode;
      const splitter = stage.nodes.splitter as unknown as { connect: ReturnType<typeof vi.fn> };
      const merger = stage.nodes.merger as unknown as { connect: ReturnType<typeof vi.fn> };

      expect(midWeightL.gain.value).toBe(0.5);
      expect(midWeightR.gain.value).toBe(0.5);
      expect(directGainL.gain.value).toBe(1);
      expect(directGainR.gain.value).toBe(1);
      expect(splitter.connect).toHaveBeenCalledWith(directGainL, 0);
      expect(splitter.connect).toHaveBeenCalledWith(directGainR, 1);
      expect(splitter.connect).toHaveBeenCalledWith(midWeightL, 0);
      expect(splitter.connect).toHaveBeenCalledWith(midWeightR, 1);
      expect(directGainL.connect).toHaveBeenCalledWith(merger, 0, 0);
      expect(directGainR.connect).toHaveBeenCalledWith(merger, 0, 1);
      expect(cancel.connect).toHaveBeenCalledWith(merger, 0, 0);
      expect(cancel.connect).toHaveBeenCalledWith(merger, 0, 1);

      const s50 = stage.update({ enabled: true, amount: 0.5 });
      expect(s50.bypassed).toBe(false);
      expect(s50.effectiveAmount).toBe(0.5);
      expect(cancel.gain.setTargetAtTime).toHaveBeenCalledWith(-0.5, 0, 0.015);
      expect(cancel.gain.value).toBe(-0.5);

      const s100 = stage.update({ enabled: true, preset: "instrumental" });
      expect(s100.effectiveAmount).toBe(1);
      expect(cancel.gain.value).toBe(-1);

      const bypassed = stage.bypass();
      expect(bypassed.bypassed).toBe(true);
      expect(cancel.gain.value).toBe(0);

      stage.dispose();
      expect(cancel.disconnect).toHaveBeenCalled();
      expect(bp.disconnect).toHaveBeenCalled();
    });

    it("falls back safely to unity gain pass-through if ChannelSplitter is unsupported", () => {
      const mock = createMockAudioContext("suspended");
      const ctx = new mock.MockAudioContext() as unknown as AudioContext;
      delete (ctx as unknown as { createChannelSplitter?: unknown }).createChannelSplitter;

      const stage = createVocalAttenuationStage(ctx, { enabled: true, amount: 0.7 });
      expect(stage.nodes.splitter).toBeNull();
      expect(stage.input.connect).toHaveBeenCalledWith(stage.output);
      expect(stage.getState().effectiveAmount).toBe(0.7);
      expect(() => stage.dispose()).not.toThrow();
    });
  });

  describe("2. ReplayGain Calculation & Peak Clipping Protection", () => {
    it("returns 1.0 when mode is 'off' or ReplayGain metadata is absent", () => {
      const tagged = makeStreamTrack({ replayGainTrackDb: -6, replayGainAlbumDb: -3 });
      expect(computeReplayGainLinear(tagged, "off")).toBe(1);

      const untagged = makeStreamTrack({
        replayGainTrackDb: undefined,
        replayGainAlbumDb: undefined,
      });
      expect(computeReplayGainLinear(untagged, "track")).toBe(1);
      expect(computeReplayGainLinear(untagged, "album")).toBe(1);
      expect(computeReplayGainLinear(null, "track")).toBe(1);
    });

    it("computes linear gain for 'track' and 'album' modes with cross-tag fallback", () => {
      const track = makeStreamTrack({
        replayGainTrackDb: -6,
        replayGainAlbumDb: -3,
      });
      const trackRes = computeReplayGain(track, "track");
      expect(trackRes.source).toBe("track");
      expect(trackRes.linearGain).toBeCloseTo(Math.pow(10, -6 / 20), 4);

      const albumRes = computeReplayGain(track, "album");
      expect(albumRes.source).toBe("album");
      expect(albumRes.linearGain).toBeCloseTo(Math.pow(10, -3 / 20), 4);

      const trackOnly = makeStreamTrack({
        replayGainTrackDb: -4.5,
        replayGainAlbumDb: undefined,
      });
      const fallbackRes = computeReplayGain(trackOnly, "album");
      expect(fallbackRes.source).toBe("track");
      expect(fallbackRes.linearGain).toBeCloseTo(Math.pow(10, -4.5 / 20), 4);
    });

    it("prevents clipping via peak tags and ignores invalid peak values", () => {
      const hotTrack = makeStreamTrack({
        replayGainTrackDb: 6, // ~1.995x
        replayGainTrackPeak: 0.8,
      });
      const capped = computeReplayGain(hotTrack, "track");
      expect(capped.clippingPrevented).toBe(true);
      expect(capped.linearGain).toBeCloseTo(1.25, 4);
      expect(capped.linearGain * 0.8).toBeLessThanOrEqual(1.0001);

      const fullScale = makeStreamTrack({
        replayGainTrackDb: 4,
        replayGainTrackPeak: 1.0,
      });
      expect(computeReplayGainLinear(fullScale, "track")).toBeCloseTo(1.0, 4);

      const invalidPeak = makeStreamTrack({
        replayGainTrackDb: 10,
        replayGainTrackPeak: Number.NaN,
      });
      const peaklessCap = computeReplayGain(invalidPeak, "track");
      expect(Number.isFinite(peaklessCap.linearGain)).toBe(true);
      expect(peaklessCap.linearGain).toBeLessThanOrEqual(2.0);
      expect(peaklessCap.clippingPrevented).toBe(true);
    });

    it("applies ReplayGain to DualDeckAudioEngine GainNodes and preserves it across filter resets", async () => {
      const mock = createMockAudioContext("running");
      const engine = new DualDeckAudioEngine();
      const trackA = makeStreamTrack({
        id: "rg-a",
        replayGainTrackDb: -6,
        replayGainAlbumDb: -2,
      });
      const trackB = makeStreamTrack({
        id: "rg-b",
        replayGainTrackDb: -3,
        streamUrl: "https://navidrome.example.com/rest/stream.view?id=2",
      });

      await engine.loadAndPlay(trackA, true);
      engine.preloadNext(trackB);

      // Unified -16.0 LUFS target (+2 dB over -18.0 LUFS ReplayGain 2.0 tag reference)
      const expectedA = Math.pow(10, (-6 + 2) / 20);
      const expectedB = Math.pow(10, (-3 + 2) / 20);
      const deckAGain = mock.gains[0];
      const deckBGain = mock.gains[1];
      expect(deckAGain.gain.value).toBeCloseTo(expectedA, 4);
      expect(deckBGain.gain.value).toBeCloseTo(expectedB, 4);

      const snapTrack = engine.getDspSnapshot();
      expect(snapTrack.dspAvailable).toBe(true);
      expect(snapTrack.replayGainMode).toBe("track");
      expect(snapTrack.replayGainLinear).toBeCloseTo(expectedA, 3);

      // Re-loading triggers resetDeckFilters(); deckAGain must preserve ReplayGain
      await engine.loadAndPlay(trackA, true);
      expect(deckAGain.gain.value).toBeCloseTo(expectedA, 4);

      engine.applyEqSettings({
        enabled: true,
        preset: "Flat",
        preampDb: 0,
        bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        replayGain: "off",
        playbackSpeed: 1.0,
      });
      expect(deckAGain.gain.value).toBe(1);
      expect(engine.getDspSnapshot().replayGainLinear).toBe(1);
    });
  });

  describe("3. Dual-Deck AutoMix Crossfade Timing & currentTime=0 Handoff Regression", () => {
    it("computes AutoMix plans across modes, half/double-time BPMs, and custom durations", () => {
      expect(computeAutoMixPlan("off", 120, 120).crossfadeSecs).toBe(0);
      expect(computeAutoMixPlan("gapless", 120, 120).crossfadeSecs).toBe(0);
      expect(computeAutoMixPlan("smart_crossfade", 120, 120)).toMatchObject({
        crossfadeSecs: 4.5,
        eqSweep: false,
      });

      const tight = computeAutoMixPlan("auto_mix", 120, 122);
      expect(tight.crossfadeSecs).toBe(9);
      expect(tight.eqSweep).toBe(true);

      const halfTime = computeAutoMixPlan("auto_mix", 120, 60);
      expect(halfTime.stretchRatio).toBeCloseTo(1.0, 2);

      const wide = computeAutoMixPlan("auto_mix", 120, 140);
      expect(wide.crossfadeSecs).toBe(5);
      expect(wide.stretchRatio).toBe(0.94);

      const custom = computeAutoMixPlan("auto_mix", 120, 122, 12);
      expect(custom.crossfadeSecs).toBe(14);
    });

    it("preserves incoming deck currentTime and src across AutoMix completion without resetting currentTime=0", async () => {
      vi.useFakeTimers();
      createMockAudioContext("running");

      const createdAudioElements: HTMLAudioElement[] = [];
      const NativeAudio = globalThis.Audio;
      vi.stubGlobal(
        "Audio",
        class SpyAudio extends NativeAudio {
          constructor(src?: string) {
            super(src);
            createdAudioElements.push(this);
          }
        }
      );

      const engine = new DualDeckAudioEngine();
      engine.setTransitionMode("auto_mix");
      const [deckA, deckB] = createdAudioElements;
      expect(deckA).toBeDefined();
      expect(deckB).toBeDefined();

      const trackA = makeStreamTrack({
        id: "mix-a",
        title: "Track A",
        bpm: 120,
        durationSecs: 180,
        streamUrl: "https://same-origin.local/a.mp3",
      });
      const trackB = makeStreamTrack({
        id: "mix-b",
        title: "Track B",
        bpm: 122,
        durationSecs: 200,
        streamUrl: "https://same-origin.local/b.mp3",
      });

      engine.setOnTrackEnded(() => {
        void engine.loadAndPlay(trackB, true);
        engine.preloadNext(trackA);
      });

      await engine.loadAndPlay(trackA, true);
      engine.preloadNext(trackB);

      Object.defineProperty(deckA, "duration", { configurable: true, value: 180 });
      Object.defineProperty(deckB, "duration", { configurable: true, value: 200 });
      deckA.currentTime = 172;
      deckA.dispatchEvent(new Event("timeupdate"));

      expect(engine.getDspSnapshot().isTransitioning).toBe(true);
      expect(deckB.play).toHaveBeenCalled();

      // Simulate deckB advancing during the 9s crossfade
      deckB.currentTime = 8.75;
      await vi.advanceTimersByTimeAsync(9500);

      expect(engine.getDspSnapshot().activeDeck).toBe("B");
      expect(engine.getDspSnapshot().isTransitioning).toBe(false);
      // Regression assertion: deckB must NOT be reset to 0 after AutoMix handoff!
      expect(deckB.currentTime).toBeGreaterThanOrEqual(8.75);
    });

    it("still resets currentTime=0 when replaying outgoing track (repeatMode='one') or manually selecting a track", async () => {
      createMockAudioContext("running");
      const createdAudioElements: HTMLAudioElement[] = [];
      const NativeAudio = globalThis.Audio;
      vi.stubGlobal(
        "Audio",
        class SpyAudio extends NativeAudio {
          constructor(src?: string) {
            super(src);
            createdAudioElements.push(this);
          }
        }
      );

      const engine = new DualDeckAudioEngine();
      const [deckA] = createdAudioElements;
      const trackA = makeStreamTrack({ id: "repeat-a" });
      await engine.loadAndPlay(trackA, true);
      deckA.currentTime = 42;
      await engine.loadAndPlay(trackA, true);
      expect(deckA.currentTime).toBe(0);
    });

    it("does not let stale loadAndPlay opId pause active track on rapid switches, but pauses if user paused", async () => {
      createMockAudioContext("running");
      const createdAudioElements = stubSpyAudio();

      const engine = new DualDeckAudioEngine();
      const [deckA] = createdAudioElements;
      const trackC = makeStreamTrack({ id: "rapid-c", streamUrl: "https://same-origin.local/c.mp3" });
      const trackD = makeStreamTrack({ id: "rapid-d", streamUrl: "https://same-origin.local/d.mp3" });

      let resolveC!: () => void;
      let resolveD!: () => void;
      const playSpy = vi
        .spyOn(deckA, "play")
        .mockImplementationOnce(() => new Promise<void>((r) => { resolveC = r; }))
        .mockImplementationOnce(() => new Promise<void>((r) => { resolveD = r; }));
      const pauseSpy = vi.spyOn(deckA, "pause");

      let latestIsPlaying = false;
      const unsub = engine.subscribe((s) => {
        latestIsPlaying = s.isPlaying;
      });

      const pC = engine.loadAndPlay(trackC, true);
      const pD = engine.loadAndPlay(trackD, true);

      // trackD finishes play() first, then stale trackC play() resolves out-of-order
      resolveD();
      await pD;
      expect(latestIsPlaying).toBe(true);

      resolveC();
      await pC;
      expect(pauseSpy).not.toHaveBeenCalled();
      expect(latestIsPlaying).toBe(true);

      // Conversely, if user explicitly pauses while play() is pending, stale play() MUST pause
      let resolvePauseRace!: () => void;
      playSpy.mockImplementationOnce(() => new Promise<void>((r) => { resolvePauseRace = r; }));
      const pRace = engine.loadAndPlay(trackC, true);
      engine.pause();
      pauseSpy.mockClear();
      resolvePauseRace();
      await pRace;
      expect(pauseSpy).toHaveBeenCalledTimes(1);
      expect(latestIsPlaying).toBe(false);
      unsub();
    });

    it("cancels active AutoMix crossfade cleanly on pause(), togglePlay(), and seek()", async () => {
      vi.useFakeTimers();
      const mock = createMockAudioContext("running");
      const createdAudioElements = stubSpyAudio();

      const engine = new DualDeckAudioEngine();
      engine.setTransitionMode("auto_mix");
      const [deckA, deckB] = createdAudioElements;
      const trackA = makeStreamTrack({
        id: "cancel-a",
        bpm: 120,
        durationSecs: 180,
        streamUrl: "https://same-origin.local/a.mp3",
      });
      const trackB = makeStreamTrack({
        id: "cancel-b",
        bpm: 122,
        durationSecs: 200,
        streamUrl: "https://same-origin.local/b.mp3",
      });
      const onEnded = vi.fn();
      engine.setOnTrackEnded(onEnded);

      const startCrossfade = async () => {
        await engine.loadAndPlay(trackA, true);
        engine.preloadNext(trackB);
        Object.defineProperty(deckA, "duration", { configurable: true, value: 180 });
        Object.defineProperty(deckB, "duration", { configurable: true, value: 200 });
        deckA.currentTime = 172;
        deckA.dispatchEvent(new Event("timeupdate"));
        expect(engine.getDspSnapshot().isTransitioning).toBe(true);
        vi.mocked(deckB.pause).mockClear();
        onEnded.mockClear();
      };

      // 1. pause() mid-AutoMix
      await startCrossfade();
      engine.pause();
      expect(deckB.pause).toHaveBeenCalled();
      expect(engine.getDspSnapshot().isTransitioning).toBe(false);
      // Deck stays at unity while Web Audio masterGain carries the 0.82 master volume
      expect(deckA.volume).toBeCloseTo(1.0, 2);
      expect(mock.biquads[0].type).toBe("allpass");
      await vi.advanceTimersByTimeAsync(12000);
      expect(onEnded).not.toHaveBeenCalled();
      expect(engine.getDspSnapshot().activeDeck).toBe("A");

      // 2. togglePlay() (pausing) mid-AutoMix
      await startCrossfade();
      await engine.togglePlay();
      expect(deckB.pause).toHaveBeenCalled();
      expect(engine.getDspSnapshot().isTransitioning).toBe(false);
      await vi.advanceTimersByTimeAsync(12000);
      expect(onEnded).not.toHaveBeenCalled();
      expect(engine.getDspSnapshot().activeDeck).toBe("A");

      // 3. seek() mid-AutoMix
      await startCrossfade();
      engine.seek(30);
      expect(deckA.currentTime).toBe(30);
      expect(deckB.pause).toHaveBeenCalled();
      expect(deckB.currentTime).toBe(0);
      expect(engine.getDspSnapshot().isTransitioning).toBe(false);
      expect(deckA.volume).toBeCloseTo(1.0, 2);
      await vi.advanceTimersByTimeAsync(12000);
      expect(onEnded).not.toHaveBeenCalled();
      expect(engine.getDspSnapshot().activeDeck).toBe("A");
    });

    it("fades out on pause and fades in on resume when play/pause fade is enabled, and pauses immediately when disabled", async () => {
      vi.useFakeTimers();
      createMockAudioContext("running");
      const createdAudioElements = stubSpyAudio();
      const engine = new DualDeckAudioEngine();
      const [deckA] = createdAudioElements;
      const track = makeStreamTrack({
        id: "fade-track",
        streamUrl: "https://same-origin.local/fade.mp3",
      });

      engine.setPlayPauseFade(true, 300);
      await engine.loadAndPlay(track, true);
      vi.mocked(deckA.pause).mockClear();

      // Pause with fade: UI state flips immediately, underlying audio pauses after fadeMs + drain tail
      await engine.togglePlay();
      expect(deckA.pause).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(360);
      expect(deckA.pause).toHaveBeenCalledTimes(1);

      // Resume with fade
      vi.mocked(deckA.play).mockClear();
      await engine.togglePlay();
      expect(deckA.play).toHaveBeenCalledTimes(1);

      // Disable fade: pauses immediately without waiting
      engine.setPlayPauseFade(false, 300);
      vi.mocked(deckA.pause).mockClear();
      await engine.togglePlay();
      expect(deckA.pause).toHaveBeenCalledTimes(1);
    });

    it("performs Dynamic Skip crossfade according to active mixing mode (auto_mix vs off)", async () => {
      vi.useFakeTimers();
      const mock = createMockAudioContext("running");
      const createdAudioElements = stubSpyAudio();
      const engine = new DualDeckAudioEngine();
      engine.setTransitionMode("auto_mix");
      const [deckA, deckB] = createdAudioElements;
      const trackA = makeStreamTrack({
        id: "skip-a",
        bpm: 120,
        streamUrl: "https://same-origin.local/skip-a.mp3",
      });
      const trackB = makeStreamTrack({
        id: "skip-b",
        bpm: 124,
        streamUrl: "https://same-origin.local/skip-b.mp3",
      });

      engine.setTransitionMode("auto_mix");
      engine.setDynamicSkip(true, 2.0);
      await engine.loadAndPlay(trackA, true);

      await engine.crossfadeToTrack(trackB, true);
      expect(engine.getDspSnapshot().activeDeck).toBe("B");
      expect(engine.getDspSnapshot().isTransitioning).toBe(true);
      expect(deckB.play).toHaveBeenCalled();
      expect(mock.biquads[0].type).toBe("highpass");

      await vi.advanceTimersByTimeAsync(2200);
      expect(engine.getDspSnapshot().isTransitioning).toBe(false);
      expect(deckA.pause).toHaveBeenCalled();

      // In 'off' mode, crossfadeToTrack falls back to instant cut (no transition)
      engine.setTransitionMode("off");
      await engine.crossfadeToTrack(trackA, true);
      expect(engine.getDspSnapshot().isTransitioning).toBe(false);
    });

    it("does NOT crossfade into nextTrack during AutoMix when repeatMode === 'one' and cancels active fade when set", async () => {
      vi.useFakeTimers();
      createMockAudioContext("running");
      const createdAudioElements = stubSpyAudio();

      const engine = new DualDeckAudioEngine();
      engine.setTransitionMode("auto_mix");
      const [deckA, deckB] = createdAudioElements;
      const trackA = makeStreamTrack({
        id: "rep1-a",
        bpm: 120,
        durationSecs: 180,
        streamUrl: "https://same-origin.local/a.mp3",
      });
      const trackB = makeStreamTrack({
        id: "rep1-b",
        bpm: 122,
        durationSecs: 200,
        streamUrl: "https://same-origin.local/b.mp3",
      });

      const onEnded = vi.fn(() => {
        void engine.loadAndPlay(trackA, true);
      });
      engine.setOnTrackEnded(onEnded);
      engine.setRepeatMode("one");

      await engine.loadAndPlay(trackA, true);
      engine.preloadNext(trackB);
      vi.mocked(deckB.play).mockClear();

      Object.defineProperty(deckA, "duration", { configurable: true, value: 180 });
      deckA.currentTime = 172;
      deckA.dispatchEvent(new Event("timeupdate"));

      expect(engine.getDspSnapshot().isTransitioning).toBe(false);
      expect(deckB.play).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(9500);
      expect(engine.getDspSnapshot().activeDeck).toBe("A");
      expect(deckB.play).not.toHaveBeenCalled();

      deckA.dispatchEvent(new Event("ended"));
      expect(onEnded).toHaveBeenCalledTimes(1);
      expect(deckA.currentTime).toBe(0);
      expect(deckB.play).not.toHaveBeenCalled();

      // Also verify toggling setRepeatMode('one') mid-crossfade cancels immediately
      engine.setRepeatMode("off");
      engine.preloadNext(trackB);
      deckA.currentTime = 172;
      deckA.dispatchEvent(new Event("timeupdate"));
      expect(engine.getDspSnapshot().isTransitioning).toBe(true);
      engine.setRepeatMode("one");
      expect(engine.getDspSnapshot().isTransitioning).toBe(false);
      expect(deckB.pause).toHaveBeenCalled();
    });
  });

  describe("4. CORS crossOrigin Fallback Recovery & Telemetry", () => {
    it("falls back to untainted HTMLAudioElement on CORS error and recovers DSP on local blob track", async () => {
      createMockAudioContext("running");
      const createdAudioElements: HTMLAudioElement[] = [];
      const NativeAudio = globalThis.Audio;
      vi.stubGlobal(
        "Audio",
        class SpyAudio extends NativeAudio {
          constructor(src?: string) {
            super(src);
            createdAudioElements.push(this);
          }
        }
      );

      const engine = new DualDeckAudioEngine();
      const [deckA] = createdAudioElements;
      const remoteTrack = makeStreamTrack({
        id: "cors-track",
        streamUrl: "https://navidrome.example.com/rest/stream.view?id=99",
      });

      await engine.loadAndPlay(remoteTrack, true);
      expect(deckA.crossOrigin).toBe("anonymous");

      // Simulate CORS media error on deckA
      await act(async () => {
        deckA.dispatchEvent(new Event("error"));
        await Promise.resolve();
      });

      // Fallback deck created as 3rd audio element WITHOUT crossOrigin="anonymous"
      const fallbackDeck = createdAudioElements[2];
      expect(fallbackDeck).toBeDefined();
      expect(fallbackDeck.crossOrigin).toBeNull();
      expect(fallbackDeck.play).toHaveBeenCalled();

      const corsSnap = engine.getDspSnapshot();
      expect(corsSnap.corsBlocked).toBe(true);
      expect(corsSnap.dspAvailable).toBe(false);
      expect(corsSnap.activePath).toBe("direct_html_audio");
      expect(corsSnap.fallbackReason).toBe("cors_fallback");

      // Subsequent local blob stream restores Web Audio DSP cleanly
      const localBlobTrack = makeStreamTrack({
        id: "blob-track",
        streamUrl: "blob:https://emify.local/track-1",
      });
      await engine.loadAndPlay(localBlobTrack, true);

      const restoredSnap = engine.getDspSnapshot();
      expect(restoredSnap.corsBlocked).toBe(false);
      expect(restoredSnap.dspAvailable).toBe(true);
      expect(restoredSnap.activePath).toBe("web_audio_dsp");
    });

    it("does NOT trigger CORS fallback on NotAllowedError autoplay blocks", async () => {
      createMockAudioContext("running");
      const createdAudioElements: HTMLAudioElement[] = [];
      const NativeAudio = globalThis.Audio;
      vi.stubGlobal(
        "Audio",
        class SpyAudio extends NativeAudio {
          constructor(src?: string) {
            super(src);
            createdAudioElements.push(this);
          }
        }
      );

      const engine = new DualDeckAudioEngine();
      const [deckA] = createdAudioElements;
      const autoplayErr = new Error("Autoplay prevented");
      autoplayErr.name = "NotAllowedError";
      vi.spyOn(deckA, "play").mockRejectedValueOnce(autoplayErr);

      const remoteTrack = makeStreamTrack({
        id: "autoplay-blocked",
        streamUrl: "https://navidrome.example.com/rest/stream.view?id=77",
      });
      await engine.loadAndPlay(remoteTrack, true);

      expect(createdAudioElements).toHaveLength(2); // No fallback element created
      expect(engine.getDspSnapshot().corsBlocked).toBe(false);
    });

    it("runs Demo Mode simulation timer and reports demo_simulation DSP telemetry", async () => {
      vi.useFakeTimers();
      const engine = new DualDeckAudioEngine();
      const demoTrack = { ...DEMO_TRACKS[0], streamUrl: undefined };

      await engine.loadAndPlay(demoTrack, true);
      const snap = engine.getDspSnapshot();
      expect(snap.activePath).toBe("demo_simulation");
      expect(snap.dspAvailable).toBe(false);

      let latestTime = 0;
      const unsub = engine.subscribe((s) => {
        latestTime = s.currentTime;
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(latestTime).toBeGreaterThan(0);
      unsub();
    });

    it("runs fallbackDeck.play once and keeps isPlaying=true when deckA error and play() rejection race (AbortError & NotSupportedError)", async () => {
      createMockAudioContext("running");
      const createdAudioElements = stubSpyAudio();

      const engine = new DualDeckAudioEngine();
      const [deckA] = createdAudioElements;
      let latestIsPlaying = false;
      const unsub = engine.subscribe((s) => {
        latestIsPlaying = s.isPlaying;
      });

      for (const errName of ["AbortError", "NotSupportedError"] as const) {
        let rejectPlay!: (err: Error) => void;
        vi.spyOn(deckA, "play").mockImplementationOnce(
          () => new Promise<void>((_, rej) => { rejectPlay = rej; })
        );

        const track = makeStreamTrack({
          id: `race-${errName}`,
          streamUrl: `https://${errName.toLowerCase()}.example.com/stream.mp3`,
        });

        const loadPromise = engine.loadAndPlay(track, true);
        deckA.dispatchEvent(new Event("error"));
        await Promise.resolve();

        const err = new Error(`Play rejected: ${errName}`);
        err.name = errName;
        rejectPlay(err);
        await loadPromise;

        expect(createdAudioElements).toHaveLength(3);
        const fallbackDeck = createdAudioElements[2];
        expect(fallbackDeck.play).toHaveBeenCalledTimes(1);
        expect(latestIsPlaying).toBe(true);
        expect(engine.getDspSnapshot().corsBlocked).toBe(true);

        // Verify togglePlay() on already-active fallbackDeck handles pause & NotAllowedError cleanly
        engine.pause();
        expect(latestIsPlaying).toBe(false);
        const autoplayErr = new Error("Autoplay blocked on fallback");
        autoplayErr.name = "NotAllowedError";
        vi.spyOn(fallbackDeck, "play").mockRejectedValueOnce(autoplayErr);
        await engine.togglePlay();
        expect(latestIsPlaying).toBe(false);

        vi.mocked(fallbackDeck.play).mockClear();
        engine.stop();
      }
      unsub();
    });

    it("recovers cleanly via fallbackDeck when standby deckB fails CORS during preload or AutoMix", async () => {
      vi.useFakeTimers();
      createMockAudioContext("running");
      const createdAudioElements = stubSpyAudio();

      const engine = new DualDeckAudioEngine();
      engine.setTransitionMode("auto_mix");
      const [deckA, deckB] = createdAudioElements;
      const trackA = makeStreamTrack({
        id: "blob-a",
        bpm: 120,
        durationSecs: 180,
        streamUrl: "blob:https://emify.local/track-a",
      });
      const trackB = makeStreamTrack({
        id: "cors-b",
        bpm: 122,
        durationSecs: 200,
        streamUrl: "https://cors-blocked-b.example.com/b.mp3",
      });

      engine.setOnTrackEnded(() => {
        void engine.loadAndPlay(trackB, true);
      });

      await engine.loadAndPlay(trackA, true);
      engine.preloadNext(trackB);

      const notSupported = new Error("CORS blocked");
      notSupported.name = "NotSupportedError";
      vi.spyOn(deckB, "play").mockRejectedValueOnce(notSupported);

      Object.defineProperty(deckA, "duration", { configurable: true, value: 180 });
      Object.defineProperty(deckB, "duration", { configurable: true, value: 200 });
      deckA.currentTime = 172;
      deckA.dispatchEvent(new Event("timeupdate"));
      deckB.dispatchEvent(new Event("error"));

      await vi.advanceTimersByTimeAsync(9500);

      const fallbackDeck = createdAudioElements[2];
      expect(fallbackDeck).toBeDefined();
      expect(fallbackDeck.crossOrigin).toBeNull();
      expect(fallbackDeck.src).toBe(trackB.streamUrl);
      expect(fallbackDeck.play).toHaveBeenCalled();

      const snap = engine.getDspSnapshot();
      expect(snap.corsBlocked).toBe(true);
      expect(snap.activePath).toBe("direct_html_audio");
      expect(snap.fallbackReason).toBe("cors_fallback");

      // Also verify preload-phase standby error prevents AutoMix and falls back on ended
      engine.stop();
      const trackC = makeStreamTrack({
        id: "cors-c-preload",
        bpm: 120,
        durationSecs: 200,
        streamUrl: "https://cors-blocked-c.example.com/c.mp3",
      });
      engine.setOnTrackEnded(() => {
        void engine.loadAndPlay(trackC, true);
      });
      await engine.loadAndPlay(trackA, true);
      engine.preloadNext(trackC);
      deckB.dispatchEvent(new Event("error"));
      deckA.currentTime = 172;
      deckA.dispatchEvent(new Event("timeupdate"));
      expect(engine.getDspSnapshot().isTransitioning).toBe(false);

      vi.mocked(fallbackDeck.play).mockClear();
      deckA.dispatchEvent(new Event("ended"));
      await Promise.resolve();
      await Promise.resolve();
      expect(fallbackDeck.src).toBe(trackC.streamUrl);
      expect(fallbackDeck.play).toHaveBeenCalledTimes(1);
    });

    it("emitDsp() notifies subscribeDsp listeners without triggering playback subscribe listeners", () => {
      const engine = new DualDeckAudioEngine();
      const playbackSpy = vi.fn();
      const dspSpy = vi.fn();
      const unsubPlayback = engine.subscribe(playbackSpy);
      const unsubDsp = engine.subscribeDsp(dspSpy);

      engine.setKaraokeSettings({ enabled: true, attenuation: 0.7, preset: "lead_reduced" });
      engine.setAutoMixDurationSec(11);
      engine.applyEqSettings({
        enabled: true,
        preset: "Bass Boost",
        preampDb: -2,
        bands: [5.5, 4.5, 3, 1.5, 0, 0, 0.5, 1, 1.5, 1],
        replayGain: "track",
        playbackSpeed: 1.1,
      });

      expect(playbackSpy).not.toHaveBeenCalled();
      expect(dspSpy).toHaveBeenCalledTimes(3);
      expect(dspSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          karaokeEnabled: true,
          vocalAttenuation: 0.7,
          autoMixDurationSec: 11,
          eqPreset: "Bass Boost",
          playbackSpeed: 1.1,
        })
      );

      unsubPlayback();
      unsubDsp();
    });
  });

  describe("5. KaraokeStage Component & Lyrics Helpers", () => {
    it("parses LRC timestamps, resolves plainLyrics fallbacks, and computes interlude timing", () => {
      const parsed = parseLrcText("[00:12.50][00:24.00]Echoes in the dark\n[00:05.00]First line");
      expect(parsed).toEqual([
        { timeSec: 5, text: "First line" },
        { timeSec: 12.5, text: "Echoes in the dark" },
        { timeSec: 24, text: "Echoes in the dark" },
      ]);

      const unsynced = resolveTrackLyrics([], {
        ...DEMO_TRACKS[4],
        plainLyrics: "Verse one\nChorus one",
      });
      expect(unsynced.mode).toBe("unsynced");
      expect(unsynced.plainLines).toEqual(["Verse one", "Chorus one"]);

      const introTiming = computeLyricTiming([{ timeSec: 18, text: "Start" }], 4, 180, 0);
      expect(introTiming.activeIndex).toBe(-1);
      expect(introTiming.interlude.active).toBe(true);
      expect(introTiming.interlude.countdownSec).toBe(14);
    });

    it("renders synced lyrics, nudges offset (+0.5s persisted), and seeks on lyric click", () => {
      const seekSpy = vi.spyOn(audioEngine, "seek");
      useEmifyStore.setState({
        currentTrack: DEMO_TRACKS[0],
        activeLyrics: DEMO_TRACKS[0].syncedLyrics ?? [],
        currentTime: 13,
        duration: DEMO_TRACKS[0].durationSecs,
      });

      render(createElement(KaraokeStage));

      const activeBtn = screen.getByRole("button", {
        name: /Hold to the signal, let the static fade/i,
      });
      expect(activeBtn).toHaveAttribute("data-active", "true");

      // Click +0.5s nudge -> verifies readout + persistence
      fireEvent.click(screen.getByRole("button", { name: /\+0\.5s/i }));
      expect(useEmifyStore.getState().lyricsOffsetSec).toBe(0.5);
      expect(screen.getByText(/Sync \+0\.5s/)).toBeInTheDocument();
      expect(localStorage.getItem(LYRICS_OFFSETS_STORAGE_KEY)).toContain("0.5");

      // Seek by clicking line at 25s (with +0.5s offset => seeks to 24.5s)
      fireEvent.click(screen.getByRole("button", { name: /Drifting on velvet horizons tonight/i }));
      expect(seekSpy).toHaveBeenCalledWith(24.5);
    });

    it("auto-scrolls via container-scoped scrollTo, ignores non-button pointerDown, and pauses on manual scroll until Re-sync", () => {
      const originalScrollToDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
      const scrollToTargets: HTMLElement[] = [];
      const scrollToSpy = vi.fn(function (this: HTMLElement) {
        scrollToTargets.push(this);
      });
      Object.defineProperty(HTMLElement.prototype, "scrollTo", {
        configurable: true,
        writable: true,
        value: scrollToSpy,
      });
      const scrollIntoViewSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView");

      try {
        useEmifyStore.setState({
          currentTrack: DEMO_TRACKS[0],
          activeLyrics: DEMO_TRACKS[0].syncedLyrics ?? [],
          currentTime: 1,
          duration: DEMO_TRACKS[0].durationSecs,
        });

        render(createElement(KaraokeStage));
        const viewport = screen.getByTestId("karaoke-lyrics-viewport");
        expect(scrollToSpy).toHaveBeenCalledTimes(1);
        expect(scrollToTargets[0]).toBe(viewport);
        expect(scrollToSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            top: expect.any(Number),
            behavior: expect.any(String),
          })
        );
        expect(scrollIntoViewSpy).not.toHaveBeenCalled();

        // Tapping non-button area inside viewport must NOT latch manualScrollPaused
        fireEvent.pointerDown(viewport);
        fireEvent.pointerUp(viewport);

        // Advance to line 2 (12s) -> still auto-scrolls via container scrollTo, no Re-sync shown
        act(() => {
          useEmifyStore.setState({ currentTime: 13 });
        });
        // Even a trusted programmatic scroll event triggered by scrollTo must not pause auto-scroll
        const reactPropsKey = Object.keys(viewport).find((k) => k.startsWith("__reactProps$"));
        expect(reactPropsKey).toBeDefined();
        act(() => {
          const reactProps = (
            viewport as unknown as Record<string, { onScroll?: (e: unknown) => void }>
          )[reactPropsKey!];
          reactProps.onScroll?.({ nativeEvent: { isTrusted: true } });
        });
        expect(scrollToSpy).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole("button", { name: /Re-sync/i })).not.toBeInTheDocument();

        // Simulate manual scroll -> pauses auto-scroll and shows Re-sync button
        fireEvent.scroll(viewport);
        const resyncBtn = screen.getByRole("button", { name: /Re-sync/i });
        expect(resyncBtn).toBeInTheDocument();

        // Further time advance does NOT force scroll while paused
        act(() => {
          useEmifyStore.setState({ currentTime: 26 });
        });
        expect(scrollToSpy).toHaveBeenCalledTimes(2);

        // Clicking Re-sync resumes and scrolls immediately via container scrollTo
        fireEvent.click(resyncBtn);
        expect(scrollToSpy).toHaveBeenCalledTimes(3);
        expect(scrollIntoViewSpy).not.toHaveBeenCalled();
      } finally {
        if (originalScrollToDesc) {
          Object.defineProperty(HTMLElement.prototype, "scrollTo", originalScrollToDesc);
        } else {
          delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
        }
      }
    });

    it("sanitizes NaN lyricsOffsetSec display to +0.0s and recovers on offset nudge", () => {
      useEmifyStore.setState({
        currentTrack: DEMO_TRACKS[0],
        activeLyrics: DEMO_TRACKS[0].syncedLyrics ?? [],
        currentTime: 5,
        lyricsOffsetSec: Number.NaN,
      });

      render(createElement(KaraokeStage));
      expect(screen.queryByText(/NaN/i)).not.toBeInTheDocument();
      expect(screen.getByText("Sync +0.0s")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: /\+0\.5s/i }));
      expect(useEmifyStore.getState().lyricsOffsetSec).toBe(0.5);
      expect(screen.getByText("Sync +0.5s")).toBeInTheDocument();
    });

    it("toggles Karaoke mode, applies presets & 0-100 slider, and syncs audioEngine", () => {
      const engineSpy = vi.spyOn(audioEngine, "setKaraokeSettings");
      render(createElement(KaraokeStage));

      const toggleBtn = screen.getByRole("button", { name: /Karaoke Mode/i });
      expect(toggleBtn).toHaveAttribute("aria-pressed", "false");

      fireEvent.click(toggleBtn);
      expect(useEmifyStore.getState().karaokeEnabled).toBe(true);
      expect(useEmifyStore.getState().vocalPreset).toBe("lead_reduced");
      expect(useEmifyStore.getState().vocalAttenuation).toBe(0.7);
      expect(engineSpy).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: true, attenuation: 0.7 })
      );

      fireEvent.click(screen.getByRole("button", { name: "Instrumental" }));
      expect(useEmifyStore.getState().vocalPreset).toBe("instrumental");
      expect(useEmifyStore.getState().vocalAttenuation).toBe(1);

      fireEvent.click(screen.getByRole("button", { name: "Original" }));
      expect(useEmifyStore.getState().karaokeEnabled).toBe(false);
      expect(useEmifyStore.getState().vocalAttenuation).toBe(0);

      const slider = screen.getByLabelText(/Vocal attenuation/i);
      fireEvent.change(slider, { target: { value: "75" } });
      expect(useEmifyStore.getState().vocalAttenuation).toBe(0.75);
      expect(useEmifyStore.getState().karaokeEnabled).toBe(true);
      expect(screen.getByText("75%")).toBeInTheDocument();
      expect(engineSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ enabled: true, attenuation: 0.75 })
      );
    });

    it("renders instrumental gap cues, unsynced plainLyrics fallback, and empty lyrics fallback", () => {
      useEmifyStore.setState({
        currentTrack: DEMO_TRACKS[0],
        activeLyrics: [{ timeSec: 18, text: "Late vocal entry" }],
        currentTime: 4,
      });
      const { rerender } = render(createElement(KaraokeStage));
      expect(screen.getByTestId("karaoke-interlude")).toHaveTextContent(/Instrumental/i);

      act(() => {
        useEmifyStore.setState({
          currentTrack: { ...DEMO_TRACKS[4], plainLyrics: "Line Alpha\nLine Beta" },
          activeLyrics: [],
        });
      });
      rerender(createElement(KaraokeStage));
      expect(screen.getByText(/Plain lyrics \(unsynced/i)).toBeInTheDocument();
      expect(screen.getByText("Line Alpha")).toBeInTheDocument();

      act(() => {
        useEmifyStore.setState({
          currentTrack: DEMO_TRACKS[4],
          activeLyrics: [],
        });
      });
      rerender(createElement(KaraokeStage));
      expect(screen.getByText(/No synced `\.lrc` lyrics found/i)).toBeInTheDocument();
    });
  });

  describe("6. NowPlayingOverlay & EqualizerModal Integration", () => {
    it("renders NowPlayingOverlay with single <h2>, KaraokeStage, transport, tabs, and EQ trigger", () => {
      const { container } = render(createElement(NowPlayingOverlay));
      expect(container.firstChild).toBeNull();

      act(() => {
        useEmifyStore.setState({
          nowPlayingOpen: true,
          currentTrack: DEMO_TRACKS[0],
          activeLyrics: DEMO_TRACKS[0].syncedLyrics ?? [],
        });
      });

      const headings = screen.getAllByRole("heading", { level: 2 });
      expect(headings).toHaveLength(1);
      expect(headings[0]).toHaveTextContent(DEMO_TRACKS[0].title);

      // BPM beat pulse visible
      expect(screen.getByTestId("karaoke-beat-pulse")).toHaveTextContent(/118 BPM/);

      // Equalizer shortcut opens EqualizerModal
      fireEvent.click(screen.getByRole("button", { name: /Equalizer/i }));
      expect(useEmifyStore.getState().eqModalOpen).toBe(true);

      // Switch tabs cleanly
      fireEvent.click(screen.getByRole("button", { name: /Up Next/i }));
      expect(screen.getByRole("button", { name: new RegExp(DEMO_TRACKS[1].title, "i") })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: /AudioMuse-AI Related/i }));
      expect(screen.getByText(/AudioMuse-AI embeddings/i)).toBeInTheDocument();

      // Minimize closes overlay
      fireEvent.click(screen.getByRole("button", { name: /Minimize/i }));
      expect(useEmifyStore.getState().nowPlayingOpen).toBe(false);
    });

    it("renders EqualizerModal with Close button first and controls EQ, ReplayGain, AutoMix duration & Karaoke", () => {
      const { container } = render(createElement(EqualizerModal));
      expect(container.firstChild).toBeNull();

      const autoMixSpy = vi.spyOn(audioEngine, "setAutoMixDurationSec");

      act(() => {
        useEmifyStore.setState({ eqModalOpen: true });
      });

      const dialog = screen.getByRole("dialog");
      // First button inside .fixed.inset-0.z-50 must be the Close button (E2E contract)
      const allButtons = within(container).getAllByRole("button");
      expect(allButtons[0]).toHaveAttribute("aria-label", "Close equalizer");

      // Preset selection
      fireEvent.click(within(dialog).getByRole("button", { name: "Bass Boost" }));
      expect(useEmifyStore.getState().eqSettings.preset).toBe("Bass Boost");
      expect(useEmifyStore.getState().eqSettings.enabled).toBe(true);
      expect(localStorage.getItem("emify_eq_settings_v1")).toContain("Bass Boost");

      // ReplayGain
      fireEvent.click(within(dialog).getByRole("button", { name: "album" }));
      expect(useEmifyStore.getState().eqSettings.replayGain).toBe("album");

      // Playback Speed
      fireEvent.change(within(dialog).getByLabelText("Playback Speed"), {
        target: { value: "1.25" },
      });
      expect(within(dialog).getByText("1.25x")).toBeInTheDocument();

      // FlowMix duration
      fireEvent.change(within(dialog).getByLabelText("FlowMix crossfade duration"), {
        target: { value: "12" },
      });
      expect(useEmifyStore.getState().autoMixDurationSec).toBe(12);
      expect(autoMixSpy).toHaveBeenCalledWith(12);

      // Sleep Timer
      fireEvent.click(within(dialog).getByRole("button", { name: "End of Track" }));
      expect(within(dialog).getByText("(After track)")).toBeInTheDocument();

      // Karaoke Instrumental preset inside modal
      fireEvent.click(within(dialog).getByRole("button", { name: "Instrumental" }));
      expect(useEmifyStore.getState().vocalPreset).toBe("instrumental");
      expect(useEmifyStore.getState().vocalAttenuation).toBe(1);

      // Close via first button
      fireEvent.click(allButtons[0]);
      expect(useEmifyStore.getState().eqModalOpen).toBe(false);
    });

    it("uses overflow-clip + non-negative glow bounds and omits stray '0' text when metadata fields are 0", () => {
      const zeroMetaTrack = makeStreamTrack({
        id: "zero-meta-track",
        title: "Zero Meta Track",
        bpm: 0,
        bitrateKbps: 0,
        bitDepth: 0,
        sampleRateHz: 0,
        suffix: "FLAC",
        genre: "Ambient",
      });

      useEmifyStore.setState({
        nowPlayingOpen: true,
        currentTrack: zeroMetaTrack,
        queue: [zeroMetaTrack],
        activeLyrics: zeroMetaTrack.syncedLyrics ?? [],
      });

      const { container } = render(createElement(NowPlayingOverlay));
      const overlay = container.firstElementChild as HTMLElement;
      expect(overlay).toBeTruthy();
      expect(overlay).toHaveClass("overflow-clip");

      // Zero elements anywhere inside overlay may use negative -right-24 / -bottom-24 offsets
      expect(overlay.querySelector('[class*="-right-24"], [class*="-bottom-24"]')).toBeNull();
      const glowWrapper = overlay.querySelector('[aria-hidden="true"]');
      expect(glowWrapper).toBeInTheDocument();
      expect(glowWrapper).toHaveClass("pointer-events-none", "absolute", "inset-0", "overflow-clip");
      expect(glowWrapper?.querySelector(".bottom-0.right-0")).toBeInTheDocument();

      // bpm: 0 / bitrateKbps: 0 / bitDepth: 0 must not render stray "0" text nodes on Lyrics or Up Next tabs
      const findStrayZeros = () => {
        const walker = document.createTreeWalker(overlay, NodeFilter.SHOW_TEXT);
        const zeros: string[] = [];
        let node: Node | null;
        while ((node = walker.nextNode())) {
          if (
            node.nodeValue?.trim() === "0" &&
            node.parentElement?.textContent?.trim() !== "0%"
          ) {
            zeros.push(node.parentElement?.className ?? "text");
          }
        }
        return zeros;
      };

      expect(screen.queryByTestId("karaoke-beat-pulse")).not.toBeInTheDocument();
      expect(findStrayZeros()).toEqual([]);

      fireEvent.click(screen.getByRole("button", { name: /Up Next/i }));
      expect(findStrayZeros()).toEqual([]);
    });

    it("syncs repeatMode to audioEngine unconditionally even when NowPlayingOverlay is closed", () => {
      const setRepeatSpy = vi.spyOn(audioEngine, "setRepeatMode");
      useEmifyStore.setState({
        nowPlayingOpen: false,
        repeatMode: "off",
      });

      render(createElement(NowPlayingOverlay));
      expect(setRepeatSpy).toHaveBeenCalledWith("off");

      act(() => {
        useEmifyStore.getState().cycleRepeatMode(); // -> "all"
      });
      expect(setRepeatSpy).toHaveBeenLastCalledWith("all");

      act(() => {
        useEmifyStore.getState().cycleRepeatMode(); // -> "one"
      });
      expect(setRepeatSpy).toHaveBeenLastCalledWith("one");
    });
  });

  describe("7. Iteration 3 Hardening Regressions (NaN DSP, < lg Height Contract, Touch Targets)", () => {
    it("sanitizes NaN/non-finite playbackSpeed, preampDb, and bands in DualDeckAudioEngine.applyEqSettings without throwing TypeError", async () => {
      const mock = createMockAudioContext("running");
      const createdAudioElements = stubSpyAudio();
      const engine = new DualDeckAudioEngine();
      engine.setTransitionMode("auto_mix");
      const [deckA, deckB] = createdAudioElements;

      const track = makeStreamTrack({
        id: "nan-eq-track",
        streamUrl: "https://same-origin.local/nan-eq.mp3",
      });
      await engine.loadAndPlay(track, true);

      // Direct NaN / Infinity inputs must never throw TypeError on HTMLMediaElement.playbackRate
      expect(() =>
        engine.applyEqSettings({
          enabled: true,
          preset: "Custom",
          preampDb: Number.NaN,
          bands: [
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            3.5,
            -2,
            0,
            0,
            0,
            0,
            0,
          ],
          replayGain: "track",
          playbackSpeed: Number.NaN,
        })
      ).not.toThrow();

      expect(Number.isFinite(deckA.playbackRate)).toBe(true);
      expect(Number.isFinite(deckB.playbackRate)).toBe(true);
      expect(deckA.playbackRate).toBe(1);
      expect(deckB.playbackRate).toBe(1);

      const snapNaN = engine.getDspSnapshot();
      expect(snapNaN.playbackSpeed).toBe(1);
      expect(Number.isFinite(snapNaN.preampDb)).toBe(true);
      for (const gainNode of mock.gains) {
        expect(Number.isFinite(gainNode.gain.value)).toBe(true);
      }
      for (const biquadNode of mock.biquads) {
        expect(Number.isFinite(biquadNode.gain.value)).toBe(true);
      }

      // Extreme / non-positive playbackSpeed values also clamp or fall back safely (including fallbackDeck)
      const remoteCorsTrack = makeStreamTrack({
        id: "nan-eq-cors",
        streamUrl: "https://cors-nan.example.com/stream.mp3",
      });
      await engine.loadAndPlay(remoteCorsTrack, true);
      await act(async () => {
        deckA.dispatchEvent(new Event("error"));
        await Promise.resolve();
      });
      const fallbackDeck = createdAudioElements[2];
      expect(fallbackDeck).toBeDefined();

      for (const badSpeed of [0, -1, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, 99]) {
        expect(() =>
          engine.applyEqSettings({
            enabled: true,
            preset: "Flat",
            preampDb: 0,
            bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
            replayGain: "track",
            playbackSpeed: badSpeed,
          })
        ).not.toThrow();

        expect(Number.isFinite(deckA.playbackRate)).toBe(true);
        expect(Number.isFinite(deckB.playbackRate)).toBe(true);
        expect(Number.isFinite(fallbackDeck.playbackRate)).toBe(true);
        expect(deckA.playbackRate).toBeGreaterThan(0);
        expect(deckA.playbackRate).toBeLessThanOrEqual(4);
        expect(fallbackDeck.playbackRate).toBeGreaterThan(0);
        expect(fallbackDeck.playbackRate).toBeLessThanOrEqual(4);
      }

      // Valid prior speed (1.25) is preserved if a later direct call passes NaN
      engine.applyEqSettings({
        enabled: true,
        preset: "Flat",
        preampDb: 0,
        bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        replayGain: "track",
        playbackSpeed: 1.25,
      });
      engine.applyEqSettings({
        enabled: true,
        preset: "Flat",
        preampDb: 0,
        bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        replayGain: "track",
        playbackSpeed: Number.NaN,
      });
      expect(deckA.playbackRate).toBe(1.25);
      expect(fallbackDeck.playbackRate).toBe(1.25);
      expect(engine.getDspSnapshot().playbackSpeed).toBe(1.25);

      engine.stop();
    });

    it("enforces < lg non-crushed height classes on karaoke-lyrics-viewport and keeps Re-sync inside the lyrics viewport", () => {
      const originalScrollToDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
      const scrollToSpy = vi.fn();
      Object.defineProperty(HTMLElement.prototype, "scrollTo", {
        configurable: true,
        writable: true,
        value: scrollToSpy,
      });

      try {
        useEmifyStore.setState({
          nowPlayingOpen: true,
          currentTrack: DEMO_TRACKS[0],
          activeLyrics: DEMO_TRACKS[0].syncedLyrics ?? [],
          currentTime: 18,
          duration: DEMO_TRACKS[0].durationSecs,
        });

        render(createElement(NowPlayingOverlay));

        const lyricsViewport = screen.getByTestId("karaoke-lyrics-viewport");
        expect(lyricsViewport).toHaveClass("min-h-[240px]", "lg:min-h-0", "overflow-y-auto");

        // Right pane in NowPlayingOverlay must NOT carry the < lg min-h-[420px] height clamp that crushed lyricsViewport
        const rightPane = lyricsViewport.closest('[data-testid="now-playing-right-pane"]');
        expect(rightPane).not.toBeNull();
        expect(rightPane).not.toHaveClass("min-h-[420px]");

        // Pausing auto-scroll via wheel renders "Re-sync" inside [data-testid="karaoke-lyrics-viewport"]
        fireEvent.wheel(lyricsViewport);
        const resyncBtn = within(lyricsViewport).getByRole("button", { name: "Re-sync" });
        expect(resyncBtn).toBeInTheDocument();
        expect(resyncBtn).toHaveClass("min-h-[44px]", "min-w-[44px]");

        // Clicking Re-sync resumes auto-scroll and clears the button
        fireEvent.click(resyncBtn);
        expect(within(lyricsViewport).queryByRole("button", { name: "Re-sync" })).not.toBeInTheDocument();
        expect(scrollToSpy).toHaveBeenCalled();
      } finally {
        if (originalScrollToDesc) {
          Object.defineProperty(HTMLElement.prototype, "scrollTo", originalScrollToDesc);
        } else {
          delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
        }
      }
    });

    it("sanitizes NaN vocalAttenuation to 0% in EqualizerModal and preserves >=44px touch-target classes across mobile/foldable/tablet breakpoints", () => {
      useEmifyStore.setState({
        eqModalOpen: true,
        vocalAttenuation: Number.NaN,
        karaokeEnabled: true,
        sleepTimerEndsAt: 0,
      });

      render(createElement(EqualizerModal));

      const dialog = screen.getByRole("dialog");
      expect(within(dialog).queryByText(/NaN/i)).not.toBeInTheDocument();
      expect(within(dialog).getByText("0%")).toBeInTheDocument();

      // sleepTimerEndsAt === 0 must not leak a stray "0" text node or countdown badge in Sleep Timer header
      const sleepHeader = within(dialog).getByText("Sleep Timer").parentElement as HTMLElement;
      expect(within(dialog).queryByText(/m left/i)).not.toBeInTheDocument();
      const sleepWalker = document.createTreeWalker(sleepHeader, NodeFilter.SHOW_TEXT);
      const sleepStrayZeros: string[] = [];
      let textNode: Node | null;
      while ((textNode = sleepWalker.nextNode())) {
        if (textNode.nodeValue?.trim() === "0") {
          sleepStrayZeros.push(textNode.parentElement?.className ?? "text");
        }
      }
      expect(sleepStrayZeros).toEqual([]);

      const vocalSlider = within(dialog).getByLabelText("Vocal attenuation") as HTMLInputElement;
      expect(vocalSlider.value).toBe("0");

      // Slider recovery updates cleanly from NaN fallback
      fireEvent.change(vocalSlider, { target: { value: "65" } });
      expect(within(dialog).getByText("65%")).toBeInTheDocument();
      expect(useEmifyStore.getState().vocalAttenuation).toBe(0.65);

      // Every button in EqualizerModal must keep >=44px touch target below xl (mobile, foldable, tablet)
      const buttons = within(dialog).getAllByRole("button");
      expect(buttons.length).toBeGreaterThanOrEqual(16);
      for (const btn of buttons) {
        expect(btn).toHaveClass("min-h-[44px]", "min-w-[44px]");
        expect(btn.className).not.toMatch(/\b(?:sm|md|lg):min-h-\[/);
      }
    });
  });

  describe("6. Tier 5 Adversarial Audio & Local Probe Hardening", () => {
    it("T5-AK-01: same-origin <audio> error pauses deck, resets isPlaying=false, and notifies subscribers", async () => {
      createMockAudioContext("running");
      const createdAudioElements = stubSpyAudio();
      const engine = new DualDeckAudioEngine();
      const [deckA] = createdAudioElements;

      const states: Array<{ isPlaying: boolean }> = [];
      const unsub = engine.subscribe((s) => {
        states.push({ isPlaying: s.isPlaying });
      });

      const sameOriginTrack = makeStreamTrack({
        id: "same-origin-err",
        streamUrl: `${window.location.origin}/api/stream/trk-1`,
      });
      await engine.loadAndPlay(sameOriginTrack, true);
      expect(states.at(-1)?.isPlaying).toBe(true);

      vi.mocked(deckA.pause).mockClear();
      deckA.dispatchEvent(new Event("error"));

      expect(deckA.pause).toHaveBeenCalled();
      expect(states.at(-1)?.isPlaying).toBe(false);
      unsub();
    });

    it("T5-AK-02: probeAudioDuration resolves 0 within timeout and revokes transient URL when <audio> hangs", async () => {
      vi.useFakeTimers();
      stubSpyAudio();
      const createSpy = vi
        .spyOn(URL, "createObjectURL")
        .mockReturnValueOnce("blob:hanging-probe-url")
        .mockReturnValue("blob:saved-local-url");
      const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

      try {
        const file = new File([new Uint8Array(64)], "01 - Silent Hang.mp3", {
          type: "audio/mpeg",
        });

        const importedPromise = importLocalAudioFiles([file]);
        await vi.advanceTimersByTimeAsync(1600);
        const imported = await importedPromise;

        expect(imported).toHaveLength(1);
        expect(imported[0].durationSecs).toBe(0);
        expect(revokeSpy).toHaveBeenCalledWith("blob:hanging-probe-url");
      } finally {
        createSpy.mockRestore();
        revokeSpy.mockRestore();
      }
    });
  });
});
