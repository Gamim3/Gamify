import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeAutoMixPlan,
  computeSmartCueInPlan,
  DualDeckAudioEngine,
  SEEK_MIX_STORAGE_KEY,
} from "../lib/audioEngine";
import type { Track } from "../types/music";

interface MockAudioParam {
  value: number;
  cancelScheduledValues: ReturnType<typeof vi.fn>;
  setTargetAtTime: ReturnType<typeof vi.fn>;
  setValueAtTime: ReturnType<typeof vi.fn>;
  linearRampToValueAtTime: ReturnType<typeof vi.fn>;
}

interface MockGainNode {
  kind: "gain";
  gain: MockAudioParam;
  channelCount: number;
  channelCountMode: ChannelCountMode;
  channelInterpretation: ChannelInterpretation;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

interface MockBiquadNode {
  kind: "biquad";
  type: BiquadFilterType;
  frequency: MockAudioParam;
  Q: MockAudioParam;
  gain: MockAudioParam;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  typeChanges: Array<{ from: BiquadFilterType; to: BiquadFilterType }>;
}

function makeAudioParam(initial: number): MockAudioParam {
  return {
    value: initial,
    cancelScheduledValues: vi.fn(),
    setTargetAtTime: vi.fn(),
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
  };
}

function createMockAudioContext(state: AudioContextState = "running") {
  const gains: MockGainNode[] = [];
  const biquads: MockBiquadNode[] = [];

  class MockAudioContext {
    state: AudioContextState = state;
    currentTime = 1.25;
    sampleRate = 48000;
    destination = { kind: "destination" };

    resume = vi.fn().mockImplementation(async () => {
      this.state = "running";
    });

    createMediaElementSource = vi.fn((mediaElement: HTMLMediaElement) => ({
      mediaElement,
      connect: vi.fn((dest: unknown) => dest),
      disconnect: vi.fn(),
    }));

    createGain = vi.fn(() => {
      const node: MockGainNode = {
        kind: "gain",
        gain: makeAudioParam(1),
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
      let currentType: BiquadFilterType = "allpass";
      const typeChanges: Array<{ from: BiquadFilterType; to: BiquadFilterType }> = [];
      const node: MockBiquadNode = {
        kind: "biquad",
        get type() {
          return currentType;
        },
        set type(next: BiquadFilterType) {
          if (next !== currentType) {
            typeChanges.push({ from: currentType, to: next });
            currentType = next;
          }
        },
        frequency: makeAudioParam(350),
        Q: makeAudioParam(1),
        gain: makeAudioParam(0),
        connect: vi.fn((dest: unknown) => dest),
        disconnect: vi.fn(),
        typeChanges,
      };
      biquads.push(node);
      return node;
    });

    createChannelSplitter = vi.fn(() => ({
      connect: vi.fn((dest: unknown) => dest),
      disconnect: vi.fn(),
    }));

    createChannelMerger = vi.fn(() => ({
      connect: vi.fn((dest: unknown) => dest),
      disconnect: vi.fn(),
    }));
  }

  vi.stubGlobal("AudioContext", MockAudioContext);
  return { MockAudioContext, gains, biquads };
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

function makeTrack(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id,
    title: overrides.title ?? `Track ${id}`,
    artist: overrides.artist ?? "Synth Artist",
    album: overrides.album ?? "AutoMix Suite",
    durationSecs: overrides.durationSecs ?? 210,
    bpm: overrides.bpm ?? 124,
    palette: ["#7c3aed", "#38bdf8", "#0f172a"],
    source: "navidrome",
    streamUrl: overrides.streamUrl ?? `https://same-origin.local/stream/${id}.flac`,
    ...overrides,
  };
}

describe("v2.7.0-dev-4.3 — AutoMix Blending Speed & DSP Anti-Thump/De-Click", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    try {
      localStorage.removeItem(SEEK_MIX_STORAGE_KEY);
    } catch {
      // ignore
    }
  });

