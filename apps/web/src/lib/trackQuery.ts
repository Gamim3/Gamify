import type {
  Album,
  ArtistSummary,
  LibraryFilters,
  LibrarySortField,
  SortDirection,
  Track,
} from "../types/music";
import { IS_GAMIFY_LITE } from "./appFlavor";
import { inferCamelotKey } from "./deepMixEngine";
import { fuzzyScore } from "./fuzzySearch";
import { detectTrackLanguage } from "./smartQueueEngine";

export type TrackSortField =
  | LibrarySortField
  | "codec"
  | "playCount"
  | "userRating"
  | "source"
  | "trackNumber";

export interface TrackSortCriterion {
  field: TrackSortField;
  direction: SortDirection;
}

export type TrackDurationFilter = "any" | "short" | "standard" | "long" | "epic";
export type TrackPlayStatusFilter = "any" | "unplayed" | "played" | "heavy" | "recent30d";

export interface TrackQueryFilters extends Partial<LibraryFilters> {
  query?: string;
  offlineOnly?: boolean;
  codec?: string | null;
  favoritesMode?: boolean;
  offlineIds?: ReadonlySet<string>;
  nowMs?: number;
  durationBucket?: TrackDurationFilter;
  playStatus?: TrackPlayStatusFilter;
  camelotKey?: string | null;
  hiResOnly?: boolean;
  replayGainOnly?: boolean;
}

export const LOSSLESS_CODECS = new Set([
  "flac",
  "alac",
  "wav",
  "aiff",
  "aif",
  "ape",
  "wv",
  "dsf",
  "dff",
  "pcm",
]);

const textCollator = new Intl.Collator(undefined, {
  sensitivity: "base",
  numeric: true,
});

// ============================================================================
// Upgrade #7: Power Search Filter Tokens & Cached Lyrics Inverted Snippet Index
// ============================================================================

export type NumericTokenComparator = "eq" | "gt" | "gte" | "lt" | "lte" | "range";

export interface NumericRangeCondition {
  op: NumericTokenComparator;
  min: number;
  max?: number;
}

export interface AddedDaysCondition {
  op: "lt" | "lte" | "gt" | "gte";
  days: number;
}

export interface ParsedPowerSearchQuery {
  raw: string;
  hasTokens: boolean;
  bpm: NumericRangeCondition[];
  year: NumericRangeCondition[];
  plays: NumericRangeCondition[];
  bits: NumericRangeCondition[];
  keys: string[];
  langs: string[];
  codecs: string[];
  added: AddedDaysCondition[];
  starred: boolean | null;
  includeArtists: string[];
  excludeArtists: string[];
  includeGenres: string[];
  excludeGenres: string[];
  includeAlbums: string[];
  excludeAlbums: string[];
  lyricsPhrases: string[];
  freeTextTokens: string[];
  freeText: string;
}

const LYRICS_DB_NAME = "emify_lyrics_v1";
const LYRICS_DB_VERSION = 1;
const STORE_LYRICS = "lyrics";

interface IndexedLyricDoc {
  key: string;
  lines: string[];
  linesLower: string[];
  joinedLower: string;
}

const lyricsIndexByKey = new Map<string, IndexedLyricDoc>();
let lyricsIndexHydrationPromise: Promise<number> | null = null;
let lyricsIndexHydrated = false;

function normalizeLyricsKey(key: string): string {
  return key.trim().toLowerCase();
}

export function getTrackLyricsIndexKeys(track: Pick<Track, "id" | "artist" | "title">): string[] {
  const keys: string[] = [];
  if (track.id) keys.push(normalizeLyricsKey(track.id));
  const artist = (track.artist ?? "").trim().toLowerCase();
  const title = (track.title ?? "").trim().toLowerCase();
  if (artist && title) {
    keys.push(`${artist}::${title}`);
    keys.push(`lp::${artist}::${title}`);
  }
  return keys;
}

export function registerLyricsForSearch(
  key: string,
  linesOrText: string | readonly { text: string }[]
): void {
  const normKey = normalizeLyricsKey(key);
  if (!normKey) return;
  const rawLines =
    typeof linesOrText === "string"
      ? linesOrText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
      : linesOrText.map((l) => (l?.text ?? "").trim()).filter(Boolean);
  if (rawLines.length === 0) return;
  const linesLower = rawLines.map((l) => l.toLowerCase());
  lyricsIndexByKey.set(normKey, {
    key: normKey,
    lines: rawLines,
    linesLower,
    joinedLower: linesLower.join("\n"),
  });
}

