import { createElement } from "react";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WrappedStoryModal } from "../components/WrappedStoryModal";
import { fetchLyricsFromLrcLib } from "../lib/lrclibClient";
import { getCachedLyrics } from "../lib/offlineCache";
import * as realtimeClientModule from "../lib/realtimeClient";
import { EQ_STORAGE_KEY, loadSavedEq } from "../store/slices/playbackSlice";
import { useEmifyStore } from "../store/useEmifyStore";
import type { EqSettings, JamSession, Track } from "../types/music";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "trk-p1-1",
    title: "Solaris",
    artist: "Orbital Waves",
    album: "Deep Space",
    durationSecs: 210,
    plays: 12,
    palette: ["#6366f1", "#4c1d95", "#0f1018"],
    source: "navidrome",
    streamUrl: "https://navidrome.local/rest/stream?id=trk-p1-1",
    ...overrides,
  };
}

describe("v2.6.0 Phase 1 store & UI fixes", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  describe("playbackSlice loadSavedEq()", () => {
    it("restores mode, parametricBands, crossfeed, stereoBalance, and monoDownmix from localStorage", () => {
      const saved: EqSettings = {
        enabled: true,
        preset: "Studio Parametric",
        preampDb: -2.5,
        bands: [1, 2, 0, -1, 0, 1, 2, 3, 2, 1],
        replayGain: "album",
        playbackSpeed: 1.25,
        mode: "parametric",
        parametricBands: [
          {
            id: "peq-1",
            enabled: true,
            type: "lowshelf",
            frequency: 85,
            gainDb: 3.5,
            q: 0.71,
          },
          {
            id: "peq-2",
            enabled: false,
            type: "peaking",
            frequency: 3200,
            gainDb: -2.0,
            q: 2.4,
          },
        ],
        crossfeed: 0.45,
        stereoBalance: -0.3,
        monoDownmix: true,
      };

      localStorage.setItem(EQ_STORAGE_KEY, JSON.stringify(saved));
      const restored = loadSavedEq();

      expect(restored.enabled).toBe(true);
      expect(restored.preset).toBe("Studio Parametric");
      expect(restored.preampDb).toBe(-2.5);
      expect(restored.replayGain).toBe("album");
      expect(restored.playbackSpeed).toBe(1.25);
      expect(restored.mode).toBe("parametric");
      expect(restored.parametricBands).toEqual(saved.parametricBands);
      expect(restored.crossfeed).toBe(0.45);
      expect(restored.stereoBalance).toBe(-0.3);
      expect(restored.monoDownmix).toBe(true);
    });

    it("clamps out-of-range DSP fields and preserves round-trip via updateEqSettings", () => {
      localStorage.setItem(
        EQ_STORAGE_KEY,
        JSON.stringify({
          enabled: true,
          mode: "invalid-mode",
          crossfeed: 5,
          stereoBalance: -9,
          monoDownmix: "yes",
          parametricBands: [
            {
              id: "",
              enabled: true,
              type: "unknown",
              frequency: 99999,
              gainDb: -50,
              q: 0.01,
            },
          ],
        })
      );

      const sanitized = loadSavedEq();
      expect(sanitized.mode).toBe("graphic");
      expect(sanitized.crossfeed).toBe(1);
      expect(sanitized.stereoBalance).toBe(-1);
      expect(sanitized.monoDownmix).toBe(false);
      expect(sanitized.parametricBands).toEqual([
        {
          id: "band-1",
          enabled: true,
          type: "peaking",
          frequency: 20000,
          gainDb: -24,
          q: 0.05,
        },
      ]);

      useEmifyStore.getState().updateEqSettings({
        mode: "parametric",
        crossfeed: 0.6,
        stereoBalance: 0.25,
        monoDownmix: true,
        parametricBands: [
          {
            id: "hs-1",
            enabled: true,
            type: "highshelf",
            frequency: 8000,
            gainDb: 1.5,
            q: 0.8,
          },
        ],
      });

      const reloaded = loadSavedEq();
      expect(reloaded.mode).toBe("parametric");
      expect(reloaded.crossfeed).toBe(0.6);
      expect(reloaded.stereoBalance).toBe(0.25);
      expect(reloaded.monoDownmix).toBe(true);
      expect(reloaded.parametricBands?.[0]?.type).toBe("highshelf");
    });
  });

  describe("lrclibClient Pass 2 persistence", () => {
    it("persists Pass 2 cleaned-title matches to IndexedDB via saveCachedLyrics", async () => {
      const track = {
        id: "trk-lrc-pass2",
        title: "Nebula Drift (Remastered 2024)",
        artist: "Phase1 Test Artist",
        album: "Stardust",
        durationSecs: 204,
      };
      const cacheKey = `${track.artist.toLowerCase()}::${track.title.toLowerCase()}`;

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("Remastered+2024") || url.includes("Remastered%202024")) {
          return new Response(null, { status: 404 });
        }
        if (url.includes("/api/get?") && url.includes("track_name=Nebula+Drift")) {
          return new Response(
            JSON.stringify({
              syncedLyrics: "[00:05.00] Drifting through the nebula\n[00:12.50] Stars align tonight",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(null, { status: 404 });
      });
      vi.stubGlobal("fetch", fetchMock);

      const lines = await fetchLyricsFromLrcLib(track);
      expect(lines).toHaveLength(2);
      expect(lines[0]?.text).toBe("Drifting through the nebula");

      // Wait a microtask tick for fire-and-forget saveCachedLyrics to flush to fake-indexeddb
      await new Promise((r) => setTimeout(r, 25));

      const persisted = await getCachedLyrics(cacheKey);
      expect(persisted).not.toBeNull();
      expect(persisted?.source).toBe("lrclib");
      expect(persisted?.lines).toHaveLength(2);
      expect(persisted?.lines[1]?.text).toBe("Stars align tonight");
    });
  });

  describe("WrappedStoryModal Space key isolation", () => {
    it("prevents Space from reaching bubble-phase window listeners while toggling story auto-advance", () => {
      useEmifyStore.setState({
        tracks: [makeTrack()],
        currentTrack: makeTrack(),
        isPlaying: false,
      });

      const bubbleSpy = vi.fn();
      window.addEventListener("keydown", bubbleSpy);

      try {
        render(createElement(WrappedStoryModal, { open: true, onClose: vi.fn() }));

        // Initially auto-advance is active -> button says "Pause story auto-advance"
        expect(screen.getByRole("button", { name: "Pause story auto-advance" })).toBeInTheDocument();

        const ev = new KeyboardEvent("keydown", {
          key: " ",
          code: "Space",
          bubbles: true,
          cancelable: true,
        });
        act(() => {
          document.body.dispatchEvent(ev);
        });

        // WrappedStoryModal toggled auto-advance to paused
        expect(screen.getByRole("button", { name: "Resume story auto-advance" })).toBeInTheDocument();
        // Capture-phase stopImmediatePropagation stopped bubble-phase global shortcuts (e.g. App.tsx togglePlay)
        expect(bubbleSpy).not.toHaveBeenCalled();
        expect(ev.defaultPrevented).toBe(true);
      } finally {
        window.removeEventListener("keydown", bubbleSpy);
      }
    });
  });

  describe("connectJamSlice computeJamPlaybackPositionMs argument order", () => {
    it("passes (session, clockOffsetMs, nowMs) instead of swapped (session, nowMs, clockOffsetMs)", () => {
      const track = makeTrack({ id: "jam-trk-1", durationSecs: 240 });
      const playTrackSpy = vi.fn();
      const nowBefore = Date.now();
      const serverTsMs = nowBefore + 250; // ~+250ms clock offset

      useEmifyStore.setState({
        sessionStatus: "authenticated",
        localDeviceId: "dev-host-1",
        jamRole: "host",
        tracks: [track],
        currentTrack: null,
        isPlaying: false,
        playTrack: playTrackSpy,
      });

      const computeSpy = vi.spyOn(realtimeClientModule, "computeJamPlaybackPositionMs");

      const session: JamSession = {
        roomCode: "JAM123",
        hostDeviceId: "dev-host-1",
        hostUser: "tester",
        partyRemoteOnly: false,
        queueLocked: false,
        permissions: {
          guestCanAdd: true,
          guestCanVote: true,
          guestCanReorder: false,
          guestCanControlPlayback: false,
        },
        isPlaying: true,
        positionMs: 15_000,
        anchorServerTsMs: serverTsMs - 2_000,
        currentTrack: {
          trackId: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album,
          durationSec: track.durationSecs,
        },
        queue: [],
        participants: [],
      };

      useEmifyStore.getState().handleRealtimeMessage({
        type: "jam_state_sync",
        session,
        serverTsMs,
      });

      expect(computeSpy).toHaveBeenCalledTimes(1);
      const [passedSession, passedClockOffsetMs, passedNowMs] = computeSpy.mock.calls[0];
      expect(passedSession).toBe(session);
      // clockOffsetMs should be small (~250ms), NOT an epoch timestamp
      expect(Math.abs(passedClockOffsetMs)).toBeLessThan(10_000);
      // nowMs should be a real epoch timestamp near Date.now()
      expect(passedNowMs).toBeGreaterThanOrEqual(nowBefore);
      expect(passedNowMs).toBeLessThanOrEqual(Date.now() + 100);
    });
  });
});
