import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QuickPicardModal } from "../components/QuickPicardModal";
import { AlbumContextMenu } from "../components/AlbumContextMenu";
import { ContextMenu } from "../components/ContextMenu";
import { AlbumDetailView } from "../views/AlbumDetailView";
import { ArtistDetailView } from "../views/ArtistDetailView";
import * as libraryTools from "../lib/libraryTools";
import { gamifyPluginRegistry } from "../lib/pluginRegistry";
import {
  PICARD_TAGGER_PLUGIN_ID,
  registerPicardTaggerPlugin,
} from "../plugins/picardTaggerPlugin";
import { setActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Album, ArtistSummary, ServerConfig, Track } from "../types/music";

const mockServerConfig: ServerConfig = {
  navidromeUrl: "https://music.example.test",
  companionUrl: "https://music.example.test",
  username: "alice",
  password: "secret",
  demoMode: false,
};

function makeAlbum(
  overrides: Partial<Album> & { id: string; name: string; artist: string }
): Album {
  return {
    songCount: 2,
    year: 2001,
    genre: "Electronic",
    palette: ["#1f2937", "#111827", "#030712"],
    ...overrides,
  };
}

function makeTrack(
  overrides: Partial<Track> & { id: string; title: string; artist: string; album: string }
): Track {
  return {
    durationSecs: 240,
    source: "navidrome",
    palette: ["#1f2937", "#111827", "#030712"],
    ...overrides,
  };
}

