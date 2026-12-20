import type { Track } from "../types/music";

export const MAX_PLAYLIST_IMPORT_BYTES = 2 * 1024 * 1024; // 2 MB max playlist import size
export const MAX_PLAYLIST_IMPORT_ENTRIES = 5000; // 5,000 max imported entries

function assertPlaylistInputSize(text: string): void {
  const byteLen =
    typeof TextEncoder !== "undefined" ? new TextEncoder().encode(text).length : text.length;
  if (byteLen > MAX_PLAYLIST_IMPORT_BYTES) {
    throw new Error(
      `Playlist input exceeds maximum allowed size (${MAX_PLAYLIST_IMPORT_BYTES} bytes)`
    );
  }
}

export interface ImportedPlaylistEntry {
  id?: string;
  title?: string;
  artist?: string;
  album?: string;
  durationSecs?: number;
  path?: string;
}

export interface PlaylistMatchResult {
  matched: Track[];
  unmatched: ImportedPlaylistEntry[];
  matchedCount: number;
  totalCount: number;
}

export interface PlaylistDuplicateGroup {
  reason: "id" | "metadata";
  canonicalIndex: number;
  duplicateIndices: number[];
  track: Track;
}

export interface PlaylistDuplicateReport {
  duplicates: PlaylistDuplicateGroup[];
  duplicateIndices: number[];
  uniqueTracks: Track[];
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function normalizePath(raw: string): string {
  let value = raw.trim();
  if (value.toLowerCase().startsWith("file://")) {
    value = value.slice(7);
    try {
      value = decodeURIComponent(value);
    } catch {
      // keep raw value if malformed percent-encoding
    }
  }
  return value.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+/, "").toLowerCase();
}

function extractFilename(raw: string): string {
  const norm = normalizePath(raw);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function stripExtensionAndTrackNumber(filename: string): string {
  const withoutExt = filename.replace(/\.[a-z0-9]{2,5}$/i, "");
  return withoutExt.replace(/^\d{1,3}[\s._-]+/, "").trim();
}

export function normalizeText(value: string | undefined | null): string {
  if (!value) return "";
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['"`’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function parseDurationValue(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined;
  }
  const parts = trimmed.split(":").map((p) => Number(p));
  if (parts.length === 2 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
    return Math.round(parts[0] * 60 + parts[1]);
  }
  if (parts.length === 3 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
    return Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
  }
  return undefined;
}

/**
 * Parse an M3U / M3U8 playlist string into structured entries.
 * Supports Extended M3U (#EXTINF:duration,Artist - Title) as well as plain path lists.
 */
export function parseM3u(text: string): ImportedPlaylistEntry[] {
  assertPlaylistInputSize(text);
  const lines = stripBom(text).split(/\r?\n/);
  const entries: ImportedPlaylistEntry[] = [];

  let pending: Partial<ImportedPlaylistEntry> | null = null;

  for (const rawLine of lines) {
    if (entries.length >= MAX_PLAYLIST_IMPORT_ENTRIES) break;
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("#")) {
      if (line.toUpperCase().startsWith("#EXTINF:")) {
        const rest = line.slice(8);
        const commaIdx = rest.indexOf(",");
        const durationRaw = commaIdx >= 0 ? rest.slice(0, commaIdx).trim() : rest.trim();
        const displayRaw = commaIdx >= 0 ? rest.slice(commaIdx + 1).trim() : "";

        // Duration token may be followed by attributes like tvg-name="..."
        const durationToken = durationRaw.split(/\s+/)[0];
        const parsedDur = Number(durationToken);
        const durationSecs =
          Number.isFinite(parsedDur) && parsedDur >= 0 ? Math.round(parsedDur) : undefined;

        let artist: string | undefined;
        let title: string | undefined;
        if (displayRaw) {
          const dashIdx = displayRaw.indexOf(" - ");
          if (dashIdx > 0) {
            artist = displayRaw.slice(0, dashIdx).trim() || undefined;
            title = displayRaw.slice(dashIdx + 3).trim() || undefined;
          } else {
            title = displayRaw;
          }
        }

        pending = { artist, title, durationSecs };
      }
      continue;
    }

    const entry: ImportedPlaylistEntry = {
      ...(pending ?? {}),
      path: line,
    };

    if (!entry.title) {
      const stem = stripExtensionAndTrackNumber(extractFilename(line));
      if (stem) {
        const dashIdx = stem.indexOf(" - ");
        if (dashIdx > 0 && !entry.artist) {
          entry.artist = stem.slice(0, dashIdx).trim() || undefined;
          entry.title = stem.slice(dashIdx + 3).trim() || undefined;
        } else {
          entry.title = stem;
        }
      }
    }

    entries.push(entry);
    pending = null;
  }

  return entries;
}

