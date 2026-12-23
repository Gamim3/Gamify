import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WrappedStoryModal } from "../components/WrappedStoryModal";
import { useEmifyStore } from "../store/useEmifyStore";
import { useToastStore } from "../store/useToastStore";
import {
  clearPlayHistory,
  invalidatePlayHistoryCache,
  type PlayHistoryEvent,
} from "../lib/playHistory";
import * as posterRenderer from "../lib/lookbackPosterRenderer";
import type { Track } from "../types/music";

const PLAY_HISTORY_KEY = "gamify_play_history_v1";
const DAY_MS = 86_400_000;

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "tr-1",
    title: "Midnight City",
    artist: "M83",
    album: "Hurry Up, We're Dreaming",
    genre: "Synthpop",
    durationSecs: 240,
    bpm: 105,
    suffix: "flac",
    plays: 500,
    starred: true,
    coverArtUrl: "https://example.com/cover-1.jpg",
    palette: ["#1e1b4b", "#312e81", "#4c1d95"],
    source: "navidrome",
    ...overrides,
  };
}

function seedPlayHistory(events: PlayHistoryEvent[]): void {
  localStorage.setItem(PLAY_HISTORY_KEY, JSON.stringify(events));
  invalidatePlayHistoryCache();
}

function buildRichCatalogAndHistory(nowMs: number): {
  tracks: Track[];
  events: PlayHistoryEvent[];
} {
  const tracks: Track[] = [
    makeTrack({
      id: "t-anthem",
      title: "Neon Pulse",
      artist: "Daft Punk",
      album: "Discovery",
      genre: "Electronic",
      durationSecs: 240,
      bpm: 124,
      suffix: "flac",
      plays: 600,
      coverArtUrl: "https://example.com/daft.jpg",
    }),
    makeTrack({
      id: "t-rising",
      title: "Starlight Bloom",
      artist: "New Horizon",
      album: "First Light",
      genre: "Synthwave",
      durationSecs: 210,
      bpm: 118,
      suffix: "flac",
      plays: 12,
      coverArtUrl: "https://example.com/rising.jpg",
    }),
    makeTrack({
      id: "t-climber",
      title: "Velvet Sky",
      artist: "Tycho",
      album: "Awake",
      genre: "Ambient",
      durationSecs: 220,
      bpm: 98,
      suffix: "mp3",
      plays: 40,
      coverArtUrl: "https://example.com/tycho.jpg",
    }),
  ];

  const events: PlayHistoryEvent[] = [];

  // Previous window plays (40-50 days ago) so Tycho climbs and New Horizon is a brand-new discovery
  for (let i = 0; i < 4; i++) {
    events.push({
      trackId: "t-anthem",
      title: "Neon Pulse",
      artist: "Daft Punk",
      album: "Discovery",
      genre: "Electronic",
      durationSecs: 240,
      listenedSecs: 240,
      playedAt: nowMs - (42 + i) * DAY_MS,
      bpm: 124,
      camelotKey: "8A",
      format: "flac",
      lossless: true,
      outcome: "full",
    });
  }
  events.push({
    trackId: "t-climber",
    title: "Velvet Sky",
    artist: "Tycho",
    album: "Awake",
    genre: "Ambient",
    durationSecs: 220,
    listenedSecs: 220,
    playedAt: nowMs - 45 * DAY_MS,
    bpm: 98,
    camelotKey: "5A",
    format: "mp3",
    lossless: false,
    outcome: "full",
  });

  // Current 30-day window across multiple weeks (for >= 2 active musical eras),
  // >= 5 timestamped plays (Listening Clock), >= 5 outcome-tracked plays (Loyalty),
  // plus new discovery (New Horizon) and rank climber (Tycho).
  const currentSpecs: Array<{
    track: Track;
    daysAgo: number;
    hour: number;
    outcome: PlayHistoryEvent["outcome"];
    camelotKey: string;
  }> = [
    { track: tracks[0], daysAgo: 2, hour: 22, outcome: "replay", camelotKey: "8A" },
    { track: tracks[0], daysAgo: 2, hour: 22, outcome: "full", camelotKey: "8A" },
    { track: tracks[0], daysAgo: 3, hour: 21, outcome: "full", camelotKey: "8A" },
    { track: tracks[0], daysAgo: 10, hour: 22, outcome: "full", camelotKey: "8A" },
    { track: tracks[2], daysAgo: 4, hour: 15, outcome: "full", camelotKey: "5A" },
    { track: tracks[2], daysAgo: 11, hour: 16, outcome: "full", camelotKey: "5A" },
    { track: tracks[2], daysAgo: 18, hour: 17, outcome: "full", camelotKey: "5A" },
    { track: tracks[2], daysAgo: 19, hour: 18, outcome: "full", camelotKey: "5A" },
    { track: tracks[2], daysAgo: 20, hour: 18, outcome: "full", camelotKey: "5A" },
    { track: tracks[1], daysAgo: 5, hour: 23, outcome: "full", camelotKey: "9A" },
    { track: tracks[1], daysAgo: 12, hour: 23, outcome: "full", camelotKey: "9A" },
    { track: tracks[1], daysAgo: 24, hour: 20, outcome: "early_skip", camelotKey: "9A" },
  ];

  for (const spec of currentSpecs) {
    const d = new Date(nowMs - spec.daysAgo * DAY_MS);
    d.setHours(spec.hour, 15, 0, 0);
    events.push({
      trackId: spec.track.id,
      title: spec.track.title,
      artist: spec.track.artist,
      album: spec.track.album,
      genre: spec.track.genre,
      durationSecs: spec.track.durationSecs,
      listenedSecs: spec.track.durationSecs,
      playedAt: d.getTime(),
      bpm: spec.track.bpm,
      camelotKey: spec.camelotKey,
      format: spec.track.suffix,
      lossless: spec.track.suffix === "flac",
      outcome: spec.outcome,
    });
  }

  return { tracks, events };
}