export function clearLyricsSearchIndexForTest(): void {
  lyricsIndexByKey.clear();
  lyricsIndexHydrated = false;
  lyricsIndexHydrationPromise = null;
}

export function isLyricsSearchIndexHydrated(): boolean {
  return lyricsIndexHydrated;
}

/**
 * Lazily hydrates the in-memory normalized lyrics snippet index from IndexedDB `emify_lyrics_v1`.
 * Safe no-op in missing/blocked IndexedDB environments with zero unhandled rejections.
 */
export async function hydrateCachedLyricsIndex(force = false): Promise<number> {
  if (lyricsIndexHydrated && !force) return lyricsIndexByKey.size;
  if (lyricsIndexHydrationPromise && !force) return lyricsIndexHydrationPromise;

  let idb: IDBFactory | undefined | null = null;
  try {
    idb = typeof indexedDB !== "undefined" ? indexedDB : null;
  } catch {
    idb = null;
  }
  if (!idb || typeof idb.open !== "function") {
    lyricsIndexHydrated = true;
    return lyricsIndexByKey.size;
  }

  const factory = idb;
  lyricsIndexHydrationPromise = new Promise<number>((resolve) => {
    let settled = false;
    const finish = (db?: IDBDatabase | null) => {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore close errors
        }
      }
      if (!settled) {
        settled = true;
        lyricsIndexHydrated = true;
        resolve(lyricsIndexByKey.size);
      }
    };

    try {
      const req = factory.open(LYRICS_DB_NAME, LYRICS_DB_VERSION);
      if (!req) {
        finish();
        return;
      }
      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (db && !db.objectStoreNames.contains(STORE_LYRICS)) {
            db.createObjectStore(STORE_LYRICS, { keyPath: "key" });
          }
        } catch {
          // ignore blocked / read-only upgrade errors
        }
      };
      req.onerror = () => finish();
      req.onblocked = () => finish();
      req.onsuccess = () => {
        const db = req.result;
        if (!db) {
          finish();
          return;
        }
        try {
          if (!db.objectStoreNames.contains(STORE_LYRICS)) {
            finish(db);
            return;
          }
          const tx = db.transaction(STORE_LYRICS, "readonly");
          const getAllReq = tx.objectStore(STORE_LYRICS).getAll();
          getAllReq.onsuccess = () => {
            try {
              const records = Array.isArray(getAllReq.result)
                ? (getAllReq.result as Array<{ key?: string; lines?: Array<{ text: string }> }>)
                : [];
              for (const rec of records) {
                if (rec?.key && Array.isArray(rec.lines) && rec.lines.length > 0) {
                  registerLyricsForSearch(rec.key, rec.lines);
                }
              }
            } catch {
              // ignore malformed records
            }
            finish(db);
          };
          getAllReq.onerror = () => finish(db);
          tx.onerror = () => finish(db);
          tx.onabort = () => finish(db);
        } catch {
          finish(db);
        }
      };
    } catch {
      finish();
    }
  });

  return lyricsIndexHydrationPromise;
}

/**
 * Returns the first matched lyric line snippet for `phrase` against a track's
 * embedded `syncedLyrics`, `plainLyrics`, or the cached `emify_lyrics_v1` index.
 */
export function findMatchingLyricSnippet(track: Track, phrase: string): string | null {
  const needle = phrase.trim().toLowerCase();
  if (!needle) return null;

  if (Array.isArray(track.syncedLyrics) && track.syncedLyrics.length > 0) {
    for (const line of track.syncedLyrics) {
      if (line.text && line.text.toLowerCase().includes(needle)) {
        return line.text.trim();
      }
    }
  }

  if (track.plainLyrics) {
    const lowerPlain = track.plainLyrics.toLowerCase();
    if (lowerPlain.includes(needle)) {
      const lines = track.plainLyrics.split(/\r?\n/);
      for (const l of lines) {
        if (l.toLowerCase().includes(needle)) {
          return l.trim();
        }
      }
      return track.plainLyrics.trim().slice(0, 120);
    }
  }

  for (const key of getTrackLyricsIndexKeys(track)) {
    const doc = lyricsIndexByKey.get(key);
    if (!doc) continue;
    if (!doc.joinedLower.includes(needle)) continue;
    for (let i = 0; i < doc.linesLower.length; i++) {
      if (doc.linesLower[i].includes(needle)) {
        return doc.lines[i];
      }
    }
  }

  return null;
}

