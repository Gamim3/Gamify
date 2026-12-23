import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";
import { SmartPlaylistBuilderModal } from "../components/SmartPlaylistBuilderModal";
import { UpNextQueueList } from "../components/UpNextQueueList";
import { inferCamelotKey } from "../lib/deepMixEngine";
import {
  buildCircadianDailyCut,
  generateDailyMixes,
  loadOrGenerateDailyMixes,
  resetDailyMixesCacheForTest,
} from "../lib/dailyMixEngine";
import { resetAllEnergyMemoryForTest } from "../lib/energyMemoryStore";
import {
  buildMagicEnhancedPlaylist,
  createLocalPlaylist,
  getLocalPlaylistsAccountKey,
  getPlaylistTransitionPref,
  PLAYLIST_PREFS_STORAGE_KEY,
  registerPlaylistPlaybackQueue,
  resolveEffectiveTransitionMode,
  setPlaylistTransitionPref,
} from "../lib/localPlaylists";
import {
  evaluateSmartPlaylist,
  exportToNavidromeNsp,
  loadLocalSmartPlaylists,
  migrateSmartPlaylistToRuleGroup,
  normalizeSmartPlaylistDefinition,
  parseTrackTimestampMs,
  SMART_PLAYLIST_STORAGE_KEY,
  type SmartPlaylistDefinition,
} from "../lib/smartPlaylist";
import {
  estimateTrackEnergy,
  getSessionFeedbackState,
  resetSessionFeedback,
} from "../lib/smartQueueEngine";
import {
  applyFlowLensesToQueue,
  explainFlowTrackReasons,
  getActiveFlowLenses,
  getPreLensQueueSnapshot,
  quickSteerAndRerankFlowTail,
  resetFlowLenses,
  resetFlowQuickSteer,
  setFlowSeedContext,
  toggleFlowLens,
} from "../lib/smartQueueFlowEngine";
import {
  clearLyricsSearchIndexForTest,
  filterTracks,
  findMatchingLyricSnippet,
  hydrateCachedLyricsIndex,
  parsePowerSearchQuery,
  registerLyricsForSearch,
} from "../lib/trackQuery";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";
import { HomeView } from "../views/HomeView";
import { PlaylistDetailView } from "../views/PlaylistDetailView";

function makeTrack(overrides: Partial<Track> & { id: string }): Track {
  return {
    title: `Track ${overrides.id}`,
    artist: `Artist ${overrides.id}`,
    album: `Album ${overrides.id}`,
    durationSecs: 210,
    palette: ["#111111", "#222222", "#333333"],
    source: "navidrome",
    plays: 3,
    ...overrides,
  };
}

