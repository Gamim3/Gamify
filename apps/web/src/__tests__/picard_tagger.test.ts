import { createElement } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ContextMenu } from "../components/ContextMenu";
import { TrackInspectorModal } from "../components/TrackInspectorModal";
import * as libraryTools from "../lib/libraryTools";
import {
  applyGamifyTagsToAlbum,
  applyGamifyTagsToTrack,
  clearGamifyTagStoreCacheForTests,
  GAMIFY_TAG_STORE_KEY,
  saveGamifyTagOverrides,
} from "../lib/gamifyTagStore";
import {
  createLocalPlaylist,
  getLocalPlaylistsAccountKey,
  loadLocalPlaylists,
  storageKeyForAccount,
} from "../lib/localPlaylists";
import { GamifyPluginRegistry } from "../lib/pluginRegistry";
import {
  detectSplitAlbums,
  extractPrimaryArtistName,
  PICARD_TAGGER_PLUGIN_ID,
  registerPicardTaggerPlugin,
} from "../plugins/picardTaggerPlugin";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Album, Track } from "../types/music";
import {
  applyOptimisticTrackTagUpdates,
  detectBrokenCoverAlbums,
  IGNORED_SPLIT_ALBUMS_STORAGE_KEY,
  isLikelySeparateCovers,
  PicardTaggerView,
  waitForNavidromeScanAndResync,
} from "../views/PicardTaggerView";

