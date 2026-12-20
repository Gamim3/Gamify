import type { Album, ServerConfig, Track } from "../types/music";

function resolveCompanionBase(serverConfig: ServerConfig): string {
  const raw = (serverConfig.companionUrl ?? "").trim().replace(/\/+$/, "");
  if (raw) {
    if (raw === "same-origin" && typeof window !== "undefined") {
      return window.location.origin;
    }
    return raw;
  }
  const nav = (serverConfig.navidromeUrl ?? "").trim().replace(/\/+$/, "");
  if (nav && typeof window !== "undefined" && nav === window.location.origin) {
    return window.location.origin;
  }
  return "";
}

export type AlbumCompletionStatus = "complete" | "incomplete" | "overcomplete";

export interface MissingAlbumTrack {
  trackNumber: number;
  discNumber: number;
  title: string;
  artist: string;
  youtubeQuery: string;
}

export interface DuplicateAlbumTrack {
  id: string;
  title: string;
  trackNumber?: number;
  discNumber?: number;
  path?: string;
  suffix?: string;
  bitrateKbps?: number;
  durationSecs?: number;
  keptId?: string;
  keptTitle?: string;
  keptPath?: string;
  keptSuffix?: string;
  keptBitrateKbps?: number;
  reason: string;
}

export interface AlbumCompletionReport {
  status: AlbumCompletionStatus;
  expectedCount: number;
  actualCount: number;
  officialAlbumName?: string;
  officialSource: "itunes" | "local_heuristic";
  missingTracks: MissingAlbumTrack[];
  duplicateTracks: DuplicateAlbumTrack[];
}

export interface MultiAlbumGroup {
  key: string;
  canonicalName: string;
  canonicalArtist: string;
  albums: Album[];
  totalTracks: number;
}

export interface TrackHealthSummary {
  albumStatus: AlbumCompletionStatus;
  albumActualCount: number;
  albumExpectedCount: number;
  missingTrackCount: number;
  duplicateTrackCount: number;
  multiAlbumCount: number;
  missingBpm: boolean;
  missingGenre: boolean;
  missingYear: boolean;
  missingCover: boolean;
}

export function normalizeAlbumOrTitle(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\((deluxe|expanded|remastered|special|bonus|collector|anniversary|explicit|clean|disc\s*\d+|cd\s*\d+)[^)]*\)/gi, "")
    .replace(/\[(deluxe|expanded|remastered|special|bonus|collector|anniversary|explicit|clean|disc\s*\d+|cd\s*\d+)[^\]]*\]/gi, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function qualityScore(t: Track): number {
  const ext = (
    t.suffix ||
    (t.path ? t.path.split(".").pop() : "") ||
    ""
  ).toLowerCase();
  // Strict priority: Lossless > Modern Lossy > Legacy Compressed, then bit depth / sample rate / bitrate
  let tier = 500_000;
  if (["flac", "alac", "wav", "aiff", "wv", "ape", "dsf", "dff"].includes(ext)) {
    tier = 3_000_000;
  } else if (["opus", "aac", "m4a", "ogg", "mpc"].includes(ext)) {
    tier = 2_000_000;
  } else if (["mp3", "wma", "webm"].includes(ext)) {
    tier = 1_000_000;
  }
  const bitDepth = (t.bitDepth ?? 0) * 2_000;
  const sampleRate = Math.floor((t.sampleRateHz ?? 0) / 100);
  const bitrate = (t.bitrateKbps ?? 0) * 10;
  const sizeKb = Math.min(50_000, Math.floor((t.sizeBytes ?? 0) / 1024));
  return tier + bitDepth + sampleRate + bitrate + sizeKb;
}

/**
 * Instant client-side album completion analysis (works offline & in Local Library Only mode).
 * Detects track-number gaps (incomplete) and duplicate track numbers/titles (overcomplete).
 * Prefers keeping the higher-quality copy and marks the lower-quality duplicate for removal.
 */