beforeEach(() => {
  if (typeof localStorage !== "undefined") {
    localStorage.clear();
  }
  resetSessionFeedback();
  resetFlowQuickSteer();
  resetFlowLenses();
  setFlowSeedContext(null);
  clearLyricsSearchIndexForTest();
  resetDailyMixesCacheForTest();
  resetAllEnergyMemoryForTest();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Wave 2 Upgrade #5: Why This Track? Live Flow Breakdown & 1-Tap Quick Steer", () => {
  it("emits top 2-3 human-readable FlowScoreReason badges including Seed, Harmonic, Affinity & Unplayed Gem", () => {
    const prev = makeTrack({
      id: "prev",
      artist: "Yoasobi",
      genre: "J-Pop",
      bpm: 124,
      mood: "Energize",
    });
    const cand = makeTrack({
      id: "cand",
      artist: "Yoasobi",
      genre: "J-Pop",
      bpm: 125,
      mood: "Energize",
      plays: 0,
    });

    setFlowSeedContext({ kind: "artist", artistName: "Yoasobi" });
    const reasons = explainFlowTrackReasons(cand, {
      prevTrack: prev,
      originalSeed: prev,
      nowMs: new Date("2026-05-12T18:30:00").getTime(),
    });

    expect(reasons.length).toBeGreaterThanOrEqual(2);
    expect(reasons.length).toBeLessThanOrEqual(3);
    expect(reasons.some((r) => r.kind === "seed" && r.label.includes("Artist Seed +35"))).toBe(true);
    expect(reasons.some((r) => r.kind === "harmonic" || r.kind === "tempo" || r.kind === "unplayed")).toBe(true);
  });

  it("1-tap Quick Steer (+ More / - Less) re-ranks tail slots 4..27 while preserving Frozen Next-3 and zero skip strikes", () => {
    const nowPlaying = makeTrack({ id: "t0", artist: "A0", genre: "Electronic", bpm: 120, mood: "Focus" });
    const frozen1 = makeTrack({ id: "t1", artist: "A1", genre: "Electronic", bpm: 120 });
    const frozen2 = makeTrack({ id: "t2", artist: "A2", genre: "Electronic", bpm: 120 });
    const frozen3 = makeTrack({ id: "t3", artist: "A3", genre: "Electronic", bpm: 120 });

    const metalTrack = makeTrack({ id: "t4", artist: "A4", genre: "Metal", bpm: 165, mood: "Workout" });
    const ambient1 = makeTrack({ id: "t5", artist: "A5", genre: "Ambient", bpm: 84, mood: "Relax" });
    const ambient2 = makeTrack({ id: "t6", artist: "A6", genre: "Ambient", bpm: 86, mood: "Relax" });

    const queue = [nowPlaying, frozen1, frozen2, frozen3, metalTrack, ambient1, ambient2];

    const steeredMore = quickSteerAndRerankFlowTail(queue, 0, ambient1, "more");
    // Frozen next-3 untouched
    expect(steeredMore.slice(0, 4).map((t) => t.id)).toEqual(["t0", "t1", "t2", "t3"]);
    // Ambient track promoted ahead of metal in tail
    expect(steeredMore[4].genre).toBe("Ambient");

    // Soft "- Less of this vibe" applies zero skip strikes
    const steeredLess = quickSteerAndRerankFlowTail(queue, 0, metalTrack, "less");
    expect(steeredLess.slice(0, 4).map((t) => t.id)).toEqual(["t0", "t1", "t2", "t3"]);
    expect(getSessionFeedbackState().earlySkipCount).toBe(0);
  });

  it("keeps UpNextQueueList rows clean, opens full ContextMenu directly from '...' on desktop/mobile, and commits Quick Steer from ContextMenu", () => {
    const nowPlaying = makeTrack({ id: "sq0", artist: "A0", genre: "Ambient", bpm: 84, mood: "Relax" });
    const next1 = makeTrack({ id: "sq1", artist: "A1", genre: "Ambient", bpm: 85, mood: "Relax" });
    const metal = makeTrack({ id: "sq2", artist: "A2", genre: "Metal", bpm: 172, mood: "Workout" });
    const ambient = makeTrack({ id: "sq3", artist: "A3", genre: "Ambient", bpm: 86, mood: "Relax" });

    // Only 3 upcoming tracks (< 4): must lock Next-1 (sq1) and re-rank [sq2, sq3]
    const smallQueue = [nowPlaying, next1, metal, ambient];
    const steeredSmall = quickSteerAndRerankFlowTail(smallQueue, 0, ambient, "more");
    expect(steeredSmall.slice(0, 2).map((t) => t.id)).toEqual(["sq0", "sq1"]);
    expect(steeredSmall.slice(2).map((t) => t.id)).toEqual(["sq3", "sq2"]);

    // Render UpNextQueueList and verify compact 1-row header, clean rows, and direct ContextMenu handoff
    resetFlowQuickSteer();
    useEmifyStore.setState({
      queue: smallQueue,
      queueIndex: 0,
      currentTrack: nowPlaying,
      tracks: smallQueue,
    });

    const onOpenContextMenu = vi.fn();
    render(
      createElement(UpNextQueueList, {
        queue: smallQueue,
        activeIndex: 0,
        activeTrackId: "sq0",
        isPlaying: false,
        onPlayIndex: () => {},
        onReorder: () => {},
        onRemove: () => {},
        onOpenContextMenu,
      })
    );

    // Compact 1-row Auto-DJ header pills exist in a single flex-nowrap row
    const autoplayBtn = screen.getByTestId("always-on-autoplay-toggle");
    const discoveryBtn = screen.getByTestId("discovery-mode-toggle");
    const tuneBtn = screen.getByTestId("tune-autodj-toggle");
    expect(autoplayBtn.parentElement?.className).toContain("flex-nowrap");
    expect(discoveryBtn.parentElement?.parentElement).toBe(autoplayBtn.parentElement);
    expect(tuneBtn.parentElement).toBe(autoplayBtn.parentElement);

    // Queue rows are clean: no noisy per-row Flow reason pills or inline Steer popovers
    expect(screen.queryByTestId("flow-why-row-1")).toBeNull();
    expect(screen.queryByTestId("flow-why-toggle-3")).toBeNull();

    // Subtle ThumbsDown ("Less like this") appears BEFORE BPM & duration on upcoming rows (idx > activeIndex), not on active row 0
    expect(screen.queryByTestId("queue-row-steer-less-0")).toBeNull();
    expect(screen.queryByTestId("queue-row-steer-more-3")).toBeNull();
    const row3LessBtn = screen.getByTestId("queue-row-steer-less-3");
    expect(row3LessBtn).toHaveAttribute("aria-label", "Less like this");
    expect(row3LessBtn).toHaveAttribute("title", "Less like this");
    expect(row3LessBtn).toHaveAttribute("data-row-steer", "true");

    // Verify flush column order & fixed widths across row 0 and upcoming row 3: [ThumbsDown] -> [BPM sm:w-[62px]] -> [Duration w-9] -> [More]
    const row0Bpm = screen.getByTestId("queue-row-bpm-slot-0");
    const row0Dur = screen.getByTestId("queue-row-duration-0");
    const row3Bpm = screen.getByTestId("queue-row-bpm-slot-3");
    const row3Dur = screen.getByTestId("queue-row-duration-3");
    expect(row0Bpm.className).toContain("sm:w-[62px]");
    expect(row3Bpm.className).toContain("sm:w-[62px]");
    expect(row0Dur.className).toContain("w-9");
    expect(row3Dur.className).toContain("w-9");
    expect(
      row3LessBtn.compareDocumentPosition(row3Bpm) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      row3Bpm.compareDocumentPosition(row3Dur) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    // Clicking ThumbsDown on row 3 softly steers with zero skip strikes
    fireEvent.click(row3LessBtn);
    expect(getSessionFeedbackState().earlySkipCount).toBe(0);

    // Clicking ThumbsDown on row 2 (metal) promotes ambient (sq3) ahead of metal (sq2) with zero skip strikes
    resetFlowQuickSteer();
    useEmifyStore.setState({
      queue: smallQueue,
      queueIndex: 0,
      currentTrack: nowPlaying,
      tracks: smallQueue,
    });
    fireEvent.click(screen.getByTestId("queue-row-steer-less-2"));
    expect(useEmifyStore.getState().queue.map((t) => t.id)).toEqual(["sq0", "sq1", "sq3", "sq2"]);
    expect(getSessionFeedbackState().earlySkipCount).toBe(0);

    // Reset queue back to original order before testing ContextMenu
    resetFlowQuickSteer();
    useEmifyStore.setState({
      queue: smallQueue,
      queueIndex: 0,
      currentTrack: nowPlaying,
      tracks: smallQueue,
    });

    // Clicking '...' on row 3 opens the full ContextMenu directly (no intermediate queue-row-menu)
    const moreBtns = screen.getAllByRole("button", { name: "Queue item actions" });
    fireEvent.click(moreBtns[3]);
    expect(screen.queryByTestId("queue-row-menu")).toBeNull();
    expect(onOpenContextMenu).toHaveBeenCalledTimes(1);
    expect(onOpenContextMenu.mock.calls[0][1].id).toBe("sq3");
    expect(onOpenContextMenu.mock.calls[0][2]).toBe(3);

    // ContextMenu without fromQueue (Library/Album/Artist/Playlist) MUST hide Quick Steer buttons
    const onClose = vi.fn();
    const nonQueueCtxState: ContextMenuState = {
      x: 120,
      y: 160,
      tracks: [ambient],
      contextList: smallQueue,
    };
    const { rerender } = render(createElement(ContextMenu, { state: nonQueueCtxState, onClose }));
    expect(screen.queryByTestId("context-menu-steer-more")).toBeNull();
    expect(screen.queryByTestId("context-menu-steer-less")).toBeNull();

    // ContextMenu with fromQueue: true shows Quick Steer and commits "More like this"
    const ctxState: ContextMenuState = {
      x: 120,
      y: 160,
      tracks: [ambient],
      contextList: smallQueue,
      queueIndex: 3,
      fromQueue: true,
    };
    rerender(createElement(ContextMenu, { state: ctxState, onClose }));
    const moreSteerBtn = screen.getByTestId("context-menu-steer-more");
    expect(screen.getByTestId("context-menu-steer-less")).toBeInTheDocument();
    fireEvent.click(moreSteerBtn);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useEmifyStore.getState().queue.map((t) => t.id)).toEqual(["sq0", "sq1", "sq3", "sq2"]);
    expect(getSessionFeedbackState().earlySkipCount).toBe(0);

    // Soft "Less like this" in ContextMenu also works with zero skip strikes
    rerender(
      createElement(ContextMenu, {
        state: { ...ctxState, tracks: [metal], queueIndex: 3, fromQueue: true },
        onClose,
      })
    );
    fireEvent.click(screen.getByTestId("context-menu-steer-less"));
    expect(getSessionFeedbackState().earlySkipCount).toBe(0);
  });
});

