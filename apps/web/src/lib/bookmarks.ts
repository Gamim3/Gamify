import type { Track } from "../types/music";

export const BOOKMARKS_STORAGE_KEY = "gamify:track-bookmarks:v1";
export const LONG_FORM_DURATION_THRESHOLD_SECS = 900; // 15 minutes

const LONG_FORM_GENRE_PATTERN = /\b(audiobook|audiobooks|podcast|podcasts|spoken\s*word|lecture|radio\s*drama)\b/i;

export interface TrackBookmark {
  id: string;
  trackId: string;
  positionSec: number;
  label: string;
  createdAt: number;
}

type BookmarkStoreMap = Record<string, TrackBookmark[]>;

export function formatBookmarkTime(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  if (hours > 0) {
    return `${hours}:${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
  }
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

/**
 * Returns true if the track is a long-form audiobook or podcast
 * (duration >= 900s / 15 minutes, or audiobook/podcast genre/tag).
 */
export function isLongFormTrack(
  track: Pick<Track, "durationSecs" | "genre" | "genres" | "tags"> | null | undefined
): boolean {
  if (!track) return false;
  if (typeof track.durationSecs === "number" && track.durationSecs >= LONG_FORM_DURATION_THRESHOLD_SECS) {
    return true;
  }
  if (track.genre && LONG_FORM_GENRE_PATTERN.test(track.genre)) {
    return true;
  }
  if (Array.isArray(track.genres) && track.genres.some((g) => LONG_FORM_GENRE_PATTERN.test(g))) {
    return true;
  }
  if (Array.isArray(track.tags) && track.tags.some((t) => LONG_FORM_GENRE_PATTERN.test(t))) {
    return true;
  }
  return false;
}

function readBookmarkMap(): BookmarkStoreMap {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(BOOKMARKS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: BookmarkStoreMap = {};
    for (const [trackId, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const clean = list.filter(
        (item): item is TrackBookmark =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as TrackBookmark).id === "string" &&
          typeof (item as TrackBookmark).trackId === "string" &&
          typeof (item as TrackBookmark).positionSec === "number" &&
          Number.isFinite((item as TrackBookmark).positionSec) &&
          typeof (item as TrackBookmark).label === "string" &&
          typeof (item as TrackBookmark).createdAt === "number"
      );
      if (clean.length > 0) {
        result[trackId] = clean.sort((a, b) => a.positionSec - b.positionSec);
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writeBookmarkMap(map: BookmarkStoreMap): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(BOOKMARKS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota or private mode errors
  }
}

/**
 * Retrieve bookmarks for a specific track (sorted by positionSec ascending),
 * or all bookmarks across all tracks when trackId is omitted.
 */
export function getBookmarks(trackId?: string): TrackBookmark[] {
  const map = readBookmarkMap();
  if (trackId !== undefined) {
    return [...(map[trackId] ?? [])].sort((a, b) => a.positionSec - b.positionSec);
  }
  return Object.values(map)
    .flat()
    .sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Save a timestamped bookmark for a track in localStorage.
 */
export function saveBookmark(trackId: string, positionSec: number, label?: string): TrackBookmark {
  const safePos = Math.max(0, Math.floor(Number.isFinite(positionSec) ? positionSec : 0));
  const cleanLabel = label?.trim() || `Bookmark @ ${formatBookmarkTime(safePos)}`;
  const bookmark: TrackBookmark = {
    id: `bm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    trackId,
    positionSec: safePos,
    label: cleanLabel,
    createdAt: Date.now(),
  };

  const map = readBookmarkMap();
  const existing = map[trackId] ?? [];
  map[trackId] = [...existing, bookmark].sort((a, b) => a.positionSec - b.positionSec);
  writeBookmarkMap(map);

  return bookmark;
}

/**
 * Remove a bookmark by ID for a given track and return the remaining bookmarks for that track.
 */
export function removeBookmark(trackId: string, bookmarkId: string): TrackBookmark[] {
  const map = readBookmarkMap();
  const existing = map[trackId] ?? [];
  const remaining = existing.filter((bm) => bm.id !== bookmarkId);
  if (remaining.length > 0) {
    map[trackId] = remaining;
  } else {
    delete map[trackId];
  }
  writeBookmarkMap(map);
  return remaining;
}
