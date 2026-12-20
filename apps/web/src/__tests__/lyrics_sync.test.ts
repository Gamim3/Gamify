import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KaraokeStage } from "../components/KaraokeStage";
import { NowPlayingOverlay } from "../components/NowPlayingOverlay";
import { UpNextQueueList } from "../components/UpNextQueueList";
import {
  cycleLyricsSourceForTrack,
  isLyricsPlusDurationMismatch,
  LYRICS_OFFSETS_STORAGE_KEY,
  loadLyricOffsetSec,
  parseLyricsPlusResponse,
  saveLyricOffsetSec,
  type LyricsPlusResponse,
} from "../lib/lyricsPlusClient";
import { saveFlowAnchorMode } from "../lib/smartQueueFlowEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";

function mkTrack(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id,
    title: `Track ${id}`,
    artist: "Test Artist",
    album: "Test Album",
    durationSecs: 200,
    source: "navidrome",
    palette: ["#4c1d95", "#1e1b4b", "#090a12"],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  localStorage.removeItem(LYRICS_OFFSETS_STORAGE_KEY);
  localStorage.removeItem("emify_lyrics_offsets_v1");
  saveFlowAnchorMode("balanced");
  vi.restoreAllMocks();
});

describe("v2.7.0-dev-4.6 Synced Lyrics Reliability & 1-Row Up Next Auto-DJ Header", () => {
  describe("1. LyricsPlus Duration Mismatch Guard (> 12s)", () => {
    it("rejects LyricsPlus responses whose last timestamp extends > 12s past track duration", () => {
      const response: LyricsPlusResponse = {
        lyrics: [
          { time: 10_000, duration: 4_000, text: "Opening line" },
          { time: 195_000, duration: 5_000, text: "Way past 180s track end" },
        ],
      };

      const parsedUnchecked = parseLyricsPlusResponse(response);
      expect(parsedUnchecked).toHaveLength(2);
      expect(isLyricsPlusDurationMismatch(response, parsedUnchecked, 180)).toBe(true);

      const guarded = parseLyricsPlusResponse(response, 180);
      expect(guarded).toEqual([]);
    });

    it("rejects LyricsPlus responses when metadata.duration differs by > 12s (ms or sec)", () => {
      const responseMs: LyricsPlusResponse = {
        metadata: { duration: 240_000 },
        lyrics: [
          { time: 10_000, duration: 3_000, text: "Line one" },
          { time: 175_000, duration: 4_000, text: "Line two" },
        ],
      };
      expect(parseLyricsPlusResponse(responseMs, 200)).toEqual([]);

      const responseSec: LyricsPlusResponse = {
        metadata: { duration: 150 },
        lyrics: [
          { time: 10_000, duration: 3_000, text: "Line one" },
          { time: 145_000, duration: 4_000, text: "Line two" },
        ],
      };
      expect(parseLyricsPlusResponse(responseSec, 200)).toEqual([]);
    });

    it("rejects LyricsPlus responses ending far too early (< 45% duration with diff > 20s) without matching metadata", () => {
      const snippet: LyricsPlusResponse = {
        lyrics: [
          { time: 5_000, duration: 3_000, text: "Preview start" },
          { time: 60_000, duration: 3_000, text: "Preview end" },
        ],
      };
      // 63s < 200 * 0.45 (90s) and 200 - 63 = 137 > 20
      expect(parseLyricsPlusResponse(snippet, 200)).toEqual([]);
    });

    it("accepts valid LyricsPlus matches within ±12s of track duration", () => {
      const valid: LyricsPlusResponse = {
        metadata: { duration: 204_000 },
        lyrics: [
          { time: 12_000, duration: 4_000, text: "Verse one" },
          { time: 196_000, duration: 6_000, text: "Final chorus" },
        ],
      };
      const lines = parseLyricsPlusResponse(valid, 200);
      expect(lines).toHaveLength(2);
      expect(lines[1].text).toBe("Final chorus");
    });
  });

  describe("2. Per-Track Lyric Timing Offset Persistence & Clamping (-15..+15s)", () => {
    it("persists per-track offsets in gamify_lyric_offsets_v1, clamps to -15..+15s, and cleans up zero", () => {
      expect(LYRICS_OFFSETS_STORAGE_KEY).toBe("gamify_lyric_offsets_v1");
      expect(loadLyricOffsetSec("track-a")).toBe(0);

      expect(saveLyricOffsetSec("track-a", 0.5)).toBe(0.5);
      expect(saveLyricOffsetSec("track-b", -1.5)).toBe(-1.5);
      expect(loadLyricOffsetSec("track-a")).toBe(0.5);
      expect(loadLyricOffsetSec("track-b")).toBe(-1.5);

      const stored = JSON.parse(localStorage.getItem(LYRICS_OFFSETS_STORAGE_KEY) || "{}");
      expect(stored["track-a"]).toBe(0.5);
      expect(stored["track-b"]).toBe(-1.5);

      // Clamping to -15..+15s
      expect(saveLyricOffsetSec("track-a", 42)).toBe(15);
      expect(loadLyricOffsetSec("track-a")).toBe(15);
      expect(saveLyricOffsetSec("track-a", -99)).toBe(-15);
      expect(loadLyricOffsetSec("track-a")).toBe(-15);

      // Reset to 0 removes the key
      expect(saveLyricOffsetSec("track-a", 0)).toBe(0);
      expect(loadLyricOffsetSec("track-a")).toBe(0);
      const afterReset = JSON.parse(localStorage.getItem(LYRICS_OFFSETS_STORAGE_KEY) || "{}");
      expect(afterReset["track-a"]).toBeUndefined();
      expect(afterReset["track-b"]).toBe(-1.5);
    });

    it("cycles lyric sources on click in KaraokeStage and updates activeLyricsSource", async () => {
      const track = mkTrack("lyric-cycle-1", {
        syncedLyrics: [
          { timeSec: 5, text: "Embedded lyric line one" },
          { timeSec: 15, text: "Embedded lyric line two" },
        ],
      });

      const cycled = await cycleLyricsSourceForTrack(track, "navidrome");
      expect(cycled?.source).toBe("embedded");
      expect(cycled?.lines[0].text).toBe("Embedded lyric line one");

      useEmifyStore.setState({
        currentTrack: track,
        activeLyrics: [{ timeSec: 5, text: "Navidrome lyric line" }],
        activeLyricsSource: "navidrome",
        currentTime: 6,
        duration: 200,
      });

      render(createElement(KaraokeStage, { immersive: true }));
      const badgeBtn = screen.getByTestId("lyrics-source-switcher");
      expect(badgeBtn.textContent).toContain("Navidrome");

      fireEvent.click(badgeBtn);
      await waitFor(() => {
        expect(useEmifyStore.getState().activeLyricsSource).toBe("embedded");
      });
    });
  });

  describe("3. Ultra-Clean 1-Row Up Next Auto-DJ Header (Zero Duplicate Pills)", () => {
    it("renders exactly 1 Autoplay toggle, Discovery dropdown, Tune Auto-DJ with Stay Close / Adaptive / Wander, Wave Loop toggle, and NO engine pill", () => {
      const t1 = mkTrack("q1");
      const t2 = mkTrack("q2");

      useEmifyStore.setState({
        queue: [t1, t2],
        queueIndex: 0,
        currentTrack: t1,
        infiniteQueue: true,
        smartQueueMode: "balanced",
      });

      render(
        createElement(UpNextQueueList, {
          queue: [t1, t2],
          activeIndex: 0,
          activeTrackId: t1.id,
          isPlaying: true,
          onPlayIndex: vi.fn(),
          onReorder: vi.fn(),
          onRemove: vi.fn(),
          onOpenContextMenu: vi.fn(),
        })
      );

      // 1. Only 1 Autoplay toggle
      const autoplayToggles = screen.getAllByTestId("always-on-autoplay-toggle");
      expect(autoplayToggles).toHaveLength(1);
      expect(autoplayToggles[0].textContent).toContain("Autoplay");

      // 2. Compact Discovery dropdown (Balanced ▾)
      const discoveryToggle = screen.getByTestId("discovery-mode-toggle");
      expect(discoveryToggle.textContent).toContain("Balanced");

      // 3. No FLOW / Classic / Native engine pill in Up Next
      expect(screen.queryByTestId("queue-engine-toggle")).toBeNull();

      // 4. Tune Auto-DJ collapsed by default
      expect(screen.queryByTestId("tune-autodj-panel")).toBeNull();
      const tuneToggle = screen.getByTestId("tune-autodj-toggle");
      expect(tuneToggle.textContent).toContain("Tune Auto-DJ");

      // Expand Tune Auto-DJ
      fireEvent.click(tuneToggle);
      const panel = screen.getByTestId("tune-autodj-panel");
      expect(panel).toBeInTheDocument();

      // Vibe Drift uses Stay Close / Adaptive / Wander — NEVER "Balanced"
      const stayClose = screen.getByTestId("vibe-drift-lock_vibe");
      const adaptive = screen.getByTestId("vibe-drift-balanced");
      const wander = screen.getByTestId("vibe-drift-wander");
      expect(stayClose.textContent).toBe("Stay Close");
      expect(adaptive.textContent).toBe("Adaptive");
      expect(wander.textContent).toBe("Wander");
      expect(panel.textContent).not.toContain("Balanced");

      // Energy Curve sculptor + Wave Loop / Hold End toggle
      expect(screen.getByTestId("energy-curve-sculptor")).toBeInTheDocument();
      const loopToggle = screen.getByTestId("energy-curve-loop-toggle");
      expect(loopToggle.textContent).toContain("Wave Loop");
      fireEvent.click(loopToggle);
      expect(loopToggle.textContent).toContain("Hold End");

      // Live Skip-Steering status + Reset inside Tune Auto-DJ
      expect(screen.getByTestId("skip-steering-badge")).toBeInTheDocument();
      expect(screen.getByTestId("skip-steering-reset")).toBeInTheDocument();
    });

    it("NowPlayingOverlay renders zero duplicate Autoplay pills in Up Next and shows sparkle badge when shuffleMode === 'smart'", () => {
      const t1 = mkTrack("np1");
      const t2 = mkTrack("np2");

      useEmifyStore.setState({
        nowPlayingOpen: true,
        nowPlayingTab: "up_next",
        currentTrack: t1,
        queue: [t1, t2],
        queueIndex: 0,
        isPlaying: true,
        shuffle: true,
        infiniteQueue: true,
        smartQueueMode: "balanced",
        ...({ shuffleMode: "smart" } as Record<string, unknown>),
      });

      render(createElement(NowPlayingOverlay));

      // Exactly 1 Autoplay toggle inside Up Next (no duplicate ∞ Auto button)
      expect(screen.getAllByTestId("always-on-autoplay-toggle")).toHaveLength(1);
      expect(screen.queryByRole("button", { name: "Toggle Infinite Queue" })).toBeNull();

      // Subtle violet sparkle badge (✦) on Shuffle button when shuffleMode === "smart"
      const sparkle = screen.getByTestId("nowplaying-smart-shuffle-badge");
      expect(sparkle.textContent).toBe("✦");
    });
  });
});