describe("Wave 2 Upgrade #6: Smart Playlists v2 (Recursive AND/OR, Relative Dates, MIR/Camelot/BitDepth)", () => {
  const nowMs = new Date("2026-06-15T12:00:00Z").getTime();
  const daysAgoIso = (days: number) => new Date(nowMs - days * 86_400_000).toISOString();

  const catalog: Track[] = [
    makeTrack({
      id: "s1",
      title: "Midnight Tokyo",
      artist: "Yoasobi",
      genre: "J-Pop",
      mood: "Late Night",
      bpm: 118,
      bitDepth: 24,
      language: "ja",
      starred: true,
      dateAdded: daysAgoIso(10),
      lastPlayed: daysAgoIso(2),
    }),
    makeTrack({
      id: "s2",
      title: "Gym Anthem",
      artist: "Daft Punk",
      genre: "Electronic",
      mood: "Workout",
      bpm: 136,
      bitDepth: 16,
      language: "en",
      starred: false,
      dateAdded: daysAgoIso(90),
      lastPlayed: daysAgoIso(45),
    }),
    makeTrack({
      id: "s3",
      title: "Acoustic Rain",
      artist: "Yorushika",
      genre: "Acoustic",
      mood: "Relax",
      bpm: 82,
      bitDepth: 24,
      language: "ja",
      starred: false,
      dateAdded: daysAgoIso(5),
      lastPlayed: daysAgoIso(60),
    }),
  ];

  it("migrates legacy v1 flat definitions seamlessly", () => {
    const v1: SmartPlaylistDefinition = {
      id: "legacy-1",
      name: "Legacy V1",
      match: "all",
      rules: [{ id: "r1", field: "bpm", operator: "gte", value: "120" }],
      sortBy: "bpm",
      sortDir: "desc",
      limit: 50,
      updatedAt: nowMs,
    };
    const migrated = migrateSmartPlaylistToRuleGroup(v1);
    expect(migrated.operator).toBe("AND");
    expect(migrated.rules).toHaveLength(1);
    expect(evaluateSmartPlaylist(v1, catalog, { nowMs }).map((t) => t.id)).toEqual(["s2"]);
  });

  it("evaluates nested AND/OR SmartRuleGroups with relative dates, bitDepth, language, mood, mirEnergy, and camelotKey", () => {
    const s1Key = inferCamelotKey(catalog[0]);
    const v2: SmartPlaylistDefinition = {
      id: "v2-nested",
      name: "Hi-Res Japanese Recent or Harmonic",
      match: "all",
      rules: [],
      rootGroup: {
        id: "root",
        operator: "AND",
        rules: [
          { id: "r-bits", field: "bitDepth", operator: "eq", value: "24" },
          { id: "r-lang", field: "language", operator: "eq", value: "ja" },
          { id: "r-added", field: "created", operator: "inLastDays", value: "30" },
        ],
        groups: [
          {
            id: "sub-or",
            operator: "OR",
            rules: [
              { id: "r-mood", field: "mood", operator: "contains", value: "relax" },
              { id: "r-key", field: "camelotKey", operator: "harmonic_compatible", value: s1Key },
            ],
            groups: [],
          },
        ],
      },
      sortBy: "title",
      sortDir: "asc",
      limit: 50,
      updatedAt: nowMs,
    };

    const res = evaluateSmartPlaylist(v2, catalog, { nowMs });
    expect(res.map((t) => t.id)).toEqual(["s3", "s1"]);

    // notInLastDays on lastPlayed filters out s1 (played 2 days ago) and keeps s3 (played 60 days ago)
    const stalePlayed: SmartPlaylistDefinition = {
      ...v2,
      id: "v2-stale",
      rootGroup: {
        id: "root-2",
        operator: "AND",
        rules: [
          { id: "r-not-recent", field: "lastPlayed", operator: "notInLastDays", value: "14" },
          { id: "r-energy", field: "mirEnergy", operator: "lte", value: "60" },
        ],
        groups: [],
      },
    };
    const staleRes = evaluateSmartPlaylist(stalePlayed, catalog, { nowMs });
    expect(staleRes.map((t) => t.id)).toEqual(["s3"]);

    // Export to Navidrome .nsp preserves nested all/any structure
    const nsp = JSON.parse(exportToNavidromeNsp(v2));
    expect(Array.isArray(nsp.all)).toBe(true);
    expect(nsp.all.some((entry: Record<string, unknown>) => Array.isArray(entry.any))).toBe(true);
  });

  it("handles legacy v1 localStorage + Companion SQLite JSON without data loss and parses epoch seconds vs milliseconds + ISO dates", () => {
    const nowSec = Math.floor(nowMs / 1000);
    // Epoch seconds (< 1e12) vs milliseconds vs numeric strings vs ISO
    expect(parseTrackTimestampMs(nowSec - 5 * 86_400)).toBe((nowSec - 5 * 86_400) * 1000);
    expect(parseTrackTimestampMs(String(nowSec - 5 * 86_400))).toBe((nowSec - 5 * 86_400) * 1000);
    expect(parseTrackTimestampMs(nowMs - 5 * 86_400_000)).toBe(nowMs - 5 * 86_400_000);
    expect(parseTrackTimestampMs(daysAgoIso(5))).toBe(nowMs - 5 * 86_400_000);

    const epochTracks: Track[] = [
      {
        ...makeTrack({ id: "ep-sec", title: "Epoch Seconds Track", bpm: 130, starred: true }),
        dateAdded: String(nowSec - 7 * 86_400),
        lastPlayed: String(nowSec - 3 * 86_400),
        ...({ starredAt: nowSec - 2 * 86_400 } as Record<string, unknown>),
      },
      {
        ...makeTrack({ id: "ep-old", title: "Old Epoch Track", bpm: 128, starred: false }),
        dateAdded: String(nowSec - 120 * 86_400),
        lastPlayed: String(nowSec - 90 * 86_400),
      },
    ];

    const dateDef: SmartPlaylistDefinition = {
      id: "sp-dates",
      name: "Epoch Date Rules",
      match: "all",
      rules: [],
      rootGroup: {
        id: "g-root",
        operator: "AND",
        rules: [
          { id: "r1", field: "created", operator: "inLastDays", value: "14" },
          { id: "r2", field: "lastPlayed", operator: "inLastDays", value: "7" },
          { id: "r3", field: "starredAt", operator: "inLastDays", value: "5" },
        ],
        groups: [],
      },
      sortBy: "title",
      sortDir: "asc",
      limit: 50,
      updatedAt: nowMs,
    };
    expect(evaluateSmartPlaylist(dateDef, epochTracks, { nowMs }).map((t) => t.id)).toEqual([
      "ep-sec",
    ]);

    const notRecentStarred: SmartPlaylistDefinition = {
      ...dateDef,
      id: "sp-not-recent",
      rootGroup: {
        id: "g-root-2",
        operator: "AND",
        rules: [{ id: "r4", field: "starredAt", operator: "notInLastDays", value: "5" }],
        groups: [],
      },
    };
    expect(
      evaluateSmartPlaylist(notRecentStarred, epochTracks, { nowMs }).map((t) => t.id)
    ).toEqual(["ep-old"]);

    // Legacy v1 definition from Companion SQLite (stringified definitionJson, numeric/boolean rule values, missing rule IDs, epoch-sec updatedAt)
    const companionRow = {
      id: "sql-v1",
      name: "Companion Legacy V1",
      definitionJson: JSON.stringify({
        match: "any",
        rules: [
          { field: "bpm", operator: "gte", value: 130 },
          { field: "starred", operator: "neq", value: true },
        ],
        sortBy: "bpm",
        sortDir: "desc",
        limit: 25,
      }),
      updatedAtMs: nowSec,
    };
    const normalized = normalizeSmartPlaylistDefinition(companionRow);
    expect(normalized).not.toBeNull();
    expect(normalized!.match).toBe("any");
    expect(normalized!.rules).toHaveLength(2);
    expect(normalized!.rules[0].value).toBe("130");
    expect(normalized!.rules[1].operator).toBe("neq");
    expect(normalized!.updatedAt).toBe(nowSec * 1000);

    localStorage.setItem(SMART_PLAYLIST_STORAGE_KEY, JSON.stringify([companionRow]));
    const loadedLocal = loadLocalSmartPlaylists();
    expect(loadedLocal).toHaveLength(1);
    expect(evaluateSmartPlaylist(loadedLocal[0], epochTracks, { nowMs }).map((t) => t.id)).toEqual([
      "ep-sec",
      "ep-old",
    ]);

    // Verify editing legacy v1 playlist in SmartPlaylistBuilderModal preserves rules & operators cleanly
    let savedDef: SmartPlaylistDefinition | null = null;
    useEmifyStore.setState({ tracks: epochTracks });
    render(
      createElement(SmartPlaylistBuilderModal, {
        open: true,
        initial: loadedLocal[0],
        onClose: () => {},
        onSave: (def: SmartPlaylistDefinition) => {
          savedDef = def;
        },
      })
    );
    fireEvent.click(screen.getByText("Save Smart Playlist"));
    expect(savedDef).not.toBeNull();
    expect(savedDef!.match).toBe("any");
    expect(savedDef!.rules).toHaveLength(2);
    expect(savedDef!.rules[1].operator).toBe("neq");
  });
});