function parseNumericRangeToken(val: string): NumericRangeCondition | null {
  const clean = val.trim();
  const rangeMatch = /^(\d+(?:\.\d+)?)\.\.(\d+(?:\.\d+)?)$/.exec(clean);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      return { op: "range", min: Math.min(a, b), max: Math.max(a, b) };
    }
  }
  const cmpMatch = /^(>=|<=|>|<|=)?(\d+(?:\.\d+)?)$/.exec(clean);
  if (!cmpMatch) return null;
  const num = Number(cmpMatch[2]);
  if (!Number.isFinite(num)) return null;
  const opStr = cmpMatch[1] ?? "=";
  const op: NumericTokenComparator =
    opStr === ">="
      ? "gte"
      : opStr === "<="
        ? "lte"
        : opStr === ">"
          ? "gt"
          : opStr === "<"
            ? "lt"
            : "eq";
  return { op, min: num };
}

function evaluateNumericCondition(actual: number | null, cond: NumericRangeCondition): boolean {
  if (actual === null) return false;
  switch (cond.op) {
    case "range":
      return actual >= cond.min && actual <= (cond.max ?? cond.min);
    case "gt":
      return actual > cond.min;
    case "gte":
      return actual >= cond.min;
    case "lt":
      return actual < cond.min;
    case "lte":
      return actual <= cond.min;
    case "eq":
    default:
      return actual === cond.min;
  }
}

function parseAddedDaysToken(val: string): AddedDaysCondition | null {
  const m = /^(<=|>=|<|>)?(\d+)d?$/i.exec(val.trim());
  if (!m) return null;
  const days = Number(m[2]);
  if (!Number.isFinite(days) || days < 0) return null;
  const opRaw = m[1] ?? "<=";
  const op =
    opRaw === "<" ? "lt" : opRaw === ">" ? "gt" : opRaw === ">=" ? "gte" : "lte";
  return { op, days };
}

const RECOGNIZED_POWER_TOKEN_KEYS = new Set([
  "bpm",
  "key",
  "camelot",
  "lang",
  "language",
  "plays",
  "codec",
  "format",
  "bits",
  "bitdepth",
  "year",
  "added",
  "starred",
  "fav",
  "lyrics",
  "lyric",
  "-artist",
  "-genre",
  "-album",
  "artist",
  "genre",
  "album",
]);

function scanSearchSegments(input: string): Array<{ text: string; quotedPhrase: boolean }> {
  const segments: Array<{ text: string; quotedPhrase: boolean }> = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    while (i < n && /\s/.test(input[i])) i++;
    if (i >= n) break;

    const first = input[i];
    if (first === '"' || first === "'") {
      const quote = first;
      i++;
      const start = i;
      while (i < n && input[i] !== quote) i++;
      const inner = input.slice(start, i).trim();
      if (i < n && input[i] === quote) i++;
      if (inner) segments.push({ text: inner, quotedPhrase: true });
      continue;
    }

    const start = i;
    let inQuote: string | null = null;
    while (i < n) {
      const ch = input[i];
      if (inQuote) {
        if (ch === inQuote) inQuote = null;
        i++;
      } else {
        if (/\s/.test(ch)) break;
        if ((ch === '"' || ch === "'") && i > start && input[i - 1] === ":") {
          inQuote = ch;
        }
        i++;
      }
    }
    const token = input.slice(start, i);
    if (token) segments.push({ text: token, quotedPhrase: false });
  }

  return segments;
}

/**
 * Parses structured Power Search inline tokens while preserving remaining free-text tokens.
 * Supports: `bpm:120..140`, `bpm:>130`, `key:8A`, `lang:ja`, `plays:0`, `plays:>10`,
 * `codec:flac`, `bits:24`, `year:1990..1999`, `added:<30d`, `starred:true`,
 * `artist:"..."`, `-artist:"..."`, `genre:...`, `-genre:...`, `album:"..."`, `-album:"..."`,
 * and `lyrics:"..."`.
 * Unrecognized prefixes or real titles/artists containing colons or leading hyphens
 * (e.g. `Re:Zero`, `25:00`, `hey, nothing`, `r-906`, `-1`) stay intact in `freeText`.
 */
