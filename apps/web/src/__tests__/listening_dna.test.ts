import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearPlayHistory,
  computeListeningDna,
  deriveEnergyCurveFromDna,
  getLossyFavoriteTracks,
  getPlayHistory,
  invalidatePlayHistoryCache,
  recordPlayEvent,
  type PlayHistoryEvent,
} from "../lib/playHistory";
import { inferCamelotKey } from "../lib/deepMixEngine";
import { getEnergyCurveProfile, resetEnergyCurveProfile } from "../lib/smartQueueEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import { useToastStore } from "../store/useToastStore";
import { ListeningStatsView } from "../views/ListeningStatsView";
import type { Track } from "../types/music";

function localTimestamp(hour: number, minute = 0, day = 15): number {
  return new Date(2026, 5, day, hour, minute, 0, 0).getTime();
}

function makeEvent(overrides: Partial<PlayHistoryEvent> = {}): PlayHistoryEvent {
  return {
    trackId: "tr-1",
    title: "Test Track",
    artist: "Test Artist",
    album: "Test Album",
    durationSecs: 200,
    playedAt: localTimestamp(12),
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  clearPlayHistory();
  invalidatePlayHistoryCache();
  resetEnergyCurveProfile();
  useToastStore.setState({ toasts: [] });
  vi.restoreAllMocks();
});

