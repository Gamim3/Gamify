import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ContextMenu } from "../components/ContextMenu";
import { audioEngine } from "../lib/audioEngine";
import {
  clearTrackBreaksCache,
  computeFallbackIntervalBreaks,
  fetchTrackBreaks,
  findNextBreakSec,
  findPrevBreakSec,
  loadLongListenSkipEnabled,
  LONG_LISTEN_MIN_DURATION_SEC,
  LONG_LISTEN_STORAGE_KEY,
  saveLongListenSkipEnabled,
} from "../lib/longListenBreaks";
import { toggleDontRecommendTrack, isDontRecommendTrack } from "../lib/smartQueueEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import { useToastStore } from "../store/useToastStore";
import type { Track } from "../types/music";
import { IngestView } from "../views/IngestView";
import { RadioView } from "../views/RadioView";

const PALETTE: [string, string, string] = ["#1e1b4b", "#312e81", "#0f172a"];

function makeTrack(
  id: string,
  title: string,
  artist: string,
  opts: Partial<Track> = {}
): Track {
  return {
    id,
    title,
    artist,
    album: opts.album ?? "Test Album",
    albumId: opts.albumId ?? `alb-${id}`,
    durationSecs: opts.durationSecs ?? 220,
    bpm: opts.bpm ?? 110,
    genre: opts.genre ?? "Electronic",
    path: opts.path ?? `music/${id}.flac`,
    source: opts.source ?? "navidrome",
    palette: PALETTE,
    ...opts,
  };
}

