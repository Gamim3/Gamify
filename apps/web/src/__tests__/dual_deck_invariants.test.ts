import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  audioEngine,
  DualDeckAudioEngine,
  SEEK_MIX_STORAGE_KEY,
} from "../lib/audioEngine";
import { resetSessionFeedback } from "../lib/smartQueueEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";

interface MockAudioParam {
  value: number;
  currentTarget: number;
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
}

interface SpyAudioElement extends HTMLAudioElement {
  _paused: boolean;
  setPlayHandler: (fn: () => Promise<void>) => void;
}

function makeAudioParam(initial: number): MockAudioParam {
  const param: MockAudioParam = {
    value: initial,
    currentTarget: initial,
    cancelScheduledValues: vi.fn(),
    setTargetAtTime: vi.fn((target: number) => {
      param.currentTarget = target;
      param.value = target;
    }),
    setValueAtTime: vi.fn((val: number) => {
      param.currentTarget = val;
      param.value = val;
    }),
    linearRampToValueAtTime: vi.fn((val: number) => {
      param.currentTarget = val;
      param.value = val;
    }),
  };
  return param;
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
      const node: MockBiquadNode = {
        kind: "biquad",
        type: "allpass",
        frequency: makeAudioParam(350),
        Q: makeAudioParam(1),
        gain: makeAudioParam(0),
        connect: vi.fn((dest: unknown) => dest),
        disconnect: vi.fn(),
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

function stubStatefulSpyAudio(): SpyAudioElement[] {
  const createdAudioElements: SpyAudioElement[] = [];
  const NativeAudio = globalThis.Audio;
  vi.stubGlobal(
    "Audio",
    class SpyAudio extends NativeAudio {
      constructor(src?: string) {
        super(src);
        const self = this as unknown as SpyAudioElement;
        self._paused = true;
        let playHandler: () => Promise<void> = () => Promise.resolve();
        Object.defineProperty(self, "paused", {
          configurable: true,
          get: () => self._paused,
        });
        self.setPlayHandler = (fn: () => Promise<void>) => {
          playHandler = fn;
        };
        self.play = vi.fn(() => {
          self._paused = false;
          return playHandler();
        });
        self.pause = vi.fn(() => {
          self._paused = true;
        });
        self.load = vi.fn();
        createdAudioElements.push(self);
      }
    }
  );
  return createdAudioElements;
}

function makeTrack(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id,
    title: overrides.title ?? `Track ${id}`,
    artist: overrides.artist ?? `Artist ${id}`,
    album: overrides.album ?? "Invariant Suite",
    albumId: overrides.albumId ?? `alb-${id}`,
    durationSecs: overrides.durationSecs ?? 210,
    bpm: overrides.bpm ?? 122,
    genre: overrides.genre ?? "Electronic",
    palette: ["#7c3aed", "#38bdf8", "#0f172a"],
    source: "navidrome",
    streamUrl:
      overrides.streamUrl ?? `https://music.nodemi.nl/rest/stream?id=${id}&s=salt0&t=tok0`,
    ...overrides,
  };
}

function extractStreamId(url: string): string | null {
  try {
    return new URL(url).searchParams.get("id");
  } catch {
    return null;
  }
}

function isDeckAudible(el: SpyAudioElement, gainNode?: MockGainNode): boolean {
  if (el.paused) return false;
  if (el.volume <= 0) return false;
  if (gainNode && gainNode.gain.currentTarget <= 0) return false;
  return true;
}

describe("Dual-Deck & Linear Queue Hard Invariants (v2.7.0-dev-4.11)", () => {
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

  describe("Invariant 1: 10-track rapid skip storm with out-of-order slow play() promises", () => {
    it("ensures at most one deck is audible after every skip, and once settled only the final track plays with zero phantom standby audio", async () => {
      vi.useFakeTimers();
      const mock = createMockAudioContext("running");
      const created = stubStatefulSpyAudio();
      const engine = new DualDeckAudioEngine();
      const [elA, elB, fallbackEl] = created;

      const tracks = Array.from({ length: 10 }, (_, idx) =>
        makeTrack(`storm-${idx + 1}`, {
          bpm: 120 + idx,
          streamUrl: `https://music.nodemi.nl/rest/stream?id=storm-${idx + 1}&s=s${idx}&t=t${idx}`,
        })
      );

      engine.setTransitionMode("auto_mix");
      engine.setSmartSkipEnabled(true);
      await engine.loadAndPlay(tracks[0], true);

      const deckAGain = mock.gains[0];
      const deckBGain = mock.gains[1];
      const gainFor = (el: SpyAudioElement) =>
        el === elA ? deckAGain : el === elB ? deckBGain : undefined;

      // Capture deferred play() resolvers in order of invocation (tracks[1]..tracks[9])
      const pendingResolvers: Array<{ trackId: string; el: SpyAudioElement; resolve: () => void }> =
        [];

      const installDeferredPlay = (el: SpyAudioElement) => {
        el.setPlayHandler(
          () =>
            new Promise<void>((resolve) => {
              pendingResolvers.push({
                trackId: extractStreamId(el.src) ?? el.src,
                el,
                resolve,
              });
            })
        );
      };
      installDeferredPlay(elA);
      installDeferredPlay(elB);

      // Fire 9 rapid skips (tracks[1]..tracks[9]) without awaiting prior play() promises
      const skipPromises: Array<Promise<void>> = [];
      for (let i = 1; i < tracks.length; i++) {
        skipPromises.push(engine.crossfadeToTrack(tracks[i], true));
        await Promise.resolve();

        // After every skip, at most ONE <audio> element may be audible
        const audibleNow = created.filter((el) => isDeckAudible(el, gainFor(el)));
        expect(audibleNow.length).toBeLessThanOrEqual(1);
      }

      expect(pendingResolvers.length).toBeGreaterThanOrEqual(9);

      // Resolve the slow play() promises deliberately out-of-order:
      // middle stale skip -> earliest stale skip -> final winning skip (storm-10) -> remaining stale skips
      const finalIdx = pendingResolvers.findIndex((p) => p.trackId === "storm-10");
      expect(finalIdx).toBeGreaterThanOrEqual(0);

      const resolutionOrder: number[] = [];
      const mid = Math.floor(pendingResolvers.length / 2);
      if (mid !== finalIdx) resolutionOrder.push(mid);
      if (0 !== finalIdx && !resolutionOrder.includes(0)) resolutionOrder.push(0);
      resolutionOrder.push(finalIdx);
      for (let i = pendingResolvers.length - 1; i >= 0; i--) {
        if (!resolutionOrder.includes(i)) resolutionOrder.push(i);
      }

      for (const idx of resolutionOrder) {
        pendingResolvers[idx].resolve();
        await Promise.resolve();
        await Promise.resolve();
      }

      await Promise.allSettled(skipPromises);

      // Advance timers past the capped manual crossfade window so the winning blend completes
      await vi.advanceTimersByTimeAsync(3200);

      // Exactly ONE <audio> element must be unpaused & audible, playing storm-10
      const unpaused = created.filter((el) => !el.paused);
      expect(unpaused).toHaveLength(1);
      expect(unpaused[0].src).toBe(tracks[9].streamUrl);
      expect(isDeckAudible(unpaused[0], gainFor(unpaused[0]))).toBe(true);

      // Every non-active deck (standby + fallback) must be strictly paused & silenced
      for (const el of created) {
        if (el !== unpaused[0]) {
          expect(el.paused).toBe(true);
          expect(el.volume).toBe(0);
          const g = gainFor(el);
          if (g) {
            expect(g.gain.currentTarget).toBe(0);
          }
        }
      }
      if (fallbackEl) {
        expect(fallbackEl.paused).toBe(true);
        expect(fallbackEl.volume).toBe(0);
      }
    });
  });

  describe("Invariant 2: End-of-track AutoMix interrupted mid-blend by manual crossfadeToTrack / loadAndPlay", () => {
    it("pauses and silences the old AutoMix incoming deck when interrupted mid-blend by crossfadeToTrack", async () => {
      vi.useFakeTimers();
      const mock = createMockAudioContext("running");
      const created = stubStatefulSpyAudio();
      const engine = new DualDeckAudioEngine();
      const [elA, elB] = created;

      const trackA = makeTrack("am-a", { bpm: 120, durationSecs: 200 });
      const trackB = makeTrack("am-b", { bpm: 120, durationSecs: 200 });
      const trackC = makeTrack("am-c", { bpm: 124, durationSecs: 210 });

      engine.setTransitionMode("auto_mix");
      engine.setAutoMixDurationSec(7);
      await engine.loadAndPlay(trackA, true);
      engine.preloadNext(trackB);

      const deckAGain = mock.gains[0];
      const deckBGain = mock.gains[1];
      const gainFor = (el: SpyAudioElement) =>
        el === elA ? deckAGain : el === elB ? deckBGain : undefined;

      // Trigger end-of-track AutoMix naturally via timeupdate near track end
      Object.defineProperty(elA, "duration", { configurable: true, value: 200 });
      elA.currentTime = 195;
      elA.dispatchEvent(new Event("timeupdate"));

      expect(engine.getDspSnapshot().isTransitioning).toBe(true);
      expect(elB.src).toBe(trackB.streamUrl);
      expect(elB.play).toHaveBeenCalled();

      // Advance halfway through the 7s AutoMix blend so both decks are actively fading
      await vi.advanceTimersByTimeAsync(1800);
      expect(engine.getDspSnapshot().isTransitioning).toBe(true);

      // Interrupt mid-AutoMix with a manual skip to trackC
      await engine.crossfadeToTrack(trackC, true);

      // Complete the manual crossfade
      await vi.advanceTimersByTimeAsync(3000);

      const unpaused = created.filter((el) => !el.paused);
      expect(unpaused).toHaveLength(1);
      expect(unpaused[0].src).toBe(trackC.streamUrl);

      // Old AutoMix incoming trackB must NOT be playing anywhere
      const standby = created.filter((el) => el !== unpaused[0]);
      for (const el of standby) {
        expect(el.paused).toBe(true);
        expect(el.volume).toBe(0);
        const g = gainFor(el);
        if (g) expect(g.gain.currentTarget).toBe(0);
      }

      // Advance past when the old 7s AutoMix timer would have finished: zero ghost fade-in
      await vi.advanceTimersByTimeAsync(8000);
      const unpausedLater = created.filter((el) => !el.paused);
      expect(unpausedLater).toHaveLength(1);
      expect(unpausedLater[0].src).toBe(trackC.streamUrl);
    });

    it("pauses and silences a slow pending AutoMix incoming deck when interrupted by loadAndPlay", async () => {
      vi.useFakeTimers();
      const mock = createMockAudioContext("running");
      const created = stubStatefulSpyAudio();
      const engine = new DualDeckAudioEngine();
      const [elA, elB] = created;

      const trackA = makeTrack("aml-a", { bpm: 120, durationSecs: 200 });
      const trackB = makeTrack("aml-b", { bpm: 120, durationSecs: 200 });
      const trackC = makeTrack("aml-c", { bpm: 126, durationSecs: 210 });

      engine.setTransitionMode("auto_mix");
      engine.setAutoMixDurationSec(7);
      await engine.loadAndPlay(trackA, true);
      engine.preloadNext(trackB);

      const deckAGain = mock.gains[0];
      const deckBGain = mock.gains[1];

      // Make AutoMix's incoming elB.play() resolve late (after loadAndPlay interrupts it)
      let resolveStaleAutoMixPlay!: () => void;
      elB.setPlayHandler(
        () =>
          new Promise<void>((resolve) => {
            resolveStaleAutoMixPlay = resolve;
          })
      );

      Object.defineProperty(elA, "duration", { configurable: true, value: 200 });
      elA.currentTime = 195;
      elA.dispatchEvent(new Event("timeupdate"));
      expect(engine.getDspSnapshot().isTransitioning).toBe(true);

      // Interrupt with direct loadAndPlay(trackC)
      await engine.loadAndPlay(trackC, true);

      // Now let the stale AutoMix incoming.play() resolve late
      resolveStaleAutoMixPlay();
      await Promise.resolve();
      await Promise.resolve();

      // Advance timers past the old AutoMix fade duration
      await vi.advanceTimersByTimeAsync(8000);

      // Only trackC may be unpaused & audible; elB (old AutoMix incoming) must be paused & silent
      const unpaused = created.filter((el) => !el.paused);
      expect(unpaused).toHaveLength(1);
      expect(unpaused[0].src).toBe(trackC.streamUrl);

      const silentDeck = unpaused[0] === elA ? elB : elA;
      const silentGain = unpaused[0] === elA ? deckBGain : deckAGain;
      expect(silentDeck.paused).toBe(true);
      expect(silentDeck.volume).toBe(0);
      expect(silentGain.gain.currentTarget).toBe(0);
    });
  });

  describe("Invariant 3: 5-track sequential crossfade with deferred preloadNext + rotating Subsonic s/t params", () => {
    it("plays exact stream IDs t1 -> t2 -> t3 -> t4 -> t5 with zero stale outgoing track playback", async () => {
      vi.useFakeTimers();
      createMockAudioContext("running");
      const created = stubStatefulSpyAudio();
      const engine = new DualDeckAudioEngine();

      const makeSubsonic = (id: string, variant: string) =>
        makeTrack(id, {
          bpm: 122,
          durationSecs: 210,
          streamUrl: `https://music.nodemi.nl/rest/stream?id=${id}&s=salt_${id}_${variant}&t=tok_${id}_${variant}&v=1.16.1`,
        });

      const ids = ["t1", "t2", "t3", "t4", "t5"];
      const playedIds: Array<string | null> = [];

      engine.setTransitionMode("auto_mix");
      engine.setSmartSkipEnabled(true);

      // Start on t1
      await engine.loadAndPlay(makeSubsonic("t1", "init"), true);
      {
        const unpaused = created.filter((el) => !el.paused);
        expect(unpaused).toHaveLength(1);
        playedIds.push(extractStreamId(unpaused[0].src));
      }

      // Preload t2 before first crossfade
      engine.preloadNext(makeSubsonic("t2", "preload"));

      for (let i = 1; i < ids.length; i++) {
        const currentId = ids[i];
        const nextId = ids[i + 1];

        // Crossfade to currentId using rotated Subsonic s/t query params
        await engine.crossfadeToTrack(makeSubsonic(currentId, "rotated_skip"), true);
        expect(engine.getDspSnapshot().isTransitioning).toBe(true);

        // Immediately call preloadNext(nextId) WHILE the crossfade is active so it is deferred!
        if (nextId) {
          engine.preloadNext(makeSubsonic(nextId, "deferred_preload"));
        }

        // Complete the crossfade (triggers deferred preloadNext onto the outgoing standby deck)
        await vi.advanceTimersByTimeAsync(2800);
        expect(engine.getDspSnapshot().isTransitioning).toBe(false);

        const unpaused = created.filter((el) => !el.paused);
        expect(unpaused).toHaveLength(1);
        const activeId = extractStreamId(unpaused[0].src);
        expect(activeId).toBe(currentId);
        playedIds.push(activeId);

        // Verify standby deck was properly updated with deferred nextId (never stuck on stale outgoing track)
        if (nextId) {
          const standby = created.find((el) => el !== unpaused[0] && el.src.includes("stream?"));
          expect(standby).toBeDefined();
          expect(standby!.paused).toBe(true);
          expect(extractStreamId(standby!.src)).toBe(nextId);
        }
      }

      expect(playedIds).toEqual(["t1", "t2", "t3", "t4", "t5"]);
    });
  });

  describe("Invariant 4: Full linear Shuffle & Play Next lifecycle on useEmifyStore", () => {
    beforeEach(() => {
      localStorage.clear();
      resetSessionFeedback();
    });

    it("maintains 100% linear queueIndex + 1 progression, immediate playNext, and immutable queue[0..queueIndex] across shuffle & early skip", async () => {
      vi.useFakeTimers();

      // Stub singleton audioEngine playback methods so store actions are deterministic
      vi.spyOn(audioEngine, "loadAndPlay").mockResolvedValue(undefined);
      vi.spyOn(audioEngine, "crossfadeToTrack").mockResolvedValue(undefined);
      vi.spyOn(audioEngine, "preloadNext").mockImplementation(() => {});
      vi.spyOn(audioEngine, "pause").mockImplementation(() => {});

      const genres = ["Electronic", "Synthwave", "Indie", "House", "Ambient"];
      const library: Track[] = Array.from({ length: 14 }, (_, idx) =>
        makeTrack(`lib-${idx + 1}`, {
          title: `Song ${idx + 1}`,
          artist: `Artist ${(idx % 7) + 1}`,
          genre: genres[idx % genres.length],
          bpm: 95 + idx * 3,
          durationSecs: 210,
        })
      );
      const urgentTrack = makeTrack("urgent-play-next", {
        title: "Urgent Play Next",
        artist: "Priority Artist",
        genre: "Synthwave",
        bpm: 128,
        durationSecs: 205,
      });

      useEmifyStore.setState({
        sessionStatus: "authenticated",
        tracks: library,
        relatedTracks: [],
        artists: [],
        queue: [],
        queueIndex: 0,
        currentTrack: null,
        shuffle: false,
        shuffleMode: "off",
        shuffleOrder: [],
        shuffleCursor: 0,
        unshuffledQueue: null,
        repeatMode: "off",
        infiniteQueue: false,
        jamSession: null,
        dynamicSkipEnabled: false,
        smartSkipEnabled: false,
        currentTime: 0,
        duration: 210,
      });

      // 1. playShuffled
      useEmifyStore.getState().playShuffled(library, "smart");
      let st = useEmifyStore.getState();
      expect(st.queueIndex).toBe(0);
      expect(st.queue).toHaveLength(library.length);
      expect(st.currentTrack?.id).toBe(st.queue[0].id);
      expect(st.shuffleMode).toBe("smart");
      expect(st.shuffle).toBe(true);

      // 2. nextTrack x 4 — strictly linear queueIndex + 1 progression
      for (let step = 1; step <= 4; step++) {
        const beforeQueue = useEmifyStore.getState().queue;
        const expectedNextId = beforeQueue[step].id;
        // Simulate normal listen progress so these 4 skips aren't treated as early skips
        useEmifyStore.setState({ currentTime: 90, duration: 210 });
        useEmifyStore.getState().nextTrack();

        st = useEmifyStore.getState();
        expect(st.queueIndex).toBe(step);
        expect(st.currentTrack?.id).toBe(expectedNextId);
        expect(st.queue[step].id).toBe(expectedNextId);
      }

      const historyBeforePlayNext = useEmifyStore
        .getState()
        .queue.slice(0, 5)
        .map((t) => t.id);
      expect(historyBeforePlayNext).toHaveLength(5);

      // 3. playNext(urgentTrack) — inserts strictly at queueIndex + 1 without altering 0..queueIndex
      useEmifyStore.getState().playNext(urgentTrack);
      st = useEmifyStore.getState();
      expect(st.queueIndex).toBe(4);
      expect(st.queue[5].id).toBe(urgentTrack.id);
      expect(st.queue.slice(0, 5).map((t) => t.id)).toEqual(historyBeforePlayNext);

      // 4. nextTrack — plays urgentTrack immediately next at queueIndex = 5
      useEmifyStore.setState({ currentTime: 95, duration: 210 });
      useEmifyStore.getState().nextTrack();
      st = useEmifyStore.getState();
      expect(st.queueIndex).toBe(5);
      expect(st.currentTrack?.id).toBe(urgentTrack.id);
      expect(st.queue[5].id).toBe(urgentTrack.id);

      const lockedHistory = st.queue.slice(0, 6).map((t) => t.id);
      const lockedHistorySet = new Set(lockedHistory);
      expect(lockedHistory).toEqual([...historyBeforePlayNext, urgentTrack.id]);

      // 5. shuffleUpcomingOnce — must NEVER modify 0..5 or shuffle any played track back into 6..
      useEmifyStore.getState().shuffleUpcomingOnce();
      st = useEmifyStore.getState();
      expect(st.queueIndex).toBe(5);
      expect(st.currentTrack?.id).toBe(urgentTrack.id);
      expect(st.queue.slice(0, 6).map((t) => t.id)).toEqual(lockedHistory);
      for (const upcoming of st.queue.slice(6)) {
        expect(lockedHistorySet.has(upcoming.id)).toBe(false);
      }

      // 6. setShuffleMode("smart") — must NEVER modify 0..5 or shuffle any played track back into 6..
      useEmifyStore.getState().setShuffleMode("smart");
      st = useEmifyStore.getState();
      expect(st.queueIndex).toBe(5);
      expect(st.currentTrack?.id).toBe(urgentTrack.id);
      expect(st.shuffleMode).toBe("smart");
      expect(st.queue.slice(0, 6).map((t) => t.id)).toEqual(lockedHistory);
      for (const upcoming of st.queue.slice(6)) {
        expect(lockedHistorySet.has(upcoming.id)).toBe(false);
      }

      // 7. Early skip (8s into a 210s track -> triggers debounced Smart Shuffle rerank)
      const expectedAfterEarlySkipId = st.queue[6].id;
      useEmifyStore.setState({ currentTime: 8, duration: 210 });
      useEmifyStore.getState().nextTrack();

      st = useEmifyStore.getState();
      expect(st.queueIndex).toBe(6);
      expect(st.currentTrack?.id).toBe(expectedAfterEarlySkipId);

      const lockedHistoryAfterEarlySkip = st.queue.slice(0, 7).map((t) => t.id);
      const lockedHistoryAfterEarlySkipSet = new Set(lockedHistoryAfterEarlySkip);

      // Flush debounced auto-queue / Smart Shuffle rerank timer
      await vi.advanceTimersByTimeAsync(2000);

      st = useEmifyStore.getState();
      expect(st.queueIndex).toBe(6);
      expect(st.currentTrack?.id).toBe(expectedAfterEarlySkipId);
      expect(st.queue.slice(0, 7).map((t) => t.id)).toEqual(lockedHistoryAfterEarlySkip);
      for (const upcoming of st.queue.slice(7)) {
        expect(lockedHistoryAfterEarlySkipSet.has(upcoming.id)).toBe(false);
      }

      // Confirm prevTrack steps linearly back to queueIndex - 1 (urgentTrack)
      useEmifyStore.setState({ currentTime: 1, duration: 210 });
      useEmifyStore.getState().prevTrack();
      st = useEmifyStore.getState();
      expect(st.queueIndex).toBe(5);
      expect(st.currentTrack?.id).toBe(urgentTrack.id);
    });
  });
});
