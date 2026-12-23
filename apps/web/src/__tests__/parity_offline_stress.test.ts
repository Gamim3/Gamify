import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { ContextMenu } from "../components/ContextMenu";
import { SettingsModal } from "../components/SettingsModal";
import { TrackInspectorModal } from "../components/TrackInspectorModal";
import {
  clearAllCatalogSnapshots,
  loadCatalogSnapshot,
  makeCatalogScopeKey,
  sanitizeTrackForCatalogCache,
  saveCatalogSnapshot,
} from "../lib/catalogCache";
import { DEMO_ALBUMS, DEMO_TRACKS } from "../lib/demoData";
import {
  CacheQuotaExceededError,
  clearOfflineCache,
  deleteLocalPrivateTrack,
  deleteOfflineTrack,
  enforceOfflineQuota,
  listLocalPrivateTracks,
  listOfflineTracks,
  revokeAllObjectUrls,
  saveLocalPrivateTrack,
  saveOfflineTrack,
} from "../lib/offlineCache";
import { generateSongPath, generateTunableRadio } from "../lib/radioEngine";
import { maskSubsonicUrl, SubsonicClient } from "../lib/subsonic";
import {
  filterAlbums,
  filterArtists,
  filterTracks,
  isLosslessTrack,
  queryTracks,
  sortAlbums,
  sortTracks,
} from "../lib/trackQuery";
import { registerServiceWorker } from "../main";
import { setActiveSubsonicClient } from "../store/clientContext";
import { REMEMBERED_STORAGE_KEY } from "../store/slices/authSlice";
import { PREFERENCES_STORAGE_KEY } from "../store/slices/preferencesSlice";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Album, ArtistSummary, IngestJob, Track, TrackSource } from "../types/music";
import { AlbumDetailView } from "../views/AlbumDetailView";
import { ArtistsView } from "../views/ArtistsView";
import { HomeView } from "../views/HomeView";
import { IngestView } from "../views/IngestView";
import { LibraryView } from "../views/LibraryView";
import { PlaylistDetailView } from "../views/PlaylistDetailView";
import { RadioView } from "../views/RadioView";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeSyntheticTracks(count: number): Track[] {
  const sources: TrackSource[] = ["navidrome", "downloaded", "local_private"];
  const codecs = ["flac", "mp3", "opus", "alac"] as const;
  const genres = ["Synthwave", "Electronic", "Jazz", "Ambient", "Indie Rock"];
  const moods = ["Energize", "Relax", "Focus", "Workout", "Late Night"] as const;

  const out: Track[] = [];
  for (let i = 0; i < count; i++) {
    const source = sources[i % sources.length];
    const suffix = codecs[i % codecs.length];
    const isLossless = suffix === "flac" || suffix === "alac";
    out.push({
      id: `stress-trk-${i.toString().padStart(4, "0")}`,
      title: `Signal Track ${((i * 37) % count).toString().padStart(4, "0")}`,
      artist: `Artist ${(i % 25).toString().padStart(2, "0")}`,
      artistId: `art-${i % 25}`,
      album: `Album ${(i % 50).toString().padStart(2, "0")}`,
      albumId: `alb-${i % 50}`,
      durationSecs: 120 + (i % 240),
      trackNumber: (i % 12) + 1,
      discNumber: i % 30 === 0 ? 2 : 1,
      year: i % 17 === 0 ? undefined : 1995 + (i % 32),
      genre: i % 19 === 0 ? undefined : genres[i % genres.length],
      bitrateKbps: isLossless ? 1024 + (i % 400) : 128 + (i % 3) * 96,
      bitDepth: isLossless ? (i % 2 === 0 ? 24 : 16) : undefined,
      sampleRateHz: isLossless ? 96000 : 48000,
      channels: 2,
      suffix,
      starred: i % 5 === 0,
      bpm: i % 13 === 0 ? undefined : 72 + (i % 93),
      plays: (i * 7) % 120,
      rating: i % 6,
      dateAdded: i % 11 === 0 ? undefined : new Date(1700000000000 + i * 60000).toISOString(),
      mood: moods[i % moods.length],
      palette: ["#6366f1", "#4c1d95", "#0f1018"],
      source,
      streamUrl: `https://music.example.com/rest/stream.view?id=stress-${i}`,
    });
  }
  return out;
}

function makeSyntheticAlbums(count: number): Album[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `stress-alb-${i}`,
    name: `Horizon Album ${i.toString().padStart(2, "0")}`,
    artist: `Artist ${i % 5}`,
    artistId: `art-${i % 5}`,
    year: 2010 + (i % 16),
    genre: i % 2 === 0 ? "Synthwave" : "Ambient",
    songCount: 8 + (i % 6),
    palette: ["#6366f1", "#4c1d95", "#0f1018"],
  }));
}

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  if (typeof window !== "undefined") {
    window.history.replaceState(null, "", "/");
  }
  useEmifyStore.getState().logout();
  setActiveSubsonicClient(null);
  useEmifyStore.setState(useEmifyStore.getInitialState(), true);
  revokeAllObjectUrls();
  await clearOfflineCache();
  await new Promise<void>((resolve) => {
    const req = indexedDB.open("emify_storage_v1", 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("offline_tracks")) {
        db.createObjectStore("offline_tracks", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("local_private_tracks")) {
        db.createObjectStore("local_private_tracks", { keyPath: "id" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("local_private_tracks")) {
        db.close();
        resolve();
        return;
      }
      const tx = db.transaction("local_private_tracks", "readwrite");
      tx.objectStore("local_private_tracks").clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    };
    req.onerror = () => resolve();
  });
  await clearAllCatalogSnapshots();
});

describe("1. trackQuery 1,500-Track Sort/Filter Stress", () => {
  it("sorts and filters 1,500 tracks deterministically under 250ms with missing values last", () => {
    const dataset = makeSyntheticTracks(1500);
    const t0 = performance.now();

    const fields = [
      "title",
      "artist",
      "album",
      "year",
      "genre",
      "bpm",
      "bitrate",
      "duration",
      "plays",
      "rating",
      "dateAdded",
      "codec",
    ] as const;

    for (const field of fields) {
      const asc = sortTracks(dataset, { field, direction: "asc" });
      const desc = sortTracks(dataset, { field, direction: "desc" });
      expect(asc).toHaveLength(1500);
      expect(desc).toHaveLength(1500);
    }

    // Missing BPM values always sort last in both asc and desc
    const bpmAsc = sortTracks(dataset, { field: "bpm", direction: "asc" });
    const bpmDesc = sortTracks(dataset, { field: "bpm", direction: "desc" });
    expect(bpmAsc[0].bpm).toBe(72);
    expect(bpmAsc[bpmAsc.length - 1].bpm).toBeUndefined();
    expect(bpmDesc[0].bpm).toBe(164);
    expect(bpmDesc[bpmDesc.length - 1].bpm).toBeUndefined();

    // Multi-column sort: rating desc, then bpm asc
    const multi = sortTracks(dataset, [
      { field: "rating", direction: "desc" },
      { field: "bpm", direction: "asc" },
    ]);
    const expectedMinRating5Bpm = Math.min(
      ...dataset
        .filter((t) => t.rating === 5 && typeof t.bpm === "number")
        .map((t) => t.bpm as number)
    );
    expect(multi[0].rating).toBe(5);
    expect(multi[0].bpm).toBe(expectedMinRating5Bpm);

    // Combined filter query
    const filtered = queryTracks(
      dataset,
      {
        source: "navidrome",
        genre: "Synthwave",
        mood: "Energize",
        starredOnly: true,
        losslessOnly: true,
        minRating: 3,
        bpmMin: 80,
        bpmMax: 150,
        yearMin: 2000,
        yearMax: 2026,
        query: "Signal",
      },
      { field: "plays", direction: "desc" }
    );

    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(250);
    expect(filtered.length).toBeGreaterThan(0);
    for (const tr of filtered) {
      expect(tr.source).toBe("navidrome");
      expect(tr.genre).toBe("Synthwave");
      expect(tr.starred).toBe(true);
      expect(isLosslessTrack(tr)).toBe(true);
      expect(tr.rating).toBeGreaterThanOrEqual(3);
      expect(tr.bpm).toBeGreaterThanOrEqual(80);
      expect(tr.bpm).toBeLessThanOrEqual(150);
    }

    // Album & Artist helpers
    const albums = makeSyntheticAlbums(12);
    expect(filterAlbums(albums, "Horizon Album 03", "Ambient")).toHaveLength(1);
    const sortedAlbums = sortAlbums(albums, "year", "desc");
    expect((sortedAlbums[0].year ?? 0) >= (sortedAlbums[sortedAlbums.length - 1].year ?? 0)).toBe(true);
    const artists = filterArtists(
      [
        { id: "a1", name: "Zed", albumCount: 2 },
        { id: "a2", name: "Alpha", albumCount: 5 },
      ],
      "alp",
      "albums_desc"
    );
    expect(artists.map((a) => a.name)).toEqual(["Alpha"]);
  });

  it("handles 24-bit non-lossy exclusions cleanly in isLosslessTrack and filters offlineOnly", () => {
    const mp3HighBit: Track = {
      ...DEMO_TRACKS[0],
      id: "mp3-1",
      suffix: "mp3",
      bitDepth: 24,
      source: "navidrome",
    };
    const flacTrack: Track = {
      ...DEMO_TRACKS[0],
      id: "flac-1",
      suffix: "flac",
      source: "downloaded",
    };
    expect(isLosslessTrack(mp3HighBit)).toBe(false);
    expect(isLosslessTrack(flacTrack)).toBe(true);

    const offlineFiltered = filterTracks([mp3HighBit, flacTrack], {
      offlineOnly: true,
      offlineIds: new Set(["flac-1"]),
    });
    expect(offlineFiltered.map((t) => t.id)).toEqual(["flac-1"]);
  });
});

describe("2. Virtualized LibraryView, Album/Artist Search & HomeView Pagination", () => {
  it("renders windowed virtual rows for 1,500 tracks and shifts window on scroll & density change", async () => {
    const stressTracks = makeSyntheticTracks(1500);
    useEmifyStore.getState().enterDemoMode();
    useEmifyStore.setState({ tracks: stressTracks });

    render(createElement(LibraryView, { mode: "tracks" }));

    const initialRows = screen.getAllByTestId("virtual-track-row");
    expect(initialRows.length).toBeGreaterThan(0);
    expect(initialRows.length).toBeLessThan(60);
    expect(initialRows[0]).toHaveAttribute("data-density", "comfortable");

    const firstIdBefore = initialRows[0].getAttribute("data-track-id");
    const scroller = screen.getByTestId("library-virtual-scroller");
    fireEvent.scroll(scroller, { target: { scrollTop: 15000 } });

    const scrolledRows = screen.getAllByTestId("virtual-track-row");
    expect(scrolledRows.length).toBeGreaterThan(0);
    expect(scrolledRows.length).toBeLessThan(60);
    expect(scrolledRows[0].getAttribute("data-track-id")).not.toBe(firstIdBefore);

    // Density & column toggle
    useEmifyStore.getState().setDensity("compact");
    await waitFor(() => {
      const compactRows = screen.getAllByTestId("virtual-track-row");
      expect(compactRows[0]).toHaveAttribute("data-density", "compact");
      expect(compactRows[0].style.height).toBe("40px");
    });

    useEmifyStore.getState().toggleVisibleColumn("bpm");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^BPM/i })).toBeInTheDocument();
    });

    // Multi-row Ctrl+Click & Shift+Click selection & batch Clear
    const visibleRows = screen.getAllByTestId("virtual-track-row");
    fireEvent.click(visibleRows[0], { ctrlKey: true });
    fireEvent.click(visibleRows[2], { shiftKey: true });
    expect(screen.getByText(/3 selected/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Clear$/i }));
    expect(screen.queryByText(/selected/i)).not.toBeInTheDocument();
  });

  it("filters albums in LibraryView mode='albums' and artists in ArtistsView via searchQuery", () => {
    useEmifyStore.getState().enterDemoMode();
    const albums = makeSyntheticAlbums(6);
    useEmifyStore.setState({
      albums,
      artists: [
        { id: "art-1", name: "Kaelen Voss", albumCount: 3 },
        { id: "art-2", name: "Solaris Echo", albumCount: 2 },
      ],
      searchQuery: "Horizon Album 04",
    });

    const { unmount } = render(createElement(LibraryView, { mode: "albums" }));
    expect(screen.getByText("Horizon Album 04")).toBeInTheDocument();
    expect(screen.queryByText("Horizon Album 01")).not.toBeInTheDocument();
    unmount();

    useEmifyStore.setState({ searchQuery: "Solaris" });
    render(createElement(ArtistsView));
    expect(screen.getByText("Solaris Echo")).toBeInTheDocument();
    expect(screen.queryByText("Kaelen Voss")).not.toBeInTheDocument();
  });

  it("renders redesigned HomeView sections, flips Favorite Tracks CoverFlow, and refreshes Rediscover Albums via Subsonic", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rest/getAlbumList2.view") && url.includes("type=random")) {
        return jsonResponse({
          "subsonic-response": {
            status: "ok",
            albumList2: {
              album: [{ id: "refreshed-1", name: "Refreshed Rediscover", artist: "Voss", songCount: 9 }],
            },
          },
        });
      }
      if (url.includes("/rest/getAlbumList2.view")) {
        return jsonResponse({
          "subsonic-response": {
            status: "ok",
            albumList2: { album: [] },
          },
        });
      }
      return jsonResponse({ "subsonic-response": { status: "ok" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const albums = makeSyntheticAlbums(8);
    useEmifyStore.getState().enterDemoMode();
    useEmifyStore.setState({
      sessionStatus: "authenticated",
      albums,
    });
    setActiveSubsonicClient(
      new SubsonicClient({
        navidromeUrl: "https://music.example.com",
        username: "gami",
        password: "secret",
      })
    );

    render(createElement(HomeView));
    expect(screen.getAllByTestId("home-album-card")[0]).toHaveTextContent("Horizon Album 00");

    // Flip Random Picks infinite 3D CoverFlow forward & back
    fireEvent.click(screen.getByRole("button", { name: "Next Random Pick" }));
    fireEvent.click(screen.getByRole("button", { name: "Previous Random Pick" }));

    // Favorite Tracks renders the infinite 2D canvas
    expect(screen.getByTestId("favorite-tracks-canvas")).toBeInTheDocument();

    // Refresh Rediscover Albums via Subsonic
    fireEvent.click(screen.getByRole("button", { name: "Refresh Rediscover Albums" }));
    await waitFor(() => {
      expect(screen.getAllByTestId("home-rediscover-card")[0]).toHaveTextContent("Refreshed Rediscover");
    });
  });
});

