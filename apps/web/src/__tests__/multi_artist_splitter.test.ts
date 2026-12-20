import { describe, expect, it } from "vitest";
import {
  detectCombinedMultiArtists,
  isCompoundBandName,
  resolveTrackArtists,
  splitArtistString,
} from "../lib/artistSplitter";
import type { Track } from "../types/music";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "t-1",
    title: "Smell of the Game",
    artist: "NAOKI, Arc System Works",
    album: "Guilty Gear Strive OST",
    durationSecs: 240,
    palette: ["#1e1b4b", "#312e81", "#4c1d95"],
    source: "navidrome",
    ...overrides,
  };
}

describe("Multi-Artist Splitter & Resolver", () => {
  it("splits comma, slash, pipe, semicolon, and feat. separators cleanly", () => {
    expect(splitArtistString("NAOKI, Arc System Works")).toEqual([
      "NAOKI",
      "Arc System Works",
    ]);
    expect(splitArtistString("Daft Punk / Pharrell Williams | Nile Rodgers")).toEqual([
      "Daft Punk",
      "Pharrell Williams",
      "Nile Rodgers",
    ]);
    expect(splitArtistString("Skrillex feat. Fred again.. ; Flowdan")).toEqual([
      "Skrillex",
      "Fred again..",
      "Flowdan",
    ]);
    expect(splitArtistString("Mori Calliope × Kobo Kanaeru")).toEqual([
      "Mori Calliope",
      "Kobo Kanaeru",
    ]);
  });

  it("protects compound band names in the allowlist", () => {
    expect(isCompoundBandName("Tyler, The Creator")).toBe(true);
    expect(isCompoundBandName("AC/DC")).toBe(true);
    expect(isCompoundBandName("Earth, Wind & Fire")).toBe(true);

    expect(splitArtistString("Tyler, The Creator")).toEqual(["Tyler, The Creator"]);
    expect(splitArtistString("AC/DC")).toEqual(["AC/DC"]);
    expect(splitArtistString("Earth, Wind & Fire")).toEqual(["Earth, Wind & Fire"]);

    // Compound band inside a collaboration string stays intact
    expect(splitArtistString("Tyler, The Creator feat. Kali Uchis")).toEqual([
      "Tyler, The Creator",
      "Kali Uchis",
    ]);
  });

  it("prefers structured OpenSubsonic track.artists over raw string parsing", () => {
    const track = makeTrack({
      artist: "NAOKI, Arc System Works",
    });
    (track as Track & { artists?: Array<{ id?: string; name: string }> }).artists = [
      { id: "ar-naoki", name: "NAOKI" },
      { id: "ar-asw", name: "Arc System Works" },
    ];
    expect(resolveTrackArtists(track)).toEqual([
      { id: "ar-naoki", name: "NAOKI" },
      { id: "ar-asw", name: "Arc System Works" },
    ]);
  });

  it("falls back to OpenSubsonic contributors when structured artists has only a combined entry", () => {
    const track = makeTrack({
      artist: "NAOKI / Arc System Works",
    });
    (
      track as Track & {
        artists?: Array<{ id?: string; name: string }>;
        contributors?: Array<{ role?: string; artist?: { id?: string; name: string } }>;
      }
    ).artists = [{ id: "ar-combined", name: "NAOKI / Arc System Works" }];
    (
      track as Track & {
        contributors?: Array<{ role?: string; artist?: { id?: string; name: string } }>;
      }
    ).contributors = [
      { role: "performer", artist: { id: "ar-naoki", name: "NAOKI" } },
      { role: "artist", artist: { id: "ar-asw", name: "Arc System Works" } },
    ];
    expect(resolveTrackArtists(track)).toEqual([
      { id: "ar-naoki", name: "NAOKI" },
      { id: "ar-asw", name: "Arc System Works" },
    ]);
  });

  it("detects combined multi-artist entries for Tag Studio bulk repair while ignoring allowlisted bands", () => {
    const tracks = [
      makeTrack({ id: "t1", artist: "NAOKI, Arc System Works" }),
      makeTrack({ id: "t2", artist: "NAOKI, Arc System Works" }),
      makeTrack({ id: "t3", artist: "Tyler, The Creator" }),
      makeTrack({ id: "t4", artist: "Daft Punk / Julian Casablancas" }),
    ];

    const groups = detectCombinedMultiArtists(tracks);
    expect(groups.length).toBe(2);
    expect(groups[0].rawArtist).toBe("NAOKI, Arc System Works");
    expect(groups[0].trackIds.length).toBe(2);
    expect(groups[0].proposedArtists).toEqual(["NAOKI", "Arc System Works"]);
    expect(groups[1].rawArtist).toBe("Daft Punk / Julian Casablancas");
  });
});
