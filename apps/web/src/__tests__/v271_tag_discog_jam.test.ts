import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  acoustIdLookupRemote,
  extractEditionLabel,
  fetchTagJournalRemote,
  formatAlbumCodecBadge,
  groupAlbumEditions,
  rollbackTagJournalRemote,
  stripEditionSuffix,
  writeTrackTagsRemote,
} from "../lib/libraryTools";
import { classifyArtistDiscography } from "../views/ArtistDetailView";
import { AlbumDetailView } from "../views/AlbumDetailView";
import {
  computeBeatPulseScale,
  computeVoteSkipThreshold,
  findActiveJamLyricIndex,
} from "../components/JamGuestView";
import { useEmifyStore } from "../store/useEmifyStore";
import { setActiveSubsonicClient } from "../store/clientContext";
import type { Album, JamSession, ServerConfig, Track } from "../types/music";

const mockServerConfig: ServerConfig = {
  navidromeUrl: "https://music.example.test",
  companionUrl: "https://music.example.test",
  username: "alice",
  password: "secret",
  demoMode: false,
};

function makeAlbum(overrides: Partial<Album> & { id: string; name: string; artist: string }): Album {
  return {
    songCount: 10,
    palette: ["#1f2937", "#111827", "#030712"],
    ...overrides,
  };
}

function makeTrack(overrides: Partial<Track> & { id: string; title: string; artist: string; album: string }): Track {
  return {
    durationSecs: 210,
    source: "navidrome",
    palette: ["#1f2937", "#111827", "#030712"],
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("v2.7.1 Wave 3 — Upgrade #10: Tag Studio Journal & Dry-Run Diff", () => {
  it("sends dryRun: true to write-tags and returns before/after diffs without mutating disk", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          updated: 0,
          skipped: 0,
          errors: [],
          scanTriggered: false,
          dryRun: true,
          diffs: [
            {
              filePath: "Daft Punk/Discovery/01.flac",
              before: { album: "Discovery (Split)", year: 2000 },
              after: { album: "Discovery", year: 2001 },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const res = await writeTrackTagsRemote(
      mockServerConfig,
      [{ path: "Daft Punk/Discovery/01.flac", album: "Discovery", year: 2001 }],
      { dryRun: true }
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(body.dryRun).toBe(true);
    expect(body.skipScan).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(res.updated).toBe(0);
    expect(res.diffs).toHaveLength(1);
    expect(res.diffs?.[0].before.album).toBe("Discovery (Split)");
    expect(res.diffs?.[0].after.album).toBe("Discovery");
  });

  it("lists tag journal batches and executes 1-click rollback", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            batches: [
              {
                id: "b-1",
                operation: "write_tags",
                summary: "Picard match 'Discovery'",
                trackCount: 14,
                createdAt: 1700000000000,
              },
            ],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            batchId: "b-1",
            restored: 14,
            movedBack: 0,
            errors: [],
            scanTriggered: true,
          }),
          { status: 200 }
        )
      );

    const batches = await fetchTagJournalRemote(mockServerConfig);
    expect(batches).toHaveLength(1);
    expect(batches[0].id).toBe("b-1");

    const rb = await rollbackTagJournalRemote(mockServerConfig, "b-1");
    expect(rb.restored).toBe(14);
    expect(rb.scanTriggered).toBe(true);
    expect(String(fetchSpy.mock.calls[1][0])).toContain("/api/v1/library/tag-journal/b-1/rollback");
  });

  it("coheres >50-track chunked write-tags requests under 1 unified batchId for atomic Undo", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          updated: body.tracks.length,
          skipped: 0,
          errors: [],
          batchId: body.batchId,
          scanTriggered: !body.skipScan,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const items = Array.from({ length: 120 }, (_, idx) => ({
      path: `Various/Comp/track_${idx + 1}.flac`,
      albumArtist: "Various Artists",
      compilation: true,
    }));

    const res = await writeTrackTagsRemote(mockServerConfig, items, {
      summary: "Split multi-artist tags (120 tracks)",
    });

    expect(fetchSpy).toHaveBeenCalledTimes(3); // 50 + 50 + 20
    const payloads = fetchSpy.mock.calls.map((c) => JSON.parse(String(c[1]?.body)));
    expect(payloads[0].batchId).toBeTruthy();
    expect(payloads[1].batchId).toBe(payloads[0].batchId);
    expect(payloads[2].batchId).toBe(payloads[0].batchId);
    expect(payloads[0].skipScan).toBe(true);
    expect(payloads[1].skipScan).toBe(true);
    expect(payloads[2].skipScan).toBe(false);
    expect(res.updated).toBe(120);
    expect(res.batchId).toBe(payloads[0].batchId);
  });
});