export function analyzeAlbumCompletionLocal(
  album: Pick<Album, "name" | "artist" | "songCount">,
  tracks: Track[]
): AlbumCompletionReport {
  const actualCount = tracks.length;
  const duplicateTracks: DuplicateAlbumTrack[] = [];
  const missingTracks: MissingAlbumTrack[] = [];

  // Sort highest-quality first so the kept copy is always the best available file
  const sortedByQuality = [...tracks].sort((a, b) => qualityScore(b) - qualityScore(a));

  const seenNum = new Map<string, Track>();
  const seenTitle = new Map<string, Track>();
  const presentNums = new Set<string>();
  const maxByDisc = new Map<number, number>();

  for (const t of sortedByQuality) {
    const disc = t.discNumber && t.discNumber > 0 ? t.discNumber : 1;
    const num = t.trackNumber && t.trackNumber > 0 ? t.trackNumber : 0;
    const normTitle = normalizeAlbumOrTitle(t.title);

    if (num > 0) {
      const key = `${disc}:${num}`;
      presentNums.add(key);
      maxByDisc.set(disc, Math.max(maxByDisc.get(disc) ?? 0, num));
      const kept = seenNum.get(key);
      if (kept) {
        duplicateTracks.push({
          id: t.id,
          title: t.title,
          trackNumber: num,
          discNumber: disc,
          path: t.path,
          suffix: t.suffix,
          bitrateKbps: t.bitrateKbps,
          durationSecs: t.durationSecs,
          keptId: kept.id,
          keptTitle: kept.title,
          keptPath: kept.path,
          keptSuffix: kept.suffix,
          keptBitrateKbps: kept.bitrateKbps,
          reason: `Duplicate track #${num} (keeping "${kept.title}")`,
        });
        continue;
      }
      seenNum.set(key, t);
    }

    if (normTitle) {
      const kept = seenTitle.get(normTitle);
      if (kept && kept.id !== t.id) {
        duplicateTracks.push({
          id: t.id,
          title: t.title,
          trackNumber: t.trackNumber,
          discNumber: disc,
          path: t.path,
          suffix: t.suffix,
          bitrateKbps: t.bitrateKbps,
          durationSecs: t.durationSecs,
          keptId: kept.id,
          keptTitle: kept.title,
          keptPath: kept.path,
          keptSuffix: kept.suffix,
          keptBitrateKbps: kept.bitrateKbps,
          reason: `Duplicate title (keeping "${kept.title}")`,
        });
      } else {
        seenTitle.set(normTitle, t);
      }
    }
  }

  let expectedFromGaps = 0;
  for (const [disc, maxNum] of maxByDisc.entries()) {
    expectedFromGaps += maxNum;
    for (let n = 1; n <= maxNum; n++) {
      if (!presentNums.has(`${disc}:${n}`)) {
        missingTracks.push({
          trackNumber: n,
          discNumber: disc,
          title: `Track ${n}`,
          artist: album.artist,
          youtubeQuery: `${album.artist} ${album.name} track ${n}`,
        });
      }
    }
  }

  const expectedCount = Math.max(expectedFromGaps, album.songCount || actualCount, actualCount);
  const status: AlbumCompletionStatus =
    duplicateTracks.length > 0
      ? "overcomplete"
      : missingTracks.length > 0 || (album.songCount > 0 && actualCount < album.songCount)
        ? "incomplete"
        : "complete";

  return {
    status,
    expectedCount,
    actualCount,
    officialSource: "local_heuristic",
    missingTracks,
    duplicateTracks,
  };
}

/**
 * Detects duplicate or split albums across the library (same normalized album + artist).
 */
export function detectMultiAlbums(albums: Album[]): MultiAlbumGroup[] {
  const byKey = new Map<string, Album[]>();
  for (const alb of albums) {
    const normName = normalizeAlbumOrTitle(alb.name);
    const normArtist = normalizeAlbumOrTitle(alb.artist);
    if (!normName) continue;
    const key = `${normArtist}::${normName}`;
    const list = byKey.get(key) ?? [];
    list.push(alb);
    byKey.set(key, list);
  }

  const groups: MultiAlbumGroup[] = [];
  for (const [key, list] of byKey.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => (b.songCount || 0) - (a.songCount || 0));
    groups.push({
      key,
      canonicalName: sorted[0].name,
      canonicalArtist: sorted[0].artist,
      albums: sorted,
      totalTracks: sorted.reduce((acc, a) => acc + (a.songCount || 0), 0),
    });
  }

  return groups.sort((a, b) => b.albums.length - a.albums.length || b.totalTracks - a.totalTracks);
}

/**
 * Summarizes album completion, duplicate-album presence, and tag/BPM completeness for a single track.
 */
