import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DualDeckAudioEngine, audioEngine, type AutoMixTelemetry } from "../lib/audioEngine";
import { buildFlowQueueBatchInWorker, terminateFlowWorker } from "../lib/flowWorkerClient";
import { buildFlowQueueBatch } from "../lib/smartQueueFlowEngine";
import { TrackWorkingSetLru, isThinViewEnabled } from "../lib/thinViewBridge";
import { loadTransitionMode } from "../store/slices/playbackSlice";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";

function makeTrack(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id,
    title: `Track ${id}`,
    artist: `Artist ${id}`,
    album: `Album ${id}`,
    genre: "Electronic",
    year: 2024,
    durationSecs: 210,
    bpm: 122,
    plays: 5,
    rating: 4,
    starred: false,
    suffix: "mp3",
    streamUrl: `https://same-origin.local/stream/${id}.mp3`,
    palette: ["#6366f1", "#4c1d95", "#0f1018"],
    source: "navidrome",
    ...overrides,
  };
}

function installMockAudioContext() {
  class MockAudioParam {
    value = 1;
    setValueAtTime(v: number) {
      this.value = v;
      return this;
    }
    linearRampToValueAtTime(v: number) {
      this.value = v;
      return this;
    }
    exponentialRampToValueAtTime(v: number) {
      this.value = v;
      return this;
    }
    setTargetAtTime(v: number) {
      this.value = v;
      return this;
    }
    cancelScheduledValues() {
      return this;
    }
  }
  class MockNode {
    gain = new MockAudioParam();
    frequency = new MockAudioParam();
    Q = new MockAudioParam();
    delayTime = new MockAudioParam();
    pan = new MockAudioParam();
    threshold = new MockAudioParam();
    knee = new MockAudioParam();
    ratio = new MockAudioParam();
    attack = new MockAudioParam();
    release = new MockAudioParam();
    type = "peaking";
    fftSize = 2048;
    frequencyBinCount = 1024;
    smoothingTimeConstant = 0.8;
    connect() {
      return this;
    }
    disconnect() {}
    getByteFrequencyData(arr: Uint8Array) {
      arr.fill(0);
    }
    getFloatTimeDomainData(arr: Float32Array) {
      arr.fill(0);
    }
  }
  class MockAudioContext {
    state: AudioContextState = "running";
    currentTime = 0;
    sampleRate = 48000;
    destination = new MockNode();
    createGain() {
      return new MockNode();
    }
    createBiquadFilter() {
      return new MockNode();
    }
    createDelay() {
      return new MockNode();
    }
    createDynamicsCompressor() {
      return new MockNode();
    }
    createStereoPanner() {
      return new MockNode();
    }
    createAnalyser() {
      return new MockNode();
    }
    createChannelSplitter() {
      return new MockNode();
    }
    createChannelMerger() {
      return new MockNode();
    }
    createMediaElementSource() {
      return new MockNode();
    }
    createBufferSource() {
      return {
        ...new MockNode(),
        buffer: null,
        loop: false,
        start: vi.fn(),
        stop: vi.fn(),
      };
    }
    resume() {
      this.state = "running";
      return Promise.resolve();
    }
    close() {
      return Promise.resolve();
    }
  }
  vi.stubGlobal("AudioContext", MockAudioContext);
  vi.stubGlobal("webkitAudioContext", MockAudioContext);
}