describe("v2.7.1 Wave 3 — Upgrade #11: Structured Artist Discography & Appears On", () => {
  it("classifies Albums, EPs & Singles, Live & Soundtracks, and Guest Appears On releases", () => {
    const primaryAlbums: Album[] = [
      makeAlbum({ id: "a-lp", name: "Discovery", artist: "Daft Punk", year: 2001, songCount: 14 }),
      makeAlbum({ id: "a-ep", name: "One More Time - Single", artist: "Daft Punk", year: 2000, songCount: 2 }),
      makeAlbum({ id: "a-live", name: "Alive 2007 (Live)", artist: "Daft Punk", year: 2007, songCount: 12 }),
      makeAlbum({ id: "a-ost", name: "TRON: Legacy (Original Motion Picture Soundtrack)", artist: "Daft Punk", year: 2010, songCount: 22 }),
    ];
    const guestAlbum = makeAlbum({
      id: "a-guest",
      name: "Starboy",
      artist: "The Weeknd",
      year: 2016,
      songCount: 18,
    });
    const allTracks: Track[] = [
      makeTrack({
        id: "t-guest-1",
        title: "Starboy",
        artist: "The Weeknd feat. Daft Punk",
        album: "Starboy",
        albumId: "a-guest",
        albumArtist: "The Weeknd",
        artists: [
          { id: "art-wknd", name: "The Weeknd" },
          { id: "art-dp", name: "Daft Punk" },
        ],
      }),
    ];

    const discog = classifyArtistDiscography(
      "Daft Punk",
      primaryAlbums,
      [...primaryAlbums, guestAlbum],
      allTracks
    );

    expect(discog.albums.map((a) => a.id)).toEqual(["a-lp"]);
    expect(discog.epsAndSingles.map((a) => a.id)).toEqual(["a-ep"]);
    expect(discog.liveAndSoundtracks.map((a) => a.id)).toEqual(["a-ost", "a-live"]);
    expect(discog.appearsOn.map((a) => a.id)).toEqual(["a-guest"]);
    expect(discog.all).toHaveLength(5);
  });

  it("classifies 8,500+ track libraries comfortably under 150ms via memoized artist matching", () => {
    const artistAlbums = [
      makeAlbum({ id: "dp-1", name: "Homework", artist: "Daft Punk", year: 1997, songCount: 16 }),
      makeAlbum({ id: "dp-2", name: "Discovery", artist: "Daft Punk", year: 2001, songCount: 14 }),
    ];
    const allAlbums: Album[] = [...artistAlbums];
    const allTracks: Track[] = [];
    for (let i = 0; i < 8500; i++) {
      const albId = `other-alb-${i % 400}`;
      if (i < 400) {
        allAlbums.push(
          makeAlbum({
            id: albId,
            name: `Collection ${i}`,
            artist: `Artist ${i % 120}`,
            year: 2000 + (i % 25),
            songCount: 20,
          })
        );
      }
      allTracks.push(
        makeTrack({
          id: `tr-${i}`,
          title: `Song ${i}`,
          artist: i === 4200 ? "Pharrell Williams feat. Daft Punk" : `Artist ${i % 120} & Guest ${i % 30}`,
          album: `Collection ${i % 400}`,
          albumId: albId,
          albumArtist: `Artist ${i % 120}`,
        })
      );
    }

    const t0 = performance.now();
    const res = classifyArtistDiscography("Daft Punk", artistAlbums, allAlbums, allTracks);
    const elapsedMs = performance.now() - t0;

    expect(res.albums).toHaveLength(2);
    expect(res.appearsOn).toHaveLength(1);
    expect(elapsedMs).toBeLessThan(150);
  });
});