  it("cold/unbuffered crossfadeToTrack skips mid-file cueInSec seek and keeps isTransitioning=false until play() resolves", async () => {
    vi.useFakeTimers();
    createMockAudioContext("running");
    const created = stubSpyAudio();
    const engine = new DualDeckAudioEngine();
    const [, elB] = created;

    const trackA = makeTrack("cold-a", { bpm: 122, durationSecs: 200 });
    const trackB = makeTrack("cold-b", { bpm: 124, durationSecs: 210 });

    // Verify smart cue-in WOULD normally be > 3s for this upbeat track
    const plan = computeSmartCueInPlan(trackA, trackB, true, false);
    expect(plan.cueInSec).toBeGreaterThanOrEqual(3);

    engine.setTransitionMode("auto_mix");
    engine.setSmartSkipEnabled(true);
    await engine.loadAndPlay(trackA, true);

    // Cold deckB: readyState = 0 (HAVE_NOTHING) and slow play() promise
    Object.defineProperty(elB, "readyState", { configurable: true, value: 0 });
    let resolvePlay!: () => void;
    elB.play = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePlay = resolve;
        })
    );

    const crossfadePromise = engine.crossfadeToTrack(trackB, true);

    // Flush microtasks up to awaiting incoming.play()
    await Promise.resolve();
    await Promise.resolve();

    // Honest AutoMix state: must NOT claim isTransitioning=true while waiting on HTTP buffering
    expect(engine.getDspSnapshot().isTransitioning).toBe(false);
    // Cold track must NOT seek to mid-file cueInSec (stays at 0:00 to avoid double HTTP Range request)
    expect(elB.currentTime).toBe(0);

    // Even if loadedmetadata arrives while cold, must stay at 0:00 (no mid-file Range seek)
    Object.defineProperty(elB, "duration", { configurable: true, value: 210 });
    elB.dispatchEvent(new Event("loadedmetadata"));
    expect(elB.currentTime).toBe(0);

    // Once play() resolves within the 700ms window, crossfade ramp actually begins
    resolvePlay();
    await crossfadePromise;

    expect(engine.getDspSnapshot().isTransitioning).toBe(true);
    expect(elB.currentTime).toBe(0);
  });

  it("prebuffered standby deck (readyState >= 2) honors full cueInSec and starts blending immediately", async () => {
    vi.useFakeTimers();
    createMockAudioContext("running");
    const created = stubSpyAudio();
    const engine = new DualDeckAudioEngine();
    const [, elB] = created;

    const trackA = makeTrack("pre-a", { bpm: 120, durationSecs: 200 });
    const trackB = makeTrack("pre-b", { bpm: 124, durationSecs: 210 });
    const expectedCue = computeSmartCueInPlan(trackA, trackB, true, false).cueInSec;
    expect(expectedCue).toBeGreaterThanOrEqual(3);

    engine.setTransitionMode("auto_mix");
    engine.setSmartSkipEnabled(true);
    await engine.loadAndPlay(trackA, true);

    // Preload trackB onto standby deckB and mark it buffered (HAVE_CURRENT_DATA = 2)
    engine.preloadNext(trackB);
    Object.defineProperty(elB, "readyState", { configurable: true, value: 2 });
    Object.defineProperty(elB, "duration", { configurable: true, value: 210 });

    await engine.crossfadeToTrack(trackB, true);

    // Prebuffered deck honors full cueInSec and starts blending immediately
    expect(elB.currentTime).toBeCloseTo(expectedCue, 1);
    expect(engine.getDspSnapshot().isTransitioning).toBe(true);
    expect(elB.play).toHaveBeenCalledTimes(1);
  });

  it("preserves prebuffered standby deck & Smart Cue-In when Subsonic rotates random salt/token params on streamUrl", async () => {
    vi.useFakeTimers();
    createMockAudioContext("running");
    const created = stubSpyAudio();
    const engine = new DualDeckAudioEngine();
    const [, elB] = created;

    const trackA = makeTrack("salt-a", {
      bpm: 120,
      durationSecs: 200,
      streamUrl: "https://music.nodemi.nl/rest/stream?id=salt-a&s=saltA1&t=tokA1",
    });
    const trackBPreload = makeTrack("salt-b", {
      bpm: 124,
      durationSecs: 210,
      streamUrl: "https://music.nodemi.nl/rest/stream?id=salt-b&s=saltB1&t=tokB1",
    });
    const trackBSkip = makeTrack("salt-b", {
      bpm: 124,
      durationSecs: 210,
      streamUrl: "https://music.nodemi.nl/rest/stream?id=salt-b&s=saltB2&t=tokB2",
    });
    const expectedCue = computeSmartCueInPlan(trackA, trackBSkip, true, false).cueInSec;
    expect(expectedCue).toBeGreaterThanOrEqual(3);

    engine.setTransitionMode("auto_mix");
    engine.setSmartSkipEnabled(true);
    await engine.loadAndPlay(trackA, true);

    // Preload trackB with saltB1 and mark standby deck buffered
    engine.preloadNext(trackBPreload);
    Object.defineProperty(elB, "readyState", { configurable: true, value: 3 });
    Object.defineProperty(elB, "duration", { configurable: true, value: 210 });

    // Re-calling preloadNext with rotated saltB2 must NOT wipe the already-buffered src
    engine.preloadNext(trackBSkip);
    expect(elB.src).toBe(trackBPreload.streamUrl);

    // Manual Smart Skip with rotated saltB2 must still recognize prebuffered deckB and honor cueInSec
    await engine.crossfadeToTrack(trackBSkip, true);
    expect(elB.src).toBe(trackBPreload.streamUrl);
    expect(elB.currentTime).toBeCloseTo(expectedCue, 1);
    expect(engine.getDspSnapshot().isTransitioning).toBe(true);
  });

  it("never plays a stale outgoing track when preloadNext was deferred during a crossfade (Stressed Out vs Bird Song regression)", async () => {
    vi.useFakeTimers();
    createMockAudioContext("running");
    const created = stubSpyAudio();
    const engine = new DualDeckAudioEngine();
    const [elA, elB] = created;

    const stressedOut = makeTrack("stressed-out", {
      title: "Stressed Out",
      durationSecs: 202,
      streamUrl: "https://music.nodemi.nl/rest/stream?id=stressed-out&s=s1&t=t1",
    });
    const sweaterWeather = makeTrack("sweater-weather", {
      title: "Sweater Weather",
      durationSecs: 240,
      streamUrl: "https://music.nodemi.nl/rest/stream?id=sweater-weather&s=s2&t=t2",
    });
    const birdSong = makeTrack("bird-song", {
      title: "Bird Song",
      durationSecs: 161,
      streamUrl: "https://music.nodemi.nl/rest/stream?id=bird-song&s=s3&t=t3",
    });

    engine.setTransitionMode("auto_mix");
    await engine.loadAndPlay(stressedOut, true);
    expect(elA.src).toBe(stressedOut.streamUrl);

    // Crossfade to Sweater Weather (deckB becomes active, deckA is standby still holding Stressed Out!)
    await engine.crossfadeToTrack(sweaterWeather, true);
    expect(elB.src).toBe(sweaterWeather.streamUrl);

    // While transition is active, preloadNext(birdSong) is deferred (sets nextTrack = birdSong while elA still holds Stressed Out)
    engine.preloadNext(birdSong);
    expect(elA.src).toBe(stressedOut.streamUrl);

    // Finish the crossfade -> deferred preloadNext(birdSong) MUST load birdSong onto elA (NOT skip because nextTrack === birdSong!)
    await vi.advanceTimersByTimeAsync(2600);
    expect(elA.src).toBe(birdSong.streamUrl);

    // Skip to Bird Song -> active deck MUST play birdSong's streamUrl, NEVER Stressed Out!
    await engine.crossfadeToTrack(birdSong, true);
    expect(elA.src).toBe(birdSong.streamUrl);
  });

  it("stalled cold incoming.play() past 2800ms falls back cleanly to direct loadAndPlay with isTransitioning=false", async () => {
    vi.useFakeTimers();
    createMockAudioContext("running");
    const created = stubSpyAudio();
    const engine = new DualDeckAudioEngine();
    const [elA, elB] = created;

    const trackA = makeTrack("slow-a");
    const trackB = makeTrack("slow-b");

    engine.setTransitionMode("auto_mix");
    await engine.loadAndPlay(trackA, true);

    // Cold deckB whose initial play() stalls indefinitely
    Object.defineProperty(elB, "readyState", { configurable: true, value: 0 });
    let playAttempts = 0;
    elB.play = vi.fn(() => {
      playAttempts++;
      if (playAttempts === 1) {
        return new Promise<void>(() => {
          // Simulates stalled HTTP FLAC buffering > 2800ms
        });
      }
      return Promise.resolve();
    });

    const loadAndPlaySpy = vi.spyOn(engine, "loadAndPlay");
    vi.mocked(elA.pause).mockClear();

    const crossfadePromise = engine.crossfadeToTrack(trackB, true);

    // At 2600ms: still waiting (cold Hi-Res FLACs over LAN/HTTPS still get full crossfade)
    await vi.advanceTimersByTimeAsync(2600);
    expect(engine.getDspSnapshot().isTransitioning).toBe(false);
    expect(loadAndPlaySpy).not.toHaveBeenCalled();

    // Past 2800ms timeout: falls back cleanly to direct loadAndPlay without stuck isTransitioning
    await vi.advanceTimersByTimeAsync(250);
    await crossfadePromise;

    expect(engine.getDspSnapshot().isTransitioning).toBe(false);
    expect(loadAndPlaySpy).toHaveBeenCalledWith(trackB, true, false, 0);

    // Outgoing deckA is micro-faded and paused cleanly after 20ms
    await vi.advanceTimersByTimeAsync(25);
    expect(elA.pause).toHaveBeenCalled();
  });

  it("caps manual-skip crossfade at 1.6s default / 2.5s max while keeping longer 4-8s natural AutoMix blends", async () => {
    vi.useFakeTimers();
    createMockAudioContext("running");
    const created = stubSpyAudio();
    const engine = new DualDeckAudioEngine();

    const trackA = makeTrack("cap-a", { bpm: 120 });
    const trackB = makeTrack("cap-b", { bpm: 120 });
    const trackC = makeTrack("cap-c", { bpm: 120 });

    engine.setTransitionMode("auto_mix");
    await engine.loadAndPlay(trackA, true);

    // Default manual skip should finish in ~1.6s (well before 2.0s)
    await engine.crossfadeToTrack(trackB, true);
    expect(engine.getDspSnapshot().isTransitioning).toBe(true);
    await vi.advanceTimersByTimeAsync(1700);
    expect(engine.getDspSnapshot().isTransitioning).toBe(false);

    // Even if dynamicSkipDurationSec is configured high (6.0s), manual skip caps at 2.5s
    engine.setDynamicSkip(true, 6.0);
    await engine.crossfadeToTrack(trackC, true);
    expect(engine.getDspSnapshot().isTransitioning).toBe(true);
    await vi.advanceTimersByTimeAsync(2600);
    expect(engine.getDspSnapshot().isTransitioning).toBe(false);

    // Natural end-of-track AutoMix plan still preserves longer 4-8s+ blends
    const naturalPlan = computeAutoMixPlan("auto_mix", 120, 120, 7);
    expect(naturalPlan.crossfadeSecs).toBeGreaterThanOrEqual(7);
    expect(created.length).toBeGreaterThanOrEqual(2);
  });

  it("uses setTargetAtTime de-click ramps for crossfade gains and never switches BiquadFilterNode.type on an audible deck", async () => {
    vi.useFakeTimers();
    const mock = createMockAudioContext("running");
    const created = stubSpyAudio();
    const engine = new DualDeckAudioEngine();
    const [elA, elB] = created;

    const trackA = makeTrack("dsp-a", { bpm: 122 });
    const trackB = makeTrack("dsp-b", { bpm: 122 });
    const trackC = makeTrack("dsp-c", { bpm: 122 });

    engine.setTransitionMode("auto_mix");
    await engine.loadAndPlay(trackA, true);

    const deckAGain = mock.gains[0];
    const deckBGain = mock.gains[1];
    const filterA = mock.biquads[0];
    const filterB = mock.biquads[1];

    // Clear initial construction filter type changes
    filterA.typeChanges.length = 0;
    filterB.typeChanges.length = 0;

    // Crossfade 1: Deck A (audible) -> Deck B (silent)
    await engine.crossfadeToTrack(trackB, true);

    // Audible Deck A's filter MUST NOT change .type live!
    expect(filterA.typeChanges).toHaveLength(0);

    // Advance partway through crossfade so both decks are actively ramping
    await vi.advanceTimersByTimeAsync(500);

    // Gain changes must use smooth exponential setTargetAtTime(..., 0.006)
    expect(deckAGain.gain.setTargetAtTime).toHaveBeenCalled();
    expect(deckBGain.gain.setTargetAtTime).toHaveBeenCalled();
    const gainTimeConstantsA = deckAGain.gain.setTargetAtTime.mock.calls.map((c) => c[2]);
    const gainTimeConstantsB = deckBGain.gain.setTargetAtTime.mock.calls.map((c) => c[2]);
    expect(gainTimeConstantsA.every((tau) => tau === 0.006)).toBe(true);
    expect(gainTimeConstantsB.every((tau) => tau === 0.006)).toBe(true);

    // Filter frequency sweeps must slew smoothly via setTargetAtTime(..., 0.015)
    expect(filterA.frequency.setTargetAtTime).toHaveBeenCalled();
    expect(filterB.frequency.setTargetAtTime).toHaveBeenCalled();
    expect(
      filterA.frequency.setTargetAtTime.mock.calls.every((c) => c[2] === 0.015)
    ).toBe(true);
    expect(
      filterB.frequency.setTargetAtTime.mock.calls.every((c) => c[2] === 0.015)
    ).toBe(true);

    // Complete Crossfade 1: Deck B is now the audible active deck (filterB.type === "lowpass")
    await vi.advanceTimersByTimeAsync(1300);
    expect(engine.getDspSnapshot().isTransitioning).toBe(false);
    expect(elA.pause).toHaveBeenCalled();

    // Clear recorded type changes on Deck B before Crossfade 2
    filterB.typeChanges.length = 0;

    // Crossfade 2: Deck B (audible, currently lowpass @ 20kHz) -> Deck A (silent)
    await engine.crossfadeToTrack(trackC, true);
    await vi.advanceTimersByTimeAsync(500);

    // Audible Deck B's filter MUST NOT switch .type live (stays lowpass, sweeps frequency smoothly)
    expect(filterB.typeChanges).toHaveLength(0);
    expect(filterB.type).toBe("lowpass");

    // Cancel mid-mix: outgoing standby deck (Deck B) must be paused and silenced synchronously
    // (no 20ms delayed timer that a subsequent skip could cancel and leave playing)
    vi.mocked(elB.pause).mockClear();
    engine.seek(10);
    expect(elB.pause).toHaveBeenCalledTimes(1);
    expect(elB.volume).toBe(0);
  });
});

