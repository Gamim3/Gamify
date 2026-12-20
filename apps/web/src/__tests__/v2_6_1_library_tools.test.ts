import { beforeEach, describe, expect, it } from "vitest";
import {
  BOOKMARKS_STORAGE_KEY,
  formatBookmarkTime,
  getBookmarks,
  isLongFormTrack,
  removeBookmark,
  saveBookmark,
} from "../lib/bookmarks";
import {
  exportCsvPlaylist,
  exportM3u,
  extractM3uPlaylistName,
  findPlaylistDuplicates,
  matchImportedEntriesToLibrary,
  MAX_PLAYLIST_IMPORT_BYTES,
  MAX_PLAYLIST_IMPORT_ENTRIES,
  parseCsvPlaylist,
  parseM3u,
} from "../lib/playlistFormats";
import type { Track } from "../types/music";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: overrides.id ?? "trk-1",
    title: overrides.title ?? "Time",
    artist: overrides.artist ?? "Pink Floyd",
    album: overrides.album ?? "The Dark Side of the Moon",
    durationSecs: overrides.durationSecs ?? 413,
    path: overrides.path ?? "Music/Pink Floyd/The Dark Side of the Moon/04 - Time.flac",
    suffix: overrides.suffix ?? "flac",
    palette: overrides.palette ?? ["#111", "#222", "#333"],
    source: overrides.source ?? "navidrome",
    genre: overrides.genre,
    genres: overrides.genres,
    tags: overrides.tags,
  };
}