export function analyzeTrackHealth(
  track: Track,
  allAlbums: Album[],
  allTracks: Track[]
): TrackHealthSummary {
  const albumTracks = allTracks.filter(
    (t) =>
      (track.albumId && t.albumId === track.albumId) ||
      (t.album.trim().toLowerCase() === track.album.trim().toLowerCase() &&
        t.artist.trim().toLowerCase() === track.artist.trim().toLowerCase())
  );
  const matchedAlbum = allAlbums.find(
    (a) =>
      (track.albumId && a.id === track.albumId) ||
      a.name.trim().toLowerCase() === track.album.trim().toLowerCase()
  );
  const report = analyzeAlbumCompletionLocal(
    matchedAlbum ?? { name: track.album, artist: track.artist, songCount: albumTracks.length },
    albumTracks.length > 0 ? albumTracks : [track]
  );

  const normName = normalizeAlbumOrTitle(track.album);
  const normArtist = normalizeAlbumOrTitle(track.artist);
  const multiAlbumCount = normName
    ? allAlbums.filter(
        (a) =>
          normalizeAlbumOrTitle(a.name) === normName &&
          normalizeAlbumOrTitle(a.artist) === normArtist
      ).length
    : 1;

  return {
    albumStatus: report.status,
    albumActualCount: report.actualCount,
    albumExpectedCount: report.expectedCount,
    missingTrackCount: report.missingTracks.length,
    duplicateTrackCount: report.duplicateTracks.length,
    multiAlbumCount,
    missingBpm: !track.bpm || track.bpm <= 0,
    missingGenre: !track.genre || !track.genre.trim(),
    missingYear: !track.year || track.year <= 0,
    missingCover: !track.coverArtUrl,
  };
}

function companionHeaders(serverConfig: ServerConfig): { base: string; headers: Record<string, string> } {
  const base = resolveCompanionBase(serverConfig);
  if (!base) {
    throw new Error("Gamify Connect server is not configured");
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (serverConfig.username && serverConfig.password) {
    headers["X-Emify-User"] = serverConfig.username;
    headers["X-Emify-Pass"] = serverConfig.password;
  }
  return { base, headers };
}

export async function checkAlbumCompletionRemote(
  serverConfig: ServerConfig,
  album: Pick<Album, "name" | "artist">,
  tracks: Track[]
): Promise<AlbumCompletionReport> {
  const { base, headers } = companionHeaders(serverConfig);
  const res = await fetch(`${base}/api/v1/library/album-completion`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      albumName: album.name,
      artist: album.artist,
      tracks: tracks.map((t) => ({
        id: t.id,
        title: t.title,
        trackNumber: t.trackNumber,
        discNumber: t.discNumber,
        path: t.path,
        suffix: t.suffix,
        bitrateKbps: t.bitrateKbps,
        bitDepth: t.bitDepth,
        sampleRateHz: t.sampleRateHz,
        sizeBytes: t.sizeBytes,
      })),
    }),
  });
  if (!res.ok) {
    throw new Error((await res.text().catch(() => "")) || `HTTP ${res.status}`);
  }
  const report = (await res.json()) as AlbumCompletionReport;
  // Enrich remote duplicate entries with local codec/bitrate/duration & kept-copy metadata
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const localRep = analyzeAlbumCompletionLocal({ ...album, songCount: tracks.length }, tracks);
  const localById = new Map(localRep.duplicateTracks.map((d) => [d.id, d]));
  report.duplicateTracks = report.duplicateTracks.map((dt) => {
    const src = byId.get(dt.id);
    const localMatch = localById.get(dt.id);
    return {
      ...localMatch,
      ...dt,
      suffix: dt.suffix ?? src?.suffix,
      bitrateKbps: dt.bitrateKbps ?? src?.bitrateKbps,
      durationSecs: dt.durationSecs ?? src?.durationSecs,
      discNumber: dt.discNumber ?? src?.discNumber,
      path: dt.path ?? src?.path,
    };
  });
  return report;
}

export async function completeAlbumViaYubal(
  _serverConfig: ServerConfig,
  _albumName: string,
  _artist: string,
  _missingTracks: MissingAlbumTrack[],
  _format = "opus"
): Promise<{ queued: number; failed: string[] }> {
  throw new Error(
    "External media downloaders are disabled in public Gamify builds."
  );
}

export async function fixOvercompleteAlbumRemote(
  serverConfig: ServerConfig,
  paths: string[]
): Promise<{ moved: number; errors: string[] }> {
  const { base, headers } = companionHeaders(serverConfig);
  const res = await fetch(`${base}/api/v1/library/fix-overcomplete`, {
    method: "POST",
    headers,
    body: JSON.stringify({ paths }),
  });
  if (!res.ok) {
    throw new Error((await res.text().catch(() => "")) || `HTTP ${res.status}`);
  }
  return (await res.json()) as { moved: number; errors: string[] };
}

