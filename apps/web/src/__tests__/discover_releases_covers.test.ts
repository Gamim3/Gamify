import { createElement } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DiscoverReleasesSection,
  formatReleaseDateLabel,
  normalizeReleaseGenre,
  sortNewReleases,
  type DetectedRelease,
} from "../components/DiscoverReleasesSection";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Album, Track } from "../types/music";

function makeRelease(overrides: Partial<DetectedRelease> = {}): DetectedRelease {
  return {
    id: "lb-rel-1",
    title: "STRANGER THAN HEAVEN",
    artist: "Test Artist",
    releaseDate: "2026-12-01",
    releaseType: "Single",
    genre: "Pop",
    source: "listenbrainz",
    matchedFavoriteArtist: true,
    inLibrary: false,
    qobuzUrl: "https://www.qobuz.com/us-en/search?q=Test",
    youtubeSearchUrl: "https://music.youtube.com/search?q=Test",
    ...overrides,
  };
}

describe("DiscoverReleasesSection — boot cover hydration & In Library UX", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    useEmifyStore.setState({
      albums: [],
      tracks: [],
      artists: [],
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("hydrates in-library Navidrome coverArtUrl immediately when albums load after mount and shows In Library + Play without Update button", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ results: [] }),
    }) as unknown as typeof fetch;

    const release = makeRelease({
      id: "lb-stranger",
      title: "STRANGER THAN HEAVEN",
      artist: "Ryu Ga Gotoku",
      coverUrl: undefined,
    });

    render(createElement(DiscoverReleasesSection, { initialReleases: [release] }));

    // Before library hydrates: shows fallback, not In Library yet
    expect(screen.getByTestId("release-cover-fallback-lb-stranger")).toBeInTheDocument();
    expect(screen.queryByText("In Library")).not.toBeInTheDocument();

    // Hydrate Navidrome albums & tracks into store (simulating boot sync finishing)
    const hydratedAlbum: Album = {
      id: "alb-stranger",
      name: "STRANGER THAN HEAVEN",
      artist: "Ryu Ga Gotoku",
      songCount: 1,
      coverArtUrl: "https://navidrome.local/rest/getCoverArt?id=alb-stranger",
      palette: ["#1e1b4b", "#312e81", "#0f172a"],
    };
    const hydratedTrack: Track = {
      id: "trk-stranger",
      title: "STRANGER THAN HEAVEN",
      artist: "Ryu Ga Gotoku",
      album: "STRANGER THAN HEAVEN",
      albumId: "alb-stranger",
      durationSecs: 210,
      streamUrl: "https://navidrome.local/rest/stream?id=trk-stranger",
      coverArtUrl: "https://navidrome.local/rest/getCoverArt?id=alb-stranger",
      palette: ["#1e1b4b", "#312e81", "#0f172a"],
      source: "navidrome",
    };

    act(() => {
      useEmifyStore.setState({
        albums: [hydratedAlbum],
        tracks: [hydratedTrack],
      });
    });

    // Immediately resolves local Navidrome cover art without switching tabs
    const coverImg = screen.getByRole("img", { name: "STRANGER THAN HEAVEN" }) as HTMLImageElement;
    expect(coverImg.src).toBe("https://navidrome.local/rest/getCoverArt?id=alb-stranger");

    // Shows clean emerald "In Library" badge + Play + Album buttons, and NO redundant Update button
    expect(screen.getByText("In Library")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Album" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /update/i })).not.toBeInTheDocument();
  });

  it("enriches ListenBrainz releases missing coverUrl via iTunes on initial mount without tab switch", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          {
            artistName: "Lilith Band",
            collectionName: "Lilith",
            artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/lilith/100x100bb.jpg",
          },
        ],
      }),
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const release = makeRelease({
      id: "lb-lilith",
      title: "Lilith",
      artist: "Lilith Band",
      coverUrl: undefined,
    });

    render(createElement(DiscoverReleasesSection, { initialReleases: [release] }));

    await waitFor(() => {
      const img = screen.getByRole("img", { name: "Lilith" }) as HTMLImageElement;
      expect(img.src).toBe("https://is1-ssl.mzstatic.com/image/thumb/lilith/500x500bb.jpg");
    });

    // Unowned release keeps Qobuz + Info actions intact
    expect(screen.getByText("Qobuz")).toBeInTheDocument();
    expect(screen.getByText("Info")).toBeInTheDocument();
  });

  it("falls back cleanly when an external coverUrl fails to load instead of hiding into a blank black box", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ results: [] }),
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const release = makeRelease({
      id: "lb-dracula",
      title: "Dracula",
      artist: "Night Synth",
      coverUrl: "https://coverartarchive.org/release/missing-mbid/front-500",
    });

    render(createElement(DiscoverReleasesSection, { initialReleases: [release] }));

    const img = screen.getByRole("img", { name: "Dracula" });
    fireEvent.error(img);

    await waitFor(() => {
      expect(screen.getByTestId("release-cover-fallback-lb-dracula")).toBeInTheDocument();
    });
    expect(screen.queryByRole("img", { name: "Dracula" })).not.toBeInTheDocument();
  });

  it("sorts New Releases chronologically newest-first with upcoming releases separated cleanly after released music", () => {
    const nowMs = Date.parse("2026-12-23T00:00:00Z");
    const sorted = sortNewReleases(
      [
        makeRelease({ id: "old-fav", title: "Old Fav", releaseDate: "2026-01-11", matchedFavoriteArtist: true }),
        makeRelease({ id: "upcoming-58", title: "Future 58", releaseDate: "2027-02-19", matchedFavoriteArtist: false }),
        makeRelease({ id: "today-lb", title: "Today LB", releaseDate: "2026-12-23", matchedFavoriteArtist: false }),
        makeRelease({ id: "upcoming-30", title: "Future 30", releaseDate: "2027-01-22", matchedFavoriteArtist: false }),
        makeRelease({ id: "recent-fav", title: "Recent Fav", releaseDate: "2026-12-16", matchedFavoriteArtist: true }),
      ],
      "newest",
      nowMs
    );

    expect(sorted.map((r) => r.id)).toEqual([
      "today-lb",
      "recent-fav",
      "old-fav",
      "upcoming-30",
      "upcoming-58",
    ]);
  });

  it("normalizes noisy MusicBrainz/iTunes genres and formats current-year dates compactly without year truncation", () => {
    expect(normalizeReleaseGenre("Music")).toBeUndefined();
    expect(normalizeReleaseGenre("Video Game As Artist")).toBeUndefined();
    expect(normalizeReleaseGenre("Bandes originales de films")).toBe("Soundtrack");
    expect(normalizeReleaseGenre("J-pop")).toBe("J-Pop");
    expect(normalizeReleaseGenre("vgm")).toBe("Video Game");

    const nowMs = Date.parse("2026-12-23T00:00:00Z");
    expect(formatReleaseDateLabel("2026-05-29", nowMs)).toBe("May 29");
    expect(formatReleaseDateLabel("2025-11-12", nowMs)).toBe("Nov 12 '25");
    expect(formatReleaseDateLabel("2026-12-23", nowMs)).toBe("Today");
  });

  it("matches New Releases tab badge count to rendered clean releases (excluding collector spam)", () => {
    const items = [
      makeRelease({ id: "clean-1", title: "Real Single", artist: "Artist A" }),
      makeRelease({ id: "spam-1", title: "Greatest Hits 2026", artist: "Artist B" }),
      makeRelease({ id: "spam-2", title: "Some Album", artist: "Various Artists" }),
    ];

    render(createElement(DiscoverReleasesSection, { initialReleases: items, expanded: true }));

    expect(screen.getByRole("button", { name: "New Releases (1)" })).toBeInTheDocument();
  });
});
