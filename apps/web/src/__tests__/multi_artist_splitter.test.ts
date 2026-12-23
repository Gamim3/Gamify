import { describe, expect, it, vi } from "vitest";
import {
  detectCombinedMultiArtists,
  isCompoundBandName,
  resolveTrackArtists,
  splitArtistString,
} from "../lib/artistSplitter";
import { SubsonicClient } from "../lib/subsonic";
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

    // Compound band inside a collaboration string stays intact (both Latin & CJK units)
    expect(splitArtistString("Tyler, The Creator feat. Kali Uchis")).toEqual([
      "Tyler, The Creator",
      "Kali Uchis",
    ]);
    expect(splitArtistString("hey, nothing")).toEqual(["hey, nothing"]);
    expect(splitArtistString("25時、ナイトコードで。; 初音ミク")).toEqual([
      "25時、ナイトコードで。",
      "初音ミク",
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

  it("maps OpenSubsonic song.artists & albumArtists in SubsonicClient and skips already-split semicolon tracks", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          "subsonic-response": {
            status: "ok",
            searchResult3: {
              song: [
                {
                  id: "rwby-1",
                  title: "Trust Love",
                  artist: "Jeff Williams; Casey Lee Williams",
                  displayArtist: "Jeff Williams; Casey Lee Williams",
                  artists: [
                    { id: "ar-jeff", name: "Jeff Williams" },
                    { id: "ar-casey", name: "Casey Lee Williams" },
                  ],
                  album: "RWBY, Vol. 7",
                  albumId: "alb-rwby7",
                  albumArtist: "Jeff Williams",
                  albumArtists: [{ id: "ar-jeff", name: "Jeff Williams" }],
                  duration: 230,
                  path: "Jeff Williams/2020 - Songs Part Seven/01 - Trust Love.opus",
                },
              ],
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    try {
      const client = new SubsonicClient({
        navidromeUrl: "http://navidrome.local",
        username: "tester",
        password: "secret",
      });
      const tracks = await client.getSongsPage(50, 0);
      expect(tracks).toHaveLength(1);
      expect(tracks[0].artists).toEqual([
        { id: "ar-jeff", name: "Jeff Williams" },
        { id: "ar-casey", name: "Casey Lee Williams" },
      ]);
      expect(tracks[0].albumArtists).toEqual([{ id: "ar-jeff", name: "Jeff Williams" }]);

      // Already-split track must NOT be flagged again by Multi-Artist Fixer
      const groups = detectCombinedMultiArtists(tracks, [
        { id: "ar-jeff", name: "Jeff Williams", albumCount: 5, roles: ["artist", "albumartist"] },
        { id: "ar-casey", name: "Casey Lee Williams", albumCount: 5, roles: ["artist"] },
        { id: "ar-comp", name: "Jeff Williams; Alex Abraham", albumCount: 0, roles: ["composer"] },
      ]);
      expect(groups).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
