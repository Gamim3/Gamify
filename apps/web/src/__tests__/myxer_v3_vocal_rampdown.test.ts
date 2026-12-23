import { beforeEach, describe, expect, it } from "vitest";
import {
  computeMyxerPlan,
  loadSavedMyxerPreset,
  MYXER_PRESET_STORAGE_KEY,
  resetMyxerCacheForTest,
} from "../lib/myxerEngine";
import type { MyxerStylePreset, MyxerTrackAnalysis, Track } from "../types/music";

function makeTrack(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id,
    title: `Track ${id}`,
    artist: "Test Artist",
    album: "Test Album",
    albumId: `alb-${id}`,
    trackNumber: 1,
    discNumber: 1,
    durationSecs: 210,
    bpm: 120,
    camelotKey: "8A",
    palette: ["#1e1b4b", "#312e81", "#4c1d95"],
    source: "navidrome",
    ...overrides,
  };
}

function makeAnalysis(
  trackId: string,
  overrides: Partial<MyxerTrackAnalysis> = {}
): MyxerTrackAnalysis {
  return {
    trackId,
    durationSec: 210,
    bpm: 120,
    bpmSource: "tag",
    beatConfidence: 0.78,
    beatGridOffsetSec: 0,
    introOnsetSec: 0.2,
    introPhraseEndSec: 8,
    outroPhraseStartSec: 196,
    outroRampDownSec: null,
    outroDecaySec: 208,
    firstVocalSec: 8.0,
    lastVocalSec: 192.0,
    introEnergy: 55,
    bodyEnergy: 80,
    outroEnergy: 40,
    coldOpen: false,
    abruptEnding: false,
    source: "gamifai",
    analyzedAt: Date.now(),
    ...overrides,
  };
}