describe("v2.7.0-dev-4.7: Long-Listen Break Skip, 5-Tile ContextMenu, 1-Click Adventure & Discover Move", () => {
  beforeEach(() => {
    localStorage.clear();
    clearTrackBreaksCache();
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearTrackBreaksCache();
  });

  describe("1. longListenBreaks helpers", () => {
    it("persists enabled flag (default true), computes fallback intervals, and finds next/prev breaks", () => {
      expect(LONG_LISTEN_MIN_DURATION_SEC).toBe(1200);
      expect(loadLongListenSkipEnabled()).toBe(true);

      saveLongListenSkipEnabled(false);
      expect(localStorage.getItem(LONG_LISTEN_STORAGE_KEY)).toBe("0");
      expect(loadLongListenSkipEnabled()).toBe(false);

      saveLongListenSkipEnabled(true);
      expect(loadLongListenSkipEnabled()).toBe(true);

      const fallback = computeFallbackIntervalBreaks(1800, 240);
      expect(fallback).toEqual([240, 480, 720, 960, 1200, 1440, 1680]);

      expect(findNextBreakSec(fallback, 0)).toBe(240);
      expect(findNextBreakSec(fallback, 238)).toBe(480); // 238 + 3 = 241 > 240
      expect(findNextBreakSec(fallback, 1680)).toBeNull();

      expect(findPrevBreakSec(fallback, 100)).toBeNull();
      expect(findPrevBreakSec(fallback, 244)).toBeNull(); // 244 - 5 = 239 < 240
      expect(findPrevBreakSec(fallback, 250)).toBe(240);
      expect(findPrevBreakSec(fallback, 730)).toBe(720);
    });

    it("fetches Companion track breaks, caches per track.id, and falls back when offline or empty", async () => {
      const longTrack = makeTrack("long-1", "Deep Ambient Mix", "DJ Drift", {
        durationSecs: 1800,
        path: "mixes/deep-ambient.flac",
      });

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ breaksSec: [310, 645, 1120, 1510] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

      const first = await fetchTrackBreaks("http://companion.local/", { "x-auth": "1" }, longTrack);
      expect(first).toEqual([310, 645, 1120, 1510]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith(
        "http://companion.local/api/v1/library/track-breaks",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ path: "mixes/deep-ambient.flac" }),
        })
      );

      // Cached on second call
      const second = await fetchTrackBreaks("http://companion.local/", { "x-auth": "1" }, longTrack);
      expect(second).toEqual([310, 645, 1120, 1510]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Offline / empty companionBase falls back to interval breaks
      const offlineTrack = makeTrack("long-offline", "Offline Mix", "DJ Drift", {
        durationSecs: 1500,
      });
      const fallback = await fetchTrackBreaks("", {}, offlineTrack);
      expect(fallback).toEqual(computeFallbackIntervalBreaks(1500));
    });
  });

  describe("2. 5-Tile ContextMenu (Play · Next · Last · Radio · Adventure)", () => {
    it("renders all 5 tiles in a 5-column grid and disables Adventure when no track is playing or on currentTrack", () => {
      const target = makeTrack("t-target", "Midnight Run", "Neon Drive");
      const current = makeTrack("t-current", "Opening Pulse", "Synthwave Lab");

      useEmifyStore.setState({
        currentTrack: null,
        queue: [],
        queueIndex: 0,
        tracks: [current, target],
      });

      const { unmount } = render(
        createElement(ContextMenu, {
          state: { x: 40, y: 40, tracks: [target] },
          onClose: vi.fn(),
        })
      );

      const grid = screen.getByTestId("context-menu-action-tiles");
      const subGrid = screen.getByTestId("context-menu-action-grid");
      expect(subGrid.className).toContain("grid-cols-2");

      expect(within(grid).getByRole("menuitem", { name: "Play Now" })).toHaveTextContent("Play");
      expect(within(grid).getByRole("menuitem", { name: "Play Next" })).toHaveTextContent("Next");
      expect(within(grid).getByRole("menuitem", { name: "Add to Queue" })).toHaveTextContent("Last");
      expect(within(grid).getByRole("menuitem", { name: "Endless Queue" })).toHaveTextContent("Endless Queue");

      const advBtn = within(grid).getByRole("menuitem", { name: "Bridge Path" });
      expect(advBtn).toHaveTextContent("Bridge Path");
      expect(advBtn).toBeDisabled();
      expect(advBtn.getAttribute("title")).toMatch(/Start playing a track first/i);

      unmount();

      // Clicking the already-playing track also disables Adventure
      useEmifyStore.setState({
        currentTrack: current,
        queue: [current],
        queueIndex: 0,
      });
      const { unmount: unmountSame } = render(
        createElement(ContextMenu, {
          state: { x: 40, y: 40, tracks: [current] },
          onClose: vi.fn(),
        })
      );
      const advSame = screen.getByRole("menuitem", { name: "Bridge Path" });
      expect(advSame).toBeDisabled();
      expect(advSame.getAttribute("title")).toMatch(/Already playing/i);
      unmountSame();

      // Clicking a different track enables Adventure and queues bridge on click
      const onClose = vi.fn();
      const queueAdventureSpy = vi.spyOn(useEmifyStore.getState(), "queueAdventureToTrack");
      render(
        createElement(ContextMenu, {
          state: { x: 40, y: 40, tracks: [target] },
          onClose,
        })
      );
      const advEnabled = screen.getByRole("menuitem", { name: "Bridge Path" });
      expect(advEnabled).not.toBeDisabled();
      fireEvent.click(advEnabled);
      expect(queueAdventureSpy).toHaveBeenCalledWith(target, 5);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe("3. 1-Click queueAdventureToTrack (5-track bridge)", () => {
    it("inserts 5 bridge tracks + target right after queueIndex without interrupting currentTrack and excludes DontRecommend", () => {
      const start = makeTrack("adv-start", "Chill Opener", "Artist A", {
        bpm: 90,
        genre: "Ambient",
      });
      const target = makeTrack("adv-target", "Peak Finale", "Artist Z", {
        bpm: 130,
        genre: "Techno",
      });
      const laterQueued = makeTrack("adv-later", "Keep Me Later", "Artist Keep", {
        bpm: 100,
        genre: "House",
      });
      const banned = makeTrack("adv-banned", "Banned Track", "Banned Artist", {
        bpm: 110,
        genre: "Electronic",
      });

      const pool: Track[] = [
        start,
        target,
        laterQueued,
        banned,
        makeTrack("adv-b1", "Bridge 1", "Artist 1", { bpm: 96, genre: "Ambient" }),
        makeTrack("adv-b2", "Bridge 2", "Artist 2", { bpm: 103, genre: "Downtempo" }),
        makeTrack("adv-b3", "Bridge 3", "Artist 3", { bpm: 110, genre: "Electronic" }),
        makeTrack("adv-b4", "Bridge 4", "Artist 4", { bpm: 117, genre: "House" }),
        makeTrack("adv-b5", "Bridge 5", "Artist 5", { bpm: 124, genre: "Techno" }),
        makeTrack("adv-b6", "Bridge 6", "Artist 6", { bpm: 126, genre: "Techno" }),
      ];

      if (!isDontRecommendTrack(banned.id)) {
        toggleDontRecommendTrack(banned.id);
      }

      useEmifyStore.setState({
        currentTrack: start,
        queue: [start, laterQueued],
        queueIndex: 0,
        shuffle: false,
        tracks: pool,
        relatedTracks: [],
      });

      const queuedCount = useEmifyStore.getState().queueAdventureToTrack(target, 5);
      expect(queuedCount).toBe(6); // 5 bridge tracks + target

      const nextState = useEmifyStore.getState();
      // Current track is uninterrupted
      expect(nextState.currentTrack?.id).toBe(start.id);
      expect(nextState.queueIndex).toBe(0);
      // Queue structure: [start, b1..b5, target, laterQueued]
      expect(nextState.queue.length).toBe(8);
      expect(nextState.queue[0].id).toBe(start.id);
      expect(nextState.queue[6].id).toBe(target.id);
      expect(nextState.queue[7].id).toBe(laterQueued.id);

      const bridgeSlice = nextState.queue.slice(1, 6);
      expect(bridgeSlice).toHaveLength(5);
      expect(bridgeSlice.some((t) => t.id === banned.id)).toBe(false);
      expect(new Set(bridgeSlice.map((t) => t.id)).size).toBe(5);

      const toasts = useToastStore.getState().toasts;
      expect(toasts.some((t) => /Adventure queued: 5 bridge tracks → Peak Finale/.test(t.message))).toBe(true);

      // Clean up DontRecommend flag
      if (isDontRecommendTrack(banned.id)) {
        toggleDontRecommendTrack(banned.id);
      }
    });
  });

  describe("4. Long-Listen Break Skip in nextTrack() / prevTrack()", () => {
    it("single-tap Next jumps to next break, single-tap Prev jumps to previous break, and double-tap Next (< 650ms) advances to next track", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-19T12:00:00Z"));

      const longMix = makeTrack("long-mix-1", "60 Min Continuous Mix", "DJ Marathon", {
        durationSecs: 3600,
        path: "mixes/60min.flac",
      });
      const nextNormal = makeTrack("short-next", "Short Outro", "Artist B", {
        durationSecs: 200,
      });

      const seekSpy = vi.spyOn(audioEngine, "seek").mockImplementation(() => {});
      vi.spyOn(audioEngine, "loadAndPlay").mockResolvedValue(undefined as never);
      vi.spyOn(audioEngine, "preloadNext").mockImplementation(() => {});

      // Warm breaks cache with known Companion timestamps
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ breaksSec: [300, 620, 980, 1450] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
      await fetchTrackBreaks("http://companion.local", {}, longMix);

      saveLongListenSkipEnabled(true);
      useEmifyStore.setState({
        currentTrack: longMix,
        duration: 3600,
        currentTime: 60,
        queue: [longMix, nextNormal],
        queueIndex: 0,
        shuffle: false,
        repeatMode: "off",
        jamSession: null,
        companionConnected: true,
      });

      // 1. Single-tap Next -> jumps to Break #1 (300s = 5:00)
      useEmifyStore.getState().nextTrack();
      expect(seekSpy).toHaveBeenCalledWith(300);
      expect(useEmifyStore.getState().currentTime).toBe(300);
      expect(useEmifyStore.getState().currentTrack?.id).toBe(longMix.id);
      expect(
        useToastStore.getState().toasts.some((t) => /Long-Listen Skip → Break #1 \(5:00\)/.test(t.message))
      ).toBe(true);

      // Advance clock > 650ms so next tap is another single-tap
      vi.advanceTimersByTime(1000);
      useEmifyStore.setState({ currentTime: 650 });

      // 2. Single-tap Prev at 650s -> jumps back to Break #2 (620s = 10:20)
      useEmifyStore.getState().prevTrack();
      expect(seekSpy).toHaveBeenCalledWith(620);
      expect(useEmifyStore.getState().currentTime).toBe(620);
      expect(useEmifyStore.getState().currentTrack?.id).toBe(longMix.id);

      // 3. Single-tap Next at 620s -> jumps to Break #3 (980s), then double-tap within 300ms -> advances to nextNormal!
      vi.advanceTimersByTime(1000);
      useEmifyStore.getState().nextTrack();
      expect(useEmifyStore.getState().currentTime).toBe(980);
      expect(useEmifyStore.getState().currentTrack?.id).toBe(longMix.id);

      vi.advanceTimersByTime(300); // < 650 ms -> double-tap!
      useEmifyStore.getState().nextTrack();
      expect(useEmifyStore.getState().currentTrack?.id).toBe(nextNormal.id);
      expect(useEmifyStore.getState().queueIndex).toBe(1);
    });

    it("does not clamp Long-Listen Skip seek to 0 when track.durationSecs is 0 (e.g. local file before tag duration)", () => {
      useEmifyStore.getState().enterDemoMode();
      const baseTrack = useEmifyStore.getState().tracks[0];
      const zeroDurLocalTrack = {
        ...baseTrack,
        id: "local-opus-zero-dur",
        title: "Disco Inferno (Local)",
        durationSecs: 0,
        streamUrl: undefined,
      };
      (audioEngine as unknown as { currentTrack: typeof zeroDurLocalTrack }).currentTrack = zeroDurLocalTrack;
      audioEngine.seek(240);
      expect((audioEngine as unknown as { demoCurrentTime: number }).demoCurrentTime).toBe(240);
    });
  });

  describe("5. Sonic Adventure moved from Internet Radio → Discover", () => {
    it("removes Multi-Stop Sonic Adventure from RadioView and mounts it inside Discover (IngestView)", () => {
      useEmifyStore.getState().enterDemoMode();

      const { unmount: unmountRadio } = render(createElement(RadioView));
      expect(screen.queryByText(/Multi-Stop Sonic Adventure/i)).toBeNull();
      expect(screen.queryByRole("button", { name: /Plan Adventure/i })).toBeNull();
      unmountRadio();

      const { unmount: unmountDiscover } = render(createElement(IngestView));
      // Multi-Stop Sonic Adventure lives in the Sonic Lab tab of the 4-Tab Discover Hub
      fireEvent.click(screen.getByRole("tab", { name: /Sonic Lab/i }));
      expect(screen.getByText(/Multi-Stop Bridge Path/i)).toBeInTheDocument();
      const planBtn = screen.getByRole("button", { name: /Plan Adventure/i });
      expect(planBtn).toBeInTheDocument();

      fireEvent.click(planBtn);
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      unmountDiscover();
    });
  });
});