/**
 * Extract an optional #PLAYLIST:<name> directive from an M3U/M3U8 string.
 */
export function extractM3uPlaylistName(text: string): string | null {
  assertPlaylistInputSize(text);
  const lines = stripBom(text).split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.toUpperCase().startsWith("#PLAYLIST:")) {
      const name = line.slice(10).trim();
      if (name) return name;
    }
  }
  return null;
}

/**
 * Export tracks to Extended M3U8 format.
 */
export function exportM3u(name: string, tracks: Track[]): string {
  const safeName = name.replace(/[\r\n]+/g, " ").trim() || "Playlist";
  const lines: string[] = ["#EXTM3U", `#PLAYLIST:${safeName}`];

  for (const track of tracks) {
    const duration = Math.max(0, Math.round(track.durationSecs || 0));
    const artist = (track.artist || "Unknown Artist").replace(/[\r\n]+/g, " ").trim();
    const title = (track.title || "Untitled").replace(/[\r\n]+/g, " ").trim();
    const fallbackExt = (track.suffix || "mp3").replace(/^\./, "");
    const fallbackPath = `${artist}/${(track.album || "Unknown Album").replace(/[\r\n]+/g, " ").trim()}/${title}.${fallbackExt}`;
    const location = (track.path || fallbackPath).replace(/[\r\n]+/g, " ").trim();

    lines.push(`#EXTINF:${duration},${artist} - ${title}`);
    lines.push(location);
  }

  return `${lines.join("\n")}\n`;
}