describe("Wave 2 Upgrade #7: Power Search Filter Tokens & Cached Lyrics Search", () => {
  const nowMs = new Date("2026-06-15T12:00:00Z").getTime();
  const daysAgoIso = (days: number) => new Date(nowMs - days * 86_400_000).toISOString();

  const tracks: Track[] = [
    makeTrack({
      id: "p1",
      title: "Neon Highway",
      artist: "Kavinsky",
      genre: "Synthwave",
      bpm: 128,
      year: 2013,
      plays: 0,
      suffix: "flac",
      bitDepth: 24,
      language: "en",
      starred: true,
      dateAdded: daysAgoIso(10),
    }),
    makeTrack({
      id: "p2",
      title: "夜に駆ける",
      artist: "Yoasobi",
      genre: "J-Pop",
      bpm: 130,
      year: 2019,
      plays: 25,
      suffix: "flac",
      bitDepth: 24,
      language: "ja",
      starred: true,
      dateAdded: daysAgoIso(5),
    }),
    makeTrack({
      id: "p3",
      title: "Classic Rock Ballad",
      artist: "Queen",
      genre: "Rock",
      bpm: 95,
      year: 1995,
      plays: 40,
      suffix: "mp3",
      bitDepth: 16,
      language: "en",
      starred: false,
      dateAdded: daysAgoIso(120),
    }),
  ];

  it("parses and evaluates structured filter tokens (bpm, key, lang, plays, codec, bits, year, added, -artist, -genre)", () => {
    const parsed = parsePowerSearchQuery(
      'bpm:120..140 codec:flac bits:24 added:<30d -artist:"Kavinsky" lang:ja'
    );
    expect(parsed.hasTokens).toBe(true);
    expect(parsed.excludeArtists).toEqual(["kavinsky"]);

    const res1 = filterTracks(tracks, {
      query: 'bpm:120..140 codec:flac bits:24 added:<30d -artist:"Kavinsky" lang:ja',
      nowMs,
    });
    expect(res1.map((t) => t.id)).toEqual(["p2"]);

    const res2 = filterTracks(tracks, { query: "plays:0 starred:true -genre:rock", nowMs });
    expect(res2.map((t) => t.id)).toEqual(["p1"]);

    const res3 = filterTracks(tracks, { query: "year:1990..1999 plays:>10", nowMs });
    expect(res3.map((t) => t.id)).toEqual(["p3"]);

    const keyP1 = inferCamelotKey(tracks[0]);
    const resKey = filterTracks(tracks, { query: `key:${keyP1}`, nowMs });
    expect(resKey.some((t) => t.id === "p1")).toBe(true);
  });

  it("matches cached lyrics via lyrics:\"phrase\" in < 10 ms and returns highlighted snippet", () => {
    registerLyricsForSearch("yoasobi::夜に駆ける", [
      { text: "沈むように溶けてゆくように" },
      { text: "二人だけの空が広がる夜に" },
    ]);
    registerLyricsForSearch("p1", "Driving through the midnight rain under neon lights");

    const t0 = performance.now();
    const matched = filterTracks(tracks, { query: 'lyrics:"midnight rain"', nowMs });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(10);
    expect(matched.map((t) => t.id)).toEqual(["p1"]);
    expect(findMatchingLyricSnippet(tracks[0], "midnight rain")).toBe(
      "Driving through the midnight rain under neon lights"
    );

    const matchedJa = filterTracks(tracks, { query: 'lyrics:"広がる夜に"', nowMs });
    expect(matchedJa.map((t) => t.id)).toEqual(["p2"]);
    expect(findMatchingLyricSnippet(tracks[1], "広がる夜に")).toBe("二人だけの空が広がる夜に");
  });

  it("preserves real artist/song queries with colons or leading hyphens (Re:Zero, 25:00, hey, nothing, r-906, -1) and supports album: token", () => {
    const trickyCatalog: Track[] = [
      makeTrack({ id: "tk1", title: "Redo (Re:Zero OP)", artist: "Konomi Suzuki", album: "Re:Zero OST" }),
      makeTrack({ id: "tk2", title: "Nightcord at 25:00", artist: "25-ji", album: "Sekai Vol. 1" }),
      makeTrack({ id: "tk3", title: "Maine", artist: "hey, nothing", album: "Maine EP" }),
      makeTrack({ id: "tk4", title: "Panopticon", artist: "r-906", album: "In My Hands" }),
      makeTrack({ id: "tk5", title: "-1", artist: " Negative One ", album: "Subzero" }),
    ];

    for (const q of ["Re:Zero", "25:00", "hey, nothing", "r-906", "-1", "bpm:", "key:Zero"]) {
      const parsed = parsePowerSearchQuery(q);
      expect(parsed.hasTokens).toBe(false);
      expect(parsed.freeText).toBe(q.toLowerCase());
    }

    expect(filterTracks(trickyCatalog, { query: "Re:Zero", nowMs }).map((t) => t.id)).toEqual(["tk1"]);
    expect(filterTracks(trickyCatalog, { query: "25:00", nowMs }).map((t) => t.id)).toEqual(["tk2"]);
    expect(filterTracks(trickyCatalog, { query: "hey, nothing", nowMs }).map((t) => t.id)).toEqual(["tk3"]);
    expect(filterTracks(trickyCatalog, { query: "r-906", nowMs }).map((t) => t.id)).toEqual(["tk4"]);
    expect(filterTracks(trickyCatalog, { query: "-1", nowMs }).map((t) => t.id)).toEqual(["tk5"]);

    // Recognized album: token works cleanly alongside free text
    const albumParsed = parsePowerSearchQuery('album:"In My Hands" Panopticon');
    expect(albumParsed.hasTokens).toBe(true);
    expect(albumParsed.includeAlbums).toEqual(["in my hands"]);
    expect(
      filterTracks(trickyCatalog, { query: 'album:"In My Hands" Panopticon', nowMs }).map((t) => t.id)
    ).toEqual(["tk4"]);
  });

  it("hydrateCachedLyricsIndex handles missing, null, blocked, or SecurityError IndexedDB with zero unhandled rejections", async () => {
    const origDescriptor = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
    try {
      // 1. SecurityError getter (strict privacy / sandboxed iframe)
      clearLyricsSearchIndexForTest();
      Object.defineProperty(globalThis, "indexedDB", {
        configurable: true,
        get() {
          throw new DOMException("The operation is insecure.", "SecurityError");
        },
      });
      await expect(hydrateCachedLyricsIndex(true)).resolves.toBe(0);

      // 2. Blocked open request (`onblocked`)
      clearLyricsSearchIndexForTest();
      Object.defineProperty(globalThis, "indexedDB", {
        configurable: true,
        value: {
          open() {
            const req: Record<string, unknown> = {};
            setTimeout(() => {
              if (typeof req.onblocked === "function") (req.onblocked as () => void)();
            }, 0);
            return req;
          },
        },
      });
      await expect(hydrateCachedLyricsIndex(true)).resolves.toBe(0);
    } finally {
      if (origDescriptor) {
        Object.defineProperty(globalThis, "indexedDB", origDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).indexedDB;
      }
    }
  });
});