describe("Listening DNA & playHistory", () => {
  it("handles empty history cleanly", () => {
    const dna = computeListeningDna([]);
    expect(dna.totalPlays).toBe(0);
    expect(dna.bpmSweetSpot).toBeNull();
    expect(dna.energyByHour).toHaveLength(24);
    expect(dna.energyByHour.every((b) => b.plays === 0 && b.avgBpm === null && b.intensity === 0)).toBe(true);
    expect(dna.topCamelotKeys).toEqual([]);
    expect(dna.serverBreakdown).toEqual([
      { serverType: "navidrome", plays: 0, sharePct: 0 },
      { serverType: "jellyfin", plays: 0, sharePct: 0 },
      { serverType: "plex", plays: 0, sharePct: 0 },
      { serverType: "local", plays: 0, sharePct: 0 },
    ]);
    expect(dna.losslessPurityPct).toBeNull();
  });

  it("is backward compatible with legacy play history entries missing optional fields", () => {
    const legacy: PlayHistoryEvent[] = [
      makeEvent({ trackId: "legacy-1", playedAt: localTimestamp(9) }),
      makeEvent({ trackId: "legacy-2", playedAt: localTimestamp(9, 30) }),
    ];

    const dna = computeListeningDna(legacy);
    expect(dna.totalPlays).toBe(2);
    expect(dna.bpmSweetSpot).toBeNull();
    expect(dna.topCamelotKeys).toEqual([]);
    expect(dna.losslessPurityPct).toBeNull();
    expect(dna.serverBreakdown.find((s) => s.serverType === "navidrome")).toEqual({
      serverType: "navidrome",
      plays: 2,
      sharePct: 100,
    });
    expect(dna.energyByHour[9]).toEqual({
      hour: 9,
      plays: 2,
      avgBpm: null,
      intensity: 1,
    });
  });

  it("computes BPM sweet spot IQR and filters invalid BPMs", () => {
    const single = computeListeningDna([makeEvent({ bpm: 124 })]);
    expect(single.bpmSweetSpot).toEqual({
      min: 124,
      max: 124,
      median: 124,
      sampleCount: 1,
    });

    const entries = [
      makeEvent({ bpm: 70 }),
      makeEvent({ bpm: 118 }),
      makeEvent({ bpm: 120 }),
      makeEvent({ bpm: 122 }),
      makeEvent({ bpm: 124 }),
      makeEvent({ bpm: 126 }),
      makeEvent({ bpm: 180 }),
      makeEvent({ bpm: 0 }),
      makeEvent({ bpm: -12 }),
      makeEvent({ bpm: 999 }),
      makeEvent({ bpm: Number.NaN }),
    ];
    const dna = computeListeningDna(entries);
    expect(dna.bpmSweetSpot).toEqual({
      min: 119,
      max: 125,
      median: 122,
      sampleCount: 7,
    });
  });

  it("normalizes 24-hour listening intensity and computes average BPM per hour", () => {
    const entries = [
      makeEvent({ playedAt: localTimestamp(20, 1), bpm: 120 }),
      makeEvent({ playedAt: localTimestamp(20, 2), bpm: 130 }),
      makeEvent({ playedAt: localTimestamp(20, 3), bpm: 140 }),
      makeEvent({ playedAt: localTimestamp(20, 4) }), // no bpm
      makeEvent({ playedAt: localTimestamp(8, 1), bpm: 96 }),
      makeEvent({ playedAt: localTimestamp(8, 2), bpm: 104 }),
    ];

    const dna = computeListeningDna(entries);
    expect(dna.energyByHour).toHaveLength(24);
    expect(dna.energyByHour[20]).toEqual({
      hour: 20,
      plays: 4,
      avgBpm: 130,
      intensity: 1,
    });
    expect(dna.energyByHour[8]).toEqual({
      hour: 8,
      plays: 2,
      avgBpm: 100,
      intensity: 0.5,
    });
    expect(dna.energyByHour[3]).toEqual({
      hour: 3,
      plays: 0,
      avgBpm: null,
      intensity: 0,
    });
  });

  it("ranks top 5 Camelot keys with normalization and deterministic tie-breaking", () => {
    const entries = [
      makeEvent({ camelotKey: "8a" }),
      makeEvent({ camelotKey: "08A" }),
      makeEvent({ camelotKey: "8A" }),
      makeEvent({ camelotKey: "9B" }),
      makeEvent({ camelotKey: "9b" }),
      makeEvent({ camelotKey: "1A" }),
      makeEvent({ camelotKey: "2B" }),
      makeEvent({ camelotKey: "3A" }),
      makeEvent({ camelotKey: "4B" }),
      makeEvent({ camelotKey: "13Z" }), // invalid
      makeEvent({ camelotKey: "" }), // empty
    ];

    const dna = computeListeningDna(entries);
    expect(dna.topCamelotKeys).toHaveLength(5);
    expect(dna.topCamelotKeys[0]).toEqual({ key: "8A", count: 3, sharePct: 33.3 });
    expect(dna.topCamelotKeys[1]).toEqual({ key: "9B", count: 2, sharePct: 22.2 });
    expect(dna.topCamelotKeys.slice(2).map((k) => k.key)).toEqual(["1A", "2B", "3A"]);
  });

  it("calculates cross-server breakdown percentages and lossless purity score", () => {
    const entries = [
      makeEvent({ serverType: "navidrome", lossless: true }),
      makeEvent({ serverType: "navidrome", lossless: true }),
      makeEvent({ serverType: "jellyfin", lossless: false }),
      makeEvent({ serverType: "plex", lossless: true }),
      makeEvent({ serverType: "local" }), // unknown lossless
    ];

    const dna = computeListeningDna(entries);
    expect(dna.serverBreakdown).toEqual([
      { serverType: "navidrome", plays: 2, sharePct: 40 },
      { serverType: "jellyfin", plays: 1, sharePct: 20 },
      { serverType: "plex", plays: 1, sharePct: 20 },
      { serverType: "local", plays: 1, sharePct: 20 },
    ]);
    // 3 lossless out of 4 entries with known lossless flag
    expect(dna.losslessPurityPct).toBe(75);
  });

  it("enriches recorded play events while remaining backward compatible", () => {
    recordPlayEvent(
      {
        id: "t-flac",
        title: "Lossless Song",
        artist: "A",
        album: "Al",
        durationSecs: 180,
        bpm: 128,
        suffix: "FLAC",
        source: "local_private",
        camelotKey: "05a",
      },
      localTimestamp(14)
    );
    recordPlayEvent(
      {
        id: "t-mp3",
        title: "Lossy Song",
        artist: "B",
        album: "Bl",
        durationSecs: 190,
        serverType: "jellyfin",
        format: "mp3",
      },
      localTimestamp(15)
    );
    const history = getPlayHistory();
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({
      serverType: "local",
      bpm: 128,
      camelotKey: "5A",
      format: "flac",
      lossless: true,
    });
    expect(history[1]).toMatchObject({
      serverType: "jellyfin",
      format: "mp3",
      lossless: false,
    });
  });

  it("renders Listening DNA card inside ListeningStatsView", () => {
    const base = localTimestamp(21);
    recordPlayEvent(
      {
        id: "dna-1",
        title: "Night Drive",
        artist: "Artist One",
        album: "Album One",
        durationSecs: 210,
        bpm: 120,
        camelotKey: "8A",
        format: "flac",
        lossless: true,
        serverType: "navidrome",
      },
      base
    );
    recordPlayEvent(
      {
        id: "dna-2",
        title: "Pulse",
        artist: "Artist Two",
        album: "Album Two",
        durationSecs: 220,
        bpm: 128,
        camelotKey: "8A",
        format: "mp3",
        lossless: false,
        serverType: "plex",
      },
      base + 60_000
    );

    render(createElement(ListeningStatsView));
    fireEvent.click(screen.getByTestId("stats-tab-taste"));

    expect(screen.getByRole("region", { name: "Listening DNA" })).toBeTruthy();
    expect(screen.getByTestId("dna-bpm-sweet-spot").textContent).toContain("122–126 BPM · med 124");
    expect(screen.getByTestId("dna-lossless-purity").textContent).toContain("Lossless Purity 50%");
    expect(screen.getByRole("list", { name: "24-hour listening intensity heatmap" }).children).toHaveLength(24);
    expect(screen.getByTestId("dna-camelot-keys").textContent).toContain("8A");
    expect(screen.getByTestId("dna-camelot-keys").textContent).toContain("100%");
    expect(screen.getByTestId("dna-server-bar").getAttribute("aria-label")).toContain("Navidrome 50%");
    expect(screen.getByTestId("dna-server-bar").getAttribute("aria-label")).toContain("Plex 50%");
  });

  it("caches getPlayHistory in memory and invalidates on storage event or explicit reset", () => {
    recordPlayEvent(
      {
        id: "cache-1",
        title: "Cached Track",
        artist: "Cache Artist",
        album: "Cache Album",
        durationSecs: 200,
      },
      localTimestamp(10)
    );
    invalidatePlayHistoryCache();

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    const parseSpy = vi.spyOn(JSON, "parse");

    const first = getPlayHistory();
    expect(first).toHaveLength(1);
    expect(getItemSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);

    // Subsequent reads hit memory cache without calling localStorage.getItem or JSON.parse
    const second = getPlayHistory();
    const third = getPlayHistory(localTimestamp(9));
    expect(second).toHaveLength(1);
    expect(third).toHaveLength(1);
    expect(getItemSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);

    // Cross-tab storage event invalidates cache
    window.dispatchEvent(new StorageEvent("storage", { key: "gamify_play_history_v1" }));
    const fourth = getPlayHistory();
    expect(fourth).toHaveLength(1);
    expect(getItemSpy).toHaveBeenCalledTimes(2);
    expect(parseSpy).toHaveBeenCalledTimes(2);

    // Explicit helper invalidates cache
    invalidatePlayHistoryCache();
    getPlayHistory();
    expect(getItemSpy).toHaveBeenCalledTimes(3);
  });

  it("auto-infers Camelot key on play when track.camelotKey is missing", () => {
    const track = {
      id: "infer-key-1",
      title: "Midnight Groove",
      artist: "DJ Test",
      album: "Key Album",
      genre: "House",
      durationSecs: 210,
      bpm: 124,
    };
    recordPlayEvent(track, localTimestamp(16));
    const history = getPlayHistory();
    expect(history).toHaveLength(1);
    expect(history[0].camelotKey).toBe(inferCamelotKey(track as unknown as Track));
    expect(history[0].camelotKey).toMatch(/^(1[0-2]|[1-9])[AB]$/);
  });

  it("aggregates and ranks most-played lossy tracks via getLossyFavoriteTracks", () => {
    const entries: PlayHistoryEvent[] = [
      makeEvent({ trackId: "mp3-a", title: "Alpha MP3", format: "mp3", lossless: false }),
      makeEvent({ trackId: "mp3-a", title: "Alpha MP3", format: "mp3", lossless: false }),
      makeEvent({ trackId: "mp3-a", title: "Alpha MP3", format: "mp3", lossless: false }),
      makeEvent({ trackId: "aac-b", title: "Beta AAC", format: "aac", lossless: false }),
      makeEvent({ trackId: "aac-b", title: "Beta AAC", format: "aac", lossless: false }),
      makeEvent({ trackId: "ogg-c", title: "Gamma OGG", format: "ogg", lossless: false }),
      makeEvent({ trackId: "flac-d", title: "Delta FLAC", format: "flac", lossless: true }),
      makeEvent({ trackId: "unk-e", title: "Unknown Format" }),
    ];

    const top2 = getLossyFavoriteTracks(entries, 2);
    expect(top2).toEqual([
      { trackId: "mp3-a", title: "Alpha MP3", artist: "Test Artist", album: "Test Album", format: "mp3", plays: 3 },
      { trackId: "aac-b", title: "Beta AAC", artist: "Test Artist", album: "Test Album", format: "aac", plays: 2 },
    ]);
  });

  it("makes every Listening DNA section interactive (BPM, Lossy drawer, Heatmap, Camelot, Energy Curve)", () => {
    const makeLibraryTrack = (overrides: Partial<Track>): Track => ({
      id: "lib-1",
      title: "Lib Track",
      artist: "Lib Artist",
      album: "Lib Album",
      durationSecs: 200,
      coverArtUrl: "",
      palette: ["#000", "#111", "#222"],
      source: "navidrome",
      ...overrides,
    });

    const libTracks: Track[] = [
      makeLibraryTrack({ id: "lib-bpm-1", title: "Sweet Spot 1", bpm: 124, musicalKey: "8A" } as Partial<Track>),
      makeLibraryTrack({ id: "lib-bpm-2", title: "Sweet Spot 2", bpm: 126, musicalKey: "9A" } as Partial<Track>),
      makeLibraryTrack({ id: "lib-slow", title: "Slow Ballad", bpm: 78, musicalKey: "2B" } as Partial<Track>),
    ];

    const playTrackMock = vi.fn();
    const setActiveTabMock = vi.fn();
    const prevState = useEmifyStore.getState();
    useEmifyStore.setState({
      tracks: libTracks,
      playTrack: playTrackMock,
      setActiveTab: setActiveTabMock,
    });

    try {
      const base = localTimestamp(21);
      recordPlayEvent(
        {
          id: "lib-bpm-1",
          title: "Sweet Spot 1",
          artist: "Lib Artist",
          album: "Lib Album",
          durationSecs: 200,
          bpm: 120,
          camelotKey: "8A",
          format: "flac",
          lossless: true,
        },
        base
      );
      recordPlayEvent(
        {
          id: "lossy-fav-1",
          title: "Old MP3 Hit",
          artist: "Legacy Band",
          album: "Old Album",
          durationSecs: 195,
          bpm: 128,
          camelotKey: "8A",
          format: "mp3",
          lossless: false,
        },
        base + 60_000
      );

      render(createElement(ListeningStatsView));
      fireEvent.click(screen.getByTestId("stats-tab-taste"));

      // 1. Click BPM Sweet Spot pill -> plays matching BPM tracks
      fireEvent.click(screen.getByTestId("dna-bpm-sweet-spot"));
      expect(playTrackMock).toHaveBeenCalledTimes(1);
      expect(playTrackMock.mock.calls[0][0].id).toBe("lib-bpm-1");

      // 2. Click Lossless Purity pill -> opens Top Lossy Favorites drawer & jumps to Tag Studio
      expect(screen.queryByTestId("dna-lossy-drawer")).toBeNull();
      fireEvent.click(screen.getByTestId("dna-lossless-purity"));
      const drawer = screen.getByTestId("dna-lossy-drawer");
      expect(drawer.textContent).toContain("Old MP3 Hit");
      expect(drawer.textContent).toContain("mp3");
      fireEvent.click(screen.getByTestId("dna-open-tag-studio"));
      expect(setActiveTabMock).toHaveBeenCalledWith("tagger");

      // 3. Click active 24-hour heatmap bar (21:00) -> plays matching hour vibe
      fireEvent.click(screen.getByTestId("dna-hour-bar-21"));
      expect(playTrackMock).toHaveBeenCalledTimes(2);
      expect(playTrackMock.mock.calls[1][1].length).toBeGreaterThanOrEqual(1);

      // 4. Click Camelot key chip (8A) -> plays harmonic mix anchored on 8A + neighbors
      fireEvent.click(screen.getByTestId("dna-camelot-chip-8A"));
      expect(playTrackMock).toHaveBeenCalledTimes(3);
      const harmonicQueue: Track[] = playTrackMock.mock.calls[2][1];
      expect(harmonicQueue.map((t) => t.id)).toContain("lib-bpm-1");
      expect(harmonicQueue.map((t) => t.id)).toContain("lib-bpm-2");

      // 5. Click "Apply DNA to Energy Curve" -> saves 4 normalized points
      const expectedPoints = deriveEnergyCurveFromDna(computeListeningDna(getPlayHistory()));
      expect(expectedPoints).toHaveLength(4);
      fireEvent.click(screen.getByTestId("dna-apply-energy-curve"));
      expect(getEnergyCurveProfile().points).toEqual(expectedPoints);
      expect(useToastStore.getState().toasts.some((t) => t.message.includes("Energy Curve"))).toBe(true);
    } finally {
      useEmifyStore.setState({
        tracks: prevState.tracks,
        playTrack: prevState.playTrack,
        setActiveTab: prevState.setActiveTab,
      });
    }
  });
});
