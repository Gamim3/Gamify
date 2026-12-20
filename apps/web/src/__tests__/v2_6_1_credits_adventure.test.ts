import { describe, expect, it } from "vitest";
import {
  camelotHarmonicDistance,
  generateMultiStopSonicAdventure,
} from "../lib/radioEngine";
import type { Track } from "../types/music";

type TrackWithKey = Track & { initialKey?: string };

function makeTrack(overrides: Partial<TrackWithKey> & { id: string }): TrackWithKey {
  return {
    title: `Track ${overrides.id}`,
    artist: `Artist ${overrides.id}`,
    album: `Album ${overrides.id}`,
    durationSecs: 210,
    genre: "Electronic",
    bpm: 120,
    mood: "Energize",
    palette: ["#6366f1", "#4c1d95", "#0f172a"],
    source: "navidrome",
    ...overrides,
  };
}

/** Builds a rich library spanning 80..170 BPM in 5 BPM increments with varied genres and Camelot keys. */
function buildTestLibrary(): TrackWithKey[] {
  const tracks: TrackWithKey[] = [];
  const genres = ["Ambient", "Lo-Fi", "Synthwave", "House", "Techno", "DnB"];
  const keys = ["8A", "9A", "10A", "11A", "12A", "1A", "2A", "3A", "4A", "5A", "6A", "7A"];

  for (let i = 0; i < 19; i++) {
    const bpm = 80 + i * 5; // 80, 85, 90, ..., 170
    const genre = genres[Math.min(genres.length - 1, Math.floor((i / 19) * genres.length))];
    const mood =
      bpm <= 95
        ? "Relax"
        : bpm <= 115
          ? "Late Night"
          : bpm <= 140
            ? "Energize"
            : "Workout";
    tracks.push(
      makeTrack({
        id: `t-${bpm}`,
        title: `Pulse ${bpm}`,
        artist: `Producer ${i + 1}`,
        bpm,
        genre,
        mood,
        initialKey: keys[i % keys.length],
      })
    );
  }
  return tracks;
}