describe("Wave 2 Upgrade #8: Circadian Auto-Morphing Daily Cut", () => {
  const pool: Track[] = [
    makeTrack({ id: "c1", artist: "A1", genre: "Ambient", bpm: 78, mood: "Relax" }),
    makeTrack({ id: "c2", artist: "A2", genre: "Lo-Fi", bpm: 84, mood: "Late Night" }),
    makeTrack({ id: "c3", artist: "A3", genre: "J-Pop", bpm: 126, mood: "Energize" }),
    makeTrack({ id: "c4", artist: "A4", genre: "Electronic", bpm: 132, mood: "Workout" }),
    makeTrack({ id: "c5", artist: "A5", genre: "Indie", bpm: 108, mood: "Focus" }),
  ];

  it("morphs circadian window, descriptive title, and target energy across 4-hour buckets", () => {
    const lateNight = buildCircadianDailyCut(pool, {
      now: new Date(2026, 4, 12, 2, 15, 0), // Tuesday 02:15 (Late Night 00-04)
    });
    const evening = buildCircadianDailyCut(pool, {
      now: new Date(2026, 4, 12, 18, 30, 0), // Tuesday 18:30 (Evening 16-20)
    });

    expect(lateNight).not.toBeNull();
    expect(evening).not.toBeNull();
    expect(lateNight!.circadianBucket).toBe("late_night");
    expect(lateNight!.windowHours).toBe("00–04");
    expect(lateNight!.title).toContain("Tuesday Late Night");
    expect(evening!.circadianBucket).toBe("evening");
    expect(evening!.windowHours).toBe("16–20");
    expect(evening!.title).toContain("Tuesday Evening");
    expect(evening!.targetEnergy).toBeGreaterThan(lateNight!.targetEnergy);
    expect(lateNight!.nextRefreshAt).toBe(new Date(2026, 4, 12, 4, 0, 0).getTime());
  });

  it("handles 0-track empty library safely and cleans up circadian refresh timer on HomeView unmount", () => {
    expect(buildCircadianDailyCut([])).toBeNull();
    expect(generateDailyMixes([])).toEqual([]);
    expect(loadOrGenerateDailyMixes([])).toEqual([]);

    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
    useEmifyStore.setState({ tracks: [], albums: [], artists: [], genres: [] });
    const { unmount } = render(createElement(HomeView));
    unmount();
    expect(clearTimeoutSpy).toHaveBeenCalled();
  });
});