describe("Gamify Myxer v3 — Zero-Echo Ramp-Down & Vocal-Relay Engine", () => {
  beforeEach(() => {
    localStorage.clear();
    resetMyxerCacheForTest();
  });

  it("never outputs echo or muffled filter moves across all 6 presets, large BPM gaps, key clashes, or low beat confidence", () => {
    const presets: MyxerStylePreset[] = [
      "dynamic",
      "vocal_relay",
      "club_smooth",
      "radio_tight",
      "velvet_fade",
      "power_drop",
    ];
    const outTrack = makeTrack("a", { bpm: 92, camelotKey: "8A" });
    const inTrack = makeTrack("b", { bpm: 138, camelotKey: "2B" });

    for (const preset of presets) {
      const plan = computeMyxerPlan({
        outgoing: outTrack,
        incoming: inTrack,
        outgoingAnalysis: makeAnalysis("a", { bpm: 92, beatConfidence: 0.15 }),
        incomingAnalysis: makeAnalysis("b", { bpm: 138, beatConfidence: 0.18 }),
        preset,
        mixPlusEnabled: true,
      });
      expect(plan.echoFeedback).toBe(0);
      expect(plan.echoDelaySec).toBe(0);
      expect(["harmonic_blend", "vocal_relay", "energy_glide", "hard_cut", "loop_out_extend"]).toContain(
        plan.move
      );
      expect(plan.initialPlaybackRate).toBe(1.0);
    }
  });

  it("respects user earlyMixWindowSec tuning (0s = never cut early, 22s = early ramp-down jump-in)", () => {
    const outTrack = makeTrack("ramp-a", { durationSecs: 210, bpm: 120 });
    const inTrack = makeTrack("ramp-b", { durationSecs: 200, bpm: 124 }); // +3.3% within ±7% beatlock

    const outAnalysis = makeAnalysis("ramp-a", {
      durationSec: 210,
      outroRampDownSec: 186.0,
      outroDecaySec: 206.0,
      lastVocalSec: 184.0,
    });
    const inAnalysis = makeAnalysis("ramp-b", {
      durationSec: 200,
      bpm: 124,
      firstVocalSec: 7.5,
    });

    // Aggressive tuning (earlyMixWindowSec = 22) jumps in near outroRampDownSec (186s)
    const earlyPlan = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrack,
      outgoingAnalysis: outAnalysis,
      incomingAnalysis: inAnalysis,
      preset: "dynamic",
      mixPlusEnabled: true,
      tuning: { earlyMixWindowSec: 22 },
    });
    expect(earlyPlan.mixOutSec).toBeGreaterThanOrEqual(183);
    expect(earlyPlan.mixOutSec).toBeLessThanOrEqual(188);
    expect(earlyPlan.move).toBe("vocal_relay");
    expect(earlyPlan.initialPlaybackRate).toBeCloseTo(120 / 124, 2);

    // Zero early cut (earlyMixWindowSec = 0) plays full song until natural tail
    const fullSongPlan = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrack,
      outgoingAnalysis: outAnalysis,
      incomingAnalysis: inAnalysis,
      preset: "dynamic",
      mixPlusEnabled: true,
      tuning: { earlyMixWindowSec: 0 },
    });
    expect(fullSongPlan.mixOutSec).toBeGreaterThanOrEqual(195);
  });

  it("ties Track B's firstVocalSec right after Track A's lastVocalSec and trims overly long intros", () => {
    const outTrack = makeTrack("voc-a", { durationSecs: 204, bpm: 120 });
    const inTrack = makeTrack("voc-b", { durationSecs: 200, bpm: 120 });

    // Long 22s instrumental intro on Track B -> trimmed forward on Vocal Relay
    const relayPlan = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrack,
      outgoingAnalysis: makeAnalysis("voc-a", {
        durationSec: 204,
        lastVocalSec: 186.0,
        outroRampDownSec: 187.0,
        outroDecaySec: 202.0,
      }),
      incomingAnalysis: makeAnalysis("voc-b", {
        durationSec: 200,
        introOnsetSec: 0.2,
        firstVocalSec: 22.0,
      }),
      preset: "vocal_relay",
      mixPlusEnabled: true,
    });

    expect(relayPlan.move).toBe("vocal_relay");
    expect(relayPlan.cueInSec).toBeGreaterThan(10); // trimmed long intro!
    const leadToVocal = 22.0 - relayPlan.cueInSec;
    expect(leadToVocal).toBeGreaterThanOrEqual(3.5);
    expect(leadToVocal).toBeLessThanOrEqual(9.0);
  });

  it("protects cold-open vocals on Track B by waiting until Track A's lastVocalSec clears", () => {
    const outTrack = makeTrack("cold-a", { durationSecs: 200, bpm: 120 });
    const inTrack = makeTrack("cold-b", { durationSecs: 200, bpm: 120 });

    const plan = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrack,
      outgoingAnalysis: makeAnalysis("cold-a", {
        durationSec: 200,
        lastVocalSec: 192.0,
        outroRampDownSec: 184.0,
        outroDecaySec: 199.0,
      }),
      incomingAnalysis: makeAnalysis("cold-b", {
        durationSec: 200,
        introOnsetSec: 0.1,
        firstVocalSec: 0.4,
        coldOpen: true,
      }),
      preset: "dynamic",
      mixPlusEnabled: true,
    });

    expect(plan.cueInSec).toBeCloseTo(0.1, 1);
    expect(plan.mixOutSec).toBeGreaterThanOrEqual(191.5);
    expect(plan.crossfadeSecs).toBeLessThanOrEqual(5.0);
  });

  it("never cuts calm or instrumental tracks early even when earlyMixWindowSec is high", () => {
    const calmTrack = makeTrack("calm-a", { durationSecs: 240, bpm: 92 });
    const nextTrack = makeTrack("calm-b", { durationSecs: 210, bpm: 94 });

    const plan = computeMyxerPlan({
      outgoing: calmTrack,
      incoming: nextTrack,
      outgoingAnalysis: makeAnalysis("calm-a", {
        durationSec: 240,
        bpm: 92,
        bodyEnergy: 38, // calm acoustic / ambient track
        outroEnergy: 30,
        outroRampDownSec: 218.0,
        outroDecaySec: 226.0, // 14s quiet acoustic tail -> must NOT be chopped!
        lastVocalSec: null, // instrumental
      }),
      incomingAnalysis: makeAnalysis("calm-b", { durationSec: 210, bpm: 94 }),
      preset: "dynamic",
      mixPlusEnabled: true,
      tuning: { earlyMixWindowSec: 22 },
    });

    // Calm track plays all the way to its natural end minus crossfadeSecs (never cut 14-22s early)
    expect(plan.mixOutSec).toBeGreaterThanOrEqual(240 - plan.crossfadeSecs - 2.0);
  });

  it("migrates legacy vinyl_organic preset in localStorage seamlessly to velvet_fade", () => {
    localStorage.setItem(MYXER_PRESET_STORAGE_KEY, "vinyl_organic");
    expect(loadSavedMyxerPreset()).toBe("velvet_fade");
  });
});
