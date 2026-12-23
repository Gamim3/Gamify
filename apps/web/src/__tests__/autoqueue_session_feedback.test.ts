import { createElement } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";
import { UpNextQueueList } from "../components/UpNextQueueList";
import { resetSkipMemoryState } from "../lib/skipMemoryStore";
import {
  applyEnergyCurvePreset,
  AUTO_QUEUE_FROZEN_BUFFER,
  AUTO_QUEUE_RERANK_WINDOW,
  clearDontRecommend,
  COMPLETION_BOOST_CAP,
  COMPLETION_BPM_CLUSTER_BOOST,
  COMPLETION_GENRE_BOOST,
  COMPLETION_MOOD_BOOST,
  computeEnergyCurveScore,
  computeSessionFeedbackAdjustment,
  EARLY_SKIP_MIN_SECONDS,
  ENERGY_CURVE_STORAGE_KEY,
  estimateTrackEnergy,
  evaluateEnergyCurveAtDepth,
  getAutoQueuePipelineTrace,
  getEnergyCurveProfile,
  getEnergyCurveTargetForDepth,
  getSessionFeedbackState,
  getTrackEra,
  isDontRecommendArtist,
  isDontRecommendTrack,
  isEarlySkip,
  isTrackCompleted,
  loadDontRecommend,
  loadDontRecommendEntries,
  loadEnergyCurveProfile,
  mergeDontRecommendEntries,
  recordCompletionFeedback,
  recordEarlySkipFeedback,
  rerankAutoQueueTail,
  resetEnergyCurveProfile,
  resetSessionFeedback,
  scoreSmartQueueCandidate,
  setEnergyCurveLoopMode,
  setEnergyCurveProfile,
  SKIP_ARTIST_PENALTY,
  SKIP_BPM_CLUSTER_PENALTY,
  SKIP_ENERGY_BAND_PENALTY,
  SKIP_ERA_PENALTY,
  SKIP_GENRE_PENALTY,
  SKIP_KEY_PENALTY,
  SKIP_LANGUAGE_PENALTY,
  SKIP_MOOD_PENALTY,
  syncDontRecommendWithCompanion,
  toggleDontRecommendArtist,
  toggleDontRecommendTrack,
  type DontRecommendEntry,
} from "../lib/smartQueueEngine";
import {
  buildFlowQueueBatch,
  buildServerNativeBatch,
  buildSmartShuffleOrder,
  computeAdaptiveArtistCooldown,
  computeDualAnchorSimilarity,
  FLOW_ANCHOR_MODE_STORAGE_KEY,
  getFlowSessionSeed,
  loadFlowAnchorMode,
  loadQueueEngineMode,
  QUEUE_ENGINE_CHANGED_EVENT,
  QUEUE_ENGINE_MODE_STORAGE_KEY,
  rerankFlowQueueTail,
  rerankSmartShuffleOrder,
  saveFlowAnchorMode,
  saveQueueEngineMode,
  setFlowSessionSeed,
} from "../lib/smartQueueFlowEngine";
import { clearPlayHistory, recordPlayEvent } from "../lib/playHistory";
import { inferCamelotKey } from "../lib/deepMixEngine";
import { INFINITE_QUEUE_STORAGE_KEY, loadSavedInfiniteQueue } from "../store/slices/playbackSlice";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";

function makeTrack(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id,
    title: `Track ${id}`,
    artist: `Artist ${id}`,
    album: `Album ${id}`,
    durationSecs: 200,
    genre: "Pop",
    mood: "Focus",
    bpm: 110,
    plays: 2,
    palette: ["#111", "#222", "#333"],
    source: "navidrome",
    streamUrl: `https://music.example/stream/${id}`,
    coverArtUrl: `https://music.example/cover/${id}.jpg`,
    ...overrides,
  };
}

