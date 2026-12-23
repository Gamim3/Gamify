import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { audioEngine } from "../lib/audioEngine";
import {
  MIX_PLUS_SCORE_MAX,
  MIX_PLUS_SCORE_MIN,
  gamifaiProfileToMyxerAnalysis,
  getCachedGamifaiProfile,
  isGamifyMixPlusEnabled,
  resetGamifaiCacheForTest,
  saveGamifaiProfiles,
  scoreMixPlusBoundaryCompatibility,
  setGamifyMixPlusEnabledStorage,
} from "../lib/gamifaiClient";
import { computeMyxerPlan, resetMyxerCacheForTest } from "../lib/myxerEngine";
import { scoreTransitionFlow } from "../lib/smartQueueEngine";
import {
  buildFlowQueueBatch,
  clearRecentRadioHistory,
  getFlowEngineDiagnostics,
  saveQueueEngineMode,
  scoreFlowStaircaseStep,
} from "../lib/smartQueueFlowEngine";
import type { GamifaiTrackProfile, MyxerTrackAnalysis, Track } from "../types/music";

function makeTrack(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id,
    title: `Track ${id}`,
    artist: `Artist ${id}`,
    album: `Album ${id}`,
    albumId: `alb-${id}`,
    trackNumber: 1,
    discNumber: 1,
    durationSecs: 210,
    year: 2023,
    genre: "Synthpop",
    genres: ["Synthpop", "Electronic"],
    moods: ["Upbeat"],
    language: "en",
    bpm: 122,
    camelotKey: "8A",
    palette: ["#1e1b4b", "#312e81", "#4c1d95"],
    source: "navidrome",
    ...overrides,
  };
}

function makeProfile(trackId: string, overrides: Partial<GamifaiTrackProfile> = {}): GamifaiTrackProfile {
  return {
    schemaVersion: 1,
    trackId,
    durationSec: 210,
    bpm: 122,
    bpmSource: "detected",
    beatConfidence: 0.85,
    beatGridOffsetSec: 0.12,
    introOnsetSec: 0.8,
    introPhraseEndSec: 12,
    outroPhraseStartSec: 194,
    outroDecaySec: 206,
    firstVocalSec: 14,
    lastVocalSec: 196,
    introEnergy: 52,
    bodyEnergy: 68,
    outroEnergy: 50,
    introBrightness: 0.52,
    outroBrightness: 0.5,
    coldOpen: false,
    abruptEnding: false,
    source: "gamifai",
    analyzedAt: Date.now(),
    ...overrides,
  };
}