describe("Wave 2 Upgrade #9: Non-Destructive Queue Flow Lenses", () => {
  const nowPlaying = makeTrack({ id: "q0", artist: "Seed", bpm: 120, genre: "House", mood: "Focus" });
  const frozen1 = makeTrack({ id: "q1", artist: "Frozen", bpm: 121, genre: "House", mood: "Focus" });
  const q2 = makeTrack({ id: "q2", artist: "Alpha", bpm: 168, genre: "Metal", mood: "Workout" });
  const q3 = makeTrack({ id: "q3", artist: "Beta", bpm: 122, genre: "House", mood: "Focus" });
  const q4 = makeTrack({ id: "q4", artist: "Alpha", bpm: 119, genre: "House", mood: "Focus" });
  const q5 = makeTrack({ id: "q5", artist: "Beta", bpm: 123, genre: "House", mood: "Focus" });

  const baseQueue = [nowPlaying, frozen1, q2, q3, q4, q5];

  it("Vibe Freeze locks tail within ±5 BPM and ±12% MIR perceived energy of now playing", () => {
    const frozen = applyFlowLensesToQueue(
      baseQueue,
      0,
      { harmonic_reorder: false, vibe_freeze: true, twin_spin: false },
      { frozenBufferCount: 1 }
    );
    const refEnergy = estimateTrackEnergy(nowPlaying);
    const tail = frozen.slice(2);
    expect(tail.length).toBeGreaterThan(0);
    for (const t of tail) {
      expect(Math.abs((t.bpm ?? 120) - 120)).toBeLessThanOrEqual(5);
      expect(Math.abs(estimateTrackEnergy(t) - refEnergy)).toBeLessThanOrEqual(12);
    }
    expect(tail.some((t) => t.id === "q2")).toBe(false);
  });

  it("Twin Spin groups consecutive 2-track mini-sets per artist", () => {
    const twinned = applyFlowLensesToQueue(
      baseQueue,
      0,
      { harmonic_reorder: false, vibe_freeze: false, twin_spin: true },
      { frozenBufferCount: 1 }
    );
    const tailArtists = twinned.slice(2).map((t) => t.artist);
    expect(tailArtists).toEqual(["Alpha", "Alpha", "Beta", "Beta"]);
  });

  it("toggleFlowLens saves immutable preLensQueueSnapshot and restores exact original order when all lenses untoggled", () => {
    const r1 = toggleFlowLens("vibe_freeze", baseQueue, 0, { frozenBufferCount: 1 });
    expect(r1.restored).toBe(false);
    expect(getActiveFlowLenses().vibe_freeze).toBe(true);
    expect(getPreLensQueueSnapshot()?.map((t) => t.id)).toEqual(baseQueue.map((t) => t.id));
    expect(r1.queue.length).toBeLessThan(baseQueue.length);

    // Combine with Twin Spin
    const r2 = toggleFlowLens("twin_spin", r1.queue, r1.activeIndex, { frozenBufferCount: 1 });
    expect(r2.lenses.vibe_freeze).toBe(true);
    expect(r2.lenses.twin_spin).toBe(true);

    // Untoggle vibe_freeze, still has twin_spin
    const r3 = toggleFlowLens("vibe_freeze", r2.queue, r2.activeIndex, { frozenBufferCount: 1 });
    expect(r3.restored).toBe(false);
    expect(r3.queue).toHaveLength(baseQueue.length);

    // Untoggle last lens -> lossless exact restore!
    const r4 = toggleFlowLens("twin_spin", r3.queue, r3.activeIndex, { frozenBufferCount: 1 });
    expect(r4.restored).toBe(true);
    expect(getPreLensQueueSnapshot()).toBeNull();
    expect(r4.queue.map((t) => t.id)).toEqual(baseQueue.map((t) => t.id));
  });

  it("preserves played history, activeIndex, deletions, Play-Next insertions, and Infinite Queue appends on untoggle", () => {
    // Enable twin_spin + vibe_freeze: q2 (168 BPM Metal) is hidden by vibe_freeze,
    // and twin_spin orders remaining tail [q3(Beta), q5(Beta), q4(Alpha)] -> [q0, q1, q3, q5, q4]
    const r1 = toggleFlowLens("vibe_freeze", baseQueue, 0, { frozenBufferCount: 1 });
    const r2 = toggleFlowLens("twin_spin", r1.queue, r1.activeIndex, { frozenBufferCount: 1 });
    expect(r2.queue.map((t) => t.id)).toEqual(["q0", "q1", "q3", "q5", "q4"]);

    // (a) Advance playback by 2 tracks so q3 is currently playing (activeIndex = 2, history = [q0, q1, q3])
    // (b) User removes q5 from upcoming queue, and inserts a "Play Next" track pn1 at index 3
    // (c) Infinite Queue appends inf1 & inf2 at the end
    const playNextTrack = makeTrack({ id: "pn1", artist: "PlayNextArt", bpm: 122 });
    const inf1 = makeTrack({ id: "inf1", artist: "Auto1", bpm: 120 });
    const inf2 = makeTrack({ id: "inf2", artist: "Auto2", bpm: 121 });

    const mutatedLiveQueue = [
      r2.queue[0], // q0 (played)
      r2.queue[1], // q1 (played)
      r2.queue[2], // q3 (currently playing at activeIndex = 2!)
      playNextTrack, // pn1 (Play Next)
      r2.queue[4], // q4 (still unplayed; q5 was deleted by user!)
      inf1, // appended by Infinite Queue
      inf2, // appended by Infinite Queue
    ];

    // Untoggle vibe_freeze first, then untoggle twin_spin (all lenses off)
    const r3 = toggleFlowLens("vibe_freeze", mutatedLiveQueue, 2, { frozenBufferCount: 1 });
    const r4 = toggleFlowLens("twin_spin", r3.queue, r3.activeIndex, { frozenBufferCount: 1 });

    expect(r4.restored).toBe(true);
    // activeIndex stays 2 (q3 is still playing!)
    expect(r4.activeIndex).toBe(2);
    expect(r4.queue[r4.activeIndex].id).toBe("q3");
    // Played history [q0, q1, q3] is never resurrected in tail; deleted q5 is never resurrected;
    // Play Next pn1 stays right after q3; lens-hidden unplayed q2 + unplayed q4 restore in original order;
    // Infinite Queue [inf1, inf2] remain at the end!
    expect(r4.queue.map((t) => t.id)).toEqual([
      "q0",
      "q1",
      "q3",
      "pn1",
      "q2",
      "q4",
      "inf1",
      "inf2",
    ]);
  });
});