describe("3. Subsonic Parity, Playlist CRUD, Scrobble Threshold & View Hardening", () => {
  it("encodes array params, stream quality/format, finite ReplayGain, search3 artists & masks URLs", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rest/createPlaylist.view")) {
        return jsonResponse({
          "subsonic-response": {
            status: "ok",
            playlist: { id: "nd-pl-new", name: "Synth Run", songCount: 2, duration: 300 },
          },
        });
      }
      if (url.includes("/rest/search3.view")) {
        return jsonResponse({
          "subsonic-response": {
            status: "ok",
            searchResult3: {
              song: [
                {
                  id: "s-rg",
                  title: "Zero Gain Song",
                  duration: 200,
                  replayGain: { trackGain: 0, albumGain: -3.5, trackPeak: 0.98 },
                },
              ],
              album: [{ id: "a-1", name: "Found Album", artist: "Found Artist" }],
              artist: [{ id: "ar-1", name: "Found Artist", albumCount: 4 }],
            },
          },
        });
      }
      return jsonResponse({ "subsonic-response": { status: "ok" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new SubsonicClient({
      navidromeUrl: "https://music.example.com",
      username: "gami",
      password: "top-secret-password",
    });

    const streamUrl = client.getStreamUrl("song-1", {
      streamingQuality: "320",
      streamFormat: "opus",
    });
    const parsedStream = new URL(streamUrl);
    expect(parsedStream.searchParams.get("maxBitRate")).toBe("320");
    expect(parsedStream.searchParams.get("format")).toBe("opus");

    const masked = maskSubsonicUrl(streamUrl);
    expect(masked).toContain("t=***");
    expect(masked).toContain("s=***");
    expect(masked).not.toContain("top-secret-password");

    const searchRes = await client.search("Zero");
    expect(searchRes.artists).toHaveLength(1);
    expect(searchRes.artists[0].name).toBe("Found Artist");
    expect(searchRes.tracks[0].replayGainTrackDb).toBe(0);
    expect(searchRes.tracks[0].replayGainAlbumDb).toBe(-3.5);

    const created = await client.createPlaylist("Synth Run", ["s1", "s2"]);
    expect(created.id).toBe("nd-pl-new");
    const createUrl = new URL(
      String(fetchMock.mock.calls.find(([u]) => String(u).includes("createPlaylist.view"))![0])
    );
    expect(createUrl.searchParams.getAll("songId")).toEqual(["s1", "s2"]);

    await client.updatePlaylist("nd-pl-new", {
      songIdToAdd: ["s3"],
      songIndexToRemove: [0, 1],
    });
    const updateUrl = new URL(
      String(fetchMock.mock.calls.find(([u]) => String(u).includes("updatePlaylist.view"))![0])
    );
    expect(updateUrl.searchParams.getAll("songIdToAdd")).toEqual(["s3"]);
    expect(updateUrl.searchParams.getAll("songIndexToRemove")).toEqual(["0", "1"]);

    await client.deletePlaylist("nd-pl-new");
    expect(
      fetchMock.mock.calls.some(([u]) => String(u).includes("deletePlaylist.view"))
    ).toBe(true);
  });

  it("submits scrobble(id, true) once at >=50% threshold and respects scrobbleEnabled=false", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) =>
      jsonResponse({ "subsonic-response": { status: "ok" } })
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new SubsonicClient({
      navidromeUrl: "https://music.example.com",
      username: "gami",
      password: "secret",
    });
    setActiveSubsonicClient(client);
    useEmifyStore.setState({
      sessionStatus: "authenticated",
      serverConfig: {
        navidromeUrl: "https://music.example.com",
        username: "gami",
        password: "secret",
        demoMode: false,
      },
      scrobbleEnabled: true,
    });

    const navTrack: Track = {
      ...DEMO_TRACKS[0],
      id: "nd-scrob-1",
      source: "navidrome",
      durationSecs: 200,
      streamUrl: "https://music.example.com/rest/stream.view?id=nd-scrob-1",
    };

    useEmifyStore.getState().playTrack(navTrack, [navTrack]);
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([u]) => String(u).includes("scrobble.view") && String(u).includes("submission=false"))
      ).toBe(true);
    });

    // Below 50% (100s) -> no submission=true yet
    useEmifyStore.getState().seek(50);
    expect(
      fetchMock.mock.calls.filter(([u]) => String(u).includes("submission=true"))
    ).toHaveLength(0);

    // Past 50% -> emits submission=true exactly once
    useEmifyStore.getState().seek(105);
    useEmifyStore.getState().seek(150);
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.filter(([u]) => String(u).includes("submission=true"))
      ).toHaveLength(1);
    });

    // Null currentTrack seek guard
    useEmifyStore.setState({ currentTrack: null });
    expect(() => useEmifyStore.getState().seek(25)).not.toThrow();

    // scrobbleEnabled = false suppresses scrobbling
    fetchMock.mockClear();
    useEmifyStore.getState().setScrobbleEnabled(false);
    useEmifyStore.getState().playTrack(navTrack, [navTrack]);
    useEmifyStore.getState().seek(120);
    expect(
      fetchMock.mock.calls.filter(([u]) => String(u).includes("scrobble.view"))
    ).toHaveLength(0);
  });

  it("supports liveSearch fallback, PlaylistDetailView rename/reorder/delete, RadioView mobile selects & IngestView failed badge", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Network down");
    }));

    useEmifyStore.getState().enterDemoMode();
    const fallbackRes = await useEmifyStore.getState().liveSearch(DEMO_TRACKS[0].title.slice(0, 5));
    expect(fallbackRes.tracks.length).toBeGreaterThan(0);

    // PlaylistDetailView rename, reorder, delete
    const pl = await useEmifyStore.getState().createServerPlaylist("Morning Run", [
      DEMO_TRACKS[0].id,
      DEMO_TRACKS[1].id,
    ]);
    await useEmifyStore.getState().openPlaylist(pl!);

    const { unmount: unmountPl } = render(createElement(PlaylistDetailView));
    fireEvent.click(screen.getByRole("button", { name: "Rename playlist" }));
    const nameInput = screen.getByLabelText("Playlist name");
    fireEvent.change(nameInput, { target: { value: "Evening Drive" } });
    fireEvent.click(screen.getByRole("button", { name: "Save playlist name" }));
    expect(screen.getByText("Evening Drive")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: `Move ${DEMO_TRACKS[0].title} down` }));
    expect(useEmifyStore.getState().selectedPlaylistTracks.map((t) => t.id)).toEqual([
      DEMO_TRACKS[1].id,
      DEMO_TRACKS[0].id,
    ]);

    fireEvent.click(screen.getByRole("button", { name: "More playlist actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete Playlist/i }));
    fireEvent.click(screen.getByRole("button", { name: /Confirm Delete/i }));
    await waitFor(() => {
      expect(useEmifyStore.getState().playlists.some((p) => p.id === pl!.id)).toBe(false);
    });
    unmountPl();

    // RadioView renders Internet Radio stations page
    const { unmount: unmountRadio } = render(createElement(RadioView));
    expect(screen.getByRole("heading", { name: /Internet Radio/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Add Station/i })).toBeInTheDocument();
    unmountRadio();

    // Discover (IngestView) renders 4-Tab Discover Hub with Daily Cuts & Sonic Lab
    const { unmount: unmountDiscover } = render(createElement(IngestView));
    expect(screen.getByRole("heading", { name: /Daily Cuts/i })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Sonic Lab/i })).toBeInTheDocument();
    unmountDiscover();

    // radioEngine timeout fallback
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
          return new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener("abort", () => {
              const e = new Error("Aborted");
              e.name = "AbortError";
              rej(e);
            });
          });
        })
      );
      const radioPromise = generateTunableRadio(
        DEMO_TRACKS[0],
        "Blend",
        DEMO_TRACKS,
        "http://companion.local:4534",
        true,
        { "X-Emify-User": "gami", "X-Emify-Pass": "pw" }
      );
      await vi.advanceTimersByTimeAsync(5000);
      const radioOut = await radioPromise;
      expect(radioOut.source).toBe("hybrid_local");

      const pathPromise = generateSongPath(
        DEMO_TRACKS[0],
        DEMO_TRACKS[2],
        DEMO_TRACKS,
        5,
        "http://companion.local:4534",
        true
      );
      await vi.advanceTimersByTimeAsync(5000);
      const pathOut = await pathPromise;
      expect(pathOut.source).toBe("bpm_bridge");
    } finally {
      vi.useRealTimers();
    }

    // IngestView empty & amber failed badge
    const failedJob: IngestJob = {
      id: "job-fail-1",
      sourceLabel: "https://youtube.com/watch?v=invalid",
      kind: "youtube",
      status: "failed",
      progressPct: 0,
      createdAt: "Just now",
      error: "Unsupported URL",
    };
    useEmifyStore.setState({ ingestJobs: [failedJob] });
    render(createElement(IngestView));
    fireEvent.click(screen.getByRole("tab", { name: /Local Upload/i }));
    expect(screen.getByText("Failed")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear Finished" }));
    expect(screen.getByText(/No upload jobs in this view/i)).toBeInTheDocument();
  });
});

describe("4. 1,500-Track Queue Stress & Smart Queue Actions", () => {
  it("handles 1,500-track queue mutations, snapshot save/restore, and out-of-bounds resilience", () => {
    const bigQueue = makeSyntheticTracks(1500);
    useEmifyStore.getState().enterDemoMode();
    useEmifyStore.setState({ tracks: bigQueue });

    useEmifyStore.getState().playTrack(bigQueue[0], bigQueue);
    expect(useEmifyStore.getState().queue).toHaveLength(1500);

    for (let i = 0; i < 20; i++) {
      useEmifyStore.getState().nextTrack();
    }
    expect(useEmifyStore.getState().queueIndex).toBe(20);

    useEmifyStore.getState().prevTrack();
    expect(useEmifyStore.getState().queueIndex).toBe(19);

    useEmifyStore.getState().playNext(bigQueue[500]);
    expect(useEmifyStore.getState().queue[20].id).toBe(bigQueue[500].id);

    useEmifyStore.getState().reorderQueue(20, 5);
    expect(useEmifyStore.getState().queue[5].id).toBe(bigQueue[500].id);
    expect(useEmifyStore.getState().queueIndex).toBe(20);

    // Out-of-bounds & NaN resilience
    useEmifyStore.getState().reorderQueue(-1, 10);
    useEmifyStore.getState().reorderQueue(Number.NaN, 10);
    expect(useEmifyStore.getState().queue).toHaveLength(1501);

    const snap = useEmifyStore.getState().saveQueueSnapshot("Stress Queue 1500");
    useEmifyStore.getState().clearCompletedQueue();
    expect(useEmifyStore.getState().queueIndex).toBe(0);
    expect(useEmifyStore.getState().queue).toHaveLength(1481);

    useEmifyStore.getState().restoreQueueSnapshot(snap.id);
    expect(useEmifyStore.getState().queue).toHaveLength(1501);
    expect(useEmifyStore.getState().queueIndex).toBe(20);

    useEmifyStore.getState().shuffleQueue();
    expect(useEmifyStore.getState().queue).toHaveLength(1501);
    useEmifyStore.getState().removeFromQueue(0);
    expect(useEmifyStore.getState().queue).toHaveLength(1500);
  });
});