export async function tagTracksRemote(
  serverConfig: ServerConfig,
  mode: "full" | "bpm",
  tracks: Array<Pick<Track, "path" | "artist" | "album" | "title">>
): Promise<{
  tagged: number;
  skipped: number;
  results: Array<{ path: string; status: string; bpm?: number; message?: string }>;
}> {
  const { base, headers } = companionHeaders(serverConfig);
  const validTracks = tracks
    .filter((t) => Boolean(t.path && t.path.trim()))
    .map((t) => ({
      path: t.path!,
      artist: t.artist,
      album: t.album,
      title: t.title,
    }));
  if (validTracks.length === 0) {
    throw new Error("No tracks with server file paths available to tag");
  }
  const res = await fetch(`${base}/api/v1/library/tag-tracks`, {
    method: "POST",
    headers,
    body: JSON.stringify({ mode, tracks: validTracks }),
  });
  if (!res.ok) {
    throw new Error((await res.text().catch(() => "")) || `HTTP ${res.status}`);
  }
  return (await res.json()) as {
    tagged: number;
    skipped: number;
    results: Array<{ path: string; status: string; bpm?: number; message?: string }>;
  };
}

export interface WriteTrackTagsItem {
  path: string;
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  genre?: string;
  mood?: string;
  bpm?: number;
  year?: number;
  compilation?: boolean;
  clearAlbumMbid?: boolean;
  clearArtistMbid?: boolean;
}

export interface PicardTrackCandidate {
  position: number;
  title: string;
  artist: string;
  durationMs?: number;
}

export interface PicardReleaseCandidate {
  id: string;
  source: "musicbrainz" | "itunes";
  title: string;
  albumArtist: string;
  isCompilation: boolean;
  year?: number;
  country?: string;
  genre?: string;
  coverUrl?: string;
  score: number;
  trackCount: number;
  tracks: PicardTrackCandidate[];
}

export async function writeTrackTagsRemote(
  serverConfig: ServerConfig,
  tracks: WriteTrackTagsItem[]
): Promise<{ updated: number; skipped: number; errors: string[] }> {
  const { base, headers } = companionHeaders(serverConfig);
  const valid = tracks.filter((t) => Boolean(t.path && t.path.trim()));
  if (valid.length === 0) {
    throw new Error("No tracks with server file paths available to write");
  }
  const res = await fetch(`${base}/api/v1/library/write-tags`, {
    method: "POST",
    headers,
    body: JSON.stringify({ tracks: valid }),
  });
  if (!res.ok) {
    throw new Error((await res.text().catch(() => "")) || `HTTP ${res.status}`);
  }
  return (await res.json()) as { updated: number; skipped: number; errors: string[] };
}