describe("v2.7.0-dev-4.5 — Optional Timeline Seek Mixing", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    try {
      localStorage.removeItem(SEEK_MIX_STORAGE_KEY);
    } catch {
      // ignore
    }
  });

  it("defaults seekMixEnabled to true and persists changes to localStorage", () => {
    localStorage.removeItem(SEEK_MIX_STORAGE_KEY);
    stubSpyAudio();
    const engine = new DualDeckAudioEngine();
    expect(engine.getSeekMixEnabled()).toBe(true);

    engine.setSeekMixEnabled(false);
    expect(engine.getSeekMixEnabled()).toBe(false);
    expect(localStorage.getItem(SEEK_MIX_STORAGE_KEY)).toBe("false");

    // New engine instance reads persisted preference
    const engine2 = new DualDeckAudioEngine();
    expect(engine2.getSeekMixEnabled()).toBe(false);

    engine2.setSeekMixEnabled(true);
    expect(engine2.getSeekMixEnabled()).toBe(true);
    expect(localStorage.getItem(SEEK_MIX_STORAGE_KEY)).toBe("true");
  });

  it("short jump (0.35s < delta <= 2.0s) uses fast de-clicked single-deck seek without swapping decks", async () => {
    vi.useFakeTimers();
    const mock = createMockAudioContext("running");
    const created = stubSpyAudio();
    const engine = new DualDeckAudioEngine();
    const [elA, elB] = created;

    const track = makeTrack("seek-smooth", { durationSecs: 240 });
    await engine.loadAndPlay(track, true);
    expect(engine.getSeekMixEnabled()).toBe(true);
    expect(engine.getDspSnapshot().activeDeck).toBe("A");

    const deckAGain = mock.gains[0];
    deckAGain.gain.setTargetAtTime.mockClear();
    deckAGain.gain.cancelScheduledValues.mockClear();
    vi.mocked(elB.play).mockClear();

    elA.currentTime = 5;
    engine.seek(6.5);

    // Smoothly dips gain down (~55ms, tau=0.018), updates currentTime, and stays on Deck A
    expect(deckAGain.gain.setTargetAtTime).toHaveBeenCalledWith(0.02, 1.25, 0.018);
    expect(elA.currentTime).toBe(6.5);
    expect(engine.getDspSnapshot().activeDeck).toBe("A");
    expect(elB.play).not.toHaveBeenCalled();

    // Rapid second short seek cancels prior timer so ramp-in never stacks early
    await vi.advanceTimersByTimeAsync(20);
    engine.seek(8.0);
    expect(elA.currentTime).toBe(8.0);
    expect(engine.getDspSnapshot().activeDeck).toBe("A");

    // 40ms later (60ms after first seek, only 40ms after second seek): must NOT have ramped back in yet
    await vi.advanceTimersByTimeAsync(40);
    const prematureRamp = deckAGain.gain.setTargetAtTime.mock.calls.find(
      ([target, , tau]) => target > 0.5 && tau === 0.028
    );
    expect(prematureRamp).toBeUndefined();

    // Once dip window finishes and 'seeked' settles, smoothly ramps gain back to nominal (tau=0.028)
    await vi.advanceTimersByTimeAsync(20);
    elA.dispatchEvent(new Event("seeked"));
    const rampInCall = deckAGain.gain.setTargetAtTime.mock.calls.find(
      ([target, , tau]) => target > 0.5 && tau === 0.028
    );
    expect(rampInCall).toBeDefined();
    expect(engine.getDspSnapshot().activeDeck).toBe("A");
  });

  it("long jump (> 2.0s) with seekMixEnabled uses dual-deck equal-power crossfade, swaps activeDeck with zero dip, and re-preloads nextTrack", async () => {
    vi.useFakeTimers();
    const mock = createMockAudioContext("running");
    const created = stubSpyAudio();
    const engine = new DualDeckAudioEngine();
    const [elA, elB] = created;

    const trackA = makeTrack("seek-dual-a", { durationSecs: 300 });
    const trackNext = makeTrack("seek-dual-next", { durationSecs: 240 });
    await engine.loadAndPlay(trackA, true);
    engine.preloadNext(trackNext);
    expect(engine.getDspSnapshot().activeDeck).toBe("A");

    const deckAGain = mock.gains[0];
    const deckBGain = mock.gains[1];
    deckAGain.gain.setTargetAtTime.mockClear();
    deckBGain.gain.setTargetAtTime.mockClear();
    vi.mocked(elA.pause).mockClear();
    vi.mocked(elB.play).mockClear();

    // Standby deckB readyState >= 2 so it can start immediately
    Object.defineProperty(elB, "readyState", { configurable: true, value: 2 });
    elA.currentTime = 10;

    engine.seek(120);

    // Outgoing Deck A must NOT receive a 0.02 single-deck dip while Deck B is staging!
    const dipCallsOnA = deckAGain.gain.setTargetAtTime.mock.calls.filter(
      ([target, , tau]) => target === 0.02 && tau === 0.018
    );
    expect(dipCallsOnA).toHaveLength(0);
    expect(elA.currentTime).toBe(10);
    expect(elB.src).toBe(trackA.streamUrl);
    expect(elB.currentTime).toBe(120);
    expect(elB.play).toHaveBeenCalledTimes(1);

    // Flush play() promise so the ~280ms equal-power crossfade begins
    await Promise.resolve();
    await Promise.resolve();

    // Deck B is promoted to activeDeck immediately once crossfade starts
    expect(engine.getDspSnapshot().activeDeck).toBe("B");

    // Advance halfway through the 280ms crossfade (~140ms): both decks ramping via setTargetAtTime(..., 0.006)
    await vi.advanceTimersByTimeAsync(140);
    expect(deckAGain.gain.setTargetAtTime).toHaveBeenCalled();
    expect(deckBGain.gain.setTargetAtTime).toHaveBeenCalled();
    expect(
      deckAGain.gain.setTargetAtTime.mock.calls.every(([, , tau]) => tau === 0.006)
    ).toBe(true);
    expect(
      deckBGain.gain.setTargetAtTime.mock.calls.every(([, , tau]) => tau === 0.006)
    ).toBe(true);
    expect(elA.pause).not.toHaveBeenCalled();

    // Complete remaining 140ms + 20ms micro-fade pause on outgoing Deck A
    await vi.advanceTimersByTimeAsync(170);
    expect(elA.pause).toHaveBeenCalled();
    expect(engine.getDspSnapshot().activeDeck).toBe("B");

    // Queued nextTrack is cleanly re-staged on the new standby deck (Deck A)
    expect(elA.src).toBe(trackNext.streamUrl);
  });

  it("long jump (> 2.0s) falls back cleanly to single-deck seek if standby stalls past 350ms", async () => {
    vi.useFakeTimers();
    const mock = createMockAudioContext("running");
    const created = stubSpyAudio();
    const engine = new DualDeckAudioEngine();
    const [elA, elB] = created;

    const track = makeTrack("seek-slow-standby", { durationSecs: 300 });
    await engine.loadAndPlay(track, true);
    expect(engine.getDspSnapshot().activeDeck).toBe("A");

    const deckAGain = mock.gains[0];
    deckAGain.gain.setTargetAtTime.mockClear();

    // Simulate unbuffered standby deck that never fires canplay within 350ms
    Object.defineProperty(elB, "readyState", { configurable: true, value: 0 });
    elA.currentTime = 15;

    engine.seek(180);

    // At 300ms: still waiting on standby, Deck A continues uninterrupted at 15s with no dip
    await vi.advanceTimersByTimeAsync(300);
    expect(engine.getDspSnapshot().activeDeck).toBe("A");
    expect(elA.currentTime).toBe(15);

    // Past 350ms timeout: seamlessly falls back to de-clicked single-deck seek on Deck A
    await vi.advanceTimersByTimeAsync(60);
    expect(engine.getDspSnapshot().activeDeck).toBe("A");
    expect(elA.currentTime).toBe(180);
    expect(deckAGain.gain.setTargetAtTime).toHaveBeenCalledWith(0.02, 1.25, 0.018);

    // Completes single-deck ramp-in cleanly
    await vi.advanceTimersByTimeAsync(60);
    elA.dispatchEvent(new Event("seeked"));
    const rampInCall = deckAGain.gain.setTargetAtTime.mock.calls.find(
      ([target, , tau]) => target > 0.5 && tau === 0.028
    );
    expect(rampInCall).toBeDefined();
  });

  it("performs an immediate raw jump without gain dip when seekMixEnabled is false", async () => {
    vi.useFakeTimers();
    const mock = createMockAudioContext("running");
    const created = stubSpyAudio();
    const engine = new DualDeckAudioEngine();
    const [elA] = created;

    const track = makeTrack("seek-raw", { durationSecs: 240 });
    await engine.loadAndPlay(track, true);

    engine.setSeekMixEnabled(false);
    const deckAGain = mock.gains[0];
    deckAGain.gain.setTargetAtTime.mockClear();

    elA.currentTime = 10;
    engine.seek(120);

    // Immediate raw jump with zero gain dip
    expect(elA.currentTime).toBe(120);
    expect(deckAGain.gain.setTargetAtTime).not.toHaveBeenCalled();
  });
});
