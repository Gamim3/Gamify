import { createElement } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextualCutsShelf } from "../components/ContextualCutsShelf";
import { DiscoverMixesSection } from "../components/DiscoverMixesSection";
import {
  generateDailyMixes,
  loadOrGenerateDailyMixes,
  resetDailyMixesCacheForTest,
  sequenceMixWithFlow,
} from "../lib/dailyMixEngine";
import { recordPersistentSkip, resetSkipMemoryState } from "../lib/skipMemoryStore";
import { toggleDontRecommendArtist, toggleDontRecommendTrack } from "../lib/smartQueueEngine";
import { getFlowSeedContext, setFlowSeedContext } from "../lib/smartQueueFlowEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Album, Track } from "../types/music";
import { AlbumDetailView } from "../views/AlbumDetailView";
import { ArtistDetailView } from "../views/ArtistDetailView";

function makeTrack(idx: number, overrides: Partial<Track> = {}): Track {
  const genres = ["Synthwave", "Indie Rock", "Electronic", "Jazz", "Metal", "Pop"];
  const artists = [
    "Artist Alpha",
    "Artist Beta",
    "Artist Gamma",
    "Artist Delta",
    "Artist Epsilon",
    "Artist Zeta",
    "Artist Eta",
    "Artist Theta",
  ];
  return {
    id: `trk-${idx}`,
    title: `Track ${idx}`,
    artist: artists[idx % artists.length],
    album: `Album ${idx % 5}`,
    durationSecs: 210,
    bpm: 95 + (idx % 6) * 12,
    genre: genres[idx % genres.length],
    coverArtUrl: `https://example.com/art/${idx % 10}.jpg`,
    palette: ["#1e1b4b", "#312e81", "#4c1d95"],
    source: "navidrome",
    ...overrides,
  };
}

function makeRichLibrary(count = 200): Track[] {
  const genres = ["Synthwave", "Indie Rock", "Electronic", "Jazz", "Pop", "J-Pop"];
  const artists = [
    "Nihmune",
    "Hatsune Miku",
    "Artist Gamma",
    "Artist Delta",
    "Artist Epsilon",
    "Artist Zeta",
    "Artist Eta",
    "Artist Theta",
    "Artist Iota",
    "Artist Kappa",
  ];
  return Array.from({ length: count }, (_, i) => {
    const artist = artists[i % artists.length];
    const albumIdx = i % 16;
    return makeTrack(i, {
      artist,
      artistId: `art-${i % artists.length}`,
      album: `Album ${albumIdx}`,
      albumId: `alb-${albumIdx}`,
      genre: genres[i % genres.length],
      year: i % 3 === 0 ? 2005 : 2020 + (i % 6),
      plays: i < 20 ? 12 : i % 7,
      starred: i % 5 === 0,
      bpm: 88 + (i % 8) * 10,
    });
  });
}