describe("v2.7.1 Wave 3 — Upgrade #12: Album Edition & Codec Version Switcher", () => {
  it("strips edition suffixes, extracts labels, formats codec badges, and groups editions preferring highest quality", () => {
    expect(stripEditionSuffix("Random Access Memories (10th Anniversary Edition)")).toBe(
      "random access memories"
    );
    expect(stripEditionSuffix("Discovery [2024 Remaster]")).toBe("discovery");
    expect(extractEditionLabel("Discovery (2024 Remaster)")).toBe("2024 Remaster");
    expect(extractEditionLabel("Discovery")).toBe("Standard");

    const std = makeAlbum({ id: "alb-std", name: "Discovery", artist: "Daft Punk", year: 2001, songCount: 14 });
    const remaster = makeAlbum({
      id: "alb-rem",
      name: "Discovery (2024 Remaster)",
      artist: "Daft Punk",
      year: 2024,
      songCount: 14,
    });

    const tracksByAlbum = new Map<string, Track[]>([
      [
        "alb-std",
        [makeTrack({ id: "t1", title: "One More Time", artist: "Daft Punk", album: "Discovery", albumId: "alb-std", suffix: "opus", bitrateKbps: 160 })],
      ],
      [
        "alb-rem",
        [makeTrack({ id: "t2", title: "One More Time", artist: "Daft Punk", album: "Discovery (2024 Remaster)", albumId: "alb-rem", suffix: "flac", bitDepth: 24, sampleRateHz: 96000 })],
      ],
    ]);

    expect(formatAlbumCodecBadge(tracksByAlbum.get("alb-rem")!)).toBe("24-bit/96kHz FLAC");
    expect(formatAlbumCodecBadge(tracksByAlbum.get("alb-std")!)).toBe("160kbps OPUS");

    const grouped = groupAlbumEditions([std, remaster], tracksByAlbum);
    expect(grouped).toHaveLength(1);
    expect(grouped[0].primary.id).toBe("alb-rem");
    expect(grouped[0].editions).toHaveLength(2);
  });

  it("never merges distinct numbered volumes, parts, discs, or Roman numeral sequels", () => {
    const distinctPairs: Array<[string, string]> = [
      ["Greatest Hits, Vol. 1", "Greatest Hits, Vol. 2"],
      ["Greatest Hits (Vol. 1)", "Greatest Hits (Vol. 2)"],
      ["Greatest Hits (Deluxe, Vol. 1)", "Greatest Hits (Deluxe, Vol. 2)"],
      ["Dune: Part One", "Dune: Part Two"],
      ["Symphony Part I", "Symphony Part II"],
      ["Spring I", "Spring II"],
      ["The Wall (Disc 1)", "The Wall (Disc 2)"],
      ["The Wall (2011 Remaster, Disc 1)", "The Wall (2011 Remaster, Disc 2)"],
      ["Anthology [CD 1]", "Anthology [CD 2]"],
    ];

    for (const [left, right] of distinctPairs) {
      expect(stripEditionSuffix(left)).not.toBe(stripEditionSuffix(right));
      const grouped = groupAlbumEditions([
        makeAlbum({ id: `l-${left}`, name: left, artist: "Test Artist" }),
        makeAlbum({ id: `r-${right}`, name: right, artist: "Test Artist" }),
      ]);
      expect(grouped).toHaveLength(2);
    }

    // Same volume in Standard vs Deluxe Edition SHOULD still group together
    expect(stripEditionSuffix("Greatest Hits, Vol. 1")).toBe(
      stripEditionSuffix("Greatest Hits, Vol. 1 (Deluxe Edition)")
    );
  });

  it("clicking an Edition pill in AlbumDetailView immediately switches the active album & tracks in store", () => {
    setActiveSubsonicClient(null);
    const std = makeAlbum({
      id: "ed-std",
      name: "Discovery",
      artist: "Daft Punk",
      year: 2001,
      songCount: 1,
    });
    const deluxe = makeAlbum({
      id: "ed-deluxe",
      name: "Discovery (Deluxe Edition)",
      artist: "Daft Punk",
      year: 2021,
      songCount: 2,
    });
    const tStd = makeTrack({
      id: "t-std-1",
      title: "One More Time",
      artist: "Daft Punk",
      album: "Discovery",
      albumId: "ed-std",
      trackNumber: 1,
      suffix: "opus",
      bitrateKbps: 160,
    });
    const tDel1 = makeTrack({
      id: "t-del-1",
      title: "One More Time (24-Bit)",
      artist: "Daft Punk",
      album: "Discovery (Deluxe Edition)",
      albumId: "ed-deluxe",
      trackNumber: 1,
      suffix: "flac",
      bitDepth: 24,
      sampleRateHz: 96000,
    });
    const tDel2 = makeTrack({
      id: "t-del-2",
      title: "Aerodynamic (Bonus Remix)",
      artist: "Daft Punk",
      album: "Discovery (Deluxe Edition)",
      albumId: "ed-deluxe",
      trackNumber: 2,
      suffix: "flac",
      bitDepth: 24,
      sampleRateHz: 96000,
    });

    useEmifyStore.setState({
      sessionStatus: "authenticated",
      activeTab: "album_detail",
      serverConfig: { ...mockServerConfig, demoMode: true },
      albums: [std, deluxe],
      selectedArtistAlbums: [],
      tracks: [tStd, tDel1, tDel2],
      selectedAlbum: std,
      selectedAlbumTracks: [tStd],
    });

    render(createElement(AlbumDetailView));
    fireEvent.click(screen.getByTestId("album-editions-switcher"));
    const deluxePill = screen.getByTestId("album-edition-pill-ed-deluxe");
    expect(deluxePill).toHaveTextContent(/Deluxe Edition/i);

    fireEvent.click(deluxePill);

    expect(useEmifyStore.getState().selectedAlbum?.id).toBe("ed-deluxe");
    expect(useEmifyStore.getState().selectedAlbumTracks.map((t) => t.id)).toEqual([
      "t-del-1",
      "t-del-2",
    ]);
  });
});

