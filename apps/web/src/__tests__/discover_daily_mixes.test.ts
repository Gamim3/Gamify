import { beforeEach, describe, expect, it } from "vitest";
import {
  generateDailyMixes,
  loadOrGenerateDailyMixes,
  resetDailyMixesCacheForTest,
  sequenceMixWithFlow,
} from "../lib/dailyMixEngine";
import { recordPersistentSkip, resetSkipMemoryState } from "../lib/skipMemoryStore";
import { toggleDontRecommendArtist, toggleDontRecommendTrack } from "../lib/smartQueueEngine";
import type { Track } from "../types/music";

function makeTrack(idx: number, overrides: Partial<Track> = {}): Track {
  const genres = ["Synthwave", "Indie Rock", "Electronic", "Jazz", "Metal", "Pop"];
  const artists = [
    "Artist Alpha",
    "Artist Beta",
    "Artist Gamma",
    "Artist Delta",
    "Artist Epsilon",
    "Artist Zeta",
    "Artist Eta",
    "Artist Theta",
  ];
  return {
    id: `trk-${idx}`,
    title: `Track ${idx}`,
    artist: artists[idx % artists.length],
    album: `Album ${idx % 5}`,
    durationSecs: 210,
    bpm: 95 + (idx % 6) * 12,
    genre: genres[idx % genres.length],
    coverArtUrl: `https://example.com/art/${idx % 10}.jpg`,
    palette: ["#1e1b4b", "#312e81", "#4c1d95"],
    source: "navidrome",
    ...overrides,
  };
}

describe("Daily Mixes v3 engine", () => {
  beforeEach(() => {
    localStorage.clear();
    resetDailyMixesCacheForTest();
    resetSkipMemoryState();
  });

  it("generates 6 flow-powered daily mixes (Right Now, Daily Discovery, Familiar Comfort, and 3 clusters)", () => {
    const library = Array.from({ length: 48 }, (_, i) =>
      makeTrack(i, {
        starred: i % 4 === 0,
      })
    );

    const mixes = generateDailyMixes(library, { now: new Date("2026-12-19T10:00:00") });
    expect(mixes.length).toBe(6);
    expect(mixes.map((m) => m.kind)).toContain("right_now");
    expect(mixes.map((m) => m.kind)).toContain("daily_discovery");
    expect(mixes.map((m) => m.kind)).toContain("familiar_comfort");
    expect(mixes.filter((m) => m.kind === "cluster").length).toBe(3);

    for (const mix of mixes) {
      expect(mix.trackIds.length).toBeGreaterThan(0);
      expect(mix.coverUrls.length).toBeGreaterThan(0);
    }
  });

  it("strictly excludes Don't Recommend artists and tracks from all mixes", () => {
    const library = Array.from({ length: 30 }, (_, i) => makeTrack(i));
    toggleDontRecommendArtist("Artist Alpha");
    toggleDontRecommendTrack("trk-1");

    try {
      const mixes = generateDailyMixes(library);
      const trackById = new Map(library.map((t) => [t.id, t]));
      for (const mix of mixes) {
        for (const id of mix.trackIds) {
          expect(id).not.toBe("trk-1");
          expect(trackById.get(id)?.artist).not.toBe("Artist Alpha");
        }
      }
    } finally {
      toggleDontRecommendArtist("Artist Alpha");
      toggleDontRecommendTrack("trk-1");
    }
  });

  it("enforces artist spacing (no back-to-back same artist when alternatives exist)", () => {
    const library = Array.from({ length: 24 }, (_, i) => makeTrack(i));
    const sequenced = sequenceMixWithFlow(library, 20);
    expect(sequenced.length).toBe(20);
    for (let i = 1; i < sequenced.length; i++) {
      expect(sequenced[i].artist).not.toBe(sequenced[i - 1].artist);
    }
  });

  it("deprioritizes repeatedly skipped artists via Skip Memory", () => {
    const skippedTrack = makeTrack(0, { artist: "Frequently Skipped", bpm: 120, starred: true });
    const otherTracks = Array.from({ length: 16 }, (_, i) =>
      makeTrack(i + 1, { artist: `Good Artist ${i}`, bpm: 120, starred: true })
    );
    for (let s = 0; s < 5; s++) {
      recordPersistentSkip(skippedTrack);
    }

    const mixes = generateDailyMixes([skippedTrack, ...otherTracks]);
    const familiar = mixes.find((m) => m.kind === "familiar_comfort");
    expect(familiar).toBeDefined();
    // Should not be the opening track of Familiar Comfort
    expect(familiar!.trackIds[0]).not.toBe(skippedTrack.id);
  });

  it("refreshes the Right Now mix automatically when the time-of-day bucket shifts", () => {
    const library = Array.from({ length: 30 }, (_, i) => makeTrack(i));
    const morning = loadOrGenerateDailyMixes(library, { now: new Date("2026-12-19T08:00:00") });
    const morningRightNow = morning.find((m) => m.kind === "right_now");
    expect(morningRightNow?.timeBucket).toBe("morning");

    const night = loadOrGenerateDailyMixes(library, { now: new Date("2026-12-19T23:00:00") });
    const nightRightNow = night.find((m) => m.kind === "right_now");
    expect(nightRightNow?.timeBucket).toBe("night");
  });
});