let initialStoreState: ReturnType<typeof useEmifyStore.getState>;

beforeEach(() => {
  initialStoreState = useEmifyStore.getState();
  clearPlayHistory();
  invalidatePlayHistoryCache();
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  cleanup();
  clearPlayHistory();
  invalidatePlayHistoryCache();
  useToastStore.setState({ toasts: [] });
  useEmifyStore.setState({
    tracks: initialStoreState.tracks,
    currentTrack: initialStoreState.currentTrack,
    queue: initialStoreState.queue,
    queueIndex: initialStoreState.queueIndex,
    currentTime: initialStoreState.currentTime,
    isPlaying: initialStoreState.isPlaying,
    playTrack: initialStoreState.playTrack,
    seek: initialStoreState.seek,
    togglePlay: initialStoreState.togglePlay,
  });
  vi.restoreAllMocks();
});

describe("Lookback 2.0 WrappedStoryModal UI", () => {
  it("auto-skips sparse slides when history is minimal and shows full 10-slide arc when history is rich", () => {
    const nowMs = Date.now();
    const sparseTrack = makeTrack({
      id: "sparse-1",
      title: "Solo Spark",
      artist: "Soloist",
      plays: 2,
    });

    // Sparse: only 2 plays on the same day, no outcomes, 1 era, no rising delta in all-time
    seedPlayHistory([
      {
        trackId: "sparse-1",
        title: "Solo Spark",
        artist: "Soloist",
        album: "Single",
        durationSecs: 180,
        listenedSecs: 180,
        playedAt: nowMs - 2 * 3600_000,
      },
      {
        trackId: "sparse-1",
        title: "Solo Spark",
        artist: "Soloist",
        album: "Single",
        durationSecs: 180,
        listenedSecs: 180,
        playedAt: nowMs - 3600_000,
      },
    ]);

    useEmifyStore.setState({
      tracks: [sparseTrack],
      currentTrack: null,
      queue: [],
      queueIndex: -1,
      currentTime: 0,
      isPlaying: false,
      playTrack: vi.fn(),
      seek: vi.fn(),
      togglePlay: vi.fn(),
    });

    const { unmount } = render(
      createElement(WrappedStoryModal, {
        open: true,
        onClose: vi.fn(),
        initialPeriod: "all",
      })
    );

    // Sparse history skips Listening Clock, Rising Stars, Loyalty, and Musical Eras -> 6 slides
    expect(screen.getByTestId("lookback-slide-counter").textContent).toBe("1 / 6");
    unmount();

    // Rich history -> full 10-slide adaptive arc
    const rich = buildRichCatalogAndHistory(nowMs);
    seedPlayHistory(rich.events);
    useEmifyStore.setState({
      tracks: rich.tracks,
      isPlaying: false,
      playTrack: vi.fn(),
      seek: vi.fn(),
      togglePlay: vi.fn(),
    });

    render(
      createElement(WrappedStoryModal, {
        open: true,
        onClose: vi.fn(),
        initialPeriod: "month",
      })
    );

    expect(screen.getByTestId("lookback-slide-counter").textContent).toBe("1 / 10");

    // Step through all 10 slides and confirm every rich visualization mounts
    const expectedTestIds = [
      "lookback-slide-opening",
      "lookback-slide-top-artist",
      "lookback-slide-top-artists-albums",
      "lookback-slide-top-tracks",
      "lookback-slide-listening-clock",
      "lookback-slide-rising-stars",
      "lookback-slide-loyalty",
      "lookback-slide-musical-eras",
      "lookback-slide-audio-dna",
      "lookback-slide-finale",
    ];

    for (let i = 0; i < expectedTestIds.length; i++) {
      expect(screen.getByTestId(expectedTestIds[i])).toBeInTheDocument();
      if (expectedTestIds[i] === "lookback-slide-listening-clock") {
        expect(screen.getByTestId("lookback-radial-clock")).toBeInTheDocument();
      }
      if (expectedTestIds[i] === "lookback-slide-musical-eras") {
        expect(screen.getByTestId("lookback-eras-sparkline")).toBeInTheDocument();
      }
      if (i < expectedTestIds.length - 1) {
        fireEvent.click(screen.getByRole("button", { name: "Next slide" }));
      }
    }
    expect(screen.getByTestId("lookback-slide-counter").textContent).toBe("10 / 10");
  });

  it("Smart Soundtrack auto-starts at chorus offset when paused and restores exact queue snapshot on close", () => {
    const nowMs = Date.now();
    const rich = buildRichCatalogAndHistory(nowMs);
    seedPlayHistory(rich.events);

    const originalTrack = makeTrack({ id: "orig-track", title: "Original Song", artist: "Orig" });
    const originalQueue = [originalTrack, rich.tracks[2]];
    const playTrackSpy = vi.fn();
    const seekSpy = vi.fn();
    const togglePlaySpy = vi.fn();
    const onClose = vi.fn();

    useEmifyStore.setState({
      tracks: rich.tracks,
      currentTrack: originalTrack,
      queue: originalQueue,
      queueIndex: 0,
      currentTime: 42,
      isPlaying: false,
      playTrack: playTrackSpy,
      seek: seekSpy,
      togglePlay: togglePlaySpy,
    });

    render(
      createElement(WrappedStoryModal, {
        open: true,
        onClose,
        initialPeriod: "month",
      })
    );

    // Soundtrack should be ON by default when player was paused
    const toggleBtn = screen.getByTestId("lookback-soundtrack-toggle");
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");
    expect(playTrackSpy).toHaveBeenCalledTimes(1);
    // Chorus offset = Math.round(Math.min(35, duration * 0.28)) = 35 for 220s/240s track
    expect(seekSpy).toHaveBeenCalledWith(35);

    // Simulate store mutated while soundtrack played
    useEmifyStore.setState({
      currentTrack: rich.tracks[0],
      queue: [rich.tracks[0]],
      queueIndex: 0,
      currentTime: 35,
      isPlaying: true,
    });

    // Close modal -> restores original snapshot and pauses audio
    fireEvent.click(screen.getByRole("button", { name: "Close Lookback" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(togglePlaySpy).toHaveBeenCalledTimes(1);
    const restored = useEmifyStore.getState();
    expect(restored.currentTrack?.id).toBe("orig-track");
    expect(restored.queue.map((t) => t.id)).toEqual(["orig-track", "t-climber"]);
    expect(restored.queueIndex).toBe(0);
    expect(restored.currentTime).toBe(42);
    expect(restored.isPlaying).toBe(false);
  });

  it("Smart Soundtrack stays opt-in when already playing and keeps Lookback Mix when Play Lookback Mix is clicked", () => {
    const nowMs = Date.now();
    const rich = buildRichCatalogAndHistory(nowMs);
    seedPlayHistory(rich.events);

    const activeTrack = makeTrack({ id: "active-session", title: "Already Playing", artist: "DJ Live" });
    const playTrackSpy = vi.fn();
    const seekSpy = vi.fn();
    const onClose = vi.fn();

    useEmifyStore.setState({
      tracks: rich.tracks,
      currentTrack: activeTrack,
      queue: [activeTrack],
      queueIndex: 0,
      currentTime: 88,
      isPlaying: true,
      playTrack: playTrackSpy,
      seek: seekSpy,
      togglePlay: vi.fn(),
    });

    render(
      createElement(WrappedStoryModal, {
        open: true,
        onClose,
        initialPeriod: "month",
      })
    );

    // Must NOT hijack active playback
    const toggleBtn = screen.getByTestId("lookback-soundtrack-toggle");
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
    expect(playTrackSpy).not.toHaveBeenCalled();

    // User opts in via ♪ Soundtrack toggle -> starts slide soundtrack
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");
    expect(playTrackSpy).toHaveBeenCalledTimes(1);

    // Jump to Finale slide (slide 10) and click "Play Lookback Mix"
    fireEvent.click(screen.getByRole("button", { name: "Go to slide 10" }));
    expect(screen.getByTestId("lookback-slide-finale")).toBeInTheDocument();

    playTrackSpy.mockClear();
    fireEvent.click(screen.getByTestId("lookback-play-mix-btn"));
    expect(playTrackSpy).toHaveBeenCalledTimes(1);

    // Simulate store now holding Lookback Mix
    useEmifyStore.setState({
      currentTrack: rich.tracks[0],
      queue: rich.tracks,
      queueIndex: 0,
      currentTime: 0,
      isPlaying: true,
    });

    // Closing should NOT restore activeTrack because user explicitly played Lookback Mix
    fireEvent.click(screen.getByRole("button", { name: "Close Lookback" }));
    expect(useEmifyStore.getState().currentTrack?.id).toBe(rich.tracks[0].id);
  });

  it("switches all 4 Poster PNG themes and wires Download Poster PNG and Per-Slide Save PNG", async () => {
    const nowMs = Date.now();
    const rich = buildRichCatalogAndHistory(nowMs);
    seedPlayHistory(rich.events);

    const posterSpy = vi
      .spyOn(posterRenderer, "downloadLookbackPosterPng")
      .mockResolvedValue(true);
    const slideSpy = vi
      .spyOn(posterRenderer, "downloadLookbackSlidePng")
      .mockResolvedValue(true);

    useEmifyStore.setState({
      tracks: rich.tracks,
      isPlaying: true,
      playTrack: vi.fn(),
      seek: vi.fn(),
      togglePlay: vi.fn(),
    });

    render(
      createElement(WrappedStoryModal, {
        open: true,
        onClose: vi.fn(),
        initialPeriod: "month",
      })
    );

    // Test Per-Slide Save PNG button on Slide 1
    fireEvent.click(screen.getByTestId("lookback-save-slide-btn"));
    await waitFor(() => {
      expect(slideSpy).toHaveBeenCalledTimes(1);
    });
    expect(slideSpy.mock.calls[0][0].periodLabel).toBe("30-Day Lookback");

    // Navigate to Finale slide
    fireEvent.click(screen.getByRole("button", { name: "Go to slide 10" }));

    // Verify all 4 poster themes can be switched and downloaded
    const themes: posterRenderer.LookbackPosterThemeId[] = [
      "editorial",
      "vinyl",
      "receipt",
      "prismatic",
    ];
    for (const themeId of themes) {
      const btn = screen.getByTestId(`lookback-poster-theme-${themeId}`);
      fireEvent.click(btn);
      expect(btn.getAttribute("aria-pressed")).toBe("true");
    }

    // Download with "prismatic" selected
    fireEvent.click(screen.getByTestId("lookback-download-poster-btn"));
    await waitFor(() => {
      expect(posterSpy).toHaveBeenCalledTimes(1);
    });
    expect(posterSpy.mock.calls[0][1]).toBe("prismatic");
    expect(posterSpy.mock.calls[0][0].totalPlays).toBe(12);
  });

  it("switches periods (Month / Season / Year / All-Time) with honest timestamped counts and coverageNote", () => {
    const nowMs = Date.now();
    const inflatedTrack = makeTrack({
      id: "t-inflated",
      title: "Evergreen Hit",
      artist: "Daft Punk",
      durationSecs: 240,
      plays: 500, // 500 all-time Navidrome plays
    });

    // Only 2 timestamped plays 5 days ago
    seedPlayHistory([
      {
        trackId: "t-inflated",
        title: "Evergreen Hit",
        artist: "Daft Punk",
        album: "Discovery",
        durationSecs: 240,
        listenedSecs: 240,
        playedAt: nowMs - 5 * DAY_MS,
      },
      {
        trackId: "t-inflated",
        title: "Evergreen Hit",
        artist: "Daft Punk",
        album: "Discovery",
        durationSecs: 240,
        listenedSecs: 240,
        playedAt: nowMs - 1 * DAY_MS,
      },
    ]);

    useEmifyStore.setState({
      tracks: [inflatedTrack],
      isPlaying: true,
      playTrack: vi.fn(),
      seek: vi.fn(),
      togglePlay: vi.fn(),
    });

    render(
      createElement(WrappedStoryModal, {
        open: true,
        onClose: vi.fn(),
        initialPeriod: "month",
      })
    );

    // Month mode must show honest 2 plays (NOT 500) and a coverageNote pill
    const opening = screen.getByTestId("lookback-slide-opening");
    expect(opening.textContent).toContain("30-Day Lookback");
    expect(opening.textContent).not.toContain("500");
    expect(screen.getByTestId("lookback-coverage-note").textContent).toMatch(/tracked history/i);

    // Switch to Season -> still honest 2 plays + coverageNote
    fireEvent.click(screen.getByTestId("lookback-period-season"));
    expect(screen.getByTestId("lookback-slide-opening").textContent).toContain("Seasonal Lookback");
    expect(screen.getByTestId("lookback-coverage-note")).toBeInTheDocument();

    // Switch to Year -> still honest 2 plays + coverageNote
    fireEvent.click(screen.getByTestId("lookback-period-year"));
    expect(screen.getByTestId("lookback-coverage-note")).toBeInTheDocument();

    // Switch to All-Time -> shows full catalog 500 plays and no coverageNote
    fireEvent.click(screen.getByTestId("lookback-period-all"));
    expect(screen.getByTestId("lookback-slide-opening").textContent).toContain("500");
    expect(screen.queryByTestId("lookback-coverage-note")).toBeNull();
  });

  it("supports tap-left 28% / tap-right 72% navigation on the story stage and Escape to close", () => {
    const nowMs = Date.now();
    const rich = buildRichCatalogAndHistory(nowMs);
    seedPlayHistory(rich.events);
    const onClose = vi.fn();

    useEmifyStore.setState({
      tracks: rich.tracks,
      isPlaying: true,
      playTrack: vi.fn(),
      seek: vi.fn(),
      togglePlay: vi.fn(),
    });

    render(
      createElement(WrappedStoryModal, {
        open: true,
        onClose,
        initialPeriod: "month",
      })
    );

    const stage = screen.getByTestId("lookback-story-stage");
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 400,
      height: 680,
      right: 400,
      bottom: 680,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Tap right 72% (x = 300 -> 75%) -> advances to slide 2
    fireEvent.click(stage, { clientX: 300, clientY: 300 });
    expect(screen.getByTestId("lookback-slide-counter").textContent).toBe("2 / 10");

    // Tap left 28% (x = 40 -> 10%) -> returns to slide 1
    fireEvent.click(stage, { clientX: 40, clientY: 300 });
    expect(screen.getByTestId("lookback-slide-counter").textContent).toBe("1 / 10");

    // Keyboard Escape closes modal
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