describe("v2.7.1 Wave 3 — Upgrade #13: AcoustID Audio Fingerprinting", () => {
  it("gracefully handles fpcalc unavailability and parses ranked AcoustID candidates", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            acoustidAvailable: false,
            candidates: [],
            message: "fpcalc (libchromaprint-tools) is not installed on the companion server",
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            acoustidAvailable: true,
            durationSec: 298,
            candidates: [
              {
                score: 0.96,
                recordingId: "rec-1",
                title: "Digital Love",
                artist: "Daft Punk",
                album: "Discovery",
                year: 2001,
              },
            ],
          }),
          { status: 200 }
        )
      );

    const unavail = await acoustIdLookupRemote(mockServerConfig, "unknown/track.flac");
    expect(unavail.acoustidAvailable).toBe(false);
    expect(unavail.candidates).toHaveLength(0);

    const found = await acoustIdLookupRemote(mockServerConfig, "unknown/track.flac");
    expect(found.acoustidAvailable).toBe(true);
    expect(found.candidates[0].title).toBe("Digital Love");
    expect(found.candidates[0].score).toBeGreaterThan(0.9);
  });

  it("supports trackId + metadata fallback payload when browser OpenSubsonic track omits full path", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          acoustidAvailable: true,
          resolvedPath: "Daft Punk/Discovery/03 - Digital Love.flac",
          durationSec: 298,
          candidates: [
            {
              score: 0.98,
              recordingId: "rec-dl",
              title: "Digital Love",
              artist: "Daft Punk",
              album: "Discovery",
              year: 2001,
            },
          ],
        }),
        { status: 200 }
      )
    );

    const res = await acoustIdLookupRemote(mockServerConfig, {
      trackId: "subsonic-track-99",
      artist: "Daft Punk",
      album: "Discovery",
      title: "Digital Love",
      durationSec: 298,
    });

    const sentBody = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(sentBody).toMatchObject({
      trackId: "subsonic-track-99",
      artist: "Daft Punk",
      album: "Discovery",
      title: "Digital Love",
      durationSec: 298,
    });
    expect(res.resolvedPath).toBe("Daft Punk/Discovery/03 - Digital Love.flac");
  });
});