describe("v2.6.1 playlistFormats: M3U/M3U8 & CSV round-trips", () => {
  const sampleTracks: Track[] = [
    makeTrack({
      id: "t1",
      title: "Time",
      artist: "Pink Floyd",
      album: "The Dark Side of the Moon",
      durationSecs: 413,
      path: "Music/Pink Floyd/DSOTM/04 - Time.flac",
    }),
    makeTrack({
      id: "t2",
      title: 'Hello, "World" (Live)',
      artist: "Daft Punk",
      album: "Alive, 2007",
      durationSecs: 312,
      path: "Music/Daft Punk/Alive 2007/01 - Hello World.mp3",
    }),
    makeTrack({
      id: "t3",
      title: "Café del Mar",
      artist: "Energy 52",
      album: "Ibiza Classics",
      durationSecs: 229,
      path: "Music/Energy 52/Ibiza Classics/01 - Cafe del Mar.flac",
    }),
  ];

  it("round-trips tracks through exportM3u and parseM3u", () => {
    const m3u = exportM3u("Late Night Classics", sampleTracks);
    expect(m3u.startsWith("#EXTM3U\n")).toBe(true);
    expect(extractM3uPlaylistName(m3u)).toBe("Late Night Classics");

    const parsed = parseM3u(m3u);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toEqual({
      artist: "Pink Floyd",
      title: "Time",
      durationSecs: 413,
      path: "Music/Pink Floyd/DSOTM/04 - Time.flac",
    });
    expect(parsed[1].artist).toBe("Daft Punk");
    expect(parsed[1].title).toBe('Hello, "World" (Live)');
    expect(parsed[2].durationSecs).toBe(229);

    const matched = matchImportedEntriesToLibrary(parsed, sampleTracks);
    expect(matched.matchedCount).toBe(3);
    expect(matched.unmatched).toHaveLength(0);
    expect(matched.matched.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
  });

  it("parses bare M3U paths, Windows backslashes, and file:// URIs", () => {
    const raw = [
      "#EXTM3U",
      "C:\\Users\\Gami\\Music\\Pink Floyd\\DSOTM\\04 - Time.flac",
      "file:///Volumes/NAS/Music/Energy%2052/Ibiza%20Classics/01%20-%20Cafe%20del%20Mar.flac",
    ].join("\r\n");

    const entries = parseM3u(raw);
    expect(entries).toHaveLength(2);
    const result = matchImportedEntriesToLibrary(entries, sampleTracks);
    expect(result.matchedCount).toBe(2);
    expect(result.matched.map((t) => t.id)).toEqual(["t1", "t3"]);
  });

  it("round-trips tracks through exportCsvPlaylist and parseCsvPlaylist with escaping", () => {
    const csv = exportCsvPlaylist(sampleTracks);
    const parsed = parseCsvPlaylist(csv);
    expect(parsed).toHaveLength(3);
    expect(parsed[1]).toEqual({
      id: "t2",
      title: 'Hello, "World" (Live)',
      artist: "Daft Punk",
      album: "Alive, 2007",
      durationSecs: 312,
      path: "Music/Daft Punk/Alive 2007/01 - Hello World.mp3",
    });

    const result = matchImportedEntriesToLibrary(parsed, sampleTracks);
    expect(result.matchedCount).toBe(3);
    expect(result.matched.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
  });

  it("matches normalized title/artist with diacritics and tracks unmatched entries", () => {
    const csv = [
      "Title,Artist,Length",
      "Cafe del Mar,Energy 52,3:49",
      "Nonexistent Song,Unknown Band,2:10",
    ].join("\n");

    const entries = parseCsvPlaylist(csv);
    expect(entries[0].durationSecs).toBe(229);

    const result = matchImportedEntriesToLibrary(entries, sampleTracks);
    expect(result.matchedCount).toBe(1);
    expect(result.matched[0].id).toBe("t3");
    expect(result.unmatched).toHaveLength(1);
    expect(result.unmatched[0].title).toBe("Nonexistent Song");
  });

  it("neutralizes CSV spreadsheet formula prefixes (=, +, -, @) on export", () => {
    const formulaTracks: Track[] = [
      makeTrack({
        id: "=1+1",
        title: "=CMD|' /C calc'!A0",
        artist: "+2+3",
        album: "-4+5",
        path: "@SUM(A1:A2)",
      }),
    ];
    const csv = exportCsvPlaylist(formulaTracks);
    const dataLine = csv.trim().split("\n")[1];
    expect(dataLine).toContain("'=1+1");
    expect(dataLine).toContain("'=CMD|' /C calc'!A0");
    expect(dataLine).toContain("'+2+3");
    expect(dataLine).toContain("'-4+5");
    expect(dataLine).toContain("'@SUM(A1:A2)");
  });

  it("enforces max input size (2 MB) and max entries (5,000) for M3U and CSV imports", () => {
    const oversized = "a".repeat(MAX_PLAYLIST_IMPORT_BYTES + 1);
    expect(() => parseM3u(oversized)).toThrow(/maximum allowed size/i);
    expect(() => parseCsvPlaylist(oversized)).toThrow(/maximum allowed size/i);

    const manyM3u = Array.from({ length: MAX_PLAYLIST_IMPORT_ENTRIES + 250 }, (_, i) => `t${i}.mp3`).join("\n");
    expect(parseM3u(manyM3u)).toHaveLength(MAX_PLAYLIST_IMPORT_ENTRIES);

    const manyCsv = [
      "title,artist",
      ...Array.from({ length: MAX_PLAYLIST_IMPORT_ENTRIES + 250 }, (_, i) => `Song ${i},Artist ${i}`),
    ].join("\n");
    expect(parseCsvPlaylist(manyCsv)).toHaveLength(MAX_PLAYLIST_IMPORT_ENTRIES);
  });

  it("matches library paths with differing mount prefixes in both directions without O(N*M) scan", () => {
    const entries = [
      { path: "Pink Floyd/DSOTM/04 - Time.flac" }, // suffix of library path
      { path: "/mnt/nas/backup/Music/Daft Punk/Alive 2007/01 - Hello World.mp3" }, // library path is suffix of imported path
    ];
    const result = matchImportedEntriesToLibrary(entries, sampleTracks);
    expect(result.matchedCount).toBe(2);
    expect(result.matched.map((t) => t.id)).toEqual(["t1", "t2"]);
  });
});

describe("v2.6.1 playlistFormats: findPlaylistDuplicates", () => {
  it("detects duplicates by ID and by normalized title+artist+duration while preserving unique edits", () => {
    const t1 = makeTrack({ id: "a", title: "Time", artist: "Pink Floyd", durationSecs: 413 });
    const t1DupId = makeTrack({ id: "a", title: "Time", artist: "Pink Floyd", durationSecs: 413 });
    const t1DupMeta = makeTrack({
      id: "a-remaster",
      title: "  time! ",
      artist: "pink   floyd",
      durationSecs: 414, // within ±2s tolerance
    });
    const t1RadioEdit = makeTrack({
      id: "a-radio",
      title: "Time",
      artist: "Pink Floyd",
      durationSecs: 210, // distinct duration -> NOT a duplicate
    });
    const t2 = makeTrack({ id: "b", title: "Money", artist: "Pink Floyd", durationSecs: 382 });

    const report = findPlaylistDuplicates([t1, t2, t1DupId, t1DupMeta, t1RadioEdit]);
    expect(report.duplicateIndices).toEqual([2, 3]);
    expect(report.uniqueTracks.map((t) => t.id)).toEqual(["a", "b", "a-radio"]);
    expect(report.duplicates).toHaveLength(1);
    expect(report.duplicates[0].canonicalIndex).toBe(0);
    expect(report.duplicates[0].duplicateIndices).toEqual([2, 3]);
  });

  it("returns empty duplicate list when playlist is already clean", () => {
    const tracks = [
      makeTrack({ id: "1", title: "One", artist: "Artist A", durationSecs: 200 }),
      makeTrack({ id: "2", title: "Two", artist: "Artist B", durationSecs: 210 }),
    ];
    const report = findPlaylistDuplicates(tracks);
    expect(report.duplicateIndices).toEqual([]);
    expect(report.duplicates).toEqual([]);
    expect(report.uniqueTracks).toHaveLength(2);
  });
});

describe("v2.6.1 bookmarks: long-form detection & localStorage persistence", () => {
  beforeEach(() => {
    localStorage.removeItem(BOOKMARKS_STORAGE_KEY);
  });

  it("identifies long-form tracks by duration >= 900s or audiobook/podcast genre/tag", () => {
    expect(isLongFormTrack(makeTrack({ durationSecs: 900 }))).toBe(true);
    expect(isLongFormTrack(makeTrack({ durationSecs: 3600 }))).toBe(true);
    expect(isLongFormTrack(makeTrack({ durationSecs: 400, genre: "Audiobook" }))).toBe(true);
    expect(isLongFormTrack(makeTrack({ durationSecs: 300, genres: ["Tech", "Podcast"] }))).toBe(true);
    expect(isLongFormTrack(makeTrack({ durationSecs: 240, tags: ["spoken word"] }))).toBe(true);
    expect(isLongFormTrack(makeTrack({ durationSecs: 899, genre: "Progressive Rock" }))).toBe(false);
    expect(isLongFormTrack(null)).toBe(false);
  });

  it("saves, sorts, retrieves, and removes per-track timestamped bookmarks", () => {
    const bmLate = saveBookmark("book-1", 3725, "Chapter 4");
    const bmEarly = saveBookmark("book-1", 615);
    const bmOther = saveBookmark("pod-2", 120, "Intro");

    expect(bmLate.label).toBe("Chapter 4");
    expect(bmEarly.label).toBe("Bookmark @ 10:15");
    expect(formatBookmarkTime(3725)).toBe("1:02:05");
    expect(formatBookmarkTime(615)).toBe("10:15");

    const book1Marks = getBookmarks("book-1");
    expect(book1Marks.map((b) => b.positionSec)).toEqual([615, 3725]);

    const allMarks = getBookmarks();
    expect(allMarks).toHaveLength(3);
    expect(allMarks.some((b) => b.id === bmOther.id)).toBe(true);

    const remaining = removeBookmark("book-1", bmEarly.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(bmLate.id);
    expect(getBookmarks("book-1")).toHaveLength(1);

    removeBookmark("book-1", bmLate.id);
    expect(getBookmarks("book-1")).toEqual([]);
  });
});