describe("Daily Mixes v3 engine", () => {
  beforeEach(() => {
    localStorage.clear();
    resetDailyMixesCacheForTest();
    resetSkipMemoryState();
  });

  it("generates 6 flow-powered daily mixes (Right Now, Daily Discovery, Familiar Comfort, and 3 clusters)", () => {
    const library = Array.from({ length: 48 }, (_, i) =>
      makeTrack(i, {
        starred: i % 4 === 0,
      })
    );

    const mixes = generateDailyMixes(library, { now: new Date("2026-12-19T10:00:00") });
    expect(mixes.length).toBe(6);
    expect(mixes.map((m) => m.kind)).toContain("right_now");
    expect(mixes.map((m) => m.kind)).toContain("daily_discovery");
    expect(mixes.map((m) => m.kind)).toContain("familiar_comfort");
    expect(mixes.filter((m) => m.kind === "cluster").length).toBe(3);

    for (const mix of mixes) {
      expect(mix.trackIds.length).toBeGreaterThan(0);
      expect(mix.coverUrls.length).toBeGreaterThan(0);
    }
  });

  it("strictly excludes Don't Recommend artists and tracks from all mixes", () => {
    const library = Array.from({ length: 30 }, (_, i) => makeTrack(i));
    toggleDontRecommendArtist("Artist Alpha");
    toggleDontRecommendTrack("trk-1");

    try {
      const mixes = generateDailyMixes(library);
      const trackById = new Map(library.map((t) => [t.id, t]));
      for (const mix of mixes) {
        for (const id of mix.trackIds) {
          expect(id).not.toBe("trk-1");
          expect(trackById.get(id)?.artist).not.toBe("Artist Alpha");
        }
      }
    } finally {
      toggleDontRecommendArtist("Artist Alpha");
      toggleDontRecommendTrack("trk-1");
    }
  });

  it("enforces artist spacing (no back-to-back same artist when alternatives exist)", () => {
    const library = Array.from({ length: 24 }, (_, i) => makeTrack(i));
    const sequenced = sequenceMixWithFlow(library, 20);
    expect(sequenced.length).toBe(20);
    for (let i = 1; i < sequenced.length; i++) {
      expect(sequenced[i].artist).not.toBe(sequenced[i - 1].artist);
    }
  });

  it("deprioritizes repeatedly skipped artists via Skip Memory", () => {
    const skippedTrack = makeTrack(0, { artist: "Frequently Skipped", bpm: 120, starred: true });
    const otherTracks = Array.from({ length: 16 }, (_, i) =>
      makeTrack(i + 1, { artist: `Good Artist ${i}`, bpm: 120, starred: true })
    );
    for (let s = 0; s < 5; s++) {
      recordPersistentSkip(skippedTrack);
    }

    const mixes = generateDailyMixes([skippedTrack, ...otherTracks]);
    const familiar = mixes.find((m) => m.kind === "familiar_comfort");
    expect(familiar).toBeDefined();
    // Should not be the opening track of Familiar Comfort
    expect(familiar!.trackIds[0]).not.toBe(skippedTrack.id);
  });

  it("refreshes the Right Now mix automatically when the time-of-day bucket shifts", () => {
    const library = Array.from({ length: 30 }, (_, i) => makeTrack(i));
    const morning = loadOrGenerateDailyMixes(library, { now: new Date("2026-12-19T08:00:00") });
    const morningRightNow = morning.find((m) => m.kind === "right_now");
    expect(morningRightNow?.timeBucket).toBe("morning");

    const night = loadOrGenerateDailyMixes(library, { now: new Date("2026-12-19T23:00:00") });
    const nightRightNow = night.find((m) => m.kind === "right_now");
    expect(nightRightNow?.timeBucket).toBe("night");
  });
});