describe("Wave 2 Upgrade #20: Playlist Magic Enhance & Per-Playlist Transition Memory", () => {
  it("weaves 1 Flow v2 suggestion every 3 playlist tracks non-destructively and supports dismiss/swap", () => {
    const playlistTracks = [
      makeTrack({ id: "pl1", artist: "Artist A", genre: "Synthwave", bpm: 118 }),
      makeTrack({ id: "pl2", artist: "Artist B", genre: "Synthwave", bpm: 120 }),
      makeTrack({ id: "pl3", artist: "Artist C", genre: "Synthwave", bpm: 122 }),
      makeTrack({ id: "pl4", artist: "Artist D", genre: "Synthwave", bpm: 119 }),
      makeTrack({ id: "pl5", artist: "Artist E", genre: "Synthwave", bpm: 121 }),
      makeTrack({ id: "pl6", artist: "Artist F", genre: "Synthwave", bpm: 120 }),
    ];
    const catalog = [
      ...playlistTracks,
      makeTrack({ id: "sug1", artist: "Artist X", genre: "Synthwave", bpm: 120 }),
      makeTrack({ id: "sug2", artist: "Artist Y", genre: "Synthwave", bpm: 119 }),
      makeTrack({ id: "sug3", artist: "Artist Z", genre: "Synthwave", bpm: 121 }),
    ];

    const enhanced = buildMagicEnhancedPlaylist(playlistTracks, catalog, {
      everyN: 3,
      playlistId: "pl-test",
    });

    // 6 playlist tracks + 2 woven suggestions (after index 2 and index 5)
    expect(enhanced).toHaveLength(8);
    expect(enhanced[3].isMagicSuggestion).toBe(true);
    expect(enhanced[7].isMagicSuggestion).toBe(true);
    expect(enhanced.filter((e) => !e.isMagicSuggestion).map((e) => e.track.id)).toEqual(
      playlistTracks.map((t) => t.id)
    );

    // Dismissing first suggestion swaps in another candidate
    const firstSuggId = enhanced[3].track.id;
    const swapped = buildMagicEnhancedPlaylist(playlistTracks, catalog, {
      everyN: 3,
      playlistId: "pl-test",
      dismissedIds: new Set([firstSuggId]),
    });
    expect(swapped.some((e) => e.track.id === firstSuggId)).toBe(false);
    expect(swapped.filter((e) => e.isMagicSuggestion)).toHaveLength(2);
  });

  it("persists per-playlist transition memory in playlistPrefs_v1 and resolves effective mode", () => {
    expect(getPlaylistTransitionPref("pl-classical")).toBe("default");
    setPlaylistTransitionPref("pl-classical", "gapless");
    setPlaylistTransitionPref("pl-party", "flowmix");

    expect(getPlaylistTransitionPref("pl-classical")).toBe("gapless");
    expect(getPlaylistTransitionPref("pl-party")).toBe("flowmix");
    expect(localStorage.getItem(PLAYLIST_PREFS_STORAGE_KEY)).toContain("gapless");

    expect(resolveEffectiveTransitionMode("gapless", "auto_mix")).toBe("gapless");
    expect(resolveEffectiveTransitionMode("flowmix", "gapless")).toBe("auto_mix");
    expect(resolveEffectiveTransitionMode("default", "smart_crossfade")).toBe("smart_crossfade");
  });

  it("applies per-playlist transition mode during playlist playback and cleanly reverts to global transitionMode on Album/Library playback", () => {
    const plTrack1 = makeTrack({ id: "pl-c1", title: "Nocturne Op. 9", artist: "Chopin", album: "Nocturnes" });
    const plTrack2 = makeTrack({ id: "pl-c2", title: "Clair de Lune", artist: "Debussy", album: "Suite" });
    const albumTrack1 = makeTrack({ id: "alb-1", title: "Club Opener", artist: "Daft Punk", album: "Discovery" });
    const albumTrack2 = makeTrack({ id: "alb-2", title: "Aerodynamic", artist: "Daft Punk", album: "Discovery" });

    // Set user's global preference to "smart_crossfade"
    useEmifyStore.getState().setTransitionMode("smart_crossfade");
    expect(useEmifyStore.getState().transitionMode).toBe("smart_crossfade");
    expect(useEmifyStore.getState().userTransitionMode).toBe("smart_crossfade");
    expect(localStorage.getItem("gamify_transition_mode_v1")).toBe("smart_crossfade");

    // Create local playlist and set its per-playlist transition preference to "gapless"
    const accountKey = getLocalPlaylistsAccountKey(useEmifyStore.getState().serverConfig);
    const classicalPl = createLocalPlaylist(accountKey, "Classical Piano", {
      tracks: [plTrack1, plTrack2],
    });
    setPlaylistTransitionPref(classicalPl.id, "gapless");

    useEmifyStore.setState({
      activeTab: "playlist_detail",
      selectedPlaylistId: classicalPl.id,
      selectedPlaylistTracks: [plTrack1, plTrack2],
      tracks: [plTrack1, plTrack2, albumTrack1, albumTrack2],
    });

    // Render PlaylistDetailView and click Play
    render(createElement(PlaylistDetailView));
    fireEvent.click(screen.getByRole("button", { name: /^Play$/i }));

    // Effective transitionMode switches to "gapless", WITHOUT clobbering global userTransitionMode or localStorage!
    expect(useEmifyStore.getState().activeFlowPlaylistId).toBe(classicalPl.id);
    expect(useEmifyStore.getState().transitionMode).toBe("gapless");
    expect(useEmifyStore.getState().userTransitionMode).toBe("smart_crossfade");
    expect(localStorage.getItem("gamify_transition_mode_v1")).toBe("smart_crossfade");

    // Advancing tracks within the playlist keeps "gapless"
    useEmifyStore.getState().playTrack(plTrack2, useEmifyStore.getState().queue, 1);
    expect(useEmifyStore.getState().transitionMode).toBe("gapless");

    // Playing an Album/Library queue outside that playlist cleanly reverts to global "smart_crossfade"!
    const albumQueue = [albumTrack1, albumTrack2];
    useEmifyStore.getState().playTrack(albumTrack1, albumQueue, 0);
    expect(useEmifyStore.getState().activeFlowPlaylistId).toBeNull();
    expect(useEmifyStore.getState().transitionMode).toBe("smart_crossfade");
    expect(useEmifyStore.getState().userTransitionMode).toBe("smart_crossfade");

    // Tagged playlist playback from HomeView (even when activeTab === "home") also applies & reverts cleanly
    setPlaylistTransitionPref(classicalPl.id, "flowmix");
    useEmifyStore.setState({ activeTab: "home", selectedPlaylistId: null });
    const homePlQueue = [plTrack1, plTrack2];
    registerPlaylistPlaybackQueue(homePlQueue, classicalPl.id);
    useEmifyStore.getState().playTrack(plTrack1, homePlQueue, 0);
    expect(useEmifyStore.getState().transitionMode).toBe("auto_mix");

    useEmifyStore.getState().playTrack(albumTrack1, [albumTrack1, albumTrack2], 0);
    expect(useEmifyStore.getState().transitionMode).toBe("smart_crossfade");
  });
});