export async function picardAlbumLookupRemote(
  serverConfig: ServerConfig,
  album: string,
  artist?: string,
  trackCount?: number
): Promise<PicardReleaseCandidate[]> {
  const { base, headers } = companionHeaders(serverConfig);
  const res = await fetch(`${base}/api/v1/library/picard-lookup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ album, artist, trackCount }),
  });
  if (!res.ok) {
    throw new Error((await res.text().catch(() => "")) || `HTTP ${res.status}`);
  }
  return (await res.json()) as PicardReleaseCandidate[];
}

export async function mergeMultiAlbumsRemote(
  serverConfig: ServerConfig,
  targetAlbumName: string,
  targetAlbumArtist: string,
  trackPaths: string[],
  compilation?: boolean
): Promise<{ updated: number; errors: string[] }> {
  const { base, headers } = companionHeaders(serverConfig);
  const res = await fetch(`${base}/api/v1/library/merge-albums`, {
    method: "POST",
    headers,
    body: JSON.stringify({ targetAlbumName, targetAlbumArtist, trackPaths, compilation }),
  });
  if (!res.ok) {
    throw new Error((await res.text().catch(() => "")) || `HTTP ${res.status}`);
  }
  return (await res.json()) as { updated: number; errors: string[] };
}

export const IGNORED_DUPLICATE_ARTISTS_STORAGE_KEY = "gamify_ignored_duplicate_artists_v1";

export function loadIgnoredDuplicateArtists(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(IGNORED_DUPLICATE_ARTISTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function saveIgnoredDuplicateArtists(keys: string[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(IGNORED_DUPLICATE_ARTISTS_STORAGE_KEY, JSON.stringify([...new Set(keys)]));
  } catch {
    // ignore storage errors
  }
}

export interface DuplicateArtistVariant {
  name: string;
  artistIds: string[];
  trackCount: number;
}

export interface DuplicateArtistGroup {
  key: string;
  suggestedName: string;
  variants: DuplicateArtistVariant[];
  tracks: Track[];
  reason: string;
}

/**
 * Normalizes an artist name into a canonical Unicode-agnostic fingerprint so
 * subtle duplicates like `half·alive` (U+00B7) vs `half•alive` (U+2022),
 * smart apostrophes, diacritics, dashes, or whitespace mismatches group together.
 */
export function normalizeArtistFingerprint(raw: string): string {
  const nfkd = (raw || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const normalizedAmp = nfkd.replace(/\s*&\s*/g, " and ");
  const stripped = normalizedAmp
    .replace(/[·•∙⋅・‧·'’`´"“”\-–—_./\\,:;!?()[\]{}]+/g, "")
    .replace(/\s+/g, "");
  return stripped.trim();
}

export function detectDuplicateArtists(
  tracks: Track[],
  artists: Array<{ id: string; name: string; albumCount?: number }> = [],
  ignoredKeys?: ReadonlySet<string>
): DuplicateArtistGroup[] {
  const byKey = new Map<
    string,
    {
      variants: Map<string, { name: string; artistIds: Set<string>; trackCount: number }>;
      distinctIds: Set<string>;
      tracks: Track[];
      trackIds: Set<string>;
    }
  >();

  const ensureGroup = (rawName: string) => {
    const trimmed = (rawName || "").trim();
    if (!trimmed) return null;
    const fp = normalizeArtistFingerprint(trimmed);
    if (!fp || fp === "variousartists" || fp === "unknownartist") return null;
    if (ignoredKeys?.has(fp)) return null;
    let entry = byKey.get(fp);
    if (!entry) {
      entry = {
        variants: new Map(),
        distinctIds: new Set(),
        tracks: [],
        trackIds: new Set(),
      };
      byKey.set(fp, entry);
    }
    return { fp, trimmed, entry };
  };

  for (const artist of artists) {
    const res = ensureGroup(artist.name);
    if (!res) continue;
    const { trimmed, entry } = res;
    let v = entry.variants.get(trimmed);
    if (!v) {
      v = { name: trimmed, artistIds: new Set(), trackCount: 0 };
      entry.variants.set(trimmed, v);
    }
    if (artist.id) {
      v.artistIds.add(artist.id);
      entry.distinctIds.add(artist.id);
    }
  }

  for (const track of tracks) {
    const rawNames = [track.artist, track.albumArtist].filter(
      (n): n is string => Boolean(n && n.trim())
    );
    const seenFpForTrack = new Set<string>();
    for (const rawName of rawNames) {
      const res = ensureGroup(rawName);
      if (!res) continue;
      const { fp, trimmed, entry } = res;
      let v = entry.variants.get(trimmed);
      if (!v) {
        v = { name: trimmed, artistIds: new Set(), trackCount: 0 };
        entry.variants.set(trimmed, v);
      }
      if (track.artistId && rawName === track.artist) {
        v.artistIds.add(track.artistId);
        entry.distinctIds.add(track.artistId);
      }
      if (!seenFpForTrack.has(fp)) {
        seenFpForTrack.add(fp);
        v.trackCount += 1;
        if (!entry.trackIds.has(track.id)) {
          entry.trackIds.add(track.id);
          entry.tracks.push(track);
        }
      }
    }
  }

  const results: DuplicateArtistGroup[] = [];
  for (const [key, entry] of byKey.entries()) {
    const variants: DuplicateArtistVariant[] = Array.from(entry.variants.values())
      .map((v) => ({
        name: v.name,
        artistIds: Array.from(v.artistIds),
        trackCount: v.trackCount,
      }))
      .sort((a, b) => b.trackCount - a.trackCount || a.name.localeCompare(b.name));

    const hasMultipleSpellings = variants.length >= 2;
    const hasMultipleIds = entry.distinctIds.size >= 2;
    if (!hasMultipleSpellings && !hasMultipleIds) continue;
    if (entry.tracks.length === 0) continue;

    const reason = hasMultipleSpellings
      ? `Split across ${variants.length} spellings (${variants.map((v) => v.name).join(" vs ")})`
      : `Split across ${entry.distinctIds.size} server artist IDs (mismatched MusicBrainz Artist ID)`;

    results.push({
      key,
      suggestedName: variants[0]?.name ?? "",
      variants,
      tracks: entry.tracks,
      reason,
    });
  }

  return results.sort((a, b) => b.tracks.length - a.tracks.length || a.key.localeCompare(b.key));
}