describe("DiscoverMixesSection v2 UI & ContextualCutsShelf", () => {
  beforeEach(() => {
    localStorage.clear();
    resetDailyMixesCacheForTest();
    resetSkipMemoryState();
    setFlowSeedContext(null);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders category filter pills (All, Daily, Weekly & Monthly, Artists & Albums, Wildcards) and filters cuts accurately", () => {
    const library = makeRichLibrary(200);
    useEmifyStore.setState({
      tracks: library,
      playTrack: vi.fn(),
      createServerPlaylist: vi.fn().mockResolvedValue({ id: "pl-1", name: "Saved" }),
    });

    render(createElement(DiscoverMixesSection));

    const filterBar = screen.getByTestId("daily-cuts-filter-bar");
    expect(within(filterBar).getByTestId("daily-cuts-filter-all")).toHaveAttribute("aria-pressed", "true");
    expect(within(filterBar).getByTestId("daily-cuts-filter-daily")).toBeInTheDocument();
    expect(within(filterBar).getByTestId("daily-cuts-filter-weekly_monthly")).toBeInTheDocument();
    expect(within(filterBar).getByTestId("daily-cuts-filter-artists_albums")).toBeInTheDocument();
    expect(within(filterBar).getByTestId("daily-cuts-filter-wildcards")).toBeInTheDocument();

    const allCardsCount = screen.getAllByTestId(/^daily-mix-card-/).length;
    expect(allCardsCount).toBeGreaterThanOrEqual(8);
    expect(screen.getByTestId("daily-cuts-group-today")).toBeInTheDocument();
    expect(screen.getByTestId("daily-cuts-group-personal")).toBeInTheDocument();
    expect(screen.getByTestId("daily-cuts-group-periodic")).toBeInTheDocument();

    // Filter to Weekly & Monthly
    fireEvent.click(within(filterBar).getByTestId("daily-cuts-filter-weekly_monthly"));
    const wmCards = screen.getAllByTestId(/^daily-mix-card-/);
    expect(wmCards.length).toBeGreaterThan(0);
    expect(wmCards.every((el) => /weekly|monthly/i.test(el.getAttribute("data-testid") ?? ""))).toBe(true);

    // Filter to Artists & Albums
    fireEvent.click(within(filterBar).getByTestId("daily-cuts-filter-artists_albums"));
    const aaCards = screen.getAllByTestId(/^daily-mix-card-/);
    expect(aaCards.length).toBeGreaterThan(0);
    expect(aaCards.every((el) => /artist|album/i.test(el.getAttribute("data-testid") ?? ""))).toBe(true);

    // Filter to Wildcards
    fireEvent.click(within(filterBar).getByTestId("daily-cuts-filter-wildcards"));
    const wcCards = screen.getAllByTestId(/^daily-mix-card-/);
    expect(wcCards.length).toBeGreaterThan(0);
    expect(wcCards.every((el) => /wildcard/i.test(el.getAttribute("data-testid") ?? ""))).toBe(true);

    // Filter to Daily
    fireEvent.click(within(filterBar).getByTestId("daily-cuts-filter-daily"));
    const dailyCards = screen.getAllByTestId(/^daily-mix-card-/);
    expect(dailyCards.length).toBeGreaterThan(0);
    expect(dailyCards.every((el) => !/weekly|monthly|wildcard/i.test(el.getAttribute("data-testid") ?? ""))).toBe(true);

    // Back to All
    fireEvent.click(within(filterBar).getByTestId("daily-cuts-filter-all"));
    expect(screen.getAllByTestId(/^daily-mix-card-/).length).toBe(allCardsCount);
  });

  it("supports hover ⋯ menu actions (Pin, Hide + Restore, Refresh, Save as Playlist) and anchors Endless Queue on Play", async () => {
    const library = makeRichLibrary(180);
    const playTrackSpy = vi.fn();
    const createPlaylistSpy = vi.fn().mockResolvedValue({ id: "pl-saved", name: "Saved Cut" });

    useEmifyStore.setState({
      tracks: library,
      playTrack: playTrackSpy,
      createServerPlaylist: createPlaylistSpy,
    });

    render(createElement(DiscoverMixesSection));

    const cardsBefore = screen.getAllByTestId(/^daily-mix-card-/);
    const secondCard = cardsBefore[1];
    const secondId = secondCard.getAttribute("data-testid")!.replace("daily-mix-card-", "");

    // Open ⋯ menu on second card and Pin it -> moves to index 0 with pinned indicator
    fireEvent.click(screen.getByTestId(`mix-menu-${secondId}`));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Pin$/i }));

    const cardsAfterPin = screen.getAllByTestId(/^daily-mix-card-/);
    expect(cardsAfterPin[0].getAttribute("data-testid")).toBe(`daily-mix-card-${secondId}`);
    expect(screen.getByTestId(`pinned-indicator-${secondId}`)).toBeInTheDocument();

    // Open ⋯ menu -> Save as Playlist
    fireEvent.click(screen.getByTestId(`mix-menu-${secondId}`));
    fireEvent.click(screen.getByRole("menuitem", { name: /Save as Playlist/i }));
    expect(createPlaylistSpy).toHaveBeenCalledTimes(1);

    // Open ⋯ menu -> Refresh this cut
    fireEvent.click(screen.getByTestId(`mix-menu-${secondId}`));
    fireEvent.click(screen.getByRole("menuitem", { name: /Refresh this cut/i }));

    // Open ⋯ menu -> Hide this cut -> disappears & Restore button appears
    fireEvent.click(screen.getByTestId(`mix-menu-${secondId}`));
    fireEvent.click(screen.getByRole("menuitem", { name: /Hide this cut/i }));
    expect(screen.queryByTestId(`daily-mix-card-${secondId}`)).toBeNull();
    const restoreBtn = screen.getByTestId("restore-hidden-mixes-btn");
    expect(restoreBtn).toHaveTextContent(/1 hidden · Restore/i);

    // Click Restore -> card returns
    fireEvent.click(restoreBtn);
    expect(screen.getByTestId(`daily-mix-card-${secondId}`)).toBeInTheDocument();
    expect(screen.queryByTestId("restore-hidden-mixes-btn")).toBeNull();

    // Clicking Play plays the cut AND anchors Endless Queue vibe
    fireEvent.click(screen.getByTestId(`play-mix-${secondId}`));
    expect(playTrackSpy).toHaveBeenCalledTimes(1);
    const flowCtx = getFlowSeedContext();
    expect(flowCtx).not.toBeNull();
    expect(flowCtx?.kind).toBe("playlist");
    expect(flowCtx?.playlistAnchors?.length).toBeGreaterThan(0);
  });

  it("supports expanded Tune pills (Familiar/Fresh, Chill/Hype), first-25 / Show all pagination, and per-track ⇄ Swap", () => {
    // 220 tracks ensures adaptive mix size > 25 (around 40+) so pagination button renders
    const library = makeRichLibrary(220);
    useEmifyStore.setState({
      tracks: library,
      playTrack: vi.fn(),
      createServerPlaylist: vi.fn().mockResolvedValue({ id: "pl-1", name: "Saved" }),
    });

    render(createElement(DiscoverMixesSection));

    // Expand Daily Discovery (guaranteed > 25 tracks on 220-track library)
    const targetId = "daily-discovery";
    fireEvent.click(screen.getByTestId(`expand-mix-${targetId}`));
    const drawer = screen.getByTestId(`mix-drawer-${targetId}`);
    expect(drawer).toBeInTheDocument();

    // Verify Tune Bar pills exist and update state when clicked
    expect(screen.getByTestId(`mix-tune-bar-${targetId}`)).toBeInTheDocument();
    const freshBtn = screen.getByTestId(`tune-discovery-${targetId}-fresh`);
    const familiarBtn = screen.getByTestId(`tune-discovery-${targetId}-familiar`);
    const hypeBtn = screen.getByTestId(`tune-energy-${targetId}-hype`);
    const chillBtn = screen.getByTestId(`tune-energy-${targetId}-chill`);

    fireEvent.click(freshBtn);
    expect(screen.getByTestId(`tune-discovery-${targetId}-fresh`)).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(hypeBtn);
    expect(screen.getByTestId(`tune-energy-${targetId}-hype`)).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(familiarBtn);
    expect(screen.getByTestId(`tune-discovery-${targetId}-familiar`)).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(chillBtn);
    expect(screen.getByTestId(`tune-energy-${targetId}-chill`)).toHaveAttribute("aria-pressed", "true");

    // Verify first-25 pagination and Show all toggle
    const initialSwapBtns = within(drawer).getAllByTestId(/^swap-mix-track-/);
    expect(initialSwapBtns.length).toBe(25);

    const showAllBtn = screen.getByTestId(`toggle-show-all-mix-tracks-${targetId}`);
    expect(showAllBtn).toHaveTextContent(/Show all \d+ tracks/i);
    fireEvent.click(showAllBtn);

    const expandedSwapBtns = within(drawer).getAllByTestId(/^swap-mix-track-/);
    expect(expandedSwapBtns.length).toBeGreaterThan(25);

    // Click per-track Swap on the first track and confirm it is replaced in-place
    const firstSwapTestId = expandedSwapBtns[0].getAttribute("data-testid")!;
    fireEvent.click(expandedSwapBtns[0]);
    const swapBtnsAfter = within(drawer).getAllByTestId(/^swap-mix-track-/);
    expect(swapBtnsAfter[0].getAttribute("data-testid")).not.toBe(firstSwapTestId);
  });

  it("mounts ContextualCutsShelf on ArtistDetailView between Top Songs and Tracks, and hides cleanly when 0 cuts qualify", () => {
    const library = makeRichLibrary(120);
    const nihmuneTracks = library.filter((t) => t.artist === "Nihmune");

    useEmifyStore.setState({
      tracks: library,
      albums: [],
      artists: [],
      selectedArtist: { id: "art-0", name: "Nihmune", albumCount: 2 },
      selectedArtistName: "Nihmune",
      selectedArtistAlbums: [],
      selectedArtistTopTracks: nihmuneTracks.slice(0, 6),
      selectedArtistBio: "",
      selectedArtistSimilar: [],
      loadingDetail: false,
      playTrack: vi.fn(),
    });

    const { container } = render(createElement(ArtistDetailView));
    const shelf = screen.getByTestId("contextual-cuts-shelf");
    expect(shelf).toBeInTheDocument();

    // Verify horizontal swipable carousel on narrow panes + 1-row 3-col grid on wide panes
    const grid = screen.getByTestId("contextual-cuts-grid");
    expect(grid.className).toContain("snap-x");
    expect(grid.className).toContain("overflow-x-auto");
    expect(grid.className).toContain("@xl:grid-cols-2");
    expect(grid.className).toContain("@4xl:grid-cols-3");
    const cards = within(shelf).getAllByTestId(/^contextual-cut-card-/);
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.length).toBeLessThanOrEqual(3);
    for (const card of cards) {
      expect(card.className).toContain("snap-start");
      expect(card.className).toContain("shrink-0");
    }

    // Verify placement: shelf appears before the "Tracks" heading in DOM order
    const tracksHeading = screen.getByRole("heading", { name: /^Tracks$/i });
    const pos = shelf.compareDocumentPosition(tracksHeading);
    expect(pos & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Verify ContextualCutsShelf renders nothing when 0 cuts qualify
    cleanup();
    const emptyRender = render(createElement(ContextualCutsShelf, { cuts: [], allTracks: library }));
    expect(emptyRender.container.firstChild).toBeNull();
    void container;
  });

  it("mounts ContextualCutsShelf on AlbumDetailView under the tracklist and above More by Artist", () => {
    const library = makeRichLibrary(120);
    const albumTracks = library.filter((t) => t.albumId === "alb-0");
    const album: Album = {
      id: "alb-0",
      name: "Album 0",
      artist: albumTracks[0].artist,
      artistId: albumTracks[0].artistId,
      year: 2022,
      genre: albumTracks[0].genre,
      songCount: albumTracks.length,
      palette: ["#1e1b4b", "#312e81", "#4c1d95"],
    };
    const siblingAlbum: Album = {
      id: "alb-other",
      name: "Another Record",
      artist: album.artist,
      artistId: album.artistId,
      year: 2021,
      genre: album.genre,
      songCount: 8,
      palette: ["#1e1b4b", "#312e81", "#4c1d95"],
    };

    useEmifyStore.setState({
      tracks: library,
      albums: [album, siblingAlbum],
      selectedArtistAlbums: [album, siblingAlbum],
      artists: [],
      selectedAlbum: album,
      selectedAlbumTracks: albumTracks,
      loadingDetail: false,
      playTrack: vi.fn(),
    });

    render(createElement(AlbumDetailView));

    const shelf = screen.getByTestId("contextual-cuts-shelf");
    expect(shelf).toBeInTheDocument();

    // Appears under the tracklist and above "More by {Artist}"
    const moreByHeading = screen.getByRole("heading", {
      name: new RegExp(`More by ${album.artist}`, "i"),
    });
    const pos = shelf.compareDocumentPosition(moreByHeading);
    expect(pos & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
