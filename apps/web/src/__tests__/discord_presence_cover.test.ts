import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPublicCoverArtCache,
  resolvePublicCoverArt,
} from "../lib/discordPresence";
import type { Track } from "../types/music";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "trk-1",
    title: "Midnight City",
    artist: "M83",
    album: "Hurry Up, We're Dreaming",
    durationSecs: 243,
    coverArtUrl: "https://local.navidrome.internal/rest/getCoverArt?id=123",
    palette: ["#1e1b4b", "#312e81", "#4c1d95"],
    source: "navidrome",
    ...overrides,
  };
}

function mockJsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as unknown as Response;
}

describe("resolvePublicCoverArt 3-stage fallback chain", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clearPublicCoverArtCache();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("stage (a): resolves 600x600 artwork from iTunes entity=song without hitting fallbacks", async () => {
    fetchMock.mockResolvedValueOnce(
      mockJsonResponse({
        results: [
          {
            artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/Music/100x100bb.jpg",
          },
        ],
      })
    );

    const url = await resolvePublicCoverArt(makeTrack());
    expect(url).toBe("https://is1-ssl.mzstatic.com/image/thumb/Music/600x600bb.jpg");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("https://itunes.apple.com/search?");
    expect(String(fetchMock.mock.calls[0][0])).toContain("entity=song");
  });

  it("stage (b): falls back to iTunes entity=album using artist+album when song search misses", async () => {
    fetchMock
      .mockResolvedValueOnce(mockJsonResponse({ results: [] }))
      .mockResolvedValueOnce(
        mockJsonResponse({
          results: [
            {
              artworkUrl100: "https://is2-ssl.mzstatic.com/image/thumb/Album/100x100bb.jpg",
            },
          ],
        })
      );

    const url = await resolvePublicCoverArt(
      makeTrack({
        artist: "Boards of Canada",
        album: "Music Has the Right to Children",
        title: "Roygbiv",
      })
    );

    expect(url).toBe("https://is2-ssl.mzstatic.com/image/thumb/Album/600x600bb.jpg");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain("entity=song");
    expect(String(fetchMock.mock.calls[1][0])).toContain("entity=album");
    expect(String(fetchMock.mock.calls[1][0])).toContain(
      encodeURIComponent("Boards of Canada Music Has the Right to Children")
    );
  });

  it("stage (c): falls back to MusicBrainz release search -> Cover Art Archive front-500 verified with HEAD", async () => {
    const mbid = "12345678-abcd-ef00-1122-334455667788";
    fetchMock
      // Stage (a) miss
      .mockResolvedValueOnce(mockJsonResponse({ results: [] }))
      // Stage (b) network failure
      .mockRejectedValueOnce(new Error("iTunes album timeout"))
      // Stage (c) MusicBrainz release search
      .mockResolvedValueOnce(
        mockJsonResponse({
          releases: [{ id: mbid }],
        })
      )
      // Stage (c) Cover Art Archive HEAD check
      .mockResolvedValueOnce({ ok: true, status: 200 } as unknown as Response);

    const url = await resolvePublicCoverArt(
      makeTrack({
        artist: "Nujabes",
        album: "Modal Soul",
        title: "Feather",
      })
    );

    expect(url).toBe(`https://coverartarchive.org/release/${mbid}/front-500`);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const mbCallUrl = String(fetchMock.mock.calls[2][0]);
    const mbCallInit = fetchMock.mock.calls[2][1] as RequestInit | undefined;
    expect(mbCallUrl).toContain("https://musicbrainz.org/ws/2/release/?query=");
    expect(mbCallUrl).toContain("fmt=json&limit=1");
    expect((mbCallInit?.headers as Record<string, string>)?.["User-Agent"]).toMatch(/Gamify\//);

    expect(String(fetchMock.mock.calls[3][0])).toBe(
      `https://coverartarchive.org/release/${mbid}/front-500`
    );
    expect((fetchMock.mock.calls[3][1] as RequestInit | undefined)?.method).toBe("HEAD");
  });

  it("returns null when Cover Art Archive HEAD verification fails (404)", async () => {
    const mbid = "99999999-aaaa-bbbb-cccc-dddddddddddd";
    fetchMock
      .mockResolvedValueOnce(mockJsonResponse({ results: [] }))
      .mockResolvedValueOnce(mockJsonResponse({ results: [] }))
      .mockResolvedValueOnce(mockJsonResponse({ releases: [{ id: mbid }] }))
      .mockResolvedValueOnce({ ok: false, status: 404 } as unknown as Response);

    const url = await resolvePublicCoverArt(
      makeTrack({
        artist: "Obscure Indie Band",
        album: "Unreleased Demo Tape",
        title: "Track 01",
      })
    );

    expect(url).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("caches resolved cover art per artist+album across different tracks on the same album", async () => {
    fetchMock.mockResolvedValueOnce(
      mockJsonResponse({
        results: [
          {
            artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/Cached/100x100bb.jpg",
          },
        ],
      })
    );

    const first = await resolvePublicCoverArt(
      makeTrack({ id: "t1", artist: "Daft Punk", album: "Discovery", title: "One More Time" })
    );
    const second = await resolvePublicCoverArt(
      makeTrack({ id: "t2", artist: "daft punk", album: "DISCOVERY", title: "Aerodynamic" })
    );

    expect(first).toBe("https://is1-ssl.mzstatic.com/image/thumb/Cached/600x600bb.jpg");
    expect(second).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("caches null misses so repeated lookups do not hammer public APIs", async () => {
    fetchMock
      .mockResolvedValueOnce(mockJsonResponse({ results: [] }))
      .mockResolvedValueOnce(mockJsonResponse({ results: [] }))
      .mockResolvedValueOnce(mockJsonResponse({ releases: [] }));

    const track = makeTrack({
      artist: "Unknown Home Recording",
      album: "Bedroom Jam",
      title: "Take 1",
    });

    const first = await resolvePublicCoverArt(track);
    const second = await resolvePublicCoverArt(track);

    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("deduplicates concurrent in-flight requests for the same artist+album", async () => {
    let resolveFetch!: (value: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((res) => {
          resolveFetch = res;
        })
    );

    const trackA = makeTrack({ id: "a", artist: "Radiohead", album: "In Rainbows", title: "15 Step" });
    const trackB = makeTrack({ id: "b", artist: "Radiohead", album: "In Rainbows", title: "Nude" });

    const p1 = resolvePublicCoverArt(trackA);
    const p2 = resolvePublicCoverArt(trackB);

    resolveFetch(
      mockJsonResponse({
        results: [
          {
            artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/InRainbows/100x100bb.jpg",
          },
        ],
      })
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe("https://is1-ssl.mzstatic.com/image/thumb/InRainbows/600x600bb.jpg");
    expect(r2).toBe(r1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns null without fetching when artist, album, and title are all blank", async () => {
    const url = await resolvePublicCoverArt(makeTrack({ artist: "  ", album: "", title: "" }));
    expect(url).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