describe("Wave 1 P0-1: Vibe & Energy Curve Auto-DJ + Live Session Feedback Loop", () => {
  beforeEach(() => {
    localStorage.clear();
    clearDontRecommend();
    resetSessionFeedback();
    resetEnergyCurveProfile();
    useEmifyStore.setState(useEmifyStore.getInitialState(), true);
  });

  afterEach(() => {
    clearDontRecommend();
    resetSessionFeedback();
    resetSkipMemoryState();
    resetEnergyCurveProfile();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("detects early skips (<20% played AND <30s elapsed) and completions (>=80%)", () => {
    // 200s track: 20% = 40s, capped at 30s -> 29s is early, 30s is not
    expect(isEarlySkip(10, 200)).toBe(true);
    expect(isEarlySkip(29, 200)).toBe(true);
    expect(isEarlySkip(30, 200)).toBe(false);
    expect(isEarlySkip(45, 200)).toBe(false);

    // 100s track: 20% = 20s (<30s) -> 19s is early, 20s is not
    expect(isEarlySkip(19, 100)).toBe(true);
    expect(isEarlySkip(20, 100)).toBe(false);

    // Live radio / invalid durations are ignored
    expect(isEarlySkip(5, 0)).toBe(false);
    expect(isEarlySkip(-1, 200)).toBe(false);

    // Completion threshold >= 80%
    expect(isTrackCompleted(159, 200)).toBe(false);
    expect(isTrackCompleted(160, 200)).toBe(true);
    expect(isTrackCompleted(200, 200)).toBe(true);
    expect(isTrackCompleted(50, 0)).toBe(false);
  });

  it("down-weights skipped artist (-28), energy band (-18), and BPM cluster (-12)", () => {
    const skipped = makeTrack("s1", {
      artist: "SkipArtist",
      genre: "EDM",
      mood: "Workout",
      bpm: 132,
      durationSecs: 210,
      ...( { musicalKey: "8A" } as Partial<Track> ),
    });
    const sameArtistOnly = makeTrack("c-artist", {
      artist: "SkipArtist",
      genre: "Ambient",
      mood: "Relax",
      bpm: 78,
      ...( { musicalKey: "2B" } as Partial<Track> ),
    });
    const sameEnergyOnly = makeTrack("c-energy", {
      artist: "OtherArtistA",
      genre: "Metal",
      mood: "Energize",
      replayGainTrackDb: -10,
      bpm: 82,
      ...( { musicalKey: "3B" } as Partial<Track> ),
    });
    const sameBpmOnly = makeTrack("c-bpm", {
      artist: "OtherArtistB",
      genre: "Ambient",
      mood: "Relax",
      bpm: 130,
      ...( { musicalKey: "4B" } as Partial<Track> ),
    });
    const unrelated = makeTrack("c-none", {
      artist: "FreshArtist",
      genre: "Ambient",
      mood: "Relax",
      bpm: 78,
      ...( { musicalKey: "5B" } as Partial<Track> ),
    });

    const baselineSeed = makeTrack("seed", { artist: "SeedArtist", mood: "Focus", bpm: 105 });
    const baseScoreSkippedArtist = scoreSmartQueueCandidate(
      baselineSeed,
      sameArtistOnly,
      "balanced",
      new Set(),
      new Map(),
      0
    );

    const recorded = recordEarlySkipFeedback(skipped, 12, skipped.durationSecs);
    expect(recorded).toBe(true);

    const state = getSessionFeedbackState();
    expect(state.earlySkipCount).toBe(1);
    expect(state.skippedArtists["skipartist"]).toBe(1);
    expect(state.lastSkippedArtist).toBe("SkipArtist");

    // Verify exact individual penalty weights
    expect(computeSessionFeedbackAdjustment(sameArtistOnly)).toBe(-SKIP_ARTIST_PENALTY);
    expect(computeSessionFeedbackAdjustment(sameEnergyOnly)).toBe(-SKIP_ENERGY_BAND_PENALTY);
    expect(computeSessionFeedbackAdjustment(sameBpmOnly)).toBe(-SKIP_BPM_CLUSTER_PENALTY);
    expect(computeSessionFeedbackAdjustment(skipped)).toBe(
      -(
        SKIP_ARTIST_PENALTY +
        SKIP_ENERGY_BAND_PENALTY +
        SKIP_BPM_CLUSTER_PENALTY +
        SKIP_GENRE_PENALTY +
        SKIP_MOOD_PENALTY +
        SKIP_KEY_PENALTY
      )
    );
    expect(computeSessionFeedbackAdjustment(unrelated)).toBe(0);

    // Verify live integration inside scoreSmartQueueCandidate
    const penalizedScore = scoreSmartQueueCandidate(
      baselineSeed,
      sameArtistOnly,
      "balanced",
      new Set(),
      new Map(),
      0
    );
    expect(penalizedScore).toBe(baseScoreSkippedArtist - SKIP_ARTIST_PENALTY);
  });

  it("softly boosts matching moods (+14) and BPM cluster (+10) on completion or replay", () => {
    const loved = makeTrack("l1", {
      artist: "LovedArtist",
      mood: "Energize",
      bpm: 122,
      durationSecs: 200,
    });
    // First skip, then complete -> clears artist skip penalty and applies boost
    recordEarlySkipFeedback(loved, 5, 200);
    expect(getSessionFeedbackState().skippedArtists["lovedartist"]).toBe(1);

    const nonComplete = recordCompletionFeedback(loved, 100, 200);
    expect(nonComplete).toBe(false);

    const completed = recordCompletionFeedback(loved, 170, 200);
    expect(completed).toBe(true);

    const matchMoodOnly = makeTrack("m1", { artist: "Other1", genre: "Jazz", mood: "Energize", bpm: 84 });
    const matchBpmOnly = makeTrack("b1", { artist: "Other2", genre: "Classical", mood: "Relax", bpm: 120 });
    const matchBoth = makeTrack("mb", { artist: "Other3", genre: "Jazz", mood: "Energize", bpm: 121 });

    // Artist penalty was cleared by completion
    expect(getSessionFeedbackState().skippedArtists["lovedartist"]).toBeUndefined();

    // Note: loved's energy band & BPM cluster still reflect earlier skip, so test clean boost state too
    resetSessionFeedback();
    recordCompletionFeedback(loved, 15, 200, { isReplay: true });
    expect(getSessionFeedbackState().replayCount).toBe(1);
    expect(getSessionFeedbackState().completionCount).toBe(1);
    expect(computeSessionFeedbackAdjustment(matchMoodOnly)).toBe(COMPLETION_MOOD_BOOST);
    expect(computeSessionFeedbackAdjustment(matchBpmOnly)).toBe(COMPLETION_BPM_CLUSTER_BOOST);
    expect(computeSessionFeedbackAdjustment(matchBoth)).toBe(
      Math.min(COMPLETION_BOOST_CAP, COMPLETION_MOOD_BOOST + COMPLETION_BPM_CLUSTER_BOOST)
    );
    expect(computeSessionFeedbackAdjustment(matchBoth)).toBeLessThanOrEqual(COMPLETION_BOOST_CAP);
  });

  it("ignores <2.0s browse-skips and records penalties only when >=2.0s and <20%", () => {
    const track = makeTrack("browse-1", {
      artist: "BrowseArtist",
      genre: "EDM",
      mood: "Workout",
      bpm: 132,
      durationSecs: 200,
    });

    expect(EARLY_SKIP_MIN_SECONDS).toBe(2.0);
    // Rapid hunting under 2.0s must NOT record any penalty
    expect(isEarlySkip(0.4, 200)).toBe(false);
    expect(isEarlySkip(1.99, 200)).toBe(false);
    expect(recordEarlySkipFeedback(track, 0.5, 200)).toBe(false);
    expect(recordEarlySkipFeedback(track, 1.9, 200)).toBe(false);
    expect(getSessionFeedbackState().earlySkipCount).toBe(0);
    expect(computeSessionFeedbackAdjustment(track)).toBe(0);

    // At >=2.0s and <20% (<30s), early skip IS recorded
    expect(isEarlySkip(2.0, 200)).toBe(true);
    expect(recordEarlySkipFeedback(track, 2.0, 200)).toBe(true);
    expect(getSessionFeedbackState().earlySkipCount).toBe(1);
    expect(getSessionFeedbackState().skippedArtists["browseartist"]).toBe(1);
  });

  it("tracks rolling 4-track decaying completion boost capped at +12 and defers BPM boost for non-flat Energy Curves", () => {
    const c1 = makeTrack("c1", { genre: "Genre1", mood: "Focus", bpm: 90, durationSecs: 200 });
    const c2 = makeTrack("c2", { genre: "Genre2", mood: "Relax", bpm: 100, durationSecs: 200 });
    const c3 = makeTrack("c3", { genre: "Genre3", mood: "Workout", bpm: 110, durationSecs: 200 });
    const c4 = makeTrack("c4", { genre: "Genre4", mood: "Energize", bpm: 120, durationSecs: 200 });
    const c5 = makeTrack("c5", { genre: "Genre5", mood: "Late Night", bpm: 130, durationSecs: 200 });

    recordCompletionFeedback(c1, 180, 200);
    recordCompletionFeedback(c2, 180, 200);
    recordCompletionFeedback(c3, 180, 200);
    recordCompletionFeedback(c4, 180, 200);

    // Rolling window holds last 4 completions (newest first: c4, c3, c2, c1)
    expect(getSessionFeedbackState().recentCompletions).toHaveLength(4);

    // Verify exponential decay weights (1.0, 0.7, 0.45, 0.25)
    const cand4 = makeTrack("cand4", { genre: "Ambient", mood: "Energize", bpm: 70 });
    const cand3 = makeTrack("cand3", { genre: "Ambient", mood: "Workout", bpm: 70 });
    const cand2 = makeTrack("cand2", { genre: "Ambient", mood: "Relax", bpm: 70 });
    const cand1 = makeTrack("cand1", { genre: "Ambient", mood: "Focus", bpm: 70 });

    const b4 = computeSessionFeedbackAdjustment(cand4);
    const b3 = computeSessionFeedbackAdjustment(cand3);
    const b2 = computeSessionFeedbackAdjustment(cand2);
    const b1 = computeSessionFeedbackAdjustment(cand1);
    expect(b4).toBeGreaterThan(b3);
    expect(b3).toBeGreaterThan(b2);
    expect(b2).toBeGreaterThan(b1);
    expect(b1).toBeGreaterThan(0);

    // 5th completion evicts oldest (c1) from rolling 4-track window
    recordCompletionFeedback(c5, 180, 200);
    expect(getSessionFeedbackState().recentCompletions).toHaveLength(4);
    expect(computeSessionFeedbackAdjustment(cand1)).toBe(0);

    // Repeated same-mood + same-BPM completions remain strictly capped at +12
    resetSessionFeedback();
    for (let i = 0; i < 4; i++) {
      recordCompletionFeedback(c4, 180, 200);
    }
    const exactMatch = makeTrack("exact", { mood: "Energize", bpm: 120 });
    expect(computeSessionFeedbackAdjustment(exactMatch)).toBe(COMPLETION_BOOST_CAP);

    // Non-flat EnergyCurve or discover/deep_cuts halves previous-track BPM boost
    resetSessionFeedback();
    recordCompletionFeedback(c4, 180, 200);
    const bpmOnly = makeTrack("bpm-only", { genre: "Ambient", mood: "Late Night", bpm: 120 });
    const flatBpmBoost = computeSessionFeedbackAdjustment(bpmOnly, undefined, {
      energyCurve: getEnergyCurveProfile(),
      mode: "balanced",
    });
    const buildUp = applyEnergyCurvePreset("build_up");
    const curveBpmBoost = computeSessionFeedbackAdjustment(bpmOnly, undefined, {
      energyCurve: buildUp,
      mode: "balanced",
    });
    const discoverBpmBoost = computeSessionFeedbackAdjustment(bpmOnly, undefined, {
      energyCurve: { presetId: "flat", points: [55, 55, 55, 55], cycleLength: 16 },
      mode: "discover",
    });
    expect(flatBpmBoost).toBe(COMPLETION_BPM_CLUSTER_BOOST);
    expect(curveBpmBoost).toBe(Math.round(COMPLETION_BPM_CLUSTER_BOOST * 0.5));
    expect(discoverBpmBoost).toBe(Math.round(COMPLETION_BPM_CLUSTER_BOOST * 0.5));
  });

  it("freezes Next-3 buffer (queueIndex + 1..3) and caps movable re-rank slice to 24 tracks", () => {
    expect(AUTO_QUEUE_FROZEN_BUFFER).toBe(3);
    expect(AUTO_QUEUE_RERANK_WINDOW).toBe(24);

    const current = makeTrack("now", { artist: "NowArtist", genre: "Pop", mood: "Focus", bpm: 112 });
    const f1 = makeTrack("f1", { artist: "SkipMe", genre: "EDM", mood: "Workout", bpm: 134 });
    const f2 = makeTrack("f2", { artist: "SkipMe", genre: "EDM", mood: "Workout", bpm: 134 });
    const f3 = makeTrack("f3", { artist: "SkipMe", genre: "EDM", mood: "Workout", bpm: 134 });
    const badMovable = makeTrack("m-bad", { artist: "SkipMe", genre: "EDM", mood: "Workout", bpm: 134 });
    const goodMovable = makeTrack("m-good", { artist: "GoodArtist", genre: "Pop", mood: "Focus", bpm: 110 });

    // Fill out > 24 movable tracks to verify tracks beyond queueIndex + 27 remain untouched
    const fillers = Array.from({ length: 24 }, (_, idx) =>
      makeTrack(`filler-${idx}`, { artist: `FillerArtist-${idx}`, genre: "Pop", mood: "Focus", bpm: 112 })
    );
    const beyondWindow = makeTrack("beyond-28", {
      artist: "BeyondArtist",
      genre: "Pop",
      mood: "Focus",
      bpm: 112,
    });

    recordEarlySkipFeedback(f1, 6, 210);

    const queue = [current, f1, f2, f3, badMovable, ...fillers.slice(0, 22), goodMovable, beyondWindow];
    const reRanked = rerankAutoQueueTail(queue, 0);

    // Current + Next-3 buffer (indices 0, 1, 2, 3) are NEVER mutated/reordered
    expect(reRanked[0].id).toBe("now");
    expect(reRanked[1].id).toBe("f1");
    expect(reRanked[2].id).toBe("f2");
    expect(reRanked[3].id).toBe("f3");

    // Re-ranking starts at index 4: badMovable is pushed back behind non-skipped tracks
    expect(reRanked[4].id).not.toBe("m-bad");

    // Track beyond the 24-track movable window (index 28) remains untouched at index 28
    expect(reRanked[28].id).toBe("beyond-28");
  });

  it("immediately re-ranks auto-queued tail when frozenBufferCount=0 without moving current or manual tracks", () => {
    const current = makeTrack("now", { artist: "NowArtist", genre: "Pop", mood: "Focus", bpm: 112 });
    const badAuto1 = makeTrack("bad1", { artist: "SkipMe", genre: "EDM", mood: "Workout", bpm: 134 });
    const manualPinned = makeTrack("manual-1", {
      artist: "SkipMe",
      genre: "EDM",
      mood: "Workout",
      bpm: 134,
    });
    const badAuto2 = makeTrack("bad2", { artist: "SkipMe", genre: "EDM", mood: "Workout", bpm: 132 });
    const goodAuto = makeTrack("good1", { artist: "GoodArtist", genre: "Pop", mood: "Focus", bpm: 110 });

    recordEarlySkipFeedback(badAuto1, 6, 210);

    const queue = [current, badAuto1, manualPinned, badAuto2, goodAuto];
    const reRanked = rerankAutoQueueTail(queue, 0, {
      manualTrackIds: new Set(["manual-1"]),
      frozenBufferCount: 0,
    });

    // Current track stays untouched at index 0
    expect(reRanked[0].id).toBe("now");
    // Manually queued track stays pinned at exact tail slot (index 2)
    expect(reRanked[2].id).toBe("manual-1");
    // Good non-skipped auto track jumps to the front of the tail ahead of badAuto1/badAuto2
    expect(reRanked[1].id).toBe("good1");
  });

  it("supports 4-point EnergyCurveProfile presets, persistence, and depth-based BPM/energy scoring", () => {
    // Default Flat is persisted/loaded cleanly and neutral (0 delta)
    expect(getEnergyCurveProfile().presetId).toBe("flat");
    const neutralTrack = makeTrack("t-neutral", { genre: "Rock", mood: "Energize", bpm: 140 });
    expect(computeEnergyCurveScore(neutralTrack, getEnergyCurveProfile(), 5)).toBe(0);

    // Apply Peak & Cool preset -> persists to localStorage
    const peakCool = applyEnergyCurvePreset("peak_cool");
    expect(peakCool.presetId).toBe("peak_cool");
    expect(peakCool.points).toEqual([38, 90, 68, 30]);
    expect(localStorage.getItem(ENERGY_CURVE_STORAGE_KEY)).toBeTruthy();
    expect(loadEnergyCurveProfile().presetId).toBe("peak_cool");

    // Verify curve interpolation from Warm-Up -> Peak -> Cooldown
    const warmUp = evaluateEnergyCurveAtDepth(peakCool, 0);
    const peak = evaluateEnergyCurveAtDepth(peakCool, 5);
    const cooldown = evaluateEnergyCurveAtDepth(peakCool, 15);
    expect(peak.targetEnergy).toBeGreaterThan(warmUp.targetEnergy);
    expect(peak.targetBpm).toBeGreaterThan(warmUp.targetBpm);
    expect(cooldown.targetEnergy).toBeLessThan(peak.targetEnergy);
    expect(cooldown.targetBpm).toBeLessThan(peak.targetBpm);

    const highEnergy = makeTrack("hi", { genre: "EDM", mood: "Workout", bpm: 142 });
    const chillTrack = makeTrack("lo", { genre: "Ambient", mood: "Relax", bpm: 84 });
    expect(estimateTrackEnergy(highEnergy)).toBeGreaterThan(estimateTrackEnergy(chillTrack));

    // At peak depth, high-energy track strongly outscores chill track; at cooldown, reversed!
    expect(computeEnergyCurveScore(highEnergy, peakCool, 5)).toBeGreaterThan(
      computeEnergyCurveScore(chillTrack, peakCool, 5)
    );
    expect(computeEnergyCurveScore(chillTrack, peakCool, 15)).toBeGreaterThan(
      computeEnergyCurveScore(highEnergy, peakCool, 15)
    );

    // Build Up escalates monotonically; Late Night eases down monotonically
    const buildUp = applyEnergyCurvePreset("build_up");
    expect(evaluateEnergyCurveAtDepth(buildUp, 15).targetEnergy).toBeGreaterThan(
      evaluateEnergyCurveAtDepth(buildUp, 0).targetEnergy
    );
    const lateNight = applyEnergyCurvePreset("late_night");
    expect(evaluateEnergyCurveAtDepth(lateNight, 15).targetEnergy).toBeLessThan(
      evaluateEnergyCurveAtDepth(lateNight, 0).targetEnergy
    );

    // Custom values clamp cleanly to 0..100
    const custom = setEnergyCurveProfile({ points: [-20, 120, 50, 70] });
    expect(custom.presetId).toBe("custom");
    expect(custom.points).toEqual([0, 100, 50, 70]);
  });

  it("defaults Always-On Autoplay on and wires live skip/completion feedback in playbackSlice", () => {
    localStorage.removeItem(INFINITE_QUEUE_STORAGE_KEY);
    expect(loadSavedInfiniteQueue()).toBe(true);
    expect(useEmifyStore.getState().infiniteQueue).toBe(true);

    const seed = makeTrack("p-seed", { artist: "Seed", genre: "Pop", mood: "Focus", bpm: 112 });
    const autoBad1 = makeTrack("p-bad1", { artist: "Annoying", genre: "EDM", mood: "Workout", bpm: 136 });
    const autoBad2 = makeTrack("p-bad2", { artist: "Annoying", genre: "EDM", mood: "Workout", bpm: 138 });
    const autoGood = makeTrack("p-good", { artist: "ChillOne", genre: "Pop", mood: "Focus", bpm: 110 });
    const manualTrack = makeTrack("p-manual", {
      artist: "ManualPick",
      genre: "EDM",
      mood: "Workout",
      bpm: 136,
    });

    useEmifyStore.getState().enterDemoMode();
    useEmifyStore.setState({
      tracks: [seed, autoBad1, autoBad2, autoGood, manualTrack],
      queue: [seed],
      queueIndex: 0,
      currentTrack: seed,
      relatedTracks: [],
      infiniteQueue: true,
      repeatMode: "off",
      shuffle: false,
      smartSkipEnabled: false,
      dynamicSkipEnabled: false,
      currentTime: 0,
      duration: seed.durationSecs,
    });

    // Generate auto-queued tail via ensureInfiniteQueueAhead
    useEmifyStore.getState().ensureInfiniteQueueAhead();
    // Insert a manual track via playNext (must remain pinned even when tail re-ranks)
    useEmifyStore.getState().playNext(manualTrack);
    expect(useEmifyStore.getState().queue[1].id).toBe("p-manual");

    // Skipping while paused must NOT trigger a skip penalty
    useEmifyStore.setState({ isPlaying: false, currentTime: 8, duration: 200 });
    useEmifyStore.getState().nextTrack(false);
    expect(getSessionFeedbackState().earlySkipCount).toBe(0);

    // Record early skip on an actively playing track
    useEmifyStore.setState({ isPlaying: true, currentTime: 8, duration: 200 });
    useEmifyStore.getState().nextTrack(false);
    expect(getSessionFeedbackState().earlySkipCount).toBe(1);
    // Manual playNext track stays pinned at slot 1 right after seed
    expect(useEmifyStore.getState().queue[1].id).toBe("p-manual");

    // Natural track end records completion
    useEmifyStore.getState().nextTrack(true);
    expect(getSessionFeedbackState().completionCount).toBeGreaterThanOrEqual(1);

    // Explicit replay records replay count
    const active = useEmifyStore.getState().currentTrack!;
    useEmifyStore.setState({ currentTime: 25, duration: active.durationSecs });
    useEmifyStore.getState().playTrack(active);
    expect(getSessionFeedbackState().replayCount).toBeGreaterThanOrEqual(1);

    // Reset clears session feedback
    useEmifyStore.getState().resetAutoQueueSessionFeedback();
    expect(getSessionFeedbackState().earlySkipCount).toBe(0);
    expect(getSessionFeedbackState().completionCount).toBe(0);
  });

  it("debounces tail re-rank by 400ms and clears stuck AutoMix transition state on rapid skip", () => {
    vi.useFakeTimers();

    const t0 = makeTrack("rs-0", { artist: "A0", genre: "EDM", mood: "Workout", bpm: 134 });
    const t1 = makeTrack("rs-1", { artist: "A1" });
    const t2 = makeTrack("rs-2", { artist: "A2" });
    const t3 = makeTrack("rs-3", { artist: "A3" });
    const t4 = makeTrack("rs-4", { artist: "A4" });
    const t5 = makeTrack("rs-5", { artist: "A0", genre: "EDM", mood: "Workout", bpm: 134 });
    const t6 = makeTrack("rs-6", { artist: "GoodArtist", genre: "Pop", mood: "Focus", bpm: 110 });

    useEmifyStore.getState().enterDemoMode();
    useEmifyStore.setState({
      tracks: [t0, t1, t2, t3, t4, t5, t6],
      queue: [t0, t1, t2, t3, t4, t5, t6],
      queueIndex: 0,
      currentTrack: t0,
      isPlaying: true,
      isTransitioning: true,
      autoMixStatus: {
        outgoingBpm: 134,
        incomingBpm: 110,
        stretchRatio: 1.02,
        progressPct: 45,
        eqSweep: true,
        compatibilityScore: 86,
      },
      infiniteQueue: true,
      repeatMode: "off",
      shuffle: false,
      smartSkipEnabled: true,
      multiSkipMixEnabled: true,
      currentTime: 6,
      duration: 200,
    });

    // Trigger rapid skip while AutoMix is blending
    useEmifyStore.getState().nextTrack(false);

    // Stuck AutoMix state is cleared immediately
    expect(useEmifyStore.getState().isTransitioning).toBe(false);
    expect(useEmifyStore.getState().autoMixStatus).toBeNull();
    expect(useEmifyStore.getState().queueIndex).toBe(1);

    // Advance 400ms for debounce settle without errors
    vi.advanceTimersByTime(450);
    expect(useEmifyStore.getState().isTransitioning).toBe(false);
  });

  it("pruneQueueByDontRecommend removes matching track or artist and advances if currently playing", () => {
    const t0 = makeTrack("pr-0", { artist: "Alpha" });
    const t1 = makeTrack("pr-1", { artist: "Beta" });
    const t2 = makeTrack("pr-2", { artist: "Alpha" });
    const t3 = makeTrack("pr-3", { artist: "Gamma" });

    useEmifyStore.getState().enterDemoMode();
    useEmifyStore.setState({
      queue: [t0, t1, t2, t3],
      queueIndex: 1,
      currentTrack: t1,
      isPlaying: false,
      repeatMode: "off",
      shuffle: false,
    });

    // Pruning a single upcoming track keeps currentTrack and adjusts queueIndex cleanly
    const removedSingle = useEmifyStore.getState().pruneQueueByDontRecommend({ trackId: "pr-3" });
    expect(removedSingle).toBe(1);
    expect(useEmifyStore.getState().queue.map((t) => t.id)).toEqual(["pr-0", "pr-1", "pr-2"]);
    expect(useEmifyStore.getState().queueIndex).toBe(1);
    expect(useEmifyStore.getState().currentTrack?.id).toBe("pr-1");

    // Pruning all tracks by an artist ("Alpha", case-insensitive) updates queueIndex accurately
    const removedArtist = useEmifyStore.getState().pruneQueueByDontRecommend({ artistName: "  alpha " });
    expect(removedArtist).toBe(2);
    expect(useEmifyStore.getState().queue.map((t) => t.id)).toEqual(["pr-1"]);
    expect(useEmifyStore.getState().queueIndex).toBe(0);
    expect(useEmifyStore.getState().currentTrack?.id).toBe("pr-1");

    // Pruning the currently playing track when another track remains smoothly advances to next
    useEmifyStore.setState({
      queue: [t1, t3],
      queueIndex: 0,
      currentTrack: t1,
      isPlaying: false,
    });
    expect(useEmifyStore.getState().pruneQueueByDontRecommend({ trackId: "pr-1" })).toBe(1);
    expect(useEmifyStore.getState().queue.map((t) => t.id)).toEqual(["pr-3"]);
    expect(useEmifyStore.getState().queueIndex).toBe(0);
    expect(useEmifyStore.getState().currentTrack?.id).toBe("pr-3");

    // Pruning the last remaining track pauses cleanly and empties the queue
    useEmifyStore.setState({ isPlaying: true });
    expect(useEmifyStore.getState().pruneQueueByDontRecommend({ artistName: "Gamma" })).toBe(1);
    expect(useEmifyStore.getState().queue).toEqual([]);
    expect(useEmifyStore.getState().currentTrack).toBeNull();
    expect(useEmifyStore.getState().isPlaying).toBe(false);
  });

  it("renders single Autoplay toggle, Energy Curve folded by default, skip-steering badge, and Don't Recommend queue pruning in UpNextQueueList", () => {
    const t0 = makeTrack("ui-0", { artist: "KeepArtist" });
    const t1 = makeTrack("ui-1", { artist: "DropArtist" });
    const t2 = makeTrack("ui-2", { artist: "DropArtist" });

    useEmifyStore.setState({
      queue: [t0, t1, t2],
      queueIndex: 0,
      currentTrack: t0,
      isPlaying: true,
    });

    const onOpenContextMenu = vi.fn();
    render(
      createElement(UpNextQueueList, {
        queue: [t0, t1, t2],
        activeIndex: 0,
        activeTrackId: t0.id,
        isPlaying: true,
        onPlayIndex: vi.fn(),
        onReorder: vi.fn(),
        onRemove: vi.fn(),
        onOpenContextMenu,
      })
    );

    // Exactly ONE Always-On Autoplay toggle pill starts enabled and toggles cleanly
    const autoplayButtons = screen.getAllByTestId("always-on-autoplay-toggle");
    expect(autoplayButtons).toHaveLength(1);
    const autoplayBtn = autoplayButtons[0];
    expect(autoplayBtn).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(autoplayBtn);
    expect(useEmifyStore.getState().infiniteQueue).toBe(false);
    expect(autoplayBtn).toHaveAttribute("aria-pressed", "false");

    // Tune Auto-DJ popover (holding Energy Curve sculptor & Skip-Steering) is strictly folded by default
    expect(screen.queryByTestId("energy-curve-sculptor")).toBeNull();
    const tuneToggle = screen.getByTestId("tune-autodj-toggle");
    expect(tuneToggle).toHaveAttribute("aria-expanded", "false");

    // Recording an early skip surfaces skip-steering reactively inside Tune Auto-DJ
    act(() => {
      recordEarlySkipFeedback(t0, 5, 200);
    });

    // Open collapsible Tune Auto-DJ panel
    fireEvent.click(tuneToggle);
    expect(screen.getByTestId("tune-autodj-panel")).toBeInTheDocument();
    expect(screen.getByTestId("energy-curve-sculptor")).toBeInTheDocument();
    expect(screen.getByTestId("skip-steering-badge")).toBeInTheDocument();

    // All 4 draggable SVG slider points are present
    const sliders = screen.getAllByRole("slider");
    expect(sliders).toHaveLength(4);

    // 1-tap preset switches profile and updates SVG point values
    fireEvent.click(screen.getByRole("button", { name: "Peak & Cool" }));
    expect(getEnergyCurveProfile().presetId).toBe("peak_cool");
    expect(sliders[1]).toHaveAttribute("aria-valuenow", "90");

    // Keyboard adjustment on Warm-Up slider updates the curve cleanly
    fireEvent.keyDown(sliders[0], { key: "ArrowUp" });
    expect(getEnergyCurveProfile().points[0]).toBe(43);

    // Reset button inside skip-steering section clears live feedback and disables cleanly
    fireEvent.click(screen.getByTestId("skip-steering-reset"));
    expect(getSessionFeedbackState().earlySkipCount).toBe(0);
    expect(screen.getByTestId("skip-steering-reset")).toBeDisabled();

    // Clicking '...' on a queue row hands off directly to full ContextMenu (no intermediate popup)
    const moreButtons = screen.getAllByRole("button", { name: "Queue item actions" });
    fireEvent.click(moreButtons[1]);
    expect(screen.queryByTestId("queue-row-menu")).toBeNull();
    expect(onOpenContextMenu).toHaveBeenCalledWith(expect.any(Object), t1, 1);

    // ContextMenu Don't Recommend Track immediately toggles preference and prunes track from store queue
    const { rerender } = render(
      createElement(ContextMenu, {
        state: { x: 40, y: 40, tracks: [t1], queueIndex: 1 } as ContextMenuState,
        onClose: vi.fn(),
      })
    );
    fireEvent.click(screen.getByRole("menuitem", { name: /Recommendations/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Don't Recommend Track/i }));
    expect(isDontRecommendTrack("ui-1")).toBe(true);
    expect(useEmifyStore.getState().queue.map((t) => t.id)).toEqual(["ui-0", "ui-2"]);

    // ContextMenu Don't Recommend Artist immediately toggles preference and prunes remaining artist tracks
    fireEvent.click(moreButtons[2]);
    expect(onOpenContextMenu).toHaveBeenCalledWith(expect.any(Object), t2, 2);
    rerender(
      createElement(ContextMenu, {
        state: { x: 40, y: 40, tracks: [t2], queueIndex: 1 } as ContextMenuState,
        onClose: vi.fn(),
      })
    );
    fireEvent.click(screen.getByRole("menuitem", { name: /Recommendations/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Don't Recommend Artist/i }));
    expect(isDontRecommendArtist("DropArtist")).toBe(true);
    expect(useEmifyStore.getState().queue.map((t) => t.id)).toEqual(["ui-0"]);
  });

  it("applies metadata-aware skip steering for genre (-16), mood (-16), era (-10), language (-10), Camelot key (-8), and soft genre completion boost (+6 within +12 cap)", () => {
    const skipped = makeTrack("meta-skip", {
      artist: "SkippedBand",
      genre: "Synthwave",
      genres: ["Synthwave", "Retrowave"],
      mood: "Workout",
      moods: ["Euphoric"],
      year: 2016,
      language: "JA",
      bpm: 132,
      durationSecs: 210,
      ...( { musicalKey: "9A" } as Partial<Track> ),
    });

    expect(getTrackEra(2016)).toBe("2010s");
    expect(inferCamelotKey(skipped)).toBe("9A");
    expect(recordEarlySkipFeedback(skipped, 8, 210)).toBe(true);

    const state = getSessionFeedbackState();
    expect(state.skippedGenres["synthwave"]).toBe(1);
    expect(state.skippedGenres["retrowave"]).toBe(1);
    expect(state.skippedMoods["workout"]).toBe(1);
    expect(state.skippedMoods["euphoric"]).toBe(1);
    expect(state.skippedEras["2010s"]).toBe(1);
    expect(state.skippedLanguages["ja"]).toBe(1);
    expect(state.skippedKeys["9A"]).toBe(1);

    const baseSafe: Partial<Track> = {
      artist: "OtherArtist",
      genre: "Acoustic",
      mood: "Relax",
      year: 1994,
      language: "en",
      bpm: 82,
      ...( { musicalKey: "2B" } as Partial<Track> ),
    };

    expect(
      computeSessionFeedbackAdjustment(makeTrack("only-genre", { ...baseSafe, genres: ["Retrowave"] }))
    ).toBe(-SKIP_GENRE_PENALTY);

    expect(
      computeSessionFeedbackAdjustment(makeTrack("only-mood", { ...baseSafe, moods: ["Euphoric"] }))
    ).toBe(-SKIP_MOOD_PENALTY);

    expect(
      computeSessionFeedbackAdjustment(makeTrack("only-era", { ...baseSafe, year: 2019 }))
    ).toBe(-SKIP_ERA_PENALTY);

    expect(
      computeSessionFeedbackAdjustment(makeTrack("only-lang", { ...baseSafe, language: "ja" }))
    ).toBe(-SKIP_LANGUAGE_PENALTY);

    expect(
      computeSessionFeedbackAdjustment(
        makeTrack("only-key", { ...baseSafe, ...( { musicalKey: "9A" } as Partial<Track> ) })
      )
    ).toBe(-SKIP_KEY_PENALTY);

    // Soft genre completion boost (+6) stays within COMPLETION_BOOST_CAP (+12)
    resetSessionFeedback();
    const completed = makeTrack("meta-complete", {
      artist: "LovedBand",
      genres: ["Dream Pop"],
      mood: "Focus",
      bpm: 108,
      durationSecs: 200,
    });
    expect(recordCompletionFeedback(completed, 180, 200)).toBe(true);

    const genreOnlyMatch = makeTrack("boost-genre", {
      artist: "Fresh1",
      genre: "Dream Pop",
      mood: "Relax",
      bpm: 76,
    });
    const allMatch = makeTrack("boost-all", {
      artist: "Fresh2",
      genre: "Dream Pop",
      mood: "Focus",
      bpm: 108,
    });

    expect(computeSessionFeedbackAdjustment(genreOnlyMatch)).toBe(COMPLETION_GENRE_BOOST);
    expect(computeSessionFeedbackAdjustment(allMatch)).toBe(COMPLETION_BOOST_CAP);
  });

  it("produces structured live trace via getAutoQueuePipelineTrace with frozen Next-3 buffer and up to 15 upcoming scores", () => {
    const queue = Array.from({ length: 20 }, (_, i) =>
      makeTrack(`tr-${i}`, {
        artist: `Artist ${i}`,
        genre: i % 2 === 0 ? "Indie" : "Electronic",
        mood: "Focus",
        year: 2010 + (i % 10),
        language: "en",
        bpm: 100 + i,
      })
    );

    applyEnergyCurvePreset("peak_cool");
    recordEarlySkipFeedback(queue[5], 6, 200);

    const trace = getAutoQueuePipelineTrace(queue, 0, {
      mode: "discover",
      relatedTracks: [queue[2], queue[4]],
    });

    expect(["idle", "frozen_buffer", "scoring", "reranking", "refilling"]).toContain(trace.stage);
    expect(typeof trace.updatedAt).toBe("number");
    expect(trace.mode).toBe("discover");
    expect(trace.energyCurve.presetId).toBe("peak_cool");
    expect(trace.energyCurve.targetBpm).toBeGreaterThan(70);
    expect(trace.energyCurve.targetEnergy).toBeGreaterThan(0);

    expect(trace.steering.earlySkipCount).toBe(1);
    expect(trace.steering.avoidedArtists).toContain("artist 5");
    expect(trace.steering.avoidedGenres).toContain("electronic");
    expect(trace.steering.avoidedEras).toContain("2010s");
    expect(trace.steering.avoidedLanguages).toContain("en");
    expect(trace.steering.avoidedBpmClusters.length).toBeGreaterThan(0);

    // Frozen Next-3 buffer is queue[1..3]
    expect(trace.frozenTrackIds).toEqual(["tr-1", "tr-2", "tr-3"]);
    // Capped at 15 upcoming tracks
    expect(trace.upcomingScores).toHaveLength(15);
    expect(trace.upcomingScores[0].frozen).toBe(true);
    expect(trace.upcomingScores[2].frozen).toBe(true);
    expect(trace.upcomingScores[3].frozen).toBe(false);
    expect(trace.upcomingScores[4].steeringPts).toBeLessThan(0);
    expect(typeof trace.upcomingScores[0].flow).toBe("number");
    expect(typeof trace.upcomingScores[0].sonic).toBe("number");
    expect(typeof trace.upcomingScores[0].modePts).toBe("number");
    expect(typeof trace.upcomingScores[0].curvePts).toBe("number");
    expect(typeof trace.upcomingScores[0].total).toBe("number");
  });
});

describe("v2.7.0-dev-4.5: Pluggable Gamify Flow Subsystem & Account-Synced DontRecommend", () => {
  beforeEach(() => {
    localStorage.clear();
    clearDontRecommend();
    resetSessionFeedback();
    resetEnergyCurveProfile();
    setFlowSessionSeed(null);
    useEmifyStore.setState(useEmifyStore.getInitialState(), true);
  });

  afterEach(() => {
    clearDontRecommend();
    resetSessionFeedback();
    resetSkipMemoryState();
    resetEnergyCurveProfile();
    setFlowSessionSeed(null);
    vi.restoreAllMocks();
  });

  it("computeAdaptiveArtistCooldown relaxes favored/high-rated/large-catalog artists to 3-4 tracks and holds minor artists at 6-8", () => {
    const fav = computeAdaptiveArtistCooldown("Fav Artist", { isFavorite: true });
    const highRated = computeAdaptiveArtistCooldown("Top Rated", { rating: 4 });
    const topListened = computeAdaptiveArtistCooldown("Heavy Rotation", { playCount: 25 });
    const largeCatalog = computeAdaptiveArtistCooldown("Big Discography", { albumCount: 5 });
    const megaFav = computeAdaptiveArtistCooldown("Mega Fav", {
      isFavorite: true,
      rating: 5,
      playCount: 60,
      albumCount: 10,
    });

    expect(fav).toBeGreaterThanOrEqual(3);
    expect(fav).toBeLessThanOrEqual(4);
    expect(highRated).toBeGreaterThanOrEqual(3);
    expect(highRated).toBeLessThanOrEqual(4);
    expect(topListened).toBeGreaterThanOrEqual(3);
    expect(topListened).toBeLessThanOrEqual(4);
    expect(largeCatalog).toBeGreaterThanOrEqual(3);
    expect(largeCatalog).toBeLessThanOrEqual(4);
    // Never back-to-back (< 3)
    expect(megaFav).toBe(3);

    const minorUnplayed = computeAdaptiveArtistCooldown("Minor Artist", {
      playCount: 0,
      albumCount: 1,
    });
    const normalUnrated = computeAdaptiveArtistCooldown("Regular Artist", {
      playCount: 3,
      albumCount: 2,
    });
    const lowRated = computeAdaptiveArtistCooldown("Low Rated", { rating: 2 });

    expect(minorUnplayed).toBeGreaterThanOrEqual(6);
    expect(minorUnplayed).toBeLessThanOrEqual(8);
    expect(normalUnrated).toBeGreaterThanOrEqual(6);
    expect(normalUnrated).toBeLessThanOrEqual(8);
    expect(lowRated).toBeGreaterThanOrEqual(6);
    expect(lowRated).toBeLessThanOrEqual(8);
  });

  it("applies Dual-Anchor weights for lock_vibe (85/15), balanced (60/40), and wander (25/75)", () => {
    const originalSeed = makeTrack("orig-seed", {
      artist: "SeedBand",
      genre: "Ambient",
      mood: "Relax",
      bpm: 82,
      year: 2018,
      ...( { musicalKey: "5A" } as Partial<Track> ),
    });
    const liveCurrent = makeTrack("live-cur", {
      artist: "LiveBand",
      genre: "EDM",
      mood: "Workout",
      bpm: 132,
      year: 2024,
      ...( { musicalKey: "11B" } as Partial<Track> ),
    });
    const seedLike = makeTrack("cand-seed", {
      artist: "CalmOther",
      genre: "Ambient",
      mood: "Relax",
      bpm: 84,
      year: 2019,
      ...( { musicalKey: "5A" } as Partial<Track> ),
    });
    const liveLike = makeTrack("cand-live", {
      artist: "HypeOther",
      genre: "EDM",
      mood: "Workout",
      bpm: 130,
      year: 2024,
      ...( { musicalKey: "11B" } as Partial<Track> ),
    });

    setFlowSessionSeed(originalSeed);
    expect(getFlowSessionSeed()?.id).toBe("orig-seed");

    const lockSeed = computeDualAnchorSimilarity(seedLike, originalSeed, liveCurrent, "lock_vibe");
    const lockLive = computeDualAnchorSimilarity(liveLike, originalSeed, liveCurrent, "lock_vibe");
    expect(lockSeed.seedWeight).toBe(0.85);
    expect(lockSeed.liveWeight).toBe(0.15);
    expect(lockSeed.blended).toBeGreaterThan(lockLive.blended);

    const balSeed = computeDualAnchorSimilarity(seedLike, originalSeed, liveCurrent, "balanced");
    expect(balSeed.seedWeight).toBe(0.6);
    expect(balSeed.liveWeight).toBe(0.4);

    const wanderSeed = computeDualAnchorSimilarity(seedLike, originalSeed, liveCurrent, "wander");
    const wanderLive = computeDualAnchorSimilarity(liveLike, originalSeed, liveCurrent, "wander");
    expect(wanderLive.seedWeight).toBe(0.25);
    expect(wanderLive.liveWeight).toBe(0.75);
    expect(wanderLive.blended).toBeGreaterThan(wanderSeed.blended);
  });

  it("Harmonic & Tempo Staircase orders smooth <=12 BPM + Camelot ±1 ahead of >25 BPM whiplash while preserving Frozen Next-3", () => {
    const now = makeTrack("st-now", {
      artist: "NowArt",
      genre: "House",
      mood: "Energize",
      bpm: 120,
      ...( { musicalKey: "8A" } as Partial<Track> ),
    });
    const f1 = makeTrack("st-f1", { artist: "F1", bpm: 120, ...( { musicalKey: "8A" } as Partial<Track> ) });
    const f2 = makeTrack("st-f2", { artist: "F2", bpm: 120, ...( { musicalKey: "8A" } as Partial<Track> ) });
    const f3 = makeTrack("st-f3", { artist: "F3", bpm: 120, ...( { musicalKey: "8A" } as Partial<Track> ) });

    const whiplash = makeTrack("st-whiplash", {
      artist: "WhiplashArt",
      genre: "House",
      mood: "Energize",
      bpm: 156, // +36 BPM jump (>25 BPM whiplash)
      ...( { musicalKey: "2B" } as Partial<Track> ),
    });
    const smoothStep = makeTrack("st-smooth", {
      artist: "SmoothArt",
      genre: "House",
      mood: "Energize",
      bpm: 126, // +6 BPM (<=12 BPM)
      ...( { musicalKey: "9A" } as Partial<Track> ), // Camelot +1 from 8A
    });

    setFlowSessionSeed(now);
    const reRanked = rerankFlowQueueTail([now, f1, f2, f3, whiplash, smoothStep], 0);
    // Frozen Next-3 untouched
    expect(reRanked.slice(0, 4).map((t) => t.id)).toEqual(["st-now", "st-f1", "st-f2", "st-f3"]);
    // Steerable #4 picks smooth <=12 BPM + Camelot ±1 before >25 BPM jump
    expect(reRanked[4].id).toBe("st-smooth");
    expect(reRanked[5].id).toBe("st-whiplash");

    // Also verify buildFlowQueueBatch picks smoothStep first
    const batch = buildFlowQueueBatch(now, [now, whiplash, smoothStep], [now], [], "balanced", 2, {
      jitter: 0,
    });
    expect(batch[0].id).toBe("st-smooth");
  });

  it("server_native mode preserves exact server recommendation order while filtering DontRecommend bans", () => {
    const seed = makeTrack("sn-seed", { artist: "SeedArt" });
    const s1 = makeTrack("sn-1", { artist: "ServerFirst", bpm: 150 });
    const s2 = makeTrack("sn-2", { artist: "BannedArtist", bpm: 112 });
    const s3 = makeTrack("sn-3", { artist: "ServerThird", bpm: 88 });
    const s4 = makeTrack("sn-4", { artist: "BannedTrackArtist", bpm: 120 });
    const s5 = makeTrack("sn-5", { artist: "ServerFifth", bpm: 115 });

    toggleDontRecommendArtist("BannedArtist");
    toggleDontRecommendTrack("sn-4");

    const batch = buildServerNativeBatch(seed, [seed, s5, s3, s1], [seed], [s1, s2, s3, s4, s5], 5);
    expect(batch.map((t) => t.id)).toEqual(["sn-1", "sn-3", "sn-5"]);
  });

  it("mergeDontRecommendEntries resolves LWW ban and un-ban tombstones by highest updatedAt and syncs with Companion", async () => {
    const local: DontRecommendEntry[] = [
      { kind: "track", key: "t-1", active: true, updatedAt: 1000 },
      { kind: "artist", key: "old-ban", active: true, updatedAt: 2000 },
      { kind: "album", key: "alb-local", active: true, updatedAt: 3000 },
    ];
    const remote: DontRecommendEntry[] = [
      // Remote un-banned t-1 more recently -> tombstone (active: false) must win!
      { kind: "track", key: "t-1", active: false, updatedAt: 2500 },
      // Remote has older un-ban for old-ban -> local newer ban (2000) must win!
      { kind: "artist", key: "old-ban", active: false, updatedAt: 1500 },
      // Remote added a new artist ban
      { kind: "artist", key: "Remote Artist", active: true, updatedAt: 2800 },
    ];

    const merged = mergeDontRecommendEntries(local, remote);
    const find = (kind: string, key: string) =>
      merged.find((e) => e.kind === kind && e.key === key);

    expect(find("track", "t-1")).toEqual({ kind: "track", key: "t-1", active: false, updatedAt: 2500 });
    expect(find("artist", "old-ban")).toEqual({
      kind: "artist",
      key: "old-ban",
      active: true,
      updatedAt: 2000,
    });
    expect(find("artist", "remote artist")).toEqual({
      kind: "artist",
      key: "remote artist",
      active: true,
      updatedAt: 2800,
    });
    expect(find("album", "alb-local")?.active).toBe(true);

    // Verify legacy gamify_dont_recommend_v1 auto-migration
    localStorage.setItem(
      "gamify_dont_recommend_v1",
      JSON.stringify({ trackIds: ["legacy-t"], albumIds: [], artistNames: ["legacy artist"] })
    );
    expect(loadDontRecommend().trackIds).toEqual(["legacy-t"]);
    expect(loadDontRecommendEntries().some((e) => e.kind === "track" && e.key === "legacy-t")).toBe(
      true
    );

    // Verify syncDontRecommendWithCompanion performs GET + LWW merge + PUT
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          entries: [{ kind: "artist", key: "synced-artist", active: true, updatedAt: 9999 }],
          updatedAt: 9999,
        }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) });
    vi.stubGlobal("fetch", fetchMock);

    const synced = await syncDontRecommendWithCompanion("https://companion.example", {
      "X-Emify-User": "alice",
    });
    expect(synced).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1]?.method).toBe("GET");
    expect(fetchMock.mock.calls[1][1]?.method).toBe("PUT");
    expect(isDontRecommendArtist("synced-artist")).toBe(true);
  });

  it("renders Vibe Drift controls inside Tune Auto-DJ popover (with no engine pill in Up Next) and syncs with gamify:queue-engine-changed", () => {
    const t0 = makeTrack("fl-0", { artist: "Alpha" });
    const t1 = makeTrack("fl-1", { artist: "Beta" });

    expect(loadQueueEngineMode()).toBe("gamify_flow");
    expect(loadFlowAnchorMode()).toBe("balanced");

    useEmifyStore.setState({
      queue: [t0, t1],
      queueIndex: 0,
      currentTrack: t0,
      isPlaying: true,
    });

    render(
      createElement(UpNextQueueList, {
        queue: [t0, t1],
        activeIndex: 0,
        activeTrackId: t0.id,
        isPlaying: true,
        onPlayIndex: vi.fn(),
        onReorder: vi.fn(),
        onRemove: vi.fn(),
        onOpenContextMenu: vi.fn(),
      })
    );

    // Engine pill stays in Settings & Dev Inspector, never in Up Next
    expect(screen.queryByTestId("queue-engine-toggle")).toBeNull();

    // Open Tune Auto-DJ panel to access Vibe Drift (Stay Close / Adaptive / Wander)
    fireEvent.click(screen.getByTestId("tune-autodj-toggle"));
    expect(screen.getByTestId("vibe-drift-lock_vibe")).toHaveTextContent("Stay Close");
    expect(screen.getByTestId("vibe-drift-balanced")).toHaveTextContent("Adaptive");
    expect(screen.getByTestId("vibe-drift-wander")).toHaveTextContent("Wander");

    fireEvent.click(screen.getByTestId("vibe-drift-wander"));
    expect(loadFlowAnchorMode()).toBe("wander");
    expect(localStorage.getItem(FLOW_ANCHOR_MODE_STORAGE_KEY)).toBe("wander");

    // External SettingsModal event updates persisted engine mode reactively
    act(() => {
      window.dispatchEvent(
        new CustomEvent(QUEUE_ENGINE_CHANGED_EVENT, { detail: "gamify_classic" })
      );
    });
    expect(loadQueueEngineMode()).toBe("gamify_classic");
    expect(localStorage.getItem(QUEUE_ENGINE_MODE_STORAGE_KEY)).toBe("gamify_classic");

    // External SettingsModal event restores Gamify Flow reactively
    act(() => {
      window.dispatchEvent(new CustomEvent(QUEUE_ENGINE_CHANGED_EVENT, { detail: "gamify_flow" }));
    });
    expect(loadQueueEngineMode()).toBe("gamify_flow");
    expect(screen.getByTestId("vibe-drift-wander")).toHaveAttribute("aria-pressed", "true");

    // Cleanly reset persisted mode helpers
    saveQueueEngineMode("gamify_flow");
    saveFlowAnchorMode("balanced");
  });
});

describe("v2.7.0-dev-4.6: Infinite Energy Curve Wave Loop & Smart Shuffle for Playlists", () => {
  beforeEach(() => {
    localStorage.clear();
    clearPlayHistory();
    clearDontRecommend();
    resetSessionFeedback();
    resetEnergyCurveProfile();
    setFlowSessionSeed(null);
    useEmifyStore.setState(useEmifyStore.getInitialState(), true);
  });

  afterEach(() => {
    clearPlayHistory();
    clearDontRecommend();
    resetSessionFeedback();
    resetEnergyCurveProfile();
    setFlowSessionSeed(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("cycles Energy Curve smoothly every 16 tracks in Wave Loop mode, clamps at Cooldown in Hold End mode, and maps linearly for finite playlists", () => {
    // Default loopMode is "wave" and persists in localStorage
    const peakCool = applyEnergyCurvePreset("peak_cool"); // [38, 90, 68, 30]
    expect(peakCool.loopMode).toBe("wave");
    expect(loadEnergyCurveProfile().loopMode).toBe("wave");

    // Wave Loop: depth 0 = Warm-Up (38), depth 4 = Peak (90), depth 8 = Cruise (68), depth 12 = Cooldown (30),
    // depth 16 wraps smoothly back to Warm-Up (38), depth 20 rises back to Peak (90)!
    const w0 = getEnergyCurveTargetForDepth(peakCool, 0);
    const w4 = getEnergyCurveTargetForDepth(peakCool, 4);
    const w8 = getEnergyCurveTargetForDepth(peakCool, 8);
    const w12 = getEnergyCurveTargetForDepth(peakCool, 12);
    const w14 = getEnergyCurveTargetForDepth(peakCool, 14);
    const w16 = getEnergyCurveTargetForDepth(peakCool, 16);
    const w20 = getEnergyCurveTargetForDepth(peakCool, 20);

    expect(w0.targetEnergy).toBe(38);
    expect(w4.targetEnergy).toBe(90);
    expect(w8.targetEnergy).toBe(68);
    expect(w12.targetEnergy).toBe(30);
    // Smooth cosine rise between Cooldown (30) and Warm-Up (38) at depth 14
    expect(w14.targetEnergy).toBe(34);
    expect(w16.targetEnergy).toBe(38);
    expect(w20.targetEnergy).toBe(90);

    // Switch to Hold End mode -> persists and clamps permanently at Cooldown (30)
    const holdProfile = setEnergyCurveLoopMode("hold");
    expect(holdProfile.loopMode).toBe("hold");
    expect(loadEnergyCurveProfile().loopMode).toBe("hold");

    expect(getEnergyCurveTargetForDepth(holdProfile, 15).targetEnergy).toBe(30);
    expect(getEnergyCurveTargetForDepth(holdProfile, 20).targetEnergy).toBe(30);
    expect(getEnergyCurveTargetForDepth(holdProfile, 48).targetEnergy).toBe(30);
    expect(getEnergyCurveTargetForDepth(holdProfile, 48).phaseLabel).toBe("Cooldown");

    // Finite playlist (finiteTotalTracks = 10) maps linearly 0..1 regardless of loopMode
    const finiteStart = getEnergyCurveTargetForDepth(peakCool, 0, 10);
    const finitePeak = getEnergyCurveTargetForDepth(peakCool, 3, 10);
    const finiteEnd = getEnergyCurveTargetForDepth(peakCool, 9, 10);
    expect(finiteStart.targetEnergy).toBe(38);
    expect(finitePeak.targetEnergy).toBe(90);
    expect(finiteEnd.targetEnergy).toBe(30);
  });

  it("cycles toggleShuffle through off -> smart -> random -> off and starts playShuffled/shuffleQueue directly in smart mode", () => {
    const playlist = Array.from({ length: 8 }, (_, i) =>
      makeTrack(`pl-${i}`, {
        artist: `Artist ${i}`,
        album: `Album ${i}`,
        bpm: 100 + i * 5,
      })
    );
    useEmifyStore.getState().enterDemoMode();
    useEmifyStore.setState({
      tracks: playlist,
      queue: playlist,
      queueIndex: 0,
      currentTrack: playlist[0],
      shuffle: false,
      shuffleMode: "off",
    });

    // 1. off -> smart (linear queue-first: shuffles queue[queueIndex+1..] directly, zero shadow shuffleOrder)
    useEmifyStore.getState().toggleShuffle();
    expect(useEmifyStore.getState().shuffleMode).toBe("smart");
    expect(useEmifyStore.getState().shuffle).toBe(true);
    expect(useEmifyStore.getState().queue).toHaveLength(8);
    expect(useEmifyStore.getState().queue[0].id).toBe(playlist[0].id);
    expect(useEmifyStore.getState().shuffleOrder).toEqual([]);

    // 2. smart -> random
    useEmifyStore.getState().toggleShuffle();
    expect(useEmifyStore.getState().shuffleMode).toBe("random");
    expect(useEmifyStore.getState().shuffle).toBe(true);
    expect(useEmifyStore.getState().queue).toHaveLength(8);
    expect(useEmifyStore.getState().queue[0].id).toBe(playlist[0].id);

    // 3. random -> off (keeps linear queue intact without jumping tracks)
    useEmifyStore.getState().toggleShuffle();
    expect(useEmifyStore.getState().shuffleMode).toBe("off");
    expect(useEmifyStore.getState().shuffle).toBe(false);
    expect(useEmifyStore.getState().queue).toHaveLength(8);
    expect(useEmifyStore.getState().shuffleOrder).toEqual([]);

    // playShuffled starts directly in smart mode with strict playlist pool
    useEmifyStore.getState().playShuffled(playlist);
    expect(useEmifyStore.getState().shuffleMode).toBe("smart");
    expect(useEmifyStore.getState().shuffle).toBe(true);
    expect(useEmifyStore.getState().queue.map((t) => t.id).sort()).toEqual(
      playlist.map((t) => t.id).sort()
    );

    // shuffleQueue starts directly in smart mode
    useEmifyStore.setState({ shuffleMode: "off", shuffle: false });
    useEmifyStore.getState().shuffleQueue();
    expect(useEmifyStore.getState().shuffleMode).toBe("smart");
    expect(useEmifyStore.getState().shuffle).toBe(true);
    expect(useEmifyStore.getState().queue).toHaveLength(8);
  });

  it("buildSmartShuffleOrder maintains strict playlist pool, applies Energy Curve, respects 72h freshness, and preserves Frozen Next-3 on skip steering", () => {
    const playlist = [
      makeTrack("ss-0", { artist: "CalmA", genre: "Ambient", mood: "Relax", bpm: 84, ...( { musicalKey: "8A" } as Partial<Track> ) }),
      makeTrack("ss-1", { artist: "CalmB", genre: "Ambient", mood: "Relax", bpm: 88, ...( { musicalKey: "9A" } as Partial<Track> ) }),
      makeTrack("ss-2", { artist: "MidA", genre: "Indie", mood: "Focus", bpm: 106, ...( { musicalKey: "9A" } as Partial<Track> ) }),
      makeTrack("ss-3", { artist: "MidB", genre: "Indie", mood: "Focus", bpm: 112, ...( { musicalKey: "10A" } as Partial<Track> ) }),
      makeTrack("ss-4", { artist: "HighA", genre: "EDM", mood: "Workout", bpm: 132, ...( { musicalKey: "10A" } as Partial<Track> ) }),
      makeTrack("ss-5", { artist: "HighB", genre: "EDM", mood: "Workout", bpm: 138, ...( { musicalKey: "11A" } as Partial<Track> ) }),
      makeTrack("ss-6", { artist: "SkippedArt", genre: "Metal", mood: "Energize", bpm: 144, ...( { musicalKey: "2B" } as Partial<Track> ) }),
      makeTrack("ss-7", { artist: "FreshEnd", genre: "House", mood: "Energize", bpm: 126, ...( { musicalKey: "10A" } as Partial<Track> ) }),
    ];

    // Strict playlist pool: exact permutation of 0..7
    const buildUp = applyEnergyCurvePreset("build_up");
    const order = buildSmartShuffleOrder(playlist, 0, {
      energyCurve: buildUp,
      jitter: 0,
    });
    expect(order).toHaveLength(playlist.length);
    expect([...order].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(order[0]).toBe(0);

    // Energy Curve Build Up: early slots prefer lower energy than late slots
    const earlyAvgEnergy =
      (estimateTrackEnergy(playlist[order[1]]) + estimateTrackEnergy(playlist[order[2]])) / 2;
    const lateAvgEnergy =
      (estimateTrackEnergy(playlist[order[6]]) + estimateTrackEnergy(playlist[order[7]])) / 2;
    expect(lateAvgEnergy).toBeGreaterThan(earlyAvgEnergy);

    // Controlled randomness: two fresh shuffles with anchorIndex = -1 don't collapse to identical order
    recordPlayEvent(playlist[0]); // Recently played -> down-weighted for opening seed
    const orders = new Set<string>();
    for (let i = 0; i < 6; i++) {
      orders.add(buildSmartShuffleOrder(playlist, -1, { energyCurve: buildUp, jitter: 12 }).join(","));
    }
    expect(orders.size).toBeGreaterThan(1);

    // Frozen Next-3 + skip steering on smart-shuffled playlist
    recordEarlySkipFeedback(playlist[6], 8, 200);
    const baseOrder = [0, 1, 2, 3, 6, 4, 5, 7];
    const steered = rerankSmartShuffleOrder(playlist, baseOrder, 0, {
      energyCurve: buildUp,
    });
    // Current (0) + Frozen Next-3 (1, 2, 3) strictly untouched
    expect(steered.slice(0, 4)).toEqual([0, 1, 2, 3]);
    // Skipped track (index 6) pushed behind non-skipped steerable tracks in #4+
    expect(steered[4]).not.toBe(6);
    expect([...steered].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("extends Smart-Shuffled playlist via Flow only after playlist ends when infiniteQueue is ON", () => {
    const playlist = [
      makeTrack("fin-0", { artist: "P0", bpm: 110 }),
      makeTrack("fin-1", { artist: "P1", bpm: 114 }),
    ];
    const outside = [
      makeTrack("out-0", { artist: "Out0", bpm: 116 }),
      makeTrack("out-1", { artist: "Out1", bpm: 118 }),
    ];

    useEmifyStore.getState().enterDemoMode();
    useEmifyStore.setState({
      tracks: [...playlist, ...outside],
      queue: playlist,
      queueIndex: 0,
      currentTrack: playlist[0],
      shuffle: true,
      shuffleMode: "smart",
      shuffleOrder: [0, 1],
      shuffleCursor: 0,
      infiniteQueue: true,
      repeatMode: "off",
      smartSkipEnabled: false,
      dynamicSkipEnabled: false,
    });

    // Mid-playlist: ensureInfiniteQueueAhead must NOT inject outside tracks!
    useEmifyStore.getState().ensureInfiniteQueueAhead();
    expect(useEmifyStore.getState().queue.map((t) => t.id)).toEqual(["fin-0", "fin-1"]);

    // Advance to last track of playlist
    useEmifyStore.getState().nextTrack(true);
    expect(useEmifyStore.getState().currentTrack?.id).toBe("fin-1");
    expect(useEmifyStore.getState().queue).toHaveLength(2);

    // Advance past end of playlist -> seamlessly extends via Flow!
    useEmifyStore.getState().nextTrack(true);
    expect(useEmifyStore.getState().queue.length).toBeGreaterThan(2);
    expect(["out-0", "out-1"]).toContain(useEmifyStore.getState().currentTrack?.id);
  });
});
