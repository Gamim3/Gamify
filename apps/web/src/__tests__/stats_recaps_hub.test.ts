import { createElement } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  buildForgottenFavorites,
  buildOnRepeatTracks,
  buildUnplayedGems,
  clearPlayHistory,
  computePeriodRecapSummary,
  filterPlayHistoryByRange,
  type PlayHistoryEvent,
} from "../lib/playHistory";
import {
  recordPersistentSkip,
  resetSkipMemoryState,
} from "../lib/skipMemoryStore";
import {
  buildRecapMixPlaylist,
  getActiveRecapWindow,
  setRecapDebugDateOverride,
} from "../lib/seasonalRecap";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";
import { ListeningStatsView } from "../views/ListeningStatsView";

const DAY_MS = 86_400_000;

function makeTrack(overrides: Partial<Track> & { id: string }): Track {
  return {
    title: `Track ${overrides.id}`,
    artist: "Artist A",
    album: "Album A",
    durationSecs: 200,
    plays: 0,
    starred: false,
    suffix: "flac",
    bpm: 120,
    genre: "Indie",
    year: 2024,
    coverArtUrl: "https://example.com/art.jpg",
    palette: ["#1e1b4b", "#312e81", "#0f172a"],
    source: "navidrome",
    ...overrides,
  };
}