describe("5. TrackInspectorModal, SettingsModal & ContextMenu UI", () => {
  it("renders TrackInspectorModal with codec/ReplayGain/DSP details and masks credentials", () => {
    const track: Track = {
      ...DEMO_TRACKS[0],
      id: "hi-res-1",
      title: "Midnight Telemetry",
      suffix: "flac",
      bitDepth: 24,
      sampleRateHz: 96000,
      bitrateKbps: 2800,
      channels: 2,
      sizeBytes: 42_000_000,
      path: "/music/Voss/Midnight.flac",
      replayGainTrackDb: -4.2,
      replayGainTrackPeak: 0.9123,
      streamUrl:
        "https://music.example.com/rest/stream.view?u=gami&t=secrettoken123&s=saltsalt&id=hi-res-1",
    };

    render(createElement(TrackInspectorModal, { track, open: true, onClose: () => {} }));

    expect(screen.getByText("Midnight Telemetry")).toBeInTheDocument();
    expect(screen.getByText("24-bit")).toBeInTheDocument();
    expect(screen.getByText(/96\.0 kHz/)).toBeInTheDocument();
    expect(screen.getByText("-4.20 dB")).toBeInTheDocument();
    expect(screen.getByText(/\/music\/Voss\/Midnight\.flac/)).toBeInTheDocument();
    expect(screen.getByText(/t=\*\*\*/)).toBeInTheDocument();
    expect(screen.getByText(/s=\*\*\*/)).toBeInTheDocument();
    expect(screen.queryByText(/secrettoken123/)).not.toBeInTheDocument();
  });

  it("updates preferences and clears offline cache via SettingsModal", async () => {
    const user = userEvent.setup();
    useEmifyStore.getState().enterDemoMode();
    await saveOfflineTrack(DEMO_TRACKS[0], new Blob(["offline-audio"], { type: "audio/mpeg" }));
    await useEmifyStore.getState().hydrateOffline();

    render(createElement(SettingsModal, { open: true, onClose: () => {} }));

    await user.click(screen.getByRole("button", { name: "Compact" }));
    await user.click(screen.getByRole("button", { name: "BPM" }));
    await user.click(screen.getByRole("button", { name: "320 kbps" }));
    await user.click(screen.getByRole("button", { name: "Opus" }));
    await user.click(screen.getByLabelText(/Scrobble to Navidrome/i));
    await user.click(screen.getByRole("button", { name: "1 GB" }));
    await user.click(screen.getByRole("button", { name: /Clear Offline Cache/i }));

    await waitFor(() => {
      expect(useEmifyStore.getState().offlineTrackIds).toHaveLength(0);
    });
    expect(useEmifyStore.getState().density).toBe("compact");
    expect(useEmifyStore.getState().streamingQuality).toBe("320");
    expect(useEmifyStore.getState().streamFormat).toBe("opus");
    expect(useEmifyStore.getState().scrobbleEnabled).toBe(false);
    expect(useEmifyStore.getState().cacheStats.quotaBytes).toBe(1024 * 1024 * 1024);
    expect(localStorage.getItem(PREFERENCES_STORAGE_KEY)).toContain('"compact"');
  });

  it("opens ContextMenu on right-click in LibraryView, triggers actions, and closes on Escape", () => {
    useEmifyStore.getState().enterDemoMode();
    const target = DEMO_TRACKS[1];

    render(createElement(LibraryView, { mode: "tracks" }));
    const rows = screen.getAllByTestId("virtual-track-row");
    const targetRow = rows.find((r) => r.getAttribute("data-track-id") === target.id) ?? rows[0];

    fireEvent.contextMenu(targetRow, { clientX: 120, clientY: 160 });
    const menu = screen.getByRole("menu", { name: "Track actions" });
    expect(menu).toBeInTheDocument();

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Play Next" }));
    expect(useEmifyStore.getState().queue[1].id).toBe(
      targetRow.getAttribute("data-track-id")
    );

    // Reopen and inspect (now top-level Track Info & DSP)
    fireEvent.contextMenu(targetRow, { clientX: 120, clientY: 160 });
    fireEvent.click(screen.getByRole("menuitem", { name: /Track Info & DSP/i }));
    expect(useEmifyStore.getState().inspectedTrack?.id).toBe(
      targetRow.getAttribute("data-track-id")
    );

    // Reopen and close with Escape
    fireEvent.contextMenu(targetRow, { clientX: 120, clientY: 160 });
    expect(screen.getByRole("menu", { name: "Track actions" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "Track actions" })).not.toBeInTheDocument();
  });
});

describe("6. catalogCache Scoped IDB Persistence & Offline Boot Fallback", () => {
  it("isolates snapshots by server+user, strips tokens, hydrates offline boot, and clears on logout", async () => {
    const signedTrack: Track = {
      ...DEMO_TRACKS[0],
      id: "cat-1",
      source: "navidrome",
      streamUrl: "https://server-a.example.com/rest/stream.view?u=alice&t=tokA&s=saltA&id=cat-1",
      coverArtId: "cov-1",
      coverArtUrl: "https://server-a.example.com/rest/getCoverArt.view?u=alice&t=tokA&s=saltA&id=cov-1",
    };

    await saveCatalogSnapshot({
      navidromeUrl: "https://server-a.example.com/",
      username: "alice",
      serverVersion: "0.54.0",
      tracks: [signedTrack],
      albums: [DEMO_ALBUMS[0]],
      artists: [{ id: "a1", name: "Alice Artist", albumCount: 1 }],
      playlists: [],
    });

    await saveCatalogSnapshot({
      navidromeUrl: "https://server-b.example.com",
      username: "bob",
      serverVersion: "0.54.0",
      tracks: [{ ...DEMO_TRACKS[1], id: "cat-bob", source: "navidrome" }],
      albums: [],
      artists: [],
      playlists: [],
    });

    expect(makeCatalogScopeKey("https://server-a.example.com/", "Alice")).toBe(
      "https://server-a.example.com::alice"
    );

    const snapA = await loadCatalogSnapshot("https://server-a.example.com", "alice");
    const snapB = await loadCatalogSnapshot("https://server-b.example.com", "bob");
    expect(snapA?.tracks.map((t) => t.id)).toEqual(["cat-1"]);
    expect(snapB?.tracks.map((t) => t.id)).toEqual(["cat-bob"]);
    expect(snapA?.tracks[0].streamUrl).toBeUndefined();
    expect(snapA?.tracks[0].coverArtUrl).toBeUndefined();

    // Remembered credentials + unreachable network -> hydrateSession uses offline fallback
    localStorage.setItem(
      REMEMBERED_STORAGE_KEY,
      JSON.stringify({
        navidromeUrl: "https://server-a.example.com",
        username: "alice",
        password: "pw",
        companionUrl: "",
      })
    );
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Offline");
    }));

    await useEmifyStore.getState().hydrateSession();
    expect(useEmifyStore.getState().sessionStatus).toBe("authenticated");
    expect(useEmifyStore.getState().connectionStatus).toBe("disconnected");
    expect(useEmifyStore.getState().tracks.some((t) => t.id === "cat-1")).toBe(true);

    // Interactive LoginPage submission stays gated on network error
    useEmifyStore.getState().logout();
    expect(await loadCatalogSnapshot("https://server-a.example.com", "alice")).toBeNull();

    render(createElement(App));
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Navidrome Server URL"), "https://server-a.example.com");
    await user.type(screen.getByLabelText("Username"), "alice");
    await user.type(screen.getByLabelText("Password"), "pw");
    await user.click(screen.getByRole("button", { name: /^Sign In$/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/Unable to reach Navidrome/i);
    });
    expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
  });
});

describe("7. offlineCache URL Leak Prevention, Quota Eviction & Batch Cancel", () => {
  it("reuses object URLs on list, revokes on overwrite/delete/clear, and enforces LRU quota", async () => {
    let counter = 0;
    const createSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:test-url-${++counter}`);
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    try {
      const t1 = { ...DEMO_TRACKS[0], id: "off-1", source: "navidrome" as const };
      const t2 = { ...DEMO_TRACKS[1], id: "off-2", source: "navidrome" as const };
      const t3 = { ...DEMO_TRACKS[2], id: "off-3", source: "navidrome" as const };

      await saveOfflineTrack(t1, new Blob([new Uint8Array(600)]), {
        maxQuotaBytes: 1500,
        savedAt: 1000,
      });
      await saveOfflineTrack(t2, new Blob([new Uint8Array(600)]), {
        maxQuotaBytes: 1500,
        savedAt: 2000,
      });

      const createdBeforeList = createSpy.mock.calls.length;
      const listed1 = await listOfflineTracks();
      const listed2 = await listOfflineTracks();
      expect(listed1.tracks.map((t) => t.streamUrl)).toEqual(
        listed2.tracks.map((t) => t.streamUrl)
      );
      expect(createSpy.mock.calls.length).toBe(createdBeforeList);

      // Saving t3 (600B) under 1500B quota evicts oldest (t1) and revokes its URL
      await saveOfflineTrack(t3, new Blob([new Uint8Array(600)]), {
        maxQuotaBytes: 1500,
        savedAt: 3000,
      });
      const afterEvict = await listOfflineTracks();
      expect(afterEvict.totalBytes).toBeLessThanOrEqual(1500);
      expect(afterEvict.tracks.map((t) => t.id).sort()).toEqual(["off-2", "off-3"]);
      expect(revokeSpy).toHaveBeenCalledWith("blob:test-url-1");

      // Single blob over quota throws CacheQuotaExceededError
      await expect(
        saveOfflineTrack(t1, new Blob([new Uint8Array(2000)]), { maxQuotaBytes: 1500 })
      ).rejects.toBeInstanceOf(CacheQuotaExceededError);

      // Delete & clear revoke remaining URLs
      await deleteOfflineTrack("off-2");
      expect(revokeSpy).toHaveBeenCalledWith("blob:test-url-2");

      const localSaved = await saveLocalPrivateTrack(
        { ...DEMO_TRACKS[3], id: "loc-1", source: "local_private" },
        new Blob([new Uint8Array(100)])
      );
      await deleteLocalPrivateTrack(localSaved.id);
      expect(revokeSpy).toHaveBeenCalledWith(localSaved.streamUrl);

      await clearOfflineCache();
      expect(revokeSpy).toHaveBeenCalledWith("blob:test-url-3");
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it("reconciles re-downloaded byte totals without double-counting and aborts in-flight batch fetch on cancelDownloads", async () => {
    let secondFetchAborted = false;
    const fetchedIds: string[] = [];

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetchedIds.push(url);

      if (url.includes("b-0")) {
        return Promise.resolve(new Response(new Uint8Array(500)));
      }
      // Second track hangs until AbortSignal fires
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          secondFetchAborted = true;
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    useEmifyStore.getState().enterDemoMode();
    const batch: Track[] = [0, 1, 2, 3, 4].map((i) => ({
      ...DEMO_TRACKS[0],
      id: `b-${i}`,
      title: `Batch ${i}`,
      source: "navidrome",
      streamUrl: `https://music.example.com/rest/stream.view?id=b-${i}`,
    }));

    const batchPromise = useEmifyStore.getState().downloadTracksBatch(batch);

    await waitFor(() => {
      expect(fetchedIds).toHaveLength(2);
    });

    useEmifyStore.getState().cancelDownloads();
    await batchPromise;

    expect(secondFetchAborted).toBe(true);
    expect(fetchedIds).toHaveLength(2); // tracks #3-#5 never started
    expect(useEmifyStore.getState().downloadProgress.active).toBe(false);
    expect(useEmifyStore.getState().offlineTrackIds).toEqual(["b-0"]);
    expect(useEmifyStore.getState().offlineStorageBytes).toBe(500);

    // Re-downloading b-0 must not double count bytes
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(500))));
    await useEmifyStore.getState().downloadTrackOffline({
      ...batch[0],
      source: "navidrome",
    });
    expect(useEmifyStore.getState().offlineStorageBytes).toBe(500);
  });
});

describe("8. PWA sw.js Bypass Rules & registerServiceWorker Safety", () => {
  it("guards registerServiceWorker safely across disabled, Tauri, mock registration, and error states", async () => {
    expect(await registerServiceWorker({ enabled: false })).toBeNull();

    const registerMock = vi.fn().mockResolvedValue({ scope: "/" });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { register: registerMock },
    });

    const reg = await registerServiceWorker({ enabled: true, swUrl: "/sw.js" });
    expect(reg).toEqual({ scope: "/" });
    expect(registerMock).toHaveBeenCalledWith("/sw.js", { scope: "/" });

    registerMock.mockRejectedValueOnce(new Error("SecurityError"));
    expect(await registerServiceWorker({ enabled: true })).toBeNull();

    // Tauri environment skips SW registration
    (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {};
    try {
      registerMock.mockClear();
      expect(await registerServiceWorker({ enabled: true })).toBeNull();
      expect(registerMock).not.toHaveBeenCalled();
    } finally {
      delete (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__;
    }
  });

  it("bypasses /rest/, /api/, /ws/, /health, Range, POST, and cross-origin requests in public/sw.js", async () => {
    const fsMod = (await import(/* @vite-ignore */ `${"node:"}fs`)) as {
      readFileSync: (p: string, enc: string) => string;
    };
    const pathMod = (await import(/* @vite-ignore */ `${"node:"}path`)) as {
      resolve: (...p: string[]) => string;
    };
    const proc = (globalThis as unknown as { process: { cwd: () => string } }).process;
    const swPath = pathMod.resolve(proc.cwd(), "public/sw.js");
    const swCode = fsMod.readFileSync(swPath, "utf8");

    const listeners: Record<string, (event: unknown) => void> = {};
    const mockCache = {
      addAll: vi.fn().mockResolvedValue(undefined),
      put: vi.fn().mockResolvedValue(undefined),
    };
    const mockSelf = {
      location: { origin: "https://emify.local" },
      skipWaiting: vi.fn().mockResolvedValue(undefined),
      clients: { claim: vi.fn().mockResolvedValue(undefined) },
      addEventListener: (type: string, cb: (event: unknown) => void) => {
        listeners[type] = cb;
      },
    };
    const mockCaches = {
      open: vi.fn().mockResolvedValue(mockCache),
      keys: vi.fn().mockResolvedValue(["emify-shell-v0", "emify-shell-v1"]),
      delete: vi.fn().mockResolvedValue(true),
      match: vi.fn().mockResolvedValue(new Response("cached", { status: 200 })),
    };
    const mockFetch = vi.fn().mockResolvedValue(new Response("network", { status: 200 }));

    const fn = new Function("self", "caches", "fetch", "URL", swCode);
    fn(mockSelf, mockCaches, mockFetch, URL);

    expect(typeof listeners.fetch).toBe("function");

    const dispatchFetch = (
      url: string,
      opts: { method?: string; headers?: Record<string, string>; mode?: string } = {}
    ): Promise<Response> | null => {
      let respondedWith: Promise<Response> | null = null;
      const req = {
        url,
        method: opts.method ?? "GET",
        mode: opts.mode ?? "cors",
        headers: new Headers(opts.headers ?? {}),
      };
      listeners.fetch({
        request: req,
        respondWith: (p: Promise<Response>) => {
          respondedWith = p;
        },
      });
      return respondedWith;
    };

    // Bypassed routes must NOT call event.respondWith
    expect(dispatchFetch("https://emify.local/rest/stream.view?id=1")).toBeNull();
    expect(dispatchFetch("https://emify.local/api/v1/jam/sessions")).toBeNull();
    expect(dispatchFetch("https://emify.local/ws/realtime")).toBeNull();
    expect(dispatchFetch("https://emify.local/health")).toBeNull();
    expect(dispatchFetch("https://emify.local/sw.js")).toBeNull();
    expect(dispatchFetch("https://other-origin.example.com/assets/app.js")).toBeNull();
    expect(dispatchFetch("https://emify.local/assets/app.js", { method: "POST" })).toBeNull();
    expect(
      dispatchFetch("https://emify.local/media/track.flac", { headers: { range: "bytes=0-100" } })
    ).toBeNull();

    // Same-origin assets & SPA navigation ARE handled
    const assetPromise = dispatchFetch("https://emify.local/assets/index-123.js");
    expect(assetPromise).not.toBeNull();
    expect(await (await assetPromise)!.text()).toBe("cached");

    const navPromise = dispatchFetch("https://emify.local/albums", { mode: "navigate" });
    expect(navPromise).not.toBeNull();
    expect(await (await navPromise)!.text()).toBe("network");
  });
});

