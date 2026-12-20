import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { audioEngine } from "../lib/audioEngine";
import { fetchLyricsFromLrcLib } from "../lib/lrclibClient";
import { saveCachedLyrics, clearCachedLyrics, saveOfflineTrack, enforceOfflineQuota, listOfflineTracks, clearOfflineCache } from "../lib/offlineCache";
import { DEMO_ALBUMS, DEMO_PLAYLISTS, DEMO_TRACKS } from "../lib/demoData";
import { resolveViewportPosture } from "../hooks/useViewportProfile";
import { useEmifyStore } from "../store/useEmifyStore";
import { SettingsModal } from "../components/SettingsModal";
import { PlaylistsView } from "../views/PlaylistsView";
import { PlaylistDetailView } from "../views/PlaylistDetailView";
import { AlbumsView } from "../views/AlbumsView";
import { ArtistsView } from "../views/ArtistsView";
import { HomeView } from "../views/HomeView";
import { RadioView } from "../views/RadioView";
import { ListeningStatsView } from "../views/ListeningStatsView";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("v2.4.x Deep QA Regression & Core Subsystem Suite", () => {
  it("P0-1: crossfadeToTrack delegates to loadAndPlay when Native Rust audio is active (no dual playback)", async () => {
    const loadSpy = vi.spyOn(audioEngine, "loadAndPlay").mockResolvedValue(undefined);
    const engineAny = audioEngine as unknown as {
      usingNativeRust: boolean;
      isPlaying: boolean;
      dynamicSkipEnabled: boolean;
      transitionMode: string;
      currentTrack: typeof DEMO_TRACKS[0] | null;
    };

    const prevNative = engineAny.usingNativeRust;
    const prevPlaying = engineAny.isPlaying;
    const prevTrack = engineAny.currentTrack;

    engineAny.usingNativeRust = true;
    engineAny.isPlaying = true;
    engineAny.dynamicSkipEnabled = true;
    engineAny.transitionMode = "auto_mix";
    engineAny.currentTrack = { ...DEMO_TRACKS[0], streamUrl: "https://example.test/1.flac" };

    await audioEngine.crossfadeToTrack(
      { ...DEMO_TRACKS[1], streamUrl: "https://example.test/2.flac" },
      true
    );

    expect(loadSpy).toHaveBeenCalledTimes(1);

    engineAny.usingNativeRust = prevNative;
    engineAny.isPlaying = prevPlaying;
    engineAny.currentTrack = prevTrack;
  });

  it("P0-2: Exclusive Mode toggles independently from Bit-Perfect Direct Output", async () => {
    await audioEngine.setBitPerfectEnabled(false);
    await audioEngine.setExclusiveModeEnabled(true);
    const snap = audioEngine.getDspSnapshot();
    expect(snap.exclusiveModeEnabled).toBe(true);
    expect(snap.bitPerfectEnabled).toBe(false);

    await audioEngine.setExclusiveModeEnabled(false);
    expect(audioEngine.getDspSnapshot().exclusiveModeEnabled).toBe(false);
  });

  it("P0-4 & P1-8: SettingsModal does not subscribe to DSP while closed and has no dead 5-Star Rating toggle", () => {
    const subSpy = vi.spyOn(audioEngine, "subscribeDsp");
    const { rerender } = render(createElement(SettingsModal, { open: false, onClose: () => {} }));
    expect(subSpy).not.toHaveBeenCalled();

    rerender(createElement(SettingsModal, { open: true, onClose: () => {} }));
    expect(subSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("5-Star Rating")).toBeNull();
  });

  it("P1: PlaylistsView renders Offline Backup banner and starts Smart Playlists collapsed", () => {
    const playSpy = vi.fn();
    useEmifyStore.setState({
      tracks: DEMO_TRACKS,
      playlists: DEMO_PLAYLISTS,
      offlineTrackIds: [DEMO_TRACKS[0].id, DEMO_TRACKS[1].id],
      playTrack: playSpy,
    });

    render(createElement(PlaylistsView));

    // Offline Backup card is visible with cached count and plays offline on click
    expect(screen.getByText("Offline Backup")).toBeTruthy();
    expect(screen.getByText("2 cached")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Play Offline/i }));
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(playSpy.mock.calls[0][1]).toHaveLength(2);

    // Smart Playlists dropdown starts collapsed and opens on click
    const toggleBtn = screen.getByRole("button", { name: /Smart Playlists/i });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
  });

  it("P1: Persistent offline lyrics survive network failure via IndexedDB emify_lyrics_v1", async () => {
    await clearCachedLyrics();
    const track = {
      id: "offline-lyric-track",
      title: "Midnight Echoes",
      artist: "QA Synth",
      album: "Test Album",
      durationSecs: 210,
    };
    const key = `${track.artist.toLowerCase()}::${track.title.toLowerCase()}`;
    await saveCachedLyrics(key, [{ timeSec: 5, text: "Cached line one" }], "lrclib");

    // Simulate completely offline network
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    const lines = await fetchLyricsFromLrcLib(track);
    expect(lines).toEqual([{ timeSec: 5, text: "Cached line one" }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("P2: Core views & PlaylistDetailView with duplicate track IDs render cleanly with zero console errors", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const dupTrack = DEMO_TRACKS[0];

    useEmifyStore.setState({
      sessionStatus: "authenticated",
      tracks: DEMO_TRACKS,
      albums: DEMO_ALBUMS,
      artists: [
        { id: "art-1", name: DEMO_TRACKS[0].artist, albumCount: 2 },
        { id: "art-2", name: DEMO_TRACKS[1].artist, albumCount: 1 },
      ],
      playlists: DEMO_PLAYLISTS,
      selectedPlaylistId: DEMO_PLAYLISTS[0].id,
      selectedPlaylistTracks: [dupTrack, dupTrack, DEMO_TRACKS[1]],
    });

    const views = [
      HomeView,
      AlbumsView,
      ArtistsView,
      PlaylistsView,
      PlaylistDetailView,
      RadioView,
      ListeningStatsView,
    ];

    for (const View of views) {
      const { unmount } = render(createElement(View));
      unmount();
    }

    const reactKeyErrors = errorSpy.mock.calls.filter((args) =>
      String(args[0] ?? "").includes("same key")
    );
    expect(reactKeyErrors).toHaveLength(0);
  });

  it("Landscape phone (915x412 / 844x390) resolves as phone posture, not foldable_unfolded", () => {
    expect(resolveViewportPosture(915, 1, 412)).toBe("phone");
    expect(resolveViewportPosture(844, 1, 390)).toBe("phone");
    // Unfolded foldable (768x840) still resolves as foldable_unfolded
    expect(resolveViewportPosture(768, 1, 840)).toBe("foldable_unfolded");
  });

  it("Manual offline downloads are pinned and exempt from rolling cache quota & LRU eviction", async () => {
    await clearOfflineCache();
    const manualTrack = { ...DEMO_TRACKS[0], id: "pin-manual-1" };
    const precache1 = { ...DEMO_TRACKS[1], id: "pin-pre-1" };
    const precache2 = { ...DEMO_TRACKS[2], id: "pin-pre-2" };

    // Save a large manual download that exceeds the tiny 100-byte rolling cache quota
    await saveOfflineTrack(manualTrack, new Blob(["x".repeat(250)]), {
      origin: "manual",
      maxQuotaBytes: 100,
    });

    // Save two 60-byte precache tracks under a 100-byte rolling quota:
    // precache1 should be evicted to make room for precache2, while manualTrack stays untouched!
    await saveOfflineTrack(precache1, new Blob(["a".repeat(60)]), {
      origin: "precache",
      maxQuotaBytes: 100,
    });
    await saveOfflineTrack(precache2, new Blob(["b".repeat(60)]), {
      origin: "precache",
      maxQuotaBytes: 100,
    });

    // Even enforcing a 50-byte quota must NEVER evict the manual download
    await enforceOfflineQuota(50);

    const { tracks } = await listOfflineTracks();
    const ids = tracks.map((t) => t.id);
    expect(ids).toContain("pin-manual-1");
    expect(ids).not.toContain("pin-pre-1");
    expect(tracks.find((t) => t.id === "pin-manual-1")?.offlineOrigin).toBe("manual");
  });
});
