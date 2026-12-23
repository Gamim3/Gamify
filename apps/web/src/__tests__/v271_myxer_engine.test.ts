import { createElement } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpNextQueueList } from "../components/UpNextQueueList";
import {
  analyzeTrackPcmForMyxer,
  computeCamelotDistance,
  computeMyxerPlan,
  detectBeatGridOffsetSec,
  extractVocalBoundsFromLyrics,
  getCachedMyxerAnalysis,
  isConsecutiveAlbumTransition,
  resetMyxerCacheForTest,
  resolveMyxerTempoMatch,
  saveCachedMyxerAnalysis,
} from "../lib/myxerEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import type { LyricLine, MyxerTrackAnalysis, Track } from "../types/music";

function makeTrack(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id,
    title: `Track ${id}`,
    artist: "Test Artist",
    album: "Test Album",
    albumId: "alb-1",
    trackNumber: 1,
    discNumber: 1,
    durationSecs: 200,
    bpm: 120,
    camelotKey: "8A",
    palette: ["#1e1b4b", "#312e81", "#4c1d95"],
    source: "navidrome",
    ...overrides,
  };
}

/** Generates a mono synthetic click-track PCM buffer at exact BPM & phase offset. */
function makeClickTrackPcm(
  bpm: number,
  offsetSec: number,
  durationSec = 8,
  sampleRate = 8000
): Float32Array {
  const total = Math.floor(durationSec * sampleRate);
  const pcm = new Float32Array(total);
  const periodSec = 60 / bpm;
  for (let t = offsetSec; t < durationSec; t += periodSec) {
    const startIdx = Math.floor(t * sampleRate);
    const clickLen = Math.floor(0.025 * sampleRate);
    for (let i = 0; i < clickLen && startIdx + i < total; i++) {
      // Short sharp kick impulse
      pcm[startIdx + i] = Math.exp(-i / (clickLen * 0.25)) * Math.sin(i * 0.25);
    }
  }
  return pcm;
}