export function parsePowerSearchQuery(rawQuery: string): ParsedPowerSearchQuery {
  const result: ParsedPowerSearchQuery = {
    raw: rawQuery,
    hasTokens: false,
    bpm: [],
    year: [],
    plays: [],
    bits: [],
    keys: [],
    langs: [],
    codecs: [],
    added: [],
    starred: null,
    includeArtists: [],
    excludeArtists: [],
    includeGenres: [],
    excludeGenres: [],
    includeAlbums: [],
    excludeAlbums: [],
    lyricsPhrases: [],
    freeTextTokens: [],
    freeText: "",
  };

  const trimmed = rawQuery.trim();
  if (!trimmed) return result;

  for (const seg of scanSearchSegments(trimmed)) {
    if (seg.quotedPhrase) {
      result.freeTextTokens.push(seg.text.toLowerCase());
      continue;
    }

    const full = seg.text;
    const colonIdx = full.indexOf(":");
    const rawKey = colonIdx > 0 ? full.slice(0, colonIdx).toLowerCase() : "";

    if (!rawKey || !RECOGNIZED_POWER_TOKEN_KEYS.has(rawKey)) {
      result.freeTextTokens.push(full.toLowerCase());
      continue;
    }

    let rawVal = full.slice(colonIdx + 1).trim();
    if (
      rawVal.length >= 2 &&
      ((rawVal.startsWith('"') && rawVal.endsWith('"')) ||
        (rawVal.startsWith("'") && rawVal.endsWith("'")))
    ) {
      rawVal = rawVal.slice(1, -1).trim();
    }

    if (!rawVal) {
      result.freeTextTokens.push(full.toLowerCase());
      continue;
    }

    let recognized = true;
    switch (rawKey) {
      case "bpm": {
        const cond = parseNumericRangeToken(rawVal);
        if (cond) result.bpm.push(cond);
        else recognized = false;
        break;
      }
      case "year": {
        const cond = parseNumericRangeToken(rawVal);
        if (cond) result.year.push(cond);
        else recognized = false;
        break;
      }
      case "plays": {
        const cond = parseNumericRangeToken(rawVal);
        if (cond) result.plays.push(cond);
        else recognized = false;
        break;
      }
      case "bits":
      case "bitdepth": {
        const cond = parseNumericRangeToken(rawVal);
        if (cond) result.bits.push(cond);
        else recognized = false;
        break;
      }
      case "key":
      case "camelot": {
        if (/^(?:[1-9]|1[0-2])[ab]$/i.test(rawVal)) {
          result.keys.push(rawVal.toUpperCase());
        } else {
          recognized = false;
        }
        break;
      }
      case "lang":
      case "language": {
        if (/^[a-z]{2,16}(?:-[a-z0-9]{2,8})?$/i.test(rawVal)) {
          result.langs.push(rawVal.toLowerCase());
        } else {
          recognized = false;
        }
        break;
      }
      case "codec":
      case "format": {
        if (/^[a-z0-9]{2,10}$/i.test(rawVal)) {
          result.codecs.push(rawVal.toLowerCase());
        } else {
          recognized = false;
        }
        break;
      }
      case "added": {
        const cond = parseAddedDaysToken(rawVal);
        if (cond) result.added.push(cond);
        else recognized = false;
        break;
      }
      case "starred":
      case "fav": {
        const lower = rawVal.toLowerCase();
        if (lower === "true" || lower === "1" || lower === "yes") result.starred = true;
        else if (lower === "false" || lower === "0" || lower === "no") result.starred = false;
        else recognized = false;
        break;
      }
      case "artist": {
        result.includeArtists.push(rawVal.toLowerCase());
        break;
      }
      case "-artist": {
        result.excludeArtists.push(rawVal.toLowerCase());
        break;
      }
      case "genre": {
        result.includeGenres.push(rawVal.toLowerCase());
        break;
      }
      case "-genre": {
        result.excludeGenres.push(rawVal.toLowerCase());
        break;
      }
      case "album": {
        result.includeAlbums.push(rawVal.toLowerCase());
        break;
      }
      case "-album": {
        result.excludeAlbums.push(rawVal.toLowerCase());
        break;
      }
      case "lyrics":
      case "lyric": {
        result.lyricsPhrases.push(rawVal);
        break;
      }
      default:
        recognized = false;
    }

    if (recognized) {
      result.hasTokens = true;
    } else {
      result.freeTextTokens.push(full.toLowerCase());
    }
  }

  result.freeText = result.freeTextTokens.join(" ").trim();
  return result;
}

