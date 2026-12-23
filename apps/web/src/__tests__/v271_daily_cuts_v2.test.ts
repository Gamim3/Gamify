import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildContextualCutsForAlbum,
  buildContextualCutsForArtist,
  computeAdaptiveMixTargetSize,
  generateDailyMixes,
  getDailyMixTune,
  getHiddenDailyMixIds,
  getPinnedDailyMixIds,
  hideDailyMix,
  loadOrGenerateDailyMixes,
  loadOrGenerateWeeklyMonthlyMixes,
  regenerateAllDailyMixes,
  resetDailyMixesCacheForTest,
  restoreHiddenDailyMixes,
  sequenceMixWithFlow,
  setDailyMixTune,
  subscribeDailyMixes,
  swapTrackInDailyMix,
  togglePinDailyMix,
} from "../lib/dailyMixEngine";
import { resetSkipMemoryState } from "../lib/skipMemoryStore";
import {
  cacheSonicMatches,
  clearSonicMatchCache,
  estimateTrackEnergy,
} from "../lib/smartQueueEngine";
import type { Track } from "../types/music";

function makeTrack(idx: number, overrides: Partial<Track> = {}): Track {
  const genres = ["J-Pop", "Synthwave", "Indie Rock", "Electronic", "Jazz", "Acoustic"];
  const moods: Array<Track["mood"]> = ["Energize", "Focus", "Relax", "Workout", "Late Night"];
  const artists = Array.from({ length: 18 }, (_, i) => `Artist ${i + 1}`);
  const decades = [1995, 2004, 2007, 2012, 2018, 2023];
  return {
    id: `v2-trk-${idx}`,
    title: `Song ${idx}`,
    artist: artists[idx % artists.length],
    album: `Album ${(idx % 12) + 1}`,
    albumId: `alb-${(idx % 12) + 1}`,
    durationSecs: 215,
    bpm: 85 + (idx % 10) * 8,
    year: decades[idx % decades.length],
    genre: genres[idx % genres.length],
    mood: moods[idx % moods.length],
    plays: idx % 5 === 0 ? 12 : idx % 3 === 0 ? 5 : idx % 2 === 0 ? 1 : 0,
    starred: idx % 7 === 0,
    coverArtUrl: `https://example.com/v2-art/${idx % 12}.jpg`,
    palette: ["#1e1b4b", "#312e81", "#4c1d95"],
    source: "navidrome",
    ...overrides,
  };
}

function buildRichCatalog(count = 180, nowMs = new Date("2026-12-20T14:00:00").getTime()): Track[] {
  const ninetyDaysAgo = new Date(nowMs - 90 * 86_400_000).toISOString();
  const twoDaysAgo = new Date(nowMs - 2 * 86_400_000).toISOString();
  return Array.from({ length: count }, (_, i) =>
    makeTrack(i, {
      // Ensure plenty of Forgotten Favorites (plays >= 4 & lastPlayed >= 60d ago)
      lastPlayed: i % 4 === 0 ? ninetyDaysAgo : i % 6 === 0 ? twoDaysAgo : undefined,
      // Ensure a rich 2000s decade (>= 10 tracks)
      year: i % 3 === 0 ? 2005 + (i % 4) : 2016 + (i % 8),
    })
  );
}

