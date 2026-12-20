import type {
  Album,
  ArtistSummary,
  LibraryFilters,
  LibrarySortField,
  SortDirection,
  Track,
} from "../types/music";
import { fuzzyScore } from "./fuzzySearch";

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

export interface TrackQueryFilters extends Partial<LibraryFilters> {
  query?: string;
  offlineOnly?: boolean;
  codec?: string | null;
  favoritesMode?: boolean;
  offlineIds?: ReadonlySet<string>;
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
  const tokens = (filters.query ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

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
    if (tokens.length > 0) {
      const hay = `${t.title} ${t.artist} ${t.album} ${t.albumArtist ?? ""} ${
        t.genre ?? ""
      } ${t.suffix ?? ""} ${year ?? ""}`.toLowerCase();
      let exactAll = true;
      for (const tok of tokens) {
        if (!hay.includes(tok)) {
          exactAll = false;
          break;
        }
      }
      if (!exactAll) {
        const rawQ = (filters.query ?? "").trim();
        if (rawQ.length < 3 || fuzzyScore(rawQ, hay) <= 0) {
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
  return count;
}