const mockResync = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
  registerPicardTaggerPlugin(gamifyPluginRegistry);
  gamifyPluginRegistry.setPluginEnabled(PICARD_TAGGER_PLUGIN_ID, true);
  setActiveSubsonicClient(null);
  mockResync.mockClear();
  useEmifyStore.setState({
    serverConfig: mockServerConfig,
    companionConnected: true,
    tracks: [],
    albums: [],
    artists: [],
    resyncLibrary: mockResync,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("v2.7.1 QuickPicardModal", () => {
  it("Album Mode: auto-runs Picard lookup, previews dry-run diff, splits multi-artist, and applies tags + high-res cover in 1 Undo batch", async () => {
    const album = makeAlbum({ id: "alb-1", name: "Discovery", artist: "Daft Punk" });
    const tracks: Track[] = [
      makeTrack({
        id: "t-1",
        title: "One More Time",
        artist: "Daft Punk, Romanthony",
        album: "Discovery",
        albumId: "alb-1",
        trackNumber: 1,
        path: "Daft Punk/Discovery/01.flac",
      }),
      makeTrack({
        id: "t-2",
        title: "Aerodynamic",
        artist: "Daft Punk",
        album: "Discovery",
        albumId: "alb-1",
        trackNumber: 2,
        path: "Daft Punk/Discovery/02.flac",
      }),
    ];

    const lookupSpy = vi.spyOn(libraryTools, "picardAlbumLookupRemote").mockResolvedValue([
      {
        id: "mb-rel-1",
        source: "musicbrainz",
        title: "Discovery",
        albumArtist: "Daft Punk",
        isCompilation: false,
        year: 2001,
        genre: "French House",
        coverUrl: "https://coverart.example/discovery-1200.jpg",
        score: 98,
        trackCount: 2,
        tracks: [
          { position: 1, title: "One More Time", artist: "Daft Punk" },
          { position: 2, title: "Aerodynamic", artist: "Daft Punk" },
        ],
      },
    ]);

    const writeSpy = vi.spyOn(libraryTools, "writeTrackTagsRemote").mockImplementation(
      async (_cfg, items, opts) => {
        if (opts?.dryRun) {
          return {
            updated: 0,
            skipped: 0,
            errors: [],
            dryRun: true,
            diffs: [
              {
                filePath: items[0].path,
                before: { genre: "Electronic" },
                after: { genre: "French House" },
              },
            ],
          };
        }
        return {
          updated: items.length,
          skipped: 0,
          errors: [],
          batchId: opts?.batchId ?? "qp-batch-1",
          scanTriggered: true,
        };
      }
    );

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ updated: 2 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    render(
      createElement(QuickPicardModal, {
        open: true,
        onClose: vi.fn(),
        mode: "album",
        album,
        tracks,
      })
    );

    await waitFor(() => {
      expect(lookupSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("quick-picard-candidate-mb-rel-1")).toBeTruthy();
    });

    // 1-click Dry-Run Preview
    fireEvent.click(screen.getByTestId("quick-picard-preview-diff-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("quick-picard-dry-run-diff")).toBeTruthy();
      expect(screen.getByText("French House")).toBeTruthy();
    });

    // 1-click Split Multi-Artist Credits detected on track 1
    fireEvent.click(screen.getByTestId("quick-picard-split-multi-btn"));
    await waitFor(() => {
      expect(writeSpy).toHaveBeenCalledWith(
        mockServerConfig,
        expect.arrayContaining([
          expect.objectContaining({
            path: "Daft Punk/Discovery/01.flac",
            artist: "Daft Punk; Romanthony",
            artistsList: ["Daft Punk", "Romanthony"],
            clearArtistMbid: true,
          }),
        ]),
        expect.objectContaining({
          batchId: expect.stringMatching(/^qp-split-/),
        })
      );
    });

    // 1-click Apply Tags & Cover Art to Disk (unified batchId + embed-cover + resyncLibrary)
    fireEvent.click(screen.getByTestId("quick-picard-apply-album-btn"));
    await waitFor(() => {
      expect(writeSpy).toHaveBeenCalledWith(
        mockServerConfig,
        expect.arrayContaining([
          expect.objectContaining({
            path: "Daft Punk/Discovery/01.flac",
            album: "Discovery",
            albumArtist: "Daft Punk",
            genre: "French House",
            year: 2001,
          }),
        ]),
        expect.objectContaining({
          batchId: expect.stringMatching(/^qp-album-/),
          summary: expect.stringContaining("Discovery"),
        })
      );
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://music.example.test/api/v1/library/embed-cover",
        expect.objectContaining({ method: "POST" })
      );
      expect(mockResync).toHaveBeenCalled();
    });
  });

  it("Track Mode: runs AcoustID audio fingerprint, loads candidate into fields, previews diff, and writes to disk", async () => {
    const track = makeTrack({
      id: "t-fp-1",
      title: "Track 01 (Unknown)",
      artist: "Unknown",
      album: "Unknown",
      path: "Unsorted/01.flac",
      bpm: 120,
    });

    const acoustSpy = vi.spyOn(libraryTools, "acoustIdLookupRemote").mockResolvedValue({
      acoustidAvailable: true,
      resolvedPath: "Unsorted/01.flac",
      candidates: [
        {
          score: 0.96,
          recordingId: "rec-999",
          title: "Digital Love",
          artist: "Daft Punk",
          album: "Discovery",
          year: 2001,
        },
      ],
    });

    const writeSpy = vi.spyOn(libraryTools, "writeTrackTagsRemote").mockImplementation(
      async (_cfg, items, opts) => {
        if (opts?.dryRun) {
          return {
            updated: 0,
            skipped: 0,
            errors: [],
            dryRun: true,
            diffs: [
              {
                filePath: items[0].path,
                before: { title: "Track 01 (Unknown)", artist: "Unknown" },
                after: { title: items[0].title, artist: items[0].artist },
              },
            ],
          };
        }
        return {
          updated: 1,
          skipped: 0,
          errors: [],
          batchId: opts?.batchId ?? "qp-track-1",
        };
      }
    );

    render(
      createElement(QuickPicardModal, {
        open: true,
        onClose: vi.fn(),
        mode: "track",
        track,
        tracks: [track],
      })
    );

    // Click Identify via Audio Fingerprint
    fireEvent.click(screen.getByTestId("quick-picard-acoustid-btn"));
    await waitFor(() => {
      expect(acoustSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("quick-picard-acoustid-results")).toBeTruthy();
    });

    // Load AcoustID candidate into form fields
    fireEvent.click(screen.getByTestId("quick-picard-load-acoustid-rec-999"));
    expect((screen.getByLabelText("Track Title") as HTMLInputElement).value).toBe("Digital Love");
    expect((screen.getByLabelText("Track Artist") as HTMLInputElement).value).toBe("Daft Punk");

    // Preview Diff
    fireEvent.click(screen.getByTestId("quick-picard-preview-diff-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("quick-picard-dry-run-diff")).toBeTruthy();
    });

    // Write to Disk
    fireEvent.click(screen.getByTestId("quick-picard-write-track-btn"));
    await waitFor(() => {
      expect(writeSpy).toHaveBeenCalledWith(
        mockServerConfig,
        [
          expect.objectContaining({
            path: "Unsorted/01.flac",
            title: "Digital Love",
            artist: "Daft Punk",
            album: "Discovery",
            year: 2001,
            bpm: 120,
          }),
        ],
        expect.objectContaining({
          batchId: expect.stringMatching(/^qp-track-/),
        })
      );
      expect(mockResync).toHaveBeenCalled();
    });
  });

  it("Artist Mode: unifies duplicate artist variants, splits collabs, and opens Quick Picard Album Picker", async () => {
    const artist: ArtistSummary = { id: "ar-1", name: "half·alive", albumCount: 1 };
    const alb = makeAlbum({ id: "alb-ha", name: "Now, Not Yet", artist: "half·alive" });
    const tracks: Track[] = [
      makeTrack({
        id: "t-ha-1",
        title: "still feel.",
        artist: "half·alive",
        album: "Now, Not Yet",
        albumId: "alb-ha",
        path: "half-alive/01.flac",
      }),
      makeTrack({
        id: "t-ha-2",
        title: "RUNAWAY",
        artist: "half•alive",
        album: "Now, Not Yet",
        albumId: "alb-ha",
        path: "half-alive/02.flac",
      }),
      makeTrack({
        id: "t-ha-3",
        title: "Collab Song",
        artist: "half·alive, Samm Henshaw",
        album: "Now, Not Yet",
        albumId: "alb-ha",
        path: "half-alive/03.flac",
      }),
    ];

    useEmifyStore.setState({
      tracks,
      albums: [alb],
      artists: [artist],
    });

    const writeSpy = vi.spyOn(libraryTools, "writeTrackTagsRemote").mockResolvedValue({
      updated: 3,
      skipped: 0,
      errors: [],
      batchId: "qp-artist-1",
    });

    const lookupSpy = vi.spyOn(libraryTools, "picardAlbumLookupRemote").mockResolvedValue([]);

    render(
      createElement(QuickPicardModal, {
        open: true,
        onClose: vi.fn(),
        mode: "artist",
        artist,
        tracks,
      })
    );

    // Duplicate variants detected
    expect(screen.getByTestId("quick-picard-duplicate-variants")).toBeTruthy();

    // Unify Artist Name
    fireEvent.click(screen.getByTestId("quick-picard-unify-artist-btn"));
    await waitFor(() => {
      expect(writeSpy).toHaveBeenCalledWith(
        mockServerConfig,
        expect.arrayContaining([
          expect.objectContaining({
            path: "half-alive/02.flac",
            clearArtistMbid: true,
          }),
        ]),
        expect.objectContaining({
          batchId: expect.stringMatching(/^qp-artist-/),
        })
      );
    });

    // Split Multi-Artist Credits
    fireEvent.click(screen.getByTestId("quick-picard-artist-split-btn"));
    await waitFor(() => {
      expect(writeSpy).toHaveBeenCalledWith(
        mockServerConfig,
        expect.arrayContaining([
          expect.objectContaining({
            path: "half-alive/03.flac",
            artistsList: ["half·alive", "Samm Henshaw"],
          }),
        ]),
        expect.objectContaining({
          batchId: expect.stringMatching(/^qp-split-/),
        })
      );
    });

    // Quick Picard Album Picker switches into Album Mode in-place
    fireEvent.click(screen.getByTestId("quick-picard-artist-album-alb-ha"));
    await waitFor(() => {
      expect(screen.getByTestId("quick-picard-album-view")).toBeTruthy();
      expect(lookupSpy).toHaveBeenCalledTimes(1);
    });

    // Back to Artist Health
    fireEvent.click(screen.getByTestId("quick-picard-back-artist"));
    expect(screen.getByTestId("quick-picard-artist-view")).toBeTruthy();
  });

  it("wires 1-click entry points gated on picardPluginEnabled in AlbumDetailView, ArtistDetailView, AlbumContextMenu, and ContextMenu", () => {
    const album = makeAlbum({ id: "alb-gate", name: "Homework", artist: "Daft Punk" });
    const track = makeTrack({
      id: "t-gate",
      title: "Around the World",
      artist: "Daft Punk",
      album: "Homework",
      albumId: "alb-gate",
      path: "Daft Punk/Homework/07.flac",
    });
    const artist: ArtistSummary = { id: "ar-dp", name: "Daft Punk", albumCount: 1 };

    useEmifyStore.setState({
      selectedAlbum: album,
      selectedAlbumTracks: [track],
      selectedArtist: artist,
      selectedArtistName: "Daft Punk",
      selectedArtistAlbums: [album],
      selectedArtistTopTracks: [track],
      albums: [album],
      tracks: [track],
      artists: [artist],
    });

    // Enabled -> all 4 entry points visible
    const { rerender } = render(
      createElement("div", null,
        createElement(AlbumDetailView),
        createElement(ArtistDetailView),
        createElement(AlbumContextMenu, {
          state: { x: 100, y: 100, album },
          onClose: vi.fn(),
        }),
        createElement(ContextMenu, {
          state: { x: 100, y: 100, tracks: [track] },
          onClose: vi.fn(),
        })
      )
    );

    expect(screen.getByTestId("album-quick-picard-btn")).toBeTruthy();
    expect(screen.getByTestId("artist-quick-picard-btn")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Album Tools/i }));
    expect(screen.getByTestId("album-ctx-quick-picard")).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: /More Tools/i }));
    expect(screen.getByTestId("track-ctx-quick-picard")).toBeTruthy();

    // Disable picard-tagger plugin -> all 4 entry points disappear
    gamifyPluginRegistry.setPluginEnabled(PICARD_TAGGER_PLUGIN_ID, false);
    rerender(
      createElement("div", null,
        createElement(AlbumDetailView),
        createElement(ArtistDetailView),
        createElement(AlbumContextMenu, {
          state: { x: 100, y: 100, album },
          onClose: vi.fn(),
        }),
        createElement(ContextMenu, {
          state: { x: 100, y: 100, tracks: [track] },
          onClose: vi.fn(),
        })
      )
    );

    expect(screen.queryByTestId("album-quick-picard-btn")).toBeNull();
    expect(screen.queryByTestId("artist-quick-picard-btn")).toBeNull();
    expect(screen.queryByTestId("album-ctx-quick-picard")).toBeNull();
    expect(screen.queryByTestId("track-ctx-quick-picard")).toBeNull();
  });

  it("renders nothing in Gamify Lite builds (IS_GAMIFY_LITE === true)", async () => {
    vi.resetModules();
    vi.doMock("../lib/appFlavor", () => ({
      APP_FLAVOR: "lite",
      IS_GAMIFY_LITE: true,
      APP_BRAND_NAME: "Gamify Lite",
      APP_VERSION: "1.0.0",
    }));
    const { QuickPicardModal: LiteQuickPicardModal } = await import(
      "../components/QuickPicardModal"
    );
    const { container } = render(
      createElement(LiteQuickPicardModal, {
        open: true,
        onClose: vi.fn(),
        mode: "album",
        album: makeAlbum({ id: "alb-lite", name: "Lite Album", artist: "Artist" }),
        tracks: [],
      })
    );
    expect(container.innerHTML).toBe("");
    expect(screen.queryByTestId("quick-picard-modal")).toBeNull();
    vi.doUnmock("../lib/appFlavor");
  });
});