describe("Picard Tag Studio plugin & split album detection", () => {
  it("extracts primary artist names from collab strings", () => {
    expect(extractPrimaryArtistName("Isaa Corva & Derivakat")).toBe("Isaa Corva");
    expect(extractPrimaryArtistName("Daft Punk feat. Pharrell Williams")).toBe("Daft Punk");
    expect(extractPrimaryArtistName("M83 - Topic")).toBe("M83");
  });

  it("detects split multi-artist albums and suggests unified Album Artist or Various Artists", () => {
    const pal: [string, string, string] = ["#111111", "#222222", "#333333"];
    const albums: Album[] = [
      { id: "a1", name: "Blackout EP", artist: "Isaa Corva", songCount: 2, palette: pal },
      { id: "a2", name: "Blackout EP", artist: "Isaa Corva & Derivakat", songCount: 1, palette: pal },
      { id: "a3", name: "Anime OST Vol. 1", artist: "Artist A", songCount: 1, palette: pal },
      { id: "a4", name: "Anime OST Vol. 1", artist: "Artist B", songCount: 1, palette: pal },
      { id: "a5", name: "Anime OST Vol. 1", artist: "Artist C", songCount: 1, palette: pal },
      { id: "a6", name: "Clean Solo Album", artist: "Solo Artist", songCount: 10, palette: pal },
      { id: "a7", name: "Singles", artist: "Artist X", songCount: 1, palette: pal },
      { id: "a8", name: "Singles", artist: "Artist Y", songCount: 1, palette: pal },
      { id: "a9", name: "[standalone recordings]", artist: "Artist P", songCount: 1, palette: pal },
      { id: "a10", name: "[standalone recordings]", artist: "Artist Q", songCount: 1, palette: pal },
      { id: "a11", name: "[non-album tracks]", artist: "Artist R", songCount: 1, palette: pal },
      { id: "a12", name: "[non-album tracks]", artist: "Artist S", songCount: 1, palette: pal },
      { id: "a13", name: "Standalone Recordings", artist: "Artist T", songCount: 1, palette: pal },
      { id: "a14", name: "Standalone Recordings", artist: "Artist U", songCount: 1, palette: pal },
      { id: "a15", name: "Unknown Album", artist: "Artist V", songCount: 1, palette: pal },
      { id: "a16", name: "Unknown Album", artist: "Artist W", songCount: 1, palette: pal },
    ];
    const tracks: Track[] = [
      { id: "t1", title: "Intro", artist: "Isaa Corva", album: "Blackout EP", albumId: "a1", durationSecs: 200, path: "a/1.opus", source: "navidrome", palette: pal },
      { id: "t2", title: "Title Track", artist: "Isaa Corva & Derivakat", album: "Blackout EP", albumId: "a2", durationSecs: 200, path: "b/2.opus", source: "navidrome", palette: pal },
      { id: "t3", title: "Outro", artist: "Isaa Corva", album: "Blackout EP", albumId: "a1", durationSecs: 200, path: "a/3.opus", source: "navidrome", palette: pal },
      { id: "t4", title: "OST 1", artist: "Artist A", album: "Anime OST Vol. 1", albumId: "a3", durationSecs: 200, path: "ost/1.opus", source: "navidrome", palette: pal },
      { id: "t5", title: "OST 2", artist: "Artist B", album: "Anime OST Vol. 1", albumId: "a4", durationSecs: 200, path: "ost/2.opus", source: "navidrome", palette: pal },
      { id: "t6", title: "OST 3", artist: "Artist C", album: "Anime OST Vol. 1", albumId: "a5", durationSecs: 200, path: "ost/3.opus", source: "navidrome", palette: pal },
    ];

    const split = detectSplitAlbums(albums, tracks);
    expect(split).toHaveLength(2);

    const ost = split.find((g) => g.displayTitle === "Anime OST Vol. 1");
    expect(ost).toBeDefined();
    expect(ost?.suggestedAlbumArtist).toBe("Various Artists");
    expect(ost?.suggestedCompilation).toBe(true);
    expect(ost?.tracks).toHaveLength(3);

    const blackout = split.find((g) => g.displayTitle === "Blackout EP");
    expect(blackout).toBeDefined();
    expect(blackout?.suggestedAlbumArtist).toBe("Isaa Corva");
    expect(blackout?.suggestedCompilation).toBe(false);
    expect(blackout?.tracks).toHaveLength(3);
  });

  it("registers Tag Studio (Picard) as an enabled-by-default toggleable GamifyAPI plugin", () => {
    const registry = new GamifyPluginRegistry();
    expect(registerPicardTaggerPlugin(registry)).toBe(true);
    expect(registry.isPluginEnabled(PICARD_TAGGER_PLUGIN_ID)).toBe(true);
    const slots = registry.getUiSlots("sidebar-nav");
    expect(slots.some((s) => s.navTabId === "tagger" && s.pluginId === PICARD_TAGGER_PLUGIN_ID)).toBe(true);

    registry.setPluginEnabled(PICARD_TAGGER_PLUGIN_ID, false);
    expect(registry.isPluginEnabled(PICARD_TAGGER_PLUGIN_ID)).toBe(false);
    expect(registry.getUiSlots("sidebar-nav").some((s) => s.navTabId === "tagger")).toBe(false);
  });

  it("waits for Navidrome getScanStatus to report scanning=false before resyncing", async () => {
    const stages: string[] = [];
    const getScanStatus = vi
      .fn<() => Promise<{ scanning: boolean; count?: number }>>()
      .mockResolvedValueOnce({ scanning: true, count: 100 })
      .mockResolvedValueOnce({ scanning: true, count: 101 })
      .mockResolvedValueOnce({ scanning: false, count: 102 });
    const resyncLibrary = vi.fn(async () => {});

    const result = await waitForNavidromeScanAndResync(resyncLibrary, 5_000, {
      initialDelayMs: 0,
      pollIntervalMs: 0,
      getScanStatus,
      onStage: (st) => stages.push(st),
    });

    expect(result.timedOut).toBe(false);
    expect(result.polls).toBe(3);
    expect(getScanStatus).toHaveBeenCalledTimes(3);
    expect(resyncLibrary).toHaveBeenCalledTimes(1);
    expect(resyncLibrary).toHaveBeenCalledWith({ triggerServerScan: false });
    expect(stages).toEqual(["scanning", "resyncing", "done"]);
  });

  it("optimistically applies written tags to matching tracks and albums in Zustand state", () => {
    const pal: [string, string, string] = ["#111111", "#222222", "#333333"];
    const state = {
      albums: [
        { id: "a1", name: "Old Album", artist: "Old Artist", songCount: 1, palette: pal },
        { id: "a2", name: "Untouched", artist: "Other", songCount: 1, palette: pal },
      ] as Album[],
      tracks: [
        {
          id: "t1",
          title: "Old Title",
          artist: "Old Artist",
          album: "Old Album",
          albumId: "a1",
          durationSecs: 180,
          path: "music/a/1.flac",
          source: "navidrome",
          palette: pal,
        },
        {
          id: "t2",
          title: "Keep Me",
          artist: "Other",
          album: "Untouched",
          albumId: "a2",
          durationSecs: 180,
          path: "music/b/2.flac",
          source: "navidrome",
          palette: pal,
        },
      ] as Track[],
    };

    const next = applyOptimisticTrackTagUpdates(state, [
      {
        path: "music/a/1.flac",
        title: "New Title",
        artist: "New Artist",
        album: "Unified Album",
        albumArtist: "Unified Album Artist",
        genre: "Synthwave",
        mood: "Energize",
        bpm: 124,
        year: 2025,
      },
    ]);

    expect(next.tracks[0]).toMatchObject({
      title: "New Title",
      artist: "New Artist",
      album: "Unified Album",
      albumArtist: "Unified Album Artist",
      genre: "Synthwave",
      mood: "Energize",
      bpm: 124,
      year: 2025,
    });
    expect(next.tracks[1].title).toBe("Keep Me");
    expect(next.albums[0]).toMatchObject({
      name: "Unified Album",
      artist: "Unified Album Artist",
      genre: "Synthwave",
      year: 2025,
    });
    expect(next.albums[1].name).toBe("Untouched");
  });

  it("displays per-file tag errors cleanly in an inline alert banner and shows live status", async () => {
    const pal: [string, string, string] = ["#111111", "#222222", "#333333"];
    const resyncMock = vi.fn(async () => {});
    const prevState = useEmifyStore.getState();

    useEmifyStore.setState({
      companionConnected: true,
      resyncLibrary: resyncMock,
      albums: [
        { id: "a1", name: "Split EP", artist: "Artist One", songCount: 1, palette: pal },
        { id: "a2", name: "Split EP", artist: "Artist One & Guest", songCount: 1, palette: pal },
      ],
      tracks: [
        { id: "t1", title: "Track 1", artist: "Artist One", album: "Split EP", albumId: "a1", durationSecs: 200, path: "a/1.opus", source: "navidrome", palette: pal },
        { id: "t2", title: "Track 2", artist: "Artist One & Guest", album: "Split EP", albumId: "a2", durationSecs: 200, path: "b/2.opus", source: "navidrome", palette: pal },
      ],
    });

    const mergeSpy = vi.spyOn(libraryTools, "mergeMultiAlbumsRemote").mockResolvedValue({
      updated: 1,
      errors: ["b/2.opus: permission denied on NFSv4"],
    });

    try {
      render(createElement(PicardTaggerView));
      const unifyBtn = screen.getByRole("button", { name: /Unify Album/i });
      fireEvent.click(unifyBtn);

      await waitFor(() => {
        expect(screen.getByRole("alert")).toBeTruthy();
        expect(screen.getByText(/b\/2\.opus: permission denied on NFSv4/)).toBeTruthy();
      });

      await waitFor(
        () => {
          expect(resyncMock).toHaveBeenCalledWith({ triggerServerScan: false });
          expect(screen.getByRole("status").textContent).toContain("Done");
        },
        { timeout: 3000 }
      );
    } finally {
      mergeSpy.mockRestore();
      useEmifyStore.setState({
        companionConnected: prevState.companionConnected,
        resyncLibrary: prevState.resyncLibrary,
        albums: prevState.albums,
        tracks: prevState.tracks,
      });
    }
  });

  it("detects broken/missing cover art in Library Health and repairs via picard-lookup + embed-cover", async () => {
    const pal: [string, string, string] = ["#111111", "#222222", "#333333"];
    const resyncMock = vi.fn(async () => {});
    const prevState = useEmifyStore.getState();

    const albums: Album[] = [
      { id: "alb-missing", name: "No Art EP", artist: "Synth Artist", songCount: 1, palette: pal },
      {
        id: "alb-ok",
        name: "Valid Art LP",
        artist: "Other Artist",
        songCount: 1,
        coverArtUrl: "https://example.com/ok.jpg",
        palette: pal,
      },
    ];
    const tracks: Track[] = [
      {
        id: "tr-missing-1",
        title: "Track One",
        artist: "Synth Artist",
        album: "No Art EP",
        albumId: "alb-missing",
        durationSecs: 210,
        path: "synth/no-art-1.flac",
        source: "navidrome",
        palette: pal,
      },
    ];

    expect(detectBrokenCoverAlbums(albums).map((a) => a.id)).toEqual(["alb-missing"]);
    expect(detectBrokenCoverAlbums(albums, new Set(["alb-ok"])).map((a) => a.id)).toEqual([
      "alb-missing",
      "alb-ok",
    ]);

    useEmifyStore.setState({
      companionConnected: true,
      serverConfig: { ...prevState.serverConfig, companionUrl: "http://companion.local" },
      resyncLibrary: resyncMock,
      albums,
      tracks,
    });

    const lookupSpy = vi.spyOn(libraryTools, "picardAlbumLookupRemote").mockResolvedValue([
      {
        id: "itunes-1",
        source: "itunes",
        title: "No Art EP",
        albumArtist: "Synth Artist",
        isCompilation: false,
        coverUrl: "https://is1-ssl.mzstatic.com/image/thumb/1000x1000bb.jpg",
        score: 98,
        trackCount: 1,
        tracks: [],
      },
    ]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ updated: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    try {
      render(createElement(PicardTaggerView));
      fireEvent.click(screen.getByRole("button", { name: /Library Health/i }));

      expect(screen.getByText("Broken / Missing Cover Art")).toBeTruthy();
      expect(screen.getByText("No Art EP")).toBeTruthy();
      expect(screen.queryByText("Valid Art LP")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: /^Fix Art$/i }));

      await waitFor(() => {
        expect(lookupSpy).toHaveBeenCalledWith(
          expect.objectContaining({ companionUrl: "http://companion.local" }),
          "No Art EP",
          "Synth Artist",
          1
        );
        expect(fetchSpy).toHaveBeenCalledWith(
          "http://companion.local/api/v1/library/embed-cover",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({
              imageUrl: "https://is1-ssl.mzstatic.com/image/thumb/1000x1000bb.jpg",
              trackPaths: ["synth/no-art-1.flac"],
            }),
          })
        );
      });

      await waitFor(
        () => {
          expect(resyncMock).toHaveBeenCalledWith({ triggerServerScan: false });
          expect(
            useEmifyStore.getState().albums.find((a) => a.id === "alb-missing")?.coverArtUrl
          ).toBe("https://is1-ssl.mzstatic.com/image/thumb/1000x1000bb.jpg");
        },
        { timeout: 3000 }
      );
    } finally {
      lookupSpy.mockRestore();
      fetchSpy.mockRestore();
      useEmifyStore.setState({
        companionConnected: prevState.companionConnected,
        serverConfig: prevState.serverConfig,
        resyncLibrary: prevState.resyncLibrary,
        albums: prevState.albums,
        tracks: prevState.tracks,
      });
    }
  });

  it("persists Split Album 'Not Same Album (Ignore)' in localStorage, shows separate covers badge, and resets cleanly", () => {
    localStorage.removeItem(IGNORED_SPLIT_ALBUMS_STORAGE_KEY);
    const pal: [string, string, string] = ["#111111", "#222222", "#333333"];
    const prevState = useEmifyStore.getState();

    const albums: Album[] = [
      { id: "cov-1", name: "Buriki no Dance", artist: "Ado", year: 2023, songCount: 1, palette: pal },
      { id: "cov-2", name: "Buriki no Dance", artist: "Meychan", year: 2024, songCount: 1, palette: pal },
    ];
    const tracks: Track[] = [
      {
        id: "ct-1",
        title: "Buriki no Dance",
        artist: "Ado",
        album: "Buriki no Dance",
        albumId: "cov-1",
        year: 2023,
        durationSecs: 200,
        path: "ado/buriki.flac",
        source: "navidrome",
        palette: pal,
      },
      {
        id: "ct-2",
        title: "Buriki no Dance",
        artist: "Meychan",
        album: "Buriki no Dance",
        albumId: "cov-2",
        year: 2024,
        durationSecs: 205,
        path: "meychan/buriki.flac",
        source: "navidrome",
        palette: pal,
      },
    ];

    const groups = detectSplitAlbums(albums, tracks);
    expect(groups).toHaveLength(1);
    expect(isLikelySeparateCovers(groups[0])).toBe(true);

    useEmifyStore.setState({
      companionConnected: true,
      albums,
      tracks,
    });

    try {
      render(createElement(PicardTaggerView));
      expect(screen.getByText("Buriki no Dance")).toBeTruthy();
      expect(
        screen.getByText(/Likely separate covers \(different years \/ artists\)/i)
      ).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: /Not Same Album \(Ignore\)/i }));

      expect(screen.queryByText("Buriki no Dance")).toBeNull();
      const stored = JSON.parse(localStorage.getItem(IGNORED_SPLIT_ALBUMS_STORAGE_KEY) || "[]");
      expect(stored).toContain("buriki no dance");

      const resetBtn = screen.getByRole("button", { name: /Reset ignored \(1\)/i });
      fireEvent.click(resetBtn);

      expect(screen.getByText("Buriki no Dance")).toBeTruthy();
      expect(localStorage.getItem(IGNORED_SPLIT_ALBUMS_STORAGE_KEY)).toBeNull();
    } finally {
      localStorage.removeItem(IGNORED_SPLIT_ALBUMS_STORAGE_KEY);
      useEmifyStore.setState({
        companionConnected: prevState.companionConnected,
        albums: prevState.albums,
        tracks: prevState.tracks,
      });
    }
  });

  it("renders decluttered ContextMenu with local-first playlists & submenus, and puts Complete Album + Repair Cover Art in TrackInspectorModal", async () => {
    const pal: [string, string, string] = ["#111111", "#222222", "#333333"];
    const prevState = useEmifyStore.getState();
    const serverConfig = {
      ...prevState.serverConfig,
      demoMode: false,
      localOnlyMode: false,
      username: "tester",
      navidromeUrl: "https://nav.example.com",
      companionUrl: "http://companion.local",
    };
    const accountKey = getLocalPlaylistsAccountKey(serverConfig);
    localStorage.removeItem(storageKeyForAccount(accountKey));

    const targetTrack: Track = {
      id: "ctx-track-1",
      title: "Midnight Run",
      artist: "Neon Drive",
      album: "Night City",
      albumId: "alb-nc",
      durationSecs: 240,
      path: "neon/midnight.flac",
      source: "navidrome",
      palette: pal,
    };
    const otherTrack: Track = {
      id: "ctx-track-2",
      title: "Sunrise",
      artist: "Daylight",
      album: "Dawn",
      albumId: "alb-dawn",
      durationSecs: 210,
      path: "day/sunrise.flac",
      source: "navidrome",
      palette: pal,
    };

    const localPl = createLocalPlaylist(accountKey, "My Local Favorites");
    const onClose = vi.fn();

    useEmifyStore.setState({
      sessionStatus: "authenticated",
      companionConnected: true,
      serverConfig,
      tracks: [targetTrack, otherTrack],
      albums: [
        { id: "alb-nc", name: "Night City", artist: "Neon Drive", songCount: 1, palette: pal },
      ],
      playlists: [
        {
          id: "nav-raw-1",
          name: "Raw Navidrome Playlist 99",
          songCount: 10,
          durationLabel: "30m",
          coverArtUrl: "",
          trackIds: [],
        },
      ],
      queue: [otherTrack, targetTrack],
      queueIndex: 0,
      currentTrack: otherTrack,
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ updated: 1, playlists: [], updatedAt: Date.now() }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const lookupSpy = vi.spyOn(libraryTools, "picardAlbumLookupRemote").mockResolvedValue([
      {
        id: "mb-1",
        source: "musicbrainz",
        title: "Night City",
        albumArtist: "Neon Drive",
        isCompilation: false,
        coverUrl: "https://coverartarchive.org/release/abc/front.jpg",
        score: 95,
        trackCount: 1,
        tracks: [],
      },
    ]);

    try {
      const { unmount } = render(
        createElement(ContextMenu, {
          state: { x: 40, y: 40, tracks: [targetTrack] },
          onClose,
        })
      );

      // Customize Player Bar and downloader actions are removed
      expect(screen.queryByText(/Customize Player Bar/i)).toBeNull();
      expect(screen.queryByText(/Complete Album/i)).toBeNull();

      // Add to Playlist lists local-first playlists, NOT raw Navidrome playlists
      fireEvent.click(screen.getByRole("menuitem", { name: /Add to Playlist/i }));
      expect(screen.getByText("My Local Favorites")).toBeTruthy();
      expect(screen.queryByText("Raw Navidrome Playlist 99")).toBeNull();

      fireEvent.click(screen.getByText("My Local Favorites"));
      const updatedLocal = loadLocalPlaylists(accountKey).find((p) => p.id === localPl.id);
      expect(updatedLocal?.trackIds).toContain("ctx-track-1");

      // Track Info & Share are top-level; More Tools submenu holds Offline & Tags
      expect(screen.getByRole("menuitem", { name: /Track Info & DSP/i })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: /Share Track/i })).toBeTruthy();
      fireEvent.click(screen.getByRole("menuitem", { name: /More Tools/i }));
      expect(screen.getByRole("menuitem", { name: /Download Offline/i })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: /Edit Tags & Metadata/i })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: /Start Jamify Session/i })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: /Share Track/i })).toBeTruthy();

      // Recommendations submenu works and immediately prunes queue
      fireEvent.click(screen.getByRole("menuitem", { name: /Recommendations/i }));
      fireEvent.click(screen.getByRole("menuitem", { name: /Don't Recommend Track/i }));
      expect(useEmifyStore.getState().queue.some((t) => t.id === "ctx-track-1")).toBe(false);

      unmount();

      // TrackInspectorModal houses Repair Cover Art (no downloader buttons)
      render(
        createElement(TrackInspectorModal, {
          track: targetTrack,
          open: true,
          onClose: vi.fn(),
        })
      );

      expect(screen.queryByRole("button", { name: /Complete Album/i })).toBeNull();
      const repairBtn = screen.getByRole("button", { name: /Repair Cover Art/i });
      fireEvent.click(repairBtn);

      await waitFor(() => {
        expect(lookupSpy).toHaveBeenCalled();
        expect(screen.getByRole("status").textContent).toMatch(/Embedded high-res cover art/i);
      });
    } finally {
      localStorage.removeItem(storageKeyForAccount(accountKey));
      fetchSpy.mockRestore();
      lookupSpy.mockRestore();
      useEmifyStore.setState({
        sessionStatus: prevState.sessionStatus,
        companionConnected: prevState.companionConnected,
        serverConfig: prevState.serverConfig,
        tracks: prevState.tracks,
        albums: prevState.albums,
        playlists: prevState.playlists,
        queue: prevState.queue,
        queueIndex: prevState.queueIndex,
        currentTrack: prevState.currentTrack,
      });
    }
  });

  it("prunes 0-track ghost variants, suppresses 1-variant cards, keeps SawanoHiroyuki[nZk] separate, and counts multi-artist credits", () => {
    const pal: [string, string, string] = ["#111111", "#222222", "#333333"];
    const tracks: Track[] = [
      // Hatsune Miku solo tracks across 2 server IDs -> still only 1 spelling ("Hatsune Miku"), so NO 1-variant card!
      {
        id: "m1",
        title: "World is Mine",
        artist: "Hatsune Miku",
        artistId: "id-miku-mbid",
        album: "Supercell",
        durationSecs: 250,
        path: "miku/1.opus",
        source: "navidrome",
        palette: pal,
      },
      {
        id: "m2",
        title: "Melt",
        artist: "Hatsune Miku",
        artistId: "id-miku-nombid",
        album: "Supercell",
        durationSecs: 250,
        path: "miku/2.opus",
        source: "navidrome",
        palette: pal,
      },
      // Masaru Yokoyama with only English tracks on disk + orphaned 0-track 横山克 in getArtists() -> NO (0) ghost card!
      {
        id: "y1",
        title: "Iron-Blooded Orphans",
        artist: "Masaru Yokoyama",
        artistId: "id-yoko-en",
        album: "IBO OST",
        durationSecs: 200,
        path: "yoko/1.flac",
        source: "navidrome",
        palette: pal,
      },
      // SawanoHiroyuki[nZk] must NOT merge with Hiroyuki Sawano / 澤野弘之
      {
        id: "s1",
        title: "Avid",
        artist: "SawanoHiroyuki[nZk]",
        artistId: "id-nzk",
        album: "Avid",
        durationSecs: 240,
        path: "nzk/1.flac",
        source: "navidrome",
        palette: pal,
      },
      // Genuine cross-script split inside structured multi-artist collab: "32ki; 重音テト" vs solo "Kasane Teto"
      {
        id: "teto-1",
        title: "Mesmerizer",
        artist: "32ki; 重音テト",
        artists: [
          { id: "id-32ki", name: "32ki" },
          { id: "id-teto-jp", name: "重音テト" },
        ],
        album: "Mesmerizer",
        durationSecs: 200,
        path: "32ki/mesmerizer.opus",
        source: "navidrome",
        palette: pal,
      },
      {
        id: "teto-2",
        title: "Override",
        artist: "Kasane Teto",
        artistId: "id-teto-en",
        album: "Override",
        durationSecs: 190,
        path: "teto/override.opus",
        source: "navidrome",
        palette: pal,
      },
    ];

    const artists = [
      { id: "id-miku-mbid", name: "Hatsune Miku", albumCount: 10 },
      { id: "id-yoko-en", name: "Masaru Yokoyama", albumCount: 4 },
      { id: "id-yoko-jp", name: "横山克", albumCount: 0 },
      { id: "id-nzk", name: "SawanoHiroyuki[nZk]", albumCount: 5 },
      { id: "id-sawano-comp", name: "Hiroyuki Sawano", albumCount: 0, roles: ["composer"] },
      { id: "id-sawano-jp", name: "澤野弘之", albumCount: 0 },
      { id: "id-teto-en", name: "Kasane Teto", albumCount: 1 },
      { id: "id-teto-jp", name: "重音テト", albumCount: 1 },
    ];

    const dups = libraryTools.detectDuplicateArtists(tracks, artists);
    expect(dups.map((g) => g.suggestedName)).toEqual(["Kasane Teto"]);
    expect(dups[0].variants.map((v) => ({ name: v.name, count: v.trackCount }))).toEqual([
      { name: "Kasane Teto", count: 1 },
      { name: "重音テト", count: 1 },
    ]);
    expect(dups[0].tracks.map((t) => t.id).sort()).toEqual(["teto-1", "teto-2"]);
  });

  it("never lets syncedToBackend identity overrides in gamifyTagStore mask real Navidrome disk tags, and suggests Various Artists on 1v1 ties", () => {
    const pal: [string, string, string] = ["#111111", "#222222", "#333333"];
    localStorage.removeItem(GAMIFY_TAG_STORE_KEY);
    clearGamifyTagStoreCacheForTests();

    saveGamifyTagOverrides({
      trackIds: ["yoko-raw"],
      albumIds: ["alb-split"],
      tags: {
        artist: "Masaru Yokoyama",
        album: "Fake Unified",
        albumArtist: "Masaru Yokoyama",
        bpm: 128,
        syncedToBackend: true,
      },
    });
    // Reload from localStorage to verify sanitizeLoadedOverrides also strips synced identity fields
    clearGamifyTagStoreCacheForTests();

    const serverTrack: Track = {
      id: "yoko-raw",
      title: "CD1 Track",
      artist: "横山克",
      album: "IBO OST",
      albumId: "alb-split",
      albumArtist: "横山克",
      durationSecs: 180,
      source: "navidrome",
      palette: pal,
    };
    const appliedTrack = applyGamifyTagsToTrack(serverTrack);
    expect(appliedTrack.artist).toBe("横山克");
    expect(appliedTrack.albumArtist).toBe("横山克");
    expect(appliedTrack.album).toBe("IBO OST");
    expect(appliedTrack.bpm).toBe(128);

    const appliedAlb = applyGamifyTagsToAlbum({
      id: "alb-split",
      name: "Critical Damage",
      artist: "32ki",
      songCount: 10,
      palette: pal,
    });
    expect(appliedAlb.name).toBe("Critical Damage");
    expect(appliedAlb.artist).toBe("32ki");

    // 1-vs-1 tie between two unrelated artists ("gONE" by Utsu-P vs "Gone" by JR JR) suggests Various Artists, NOT JR JR
    const split = detectSplitAlbums(
      [
        { id: "g1", name: "gONE", artist: "Utsu-P", year: 2026, songCount: 1, palette: pal },
        { id: "g2", name: "Gone", artist: "JR JR", year: 2015, songCount: 1, palette: pal },
      ],
      [
        { id: "gt1", title: "gONE", artist: "Utsu-P", album: "gONE", albumId: "g1", year: 2026, durationSecs: 200, source: "navidrome", palette: pal },
        { id: "gt2", title: "Gone", artist: "JR JR", album: "Gone", albumId: "g2", year: 2015, durationSecs: 210, source: "navidrome", palette: pal },
      ]
    );
    expect(split).toHaveLength(1);
    expect(split[0].suggestedAlbumArtist).toBe("Various Artists");
    expect(isLikelySeparateCovers(split[0])).toBe(true);

    localStorage.removeItem(GAMIFY_TAG_STORE_KEY);
    clearGamifyTagStoreCacheForTests();
  });
});