describe("Daily Cuts Engine v2", () => {
  beforeEach(() => {
    localStorage.clear();
    resetDailyMixesCacheForTest();
    resetSkipMemoryState();
    clearSonicMatchCache();
  });

  afterEach(() => {
    clearSonicMatchCache();
  });

  it("computes dynamic library-adaptive mix target sizes across all tiers and bounds by matchingPoolSize", () => {
    // Small (< 150) -> 25
    expect(computeAdaptiveMixTargetSize(100, 80, "right_now")).toBe(25);
    expect(computeAdaptiveMixTargetSize(100, 12, "right_now")).toBe(12);

    // Medium (150..799) -> 40..55
    const medBroad = computeAdaptiveMixTargetSize(450, 300, "daily_discovery");
    expect(medBroad).toBeGreaterThanOrEqual(40);
    expect(medBroad).toBeLessThanOrEqual(55);

    // Large (800..2999) -> 60..85
    const largeBroad = computeAdaptiveMixTargetSize(1800, 500, "familiar_comfort");
    expect(largeBroad).toBeGreaterThanOrEqual(60);
    expect(largeBroad).toBeLessThanOrEqual(85);

    // Massive (3000+) -> 75..125 broad, 45..75 focused
    const massiveBroad = computeAdaptiveMixTargetSize(6000, 1500, "monthly_discovery");
    expect(massiveBroad).toBeGreaterThanOrEqual(75);
    expect(massiveBroad).toBeLessThanOrEqual(125);

    const massiveFocused = computeAdaptiveMixTargetSize(6000, 1500, "artist_cut");
    expect(massiveFocused).toBeGreaterThanOrEqual(45);
    expect(massiveFocused).toBeLessThanOrEqual(75);
    expect(massiveFocused).toBeLessThan(massiveBroad);

    // Bounded by matchingPoolSize
    expect(computeAdaptiveMixTargetSize(5000, 18, "cluster")).toBe(18);
    expect(computeAdaptiveMixTargetSize(5000, 0, "cluster")).toBe(0);
  });

  it("generates an 8-to-9 behavior-driven Daily Cuts grid with zero cross-mix overlap and runtime in vibeTag", () => {
    const now = new Date("2026-12-20T14:00:00");
    const catalog = buildRichCatalog(180, now.getTime());

    const mixes = generateDailyMixes(catalog, { now });
    expect(mixes.length).toBeGreaterThanOrEqual(8);
    expect(mixes.length).toBeLessThanOrEqual(9);

    const kinds = mixes.map((m) => m.kind);
    expect(kinds).toContain("right_now");
    expect(kinds).toContain("daily_discovery");
    expect(kinds).toContain("familiar_comfort");
    expect(kinds).toContain("artist_cut");
    expect(kinds).toContain("album_cut");
    expect(kinds.filter((k) => k === "cluster").length).toBe(2);
    expect(kinds.filter((k) => k === "wildcard").length).toBe(2);

    // Verify ZERO cross-mix track overlap across all generated cuts
    const seen = new Set<string>();
    for (const mix of mixes) {
      expect(mix.trackIds.length).toBeGreaterThan(0);
      expect(mix.totalDurationSecs).toBeGreaterThan(0);
      // vibeTag includes formatted runtime (e.g. "1h 11m" or "54m")
      expect(mix.vibeTag).toMatch(/\b\d+(h( \d+m)?|m)\b/);
      for (const id of mix.trackIds) {
        expect(seen.has(id)).toBe(false);
        seen.add(id);
      }
    }

    // Artist cut blends seed artist tracks with companion artists
    const artistCut = mixes.find((m) => m.kind === "artist_cut")!;
    expect(artistCut.id).toBe("daily-artist-cut");
    expect(artistCut.seedArtist).toBeTruthy();
    const byId = new Map(catalog.map((t) => [t.id, t]));
    const artistCutTracks = artistCut.trackIds.map((id) => byId.get(id)!);
    const seedArtistMatches = artistCutTracks.filter((t) => t.artist === artistCut.seedArtist);
    const companionTracks = artistCutTracks.filter((t) => t.artist !== artistCut.seedArtist);
    expect(seedArtistMatches.length).toBeGreaterThan(0);
    expect(companionTracks.length).toBeGreaterThan(0);

    // Album cut includes seed album anchors + companion tracks from other albums
    const albumCut = mixes.find((m) => m.kind === "album_cut")!;
    expect(albumCut.id).toBe("daily-album-cut");
    expect(albumCut.seedAlbumId).toBeTruthy();
    const albumCutTracks = albumCut.trackIds.map((id) => byId.get(id)!);
    expect(albumCutTracks.some((t) => t.albumId === albumCut.seedAlbumId)).toBe(true);
    expect(albumCutTracks.some((t) => t.albumId !== albumCut.seedAlbumId)).toBe(true);
  });

  it("rotates fresh tracks across days via 7-day exposure memory (gamify_daily_cuts_exposure_v2)", () => {
    const day1 = new Date("2026-12-20T14:00:00");
    const day2 = new Date("2026-12-21T14:00:00");
    const catalog = buildRichCatalog(750, day1.getTime());

    const mixesDay1 = generateDailyMixes(catalog, { now: day1 });
    const rawLog = localStorage.getItem("gamify_daily_cuts_exposure_v2");
    expect(rawLog).toBeTruthy();
    const parsedLog = JSON.parse(rawLog!);
    expect(Array.isArray(parsedLog["2026-12-20"])).toBe(true);
    expect(parsedLog["2026-12-20"].length).toBeGreaterThan(0);

    const day1Set = new Set(mixesDay1.flatMap((m) => m.trackIds));
    const mixesDay2 = generateDailyMixes(catalog, { now: day2 });
    const day2Tracks = mixesDay2.flatMap((m) => m.trackIds);

    // Substantial fresh rotation on day 2 (unexposed tracks favored over -28 penalized day-1 tracks)
    const freshOnDay2 = day2Tracks.filter((id) => !day1Set.has(id));
    expect(freshOnDay2.length).toBeGreaterThan(day2Tracks.length * 0.4);
  });

  it("enforces canonical translated artist cooldown in sequenceMixWithFlow (初音ミク <-> Hatsune Miku)", () => {
    const candidates: Track[] = [
      makeTrack(1, { id: "miku-jp-1", artist: "初音ミク", bpm: 124, genre: "J-Pop" }),
      makeTrack(2, { id: "miku-en-1", artist: "Hatsune Miku", bpm: 124, genre: "J-Pop" }),
      makeTrack(3, { id: "miku-collab", artist: "初音ミク feat. Kagamine Rin", bpm: 124, genre: "J-Pop" }),
      makeTrack(4, { id: "other-1", artist: "Yoasobi", bpm: 124, genre: "J-Pop" }),
      makeTrack(5, { id: "other-2", artist: "Ado", bpm: 125, genre: "J-Pop" }),
      makeTrack(6, { id: "other-3", artist: "Yorushika", bpm: 123, genre: "J-Pop" }),
      makeTrack(7, { id: "other-4", artist: "Kenshi Yonezu", bpm: 124, genre: "J-Pop" }),
      makeTrack(8, { id: "other-5", artist: "Eve", bpm: 125, genre: "J-Pop" }),
    ];

    const sequenced = sequenceMixWithFlow(candidates, 8);
    expect(sequenced).toHaveLength(8);

    const isMiku = (t: Track) =>
      t.artist.includes("初音ミク") || t.artist.toLowerCase().includes("hatsune miku");

    for (let i = 1; i < sequenced.length; i++) {
      //初音ミク and Hatsune Miku must NEVER play back-to-back
      expect(isMiku(sequenced[i]) && isMiku(sequenced[i - 1])).toBe(false);
    }
  });

  it("weaves AudioMuse-AI cached sonic matches into Daily Discovery even for untagged tracks", () => {
    const now = new Date("2026-12-20T14:00:00");
    const catalog = buildRichCatalog(80, now.getTime());
    const lovedSeed = catalog.find((t) => t.starred && (t.plays ?? 0) >= 5)!;
    const untaggedSonicGem = makeTrack(999, {
      id: "audiomuse-untagged-gem",
      artist: "Sonic Neighbor Artist",
      genre: undefined,
      mood: undefined,
      plays: 0,
      starred: false,
    });
    const fullCatalog = [...catalog, untaggedSonicGem];
    cacheSonicMatches(lovedSeed.id, [untaggedSonicGem]);

    const mixes = generateDailyMixes(fullCatalog, { now });
    const discovery = mixes.find((m) => m.kind === "daily_discovery")!;
    expect(discovery.trackIds).toContain("audiomuse-untagged-gem");
  });

  it("generates and caches 4 Weekly & Monthly cuts by ISO week (YYYY-Www) and month (YYYY-MM)", () => {
    const week1 = new Date("2026-12-16T12:00:00"); // 2026-W51, 2026-12
    const sameWeek = new Date("2026-12-18T12:00:00"); // 2026-W51, 2026-12
    const nextWeekSameMonth = new Date("2026-12-23T12:00:00"); // 2026-W52, 2026-12
    const catalog = buildRichCatalog(160, week1.getTime());

    const wm1 = loadOrGenerateWeeklyMonthlyMixes(catalog, { now: week1 });
    expect(wm1).toHaveLength(4);
    expect(wm1.map((m) => m.kind)).toEqual([
      "weekly_discovery",
      "weekly_comfort",
      "monthly_discovery",
      "monthly_comfort",
    ]);
    expect(wm1[0].generatedDate).toMatch(/^\d{4}-W\d{2}$/);
    expect(wm1[2].generatedDate).toBe("2026-12");

    // Same week returns exact cached mixes
    const wmSame = loadOrGenerateWeeklyMonthlyMixes(catalog, { now: sameWeek });
    expect(wmSame[0].trackIds).toEqual(wm1[0].trackIds);
    expect(wmSame[2].trackIds).toEqual(wm1[2].trackIds);

    // Next week refreshes weekly cuts while keeping monthly cuts cached
    const wmNextWeek = loadOrGenerateWeeklyMonthlyMixes(catalog, { now: nextWeekSameMonth });
    expect(wmNextWeek[0].generatedDate).not.toBe(wm1[0].generatedDate);
    expect(wmNextWeek[2].generatedDate).toBe("2026-12");
    expect(wmNextWeek[2].trackIds).toEqual(wm1[2].trackIds);
  });

  it("supports per-mix Tune, Pin (sorting & refresh protection), Hide/Restore, and single-track Swap", () => {
    const now = new Date("2026-12-20T14:00:00");
    // Build catalog with strong contrast between chill/familiar and hype/fresh tracks
    const catalog: Track[] = [
      ...Array.from({ length: 50 }, (_, i) =>
        makeTrack(i, {
          id: `chill-fam-${i}`,
          artist: `Chill Artist ${i % 15}`,
          bpm: 78 + (i % 10),
          mood: "Relax",
          genre: "Ambient",
          plays: 18,
          starred: true,
        })
      ),
      ...Array.from({ length: 50 }, (_, i) =>
        makeTrack(100 + i, {
          id: `hype-fresh-${i}`,
          artist: `Hype Artist ${i % 15}`,
          bpm: 142 + (i % 14),
          mood: "Workout",
          genre: "Electronic",
          plays: 0,
          starred: false,
        })
      ),
    ];

    let notifications = 0;
    const unsub = subscribeDailyMixes(() => {
      notifications++;
    });

    const initial = loadOrGenerateDailyMixes(catalog, { now });
    expect(initial.length).toBeGreaterThanOrEqual(6);

    // 1. Tune: Chill + Familiar vs Hype + Fresh shifts avgEnergy & familiarity
    const targetId = "daily-discovery";
    expect(getDailyMixTune(targetId)).toEqual({ discovery: "balanced", energy: "auto" });

    const chillMixes = setDailyMixTune(
      targetId,
      { discovery: "familiar", energy: "chill" },
      catalog,
      now
    );
    const chillCut = chillMixes.find((m) => m.id === targetId)!;
    expect(getDailyMixTune(targetId)).toEqual({ discovery: "familiar", energy: "chill" });

    const hypeMixes = setDailyMixTune(
      targetId,
      { discovery: "fresh", energy: "hype" },
      catalog,
      now
    );
    const hypeCut = hypeMixes.find((m) => m.id === targetId)!;
    expect(hypeCut.avgEnergy).toBeGreaterThan(chillCut.avgEnergy);
    expect(hypeCut.avgBpm!).toBeGreaterThan(chillCut.avgBpm!);

    // 2. Pin: sorts pinned mix first AND protects it from regenerateAllDailyMixes
    const pinTarget = hypeMixes[hypeMixes.length - 1];
    const pinnedSnapshotIds = [...pinTarget.trackIds];
    const pinnedIds = togglePinDailyMix(pinTarget.id);
    expect(pinnedIds).toContain(pinTarget.id);
    expect(getPinnedDailyMixIds()).toContain(pinTarget.id);

    const afterRegen = regenerateAllDailyMixes(catalog, now);
    expect(afterRegen[0].id).toBe(pinTarget.id);
    expect(afterRegen[0].pinned).toBe(true);
    expect(afterRegen[0].trackIds).toEqual(pinnedSnapshotIds);

    // 3. Hide & Restore
    hideDailyMix("daily-familiar");
    expect(getHiddenDailyMixIds()).toContain("daily-familiar");
    restoreHiddenDailyMixes();
    expect(getHiddenDailyMixIds()).toEqual([]);

    // 4. Single-track Swap: replaces in-place with an unused track, no duplicates
    const swapMix = afterRegen[0];
    const originalTrackId = swapMix.trackIds[2];
    const replacement = swapTrackInDailyMix(swapMix.id, originalTrackId, catalog);
    expect(replacement).not.toBeNull();
    expect(replacement!.id).not.toBe(originalTrackId);

    const reloaded = loadOrGenerateDailyMixes(catalog, { now });
    const updatedMix = reloaded.find((m) => m.id === swapMix.id)!;
    expect(updatedMix.trackIds[2]).toBe(replacement!.id);
    expect(updatedMix.trackIds).not.toContain(originalTrackId);
    expect(new Set(updatedMix.trackIds).size).toBe(updatedMix.trackIds.length);

    expect(notifications).toBeGreaterThan(0);
    unsub();
  });

  it("builds 0..3 contextual cuts for Artist & Album pages with existing cut badges and zero-clutter guard", () => {
    const now = new Date("2026-12-20T14:00:00");
    const artistTracks = Array.from({ length: 10 }, (_, i) =>
      makeTrack(i, {
        id: `yoa-${i}`,
        artist: "Yoasobi",
        album: "The Book",
        albumId: "alb-the-book",
        genre: "J-Pop",
        year: 2021,
        bpm: 126,
        plays: i < 4 ? 15 : 1,
        starred: i < 3,
      })
    );
    const otherTracks = Array.from({ length: 40 }, (_, i) =>
      makeTrack(100 + i, {
        id: `comp-${i}`,
        artist: `Companion ${i % 10}`,
        album: `Comp Album ${i % 5}`,
        albumId: `alb-comp-${i % 5}`,
        genre: "J-Pop",
        year: 2020 + (i % 4),
        bpm: 122 + (i % 8),
        plays: i % 3,
      })
    );
    const allTracks = [...artistTracks, ...otherTracks];
    const existingMixes = generateDailyMixes(allTracks, { now });

    // Artist page: 3 cuts (existing cut with badge + "& Friends" + "Deep Cuts")
    const artistCuts = buildContextualCutsForArtist("Yoasobi", artistTracks, allTracks, {
      existingMixes,
      isTopArtist: true,
      now,
    });
    expect(artistCuts.length).toBeGreaterThanOrEqual(2);
    expect(artistCuts.length).toBeLessThanOrEqual(3);
    expect(artistCuts.some((c) => c.title === "Yoasobi & Friends")).toBe(true);
    expect(artistCuts.some((c) => c.title === "Yoasobi Deep Cuts")).toBe(true);
    for (const c of artistCuts) {
      expect(c.contextBadge).toBeTruthy();
    }

    // Zero-clutter guard on artist with no tracks & no existing match
    expect(
      buildContextualCutsForArtist("Nonexistent Artist", [], allTracks, { existingMixes })
    ).toEqual([]);

    // Album page: 2..3 cuts (existing cut + "Inspired by The Book" + "J-Pop Sonic Match")
    const albumCuts = buildContextualCutsForAlbum(
      { id: "alb-the-book", name: "The Book", artist: "Yoasobi", year: 2021, genre: "J-Pop" },
      artistTracks,
      allTracks,
      { existingMixes, now }
    );
    expect(albumCuts.length).toBeGreaterThanOrEqual(2);
    expect(albumCuts.length).toBeLessThanOrEqual(3);
    expect(albumCuts.some((c) => c.title === "Inspired by The Book")).toBe(true);
    expect(albumCuts.some((c) => c.title === "J-Pop Sonic Match")).toBe(true);

    // Zero-clutter guard on empty album
    expect(
      buildContextualCutsForAlbum(
        { id: "alb-empty", name: "Empty", artist: "Nobody" },
        [],
        allTracks,
        { existingMixes }
      )
    ).toEqual([]);

    // Sanity check energy helper used in tests
    expect(estimateTrackEnergy(artistTracks[0])).toBeGreaterThan(0);
  });
});
