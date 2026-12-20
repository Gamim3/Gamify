import { beforeEach, describe, expect, it } from "vitest";
import {
  estimatePerceivedEnergy,
  getMeasuredAcousticEnergy,
  recordLiveAcousticSample,
  resetAcousticEnergyCacheForTest,
} from "../lib/acousticEnergy";
import {
  computeEnergyCurveScore,
  estimateTrackEnergy,
  type EnergyCurveProfile,
} from "../lib/smartQueueEngine";
import type { Track } from "../types/music";

function makeTrack(overrides: Partial<Track>): Track {
  return {
    id: overrides.id ?? "t-1",
    title: overrides.title ?? "Test Track",
    artist: overrides.artist ?? "Test Artist",
    album: overrides.album ?? "Test Album",
    durationSecs: 210,
    palette: ["#111111", "#222222", "#333333"],
    source: "navidrome",
    ...overrides,
  };
}

describe("MIR Psychoacoustic Perceived Energy (BPM-decoupled)", () => {
  beforeEach(() => {
    resetAcousticEnergyCacheForTest();
  });

  it("scores slow heavy metal/bass much higher energy than fast acoustic folk", () => {
    const slowHeavyMetal = makeTrack({
      id: "doom-85",
      title: "Crushing Riff",
      genre: "Doom Metal",
      bpm: 85,
      replayGainTrackDb: -10.5, // ~ -7.5 LUFS (very loud, compressed)
      replayGainTrackPeak: 0.99,
    });

    const fastAcousticFolk = makeTrack({
      id: "folk-145",
      title: "Morning Meadow (Acoustic)",
      genre: "Acoustic Folk",
      bpm: 145,
      replayGainTrackDb: 2.5, // ~ -20.5 LUFS (quiet, dynamic)
      replayGainTrackPeak: 0.85,
    });

    const heavyEnergy = estimatePerceivedEnergy(slowHeavyMetal);
    const folkEnergy = estimatePerceivedEnergy(fastAcousticFolk);

    expect(heavyEnergy).toBeGreaterThanOrEqual(80);
    expect(folkEnergy).toBeLessThanOrEqual(30);
    expect(heavyEnergy - folkEnergy).toBeGreaterThanOrEqual(50);
  });

  it("differentiates loud dense masters from quiet wide-dynamic tracks at the exact same BPM", () => {
    const denseLoud = makeTrack({
      id: "same-bpm-loud",
      title: "Wall of Sound",
      genre: "Indie",
      bpm: 120,
      replayGainTrackDb: -10.0, // -8 LUFS, crest ~8 dB
      replayGainTrackPeak: 0.98,
    });

    const sparseQuiet = makeTrack({
      id: "same-bpm-quiet",
      title: "Gentle Sketch",
      genre: "Indie",
      bpm: 120,
      replayGainTrackDb: 3.0, // -21 LUFS, crest ~19 dB
      replayGainTrackPeak: 0.8,
    });

    expect(estimatePerceivedEnergy(denseLoud)).toBeGreaterThan(
      estimatePerceivedEnergy(sparseQuiet) + 25
    );
  });

  it("rewards slow high-energy tracks over fast low-energy tracks on a High Energy curve", () => {
    const highEnergyCurve: EnergyCurveProfile = {
      presetId: "custom",
      points: [85, 90, 88, 85],
      cycleLength: 16,
    };

    const slowBanger = makeTrack({
      id: "dubstep-84",
      title: "Heavy Bass Drop",
      genre: "Dubstep",
      bpm: 84,
      replayGainTrackDb: -9.5,
      replayGainTrackPeak: 0.99,
    });

    const fastAcoustic = makeTrack({
      id: "acoustic-138",
      title: "Soft Guitar (Unplugged)",
      genre: "Acoustic",
      bpm: 138,
      replayGainTrackDb: 1.8,
      replayGainTrackPeak: 0.82,
    });

    const bangerScore = computeEnergyCurveScore(slowBanger, highEnergyCurve, 1);
    const acousticScore = computeEnergyCurveScore(fastAcoustic, highEnergyCurve, 1);

    expect(bangerScore).toBeGreaterThan(acousticScore + 20);
  });

  it("learns real acoustic energy from live FFT loudness, spectral centroid & flux", () => {
    const track = makeTrack({
      id: "live-fft-track",
      title: "Mystery Track",
      bpm: 90,
    });

    // Feed bright, loud, transient-rich frames (alternating bursts across high & mid bins)
    const brightLoudA = new Uint8Array(64).fill(180);
    const brightLoudB = new Uint8Array(64).fill(235);
    for (let i = 0; i < 6; i++) {
      recordLiveAcousticSample(track.id, i % 2 === 0 ? brightLoudA : brightLoudB);
    }

    const measured = getMeasuredAcousticEnergy(track.id);
    expect(measured).not.toBeNull();
    expect(measured!.energy).toBeGreaterThanOrEqual(75);
    expect(estimateTrackEnergy(track)).toBeGreaterThanOrEqual(70);
  });
});