describe("Gamify Myxer (AutoMix v2) Engine", () => {
  beforeEach(() => {
    localStorage.clear();
    resetMyxerCacheForTest();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("detects exact beatgrid downbeat offset from synthetic 120 BPM click-track PCM", () => {
    const expectedOffset = 0.18;
    const pcm = makeClickTrackPcm(120, expectedOffset, 8, 8000);
    const detected = detectBeatGridOffsetSec(pcm, 8000, 120);
    expect(Math.abs(detected - expectedOffset)).toBeLessThan(0.03);
  });

  it("resolves half-time & double-time BPM cleanly (75 <-> 150 BPM) and respects preset stretch caps", () => {
    const halfDouble = resolveMyxerTempoMatch(75, 150, 0.05);
    expect(halfDouble.isHalfOrDoubleTime).toBe(true);
    expect(halfDouble.withinStretchCap).toBe(true);
    expect(halfDouble.initialPlaybackRate).toBeCloseTo(1.0, 2);

    const vinylClamped = resolveMyxerTempoMatch(126, 120, 0.03); // +5% exceeds vinyl 3% cap
    expect(vinylClamped.withinStretchCap).toBe(false);
    expect(vinylClamped.initialPlaybackRate).toBe(1.0);

    const clubAllowed = resolveMyxerTempoMatch(126, 120, 0.06); // +5% within club 6% cap
    expect(clubAllowed.withinStretchCap).toBe(true);
    expect(clubAllowed.initialPlaybackRate).toBeCloseTo(1.05, 2);
  });

  it("respects gapless playback for consecutive same-album tracks in order, but mixes when shuffled", () => {
    const t1 = makeTrack("a1", { albumId: "alb-concept", trackNumber: 1 });
    const t2 = makeTrack("a2", { albumId: "alb-concept", trackNumber: 2 });

    expect(isConsecutiveAlbumTransition(t1, t2, false)).toBe(true);
    expect(isConsecutiveAlbumTransition(t1, t2, true)).toBe(false);

    const gaplessPlan = computeMyxerPlan({
      outgoing: t1,
      incoming: t2,
      preset: "dynamic",
      shuffleEnabled: false,
    });
    expect(gaplessPlan.move).toBe("gapless_album");
    expect(gaplessPlan.crossfadeSecs).toBe(0);
    expect(gaplessPlan.label).toBe("Gapless Album");

    const shuffledPlan = computeMyxerPlan({
      outgoing: t1,
      incoming: t2,
      preset: "dynamic",
      shuffleEnabled: true,
    });
    expect(shuffledPlan.move).toBe("harmonic_blend");
    expect(shuffledPlan.crossfadeSecs).toBeGreaterThan(0);
  });

  it("computes Camelot harmonic distance and selects adaptive moves across presets", () => {
    expect(computeCamelotDistance("8A", "8A")).toBe(0);
    expect(computeCamelotDistance("8A", "9A")).toBe(1);
    expect(computeCamelotDistance("8A", "8B")).toBe(1);
    expect(computeCamelotDistance("8A", "2A")).toBe(6);

    const outTrack = makeTrack("out-1", { albumId: "alb-a", bpm: 122, camelotKey: "8A" });
    const inTrackSameVibe = makeTrack("in-1", { albumId: "alb-b", bpm: 120, camelotKey: "9A" });
    const inTrackClash = makeTrack("in-2", { albumId: "alb-c", bpm: 142, camelotKey: "2B" });

    // Dynamic + harmonic match -> harmonic_blend with downbeat bass swap
    const blendPlan = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrackSameVibe,
      preset: "dynamic",
    });
    expect(blendPlan.move).toBe("harmonic_blend");
    expect(blendPlan.label).toContain("Beatlock");
    expect(blendPlan.postMixReturnBars).toBe(8);
    expect(blendPlan.echoFeedback).toBe(0);

    // Dynamic + large BPM/key clash -> clean zero-echo Ramp-Down Energy Glide (1.0x natural pitch)
    const glidePlan = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrackClash,
      preset: "dynamic",
    });
    expect(glidePlan.move).toBe("energy_glide");
    expect(glidePlan.echoFeedback).toBe(0);
    expect(glidePlan.initialPlaybackRate).toBe(1.0);

    // Velvet Lounge -> pure 1.0x natural pitch Energy Glide
    const velvetPlan = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrackSameVibe,
      preset: "velvet_fade",
    });
    expect(velvetPlan.move).toBe("energy_glide");
    expect(velvetPlan.initialPlaybackRate).toBe(1.0);
    expect(velvetPlan.echoFeedback).toBe(0);

    // Power Drop -> snappy Downbeat Switch
    const dropPlan = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrackClash,
      preset: "power_drop",
    });
    expect(dropPlan.move).toBe("hard_cut");
    expect(dropPlan.echoFeedback).toBe(0);

    // Abrupt ending + compatible pair -> 4-beat Loop-Out Extend
    const abruptOutAnalysis: MyxerTrackAnalysis = {
      trackId: outTrack.id,
      durationSec: 200,
      bpm: 122,
      beatGridOffsetSec: 0.05,
      introPhraseEndSec: 8,
      outroPhraseStartSec: 196,
      firstVocalSec: 12,
      lastVocalSec: 184,
      coldOpen: false,
      abruptEnding: true,
      source: "pcm",
      analyzedAt: Date.now(),
    };
    const loopPlan = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrackSameVibe,
      outgoingAnalysis: abruptOutAnalysis,
      preset: "dynamic",
    });
    expect(loopPlan.move).toBe("loop_out_extend");
    expect(loopPlan.loopBeatCount).toBe(4);
    expect(loopPlan.echoFeedback).toBe(0);
  });

  it("extracts vocal bounds from synced lyrics and applies -5 dB mid-band ducking when vocals overlap", () => {
    const lyrics: LyricLine[] = [
      { timeSec: 1.5, text: "[Instrumental]" },
      { timeSec: 4.0, endSec: 7.5, text: "First sung line" },
      { timeSec: 194.0, endSec: 198.5, text: "Final chorus vocal" },
    ];
    const bounds = extractVocalBoundsFromLyrics(lyrics);
    expect(bounds.firstVocalSec).toBe(4.0);
    expect(bounds.lastVocalSec).toBe(198.5);

    const outTrack = makeTrack("v-out", { albumId: "alb-1", bpm: 120, durationSecs: 200 });
    const inTrack = makeTrack("v-in", { albumId: "alb-2", bpm: 120, durationSecs: 200 });
    const outAnalysis: MyxerTrackAnalysis = {
      trackId: outTrack.id,
      durationSec: 200,
      bpm: 120,
      beatGridOffsetSec: 0,
      introPhraseEndSec: 4,
      outroPhraseStartSec: 194,
      firstVocalSec: 4,
      lastVocalSec: 198.5,
      coldOpen: false,
      abruptEnding: false,
      source: "pcm+lyrics",
      analyzedAt: Date.now(),
    };
    const inAnalysis: MyxerTrackAnalysis = {
      trackId: inTrack.id,
      durationSec: 200,
      bpm: 120,
      beatGridOffsetSec: 0,
      introPhraseEndSec: 2,
      outroPhraseStartSec: 185,
      firstVocalSec: 1.5,
      lastVocalSec: 185,
      coldOpen: false,
      abruptEnding: false,
      source: "pcm+lyrics",
      analyzedAt: Date.now(),
    };

    const plan = computeMyxerPlan({
      outgoing: outTrack,
      incoming: inTrack,
      outgoingAnalysis: outAnalysis,
      incomingAnalysis: inAnalysis,
      preset: "club_smooth",
    });
    expect(plan.vocalDuckDb).toBe(-2.5);
  });

  it("persists and retrieves Myxer PCM analysis from local cache", () => {
    const track = makeTrack("cache-1", { bpm: 124, durationSecs: 210 });
    const pcm = makeClickTrackPcm(124, 0.12, 6, 8000);
    const analysis = analyzeTrackPcmForMyxer(track, pcm, 8000);
    saveCachedMyxerAnalysis(analysis);

    const loaded = getCachedMyxerAnalysis("cache-1", 210);
    expect(loaded).not.toBeNull();
    expect(loaded?.bpm).toBe(124);
    expect(loaded?.source).toBe("pcm");
  });

  it("renders the subtle Next Mix telemetry pill in UpNextQueueList when Myxer mode is active", () => {
    const q = [makeTrack("q1", { albumId: "alb-1" }), makeTrack("q2", { albumId: "alb-2" })];
    useEmifyStore.setState({
      transitionMode: "myxer",
      myxerPreset: "dynamic",
      nextMyxerPreview: {
        move: "harmonic_blend",
        preset: "dynamic",
        label: "8-bar Bass Swap · +1.7% BPM",
        bpmDeltaPct: 1.7,
        incomingTrackId: "q2",
      },
    });

    render(
      createElement(UpNextQueueList, {
        queue: q,
        activeIndex: 0,
        activeTrackId: "q1",
        isPlaying: true,
        onPlayIndex: vi.fn(),
        onReorder: vi.fn(),
        onRemove: vi.fn(),
        onOpenContextMenu: vi.fn(),
      })
    );

    const pill = screen.getByTestId("queue-myxer-next-mix-pill");
    expect(pill).toHaveTextContent(/Next Mix:/i);
    expect(pill).toHaveTextContent(/8-bar Bass Swap/i);

    // Switching back to auto_mix hides the Myxer pill cleanly
    act(() => {
      useEmifyStore.getState().setTransitionMode("auto_mix");
    });
    expect(screen.queryByTestId("queue-myxer-next-mix-pill")).toBeNull();
  });
});