describe("Gamify Mix+ — Strict Non-Regression & Engine Integration", () => {
  beforeEach(() => {
    localStorage.clear();
    resetGamifaiCacheForTest();
    resetMyxerCacheForTest();
    clearRecentRadioHistory();
    saveQueueEngineMode("gamify_flow");
    setGamifyMixPlusEnabledStorage(false);
    audioEngine.setGamifyMixPlusEnabled(false);
    audioEngine.setTransitionMode("myxer");
    audioEngine.setMyxerPreset("dynamic");
    audioEngine.setShuffleEnabled(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    audioEngine.setGamifyMixPlusEnabled(false);
    setGamifyMixPlusEnabledStorage(false);
    resetGamifaiCacheForTest();
    resetMyxerCacheForTest();
  });

  it("produces bit-for-bit identical Flow output when gamifyMixPlusEnabled is false", async () => {
    const seed = makeTrack("seed", { artist: "Seed Artist" });
    const candClean = makeTrack("cand-clean", { artist: "Alpha" });
    const candClash = makeTrack("cand-clash", { artist: "Beta" });
    const candExtra = makeTrack("cand-extra", { artist: "Gamma", bpm: 124, camelotKey: "9A" });
    const catalog = [seed, candClean, candClash, candExtra];

    // Baseline with Mix+ OFF and empty cache
    const baseStepClean = scoreFlowStaircaseStep(seed, candClean);
    const baseStepClash = scoreFlowStaircaseStep(seed, candClash);
    const baseBatch = buildFlowQueueBatch(seed, catalog, [], [], "balanced", 3, {
      rolloutSeed: 424242,
      jitter: 0,
      nowMs: 1_700_000_000_000,
    });

    // Populate strongly contrasting GamifAI profiles in cache while Mix+ remains OFF
    await saveGamifaiProfiles([
      makeProfile(seed.id, { lastVocalSec: 209.5, outroEnergy: 80, abruptEnding: true }),
      makeProfile(candClean.id, { firstVocalSec: 16, introEnergy: 78, coldOpen: false }),
      makeProfile(candClash.id, { firstVocalSec: 0.4, introEnergy: 12, coldOpen: true }),
      makeProfile(candExtra.id, { firstVocalSec: 14, introEnergy: 75, coldOpen: false }),
    ]);

    expect(isGamifyMixPlusEnabled()).toBe(false);
    expect(scoreFlowStaircaseStep(seed, candClean)).toEqual(baseStepClean);
    expect(scoreFlowStaircaseStep(seed, candClash)).toEqual(baseStepClash);
    expect(
      buildFlowQueueBatch(seed, catalog, [], [], "balanced", 3, {
        rolloutSeed: 424242,
        jitter: 0,
        nowMs: 1_700_000_000_000,
      }).map((t) => t.id)
    ).toEqual(baseBatch.map((t) => t.id));
  });

  it("produces bit-for-bit identical Myxer output when mixPlusEnabled is false", () => {
    const outTrack = makeTrack("m-out", { bpm: 122, camelotKey: "8A" });
    const inTrack = makeTrack("m-in", { bpm: 120, camelotKey: "9A" });

    const outAnalysis: MyxerTrackAnalysis = {
      trackId: outTrack.id,
      durationSec: 210,
      bpm: 122,
      beatConfidence: 0.25, // low beat confidence should be ignored when mixPlusEnabled is false
      beatGridOffsetSec: 0.1,
      introPhraseEndSec: 12,
      outroPhraseStartSec: 192,
      firstVocalSec: 14,
      lastVocalSec: 194,
      outroEnergy: 88,
      coldOpen: false,
      abruptEnding: false,
      source: "gamifai",
      analyzedAt: 1_700_000_000_000,
    };
    const inAnalysis: MyxerTrackAnalysis = {
      trackId: inTrack.id,
      durationSec: 210,
      bpm: 120,
      beatConfidence: 0.25,
      beatGridOffsetSec: 0.1,
      introPhraseEndSec: 20,
      outroPhraseStartSec: 194,
      firstVocalSec: 20,
      lastVocalSec: 194,
      introEnergy: 20,
      coldOpen: false,
      abruptEnding: false,
      source: "gamifai",
      analyzedAt: 1_700_000_000_000,
    };

    const planDefault = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrack,
      outgoingAnalysis: outAnalysis,
      incomingAnalysis: inAnalysis,
      preset: "dynamic",
      shuffleEnabled: true,
    });
    const planExplicitFalse = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrack,
      outgoingAnalysis: outAnalysis,
      incomingAnalysis: inAnalysis,
      preset: "dynamic",
      shuffleEnabled: true,
      mixPlusEnabled: false,
    });

    expect(planExplicitFalse).toEqual(planDefault);
    expect(planDefault.move).toBe("vocal_relay");
    expect(planDefault.initialPlaybackRate).not.toBe(1.0);
  });

  it("keeps Gamify Classic and AutoMix 100% identical whether gamifyMixPlusEnabled is true or false", async () => {
    const prev = makeTrack("cls-prev", { bpm: 120, camelotKey: "8A" });
    const cand = makeTrack("cls-cand", { bpm: 122, camelotKey: "9A" });

    await saveGamifaiProfiles([
      makeProfile(prev.id, { lastVocalSec: 209.6, outroEnergy: 85, abruptEnding: true }),
      makeProfile(cand.id, { firstVocalSec: 0.2, introEnergy: 15, coldOpen: true }),
    ]);

    // 1. Gamify Classic (`smartQueueEngine.ts` scoreTransitionFlow + gamify_classic mode gate)
    saveQueueEngineMode("gamify_classic");
    setGamifyMixPlusEnabledStorage(false);
    const classicOff = scoreTransitionFlow(prev, cand);
    const staircaseClassicOff = scoreFlowStaircaseStep(prev, cand);

    setGamifyMixPlusEnabledStorage(true);
    const classicOn = scoreTransitionFlow(prev, cand);
    const staircaseClassicOn = scoreFlowStaircaseStep(prev, cand);

    expect(classicOn).toEqual(classicOff);
    expect(staircaseClassicOn).toEqual(staircaseClassicOff);
    expect(staircaseClassicOn.mixPlusDelta).toBeUndefined();

    // 2. AutoMix (`transitionMode === "auto_mix"`)
    audioEngine.setTransitionMode("auto_mix");
    audioEngine.setGamifyMixPlusEnabled(false);
    const autoMixPreviewOff = audioEngine.getNextMyxerPreview();
    audioEngine.setGamifyMixPlusEnabled(true);
    const autoMixPreviewOn = audioEngine.getNextMyxerPreview();

    expect(autoMixPreviewOff).toBeNull();
    expect(autoMixPreviewOn).toBeNull();
  });

  it("Flow + Mix+ ON ranks vocal-free compatible intro ahead of vocal-overlap clash, stays bounded [-10, +12], never overrides genre/language mismatch, and returns 0 on cache miss", async () => {
    saveQueueEngineMode("gamify_flow");
    setGamifyMixPlusEnabledStorage(true);

    const prev = makeTrack("flow-prev", { artist: "Artist Prev", bpm: 122, camelotKey: "8A", language: "en" });
    const candClean = makeTrack("flow-clean", { artist: "Artist Clean", bpm: 122, camelotKey: "8A", language: "en" });
    const candClash = makeTrack("flow-clash", { artist: "Artist Clash", bpm: 122, camelotKey: "8A", language: "en" });
    const candUncached = makeTrack("flow-uncached", { artist: "Artist Uncached", bpm: 122, camelotKey: "8A", language: "en" });
    const candMismatch = makeTrack("flow-mismatch", {
      title: "夜に駆ける",
      artist: "日本語アーティスト",
      genre: "Death Metal",
      genres: ["Death Metal"],
      moods: ["Aggressive"],
      language: "ja",
      bpm: 175,
      camelotKey: "2B",
    });

    await saveGamifaiProfiles([
      makeProfile(prev.id, {
        durationSec: 210,
        lastVocalSec: 209.4, // vocals right to the tail
        outroEnergy: 60,
        outroBrightness: 0.5,
        abruptEnding: true,
        beatConfidence: 0.9,
        outroPhraseStartSec: 190,
      }),
      makeProfile(candClean.id, {
        durationSec: 210,
        firstVocalSec: 16, // long vocal-free instrumental intro
        introOnsetSec: 1.0,
        introPhraseEndSec: 16,
        introEnergy: 58,
        introBrightness: 0.5,
        coldOpen: false,
        beatConfidence: 0.9,
      }),
      makeProfile(candClash.id, {
        durationSec: 210,
        firstVocalSec: 0.3, // immediate vocal clash + cold open + huge energy drop
        introOnsetSec: 0.05,
        introPhraseEndSec: 0,
        introEnergy: 5,
        introBrightness: 0.95,
        coldOpen: true,
        beatConfidence: 0.3,
      }),
      makeProfile(candMismatch.id, {
        durationSec: 210,
        firstVocalSec: 20,
        introOnsetSec: 1.0,
        introPhraseEndSec: 18,
        introEnergy: 60,
        introBrightness: 0.5,
        coldOpen: false,
        beatConfidence: 0.95,
      }),
    ]);

    // 1. Vocal-free compatible intro beats vocal-overlap clash on identical vibe tracks
    const stepClean = scoreFlowStaircaseStep(prev, candClean, { myxerActive: true });
    const stepClash = scoreFlowStaircaseStep(prev, candClash, { myxerActive: true });
    expect(stepClean.mixPlusDelta).toBeDefined();
    expect(stepClash.mixPlusDelta).toBeDefined();
    expect(stepClean.mixPlusDelta!).toBeGreaterThan(0);
    expect(stepClash.mixPlusDelta!).toBeLessThan(0);
    expect(stepClean.score).toBeGreaterThan(stepClash.score);

    // Also verify buildFlowQueueBatch prefers candClean first when vibe metadata is equal
    const batch = buildFlowQueueBatch(prev, [prev, candClash, candClean], [], [], "balanced", 2, {
      rolloutSeed: 777,
      jitter: 0,
      rolloutPasses: 1,
      nowMs: 1_700_000_000_000,
    });
    expect(batch[0]?.id).toBe(candClean.id);

    // 2. Strictly bounded within [-10, +12]
    expect(stepClean.mixPlusDelta!).toBeGreaterThanOrEqual(MIX_PLUS_SCORE_MIN);
    expect(stepClean.mixPlusDelta!).toBeLessThanOrEqual(MIX_PLUS_SCORE_MAX);
    expect(stepClash.mixPlusDelta!).toBeGreaterThanOrEqual(MIX_PLUS_SCORE_MIN);
    expect(stepClash.mixPlusDelta!).toBeLessThanOrEqual(MIX_PLUS_SCORE_MAX);

    const extremePos = scoreMixPlusBoundaryCompatibility(
      makeProfile("x1", { lastVocalSec: 180, outroEnergy: 50, outroBrightness: 0.5, abruptEnding: true, outroPhraseStartSec: 170 }),
      makeProfile("x2", { firstVocalSec: 20, introEnergy: 50, introBrightness: 0.5, coldOpen: false, introPhraseEndSec: 20 }),
      { myxerActive: true }
    );
    const extremeNeg = scoreMixPlusBoundaryCompatibility(
      makeProfile("y1", { lastVocalSec: 209.9, outroEnergy: 95, outroBrightness: 0.99, abruptEnding: true, bpm: 90 }),
      makeProfile("y2", { firstVocalSec: 0.1, introEnergy: 0, introBrightness: 0.01, coldOpen: true, bpm: 150 }),
      { myxerActive: true }
    );
    expect(extremePos.delta).toBeLessThanOrEqual(MIX_PLUS_SCORE_MAX);
    expect(extremeNeg.delta).toBeGreaterThanOrEqual(MIX_PLUS_SCORE_MIN);

    // 3. Never overrides strong genre/language/tempo mismatch
    const stepMismatch = scoreFlowStaircaseStep(prev, candMismatch, { myxerActive: true });
    expect(stepClash.score).toBeGreaterThan(stepMismatch.score);

    // 4. Graceful 0 on cache miss
    const stepMiss = scoreFlowStaircaseStep(prev, candUncached, { myxerActive: true });
    expect(stepMiss.mixPlusDelta).toBe(0);
    setGamifyMixPlusEnabledStorage(false);
    const stepMissOff = scoreFlowStaircaseStep(prev, candUncached, { myxerActive: true });
    expect(stepMiss.score).toBe(stepMissOff.score);

    // 5. Flow diagnostics surfaces mixPlusEnabled and mixPlusDelta
    setGamifyMixPlusEnabledStorage(true);
    const diag = getFlowEngineDiagnostics([prev, candClean, candClash], 0, [prev, candClean, candClash]);
    expect(diag.mixPlusEnabled).toBe(true);
    expect(diag.staircaseSteps[0]?.mixPlusDelta).toBeGreaterThan(0);
  });

  it("Myxer + Mix+ ON avoids beat-stretch on beatless tracks (< 0.12) while preserving clean harmonic_blend, and smooths loud-outro to quiet-intro boundaries", () => {
    const outTrack = makeTrack("mx-out", { bpm: 124, camelotKey: "8A" });
    const inTrack = makeTrack("mx-in", { bpm: 120, camelotKey: "9A" });

    // Beatless track (< 0.12) -> keeps clean harmonic_blend without beat-stretch (initialPlaybackRate === 1.0)
    const lowConfOut = gamifaiProfileToMyxerAnalysis(
      makeProfile(outTrack.id, { bpm: 124, beatConfidence: 0.08 })
    );
    const highConfIn = gamifaiProfileToMyxerAnalysis(
      makeProfile(inTrack.id, { bpm: 120, beatConfidence: 0.88 })
    );

    const lowConfPlan = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrack,
      outgoingAnalysis: lowConfOut,
      incomingAnalysis: highConfIn,
      preset: "dynamic",
      shuffleEnabled: true,
      mixPlusEnabled: true,
    });
    expect(lowConfPlan.move).toBe("energy_glide");
    expect(lowConfPlan.initialPlaybackRate).toBe(1.0);
    expect(lowConfPlan.postMixReturnBars).toBe(0);

    // Also check club_smooth preset -> uses clean beat-unlocked energy_glide
    const clubLowConfPlan = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrack,
      outgoingAnalysis: lowConfOut,
      incomingAnalysis: highConfIn,
      preset: "club_smooth",
      shuffleEnabled: true,
      mixPlusEnabled: true,
    });
    expect(clubLowConfPlan.move).toBe("energy_glide");
    expect(clubLowConfPlan.initialPlaybackRate).toBe(1.0);
    expect(clubLowConfPlan.postMixReturnBars).toBe(0);

    // Loud outro (85) -> quiet intro (25) preserves quiet intro by reducing cueInSec / overlap
    const loudOut = gamifaiProfileToMyxerAnalysis(
      makeProfile(outTrack.id, { bpm: 122, beatConfidence: 0.9, outroEnergy: 85 })
    );
    const quietIn = gamifaiProfileToMyxerAnalysis(
      makeProfile(inTrack.id, {
        bpm: 122,
        beatConfidence: 0.9,
        introPhraseEndSec: 22,
        introEnergy: 25,
      })
    );
    const planOff = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrack,
      outgoingAnalysis: loudOut,
      incomingAnalysis: quietIn,
      preset: "club_smooth",
      shuffleEnabled: true,
      mixPlusEnabled: false,
    });
    const planOn = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrack,
      outgoingAnalysis: loudOut,
      incomingAnalysis: quietIn,
      preset: "club_smooth",
      shuffleEnabled: true,
      mixPlusEnabled: true,
    });
    expect(planOn.crossfadeSecs).toBeLessThan(planOff.crossfadeSecs);
    expect(planOn.cueInSec).toBeLessThan(planOff.cueInSec);
  });

  it("AudioEngine hydrates server GamifAI profiles for .flac tracks in Myxer + Mix+ ON without HTTP decode", async () => {
    const flacOut = makeTrack("flac-out", {
      suffix: "flac",
      bpm: undefined, // missing ID3 BPM — server profile provides real detected BPM
      streamUrl: "https://media.example.test/stream/flac-out.flac",
      camelotKey: "8A",
    });
    const flacIn = makeTrack("flac-in", {
      suffix: "flac",
      bpm: undefined,
      streamUrl: "https://media.example.test/stream/flac-in.flac",
      camelotKey: "9A",
    });

    await saveGamifaiProfiles([
      makeProfile(flacOut.id, { bpm: 124, beatConfidence: 0.35 }),
      makeProfile(flacIn.id, { bpm: 120, beatConfidence: 0.85 }),
    ]);
    expect(getCachedGamifaiProfile(flacOut.id)?.bpm).toBe(124);

    const fetchSpy = vi.spyOn(globalThis, "fetch");

    audioEngine.setTransitionMode("myxer");
    audioEngine.setMyxerPreset("dynamic");
    audioEngine.setShuffleEnabled(true);
    audioEngine.setGamifyMixPlusEnabled(true);

    // Assign current & next tracks on the engine and invoke probeTrackMyxerAnalysis + refreshNextMyxerPlan
    const engineAny = audioEngine as unknown as {
      currentTrack: Track | null;
      nextTrack: Track | null;
      probeTrackMyxerAnalysis: (t: Track) => Promise<void>;
      refreshNextMyxerPlan: () => void;
    };
    engineAny.currentTrack = flacOut;
    engineAny.nextTrack = flacIn;

    await engineAny.probeTrackMyxerAnalysis(flacOut);
    await engineAny.probeTrackMyxerAnalysis(flacIn);
    engineAny.refreshNextMyxerPlan();

    // Must NOT have triggered any HTTP audio download
    expect(fetchSpy).not.toHaveBeenCalled();

    // Preview must reflect the Mix+ server profile (vocal_relay using FLAC GamifAI profile)
    const previewOn = audioEngine.getNextMyxerPreview();
    expect(previewOn).not.toBeNull();
    expect(previewOn?.move).toBe("vocal_relay");

    // Toggling Mix+ OFF immediately re-plans back to legacy heuristic Myxer (harmonic_blend)
    audioEngine.setGamifyMixPlusEnabled(false);
    const previewOff = audioEngine.getNextMyxerPreview();
    expect(previewOff).not.toBeNull();
    expect(previewOff?.move).toBe("harmonic_blend");
  });
});