describe("v2.7.0-dev-4.13: Stats & Recaps Hub", () => {
  beforeEach(() => {
    localStorage.clear();
    clearPlayHistory();
    resetSkipMemoryState();
  });

  it("filters play history by time range and computes period-over-period delta", () => {
    const now = Date.now();
    const events: PlayHistoryEvent[] = [
      { trackId: "t1", title: "Recent 1", artist: "A", album: "Al", durationSecs: 180, playedAt: now - 2 * DAY_MS, genre: "Indie" },
      { trackId: "t1", title: "Recent 2", artist: "A", album: "Al", durationSecs: 180, playedAt: now - 3 * DAY_MS, genre: "Indie" },
      { trackId: "t2", title: "Prev Week", artist: "B", album: "Bl", durationSecs: 200, playedAt: now - 10 * DAY_MS, genre: "Rock" },
      { trackId: "t3", title: "Old Track", artist: "C", album: "Cl", durationSecs: 240, playedAt: now - 120 * DAY_MS, genre: "Jazz" },
    ];

    expect(filterPlayHistoryByRange(events, "7d", now)).toHaveLength(2);
    expect(filterPlayHistoryByRange(events, "30d", now)).toHaveLength(3);
    expect(filterPlayHistoryByRange(events, "all", now)).toHaveLength(4);

    const tracks = [
      makeTrack({ id: "t1", title: "Recent 1", artist: "A", plays: 2 }),
      makeTrack({ id: "t2", title: "Prev Week", artist: "B", plays: 1 }),
      makeTrack({ id: "t3", title: "Old Track", artist: "C", plays: 1 }),
    ];
    const weekly = computePeriodRecapSummary(tracks, events, "7d", now);
    expect(weekly.totalPlays).toBe(2);
    expect(weekly.deltaPlaysPct).toBe(100); // 2 vs 1 in previous 7d
    expect(weekly.topArtist?.name).toBe("A");
    expect(weekly.topTrack?.id).toBe("t1");
  });

  it("reconciles Navidrome dateAdded/lastPlayed so Year matches All Time on a 1-year-old library", () => {
    const now = Date.now();
    const added200DaysAgo = new Date(now - 200 * DAY_MS).toISOString();
    const played5DaysAgo = new Date(now - 5 * DAY_MS).toISOString();
    const tracks = [
      makeTrack({
        id: "nd-1",
        title: "Year Hit",
        artist: "Nihmune",
        album: "Album 1",
        plays: 120,
        dateAdded: added200DaysAgo,
        lastPlayed: played5DaysAgo,
      }),
      makeTrack({
        id: "nd-2",
        title: "Earlier Hit",
        artist: "Wallows",
        album: "Album 2",
        plays: 45,
        dateAdded: added200DaysAgo,
        lastPlayed: new Date(now - 60 * DAY_MS).toISOString(),
      }),
    ];
    // Only 2 local Gamify events recorded recently
    const events: PlayHistoryEvent[] = [
      { trackId: "nd-1", title: "Year Hit", artist: "Nihmune", album: "Album 1", durationSecs: 200, playedAt: now - 1 * DAY_MS },
      { trackId: "nd-1", title: "Year Hit", artist: "Nihmune", album: "Album 1", durationSecs: 200, playedAt: now - 2 * DAY_MS },
    ];

    const yearRecap = computePeriodRecapSummary(tracks, events, "year", now);
    const allRecap = computePeriodRecapSummary(tracks, events, "all", now);
    expect(yearRecap.totalPlays).toBe(165);
    expect(allRecap.totalPlays).toBe(165);
    expect(yearRecap.topArtist).toEqual(allRecap.topArtist);
    expect(yearRecap.topTracks).toEqual(allRecap.topTracks);

    // 7D does NOT falsely claim all 120 plays from 200 days ago; it counts the 2 recent local plays
    const weekRecap = computePeriodRecapSummary(tracks, events, "7d", now);
    expect(weekRecap.totalPlays).toBe(2);
  });

  it("builds On Repeat, Forgotten Favorites, and Unplayed Gems mixes accurately", () => {
    const now = Date.now();
    const tracks = [
      makeTrack({ id: "hot", artist: "FavArtist", plays: 12 }),
      makeTrack({ id: "forgotten", artist: "FavArtist", plays: 20, starred: true }),
      makeTrack({ id: "unplayed-fav-artist", artist: "FavArtist", plays: 0 }),
      makeTrack({ id: "unplayed-other", artist: "Random", genre: "Classical", plays: 0 }),
    ];
    const events: PlayHistoryEvent[] = [
      { trackId: "hot", title: "Hot", artist: "FavArtist", album: "Al", durationSecs: 200, playedAt: now - 1 * DAY_MS },
      { trackId: "hot", title: "Hot", artist: "FavArtist", album: "Al", durationSecs: 200, playedAt: now - 2 * DAY_MS },
      { trackId: "forgotten", title: "Forgotten", artist: "FavArtist", album: "Al", durationSecs: 200, playedAt: now - 90 * DAY_MS },
    ];

    const onRepeat = buildOnRepeatTracks(tracks, events, 10, now);
    expect(onRepeat[0]?.id).toBe("hot");

    const forgotten = buildForgottenFavorites(tracks, events, 45, 10, now);
    expect(forgotten.map((t) => t.id)).toEqual(["forgotten"]);

    const unplayed = buildUnplayedGems(tracks, 10);
    expect(unplayed[0]?.id).toBe("unplayed-fav-artist");
  });

  it("renders 3-Tab Hub, forgives skipped artists in Taste Brain, and shows Library Health upgrades", () => {
    const tracks = [
      makeTrack({ id: "t-lossy", title: "Old MP3 Hit", artist: "Band X", plays: 42, suffix: "mp3", bpm: undefined }),
      makeTrack({ id: "t-flac", title: "Crisp FLAC", artist: "Band Y", plays: 10, suffix: "flac" }),
    ];
    useEmifyStore.setState({ tracks, albums: [] });

    recordPersistentSkip(makeTrack({ id: "skip-1", title: "Skipped Song", artist: "Annoying Artist" }));

    render(createElement(ListeningStatsView));

    // Tab 1: Overview & Recaps
    expect(screen.getByTestId("stats-time-range-bar")).toBeTruthy();
    expect(screen.getByTestId("stats-recap-card")).toBeTruthy();
    expect(screen.getByTestId("mix-on-repeat-btn")).toBeTruthy();
    expect(screen.getByTestId("mix-forgotten-favorites-btn")).toBeTruthy();
    expect(screen.getByTestId("mix-unplayed-gems-btn")).toBeTruthy();

    // Tab 2: Taste & Auto-DJ Brain
    fireEvent.click(screen.getByTestId("stats-tab-taste"));
    expect(screen.getByTestId("taste-energy-memory-card")).toBeTruthy();
    expect(screen.getByTestId("taste-skip-memory-card")).toBeTruthy();
    const forgiveBtn = screen.getByTestId("forgive-artist-annoying artist");
    fireEvent.click(forgiveBtn);
    expect(screen.queryByTestId("forgive-artist-annoying artist")).toBeNull();

    // Tab 3: Library Health
    fireEvent.click(screen.getByTestId("stats-tab-health"));
    expect(screen.getByTestId("health-lossy-upgrades").textContent).toContain("Old MP3 Hit");
    expect(screen.getByTestId("health-metadata-fixes").textContent).toContain("No BPM");
  });

  it("triggers Q1/Q2/Q3 seasonal recaps in the first week of Apr/Jul/Oct and Yearly Wrapped for 2 weeks in Dec (1–14) with Lie Date support", () => {
    expect(getActiveRecapWindow(new Date(2026, 3, 2))?.id).toBe("q1-2026"); // Apr 2 -> Q1 (Jan-Mar)
    expect(getActiveRecapWindow(new Date(2026, 6, 5))?.id).toBe("q2-2026"); // Jul 5 -> Q2 (Apr-Jun)
    expect(getActiveRecapWindow(new Date(2026, 9, 1))?.id).toBe("q3-2026"); // Oct 1 -> Q3 (Jul-Sep)
    expect(getActiveRecapWindow(new Date(2026, 11, 3))?.id).toBe("year-2026"); // Dec 3 -> Yearly Wrapped
    expect(getActiveRecapWindow(new Date(2026, 11, 14))?.id).toBe("year-2026"); // Dec 14 -> still in 2-week Yearly Wrapped window
    expect(getActiveRecapWindow(new Date(2026, 11, 15))).toBeNull(); // Dec 15 -> outside 2-week window
    expect(getActiveRecapWindow(new Date(2026, 4, 2))).toBeNull(); // May -> no recap

    // Dev Inspector Lie Date override works when no explicit date is passed
    setRecapDebugDateOverride("2026-12-10");
    try {
      expect(getActiveRecapWindow()?.id).toBe("year-2026");
    } finally {
      setRecapDebugDateOverride(null);
    }
  });

  it("builds a blended Recap Mix playlist combining most-played anthems, deep cuts, and discovery picks", () => {
    const library = [
      makeTrack({ id: "top-1", artist: "FavArtist", album: "FavAlbum", plays: 40, genre: "Indie", bpm: 120 }),
      makeTrack({ id: "top-2", artist: "SecondArtist", album: "SecondAlbum", plays: 25, genre: "Indie", bpm: 122 }),
      makeTrack({ id: "top-3", artist: "ThirdArtist", album: "ThirdAlbum", plays: 18, genre: "Indie", bpm: 121 }),
      makeTrack({ id: "deep-1", artist: "FavArtist", album: "FavAlbum", plays: 0, genre: "Indie", bpm: 118 }),
      makeTrack({ id: "disc-1", artist: "FreshArtist", album: "FreshAlbum", plays: 0, genre: "Indie", bpm: 121 }),
      makeTrack({ id: "disc-2", artist: "NewArtist", album: "NewAlbum", plays: 0, genre: "Indie", bpm: 119 }),
    ];
    const mix = buildRecapMixPlaylist(library, "year", 10);
    expect(mix.tracks.length).toBeGreaterThanOrEqual(5);
    expect(mix.breakdown.mostPlayedCount).toBeGreaterThan(0);
    expect(mix.breakdown.deepCutsCount).toBeGreaterThan(0);
    expect(mix.breakdown.discoveryCount).toBeGreaterThan(0);
  });
});