describe("v2.6.1 Multi-Stop Sonic Adventure", () => {
  it("validates waypoint count (must be 2–4 distinct tracks)", () => {
    const library = buildTestLibrary();
    expect(() => generateMultiStopSonicAdventure([], library)).toThrow(/2 and 4/);
    expect(() => generateMultiStopSonicAdventure([library[0]], library)).toThrow(/2 and 4/);
    expect(() =>
      generateMultiStopSonicAdventure(library.slice(0, 5), library)
    ).toThrow(/2 and 4/);
    expect(() =>
      generateMultiStopSonicAdventure([library[0], library[0]], library)
    ).toThrow(/distinct/);
  });

  it("computes circular Camelot harmonic distances accurately", () => {
    expect(camelotHarmonicDistance("8A", "8A")).toBe(0);
    expect(camelotHarmonicDistance("8A", "9A")).toBe(1);
    expect(camelotHarmonicDistance("8A", "8B")).toBe(1);
    expect(camelotHarmonicDistance("12A", "1A")).toBe(1);
    expect(camelotHarmonicDistance("12A", "1B")).toBe(2);
    expect(camelotHarmonicDistance("1A", "7B")).toBe(7);
  });

  it("interpolates a 2-waypoint journey with smooth monotonic BPM progression", () => {
    const library = buildTestLibrary();
    const start = library.find((t) => t.bpm === 80)!;
    const end = library.find((t) => t.bpm === 140)!;

    const result = generateMultiStopSonicAdventure([start, end], library, {
      tracksPerLeg: 3,
    });

    expect(result.legs).toHaveLength(1);
    expect(result.tracks[0].id).toBe(start.id);
    expect(result.tracks[result.tracks.length - 1].id).toBe(end.id);
    expect(result.tracks).toHaveLength(5);
    expect(result.legs[0].bridgeTracks).toHaveLength(3);

    // BPM should progress smoothly upward from 80 -> ~95 -> ~110 -> ~125 -> 140
    const bpms = result.tracks.map((t) => t.bpm!);
    for (let i = 1; i < bpms.length; i++) {
      expect(bpms[i]).toBeGreaterThanOrEqual(bpms[i - 1]);
    }
    expect(bpms[0]).toBe(80);
    expect(bpms[bpms.length - 1]).toBe(140);
  });

  it("interpolates a 3-waypoint peak-and-cooldown arc (80 -> 160 -> 90 BPM) without duplicates", () => {
    const library = buildTestLibrary();
    const w0 = library.find((t) => t.bpm === 80)!;
    const w1 = library.find((t) => t.bpm === 160)!;
    const w2 = library.find((t) => t.bpm === 90)!;

    const result = generateMultiStopSonicAdventure([w0, w1, w2], library, {
      tracksPerLeg: 3,
    });

    expect(result.legs).toHaveLength(2);
    // 3 waypoints + 3 bridges on leg 0 + 3 bridges on leg 1 = 9 tracks
    expect(result.tracks).toHaveLength(9);

    // Waypoints appear in exact order at indices 0, 4, 8
    expect(result.tracks[0].id).toBe(w0.id);
    expect(result.tracks[4].id).toBe(w1.id);
    expect(result.tracks[8].id).toBe(w2.id);

    // Strictly unique track IDs across the entire journey
    const uniqueIds = new Set(result.tracks.map((t) => t.id));
    expect(uniqueIds.size).toBe(result.tracks.length);

    // Leg 0 rises smoothly (80 -> 160)
    const leg0Bpms = result.legs[0].tracks.map((t) => t.bpm!);
    for (let i = 1; i < leg0Bpms.length; i++) {
      expect(leg0Bpms[i]).toBeGreaterThanOrEqual(leg0Bpms[i - 1]);
    }

    // Leg 1 descends smoothly (160 -> 90)
    const leg1Bpms = result.legs[1].tracks.map((t) => t.bpm!);
    for (let i = 1; i < leg1Bpms.length; i++) {
      expect(leg1Bpms[i]).toBeLessThanOrEqual(leg1Bpms[i - 1]);
    }
  });

  it("interpolates a 4-waypoint journey with deduplication and respects maxTotal", () => {
    const library = buildTestLibrary();
    const w0 = library.find((t) => t.bpm === 80)!;
    const w1 = library.find((t) => t.bpm === 110)!;
    const w2 = library.find((t) => t.bpm === 140)!;
    const w3 = library.find((t) => t.bpm === 170)!;

    // Duplicate entries in library should never cause repeated tracks in output
    const duplicatedLibrary = [...library, ...library];

    const full = generateMultiStopSonicAdventure([w0, w1, w2, w3], duplicatedLibrary, {
      tracksPerLeg: 2,
    });

    expect(full.legs).toHaveLength(3);
    expect(full.tracks).toHaveLength(10); // 4 waypoints + 3*2 bridges
    expect(new Set(full.tracks.map((t) => t.id)).size).toBe(10);

    // Verify monotonic progression across all 4 waypoints (80 -> 110 -> 140 -> 170)
    const bpms = full.tracks.map((t) => t.bpm!);
    for (let i = 1; i < bpms.length; i++) {
      expect(bpms[i]).toBeGreaterThanOrEqual(bpms[i - 1]);
    }

    // Verify maxTotal caps total length while preserving all 4 waypoints
    const capped = generateMultiStopSonicAdventure([w0, w1, w2, w3], duplicatedLibrary, {
      tracksPerLeg: 4,
      maxTotal: 7,
    });
    expect(capped.tracks).toHaveLength(7);
    expect(new Set(capped.tracks.map((t) => t.id)).size).toBe(7);
    expect(capped.tracks.map((t) => t.id)).toEqual(
      expect.arrayContaining([w0.id, w1.id, w2.id, w3.id])
    );
  });

  it("prefers harmonically compatible Camelot & genre matches when BPMs tie", () => {
    const start = makeTrack({
      id: "start",
      bpm: 100,
      genre: "Synthwave",
      mood: "Late Night",
      initialKey: "8A",
    });
    const end = makeTrack({
      id: "end",
      bpm: 120,
      genre: "Synthwave",
      mood: "Late Night",
      initialKey: "9A",
    });
    const harmonicMatch = makeTrack({
      id: "harmonic",
      artist: "Artist H",
      bpm: 110,
      genre: "Synthwave",
      mood: "Late Night",
      initialKey: "8A",
    });
    const clashingTrack = makeTrack({
      id: "clash",
      artist: "Artist C",
      bpm: 110,
      genre: "Heavy Metal",
      mood: "Workout",
      initialKey: "2B",
    });

    const result = generateMultiStopSonicAdventure(
      [start, end],
      [start, end, clashingTrack, harmonicMatch],
      { tracksPerLeg: 1 }
    );

    expect(result.tracks.map((t) => t.id)).toEqual(["start", "harmonic", "end"]);
  });
});
