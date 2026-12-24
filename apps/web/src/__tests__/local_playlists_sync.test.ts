import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLocalPlaylist,
  getLocalPlaylistsAccountKey,
  importServerPlaylist,
  loadAllLocalPlaylists,
  loadLocalPlaylists,
  mergeLocalPlaylists,
  removeLocalPlaylist,
  renameLocalPlaylist,
  subscribeLocalPlaylists,
  syncPlaylistsWithCompanion,
  updateLocalPlaylist,
  type LocalPlaylist,
} from "../lib/localPlaylists";
import { SidebarNav } from "../components/Navigation";
import { computeTotalAlbumCount } from "../store/slices/catalogSlice";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Album, ArtistSummary, PlaylistSummary, Track } from "../types/music";
import { AlbumDetailView } from "../views/AlbumDetailView";
import { AlbumsView } from "../views/AlbumsView";
import { HomeView } from "../views/HomeView";
import { PlaylistDetailView } from "../views/PlaylistDetailView";
import { PlaylistsView } from "../views/PlaylistsView";

const SAMPLE_TRACKS: Track[] = [
  {
    id: "t-1",
    title: "Neon Horizon",
    artist: "M83",
    artistId: "art-m83",
    album: "Midnight City",
    albumId: "alb-mc",
    durationSecs: 240,
    year: 2011,
    genre: "Synthwave",
    bpm: 105,
    suffix: "flac",
    bitDepth: 24,
    bitrateKbps: 1120,
    coverArtUrl: "https://example.test/cover1.jpg",
    palette: ["#6366f1", "#4c1d95", "#0f1018"],
    source: "navidrome",
  },
  {
    id: "t-2",
    title: "Violet Pulse",
    artist: "Kavinsky",
    artistId: "art-kav",
    album: "OutRun",
    albumId: "alb-or",
    durationSecs: 200,
    year: 2013,
    genre: "Synthwave",
    bpm: 120,
    suffix: "mp3",
    bitrateKbps: 320,
    coverArtUrl: "https://example.test/cover2.jpg",
    palette: ["#ec4899", "#831843", "#0f1018"],
    source: "navidrome",
  },
  {
    id: "t-3",
    title: "Starlight Drive",
    artist: "M83",
    artistId: "art-m83",
    album: "Midnight City",
    albumId: "alb-mc",
    durationSecs: 260,
    year: 2011,
    genre: "Dream Pop",
    bpm: 135,
    suffix: "flac",
    bitDepth: 16,
    bitrateKbps: 920,
    coverArtUrl: "https://example.test/cover1.jpg",
    palette: ["#6366f1", "#4c1d95", "#0f1018"],
    source: "navidrome",
  },
];

const SERVER_PLAYLISTS: PlaylistSummary[] = [
  {
    id: "srv-m3u-1",
    name: "Navidrome Auto-Scanned 001.m3u",
    songCount: 2,
    durationLabel: "7m",
    coverArtUrl: "https://example.test/cover1.jpg",
    trackIds: ["t-1", "t-2"],
  },
  {
    id: "srv-m3u-2",
    name: "Road Trip Classics",
    songCount: 3,
    durationLabel: "12m",
    coverArtUrl: "https://example.test/cover2.jpg",
    trackIds: ["t-1", "t-2", "t-3"],
  },
];

