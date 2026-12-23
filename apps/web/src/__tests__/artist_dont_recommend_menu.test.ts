import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ArtistDetailView } from "../views/ArtistDetailView";
import { useEmifyStore } from "../store/useEmifyStore";
import { clearDontRecommend, isDontRecommendArtist } from "../lib/smartQueueEngine";
import type { Album, ArtistSummary, Track } from "../types/music";

describe("ArtistDetailView Don't Recommend overflow menu", () => {
  beforeEach(() => {
    clearDontRecommend();
    const album: Album = {
      id: "alb-dr-1",
      name: "Discovery",
      artist: "Daft Punk",
      year: 2001,
      songCount: 1,
      palette: ["#1e1b4b", "#312e81", "#0f172a"],
    };
    const track: Track = {
      id: "trk-dr-1",
      title: "One More Time",
      artist: "Daft Punk",
      album: "Discovery",
      albumId: "alb-dr-1",
      durationSecs: 320,
      source: "navidrome",
      palette: ["#1e1b4b", "#312e81", "#0f172a"],
    };
    const artist: ArtistSummary = {
      id: "ar-dr-1",
      name: "Daft Punk",
      albumCount: 1,
    };
    useEmifyStore.setState({
      selectedArtist: artist,
      selectedArtistName: "Daft Punk",
      selectedArtistAlbums: [album],
      selectedArtistTopTracks: [track],
      albums: [album],
      tracks: [track],
      artists: [artist],
      loadingDetail: false,
    });
  });

  afterEach(() => {
    cleanup();
    clearDontRecommend();
  });

  it("hides Don't Recommend from top-level action bar, places it in '...' menu, and shows undo pill when blocked", () => {
    render(createElement(ArtistDetailView));

    // Must NOT have a top-level Don't Recommend button in the primary action bar
    expect(screen.queryByRole("button", { name: /Don't Recommend/i })).toBeNull();
    expect(screen.queryByTestId("artist-dont-recommend-pill")).toBeNull();

    // Open the '...' overflow menu
    const moreBtn = screen.getByRole("button", { name: /More artist options/i });
    fireEvent.click(moreBtn);

    const dontRecItem = screen.getByRole("menuitem", { name: /Don't Recommend Artist/i });
    expect(dontRecItem).toBeInTheDocument();

    // Click to block the artist
    fireEvent.click(dontRecItem);
    expect(isDontRecommendArtist("Daft Punk")).toBe(true);

    // Subtle undo pill appears in the header
    const pill = screen.getByTestId("artist-dont-recommend-pill");
    expect(pill).toHaveTextContent(/Hidden from Auto-DJ/i);

    // Reopen '...' menu -> label toggles to "Allow Recommendations"
    fireEvent.click(moreBtn);
    const allowItem = screen.getByRole("menuitem", { name: /Allow Recommendations/i });
    expect(allowItem).toBeInTheDocument();

    // Close menu and click undo pill -> re-enables recommendations and hides pill
    fireEvent.click(moreBtn);
    fireEvent.click(pill);
    expect(isDontRecommendArtist("Daft Punk")).toBe(false);
    expect(screen.queryByTestId("artist-dont-recommend-pill")).toBeNull();
  });
});