export function isLosslessTrack(track: Track): boolean {
  const fmt = (track.suffix ?? "").trim().toLowerCase();
  if (LOSSLESS_CODECS.has(fmt)) return true;
  if (
    typeof track.bitDepth === "number" &&
    Number.isFinite(track.bitDepth) &&
    track.bitDepth > 16 &&
    fmt !== "mp3" &&
    fmt !== "opus" &&
    fmt !== "aac"
  ) {
    return true;
  }
  return false;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function compareNullableNum(
  a: number | null | undefined,
  b: number | null | undefined,
  dir: number
): number {
  const aVal = finiteOrNull(a);
  const bVal = finiteOrNull(b);
  if (aVal === null && bVal === null) return 0;
  if (aVal === null) return 1;
  if (bVal === null) return -1;
  if (aVal === bVal) return 0;
  return (aVal < bVal ? -1 : 1) * dir;
}

function compareNullableStr(
  a: string | undefined,
  b: string | undefined,
  dir: number
): number {
  const aClean = (a ?? "").trim();
  const bClean = (b ?? "").trim();
  if (!aClean && !bClean) return 0;
  if (!aClean) return 1;
  if (!bClean) return -1;
  return textCollator.compare(aClean, bClean) * dir;
}

function compareByField(a: Track, b: Track, criterion: TrackSortCriterion): number {
  const dir = criterion.direction === "desc" ? -1 : 1;

  switch (criterion.field) {
    case "title":
      return textCollator.compare(a.title || "", b.title || "") * dir;
    case "artist":
      return textCollator.compare(a.artist || "", b.artist || "") * dir;
    case "album":
      return textCollator.compare(a.album || "", b.album || "") * dir;
    case "genre":
      return compareNullableStr(a.genre, b.genre, dir);
    case "source":
      return textCollator.compare(a.source, b.source) * dir;
    case "year":
      return compareNullableNum(a.year, b.year, dir);
    case "bpm":
      return compareNullableNum(a.bpm, b.bpm, dir);
    case "bitrate": {
      const aRate = finiteOrNull(a.bitrateKbps) ?? (isLosslessTrack(a) ? 1411 : null);
      const bRate = finiteOrNull(b.bitrateKbps) ?? (isLosslessTrack(b) ? 1411 : null);
      return compareNullableNum(aRate, bRate, dir);
    }
    case "codec": {
      const codecCmp = compareNullableStr(a.suffix, b.suffix, dir);
      if (codecCmp !== 0) return codecCmp;
      const depthCmp = compareNullableNum(a.bitDepth, b.bitDepth, dir);
      if (depthCmp !== 0) return depthCmp;
      const srCmp = compareNullableNum(a.sampleRateHz, b.sampleRateHz, dir);
      if (srCmp !== 0) return srCmp;
      return compareNullableNum(a.bitrateKbps, b.bitrateKbps, dir);
    }
    case "duration":
      return compareNullableNum(a.durationSecs, b.durationSecs, dir);
    case "plays":
    case "playCount":
      return compareNullableNum(a.plays, b.plays, dir);
    case "rating":
    case "userRating":
      return compareNullableNum(a.rating, b.rating, dir);
    case "trackNumber": {
      const aTrack = finiteOrNull(a.trackNumber);
      const bTrack = finiteOrNull(b.trackNumber);
      const aDisc = finiteOrNull(a.discNumber) ?? 1;
      const bDisc = finiteOrNull(b.discNumber) ?? 1;
      const aNum = aTrack !== null ? aDisc * 1000 + aTrack : null;
      const bNum = bTrack !== null ? bDisc * 1000 + bTrack : null;
      return compareNullableNum(aNum, bNum, dir);
    }
    case "dateAdded": {
      const aTs = a.dateAdded ? Date.parse(a.dateAdded) : Number.NaN;
      const bTs = b.dateAdded ? Date.parse(b.dateAdded) : Number.NaN;
      return compareNullableNum(aTs, bTs, dir);
    }
    default:
      return 0;
  }
}

const TIE_BREAKERS: TrackSortCriterion[] = [
  { field: "artist", direction: "asc" },
  { field: "album", direction: "asc" },
  { field: "trackNumber", direction: "asc" },
  { field: "title", direction: "asc" },
];

export function sortTracks(
  tracks: readonly Track[],
  criteria: TrackSortCriterion | readonly TrackSortCriterion[]
): Track[] {
  const input = Array.isArray(criteria) ? [...criteria] : [criteria];
  const seen = new Set(input.map((c) => c.field));
  const chain: TrackSortCriterion[] = [...input];
  for (const tb of TIE_BREAKERS) {
    if (!seen.has(tb.field)) {
      chain.push(tb);
    }
  }

  return [...tracks].sort((a, b) => {
    for (const c of chain) {
      const cmp = compareByField(a, b, c);
      if (cmp !== 0) return cmp;
    }
    return textCollator.compare(a.id, b.id);
  });
}

export function filterTracks(
  tracks: readonly Track[],
  filters: TrackQueryFilters
): Track[] {
  const rawQuery = (filters.query ?? "").trim();
  const parsed = !IS_GAMIFY_LITE ? parsePowerSearchQuery(rawQuery) : null;
  const tokens = parsed
    ? parsed.freeTextTokens
    : rawQuery
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
  const freeTextRaw = parsed ? parsed.freeText : rawQuery;
  const nowMs = filters.nowMs ?? Date.now();

  const genreLower = filters.genre?.trim().toLowerCase() || null;
  const codecLower = filters.codec?.trim().toLowerCase() || null;
  const minRating = finiteOrNull(filters.minRating) ?? 0;
  const bpmMin = finiteOrNull(filters.bpmMin);
  const bpmMax = finiteOrNull(filters.bpmMax);
  const yearMin = finiteOrNull(filters.yearMin);
  const yearMax = finiteOrNull(filters.yearMax);

  return tracks.filter((t) => {
    if (filters.favoritesMode && !t.starred) return false;
    if (filters.starredOnly && !t.starred) return false;
    if (filters.source && filters.source !== "all" && t.source !== filters.source) {
      return false;
    }
    if (
      filters.offlineOnly &&
      t.source !== "downloaded" &&
      !filters.offlineIds?.has(t.id)
    ) {
      return false;
    }
    if (filters.losslessOnly && !isLosslessTrack(t)) return false;
    if (genreLower && (t.genre ?? "").trim().toLowerCase() !== genreLower) {
      return false;
    }
    if (filters.mood && filters.mood !== "All" && t.mood !== filters.mood) {
      return false;
    }
    if (codecLower && (t.suffix ?? "").trim().toLowerCase() !== codecLower) {
      return false;
    }
    const rating = finiteOrNull(t.rating);
    const bpm = finiteOrNull(t.bpm);
    const year = finiteOrNull(t.year);
    if (minRating > 0 && (rating === null || rating < minRating)) return false;
    if (bpmMin !== null && (bpm === null || bpm < bpmMin)) {
      return false;
    }
    if (bpmMax !== null && (bpm === null || bpm > bpmMax)) {
      return false;
    }
    if (yearMin !== null && (year === null || year < yearMin)) {
      return false;
    }
    if (yearMax !== null && (year === null || year > yearMax)) {
      return false;
    }
    if (filters.hiResOnly) {
      const bits = finiteOrNull(t.bitDepth) ?? 0;
      const sr = finiteOrNull(t.sampleRateHz) ?? 0;
      if (bits < 24 && sr < 88200) return false;
    }
    if (filters.replayGainOnly) {
      const hasRg =
        finiteOrNull(t.replayGainTrackDb) !== null ||
        finiteOrNull(t.replayGainAlbumDb) !== null;
      if (!hasRg) return false;
    }
    if (filters.durationBucket && filters.durationBucket !== "any") {
      const dur = finiteOrNull(t.durationSecs) ?? 0;
      if (filters.durationBucket === "short" && !(dur > 0 && dur < 120)) return false;
      if (filters.durationBucket === "standard" && !(dur >= 120 && dur < 300)) return false;
      if (filters.durationBucket === "long" && !(dur >= 300 && dur < 600)) return false;
      if (filters.durationBucket === "epic" && dur < 600) return false;
    }
    if (filters.playStatus && filters.playStatus !== "any") {
      const playsVal = finiteOrNull(t.plays) ?? 0;
      if (filters.playStatus === "unplayed" && playsVal !== 0) return false;
      if (filters.playStatus === "played" && playsVal < 1) return false;
      if (filters.playStatus === "heavy" && playsVal < 10) return false;
      if (filters.playStatus === "recent30d") {
        const ts = t.dateAdded ? Date.parse(t.dateAdded) : Number.NaN;
        if (!Number.isFinite(ts) || (nowMs - ts) / 86_400_000 > 30) return false;
      }
    }
    if (filters.camelotKey) {
      const trackKey = inferCamelotKey(t).toUpperCase();
      if (trackKey !== filters.camelotKey.toUpperCase()) return false;
    }

    // Structured Power Search inline tokens (Gamify Full exclusive)
    if (parsed && parsed.hasTokens) {
      for (const cond of parsed.bpm) {
        if (!evaluateNumericCondition(bpm, cond)) return false;
      }
      for (const cond of parsed.year) {
        if (!evaluateNumericCondition(year, cond)) return false;
      }
      for (const cond of parsed.plays) {
        const playsVal = finiteOrNull(t.plays) ?? 0;
        if (!evaluateNumericCondition(playsVal, cond)) return false;
      }
      for (const cond of parsed.bits) {
        const bitsVal = finiteOrNull(t.bitDepth);
        if (!evaluateNumericCondition(bitsVal, cond)) return false;
      }
      if (parsed.keys.length > 0) {
        const trackKey = inferCamelotKey(t).toUpperCase();
        if (!parsed.keys.some((k) => trackKey === k)) return false;
      }
      if (parsed.langs.length > 0) {
        const trackLang = (t.language?.trim() || detectTrackLanguage(t)).toLowerCase();
        if (!parsed.langs.some((l) => trackLang === l || trackLang.startsWith(l))) return false;
      }
      if (parsed.codecs.length > 0) {
        const trackCodec = (t.suffix ?? "").trim().toLowerCase();
        if (!parsed.codecs.some((c) => trackCodec.includes(c))) return false;
      }
      if (parsed.starred !== null && Boolean(t.starred) !== parsed.starred) {
        return false;
      }
      for (const cond of parsed.added) {
        const ts = t.dateAdded ? Date.parse(t.dateAdded) : Number.NaN;
        if (!Number.isFinite(ts)) return false;
        const ageDays = (nowMs - ts) / 86_400_000;
        if (cond.op === "lt" && !(ageDays >= 0 && ageDays < cond.days)) return false;
        if (cond.op === "lte" && !(ageDays >= 0 && ageDays <= cond.days)) return false;
        if (cond.op === "gt" && !(ageDays > cond.days)) return false;
        if (cond.op === "gte" && !(ageDays >= cond.days)) return false;
      }
      const artistHay = `${t.artist ?? ""} ${t.albumArtist ?? ""}`.toLowerCase();
      for (const inc of parsed.includeArtists) {
        if (!artistHay.includes(inc)) return false;
      }
      for (const exc of parsed.excludeArtists) {
        if (artistHay.includes(exc)) return false;
      }
      const genreHay = `${t.genre ?? ""} ${(t.genres ?? []).join(" ")}`.toLowerCase();
      for (const inc of parsed.includeGenres) {
        if (!genreHay.includes(inc)) return false;
      }
      for (const exc of parsed.excludeGenres) {
        if (genreHay.includes(exc)) return false;
      }
      const albumHay = (t.album ?? "").toLowerCase();
      for (const inc of parsed.includeAlbums) {
        if (!albumHay.includes(inc)) return false;
      }
      for (const exc of parsed.excludeAlbums) {
        if (albumHay.includes(exc)) return false;
      }
      for (const phrase of parsed.lyricsPhrases) {
        if (!findMatchingLyricSnippet(t, phrase)) return false;
      }
    }

    if (tokens.length > 0) {
      const hay = `${t.title} ${t.artist} ${t.album} ${t.albumArtist ?? ""} ${
        t.genre ?? ""
      } ${t.suffix ?? ""} ${year ?? ""}`.toLowerCase();
      let exactAll = true;
      for (const tok of tokens) {
        if (!hay.includes(tok)) {
          const cleanTok = tok.replace(/^[,;]+|[,;]+$/g, "");
          if (!cleanTok || !hay.includes(cleanTok)) {
            exactAll = false;
            break;
          }
        }
      }
      if (!exactAll) {
        if (freeTextRaw.length < 3 || fuzzyScore(freeTextRaw, hay) <= 0) {
          return false;
        }
      }
    }
    return true;
  });
}

export function queryTracks(
  tracks: readonly Track[],
  filters: TrackQueryFilters,
  sortCriteria: TrackSortCriterion | readonly TrackSortCriterion[]
): Track[] {
  return sortTracks(filterTracks(tracks, filters), sortCriteria);
}

export function filterAlbums(
  albums: readonly Album[],
  query: string,
  genre?: string | null
): Album[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const genreLower = genre?.trim().toLowerCase() || null;

  return albums.filter((alb) => {
    if (genreLower && (alb.genre ?? "").trim().toLowerCase() !== genreLower) {
      return false;
    }
    if (tokens.length > 0) {
      const albYear = finiteOrNull(alb.year);
      const hay = `${alb.name} ${alb.artist} ${alb.genre ?? ""} ${
        albYear ?? ""
      }`.toLowerCase();
      let exactAll = true;
      for (const tok of tokens) {
        if (!hay.includes(tok)) {
          exactAll = false;
          break;
        }
      }
      if (!exactAll) {
        const rawQ = query.trim();
        if (rawQ.length < 3 || fuzzyScore(rawQ, hay) <= 0) {
          return false;
        }
      }
    }
    return true;
  });
}

export function sortAlbums(
  albums: readonly Album[],
  field: "name" | "artist" | "year" | "songCount" = "name",
  direction: SortDirection = "asc"
): Album[] {
  const dir = direction === "desc" ? -1 : 1;
  return [...albums].sort((a, b) => {
    let cmp = 0;
    switch (field) {
      case "name":
        cmp = textCollator.compare(a.name, b.name) * dir;
        break;
      case "artist":
        cmp = textCollator.compare(a.artist, b.artist) * dir;
        break;
      case "year":
        cmp = compareNullableNum(a.year, b.year, dir);
        break;
      case "songCount":
        cmp = compareNullableNum(a.songCount, b.songCount, dir);
        break;
    }
    if (cmp !== 0) return cmp;
    return textCollator.compare(a.name, b.name);
  });
}

export function filterArtists(
  artists: readonly ArtistSummary[],
  query: string,
  sort: "name_asc" | "name_desc" | "albums_desc" = "name_asc"
): ArtistSummary[] {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? artists.filter(
        (a) =>
          a.name.toLowerCase().includes(q) ||
          (q.length >= 3 && fuzzyScore(q, a.name) > 0)
      )
    : [...artists];

  return filtered.sort((a, b) => {
    if (sort === "name_desc") return textCollator.compare(b.name, a.name);
    if (sort === "albums_desc") {
      const diff = compareNullableNum(a.albumCount, b.albumCount, -1);
      return diff !== 0 ? diff : textCollator.compare(a.name, b.name);
    }
    return textCollator.compare(a.name, b.name);
  });
}

export function extractAvailableGenres(tracks: readonly Track[]): string[] {
  const set = new Set<string>();
  for (const t of tracks) {
    const g = t.genre?.trim();
    if (g) set.add(g);
  }
  return Array.from(set).sort((a, b) => textCollator.compare(a, b));
}

export function extractAvailableCodecs(tracks: readonly Track[]): string[] {
  const set = new Set<string>();
  for (const t of tracks) {
    const c = t.suffix?.trim().toLowerCase();
    if (c) set.add(c);
  }
  return Array.from(set).sort((a, b) => textCollator.compare(a, b));
}

export function countActiveTrackFilters(filters: TrackQueryFilters): number {
  let count = 0;
  if (filters.source && filters.source !== "all") count++;
  if (filters.genre) count++;
  if (filters.mood && filters.mood !== "All") count++;
  if (filters.starredOnly) count++;
  if (filters.losslessOnly) count++;
  if (filters.offlineOnly) count++;
  if (filters.codec) count++;
  const minRating = finiteOrNull(filters.minRating);
  if (minRating !== null && minRating > 0) count++;
  if (finiteOrNull(filters.bpmMin) !== null) count++;
  if (finiteOrNull(filters.bpmMax) !== null) count++;
  if (finiteOrNull(filters.yearMin) !== null) count++;
  if (finiteOrNull(filters.yearMax) !== null) count++;
  if (filters.durationBucket && filters.durationBucket !== "any") count++;
  if (filters.playStatus && filters.playStatus !== "any") count++;
  if (filters.camelotKey) count++;
  if (filters.hiResOnly) count++;
  if (filters.replayGainOnly) count++;
  return count;
}
