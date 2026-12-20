import { beforeEach, describe, expect, it } from "vitest";
import {
  detectDuplicateArtists,
  normalizeArtistFingerprint,
} from "../lib/libraryTools";
import {
  getFlowAnchorWeights,
  getFlowEngineDiagnostics,
  saveFlowAnchorMode,
  saveQueueEngineMode,
} from "../lib/smartQueueFlowEngine";
import type { Track } from "../types/music";

function makeTrack(overrides: Partial<Track> & { id: string }): Track {
  return {
    title: overrides.id,
    artist: "Test Artist",
    album: "Test Album",
    durationSecs: 200,
    palette: ["#8b5cf6", "#4c1d95", "#09090b"],
    source: "navidrome",
    ...overrides,
  };
}

describe("v2.7.0-dev-4.8 — Dual-Anchor Flow Sync & Duplicate Artists Detector", () => {
  beforeEach(() => {
    saveQueueEngineMode("gamify_flow");
    saveFlowAnchorMode("balanced");
  });

  it("modulates Adaptive Dual-Anchor weights by Discovery mode (familiar 75/25, balanced 60/40, discover 40/60, deep_cuts 35/65)", () => {
    expect(getFlowAnchorWeights("balanced", "familiar")).toEqual({
      seedWeight: 0.75,
      liveWeight: 0.25,
    });
    expect(getFlowAnchorWeights("balanced", "balanced")).toEqual({
      seedWeight: 0.6,
      liveWeight: 0.4,
    });
    expect(getFlowAnchorWeights("balanced", "discover")).toEqual({
      seedWeight: 0.4,
      liveWeight: 0.6,
    });
    expect(getFlowAnchorWeights("balanced", "deep_cuts")).toEqual({
      seedWeight: 0.35,
      liveWeight: 0.65,
    });
  });

  it("keeps pinned Stay Close (85/15) and Wander (25/75) locked across Discovery modes", () => {
    expect(getFlowAnchorWeights("lock_vibe", "discover")).toEqual({
      seedWeight: 0.85,
      liveWeight: 0.15,
    });
    expect(getFlowAnchorWeights("wander", "familiar")).toEqual({
      seedWeight: 0.25,
      liveWeight: 0.75,
    });
  });

  it("reports dualAnchorActive=true in gamify_flow and false in gamify_classic/server_native", () => {
    const t1 = makeTrack({ id: "t1", bpm: 120 });
    const t2 = makeTrack({ id: "t2", bpm: 124 });

    saveQueueEngineMode("gamify_flow");
    const flowDiag = getFlowEngineDiagnostics([t1, t2], 0, [t1, t2], [], "discover");
    expect(flowDiag.dualAnchorActive).toBe(true);
    expect(flowDiag.seedWeight).toBeCloseTo(0.4, 2);
    expect(flowDiag.liveWeight).toBeCloseTo(0.6, 2);
    expect(flowDiag.anchorLabel).toBe("Adaptive");

    saveQueueEngineMode("gamify_classic");
    const classicDiag = getFlowEngineDiagnostics([t1, t2], 0, [t1, t2], [], "discover");
    expect(classicDiag.dualAnchorActive).toBe(false);

    saveQueueEngineMode("server_native");
    const nativeDiag = getFlowEngineDiagnostics([t1, t2], 0, [t1, t2], [], "discover");
    expect(nativeDiag.dualAnchorActive).toBe(false);
  });

  it("detects Unicode punctuation duplicate artists like half·alive (U+00B7) vs half•alive (U+2022)", () => {
    expect(normalizeArtistFingerprint("half·alive")).toBe("halfalive");
    expect(normalizeArtistFingerprint("half•alive")).toBe("halfalive");
    expect(normalizeArtistFingerprint("Beyoncé")).toBe("beyonce");

    const tracks = [
      makeTrack({ id: "h1", artist: "half·alive", artistId: "ar-1", path: "/music/h1.flac" }),
      makeTrack({ id: "h2", artist: "half·alive", artistId: "ar-1", path: "/music/h2.flac" }),
      makeTrack({ id: "h3", artist: "half•alive", artistId: "ar-2", path: "/music/h3.flac" }),
      makeTrack({ id: "clean", artist: "Half Moon Run", artistId: "ar-3", path: "/music/m1.flac" }),
    ];

    const groups = detectDuplicateArtists(tracks, [
      { id: "ar-1", name: "half·alive" },
      { id: "ar-2", name: "half•alive" },
      { id: "ar-3", name: "Half Moon Run" },
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe("halfalive");
    expect(groups[0].suggestedName).toBe("half·alive");
    expect(groups[0].variants.map((v) => v.name)).toEqual(["half·alive", "half•alive"]);
    expect(groups[0].tracks).toHaveLength(3);

    // Ignored keys are excluded
    const filtered = detectDuplicateArtists(tracks, [], new Set(["halfalive"]));
    expect(filtered).toHaveLength(0);
  });
});