describe("9. M5 Iteration 2 Regressions (NaN Query, Mutex LRU, Auth Pagination/Cancel, Sanitizer, Inspector URI)", () => {
  it("(a) handles NaN in plays, rating, bpm, year, duration across 1,200-track multi-column sortTracks and filterTracks", () => {
    const base = makeSyntheticTracks(1200);
    const poisoned = base.map((t, i) => ({
      ...t,
      plays: i % 11 === 0 ? Number.NaN : t.plays,
      rating: i % 9 === 0 ? Number.NaN : t.rating,
      bpm: i % 7 === 0 ? Number.NaN : t.bpm,
      year: i % 13 === 0 ? Number.NaN : t.year,
      durationSecs: i % 15 === 0 ? Number.NaN : t.durationSecs,
      trackNumber: i % 17 === 0 ? Number.NaN : t.trackNumber,
    }));

    for (const field of ["plays", "rating", "bpm", "year", "duration", "trackNumber"] as const) {
      const asc = sortTracks(poisoned, { field, direction: "asc" });
      const desc = sortTracks(poisoned, { field, direction: "desc" });
      expect(asc).toHaveLength(1200);
      expect(desc).toHaveLength(1200);

      const getNum = (tr: Track): number | undefined => {
        if (field === "duration") return tr.durationSecs;
        if (field === "trackNumber") return tr.trackNumber;
        return tr[field];
      };

      // All finite values must appear in monotonic order BEFORE any NaN/undefined tail
      for (const [list, dir] of [[asc, 1], [desc, -1]] as const) {
        let seenMissing = false;
        let prevFinite: number | null = null;
        for (const tr of list) {
          const val = getNum(tr);
          const isFinite = typeof val === "number" && Number.isFinite(val);
          if (!isFinite) {
            seenMissing = true;
          } else {
            expect(seenMissing).toBe(false);
            if (field !== "trackNumber" && prevFinite !== null) {
              expect((val - prevFinite) * dir).toBeGreaterThanOrEqual(0);
            }
            prevFinite = val;
          }
        }
      }
    }

    // Multi-column sort with NaN in plays, rating, bpm
    const multi = sortTracks(poisoned, [
      { field: "plays", direction: "desc" },
      { field: "rating", direction: "desc" },
      { field: "bpm", direction: "asc" },
    ]);
    expect(multi).toHaveLength(1200);
    expect(Number.isFinite(multi[0].plays)).toBe(true);

    // filterTracks must exclude every NaN track for minRating, bpmMin/Max, yearMin/Max
    const filtered = filterTracks(poisoned, {
      minRating: 3,
      bpmMin: 90,
      bpmMax: 140,
      yearMin: 2005,
      yearMax: 2024,
    });
    expect(filtered.length).toBeGreaterThan(0);
    for (const tr of filtered) {
      expect(Number.isFinite(tr.rating)).toBe(true);
      expect(tr.rating!).toBeGreaterThanOrEqual(3);
      expect(Number.isFinite(tr.bpm)).toBe(true);
      expect(tr.bpm!).toBeGreaterThanOrEqual(90);
      expect(tr.bpm!).toBeLessThanOrEqual(140);
      expect(Number.isFinite(tr.year)).toBe(true);
      expect(tr.year!).toBeGreaterThanOrEqual(2005);
      expect(tr.year!).toBeLessThanOrEqual(2024);
    }
  });

  it("(b) enforces maxQuotaBytes across concurrent Promise.all saveOfflineTrack and deterministic LRU eviction on timestamp collision", async () => {
    const tA = { ...DEMO_TRACKS[0], id: "conc-a", source: "navidrome" as const };
    const tB = { ...DEMO_TRACKS[1], id: "conc-b", source: "navidrome" as const };

    await Promise.all([
      saveOfflineTrack(tA, new Blob([new Uint8Array(600)]), { maxQuotaBytes: 1000 }),
      saveOfflineTrack(tB, new Blob([new Uint8Array(600)]), { maxQuotaBytes: 1000 }),
    ]);

    const afterConcurrent = await listOfflineTracks();
    expect(afterConcurrent.totalBytes).toBeLessThanOrEqual(1000);
    expect(afterConcurrent.tracks).toHaveLength(1);

    await clearOfflineCache();

    // Rapid 5 saves within the exact same 1ms tick without explicit savedAt must stay strictly monotonic
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      for (let i = 0; i < 5; i++) {
        await saveOfflineTrack(
          { ...DEMO_TRACKS[0], id: `tick-${i}`, source: "navidrome" },
          new Blob([new Uint8Array(200)])
        );
      }
    } finally {
      dateNowSpy.mockRestore();
    }

    const evictedTick = await enforceOfflineQuota(400);
    expect(evictedTick.evictedIds).toEqual(["tick-0", "tick-1", "tick-2"]);
    expect((await listOfflineTracks()).tracks.map((t) => t.id).sort()).toEqual(["tick-3", "tick-4"]);

    await clearOfflineCache();

    // Explicit identical savedAt timestamp collision must evict deterministically by id
    await saveOfflineTrack(
      { ...DEMO_TRACKS[0], id: "col-b", source: "navidrome" },
      new Blob([new Uint8Array(400)]),
      { savedAt: 1000 }
    );
    await saveOfflineTrack(
      { ...DEMO_TRACKS[1], id: "col-a", source: "navidrome" },
      new Blob([new Uint8Array(400)]),
      { savedAt: 1000 }
    );

    const evictedCollision = await enforceOfflineQuota(400);
    expect(evictedCollision.evictedIds).toEqual(["col-a"]);
    expect((await listOfflineTracks()).tracks.map((t) => t.id)).toEqual(["col-b"]);
  });

  it("(c) logout() cancels active downloadTracksBatch without post-logout IDB writes; login() resets scrobbledPlaySessionId and paginates 1,250+ tracks", async () => {
    // Part 1: logout() cancels active downloadTracksBatch
    const fetchDelayed = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/rest/stream.view")) {
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(new Response(new Uint8Array(400)));
          }, 80);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return Promise.resolve(jsonResponse({ "subsonic-response": { status: "ok" } }));
    });
    vi.stubGlobal("fetch", fetchDelayed);

    useEmifyStore.getState().enterDemoMode();
    const batch = [0, 1, 2].map((i) => ({
      ...DEMO_TRACKS[0],
      id: `logout-dl-${i}`,
      source: "navidrome" as const,
      streamUrl: `https://music.example.com/rest/stream.view?id=logout-dl-${i}`,
    }));

    const batchPromise = useEmifyStore.getState().downloadTracksBatch(batch);
    await new Promise((r) => setTimeout(r, 20));
    useEmifyStore.getState().logout();
    await batchPromise;
    await new Promise((r) => setTimeout(r, 100));

    expect(useEmifyStore.getState().downloadProgress.active).toBe(false);
    expect((await listOfflineTracks()).tracks).toHaveLength(0);

    // Part 2: login() paginates getSongsPage across 1,250 tracks while getRandomSongs obeys size=80, and resets scrobbledPlaySessionId
    const totalSongs = 1250;
    const allServerSongs = Array.from({ length: totalSongs }, (_, i) => ({
      id: `srv-song-${i.toString().padStart(4, "0")}`,
      title: `Paginated Track ${i}`,
      artist: i < 10 ? `Artist ${i}` : "Artist Common",
      artistId: i < 10 ? `srv-art-${i}` : "srv-art-common",
      album: `Album ${i % 20}`,
      albumId: `srv-alb-${i % 20}`,
      duration: 200,
      suffix: "flac",
    }));
    const search3Offsets: number[] = [];
    const search3HasQuery: boolean[] = [];

    const specServerFetch = vi.fn(async (input: RequestInfo | URL) => {
      const parsed = new URL(String(input));
      if (parsed.pathname.endsWith("/rest/ping.view")) {
        return jsonResponse({
          "subsonic-response": { status: "ok", serverVersion: "0.54.2", openSubsonic: true },
        });
      }
      if (parsed.pathname.endsWith("/rest/getAlbumList2.view")) {
        return jsonResponse({ "subsonic-response": { status: "ok", albumList2: { album: [] } } });
      }
      if (parsed.pathname.endsWith("/rest/getRandomSongs.view")) {
        const size = Number(parsed.searchParams.get("size") ?? "80");
        return jsonResponse({
          "subsonic-response": {
            status: "ok",
            randomSongs: { song: allServerSongs.slice(0, Math.min(80, size)) },
          },
        });
      }
      if (parsed.pathname.endsWith("/rest/search3.view")) {
        search3HasQuery.push(parsed.searchParams.has("query"));
        const count = Number(parsed.searchParams.get("songCount") ?? "200");
        const offset = Number(parsed.searchParams.get("songOffset") ?? "0");
        search3Offsets.push(offset);
        return jsonResponse({
          "subsonic-response": {
            status: "ok",
            searchResult3: { song: allServerSongs.slice(offset, offset + count) },
          },
        });
      }
      if (parsed.pathname.endsWith("/rest/getArtists.view")) {
        return jsonResponse({
          "subsonic-response": {
            status: "ok",
            artists: {
              index: [
                {
                  artist: [{ id: "srv-art-only", name: "Artist Only From GetArtists", albumCount: 3 }],
                },
              ],
            },
          },
        });
      }
      return jsonResponse({ "subsonic-response": { status: "ok" } });
    });
    vi.stubGlobal("fetch", specServerFetch);

    // Simulate previously scrobbled session before re-login without logout()
    useEmifyStore.setState({ playSessionId: 7, scrobbledPlaySessionId: 7 });

    const ok = await useEmifyStore.getState().login(
      {
        navidromeUrl: "https://music.example.com",
        username: "gami",
        password: "secret",
        companionUrl: "",
        demoMode: false,
      },
      false
    );
    expect(ok).toBe(true);
    expect(useEmifyStore.getState().tracks).toHaveLength(1250);
    expect(search3Offsets).toEqual([0, 200, 400, 600, 800, 1000, 1200]);
    expect(search3HasQuery.every(Boolean)).toBe(true);
    expect(useEmifyStore.getState().scrobbledPlaySessionId).toBeNull();
    expect(useEmifyStore.getState().queue).toHaveLength(0);
    expect(useEmifyStore.getState().currentTrack).toBeNull();

    // Playing a track after login must still scrobble once at >= 50%
    useEmifyStore.getState().playTrack(useEmifyStore.getState().tracks[0]);
    useEmifyStore.getState().seek(110);
    await waitFor(() => {
      expect(
        specServerFetch.mock.calls.some(
          ([u]) => String(u).includes("scrobble.view") && String(u).includes("submission=true")
        )
      ).toBe(true);
    });
  });

  it("(d) hydrateOffline() preserves serverArtists from getArtists.view", async () => {
    const serverArtists: ArtistSummary[] = [
      { id: "art-server-only", name: "Artist Only From GetArtists", albumCount: 4 },
      { id: "art-1", name: "Aurora Synth", albumCount: 2 },
    ];
    useEmifyStore.setState({
      sessionStatus: "authenticated",
      tracks: [DEMO_TRACKS[0]],
      albums: [DEMO_ALBUMS[0]],
      artists: serverArtists,
    });

    await saveOfflineTrack(DEMO_TRACKS[0], new Blob([new Uint8Array(128)]));
    await useEmifyStore.getState().hydrateOffline();

    const artistNames = useEmifyStore.getState().artists.map((a) => a.name);
    expect(artistNames).toContain("Artist Only From GetArtists");
    expect(artistNames).toContain("Aurora Synth");
  });

  it("(e) catalogCache strips t/s/p and URL userinfo from non-navidrome tracks while preserving u and non-credential params", async () => {
    const leakedDownloaded: Track = {
      ...DEMO_TRACKS[0],
      id: "dl-leaked",
      source: "downloaded",
      path: "/music/Voss/Midnight.flac",
      streamUrl:
        "https://alice:basicpass@server-one.local/rest/stream.view?u=alice&t=LEAKED_TOK&s=LEAKED_SALT&p=PLAIN_PW&id=dl-leaked&maxBitRate=320",
      coverArtId: undefined,
      coverArtUrl:
        "https://server-one.local/rest/getCoverArt.view?u=alice&T=UPPER_TOK&S=UPPER_SALT&id=cov-1",
    };
    const sanitizedRelative = sanitizeTrackForCatalogCache({
      ...DEMO_TRACKS[1],
      id: "rel-leaked",
      source: "local_private",
      streamUrl: "/rest/stream.view?u=alice&t=REL_TOK&s=REL_SALT&id=rel-leaked",
    });

    expect(sanitizedRelative.streamUrl).toBe("/rest/stream.view?u=alice&id=rel-leaked");

    await saveCatalogSnapshot({
      navidromeUrl: "https://server-one.local",
      username: "alice",
      tracks: [leakedDownloaded],
      albums: [],
      artists: [],
      playlists: [],
    });

    const snap = await loadCatalogSnapshot("https://server-one.local", "alice");
    expect(snap).not.toBeNull();
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain("LEAKED_TOK");
    expect(serialized).not.toContain("LEAKED_SALT");
    expect(serialized).not.toContain("PLAIN_PW");
    expect(serialized).not.toContain("basicpass");
    expect(serialized).not.toContain("UPPER_TOK");
    expect(serialized).not.toContain("UPPER_SALT");
    expect(snap!.tracks[0].streamUrl).toBe(
      "https://server-one.local/rest/stream.view?u=alice&id=dl-leaked&maxBitRate=320"
    );
    expect(snap!.tracks[0].coverArtUrl).toBe(
      "https://server-one.local/rest/getCoverArt.view?u=alice&id=cov-1"
    );
    expect(snap!.tracks[0].path).toBe("/music/Voss/Midnight.flac");
  });

  it("(f) TrackInspectorModal reflects maxBitRate=320 in Masked Stream URI immediately after SettingsModal change without manual Refresh", async () => {
    const user = userEvent.setup();
    const client = new SubsonicClient({
      navidromeUrl: "https://music.example.com",
      username: "gami",
      password: "super-secret-password",
    });
    setActiveSubsonicClient(client);

    const track: Track = {
      ...DEMO_TRACKS[0],
      id: "insp-320",
      source: "navidrome",
      streamUrl:
        "https://music.example.com/rest/stream.view?u=gami&t=oldtok&s=oldsalt&v=1.16.1&c=Emify&f=json&id=insp-320",
    };

    useEmifyStore.setState({
      sessionStatus: "authenticated",
      streamingQuality: "original",
      streamFormat: "raw",
    });

    const { unmount } = render(createElement(SettingsModal, { open: true, onClose: () => {} }));
    await user.click(screen.getByRole("button", { name: "320 kbps" }));
    unmount();

    render(createElement(TrackInspectorModal, { track, open: true, onClose: () => {} }));

    expect(screen.getByText(/320 kbps · RAW/)).toBeInTheDocument();
    expect(screen.getByText(/maxBitRate=320/)).toBeInTheDocument();
    expect(screen.getByText(/t=\*\*\*/)).toBeInTheDocument();
    expect(screen.queryByText(/super-secret-password/)).not.toBeInTheDocument();
  });

  function createIdbGetAllGate(
    shouldPause: (storeName: string, result: unknown) => boolean,
    expectedPausedCount = 1
  ) {
    const originalGetAll = IDBObjectStore.prototype.getAll;
    const pausedEntries: Array<{
      req: IDBRequest<unknown[]>;
      userOnSuccess: ((this: IDBRequest<unknown[]>, ev: Event) => unknown) | null;
      deferredEvent: Event | null;
    }> = [];
    let released = false;

    let resolveEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      resolveEntered = resolve;
    });

    const spy = vi
      .spyOn(IDBObjectStore.prototype, "getAll")
      .mockImplementation(function (
        this: IDBObjectStore,
        ...args: Parameters<IDBObjectStore["getAll"]>
      ) {
        const storeName = this.name;
        const req = originalGetAll.apply(this, args);
        if (released) {
          return req;
        }

        let userOnSuccess: ((this: IDBRequest<unknown[]>, ev: Event) => unknown) | null = null;
        let registered = false;

        Object.defineProperty(req, "onsuccess", {
          configurable: true,
          get() {
            if (released || req.readyState !== "done" || registered) {
              return userOnSuccess;
            }
            if (!shouldPause(storeName, req.result)) {
              return userOnSuccess;
            }
            registered = true;
            const entry = {
              req,
              userOnSuccess,
              deferredEvent: null as Event | null,
            };
            pausedEntries.push(entry);
            return (ev: Event) => {
              if (released) {
                return entry.userOnSuccess?.call(req, ev);
              }
              entry.deferredEvent = ev;
              if (
                pausedEntries.length >= expectedPausedCount &&
                pausedEntries.every((e) => e.deferredEvent !== null)
              ) {
                resolveEntered();
              }
            };
          },
          set(fn: ((this: IDBRequest<unknown[]>, ev: Event) => unknown) | null) {
            userOnSuccess = fn;
          },
        });

        return req;
      });

    const release = () => {
      if (released) return;
      released = true;
      for (const entry of pausedEntries.splice(0)) {
        if (entry.deferredEvent && entry.userOnSuccess) {
          entry.userOnSuccess.call(entry.req, entry.deferredEvent);
        }
      }
    };

    return { spy, enteredPromise, release };
  }

  it("(g) logout() mid-IDB listOfflineTracks() in downloadTrackOffline and downloadTracksBatch leaves 0 unrevoked blob: URLs and 0 extra IDB tracks", async () => {
    let urlSeq = 0;
    const activeUrls = new Set<string>();
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:race-g-${++urlSeq}`;
      activeUrls.add(url);
      return url;
    });
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      activeUrls.delete(url);
    });

    let singleGate: ReturnType<typeof createIdbGetAllGate> | null = null;
    let batchGate: ReturnType<typeof createIdbGetAllGate> | null = null;

    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(new Uint8Array(256)))
      );

      const seedTrack: Track = {
        ...DEMO_TRACKS[0],
        id: "race-g-seed",
        source: "navidrome",
        streamUrl: "https://music.example.com/rest/stream.view?id=race-g-seed",
      };
      const singleTrack: Track = {
        ...DEMO_TRACKS[1],
        id: "race-g-single",
        source: "navidrome",
        streamUrl: "https://music.example.com/rest/stream.view?id=race-g-single",
      };
      const batchTrack: Track = {
        ...DEMO_TRACKS[2],
        id: "race-g-batch",
        source: "navidrome",
        streamUrl: "https://music.example.com/rest/stream.view?id=race-g-batch",
      };

      // Seed a pre-existing cached track in offline_tracks (its blob: URL is active in memory)
      await saveOfflineTrack(seedTrack, new Blob([new Uint8Array(128)]), { savedAt: 1000 });
      expect(activeUrls.size).toBe(1);

      // Case 1: standalone downloadTrackOffline() racing logout() during post-save listOfflineTracks()
      useEmifyStore.setState({
        sessionStatus: "authenticated",
        tracks: [seedTrack, singleTrack],
        albums: [DEMO_ALBUMS[0]],
        artists: [],
      });

      singleGate = createIdbGetAllGate(
        (storeName, result) =>
          storeName === "offline_tracks" &&
          Array.isArray(result) &&
          result.some((r) => (r as { id?: string })?.id === singleTrack.id),
        1
      );

      const singlePromise = useEmifyStore.getState().downloadTrackOffline(singleTrack);
      await singleGate.enteredPromise;

      useEmifyStore.getState().logout();
      expect(Array.from(activeUrls)).toEqual([]);

      singleGate.release();
      await expect(singlePromise).rejects.toMatchObject({ name: "AbortError" });
      singleGate.spy.mockRestore();
      singleGate = null;

      expect(Array.from(activeUrls)).toEqual([]);
      expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
      expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
      expect(useEmifyStore.getState().downloadingIds).toEqual({});

      const afterSingle = await listOfflineTracks();
      expect(afterSingle.tracks.map((t) => t.id)).toEqual([seedTrack.id]);

      // Case 2: downloadTracksBatch() racing logout() during post-save listOfflineTracks()
      useEmifyStore.setState({
        sessionStatus: "authenticated",
        tracks: [seedTrack, batchTrack],
        albums: [DEMO_ALBUMS[0]],
        artists: [],
      });

      batchGate = createIdbGetAllGate(
        (storeName, result) =>
          storeName === "offline_tracks" &&
          Array.isArray(result) &&
          result.some((r) => (r as { id?: string })?.id === batchTrack.id),
        1
      );

      const batchPromise = useEmifyStore.getState().downloadTracksBatch([batchTrack]);
      await batchGate.enteredPromise;

      useEmifyStore.getState().logout();
      expect(Array.from(activeUrls)).toEqual([]);

      batchGate.release();
      await batchPromise;
      batchGate.spy.mockRestore();
      batchGate = null;

      expect(Array.from(activeUrls)).toEqual([]);
      expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
      expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
      expect(useEmifyStore.getState().downloadProgress.active).toBe(false);
      expect(useEmifyStore.getState().downloadingIds).toEqual({});

      const afterBatch = await listOfflineTracks();
      expect(afterBatch.tracks.map((t) => t.id)).toEqual([seedTrack.id]);
    } finally {
      singleGate?.release();
      singleGate?.spy.mockRestore();
      batchGate?.release();
      batchGate?.spy.mockRestore();
      revokeAllObjectUrls();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("(h) logout() mid-IDB during hydrateOffline() leaves 0 active blob: URLs and does not pollute offlineTrackIds or localTracks", async () => {
    let urlSeq = 0;
    const activeUrls = new Set<string>();
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:race-h-${++urlSeq}`;
      activeUrls.add(url);
      return url;
    });
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      activeUrls.delete(url);
    });

    let gate: ReturnType<typeof createIdbGetAllGate> | null = null;

    try {
      const offlineSeed: Track = {
        ...DEMO_TRACKS[0],
        id: "race-h-offline",
        source: "navidrome",
      };
      const localSeed: Track = {
        ...DEMO_TRACKS[1],
        id: "race-h-local",
        source: "local_private",
      };

      await saveOfflineTrack(offlineSeed, new Blob([new Uint8Array(128)]), { savedAt: 1000 });
      await saveLocalPrivateTrack(localSeed, new Blob([new Uint8Array(128)]));
      expect(activeUrls.size).toBe(2);

      useEmifyStore.setState({
        sessionStatus: "authenticated",
        tracks: [DEMO_TRACKS[2]],
        albums: [DEMO_ALBUMS[0]],
        artists: [],
        offlineTrackIds: [],
        localTracks: [],
      });

      gate = createIdbGetAllGate(
        (storeName) => storeName === "offline_tracks" || storeName === "local_private_tracks",
        2
      );

      const hydratePromise = useEmifyStore.getState().hydrateOffline();
      await gate.enteredPromise;

      useEmifyStore.getState().logout();
      expect(Array.from(activeUrls)).toEqual([]);

      gate.release();
      await hydratePromise;
      gate.spy.mockRestore();
      gate = null;

      expect(Array.from(activeUrls)).toEqual([]);
      expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
      expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
      expect(useEmifyStore.getState().offlineTrackIds).toEqual([]);
      expect(useEmifyStore.getState().localTracks).toEqual([]);
      expect(useEmifyStore.getState().tracks).toEqual([]);
    } finally {
      gate?.release();
      gate?.spy.mockRestore();
      revokeAllObjectUrls();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it("(i) login() validation failures from demo session tear down blob: URLs, offline/local tracks, catalog, and playback while preserving authError", async () => {
    let urlSeq = 0;
    const activeUrls = new Set<string>();
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:race-i-${++urlSeq}`;
      activeUrls.add(url);
      return url;
    });
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      activeUrls.delete(url);
    });

    const cases: Array<{
      label: string;
      cfg: { navidromeUrl: string; username: string; password: string; companionUrl: string };
      expectedError: RegExp;
    }> = [
      {
        label: "invalid navidromeUrl",
        cfg: { navidromeUrl: "not-a-valid-url", username: "gami", password: "pw", companionUrl: "" },
        expectedError: /valid http:\/\/ or https:\/\/ Navidrome server URL/i,
      },
      {
        label: "empty password",
        cfg: { navidromeUrl: "https://music.example.com", username: "gami", password: "", companionUrl: "" },
        expectedError: /Enter your Navidrome password/i,
      },
      {
        label: "invalid companionUrl",
        cfg: {
          navidromeUrl: "https://music.example.com",
          username: "gami",
          password: "pw",
          companionUrl: "ftp://bad-companion",
        },
        expectedError: /valid http:\/\/ or https:\/\/ Gamify Connect URL/i,
      },
    ];

    try {
      const offlineSeed: Track = {
        ...DEMO_TRACKS[0],
        id: "val-off-seed",
        source: "navidrome",
      };
      const localSeed: Track = {
        ...DEMO_TRACKS[1],
        id: "val-loc-seed",
        source: "local_private",
      };

      await saveOfflineTrack(offlineSeed, new Blob([new Uint8Array(128)]), { savedAt: 1000 });
      await saveLocalPrivateTrack(localSeed, new Blob([new Uint8Array(128)]));

      for (const c of cases) {
        useEmifyStore.getState().enterDemoMode();
        await useEmifyStore.getState().hydrateOffline();

        expect(activeUrls.size, c.label).toBe(2);
        expect(useEmifyStore.getState().offlineTrackIds, c.label).toContain("val-off-seed");
        expect(useEmifyStore.getState().localTracks.map((t) => t.id), c.label).toContain("val-loc-seed");

        const ok = await useEmifyStore.getState().login(c.cfg, false);
        expect(ok, c.label).toBe(false);

        const state = useEmifyStore.getState();
        expect(state.sessionStatus, c.label).toBe("unauthenticated");
        expect(Array.from(activeUrls), c.label).toEqual([]);
        expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length, c.label).toBe(0);
        expect(state.offlineTrackIds, c.label).toEqual([]);
        expect(state.localTracks, c.label).toEqual([]);
        expect(state.tracks, c.label).toEqual([]);
        expect(state.queue, c.label).toEqual([]);
        expect(state.currentTrack, c.label).toBeNull();
        expect(state.albums, c.label).toEqual([]);
        expect(state.artists, c.label).toEqual([]);
        expect(state.playlists, c.label).toEqual([]);
        expect(state.isPlaying, c.label).toBe(false);
        expect(state.authError ?? "", c.label).toMatch(c.expectedError);
        expect(state.connectionError ?? "", c.label).toMatch(c.expectedError);
      }
    } finally {
      revokeAllObjectUrls();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it("(j) login() ping() failure from demo session clears tracks, queue, currentTrack, catalog, and blob: URLs", async () => {
    let urlSeq = 0;
    const activeUrls = new Set<string>();
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:race-j-${++urlSeq}`;
      activeUrls.add(url);
      return url;
    });
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      activeUrls.delete(url);
    });

    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse({
            "subsonic-response": {
              status: "failed",
              version: "1.16.1",
              error: { code: 40, message: "Wrong username or password." },
            },
          })
        )
      );

      const offlineSeed: Track = {
        ...DEMO_TRACKS[0],
        id: "ping-fail-off",
        source: "navidrome",
      };
      const localSeed: Track = {
        ...DEMO_TRACKS[1],
        id: "ping-fail-loc",
        source: "local_private",
      };

      await saveOfflineTrack(offlineSeed, new Blob([new Uint8Array(128)]), { savedAt: 1000 });
      await saveLocalPrivateTrack(localSeed, new Blob([new Uint8Array(128)]));

      useEmifyStore.getState().enterDemoMode();
      await useEmifyStore.getState().hydrateOffline();
      useEmifyStore.setState({
        selectedAlbum: DEMO_ALBUMS[0],
        selectedAlbumTracks: [DEMO_TRACKS[0]],
      });

      expect(activeUrls.size).toBe(2);

      const ok = await useEmifyStore.getState().login(
        {
          navidromeUrl: "https://music.example.com",
          username: "gami",
          password: "wrong",
          companionUrl: "",
        },
        false
      );

      expect(ok).toBe(false);
      const state = useEmifyStore.getState();
      expect(state.sessionStatus).toBe("unauthenticated");
      expect(Array.from(activeUrls)).toEqual([]);
      expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
      expect(state.offlineTrackIds).toEqual([]);
      expect(state.localTracks).toEqual([]);
      expect(state.tracks).toEqual([]);
      expect(state.queue).toEqual([]);
      expect(state.currentTrack).toBeNull();
      expect(state.albums).toEqual([]);
      expect(state.artists).toEqual([]);
      expect(state.playlists).toEqual([]);
      expect(state.selectedAlbum).toBeNull();
      expect(state.selectedAlbumTracks).toEqual([]);
      expect(state.authError ?? "").toMatch(/Wrong username or password/i);
      expect(state.connectionError ?? "").toMatch(/Wrong username or password/i);
    } finally {
      revokeAllObjectUrls();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("(k) enterGuestJam() after hydrateOffline() leaves 0 leaked blob: URLs and clears tracks, queue, and currentTrack", async () => {
    let urlSeq = 0;
    const activeUrls = new Set<string>();
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:race-k-${++urlSeq}`;
      activeUrls.add(url);
      return url;
    });
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      activeUrls.delete(url);
    });

    try {
      const offlineSeed: Track = {
        ...DEMO_TRACKS[0],
        id: "gj-hyd-off",
        source: "navidrome",
      };
      const localSeed: Track = {
        ...DEMO_TRACKS[1],
        id: "gj-hyd-loc",
        source: "local_private",
      };

      await saveOfflineTrack(offlineSeed, new Blob([new Uint8Array(128)]), { savedAt: 1000 });
      await saveLocalPrivateTrack(localSeed, new Blob([new Uint8Array(128)]));

      useEmifyStore.setState({
        sessionStatus: "authenticated",
        tracks: [DEMO_TRACKS[2]],
        queue: [DEMO_TRACKS[2]],
        currentTrack: DEMO_TRACKS[2],
        albums: [DEMO_ALBUMS[0]],
        artists: [],
        selectedAlbum: DEMO_ALBUMS[0],
        selectedAlbumTracks: [DEMO_TRACKS[2]],
      });

      await useEmifyStore.getState().hydrateOffline();
      expect(activeUrls.size).toBe(2);
      expect(useEmifyStore.getState().tracks.some((t) => t.id === "gj-hyd-off")).toBe(true);
      expect(useEmifyStore.getState().tracks.some((t) => t.id === "gj-hyd-loc")).toBe(true);

      useEmifyStore.getState().enterGuestJam("ROOM-POST", "tok-post");

      const state = useEmifyStore.getState();
      expect(state.sessionStatus).toBe("guest_jam");
      expect(state.guestJamCode).toBe("ROOM-POST");
      expect(state.guestJamToken).toBe("tok-post");
      expect(Array.from(activeUrls)).toEqual([]);
      expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
      expect(state.offlineTrackIds).toEqual([]);
      expect(state.localTracks).toEqual([]);
      expect(state.tracks).toEqual([]);
      expect(state.queue).toEqual([]);
      expect(state.currentTrack).toBeNull();
      expect(state.albums).toEqual([]);
      expect(state.artists).toEqual([]);
      expect(state.playlists).toEqual([]);
      expect(state.selectedAlbum).toBeNull();
      expect(state.selectedAlbumTracks).toEqual([]);
      expect(state.isPlaying).toBe(false);
    } finally {
      revokeAllObjectUrls();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it("(l) UI single-track download callers (ContextMenu, AlbumDetailView, LibraryView) cleanly ignore AbortError on mid-flight cancel", async () => {
    const user = userEvent.setup();
    const unhandledReasons: unknown[] = [];
    const onNodeUnhandled = (reason: unknown) => {
      unhandledReasons.push(reason);
    };
    const onWindowUnhandled = (ev: PromiseRejectionEvent) => {
      unhandledReasons.push(ev.reason);
    };

    const nodeProcess = (
      globalThis as unknown as {
        process?: {
          on?: (ev: string, fn: (reason: unknown) => void) => void;
          off?: (ev: string, fn: (reason: unknown) => void) => void;
        };
      }
    ).process;

    nodeProcess?.on?.("unhandledRejection", onNodeUnhandled);
    window.addEventListener("unhandledrejection", onWindowUnhandled);

    let streamFetchStarted!: () => void;
    const resetStreamGate = () => {
      const p = new Promise<void>((resolve) => {
        streamFetchStarted = resolve;
      });
      return p;
    };

    try {
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("/rest/stream.view")) {
            streamFetchStarted?.();
            return new Promise<Response>((_resolve, reject) => {
              const rejectAbort = () => {
                reject(new DOMException("The operation was aborted", "AbortError"));
              };
              if (init?.signal?.aborted) {
                rejectAbort();
                return;
              }
              init?.signal?.addEventListener("abort", rejectAbort, { once: true });
            });
          }
          return Promise.resolve(jsonResponse({ "subsonic-response": { status: "ok" } }));
        })
      );

      const navTrack: Track = {
        ...DEMO_TRACKS[0],
        id: "ui-abort-track",
        source: "navidrome",
        streamUrl: "https://music.example.com/rest/stream.view?id=ui-abort-track",
      };

      // 1. ContextMenu -> Download Offline -> mid-flight logout()
      let gate = resetStreamGate();
      useEmifyStore.setState({
        sessionStatus: "authenticated",
        tracks: [navTrack],
        albums: [DEMO_ALBUMS[0]],
        artists: [],
        playlists: [],
      });
      const cmView = render(
        createElement(ContextMenu, {
          state: { x: 20, y: 20, tracks: [navTrack] },
          onClose: () => {},
        })
      );
      await user.click(screen.getByRole("menuitem", { name: /More Tools/i }));
      await user.click(screen.getByRole("menuitem", { name: /Download Offline/i }));
      await gate;
      useEmifyStore.getState().logout();
      await new Promise((r) => setTimeout(r, 30));
      cmView.unmount();
      expect(useEmifyStore.getState().downloadingIds).toEqual({});

      // 2. AlbumDetailView -> Download Offline -> mid-flight clearOfflineCache()
      gate = resetStreamGate();
      useEmifyStore.setState({
        sessionStatus: "authenticated",
        tracks: [navTrack],
        albums: [DEMO_ALBUMS[0]],
        selectedAlbum: DEMO_ALBUMS[0],
        selectedAlbumTracks: [navTrack],
        playlists: [],
      });
      const albView = render(createElement(AlbumDetailView));
      await user.click(screen.getByTitle("Download Offline"));
      await gate;
      await useEmifyStore.getState().clearOfflineCache();
      await new Promise((r) => setTimeout(r, 30));
      albView.unmount();
      expect(useEmifyStore.getState().downloadingIds).toEqual({});

      // 3. LibraryView -> Download for Offline Playback -> mid-flight logout()
      gate = resetStreamGate();
      useEmifyStore.setState({
        sessionStatus: "authenticated",
        activeTab: "tracks",
        tracks: [navTrack],
        albums: [DEMO_ALBUMS[0]],
        artists: [],
        playlists: [],
        visibleColumns: ["title", "actions"],
      });
      const libView = render(createElement(LibraryView));
      await user.click(screen.getByTitle("Download for Offline Playback"));
      await gate;
      useEmifyStore.getState().logout();
      await new Promise((r) => setTimeout(r, 30));
      libView.unmount();

      expect(useEmifyStore.getState().downloadingIds).toEqual({});
      expect(unhandledReasons).toEqual([]);
    } finally {
      nodeProcess?.off?.("unhandledRejection", onNodeUnhandled);
      window.removeEventListener("unhandledrejection", onWindowUnhandled);
      vi.unstubAllGlobals();
    }
  });

  it("(m) enterDemoMode() and cancelDownloads()+hydrateOffline() racing mid-IDB downloadTrackOffline() leave zero phantom downloaded tracks or revoked blob: URLs", async () => {
    let urlSeq = 0;
    const activeUrls = new Set<string>();
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:race-m-${++urlSeq}`;
      activeUrls.add(url);
      return url;
    });
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      activeUrls.delete(url);
    });

    let activeGate: ReturnType<typeof createIdbGetAllGate> | null = null;

    const assertZeroPhantomAndValidUrls = (phantomId: string, seedId: string, allowPhantomInCatalog: boolean) => {
      const state = useEmifyStore.getState();
      expect(state.offlineTrackIds).toEqual([seedId]);
      expect(state.downloadingIds).toEqual({});

      const allVisible = [
        ...state.tracks,
        ...state.queue,
        ...(state.currentTrack ? [state.currentTrack] : []),
      ];
      for (const tr of allVisible) {
        if (tr.id === phantomId) {
          expect(allowPhantomInCatalog).toBe(true);
          expect(tr.source).not.toBe("downloaded");
          expect(tr.streamUrl ?? "").not.toMatch(/^blob:/);
        }
        if (tr.streamUrl?.startsWith("blob:")) {
          expect(activeUrls.has(tr.streamUrl)).toBe(true);
        }
      }
      const hydratedSeed = state.tracks.find((t) => t.id === seedId);
      expect(hydratedSeed?.source).toBe("downloaded");
      expect(hydratedSeed?.streamUrl).toBeDefined();
      expect(activeUrls.has(hydratedSeed!.streamUrl!)).toBe(true);
    };

    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(new Uint8Array(256)))
      );

      const seedTrack: Track = {
        ...DEMO_TRACKS[0],
        id: "race-m-seed",
        source: "navidrome",
        streamUrl: "https://music.example.com/rest/stream.view?id=race-m-seed",
      };
      await saveOfflineTrack(seedTrack, new Blob([new Uint8Array(128)]), { savedAt: 1000 });

      const scenarios: Array<{
        mode: "demo" | "cancel_hydrate";
        phase: "saveOfflineTrack" | "postSaveList";
        phantomId: string;
      }> = [
        { mode: "demo", phase: "saveOfflineTrack", phantomId: "race-m-demo-save" },
        { mode: "demo", phase: "postSaveList", phantomId: "race-m-demo-list" },
        { mode: "cancel_hydrate", phase: "saveOfflineTrack", phantomId: "race-m-hyd-save" },
        { mode: "cancel_hydrate", phase: "postSaveList", phantomId: "race-m-hyd-list" },
      ];

      for (const sc of scenarios) {
        const phantomTrack: Track = {
          ...DEMO_TRACKS[1],
          id: sc.phantomId,
          source: "navidrome",
          streamUrl: `https://music.example.com/rest/stream.view?id=${sc.phantomId}`,
        };

        useEmifyStore.setState({
          sessionStatus: "authenticated",
          tracks: [seedTrack, phantomTrack],
          queue: [seedTrack, phantomTrack],
          currentTrack: phantomTrack,
          albums: [DEMO_ALBUMS[0]],
          artists: [],
          offlineTrackIds: [],
        });

        activeGate = createIdbGetAllGate((storeName, result) => {
          if (storeName !== "offline_tracks" || !Array.isArray(result)) return false;
          const hasPhantom = result.some((r) => (r as { id?: string })?.id === phantomTrack.id);
          return sc.phase === "saveOfflineTrack" ? !hasPhantom : hasPhantom;
        }, 1);

        const dlPromise = useEmifyStore.getState().downloadTrackOffline(phantomTrack);
        await activeGate.enteredPromise;

        let hydratePromise: Promise<void> | null = null;
        if (sc.mode === "demo") {
          useEmifyStore.getState().enterDemoMode();
        } else {
          useEmifyStore.getState().cancelDownloads();
          hydratePromise = useEmifyStore.getState().hydrateOffline();
        }

        activeGate.release();
        await expect(dlPromise).rejects.toMatchObject({ name: "AbortError" });
        if (hydratePromise) {
          await hydratePromise;
        } else {
          await waitFor(() => {
            expect(useEmifyStore.getState().offlineTrackIds).toEqual([seedTrack.id]);
          });
        }

        activeGate.spy.mockRestore();
        activeGate = null;

        assertZeroPhantomAndValidUrls(
          sc.phantomId,
          seedTrack.id,
          sc.mode === "cancel_hydrate"
        );
        expect((await listOfflineTracks()).tracks.map((t) => t.id)).toEqual([seedTrack.id]);

        useEmifyStore.getState().logout();
        expect(Array.from(activeUrls)).toEqual([]);
        expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
      }
    } finally {
      activeGate?.release();
      activeGate?.spy.mockRestore();
      revokeAllObjectUrls();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("(n) login() racing mid-IDB downloadTrackOffline() (saveOfflineTrack and post-save listOfflineTracks) leaves [seed], zero phantom tracks, and 0 leaked blob: URLs after logout()", async () => {
    let urlSeq = 0;
    const activeUrls = new Set<string>();
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:race-n-${++urlSeq}`;
      activeUrls.add(url);
      return url;
    });
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      activeUrls.delete(url);
    });

    let activeGate: ReturnType<typeof createIdbGetAllGate> | null = null;

    try {
      const seedTrack: Track = {
        ...DEMO_TRACKS[0],
        id: "race-n-seed",
        source: "navidrome",
        streamUrl: "https://music.example.com/rest/stream.view?id=race-n-seed",
      };
      await saveOfflineTrack(seedTrack, new Blob([new Uint8Array(128)]), { savedAt: 1000 });

      for (const phase of ["saveOfflineTrack", "postSaveList"] as const) {
        const phantomTrack: Track = {
          ...DEMO_TRACKS[1],
          id: `race-n-phantom-${phase}`,
          source: "navidrome",
          streamUrl: `https://music.example.com/rest/stream.view?id=race-n-phantom-${phase}`,
        };

        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes("/rest/stream.view")) {
              return new Response(new Uint8Array(256));
            }
            if (url.includes("/rest/ping.view")) {
              return jsonResponse({
                "subsonic-response": { status: "ok", serverVersion: "0.54.2", openSubsonic: true },
              });
            }
            if (url.includes("/rest/getAlbumList2.view")) {
              return jsonResponse({
                "subsonic-response": { status: "ok", albumList2: { album: [] } },
              });
            }
            if (url.includes("/rest/search3.view")) {
              const offset = Number(new URL(url).searchParams.get("songOffset") ?? "0");
              return jsonResponse({
                "subsonic-response": {
                  status: "ok",
                  searchResult3: {
                    song:
                      offset === 0
                        ? [
                            {
                              id: seedTrack.id,
                              title: seedTrack.title,
                              artist: seedTrack.artist,
                              album: seedTrack.album,
                              duration: seedTrack.durationSecs,
                              suffix: "flac",
                            },
                            {
                              id: phantomTrack.id,
                              title: phantomTrack.title,
                              artist: phantomTrack.artist,
                              album: phantomTrack.album,
                              duration: phantomTrack.durationSecs,
                              suffix: "flac",
                            },
                          ]
                        : [],
                  },
                },
              });
            }
            return jsonResponse({ "subsonic-response": { status: "ok" } });
          })
        );

        useEmifyStore.setState({
          sessionStatus: "demo",
          tracks: [seedTrack, phantomTrack],
          queue: [seedTrack, phantomTrack],
          currentTrack: phantomTrack,
          albums: [DEMO_ALBUMS[0]],
          artists: [],
          offlineTrackIds: [],
        });

        activeGate = createIdbGetAllGate((storeName, result) => {
          if (storeName !== "offline_tracks" || !Array.isArray(result)) return false;
          const hasPhantom = result.some((r) => (r as { id?: string })?.id === phantomTrack.id);
          return phase === "saveOfflineTrack" ? !hasPhantom : hasPhantom;
        }, 1);

        const dlPromise = useEmifyStore.getState().downloadTrackOffline(phantomTrack);
        await activeGate.enteredPromise;

        const loginPromise = useEmifyStore.getState().login(
          {
            navidromeUrl: "https://music.example.com",
            username: "gami",
            password: "secret",
            companionUrl: "",
          },
          false
        );

        activeGate.release();
        const [loginOk] = await Promise.all([
          loginPromise,
          expect(dlPromise).rejects.toMatchObject({ name: "AbortError" }),
        ]);

        activeGate.spy.mockRestore();
        activeGate = null;

        expect(loginOk).toBe(true);
        const state = useEmifyStore.getState();
        expect(state.sessionStatus).toBe("authenticated");
        expect(state.offlineTrackIds).toEqual([seedTrack.id]);
        expect(state.downloadingIds).toEqual({});

        const hydratedSeed = state.tracks.find((t) => t.id === seedTrack.id);
        expect(hydratedSeed?.source).toBe("downloaded");
        expect(activeUrls.has(hydratedSeed!.streamUrl!)).toBe(true);

        for (const tr of [
          ...state.tracks,
          ...state.queue,
          ...(state.currentTrack ? [state.currentTrack] : []),
        ]) {
          if (tr.id === phantomTrack.id) {
            expect(tr.source).toBe("navidrome");
            expect(tr.streamUrl ?? "").not.toMatch(/^blob:/);
          }
          if (tr.streamUrl?.startsWith("blob:")) {
            expect(activeUrls.has(tr.streamUrl)).toBe(true);
          }
        }

        expect((await listOfflineTracks()).tracks.map((t) => t.id)).toEqual([seedTrack.id]);

        state.logout();
        expect(Array.from(activeUrls)).toEqual([]);
        expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
      }
    } finally {
      activeGate?.release();
      activeGate?.spy.mockRestore();
      revokeAllObjectUrls();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("(o) immediate re-download dl2 after cancelDownloads() while dl1 is paused in post-save listOfflineTracks() persists dl2 cleanly, and cleans up dl1 orphan if dl2 aborts mid-fetch", async () => {
    let urlSeq = 0;
    const activeUrls = new Set<string>();
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:race-o-${++urlSeq}`;
      activeUrls.add(url);
      return url;
    });
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      activeUrls.delete(url);
    });

    let activeGate: ReturnType<typeof createIdbGetAllGate> | null = null;

    try {
      // 1. Demo mode immediate re-download (no fetch await in dl2)
      const demoTrack: Track = {
        ...DEMO_TRACKS[0],
        id: "race-o-demo",
        source: "navidrome",
        streamUrl: undefined,
      };
      useEmifyStore.getState().enterDemoMode();
      useEmifyStore.setState({
        tracks: [demoTrack],
        queue: [demoTrack],
        currentTrack: demoTrack,
        offlineTrackIds: [],
      });

      activeGate = createIdbGetAllGate(
        (storeName, result) =>
          storeName === "offline_tracks" &&
          Array.isArray(result) &&
          result.some((r) => (r as { id?: string })?.id === demoTrack.id),
        1
      );

      const dl1Demo = useEmifyStore.getState().downloadTrackOffline(demoTrack);
      await activeGate.enteredPromise;
      activeGate.spy.mockRestore();

      useEmifyStore.getState().cancelDownloads();
      const dl2Demo = useEmifyStore.getState().downloadTrackOffline(demoTrack);
      // Allow dl2Demo's synchronous/microtask saveOfflineTrack to enqueue onto withStoreLock ahead of dl1Demo's rollback
      await Promise.resolve();

      activeGate.release();
      activeGate = null;
      await expect(dl1Demo).rejects.toMatchObject({ name: "AbortError" });
      await dl2Demo;

      expect(useEmifyStore.getState().offlineTrackIds).toEqual([demoTrack.id]);
      expect(useEmifyStore.getState().downloadingIds).toEqual({});
      expect(
        useEmifyStore.getState().tracks.find((t) => t.id === demoTrack.id)?.source
      ).toBe("downloaded");
      expect((await listOfflineTracks()).tracks.map((t) => t.id)).toEqual([demoTrack.id]);

      useEmifyStore.getState().logout();
      expect(Array.from(activeUrls)).toEqual([]);
      expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
      await clearOfflineCache();

      // 2. Authenticated mode immediate re-download (dl2 fetch completes before dl1 resumes listOfflineTracks)
      let authFetchCount = 0;
      let dl2BlobDone!: () => void;
      const dl2BlobReady = new Promise<void>((resolve) => {
        dl2BlobDone = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          authFetchCount += 1;
          const res = new Response(new Uint8Array(256));
          if (authFetchCount >= 2) {
            queueMicrotask(() => dl2BlobDone());
          }
          return res;
        })
      );
      const authTrack: Track = {
        ...DEMO_TRACKS[1],
        id: "race-o-auth",
        source: "navidrome",
        streamUrl: "https://music.example.com/rest/stream.view?id=race-o-auth",
      };
      useEmifyStore.setState({
        sessionStatus: "authenticated",
        tracks: [authTrack],
        queue: [authTrack],
        currentTrack: authTrack,
        albums: [DEMO_ALBUMS[0]],
        artists: [],
        offlineTrackIds: [],
      });

      activeGate = createIdbGetAllGate(
        (storeName, result) =>
          storeName === "offline_tracks" &&
          Array.isArray(result) &&
          result.some((r) => (r as { id?: string })?.id === authTrack.id),
        1
      );

      const dl1Auth = useEmifyStore.getState().downloadTrackOffline(authTrack);
      await activeGate.enteredPromise;
      activeGate.spy.mockRestore();

      useEmifyStore.getState().cancelDownloads();
      const dl2Auth = useEmifyStore.getState().downloadTrackOffline(authTrack);
      // Wait for dl2Auth fetch + res.blob() to settle so dl2Auth enqueues saveOfflineTrack ahead of dl1Auth's delete
      await dl2BlobReady;
      await new Promise((r) => setTimeout(r, 10));

      activeGate.release();
      activeGate = null;
      await expect(dl1Auth).rejects.toMatchObject({ name: "AbortError" });
      await dl2Auth;

      const authState = useEmifyStore.getState();
      expect(authState.offlineTrackIds).toEqual([authTrack.id]);
      expect(authState.downloadingIds).toEqual({});
      const authHydrated = authState.tracks.find((t) => t.id === authTrack.id);
      expect(authHydrated?.source).toBe("downloaded");
      expect(activeUrls.has(authHydrated!.streamUrl!)).toBe(true);
      expect((await listOfflineTracks()).tracks.map((t) => t.id)).toEqual([authTrack.id]);

      useEmifyStore.getState().logout();
      expect(Array.from(activeUrls)).toEqual([]);
      expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
      await clearOfflineCache();

      // 3. Variant where dl2 aborts mid-fetch BEFORE persisting: dl1's orphan must still be cleaned up
      let fetchCount = 0;
      let dl2FetchStarted!: () => void;
      const dl2FetchEntered = new Promise<void>((resolve) => {
        dl2FetchStarted = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
          fetchCount += 1;
          if (fetchCount === 1) {
            return Promise.resolve(new Response(new Uint8Array(256)));
          }
          dl2FetchStarted();
          return new Promise<Response>((_resolve, reject) => {
            const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
            if (init?.signal?.aborted) {
              onAbort();
              return;
            }
            init?.signal?.addEventListener("abort", onAbort, { once: true });
          });
        })
      );

      const abortSecondTrack: Track = {
        ...DEMO_TRACKS[2],
        id: "race-o-dl2-abort",
        source: "navidrome",
        streamUrl: "https://music.example.com/rest/stream.view?id=race-o-dl2-abort",
      };
      useEmifyStore.setState({
        sessionStatus: "authenticated",
        tracks: [abortSecondTrack],
        queue: [abortSecondTrack],
        currentTrack: abortSecondTrack,
        albums: [DEMO_ALBUMS[0]],
        artists: [],
        offlineTrackIds: [],
      });

      activeGate = createIdbGetAllGate(
        (storeName, result) =>
          storeName === "offline_tracks" &&
          Array.isArray(result) &&
          result.some((r) => (r as { id?: string })?.id === abortSecondTrack.id),
        1
      );

      const dl1Orphan = useEmifyStore.getState().downloadTrackOffline(abortSecondTrack);
      await activeGate.enteredPromise;
      activeGate.spy.mockRestore();

      useEmifyStore.getState().cancelDownloads();
      const dl2Aborted = useEmifyStore.getState().downloadTrackOffline(abortSecondTrack);
      const dl1Assert = expect(dl1Orphan).rejects.toMatchObject({ name: "AbortError" });
      const dl2Assert = expect(dl2Aborted).rejects.toMatchObject({ name: "AbortError" });
      await dl2FetchEntered;
      useEmifyStore.getState().cancelDownloads();

      activeGate.release();
      activeGate = null;
      await Promise.all([dl1Assert, dl2Assert]);

      expect(useEmifyStore.getState().offlineTrackIds).toEqual([]);
      expect(useEmifyStore.getState().downloadingIds).toEqual({});
      expect((await listOfflineTracks()).tracks).toEqual([]);

      useEmifyStore.getState().logout();
      expect(Array.from(activeUrls)).toEqual([]);
      expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
    } finally {
      activeGate?.release();
      activeGate?.spy.mockRestore();
      revokeAllObjectUrls();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("(p) importLocalFiles() aborted mid-probeAudioDuration() and mid-saveLocalPrivateTrack (openDb + put TX) via logout()/enterDemoMode()/login() leaves 0 unhandled rejections, 0 leaked blob: URLs, and 0 stale localTracks", async () => {
    let urlSeq = 0;
    const activeUrls = new Set<string>();
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:race-p-${++urlSeq}`;
      activeUrls.add(url);
      return url;
    });
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      activeUrls.delete(url);
    });

    const unhandledReasons: unknown[] = [];
    const onNodeUnhandled = (reason: unknown) => {
      unhandledReasons.push(reason);
    };
    const onWindowUnhandled = (ev: PromiseRejectionEvent) => {
      unhandledReasons.push(ev.reason);
    };
    const nodeProcess = (
      globalThis as unknown as {
        process?: {
          on?: (ev: string, fn: (reason: unknown) => void) => void;
          off?: (ev: string, fn: (reason: unknown) => void) => void;
        };
      }
    ).process;
    nodeProcess?.on?.("unhandledRejection", onNodeUnhandled);
    window.addEventListener("unhandledrejection", onWindowUnhandled);

    const originalAudio = globalThis.Audio;
    let cleanupGate: (() => void) | null = null;

    const stubLoginFetch = () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes("/rest/ping.view")) {
            return jsonResponse({
              "subsonic-response": { status: "ok", serverVersion: "0.54.2", openSubsonic: true },
            });
          }
          if (url.includes("/rest/getAlbumList2.view")) {
            return jsonResponse({ "subsonic-response": { status: "ok", albumList2: { album: [] } } });
          }
          if (url.includes("/rest/search3.view")) {
            return jsonResponse({ "subsonic-response": { status: "ok", searchResult3: { song: [] } } });
          }
          return jsonResponse({ "subsonic-response": { status: "ok" } });
        })
      );
    };

    const createOpenDbGate = () => {
      const originalOpen = indexedDB.open.bind(indexedDB);
      let released = false;
      let paused = false;
      let resolveEntered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        resolveEntered = resolve;
      });
      let pausedReq: IDBOpenDBRequest | null = null;
      let deferredEvent: Event | null = null;
      let userOnSuccess: ((this: IDBOpenDBRequest, ev: Event) => unknown) | null = null;

      const spy = vi.spyOn(indexedDB, "open").mockImplementation(((name: string, version?: number) => {
        const req = originalOpen(name, version);
        if (released || paused) return req;
        paused = true;
        Object.defineProperty(req, "onsuccess", {
          configurable: true,
          get() {
            if (released) return userOnSuccess;
            return (ev: Event) => {
              if (released) {
                return userOnSuccess?.call(req, ev);
              }
              pausedReq = req;
              deferredEvent = ev;
              resolveEntered();
            };
          },
          set(fn: ((this: IDBOpenDBRequest, ev: Event) => unknown) | null) {
            userOnSuccess = fn;
          },
        });
        return req;
      }) as typeof indexedDB.open);

      const release = () => {
        if (released) return;
        released = true;
        if (pausedReq && deferredEvent && userOnSuccess) {
          userOnSuccess.call(pausedReq, deferredEvent);
        }
      };

      return { spy, enteredPromise, release };
    };

    const createLocalPutTxGate = () => {
      const originalPut = IDBObjectStore.prototype.put;
      let released = false;
      let paused = false;
      let resolveEntered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        resolveEntered = resolve;
      });
      let pausedTx: IDBTransaction | null = null;
      let deferredEvent: Event | null = null;
      let userOnComplete: ((this: IDBTransaction, ev: Event) => unknown) | null = null;

      const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
        this: IDBObjectStore,
        ...args: Parameters<IDBObjectStore["put"]>
      ) {
        const req = originalPut.apply(this, args);
        if (!released && !paused && this.name === "local_private_tracks") {
          paused = true;
          const tx = this.transaction;
          const wrapper = (ev: Event) => {
            if (released) {
              return userOnComplete?.call(tx, ev);
            }
            pausedTx = tx;
            deferredEvent = ev;
            resolveEntered();
          };
          Object.defineProperty(tx, "oncomplete", {
            configurable: true,
            get() {
              return released ? userOnComplete : wrapper;
            },
            set(fn: ((this: IDBTransaction, ev: Event) => unknown) | null) {
              userOnComplete = fn;
            },
          });
        }
        return req;
      });

      const release = () => {
        if (released) return;
        released = true;
        if (pausedTx && deferredEvent && userOnComplete) {
          userOnComplete.call(pausedTx, deferredEvent);
        }
      };

      return { spy, enteredPromise, release };
    };

    try {
      stubLoginFetch();
      const file = new File([new Uint8Array(256)], "Voss - Probe Abort Track.flac", {
        type: "audio/flac",
      });

      // Part 1: Abort mid-probeAudioDuration() (hanging Audio + late onerror variant)
      for (const trigger of ["logout", "enterDemoMode", "login", "logout_late_onerror"] as const) {
        let resolveAudioEntered!: () => void;
        const audioEntered = new Promise<void>((resolve) => {
          resolveAudioEntered = resolve;
        });
        let capturedOnError: (() => void) | null = null;
        const setCapturedOnError = (fn: () => void) => {
          capturedOnError = fn;
        };

        vi.stubGlobal(
          "Audio",
          class MockHangingAudio {
            preload = "";
            duration = 180;
            onloadedmetadata: (() => void) | null = null;
            private _onerror: (() => void) | null = null;
            set onerror(fn: (() => void) | null) {
              this._onerror = fn;
              if (fn) setCapturedOnError(fn);
            }
            get onerror() {
              return this._onerror;
            }
            set src(val: string) {
              if (val) {
                resolveAudioEntered();
              }
            }
          }
        );

        useEmifyStore.setState({
          sessionStatus: trigger === "login" ? "demo" : "authenticated",
          localTracks: [],
          tracks: [],
          albums: [DEMO_ALBUMS[0]],
          artists: [],
        });

        const impPromise = useEmifyStore.getState().importLocalFiles([file]);
        await audioEntered;
        expect(activeUrls.size).toBe(1);

        let loginPromise: Promise<boolean> | null = null;
        if (trigger === "logout" || trigger === "logout_late_onerror") {
          useEmifyStore.getState().logout();
          expect(Array.from(activeUrls)).toEqual([]);
          expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
          if (trigger === "logout_late_onerror") {
            const lateErrFn = capturedOnError as (() => void) | null;
            lateErrFn?.();
          }
        } else if (trigger === "enterDemoMode") {
          useEmifyStore.getState().enterDemoMode();
          expect(Array.from(activeUrls)).toEqual([]);
          expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
        } else {
          loginPromise = useEmifyStore.getState().login(
            {
              navidromeUrl: "https://music.example.com",
              username: "gami",
              password: "secret",
              companionUrl: "",
            },
            false
          );
          expect(Array.from(activeUrls)).toEqual([]);
          expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
        }

        const count = await impPromise;
        expect(count).toBe(0);
        if (loginPromise) {
          expect(await loginPromise).toBe(true);
        }
        expect(useEmifyStore.getState().localTracks).toEqual([]);
        expect((await listLocalPrivateTracks()).tracks).toEqual([]);
        useEmifyStore.getState().logout();
        expect(Array.from(activeUrls)).toEqual([]);
        expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
      }

      // Part 2: Abort mid-saveLocalPrivateTrack (openDb() and put TX)
      vi.stubGlobal(
        "Audio",
        class MockImmediateAudio {
          preload = "";
          duration = 145;
          onloadedmetadata: (() => void) | null = null;
          onerror: (() => void) | null = null;
          set src(val: string) {
            if (val) {
              queueMicrotask(() => this.onloadedmetadata?.());
            }
          }
        }
      );

      for (const idbPhase of ["openDb", "putTx"] as const) {
        for (const trigger of ["logout", "enterDemoMode", "login"] as const) {
          useEmifyStore.setState({
            sessionStatus: trigger === "login" ? "demo" : "authenticated",
            localTracks: [],
            tracks: [],
            albums: [DEMO_ALBUMS[0]],
            artists: [],
          });

          const gate = idbPhase === "openDb" ? createOpenDbGate() : createLocalPutTxGate();
          cleanupGate = () => {
            gate.release();
            gate.spy.mockRestore();
          };

          const impPromise = useEmifyStore.getState().importLocalFiles([file]);
          await gate.enteredPromise;

          let loginPromise: Promise<boolean> | null = null;
          if (trigger === "logout") {
            useEmifyStore.getState().logout();
            expect(Array.from(activeUrls)).toEqual([]);
            expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
          } else if (trigger === "enterDemoMode") {
            useEmifyStore.getState().enterDemoMode();
          } else {
            loginPromise = useEmifyStore.getState().login(
              {
                navidromeUrl: "https://music.example.com",
                username: "gami",
                password: "secret",
                companionUrl: "",
              },
              false
            );
          }

          gate.release();
          gate.spy.mockRestore();
          cleanupGate = null;

          const count = await impPromise;
          expect(count).toBe(0);
          if (loginPromise) {
            expect(await loginPromise).toBe(true);
          }
          expect(useEmifyStore.getState().localTracks).toEqual([]);
          expect((await listLocalPrivateTracks()).tracks).toEqual([]);

          useEmifyStore.getState().logout();
          expect(Array.from(activeUrls)).toEqual([]);
          expect(createSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(0);
        }
      }

      expect(unhandledReasons).toEqual([]);
    } finally {
      cleanupGate?.();
      nodeProcess?.off?.("unhandledRejection", onNodeUnhandled);
      window.removeEventListener("unhandledrejection", onWindowUnhandled);
      vi.stubGlobal("Audio", originalAudio);
      revokeAllObjectUrls();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe("10. Tier 5 Queue/AudioEngine Sync & Non-Finite Cache Guard", () => {
  it("T5-PO-01: playbackSlice restoreQueueSnapshot, clearQueue, and shuffleQueue sync audioEngine", async () => {
    const { audioEngine } = await import("../lib/audioEngine");
    const loadSpy = vi.spyOn(audioEngine, "loadAndPlay").mockResolvedValue();
    const preloadSpy = vi.spyOn(audioEngine, "preloadNext").mockImplementation(() => {});

    try {
      useEmifyStore.getState().enterDemoMode();
      const tracks = makeSyntheticTracks(4);
      useEmifyStore.setState({ tracks });
      useEmifyStore.getState().playTrack(tracks[1], tracks, 1);

      const snap = useEmifyStore.getState().saveQueueSnapshot("Tier5 Snap");
      useEmifyStore.getState().playTrack(tracks[3], tracks, 3);
      loadSpy.mockClear();
      preloadSpy.mockClear();

      useEmifyStore.getState().restoreQueueSnapshot(snap.id);
      expect(useEmifyStore.getState().currentTrack?.id).toBe(tracks[1].id);
      expect(useEmifyStore.getState().isPlaying).toBe(false);
      expect(loadSpy).toHaveBeenCalledWith(
        expect.objectContaining({ id: tracks[1].id }),
        false
      );
      expect(preloadSpy).toHaveBeenCalledWith(
        expect.objectContaining({ id: tracks[2].id })
      );

      preloadSpy.mockClear();
      useEmifyStore.getState().shuffleQueue();
      const shuffledState = useEmifyStore.getState();
      expect(preloadSpy).toHaveBeenCalledWith(
        shuffledState.queue[shuffledState.queueIndex + 1]
      );

      preloadSpy.mockClear();
      useEmifyStore.getState().clearQueue();
      expect(preloadSpy).toHaveBeenCalledWith(null);
    } finally {
      loadSpy.mockRestore();
      preloadSpy.mockRestore();
    }
  });

  it("T5-PO-02: listOfflineTracks guards against non-finite sizeBytes in IndexedDB records", async () => {
    let counter = 0;
    const createSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:t5-nan-${++counter}`);
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    try {
      await clearOfflineCache();
      const track = { ...DEMO_TRACKS[0], id: "nan-size-1", source: "navidrome" as const };
      await saveOfflineTrack(track, new Blob(["abc"], { type: "audio/mpeg" }));

      // Corrupt sizeBytes in IndexedDB record to NaN
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("emify_storage_v1", 1);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("offline_tracks", "readwrite");
          const store = tx.objectStore("offline_tracks");
          const getReq = store.get("nan-size-1");
          getReq.onsuccess = () => {
            const rec = getReq.result as Record<string, unknown>;
            rec.sizeBytes = Number.NaN;
            store.put(rec);
          };
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });

      const listed = await listOfflineTracks();
      expect(listed.tracks).toHaveLength(1);
      expect(Number.isFinite(listed.totalBytes)).toBe(true);
      expect(listed.totalBytes).toBe(0);
      await clearOfflineCache();
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });
});