function parseCsvRows(text: string, maxRows = MAX_PLAYLIST_IMPORT_ENTRIES + 1): string[][] {
  assertPlaylistInputSize(text);
  const input = stripBom(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    if (rows.length >= maxRows) break;
    const ch = input[i];

    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (input[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (rows.length < maxRows && (field.length > 0 || row.length > 0)) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

function escapeCsvField(value: string | number | undefined | null): string {
  let str = value === undefined || value === null ? "" : String(value);
  // Neutralize spreadsheet formula prefixes (CSV injection)
  if (str.length > 0 && /^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Parse a CSV playlist (with header row) into structured entries.
 */
export function parseCsvPlaylist(text: string): ImportedPlaylistEntry[] {
  const rows = parseCsvRows(text);
  if (rows.length === 0) return [];

  const headers = rows[0].map((h) => h.trim().toLowerCase().replace(/[\s_-]+/g, ""));
  const findCol = (aliases: string[]): number =>
    headers.findIndex((h) => aliases.includes(h));

  const idIdx = findCol(["id", "trackid", "songid"]);
  const titleIdx = findCol(["title", "track", "trackname", "name", "song"]);
  const artistIdx = findCol(["artist", "artists", "artistname"]);
  const albumIdx = findCol(["album", "albumname"]);
  const durationIdx = findCol(["durationsecs", "duration", "durationsec", "length", "time"]);
  const pathIdx = findCol(["path", "filepath", "file", "location", "uri", "filename"]);

  const hasKnownHeader =
    idIdx >= 0 || titleIdx >= 0 || artistIdx >= 0 || albumIdx >= 0 || pathIdx >= 0;

  const dataRows = hasKnownHeader ? rows.slice(1) : rows;
  const entries: ImportedPlaylistEntry[] = [];

  for (const cols of dataRows) {
    if (entries.length >= MAX_PLAYLIST_IMPORT_ENTRIES) break;
    const getCell = (idx: number): string | undefined => {
      if (idx < 0 || idx >= cols.length) return undefined;
      const trimmed = cols[idx].trim();
      return trimmed.length > 0 ? trimmed : undefined;
    };

    const entry: ImportedPlaylistEntry = hasKnownHeader
      ? {
          id: getCell(idIdx),
          title: getCell(titleIdx),
          artist: getCell(artistIdx),
          album: getCell(albumIdx),
          durationSecs: parseDurationValue(getCell(durationIdx)),
          path: getCell(pathIdx),
        }
      : {
          title: getCell(0),
          artist: getCell(1),
          album: getCell(2),
          durationSecs: parseDurationValue(getCell(3)),
          path: getCell(4),
        };

    if (entry.id || entry.title || entry.artist || entry.path) {
      entries.push(entry);
    }
  }

  return entries;
}

/**
 * Export tracks to RFC-4180 CSV format.
 */
export function exportCsvPlaylist(tracks: Track[]): string {
  const header = "id,title,artist,album,durationSecs,path";
  const rows = tracks.map((track) =>
    [
      escapeCsvField(track.id),
      escapeCsvField(track.title),
      escapeCsvField(track.artist),
      escapeCsvField(track.album),
      escapeCsvField(Math.max(0, Math.round(track.durationSecs || 0))),
      escapeCsvField(track.path ?? ""),
    ].join(",")
  );
  return `${[header, ...rows].join("\n")}\n`;
}

/**
 * Match imported M3U/CSV entries against the user's library using:
 * 1) exact track ID
 * 2) exact normalized path
 * 3) filename / basename match
 * 4) normalized title + artist match (or unique normalized title if artist omitted)
 */
export function matchImportedEntriesToLibrary(
  entries: ImportedPlaylistEntry[],
  library: Track[]
): PlaylistMatchResult {
  const byId = new Map<string, Track>();
  const byNormPath = new Map<string, Track>();
  const byPathSuffix = new Map<string, Track>();
  const byFilename = new Map<string, Track[]>();
  const byStem = new Map<string, Track[]>();
  const byArtistTitle = new Map<string, Track[]>();
  const byTitle = new Map<string, Track[]>();

  const pushMap = (map: Map<string, Track[]>, key: string, track: Track) => {
    if (!key) return;
    const list = map.get(key);
    if (list) list.push(track);
    else map.set(key, [track]);
  };

  for (const track of library) {
    if (track.id) byId.set(track.id, track);

    if (track.path) {
      const normPath = normalizePath(track.path);
      if (normPath && !byNormPath.has(normPath)) {
        byNormPath.set(normPath, track);
        // Index all proper '/' path suffixes for O(1) suffix matching (avoids O(N*M) scan)
        let slashIdx = normPath.indexOf("/");
        while (slashIdx >= 0 && slashIdx + 1 < normPath.length) {
          const suffix = normPath.slice(slashIdx + 1);
          if (suffix && !byPathSuffix.has(suffix)) {
            byPathSuffix.set(suffix, track);
          }
          slashIdx = normPath.indexOf("/", slashIdx + 1);
        }
      }
      const filename = extractFilename(track.path);
      if (filename) {
        pushMap(byFilename, filename, track);
        const stem = normalizeText(stripExtensionAndTrackNumber(filename));
        if (stem) pushMap(byStem, stem, track);
      }
    }

    const normTitle = normalizeText(track.title);
    const normArtist = normalizeText(track.artist);
    if (normTitle) {
      pushMap(byTitle, normTitle, track);
      if (normArtist) {
        pushMap(byArtistTitle, `${normArtist}::${normTitle}`, track);
      }
    }
  }

  const pickBestCandidate = (
    candidates: Track[] | undefined,
    entry: ImportedPlaylistEntry
  ): Track | null => {
    if (!candidates || candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];

    const entryArtist = normalizeText(entry.artist);
    const entryAlbum = normalizeText(entry.album);

    let narrowed = candidates;
    if (entryArtist) {
      const artistMatches = narrowed.filter((t) => normalizeText(t.artist) === entryArtist);
      if (artistMatches.length > 0) narrowed = artistMatches;
    }
    if (entryAlbum && narrowed.length > 1) {
      const albumMatches = narrowed.filter((t) => normalizeText(t.album) === entryAlbum);
      if (albumMatches.length > 0) narrowed = albumMatches;
    }
    if (typeof entry.durationSecs === "number" && narrowed.length > 1) {
      narrowed = [...narrowed].sort(
        (a, b) =>
          Math.abs((a.durationSecs || 0) - entry.durationSecs!) -
          Math.abs((b.durationSecs || 0) - entry.durationSecs!)
      );
    }

    return narrowed[0] ?? null;
  };

  const matched: Track[] = [];
  const unmatched: ImportedPlaylistEntry[] = [];

  for (const entry of entries) {
    let found: Track | null = null;

    // 1. Exact ID
    if (entry.id && byId.has(entry.id)) {
      found = byId.get(entry.id)!;
    }

    // 2. Exact normalized path
    if (!found && entry.path) {
      const normPath = normalizePath(entry.path);
      if (normPath && byNormPath.has(normPath)) {
        found = byNormPath.get(normPath)!;
      }

      // 2b. O(depth) path suffix match (handles differing mount prefixes like /Volumes/Music/... vs Music/...)
      if (!found && normPath) {
        if (byPathSuffix.has(normPath)) {
          found = byPathSuffix.get(normPath)!;
        } else {
          let slashIdx = normPath.indexOf("/");
          while (slashIdx >= 0 && slashIdx + 1 < normPath.length) {
            const suffix = normPath.slice(slashIdx + 1);
            const hit = byNormPath.get(suffix);
            if (hit) {
              found = hit;
              break;
            }
            slashIdx = normPath.indexOf("/", slashIdx + 1);
          }
        }
      }

      // 3. Filename / stem match
      if (!found) {
        const filename = extractFilename(entry.path);
        found = pickBestCandidate(byFilename.get(filename), entry);
      }
      if (!found) {
        const stem = normalizeText(stripExtensionAndTrackNumber(extractFilename(entry.path)));
        if (stem) {
          found = pickBestCandidate(byStem.get(stem), entry);
        }
      }
    }

    // 4. Normalized artist + title match
    const normTitle = normalizeText(entry.title);
    const normArtist = normalizeText(entry.artist);
    if (!found && normTitle && normArtist) {
      found = pickBestCandidate(byArtistTitle.get(`${normArtist}::${normTitle}`), entry);
    }

    // 4b. Normalized title match (exact artist absent or slight artist mismatch with unique title)
    if (!found && normTitle) {
      const titleCandidates = byTitle.get(normTitle);
      if (titleCandidates && titleCandidates.length > 0) {
        if (!normArtist) {
          found = pickBestCandidate(titleCandidates, entry);
        } else {
          // Check partial artist match (e.g. "Artist feat. X" vs "Artist")
          const partialArtist = titleCandidates.filter((t) => {
            const ta = normalizeText(t.artist);
            return ta.includes(normArtist) || normArtist.includes(ta);
          });
          if (partialArtist.length > 0) {
            found = pickBestCandidate(partialArtist, entry);
          }
        }
      }
    }

    if (found) {
      matched.push(found);
    } else {
      unmatched.push(entry);
    }
  }

  return {
    matched,
    unmatched,
    matchedCount: matched.length,
    totalCount: entries.length,
  };
}

/**
 * Identify duplicate tracks in a playlist by:
 * - identical non-empty track.id, OR
 * - identical normalized title + normalized artist + durationSecs (within ±2s tolerance).
 */
export function findPlaylistDuplicates(tracks: Track[]): PlaylistDuplicateReport {
  const seenById = new Map<string, number>();
  const seenByMeta = new Map<string, { index: number; durationSecs: number }[]>();
  const groupsByCanonical = new Map<number, PlaylistDuplicateGroup>();
  const duplicateIndexSet = new Set<number>();

  const recordDuplicate = (canonicalIndex: number, dupIndex: number, reason: "id" | "metadata") => {
    duplicateIndexSet.add(dupIndex);
    const existing = groupsByCanonical.get(canonicalIndex);
    if (existing) {
      existing.duplicateIndices.push(dupIndex);
    } else {
      groupsByCanonical.set(canonicalIndex, {
        reason,
        canonicalIndex,
        duplicateIndices: [dupIndex],
        track: tracks[canonicalIndex],
      });
    }
  };

  for (let i = 0; i < tracks.length; i++) {
    const track = tracks[i];

    // 1. Check duplicate ID
    if (track.id && seenById.has(track.id)) {
      recordDuplicate(seenById.get(track.id)!, i, "id");
      continue;
    }

    // 2. Check normalized title + artist + duration (±2s)
    const normTitle = normalizeText(track.title);
    const normArtist = normalizeText(track.artist);
    const metaKey = normTitle && normArtist ? `${normArtist}::${normTitle}` : "";
    const dur = Math.round(track.durationSecs || 0);

    let matchedCanonical: number | null = null;
    if (metaKey) {
      const prior = seenByMeta.get(metaKey);
      if (prior) {
        const hit = prior.find((item) => Math.abs(item.durationSecs - dur) <= 2);
        if (hit) {
          matchedCanonical = hit.index;
        }
      }
    }

    if (matchedCanonical !== null) {
      recordDuplicate(matchedCanonical, i, "metadata");
      continue;
    }

    if (track.id) {
      seenById.set(track.id, i);
    }
    if (metaKey) {
      const prior = seenByMeta.get(metaKey);
      if (prior) prior.push({ index: i, durationSecs: dur });
      else seenByMeta.set(metaKey, [{ index: i, durationSecs: dur }]);
    }
  }

  const duplicateIndices = Array.from(duplicateIndexSet).sort((a, b) => a - b);
  const uniqueTracks = tracks.filter((_, idx) => !duplicateIndexSet.has(idx));
  const duplicates = Array.from(groupsByCanonical.values()).sort(
    (a, b) => a.canonicalIndex - b.canonicalIndex
  );

  return {
    duplicates,
    duplicateIndices,
    uniqueTracks,
  };
}