describe("v2.7.1 Wave 3 — Upgrade #21: Jam Guest Lyrics, Beat Reactions & 50% Vote-to-Skip", () => {
  it("computes 50% vote-skip threshold, synced lyric index, and beat-pulse scale", () => {
    expect(computeVoteSkipThreshold(1)).toBe(1);
    expect(computeVoteSkipThreshold(2)).toBe(1);
    expect(computeVoteSkipThreshold(3)).toBe(2);
    expect(computeVoteSkipThreshold(4)).toBe(2);
    expect(computeVoteSkipThreshold(5)).toBe(3);

    const lines = [
      { timeMs: 5000, text: "Line 1" },
      { timeMs: 12000, text: "Line 2" },
      { timeMs: 20000, text: "Line 3" },
    ];
    expect(findActiveJamLyricIndex(lines, 1000)).toBe(-1);
    expect(findActiveJamLyricIndex(lines, 5000)).toBe(0);
    expect(findActiveJamLyricIndex(lines, 15000)).toBe(1);
    expect(findActiveJamLyricIndex(lines, 25000)).toBe(2);

    const downbeatScale = computeBeatPulseScale(0, 120);
    const offbeatScale = computeBeatPulseScale(250, 120);
    expect(downbeatScale).toBeGreaterThan(1.2);
    expect(offbeatScale).toBe(1);
  });

  it("executes 50% Vote-to-Skip on the background host (while browsing HomeView) and resets votes on track change", () => {
    const t1 = makeTrack({
      id: "jam-t1",
      title: "Track One",
      artist: "Daft Punk",
      album: "Discovery",
    });
    const t2 = makeTrack({
      id: "jam-t2",
      title: "Track Two",
      artist: "Daft Punk",
      album: "Discovery",
    });

    const activeJam: JamSession = {
      roomCode: "EMIFY-SKIP",
      hostDeviceId: "host-dev",
      hostUser: "alice",
      partyRemoteOnly: false,
      queueLocked: false,
      permissions: {
        guestCanAdd: true,
        guestCanVote: true,
        guestCanReorder: false,
        guestCanControlPlayback: false,
      },
      participants: [
        { participantId: "host-1", displayName: "Alice", isGuest: false, isHost: true, joinedAt: 1 },
        { participantId: "guest-1", displayName: "Bob", isGuest: true, isHost: false, joinedAt: 2 },
      ],
      currentTrack: {
        trackId: "jam-t1",
        title: "Track One",
        artist: "Daft Punk",
        album: "Discovery",
        durationSec: 210,
      },
      queue: [],
      positionMs: 12_000,
      isPlaying: true,
      anchorServerTsMs: Date.now(),
      skipVoterIds: ["guest-1"],
    };

    // Host is browsing `home` (ConnectJamView is NOT mounted) with local album queue [t1, t2]
    useEmifyStore.setState({
      sessionStatus: "authenticated",
      activeTab: "home",
      localDeviceId: "host-dev",
      serverConfig: { ...mockServerConfig, demoMode: true },
      tracks: [t1, t2],
      currentTrack: t1,
      queue: [t1, t2],
      queueIndex: 0,
      isPlaying: true,
      jamRole: "host",
      jamRoomCode: "EMIFY-SKIP",
      jamSession: activeJam,
    });

    const nextTrackSpy = vi.spyOn(useEmifyStore.getState(), "nextTrack");

    // Companion broadcasts post-vote-skip JamStateSync (empty Jam queue -> currentTrack cleared)
    act(() => {
      useEmifyStore.getState().handleRealtimeMessage({
        type: "jam_state_sync",
        serverTsMs: Date.now(),
        session: {
          ...activeJam,
          currentTrack: undefined,
          isPlaying: false,
          positionMs: 0,
          skipVoterIds: [],
        },
      });
    });

    expect(nextTrackSpy).toHaveBeenCalled();
    expect(useEmifyStore.getState().currentTrack?.id).toBe("jam-t2");
    expect(useEmifyStore.getState().jamSession?.currentTrack?.trackId).toBe("jam-t2");
    expect(useEmifyStore.getState().jamSession?.skipVoterIds).toEqual([]);
  });

  it("falls back to guest HTTP POST /api/v1/jam/{code}/vote-skip without admin headers when guest WS is offline", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          roomCode: "EMIFY-GUEST",
          voteSkipEnabled: true,
          activeVoters: 0,
          threshold: 1,
          voted: false,
          skipped: true,
          skipVoterIds: [],
          currentTrackId: "jam-t2",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    useEmifyStore.setState({
      sessionStatus: "guest_jam",
      guestJamCode: "EMIFY-GUEST",
      guestJamToken: "guest-invite-tok",
      jamRole: "guest",
      jamRoomCode: "EMIFY-GUEST",
      jamParticipantId: "guest-p1",
      jamParticipantToken: "guest-part-tok-123",
      serverConfig: {
        navidromeUrl: "",
        companionUrl: "https://music.example.test",
        username: "",
        password: "",
        demoMode: false,
      },
      jamSession: {
        roomCode: "EMIFY-GUEST",
        hostDeviceId: "host-dev",
        hostUser: "alice",
        partyRemoteOnly: false,
        queueLocked: false,
        permissions: {
          guestCanAdd: true,
          guestCanVote: true,
          guestCanReorder: false,
          guestCanControlPlayback: false,
        },
        participants: [
          { participantId: "host-1", displayName: "Alice", isGuest: false, isHost: true, joinedAt: 1 },
          { participantId: "guest-p1", displayName: "Guest", isGuest: true, isHost: false, joinedAt: 2 },
        ],
        currentTrack: {
          trackId: "jam-t1",
          title: "Track One",
          artist: "Daft Punk",
          album: "Discovery",
          durationSec: 210,
        },
        queue: [],
        positionMs: 0,
        isPlaying: true,
        anchorServerTsMs: Date.now(),
        skipVoterIds: [],
      },
    });

    act(() => {
      useEmifyStore.getState().jamVoteSkip();
    });

    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain("/api/v1/jam/EMIFY-GUEST/vote-skip?token=guest-part-tok-123");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers["X-Jam-Token"]).toBe("guest-part-tok-123");
    expect(headers["X-Emify-User"]).toBeUndefined();
    await vi.waitFor(() => {
      expect(useEmifyStore.getState().jamSession?.skipVoterIds).toEqual([]);
    });
  });
});