describe("v2.7.0-dev-4.2 Local-First Account-Synced Playlists & PlaylistDetail Tabs", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    useEmifyStore.getState().logout();
    useEmifyStore.setState({
      tracks: SAMPLE_TRACKS,
      playlists: SERVER_PLAYLISTS,
      serverConfig: {
        navidromeUrl: "https://nav.example.test",
        username: "alice",
        password: "secret",
        providerType: "subsonic",
        companionUrl: "",
        demoMode: false,
      },
      companionConnected: false,
      selectedPlaylistId: null,
      selectedPlaylistTracks: [],
    });
  });

  it("enforces strict per-account storage isolation between Alice and Bob", () => {
    const aliceKey = getLocalPlaylistsAccountKey({
      navidromeUrl: "https://nav.example.test",
      username: "alice",
    });
    const bobKey = getLocalPlaylistsAccountKey({
      navidromeUrl: "https://nav.example.test",
      username: "bob",
    });

    expect(aliceKey).not.toBe(bobKey);

    const alicePl = createLocalPlaylist(aliceKey, "Alice Focus", {
      tracks: [SAMPLE_TRACKS[0]],
    });
    const bobPl = createLocalPlaylist(bobKey, "Bob Workout", {
      tracks: [SAMPLE_TRACKS[1]],
    });

    expect(loadLocalPlaylists(aliceKey).map((p) => p.id)).toEqual([alicePl.id]);
    expect(loadLocalPlaylists(bobKey).map((p) => p.id)).toEqual([bobPl.id]);
    expect(localStorage.getItem(`gamify_local_playlists_v1:${aliceKey}`)).toContain("Alice Focus");
    expect(localStorage.getItem(`gamify_local_playlists_v1:${bobKey}`)).not.toContain("Alice Focus");
  });

  it("merges local and remote playlists with LWW updatedAt and deletion tombstones", () => {
    const local: LocalPlaylist[] = [
      {
        id: "lpl-1",
        name: "Local Older",
        trackIds: ["t-1"],
        tracksSnapshot: [SAMPLE_TRACKS[0]],
        origin: "local",
        createdAt: 1000,
        updatedAt: 2000,
      },
      {
        id: "lpl-2",
        name: "Local Newer",
        trackIds: ["t-2"],
        tracksSnapshot: [SAMPLE_TRACKS[1]],
        origin: "local",
        createdAt: 1000,
        updatedAt: 4000,
      },
      {
        id: "lpl-3",
        name: "Deleted On Device B",
        trackIds: ["t-1"],
        tracksSnapshot: [SAMPLE_TRACKS[0]],
        origin: "local",
        createdAt: 1000,
        updatedAt: 2500,
      },
    ];

    const remote: LocalPlaylist[] = [
      {
        id: "lpl-1",
        name: "Remote Newer",
        trackIds: ["t-1", "t-2"],
        tracksSnapshot: [SAMPLE_TRACKS[0], SAMPLE_TRACKS[1]],
        origin: "local",
        createdAt: 1000,
        updatedAt: 3000,
      },
      {
        id: "lpl-2",
        name: "Remote Stale",
        trackIds: [],
        tracksSnapshot: [],
        origin: "local",
        createdAt: 1000,
        updatedAt: 3500,
      },
      {
        id: "lpl-3",
        name: "Deleted On Device B",
        trackIds: ["t-1"],
        tracksSnapshot: [SAMPLE_TRACKS[0]],
        origin: "local",
        createdAt: 1000,
        updatedAt: 3100,
        deletedAt: 3100,
      },
    ];

    const merged = mergeLocalPlaylists(local, remote);
    const byId = new Map(merged.map((p) => [p.id, p]));

    expect(byId.get("lpl-1")?.name).toBe("Remote Newer");
    expect(byId.get("lpl-2")?.name).toBe("Local Newer");
    expect(byId.get("lpl-3")?.deletedAt).toBe(3100);
  });

  it("syncs with Companion and gracefully no-ops when offline", async () => {
    const accountKey = "alice@nav.example.test";
    const pl = createLocalPlaylist(accountKey, "Desk Mix", { tracks: [SAMPLE_TRACKS[0]], now: 2000 });
    renameLocalPlaylist(accountKey, pl.id, "Desk Mix v2", 2500);

    // Offline / no companion base -> graceful no-op
    const offlineRes = await syncPlaylistsWithCompanion("", {}, accountKey);
    expect(offlineRes.synced).toBe(false);
    expect(offlineRes.playlists).toHaveLength(1);
    expect(offlineRes.playlists[0].name).toBe("Desk Mix v2");

    // Online sync merges remote playlist + remote tombstone
    const remoteOnly: LocalPlaylist = {
      id: "lpl-from-phone",
      name: "Phone Commute",
      trackIds: ["t-2"],
      tracksSnapshot: [SAMPLE_TRACKS[1]],
      origin: "local",
      createdAt: 1500,
      updatedAt: 5000,
    };
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        account: "alice",
        updatedAt: 6000,
        playlists: [...loadAllLocalPlaylists(accountKey), remoteOnly],
      }),
    });

    const onlineRes = await syncPlaylistsWithCompanion(
      "http://companion.local:4534",
      { "X-Emify-User": "alice", "X-Emify-Pass": "secret" },
      accountKey,
      mockFetch as unknown as typeof fetch
    );

    expect(onlineRes.synced).toBe(true);
    expect(mockFetch).toHaveBeenCalledWith(
      "http://companion.local:4534/api/v1/playlists/sync",
      expect.objectContaining({ method: "PUT" })
    );
    expect(onlineRes.playlists.map((p) => p.name)).toContain("Phone Commute");
    expect(onlineRes.playlists.map((p) => p.name)).toContain("Desk Mix v2");
  });

  it("keeps My Playlists clean of raw Navidrome .m3u playlists until explicitly imported and removes locally without touching server", async () => {
    render(createElement(PlaylistsView));

    // Default My Playlists tab must NOT display raw Navidrome .m3u playlists
    expect(screen.getByRole("tab", { name: /My Playlists/i })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    expect(screen.queryByText("Navidrome Auto-Scanned 001.m3u")).not.toBeInTheDocument();
    expect(screen.queryByText("Road Trip Classics")).not.toBeInTheDocument();

    // Switch to "Import from Server" tab
    fireEvent.click(screen.getByRole("tab", { name: /Import from Server/i }));
    expect(screen.getByText("Navidrome Auto-Scanned 001.m3u")).toBeInTheDocument();
    expect(screen.getByText("Road Trip Classics")).toBeInTheDocument();

    // Filter server playlists
    fireEvent.change(screen.getByLabelText("Filter server playlists"), {
      target: { value: "Road Trip" },
    });
    expect(screen.queryByText("Navidrome Auto-Scanned 001.m3u")).not.toBeInTheDocument();
    expect(screen.getByText("Road Trip Classics")).toBeInTheDocument();

    // 1-click import to My Playlists
    fireEvent.click(screen.getByRole("button", { name: /Import to My Playlists/i }));

    await waitFor(() => {
      expect(screen.getByText(/Imported ✓/i)).toBeInTheDocument();
    });

    // Switch back to My Playlists -> ONLY the imported playlist appears
    fireEvent.click(screen.getByRole("tab", { name: /My Playlists/i }));
    expect(screen.getByText("Road Trip Classics")).toBeInTheDocument();
    expect(screen.queryByText("Navidrome Auto-Scanned 001.m3u")).not.toBeInTheDocument();

    // Remove local copy via the card's ⋯ overflow menu -> hides from My Playlists WITHOUT touching server playlists in store
    fireEvent.click(screen.getByRole("button", { name: /Playlist actions for Road Trip Classics/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Remove Road Trip Classics/i }));
    expect(screen.queryByText("Road Trip Classics")).not.toBeInTheDocument();
    expect(useEmifyStore.getState().playlists).toHaveLength(2);

    const accountKey = getLocalPlaylistsAccountKey(useEmifyStore.getState().serverConfig);
    const allStored = loadAllLocalPlaylists(accountKey);
    expect(allStored).toHaveLength(1);
    expect(allStored[0].deletedAt).toBeTypeOf("number");
  });

  it("renders upgraded PlaylistDetailView hero stats, overflow menu, and all 4 tabs (Tracks, Artists, Albums, Details & Insights)", () => {
    const accountKey = getLocalPlaylistsAccountKey(useEmifyStore.getState().serverConfig);
    const imported = importServerPlaylist(accountKey, SERVER_PLAYLISTS[1], SAMPLE_TRACKS);

    useEmifyStore.setState({
      selectedPlaylistId: imported.id,
      selectedPlaylistTracks: SAMPLE_TRACKS,
    });

    render(createElement(PlaylistDetailView));

    // Hero stats pill: 3 tracks, 2 artists, 2 albums, 67% lossless
    const statsPill = screen.getByTestId("playlist-stats-pill");
    expect(statsPill).toHaveTextContent("3 tracks");
    expect(statsPill).toHaveTextContent("2 artists");
    expect(statsPill).toHaveTextContent("2 albums");
    expect(statsPill).toHaveTextContent("67% lossless");
    expect(screen.getByText("Imported from Server")).toBeInTheDocument();

    // Overflow menu exposes Play Next, Add to Queue, Download, Export M3U8/CSV, Remove
    fireEvent.click(screen.getByRole("button", { name: "More playlist actions" }));
    expect(screen.getByRole("menuitem", { name: /Play Next/i })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Add to Queue/i })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Export M3U8/i })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Export CSV/i })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Remove from My Playlists/i })).toBeInTheDocument();

    // Tab 1: Tracks (default)
    expect(screen.getByRole("tab", { name: /Tracks/i })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Neon Horizon")).toBeInTheDocument();

    // Tab 2: Artists (2)
    fireEvent.click(screen.getByRole("tab", { name: /Artists \(2\)/i }));
    expect(screen.getByRole("tabpanel", { name: "Artists" })).toBeInTheDocument();
    expect(screen.getByText("M83")).toBeInTheDocument();
    expect(screen.getByText("Kavinsky")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Play M83" })).toBeInTheDocument();

    // Tab 3: Albums (2)
    fireEvent.click(screen.getByRole("tab", { name: /Albums \(2\)/i }));
    expect(screen.getByRole("tabpanel", { name: "Albums" })).toBeInTheDocument();
    expect(screen.getByText("Midnight City")).toBeInTheDocument();
    expect(screen.getByText("OutRun")).toBeInTheDocument();

    // Tab 4: Details & Insights
    fireEvent.click(screen.getByRole("tab", { name: /Details & Insights/i }));
    const insightsPanel = screen.getByRole("tabpanel", { name: "Details & Insights" });
    expect(insightsPanel).toHaveTextContent("67% Lossless");
    expect(insightsPanel).toHaveTextContent("FLAC");
    expect(insightsPanel).toHaveTextContent("MP3");
    expect(insightsPanel).toHaveTextContent("105");
    expect(insightsPanel).toHaveTextContent("120");
    expect(insightsPanel).toHaveTextContent("135");
    expect(insightsPanel).toHaveTextContent("Synthwave");
    expect(insightsPanel).toHaveTextContent("2010s");
    expect(screen.getByRole("button", { name: /Remove Duplicates/i })).toBeInTheDocument();
  });

  it("also renders PlaylistDetailView cleanly when opening a direct server playlist", () => {
    useEmifyStore.setState({
      selectedPlaylistId: SERVER_PLAYLISTS[0].id,
      selectedPlaylistTracks: [SAMPLE_TRACKS[0], SAMPLE_TRACKS[1]],
    });

    render(createElement(PlaylistDetailView));

    expect(screen.getByText("Navidrome Auto-Scanned 001.m3u")).toBeInTheDocument();
    expect(screen.getByText("Server Playlist")).toBeInTheDocument();
    expect(screen.getByTestId("playlist-stats-pill")).toHaveTextContent("50% lossless");

    // Verify removeLocalPlaylist doesn't break when called on unknown ID
    expect(removeLocalPlaylist("alice@nav.example.test", "nonexistent")).toBeNull();
  });

  it("opens centered Create Playlist modal from empty state with Enter to create and Esc to cancel", () => {
    render(createElement(PlaylistsView));

    // Clicking "+ Create Playlist" opens centered dialog modal (no top-of-page bar)
    fireEvent.click(screen.getByRole("button", { name: /^Create Playlist$/i }));
    const dialog = screen.getByRole("dialog", { name: /Create Playlist/i });
    expect(dialog).toBeInTheDocument();

    const nameInput = screen.getByLabelText(/Playlist Name/i);
    expect(document.activeElement).toBe(nameInput);

    // Esc cancels and closes modal
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: /Create Playlist/i })).not.toBeInTheDocument();

    // Re-open, type name + optional description, submit form
    fireEvent.click(screen.getByRole("button", { name: /^Create Playlist$/i }));
    fireEvent.change(screen.getByLabelText(/Playlist Name/i), {
      target: { value: "Midnight Chill" },
    });
    fireEvent.change(screen.getByLabelText(/Description/i), {
      target: { value: "Late night synthwave & ambient" },
    });
    fireEvent.submit(screen.getByLabelText(/Playlist Name/i).closest("form")!);

    expect(screen.queryByRole("dialog", { name: /Create Playlist/i })).not.toBeInTheDocument();
    expect(screen.getByText("Midnight Chill")).toBeInTheDocument();

    const accountKey = getLocalPlaylistsAccountKey(useEmifyStore.getState().serverConfig);
    const created = loadLocalPlaylists(accountKey).find((p) => p.name === "Midnight Chill");
    expect(created?.description).toBe("Late night synthwave & ambient");
  });

  it("renders Recommended for this playlist in PlaylistDetailView and 1-click + Add appends track", async () => {
    const extraTracks: Track[] = [
      ...SAMPLE_TRACKS,
      {
        id: "t-4",
        title: "Midnight Echoes",
        artist: "M83",
        artistId: "art-m83",
        album: "Hurry Up, We're Dreaming",
        albumId: "alb-huwd",
        durationSecs: 230,
        year: 2011,
        genre: "Synthwave",
        bpm: 108,
        suffix: "flac",
        coverArtUrl: "https://example.test/cover1.jpg",
        palette: ["#6366f1", "#4c1d95", "#0f1018"],
        source: "navidrome",
      },
      {
        id: "t-5",
        title: "Nightcall Highway",
        artist: "Kavinsky",
        artistId: "art-kav",
        album: "OutRun",
        albumId: "alb-or",
        durationSecs: 255,
        year: 2013,
        genre: "Synthwave",
        bpm: 112,
        suffix: "flac",
        coverArtUrl: "https://example.test/cover2.jpg",
        palette: ["#ec4899", "#831843", "#0f1018"],
        source: "navidrome",
      },
    ];

    const accountKey = getLocalPlaylistsAccountKey(useEmifyStore.getState().serverConfig);
    const pl = createLocalPlaylist(accountKey, "Synth Starter", {
      tracks: [SAMPLE_TRACKS[0]],
    });

    useEmifyStore.setState({
      tracks: extraTracks,
      selectedPlaylistId: pl.id,
      selectedPlaylistTracks: [SAMPLE_TRACKS[0]],
    });

    render(createElement(PlaylistDetailView));

    const recs = screen.getByTestId("playlist-recommendations");
    expect(recs).toHaveTextContent("Recommended for this playlist");
    expect(recs).toHaveTextContent("Midnight Echoes");
    expect(recs).toHaveTextContent("Same Artist");
    expect(screen.getByRole("button", { name: "Refresh recommendations" })).toBeInTheDocument();

    // 1-click "+ Add" appends straight into the playlist
    fireEvent.click(screen.getByRole("button", { name: "Add Midnight Echoes to playlist" }));

    await waitFor(() => {
      const statsPill = screen.getByTestId("playlist-stats-pill");
      expect(statsPill).toHaveTextContent("2 tracks");
    });

    const stored = loadLocalPlaylists(accountKey).find((p) => p.id === pl.id);
    expect(stored?.trackIds).toEqual(["t-1", "t-4"]);
  });

  it("folds AlbumDetailView credits into hero, links contributor to Artist Detail page, and keeps essential buttons concise with overflow menu", async () => {
    const album: Album = {
      id: "alb-hero-1",
      name: "Kyougen",
      artist: "Ado",
      artistId: "art-ado",
      year: 2022,
      genre: "J-Pop",
      songCount: 2,
      coverArtUrl: "https://example.test/ado.jpg",
      palette: ["#6366f1", "#4c1d95", "#0f1018"],
    };

    const albumTracks: Track[] = [
      {
        id: "at-1",
        title: "Usseewa (feat. Satoshi Fujihara)",
        artist: "Ado",
        artistId: "art-ado",
        album: "Kyougen",
        albumId: "alb-hero-1",
        durationSecs: 206,
        trackNumber: 1,
        year: 2022,
        genre: "J-Pop",
        suffix: "flac",
        coverArtUrl: "https://example.test/ado.jpg",
        palette: ["#6366f1", "#4c1d95", "#0f1018"],
        source: "navidrome",
      },
      {
        id: "at-2",
        title: "New Genesis (feat. Unknown Guest)",
        artist: "Ado",
        artistId: "art-ado",
        album: "Kyougen",
        albumId: "alb-hero-1",
        durationSecs: 226,
        trackNumber: 2,
        year: 2022,
        genre: "J-Pop",
        suffix: "flac",
        coverArtUrl: "https://example.test/ado.jpg",
        palette: ["#6366f1", "#4c1d95", "#0f1018"],
        source: "navidrome",
      },
    ];

    const artists: ArtistSummary[] = [
      { id: "art-ado", name: "Ado", albumCount: 2 },
      { id: "art-satoshi", name: "Satoshi Fujihara", albumCount: 1 },
    ];

    const openArtistSpy = vi.fn().mockResolvedValue(undefined);
    useEmifyStore.setState({
      artists,
      albums: [album],
      tracks: albumTracks,
      selectedAlbum: album,
      selectedAlbumTracks: albumTracks,
      loadingDetail: false,
      openArtist: openArtistSpy,
    });

    render(createElement(AlbumDetailView));

    // Hero displays clickable featuring guest links; full Credits & Contributors live in Details & Credits tab
    const hero = screen.getByTestId("album-hero");
    expect(within(hero).getByRole("button", { name: /Satoshi Fujihara/i })).toBeInTheDocument();

    // Essential buttons are concise (Play, Shuffle, Playlist, Endless Queue, More album options)
    const actions = screen.getByTestId("album-hero-actions");
    expect(actions.querySelectorAll("button").length).toBe(5);
    expect(screen.getByRole("button", { name: /^Play$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Shuffle$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Add to Playlist/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Endless Queue$/i })).toBeInTheDocument();

    // Switch to Details & Credits tab to inspect full role-badged credits
    fireEvent.click(screen.getByRole("tab", { name: /Details & Credits/i }));
    const heroCredits = screen.getByTestId("album-hero-credits");

    // Clicking a contributor that exists in library artists navigates directly to Artist Detail page
    fireEvent.click(within(heroCredits).getByRole("button", { name: /Satoshi Fujihara/i }));
    expect(openArtistSpy).toHaveBeenCalledWith("Satoshi Fujihara", "art-satoshi");

    // Clicking a contributor NOT in library falls back to search
    fireEvent.click(within(heroCredits).getByRole("button", { name: /Unknown Guest/i }));
    expect(useEmifyStore.getState().searchQuery).toBe("Unknown Guest");
    expect(useEmifyStore.getState().activeTab).toBe("tracks");

    // Secondary actions live inside the overflow menu (⋯)
    fireEvent.click(screen.getByRole("button", { name: "More album options" }));
    expect(screen.getByRole("menuitem", { name: /Play Next/i })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Add to Queue/i })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /^Share$/i })).toBeInTheDocument();
    // Advanced tools are grouped inside the collapsible Album Tools drawer
    fireEvent.click(screen.getByRole("button", { name: /Album Tools/i }));
    expect(screen.getByRole("menuitem", { name: /Don't Recommend Album/i })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Mark (Complete|Incomplete)/i })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Edit Tags/i })).toBeInTheDocument();
  });

  it("renders mobile-first 2-tab layout on phones (< md) in AlbumDetailView and clean mobile rows in PlaylistDetailView", () => {
    const origInnerWidth = window.innerWidth;
    try {
      Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 390 });
      window.dispatchEvent(new Event("resize"));

      const album: Album = {
        id: "alb-mob-1",
        name: "OutRun",
        artist: "Kavinsky",
        artistId: "art-kav",
        year: 2013,
        genre: "Synthwave",
        songCount: 1,
        coverArtUrl: "https://example.test/cover2.jpg",
        palette: ["#ec4899", "#831843", "#0f1018"],
      };

      useEmifyStore.setState({
        selectedAlbum: album,
        selectedAlbumTracks: [SAMPLE_TRACKS[1]],
        loadingDetail: false,
      });

      const { unmount } = render(createElement(AlbumDetailView));

      // Universal 2-tab switcher: Tracks (default) + Details & Credits
      expect(screen.getByRole("tab", { name: /Tracks \(1\)/i })).toHaveAttribute("aria-selected", "true");
      expect(screen.getByTestId("mobile-album-track-list")).toBeInTheDocument();
      expect(screen.queryByText("Rating & Album Stats")).not.toBeInTheDocument();

      // Switch to Details & Credits tab -> Rating & Album Stats appears
      fireEvent.click(screen.getByRole("tab", { name: /Details & Credits/i }));
      expect(screen.getByText("Rating & Album Stats")).toBeInTheDocument();
      unmount();

      // PlaylistDetailView on phone renders clean mobile rows with ⋮ menu
      const accountKey = getLocalPlaylistsAccountKey(useEmifyStore.getState().serverConfig);
      const pl = createLocalPlaylist(accountKey, "Phone Mix", {
        tracks: [SAMPLE_TRACKS[0], SAMPLE_TRACKS[1]],
      });
      useEmifyStore.setState({
        selectedPlaylistId: pl.id,
        selectedPlaylistTracks: [SAMPLE_TRACKS[0], SAMPLE_TRACKS[1]],
      });

      render(createElement(PlaylistDetailView));
      expect(screen.getByTestId("mobile-playlist-track-list")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "More actions for Neon Horizon" }));
      expect(screen.getByRole("menuitem", { name: /Play Next/i })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: /Move Down/i })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: /^Remove$/i })).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        writable: true,
        configurable: true,
        value: origInnerWidth,
      });
      window.dispatchEvent(new Event("resize"));
    }
  });

  it("notifies subscribeLocalPlaylists listeners on create, import, rename, update, remove, and sync", async () => {
    const accountKey = "alice@nav.example.test";
    const listener = vi.fn();
    const unsubscribe = subscribeLocalPlaylists(listener);

    const created = createLocalPlaylist(accountKey, "Morning Focus", {
      tracks: [SAMPLE_TRACKS[0]],
    });
    expect(listener).toHaveBeenCalledTimes(1);

    renameLocalPlaylist(accountKey, created.id, "Morning Focus v2");
    expect(listener).toHaveBeenCalledTimes(2);

    updateLocalPlaylist(accountKey, created.id, {
      trackIds: ["t-1", "t-2"],
      tracksSnapshot: [SAMPLE_TRACKS[0], SAMPLE_TRACKS[1]],
    });
    expect(listener).toHaveBeenCalledTimes(3);

    importServerPlaylist(accountKey, SERVER_PLAYLISTS[0], [SAMPLE_TRACKS[0]]);
    expect(listener).toHaveBeenCalledTimes(4);

    removeLocalPlaylist(accountKey, created.id);
    expect(listener).toHaveBeenCalledTimes(5);

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        account: "alice",
        updatedAt: Date.now() + 1000,
        playlists: loadAllLocalPlaylists(accountKey),
      }),
    });
    await syncPlaylistsWithCompanion(
      "http://companion.local:4534",
      { "X-Emify-User": "alice" },
      accountKey,
      mockFetch as unknown as typeof fetch
    );
    expect(listener).toHaveBeenCalledTimes(6);

    unsubscribe();
    createLocalPlaylist(accountKey, "After Unsubscribe");
    expect(listener).toHaveBeenCalledTimes(6);
  });

  it("wires SidebarNav PLAYLISTS section to local-first account-synced playlists instead of 96 raw server .m3u playlists", () => {
    const rawServerPlaylists: PlaylistSummary[] = Array.from({ length: 96 }, (_, idx) => ({
      id: `srv-m3u-${idx + 1}`,
      name: `Raw Server M3U #${idx + 1}.m3u`,
      songCount: 5,
      durationLabel: "18m",
      coverArtUrl: "",
      trackIds: ["t-1"],
    }));

    const accountKey = getLocalPlaylistsAccountKey(useEmifyStore.getState().serverConfig);
    const localPl = createLocalPlaylist(accountKey, "My Curated Synth", {
      tracks: [SAMPLE_TRACKS[0], SAMPLE_TRACKS[1]],
    });

    useEmifyStore.setState({
      playlists: rawServerPlaylists,
      sidebarCollapsed: false,
      activeTab: "home",
    });

    render(createElement(SidebarNav));

    // Sidebar badge shows 1 local playlist, NOT 96 raw server .m3u playlists
    expect(screen.getByTestId("sidebar-playlists-count")).toHaveTextContent("1");

    // Expand Playlists dropdown in sidebar
    const section = screen.getByTestId("sidebar-playlists-section");
    fireEvent.click(within(section).getByRole("button", { name: /Playlists/i }));

    expect(within(section).getByText("My Curated Synth")).toBeInTheDocument();
    expect(within(section).queryByText("Raw Server M3U #1.m3u")).not.toBeInTheDocument();

    // Clicking the local playlist opens it cleanly in PlaylistDetailView with resolved tracks
    fireEvent.click(within(section).getByText("My Curated Synth"));
    expect(useEmifyStore.getState().activeTab).toBe("playlist_detail");
    expect(useEmifyStore.getState().selectedPlaylistId).toBe(localPl.id);
    expect(useEmifyStore.getState().selectedPlaylistTracks.map((t) => t.id)).toEqual(["t-1", "t-2"]);

    // Clicking '+' in sidebar creates a local-first playlist (not a raw server playlist)
    fireEvent.click(within(section).getByRole("button", { name: "Create Playlist" }));
    const input = within(section).getByLabelText("New playlist name");
    fireEvent.change(input, { target: { value: "Late Night Coding" } });
    fireEvent.submit(input.closest("form")!);

    expect(screen.getByTestId("sidebar-playlists-count")).toHaveTextContent("2");
    expect(within(section).getByText("Late Night Coding")).toBeInTheDocument();
    expect(loadLocalPlaylists(accountKey).some((p) => p.name === "Late Night Coding")).toBe(true);
    // Raw server playlists in store were never mutated
    expect(useEmifyStore.getState().playlists).toHaveLength(96);
  });

  it("computes and displays true totalAlbumCount exceeding 500 when artists/tracks reflect a larger library", () => {
    const cappedAlbums: Album[] = Array.from({ length: 500 }, (_, i) => ({
      id: `alb-${i + 1}`,
      name: `Album ${i + 1}`,
      artist: `Artist ${(i % 50) + 1}`,
      songCount: 10,
      palette: ["#6366f1", "#4c1d95", "#0f1018"],
    }));

    const uniqueArtists: ArtistSummary[] = [
      { id: "art-1", name: "Artist A", albumCount: 620 },
      { id: "art-2", name: "Artist B", albumCount: 800 },
    ];
    const artistsWithDuplicate: ArtistSummary[] = [
      ...uniqueArtists,
      // Duplicate artist id should not be double-counted
      { id: "art-2", name: "Artist B", albumCount: 800 },
    ];

    const tracks: Track[] = Array.from({ length: 650 }, (_, i) => ({
      ...SAMPLE_TRACKS[0],
      id: `tr-${i + 1}`,
      albumId: `alb-unique-${i + 1}`,
      album: `Unique Album ${i + 1}`,
    }));

    expect(computeTotalAlbumCount(cappedAlbums, artistsWithDuplicate, tracks)).toBe(1420);
    // When artists have 0 counts, unique albumIds from tracks still beats the 500 cap
    expect(computeTotalAlbumCount(cappedAlbums, [], tracks)).toBe(650);

    useEmifyStore.setState({
      searchQuery: "",
      albumListGenre: null,
      albums: cappedAlbums,
      artists: uniqueArtists,
      tracks,
      albumsHasMore: true,
      serverConfig: {
        ...useEmifyStore.getState().serverConfig,
        demoMode: true,
      },
    });

    expect(useEmifyStore.getState().getTotalAlbumCount()).toBe(1420);

    // HomeView displays formatted true total (not capped at 500)
    const { unmount } = render(createElement(HomeView));
    const summary = screen.getByTestId("home-library-summary");
    expect(summary).toHaveTextContent("1,420 albums");
    expect(summary).toHaveTextContent("650 tracks");
    unmount();

    // AlbumsView toolbar also displays true total (1,420) instead of 500+
    render(createElement(AlbumsView));
    expect(screen.getByText("1,420")).toBeInTheDocument();
  });

  it("wires HomeView Favorite Playlists shelf to local-first account-synced playlists and hides raw Navidrome .m3u playlists", async () => {
    const rawServerPlaylists: PlaylistSummary[] = Array.from({ length: 96 }, (_, idx) => ({
      id: `srv-m3u-${idx + 1}`,
      name: `Raw Navidrome Auto #${idx + 1}.m3u`,
      songCount: 4,
      durationLabel: "15m",
      coverArtUrl: "",
      trackIds: ["t-1"],
    }));

    useEmifyStore.setState({
      tracks: SAMPLE_TRACKS,
      playlists: rawServerPlaylists,
      activeTab: "home",
    });

    render(createElement(HomeView));

    // With 0 local playlists, Favorite Playlists shelf is hidden cleanly and raw .m3u playlists never appear
    expect(screen.queryByTestId("home-favorite-playlists-section")).not.toBeInTheDocument();
    expect(screen.queryByText("Favorite Playlists")).not.toBeInTheDocument();
    expect(screen.queryByText("Raw Navidrome Auto #1.m3u")).not.toBeInTheDocument();

    // Creating a local playlist reactively shows the Favorite Playlists shelf via subscribeLocalPlaylists
    const accountKey = getLocalPlaylistsAccountKey(useEmifyStore.getState().serverConfig);
    const localPl = createLocalPlaylist(accountKey, "Home Curated Drive", {
      tracks: [SAMPLE_TRACKS[0], SAMPLE_TRACKS[2]],
    });

    const shelf = await screen.findByTestId("home-favorite-playlists-section");
    expect(within(shelf).getByText("Favorite Playlists")).toBeInTheDocument();
    expect(within(shelf).getByText("Home Curated Drive")).toBeInTheDocument();
    expect(within(shelf).queryByText("Raw Navidrome Auto #1.m3u")).not.toBeInTheDocument();

    // Clicking the local playlist card opens PlaylistDetailView with resolved tracks
    fireEvent.click(within(shelf).getByText("Home Curated Drive"));
    expect(useEmifyStore.getState().activeTab).toBe("playlist_detail");
    expect(useEmifyStore.getState().selectedPlaylistId).toBe(localPl.id);
    expect(useEmifyStore.getState().selectedPlaylistTracks.map((t) => t.id)).toEqual(["t-1", "t-3"]);
  });
});
