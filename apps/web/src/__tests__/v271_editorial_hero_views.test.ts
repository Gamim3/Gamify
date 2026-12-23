import { createElement } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AlbumsView } from "../views/AlbumsView";
import { AlbumDetailView } from "../views/AlbumDetailView";
import { NowPlayingOverlay } from "../components/NowPlayingOverlay";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Album, Track } from "../types/music";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: overrides.id ?? "tr-1",
    title: overrides.title ?? "STRANGER THAN HEAVEN",
    artist: overrides.artist ?? "Snoop Dogg",
    albumArtist: overrides.albumArtist ?? "Snoop Dogg",
    album: overrides.album ?? "STRANGER THAN HEAVEN",
    albumId: overrides.albumId ?? "alb-1",
    durationSecs: overrides.durationSecs ?? 231,
    trackNumber: overrides.trackNumber ?? 1,
    year: overrides.year ?? 2026,
    genre: overrides.genre ?? "Anime",
    suffix: overrides.suffix ?? "opus",
    bitrateKbps: overrides.bitrateKbps ?? 132,
    plays: overrides.plays ?? 7,
    source: "navidrome",
    palette: ["#6366f1", "#4c1d95", "#090a12"],
    ...overrides,
  };
}

function makeAlbum(overrides: Partial<Album> = {}): Album {
  return {
    id: overrides.id ?? "alb-1",
    name: overrides.name ?? "STRANGER THAN HEAVEN",
    artist: overrides.artist ?? "Snoop Dogg",
    artistId: overrides.artistId ?? "art-1",
    year: overrides.year ?? 2026,
    genre: overrides.genre ?? "Anime",
    songCount: overrides.songCount ?? 1,
    palette: ["#6366f1", "#4c1d95", "#090a12"],
    ...overrides,
  };
}

describe("v2.7.1 Editorial Hero Views, Container Grids & Now Playing Inline Thumbs", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders AlbumDetailView editorial hero with in-cover Heart, Endless Queue action, and Tracks / Details & Credits tabs", () => {
    const album = makeAlbum();
    const track = makeTrack({
      artist: "Snoop Dogg, Ado, Satoshi Fujihara",
    });
    const startRadioSpy = vi.fn();

    useEmifyStore.setState({
      albums: [album],
      artists: [],
      tracks: [track],
      selectedAlbum: album,
      selectedAlbumTracks: [track],
      loadingDetail: false,
      startRadio: startRadioSpy,
    });

    render(createElement(AlbumDetailView));

    const hero = screen.getByTestId("album-hero");
    // In-cover Love heart exists on artwork; no redundant "Loved" action button
    expect(within(hero).getByRole("button", { name: /Favorite STRANGER THAN HEAVEN/i })).toBeInTheDocument();
    const actions = screen.getByTestId("album-hero-actions");
    expect(within(actions).getByRole("button", { name: /Endless Queue/i })).toBeInTheDocument();

    // Clicking Endless Queue starts Album Endless Queue
    fireEvent.click(within(actions).getByRole("button", { name: /Endless Queue/i }));
    expect(startRadioSpy).toHaveBeenCalledTimes(1);

    // Universal underline tabs: Tracks | Details & Credits
    const detailsTab = screen.getByRole("tab", { name: /Details & Credits/i });
    fireEvent.click(detailsTab);
    expect(screen.getByTestId("album-hero-credits")).toBeInTheDocument();
  });

  it("renders AlbumsView with @container auto-fill grid and clean Play + ⋯ card overlays (no squished cover Share/Queue buttons)", () => {
    const album = makeAlbum({ id: "alb-quicksand", name: "Quicksand", artist: "Michi Mochievee" });
    useEmifyStore.setState({
      albums: [album],
      tracks: [makeTrack({ albumId: album.id, album: album.name, artist: album.artist })],
      loadingAlbums: false,
      searchQuery: "",
      pageLayouts: {
        ...useEmifyStore.getState().pageLayouts,
        albums: "grid",
      },
    });

    const { container } = render(createElement(AlbumsView));
    // Uses container-aware auto-fill grid instead of viewport xl:grid-cols-6
    const grid = container.querySelector(".grid");
    expect(grid?.className).toContain("auto-fill");
    expect(grid?.className).not.toContain("xl:grid-cols-6");

    // Clean card overlay: Play Album + Album actions, zero inline Share Album cover circle
    expect(screen.getByTitle("Play Album")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Album actions for Quicksand/i })).toBeInTheDocument();
    expect(screen.queryByTitle("Share Album")).toBeNull();
  });

  it("renders NowPlayingOverlay inline ThumbsUp & ThumbsDown beside codec/bitrate and Start Endless Queue button", () => {
    const track = makeTrack({ id: "np-1", title: "Your Love", artist: "The Outfield", suffix: "opus", bitrateKbps: 132 });
    const quickSteerSpy = vi.fn();

    useEmifyStore.setState({
      nowPlayingOpen: true,
      currentTrack: track,
      queue: [track],
      queueIndex: 0,
      tracks: [track],
      quickSteerQueueTrack: quickSteerSpy,
    });

    render(createElement(NowPlayingOverlay));

    expect(screen.getByRole("button", { name: /Start Endless Queue/i })).toBeInTheDocument();
    const moreBtn = screen.getByTestId("nowplaying-inline-steer-more");
    const lessBtn = screen.getByTestId("nowplaying-inline-steer-less");
    expect(moreBtn).toBeInTheDocument();
    expect(lessBtn).toBeInTheDocument();

    fireEvent.click(moreBtn);
    expect(quickSteerSpy).toHaveBeenCalledWith(track, "more");

    fireEvent.click(lessBtn);
    expect(quickSteerSpy).toHaveBeenCalledWith(track, "less");
  });
});
