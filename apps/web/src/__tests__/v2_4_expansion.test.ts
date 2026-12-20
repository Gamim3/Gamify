import { describe, expect, it } from "vitest";
import {
  buildTransitionPath,
  camelotCompatibility,
  generateMoodDeepMix,
  normalizeToCamelot,
} from "../lib/deepMixEngine";
import { computeWrappedStats } from "../components/WrappedStoryModal";
import type { ServerConfig, Track } from "../types/music";

function makeTrack(overrides: Partial<Track> & { id: string }): Track {
  return {
    title: `Track ${overrides.id}`,
    artist: "Test Artist",
    album: "Test Album",
    durationSecs: 200,
    source: "navidrome",
    starred: false,
    plays: 0,
    palette: ["#1e1b4b", "#312e81", "#4c1d95"],
    ...overrides,
  };
}

const dummyConfig: ServerConfig = {
  navidromeUrl: "https://music.example.com",
  username: "tester",
  password: "",
  companionUrl: "",
  demoMode: false,
};

describe("v2.4.0 Expansion — Deep Mixes & Camelot Engine", () => {
  it("normalizes standard musical keys and Camelot keys accurately", () => {
    expect(normalizeToCamelot("8A")).toBe("8A");
    expect(normalizeToCamelot("12b")).toBe("12B");
    expect(normalizeToCamelot("A minor")).toBe("8A");
    expect(normalizeToCamelot("Am")).toBe("8A");
    expect(normalizeToCamelot("C major")).toBe("8B");
    expect(normalizeToCamelot("F#m")).toBe("11A");
    expect(normalizeToCamelot("unknown")).toBeNull();
  });

  it("computes Camelot compatibility including wrap-around 12A <-> 1A", () => {
    expect(camelotCompatibility("8A", "8A")).toBe("exact");
    expect(camelotCompatibility("8A", "8B")).toBe("relative");
    expect(camelotCompatibility("8A", "9A")).toBe("adjacent");
    expect(camelotCompatibility("12A", "1A")).toBe("adjacent");
    expect(camelotCompatibility("1B", "12B")).toBe("adjacent");
    expect(camelotCompatibility("2A", "7B")).toBe("neutral");
  });

  it("generates mood-targeted mixes and annotates harmonic/BPM transitions", () => {
    const library: Track[] = [
      makeTrack({ id: "t1", title: "Club Anthem", genre: "Techno", bpm: 132 }),
      makeTrack({ id: "t2", title: "Peak Time", genre: "EDM", bpm: 130 }),
      makeTrack({ id: "t3", title: "Midnight Piano", genre: "Ambient Piano", bpm: 70 }),
      makeTrack({ id: "t4", title: "Soft Folk", genre: "Acoustic Folk", bpm: 78 }),
      makeTrack({ id: "t5", title: "Upbeat House", genre: "House Dance", bpm: 124 }),
    ];

    const highEnergy = generateMoodDeepMix(library, {
      energy: 92,
      valence: 75,
      danceability: 88,
      acousticness: 10,
      count: 4,
      harmonicOrder: true,
    });
    expect(highEnergy.length).toBe(4);
    // High-energy techno/EDM/house tracks should rank ahead of Midnight Piano
    expect(highEnergy.map((i) => i.track.id)).toContain("t1");
    expect(highEnergy.map((i) => i.track.id)).toContain("t2");
    expect(highEnergy[0].transitionFromPrev).toBeUndefined();
    expect(highEnergy[1].transitionFromPrev).toBeDefined();
    expect(typeof highEnergy[1].transitionFromPrev?.bpmDelta).toBe("number");

    const chill = generateMoodDeepMix(library, {
      energy: 15,
      valence: 45,
      danceability: 25,
      acousticness: 95,
      count: 4,
      harmonicOrder: false,
    });
    expect(chill[0].track.id === "t3" || chill[0].track.id === "t4").toBe(true);
  });

  it("builds a local Song-to-Song Transition Path from start to end without duplicates", async () => {
    const library: Track[] = [
      makeTrack({ id: "start", title: "Quiet Intro", genre: "Ambient", bpm: 72 }),
      makeTrack({ id: "mid1", title: "Warm Chill", genre: "Indie Soul", bpm: 92 }),
      makeTrack({ id: "mid2", title: "Groove", genre: "Funk Disco", bpm: 112 }),
      makeTrack({ id: "mid3", title: "Electro Drive", genre: "Synthwave", bpm: 124 }),
      makeTrack({ id: "end", title: "Rave Finale", genre: "Techno", bpm: 138 }),
    ];

    const result = await buildTransitionPath(
      library[0],
      library[4],
      5,
      library,
      dummyConfig,
      false
    );

    expect(result.source).toBe("local");
    expect(result.items.length).toBe(5);
    expect(result.items[0].track.id).toBe("start");
    expect(result.items[result.items.length - 1].track.id).toBe("end");
    const uniqueIds = new Set(result.items.map((i) => i.track.id));
    expect(uniqueIds.size).toBe(5);
  });
});

describe("v2.4.0 Expansion — Wrapped / Year-in-Review Stats", () => {
  const now = Date.now();
  const recentIso = new Date(now - 5 * 86_400_000).toISOString();
  const oldIso = new Date(now - 120 * 86_400_000).toISOString();

  const tracks: Track[] = [
    makeTrack({
      id: "w1",
      title: "Lossless Favorite",
      artist: "Daft Punk",
      genre: "Electronic",
      bpm: 122,
      suffix: "flac",
      durationSecs: 240,
      plays: 15,
      lastPlayed: recentIso,
    }),
    makeTrack({
      id: "w2",
      title: "Older Classic",
      artist: "Boards of Canada",
      genre: "Ambient",
      bpm: 98,
      suffix: "flac",
      durationSecs: 300,
      plays: 10,
      lastPlayed: oldIso,
    }),
    makeTrack({
      id: "w3",
      title: "Unplayed Track",
      artist: "Nobody",
      genre: "Pop",
      suffix: "mp3",
      plays: 0,
    }),
  ];

  it("filters plays by month vs year/all and computes Audiophile personality", () => {
    const month = computeWrappedStats(tracks, "month");
    expect(month.totalPlays).toBe(15);
    expect(month.uniqueArtists).toBe(1);
    expect(month.topArtist?.name).toBe("Daft Punk");
    expect(month.losslessPct).toBe(100);
    expect(month.personality).toBe("Audiophile Purist");

    const all = computeWrappedStats(tracks, "all");
    expect(all.totalPlays).toBe(25);
    expect(all.uniqueArtists).toBe(2);
    expect(all.topTracks.length).toBe(2);
    expect(all.topGenres[0].genre).toBe("Electronic");
  });
});