describe("2.8.2-dev Thin-View, Myxer v3 & Flow Worker Parity", () => {
  const originalGamifyNative = (window as unknown as { __GAMIFY_NATIVE__?: unknown })
    .__GAMIFY_NATIVE__;
  const originalTauri = (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;

  beforeEach(() => {
    window.localStorage.clear();
    delete (window as unknown as { __GAMIFY_NATIVE__?: unknown }).__GAMIFY_NATIVE__;
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  afterEach(() => {
    terminateFlowWorker();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalGamifyNative === undefined) {
      delete (window as unknown as { __GAMIFY_NATIVE__?: unknown }).__GAMIFY_NATIVE__;
    } else {
      (window as unknown as { __GAMIFY_NATIVE__?: unknown }).__GAMIFY_NATIVE__ =
        originalGamifyNative;
    }
    if (originalTauri === undefined) {
      delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    } else {
      (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = originalTauri;
    }
  });

  it('1. fresh install defaults to transitionMode === "myxer" when localStorage is empty', () => {
    window.localStorage.clear();
    expect(loadTransitionMode()).toBe("myxer");
  });

  it('2. DualDeckAudioEngine never hijacks transitionMode === "myxer" into nativeAudio "auto_mix" when Bit-Perfect/Exclusive mode is off', async () => {
    installMockAudioContext();
    const mockNativeAudioApi = {
      available: true,
      getState: vi.fn().mockResolvedValue({
        available: true,
        isPlaying: false,
        currentTime: 0,
        duration: 0,
        bitPerfect: false,
        exclusiveMode: false,
      }),
      loadAndPlay: vi.fn().mockResolvedValue(undefined),
      setTransition: vi.fn().mockResolvedValue(undefined),
      setBitPerfect: vi.fn().mockResolvedValue(undefined),
      setExclusiveMode: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      onEvent: vi.fn().mockReturnValue(() => {}),
    };
    (window as unknown as { __GAMIFY_NATIVE__: unknown }).__GAMIFY_NATIVE__ = {
      platform: "linux",
      audioEngine: mockNativeAudioApi,
    };

    const engine = new DualDeckAudioEngine();
    expect(engine.isNativeAudioAvailable()).toBe(true);
    expect(engine.isNativeAudioEnabled()).toBe(false);
    expect(engine.isBitPerfectEnabled()).toBe(false);

    // Even if user previously opted into nativeAudio, Myxer v3 must NOT be hijacked into
    // nativeAudio "auto_mix" while Bit-Perfect and Exclusive modes are off.
    engine.setNativeAudioEnabled(true);
    engine.setTransitionMode("myxer");

    const trackA = makeTrack("myxer-native-guard-a");
    await engine.loadAndPlay(trackA, true);

    expect(mockNativeAudioApi.loadAndPlay).not.toHaveBeenCalled();
    expect(mockNativeAudioApi.setTransition).not.toHaveBeenCalledWith("auto_mix", expect.anything());
    expect(engine.getDspSnapshot().activePath).not.toBe("native_rust_dsp");
    expect(engine.getDspSnapshot().activePath).not.toBe("native_rust_bit_perfect");
  });

  it('3. clicking a different song while playing in "myxer" mode invokes crossfadeToTrack, sets isTransitioning === true, and emits live autoMixStatus ("Quick Mix")', async () => {
    vi.useFakeTimers();
    installMockAudioContext();

    const engine = new DualDeckAudioEngine();
    engine.setTransitionMode("myxer");

    const trackA = makeTrack("qm-a", { title: "Song A", bpm: 120 });
    const trackB = makeTrack("qm-b", { title: "Song B", bpm: 124 });

    await engine.loadAndPlay(trackA, true);
    expect(engine.getDspSnapshot().isTransitioning).toBe(false);

    const emittedStatuses: AutoMixTelemetry[] = [];
    const unsubscribe = engine.subscribe((snap) => {
      if (snap.autoMixStatus) {
        emittedStatuses.push(snap.autoMixStatus);
      }
    });

    await engine.crossfadeToTrack(trackB, true);

    expect(engine.getDspSnapshot().isTransitioning).toBe(true);
    const latestStatus = emittedStatuses[emittedStatuses.length - 1];
    expect(latestStatus).toBeDefined();
    expect(latestStatus?.mode).toBe("myxer");
    expect(latestStatus?.myxerLabel).toBe("Quick Mix");

    unsubscribe();
    engine.stop();
  });

  it("4. startRadio(currentTrack) while playing at currentTime = 42 populates Endless Queue tail and preloads nextQueue[1] without calling audioEngine.loadAndPlay or resetting currentTime to 0", () => {
    const catalog: Track[] = [
      makeTrack("seed-1", { title: "Seed Song", artist: "Artist Alpha", genre: "Synthwave", bpm: 120 }),
      makeTrack("cand-2", { title: "Night Drive", artist: "Artist Beta", genre: "Synthwave", bpm: 122 }),
      makeTrack("cand-3", { title: "Neon Pulse", artist: "Artist Gamma", genre: "Synthwave", bpm: 118 }),
      makeTrack("cand-4", { title: "Midnight Grid", artist: "Artist Delta", genre: "Electronic", bpm: 124 }),
      makeTrack("cand-5", { title: "Laser Dawn", artist: "Artist Epsilon", genre: "Electronic", bpm: 121 }),
    ];

    useEmifyStore.setState({
      tracks: catalog,
      queue: [catalog[0]],
      queueIndex: 0,
      currentTrack: catalog[0],
      isPlaying: true,
      currentTime: 42,
      infiniteQueue: false,
      jamSession: null,
      artists: [],
    });

    const loadAndPlaySpy = vi.spyOn(audioEngine, "loadAndPlay").mockResolvedValue(undefined);
    const preloadNextSpy = vi.spyOn(audioEngine, "preloadNext").mockImplementation(() => {});

    useEmifyStore.getState().startRadio(catalog[0]);

    const nextState = useEmifyStore.getState();
    expect(nextState.infiniteQueue).toBe(true);
    expect(nextState.queue.length).toBeGreaterThan(1);
    expect(nextState.queue[0].id).toBe(catalog[0].id);
    expect(nextState.currentTime).toBe(42);
    expect(loadAndPlaySpy).not.toHaveBeenCalled();
    expect(preloadNextSpy).toHaveBeenCalledWith(nextState.queue[1]);
  });

  it("5. flowWorkerClient matches direct buildFlowQueueBatch output 1:1 for a fixed seed", async () => {
    const seed = makeTrack("flow-seed", {
      title: "Hyperdrive",
      artist: "Kavinsky",
      genre: "Synthwave",
      bpm: 118,
      year: 2022,
    });
    const catalog: Track[] = [
      seed,
      makeTrack("flow-1", { artist: "Carpenter Brut", genre: "Synthwave", bpm: 120, year: 2021 }),
      makeTrack("flow-2", { artist: "Perturbator", genre: "Synthwave", bpm: 116, year: 2020 }),
      makeTrack("flow-3", { artist: "Gunship", genre: "Synthwave", bpm: 119, year: 2023 }),
      makeTrack("flow-4", { artist: "The Midnight", genre: "Retrowave", bpm: 115, year: 2022 }),
      makeTrack("flow-5", { artist: "Timecop1983", genre: "Retrowave", bpm: 112, year: 2019 }),
      makeTrack("flow-6", { artist: "FM-84", genre: "Synthwave", bpm: 121, year: 2021 }),
    ];

    const options = { rolloutSeed: 1337 };
    const direct = buildFlowQueueBatch(seed, catalog, [seed], [], "balanced", 5, options);
    const viaWorkerClient = await buildFlowQueueBatchInWorker(
      seed,
      catalog,
      [seed],
      [],
      "balanced",
      5,
      options
    );

    expect(viaWorkerClient.map((t) => t.id)).toEqual(direct.map((t) => t.id));
    expect(viaWorkerClient).toEqual(direct);
  });

  it("6. thinViewBridge / TrackWorkingSetLru bounds working set cleanly and isThinViewEnabled() returns false when no native bridge is present", () => {
    expect(isThinViewEnabled()).toBe(false);

    const lru = new TrackWorkingSetLru(40);
    for (let i = 0; i < 65; i++) {
      lru.set(makeTrack(`lru-${i}`));
    }
    // Bounded at 40 entries; oldest 25 evicted
    expect(lru.size).toBe(40);
    expect(lru.has("lru-0")).toBe(false);
    expect(lru.has("lru-24")).toBe(false);
    expect(lru.has("lru-25")).toBe(true);
    expect(lru.has("lru-64")).toBe(true);

    // Accessing lru-25 refreshes its recency so lru-26 is evicted next
    expect(lru.get("lru-25")?.id).toBe("lru-25");
    lru.set(makeTrack("lru-65"));
    expect(lru.size).toBe(40);
    expect(lru.has("lru-25")).toBe(true);
    expect(lru.has("lru-26")).toBe(false);
    expect(lru.has("lru-65")).toBe(true);
  });
});
