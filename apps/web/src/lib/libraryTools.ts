import type { Album, ServerConfig, Track } from "../types/music";
import { companionAuthHeaders } from "../store/clientContext";
import { isCompoundBandName, splitArtistString } from "./artistSplitter";
import { resolveCanonicalArtistKeys } from "./smartQueueFlowEngine";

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
    ...companionAuthHeaders(serverConfig),
  };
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
    const raw = (await res.text().catch(() => "")).trim();
    const isHtml = /^<!doctype|^<html/i.test(raw);
    throw new Error(
      isHtml || !raw ? `HTTP ${res.status} (${res.statusText || "Gateway timeout"})` : raw
    );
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
    const raw = (await res.text().catch(() => "")).trim();
    const isHtml = /^<!doctype|^<html/i.test(raw);
    throw new Error(
      isHtml || !raw ? `HTTP ${res.status} (${res.statusText || "Gateway timeout"})` : raw
    );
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
  results: Array<{
    path: string;
    status: string;
    bpm?: number;
    genre?: string;
    genres?: string[];
    year?: number;
    message?: string;
  }>;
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
    const raw = (await res.text().catch(() => "")).trim();
    const isHtml = /^<!doctype|^<html/i.test(raw);
    throw new Error(
      isHtml || !raw ? `HTTP ${res.status} (${res.statusText || "Gateway timeout"})` : raw
    );
  }
  return (await res.json()) as {
    tagged: number;
    skipped: number;
    results: Array<{
    path: string;
    status: string;
    bpm?: number;
    genre?: string;
    genres?: string[];
    year?: number;
    message?: string;
  }>;
  };
}

export interface WriteTrackTagsItem {
  path: string;
  title?: string;
  artist?: string;
  artistsList?: string[];
  album?: string;
  albumArtist?: string;
  albumArtistsList?: string[];
  genre?: string;
  mood?: string;
  bpm?: number;
  year?: number;
  compilation?: boolean;
  clearAlbumMbid?: boolean;
  clearArtistMbid?: boolean;
  replaceAliases?: string[];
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

export interface TagSnapshot {
  title?: string;
  artist?: string;
  artistsList?: string[];
  album?: string;
  albumArtist?: string;
  albumArtistsList?: string[];
  genre?: string;
  mood?: string;
  bpm?: number;
  year?: number;
  compilation?: boolean;
}

export interface TagDiffEntry {
  filePath: string;
  before: TagSnapshot;
  after: TagSnapshot;
}

export interface TagJournalBatch {
  id: string;
  operation: string;
  summary: string;
  trackCount: number;
  createdAt: number;
  rolledBackAt?: number;
}

export interface TagJournalRollbackResult {
  batchId: string;
  restored: number;
  movedBack: number;
  errors: string[];
  scanTriggered: boolean;
}

export interface AcoustIdCandidate {
  score: number;
  recordingId: string;
  title: string;
  artist: string;
  album?: string;
  releaseId?: string;
  year?: number;
  durationSec?: number;
}

export interface AcoustIdLookupInput {
  path?: string;
  trackId?: string;
  artist?: string;
  album?: string;
  title?: string;
  durationSec?: number;
  apiKey?: string;
}

export interface AcoustIdLookupResult {
  acoustidAvailable: boolean;
  resolvedPath?: string;
  durationSec?: number;
  fingerprintPreview?: string;
  candidates: AcoustIdCandidate[];
  message?: string;
}

function generateClientTagBatchId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/[^a-zA-Z0-9_-]/g, "")
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`.slice(0, 96);
}

export async function writeTrackTagsRemote(
  serverConfig: ServerConfig,
  tracks: WriteTrackTagsItem[],
  options?: { skipScan?: boolean; dryRun?: boolean; summary?: string; batchId?: string }
): Promise<{
  updated: number;
  skipped: number;
  errors: string[];
  scanTriggered?: boolean;
  batchId?: string;
  dryRun?: boolean;
  diffs?: TagDiffEntry[];
}> {
  const { base, headers } = companionHeaders(serverConfig);
  const valid = tracks.filter((t) => Boolean(t.path && t.path.trim()));
  if (valid.length === 0) {
    throw new Error("No tracks with server file paths available to write");
  }
  const CHUNK_SIZE = 50;
  let totalUpdated = 0;
  let totalSkipped = 0;
  const allErrors: string[] = [];
  const allDiffs: TagDiffEntry[] = [];
  let scanTriggered = false;
  let lastBatchId: string | undefined;
  const sharedBatchId = options?.dryRun
    ? undefined
    : options?.batchId?.trim() ||
      (valid.length > CHUNK_SIZE ? generateClientTagBatchId("wt") : undefined);

  for (let i = 0; i < valid.length; i += CHUNK_SIZE) {
    const chunk = valid.slice(i, i + CHUNK_SIZE);
    const isLastChunk = i + CHUNK_SIZE >= valid.length;
    const skipScan = options?.dryRun ? true : options?.skipScan ? true : !isLastChunk;
    const res = await fetch(`${base}/api/v1/library/write-tags`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tracks: chunk,
        skipScan,
        dryRun: Boolean(options?.dryRun),
        summary: options?.summary,
        ...(sharedBatchId ? { batchId: sharedBatchId } : {}),
      }),
    });
    if (!res.ok) {
      throw new Error((await res.text().catch(() => "")) || `HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      updated: number;
      skipped: number;
      errors: string[];
      scanTriggered?: boolean;
      batchId?: string;
      dryRun?: boolean;
      diffs?: TagDiffEntry[];
    };
    totalUpdated += data.updated ?? 0;
    totalSkipped += data.skipped ?? 0;
    if (Array.isArray(data.errors) && data.errors.length > 0) {
      allErrors.push(...data.errors);
    }
    if (Array.isArray(data.diffs) && data.diffs.length > 0) {
      allDiffs.push(...data.diffs);
    }
    if (data.batchId) lastBatchId = data.batchId;
    if (data.scanTriggered) scanTriggered = true;
  }

  return {
    updated: totalUpdated,
    skipped: totalSkipped,
    errors: allErrors,
    scanTriggered,
    batchId: lastBatchId,
    dryRun: Boolean(options?.dryRun),
    diffs: allDiffs,
  };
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
    const raw = (await res.text().catch(() => "")).trim();
    const isHtml = /^<!doctype|^<html/i.test(raw);
    throw new Error(
      isHtml || !raw ? `HTTP ${res.status} (${res.statusText || "Gateway timeout"})` : raw
    );
  }
  return (await res.json()) as PicardReleaseCandidate[];
}

export async function mergeMultiAlbumsRemote(
  serverConfig: ServerConfig,
  targetAlbumName: string,
  targetAlbumArtist: string,
  trackPaths: string[],
  compilation?: boolean,
  options?: { skipScan?: boolean; dryRun?: boolean; summary?: string; batchId?: string }
): Promise<{
  updated: number;
  moved?: number;
  errors: string[];
  batchId?: string;
  dryRun?: boolean;
  diffs?: TagDiffEntry[];
}> {
  const { base, headers } = companionHeaders(serverConfig);
  const validPaths = Array.from(new Set(trackPaths.map((p) => p.trim()).filter(Boolean)));
  if (validPaths.length === 0) {
    return { updated: 0, moved: 0, errors: [], dryRun: Boolean(options?.dryRun), diffs: [] };
  }
  const CHUNK_SIZE = 200;
  let totalUpdated = 0;
  let totalMoved = 0;
  const allErrors: string[] = [];
  const allDiffs: TagDiffEntry[] = [];
  let lastBatchId: string | undefined;
  const sharedBatchId = options?.dryRun
    ? undefined
    : options?.batchId?.trim() ||
      (validPaths.length > CHUNK_SIZE ? generateClientTagBatchId("ma") : undefined);

  for (let i = 0; i < validPaths.length; i += CHUNK_SIZE) {
    const chunk = validPaths.slice(i, i + CHUNK_SIZE);
    const isLastChunk = i + CHUNK_SIZE >= validPaths.length;
    const skipScan = options?.dryRun ? true : options?.skipScan ? true : !isLastChunk;
    const res = await fetch(`${base}/api/v1/library/merge-albums`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        targetAlbumName,
        targetAlbumArtist,
        trackPaths: chunk,
        compilation,
        skipScan,
        dryRun: Boolean(options?.dryRun),
        ...(options?.summary ? { summary: options.summary } : {}),
        ...(sharedBatchId ? { batchId: sharedBatchId } : {}),
      }),
    });
    if (!res.ok) {
      throw new Error((await res.text().catch(() => "")) || `HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      updated: number;
      moved?: number;
      errors: string[];
      batchId?: string;
      dryRun?: boolean;
      diffs?: TagDiffEntry[];
    };
    totalUpdated += data.updated ?? 0;
    totalMoved += data.moved ?? 0;
    if (Array.isArray(data.errors) && data.errors.length > 0) {
      allErrors.push(...data.errors);
    }
    if (Array.isArray(data.diffs) && data.diffs.length > 0) {
      allDiffs.push(...data.diffs);
    }
    if (data.batchId) lastBatchId = data.batchId;
  }

  return {
    updated: totalUpdated,
    moved: totalMoved,
    errors: allErrors,
    batchId: lastBatchId,
    dryRun: Boolean(options?.dryRun),
    diffs: allDiffs,
  };
}

export async function fetchTagJournalRemote(
  serverConfig: ServerConfig
): Promise<TagJournalBatch[]> {
  const { base, headers } = companionHeaders(serverConfig);
  const res = await fetch(`${base}/api/v1/library/tag-journal`, {
    method: "GET",
    headers,
  });
  if (!res.ok) {
    const raw = (await res.text().catch(() => "")).trim();
    const isHtml = /^<!doctype|^<html/i.test(raw);
    throw new Error(
      isHtml || !raw ? `HTTP ${res.status} (${res.statusText || "Gateway timeout"})` : raw
    );
  }
  const data = (await res.json()) as { batches?: TagJournalBatch[] };
  return Array.isArray(data.batches) ? data.batches : [];
}

export async function rollbackTagJournalRemote(
  serverConfig: ServerConfig,
  batchId: string
): Promise<TagJournalRollbackResult> {
  const { base, headers } = companionHeaders(serverConfig);
  const res = await fetch(
    `${base}/api/v1/library/tag-journal/${encodeURIComponent(batchId)}/rollback`,
    {
      method: "POST",
      headers,
    }
  );
  if (!res.ok) {
    const raw = (await res.text().catch(() => "")).trim();
    const isHtml = /^<!doctype|^<html/i.test(raw);
    throw new Error(
      isHtml || !raw ? `HTTP ${res.status} (${res.statusText || "Gateway timeout"})` : raw
    );
  }
  return (await res.json()) as TagJournalRollbackResult;
}

export async function acoustIdLookupRemote(
  serverConfig: ServerConfig,
  input: string | AcoustIdLookupInput,
  apiKey?: string
): Promise<AcoustIdLookupResult> {
  const { base, headers } = companionHeaders(serverConfig);
  const payload: AcoustIdLookupInput =
    typeof input === "string"
      ? { path: input, ...(apiKey ? { apiKey } : {}) }
      : { ...input, ...(apiKey ? { apiKey } : {}) };
  const res = await fetch(`${base}/api/v1/library/acoustid-lookup`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const raw = (await res.text().catch(() => "")).trim();
    const isHtml = /^<!doctype|^<html/i.test(raw);
    throw new Error(
      isHtml || !raw ? `HTTP ${res.status} (${res.statusText || "Gateway timeout"})` : raw
    );
  }
  return (await res.json()) as AcoustIdLookupResult;
}

// ---------------------------------------------------------------------------
// v2.7.1 Upgrade #12: Album Edition & Codec Version Grouping
// ---------------------------------------------------------------------------

/**
 * Matches numbered volume / part / disc / chapter / side identifiers that MUST NEVER be
 * stripped or merged across sibling albums (`Vol. 1` vs `Vol. 2`, `Part I` vs `Part II`,
 * `Disc 1` vs `Disc 2`, `CD 1` vs `CD 2`, `Side A` vs `Side B`).
 */
const VOLUME_PART_DISC_REGEX =
  /\b(?:vol(?:ume)?\.?\s*(?:\d+|[ivxlcdm]+)|part\s*(?:\d+|[ivxlcdm]+)|pt\.?\s*(?:\d+|[ivxlcdm]+)|disc\s*(?:\d+|[ivxlcdm]+)|cd\s*\d+|side\s*[a-d]|act\s*(?:\d+|[ivxlcdm]+)|chapter\s*(?:\d+|[ivxlcdm]+)|book\s*(?:\d+|[ivxlcdm]+))\b/i;

const EDITION_INNER_CLAUSE_REGEX =
  /^(?:(?:super\s+)?deluxe(?:\s+(?:edition|version))?|expanded(?:\s+(?:edition|version))?|remaster(?:ed)?(?:\s+\d{4})?(?:\s+(?:edition|version))?|\d{4}\s+remaster(?:ed)?(?:\s+(?:edition|version))?|anniversary(?:\s+(?:edition|version))?|\d+(?:th|st|nd|rd)\s+anniversary(?:\s+(?:edition|version|remaster(?:ed)?))?|special(?:\s+(?:edition|version))?|bonus\s+track(?:s)?(?:\s+(?:edition|version))?|with\s+bonus\s+track(?:s)?|collector'?s(?:\s+(?:edition|version))?|limited(?:\s+(?:edition|version))?|complete(?:\s+(?:edition|version))?|instrumental(?:\s+(?:edition|version))?|hi-?res(?:\s+(?:audio|edition|flac|wav|\d{2}-?bit(?:\/\d+(?:\.\d+)?\s*khz)?))?|\d{2}-?bit(?:\s*\/\s*\d+(?:\.\d+)?\s*khz)?(?:\s+(?:flac|wav|alac|aiff|hi-?res|remaster(?:ed)?))?|lossless|lossy|compressed|flac|wav|wave|aiff?|alac|opus|mp3(?:\s*\d{2,3}\s*k(?:bps)?)?|m4a|aac(?:\s*\d{2,3}\s*k(?:bps)?)?|ogg|vorbis|wma|dsd|dsf|\d{2,3}\s*kbps|v0|v2|web(?:\s+rip)?|cd(?:\s+rip)?|vinyl(?:\s+rip)?|explicit(?:\s+version)?|clean(?:\s+version)?|japan(?:ese)?(?:\s+(?:edition|bonus\s+track(?:s)?))?|international\s+edition|tour\s+edition|platinum\s+edition|gold\s+edition|director'?s\s+cut|extended(?:\s+(?:edition|version))?|standard(?:\s+(?:edition|version))?|digital\s+(?:deluxe|edition))$/i;

const EDITION_LEADING_KEYWORD_REGEX =
  /^(?:(?:super\s+)?deluxe|expanded|remaster(?:ed)?(?:\s+\d{4})?|\d{4}\s+remaster(?:ed)?|anniversary|\d+(?:th|st|nd|rd)\s+anniversary|special\s+edition|bonus\s+track(?:s)?|collector'?s(?:\s+edition)?|limited\s+edition|complete\s+edition|instrumental|hi-?res|lossless|lossy|flac|wav|wave|aiff?|alac|opus|mp3|m4a|aac|ogg|dsd|dsf|\d{2,3}\s*kbps|web\s+rip|cd\s+rip|vinyl\s+rip|explicit|clean|japan(?:ese)?\s+edition|international\s+edition|tour\s+edition|platinum\s+edition|gold\s+edition|director'?s\s+cut|extended(?:\s+(?:edition|version))?|standard(?:\s+edition)?)\b/i;

const EDITION_DASH_REGEX =
  /\s*[-–—]\s*((?:super\s+)?deluxe(?:\s+(?:edition|version))?|expanded(?:\s+(?:edition|version))?|remaster(?:ed)?(?:\s+\d{4})?|\d{4}\s+remaster(?:ed)?|\d+(?:th|st|nd|rd)\s+anniversary(?:\s+edition)?|anniversary(?:\s+edition)?|special\s+edition|bonus\s+track(?:s)?(?:\s+(?:edition|version))?|collector'?s\s+edition|limited\s+edition|complete\s+edition|extended\s+(?:edition|version)|instrumental(?:\s+version)?|hi-?res|lossless|lossy|flac|wav|wave|aiff?|alac|opus|mp3|m4a|aac|ogg|dsd|dsf|\d{2,3}\s*kbps|explicit|clean)\s*$/i;

function stripEditionFromBracketContent(innerRaw: string): string {
  const inner = innerRaw.trim();
  if (!inner) return "";

  // If the bracketed block contains any Volume / Part / Disc / CD marker (e.g. "(Vol. 1)" or
  // "(Deluxe, Vol. 1)" or "(Remastered - Disc 2)"), strip ONLY pure edition clauses and preserve
  // every volume/part/disc clause so Vol. 1 and Vol. 2 never collide!
  if (VOLUME_PART_DISC_REGEX.test(inner)) {
    const subClauses = inner
      .split(/\s*(?:,|;|\/|\s+[-–—]\s+)\s*/)
      .map((c) => c.trim())
      .filter(Boolean);
    const kept = subClauses.filter(
      (clause) =>
        VOLUME_PART_DISC_REGEX.test(clause) ||
        (!EDITION_INNER_CLAUSE_REGEX.test(clause) && !EDITION_LEADING_KEYWORD_REGEX.test(clause))
    );
    return kept.length > 0 ? ` (${kept.join(" ")})` : ` (${inner})`;
  }

  if (EDITION_INNER_CLAUSE_REGEX.test(inner) || EDITION_LEADING_KEYWORD_REGEX.test(inner)) {
    return "";
  }
  return ` (${inner})`;
}

/**
 * Strips edition/remaster/format suffixes from an album title to produce a canonical base key,
 * strictly preserving numbered volumes, parts, discs, and Roman numeral sequels.
 */
export function stripEditionSuffix(rawTitle: string): string {
  const normalizedRaw = (rawTitle || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");

  let stripped = normalizedRaw.replace(/\s*[\(\[]([^\)\]]*)[\)\]]/g, (_full, inner: string) =>
    stripEditionFromBracketContent(inner)
  );

  // Strip trailing " - Deluxe Edition" / " - 2024 Remaster" only when free of Vol/Part/Disc tokens
  const dashMatch = stripped.match(EDITION_DASH_REGEX);
  if (dashMatch && !VOLUME_PART_DISC_REGEX.test(dashMatch[1] || "")) {
    stripped = stripped.slice(0, stripped.length - dashMatch[0].length);
  }

  const cleaned = stripped
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ")
    .trim();

  if (cleaned) return cleaned;
  return normalizedRaw
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Extracts a human-readable edition badge (e.g. "2024 Remaster", "Deluxe Edition", or "Standard").
 */
export function extractEditionLabel(rawTitle: string): string {
  const bracketMatches = (rawTitle || "").matchAll(/[\(\[]\s*([^\)\]]+?)\s*[\)\]]/g);
  for (const m of bracketMatches) {
    const inner = (m[1] || "").trim();
    if (!inner) continue;
    if (EDITION_INNER_CLAUSE_REGEX.test(inner) || EDITION_LEADING_KEYWORD_REGEX.test(inner)) {
      if (VOLUME_PART_DISC_REGEX.test(inner)) {
        const editionPart = inner
          .split(/\s*(?:,|;|\/|\s+[-–—]\s+)\s*/)
          .map((c) => c.trim())
          .find(
            (c) =>
              !VOLUME_PART_DISC_REGEX.test(c) &&
              (EDITION_INNER_CLAUSE_REGEX.test(c) || EDITION_LEADING_KEYWORD_REGEX.test(c))
          );
        if (editionPart) return editionPart;
        continue;
      }
      return inner;
    }
  }
  const dashMatch = (rawTitle || "").match(EDITION_DASH_REGEX);
  if (dashMatch?.[1]?.trim() && !VOLUME_PART_DISC_REGEX.test(dashMatch[1])) {
    return dashMatch[1].trim();
  }
  return "Standard";
}

/**
 * Formats a concise codec/resolution badge from an album's tracks (e.g. "24-bit/96kHz FLAC" or "Opus").
 */
export function formatAlbumCodecBadge(tracks: Track[]): string {
  if (!tracks || tracks.length === 0) return "";
  let best = tracks[0];
  let bestScore = -1;
  for (const t of tracks) {
    const sc = qualityScore(t);
    if (sc > bestScore) {
      bestScore = sc;
      best = t;
    }
  }
  const ext = (best.suffix || best.path?.split(".").pop() || "").toUpperCase();
  if (!ext) return "";
  const isLossless = ["FLAC", "ALAC", "WAV", "AIFF", "WV", "APE", "DSF", "DFF"].includes(ext);
  if (isLossless && best.bitDepth && best.sampleRateHz) {
    const khz = Number((best.sampleRateHz / 1000).toFixed(1));
    return `${best.bitDepth}-bit/${khz}kHz ${ext}`;
  }
  if (isLossless && best.bitDepth) {
    return `${best.bitDepth}-bit ${ext}`;
  }
  if (!isLossless && best.bitrateKbps) {
    return `${best.bitrateKbps}kbps ${ext}`;
  }
  return ext;
}

export interface AlbumEditionGroup {
  key: string;
  primary: Album;
  editions: Album[];
  /** Album IDs in `editions` detected as lesser-quality format copies of `primary`. */
  lesserFormatIds?: string[];
}

export function getAlbumEditionKey(album: Pick<Album, "name" | "artist">): string {
  const baseTitle = stripEditionSuffix(album.name);
  if (!baseTitle) return "";
  const canonicalArtist = normalizeArtistFingerprint(album.artist || "");
  return `${canonicalArtist}::${baseTitle}`;
}

export function getAlbumMaxQualityScore(tracks?: Track[]): number {
  if (!tracks || tracks.length === 0) return 0;
  let best = 0;
  for (const t of tracks) {
    const sc = qualityScore(t);
    if (sc > best) best = sc;
  }
  return best;
}

const GENERIC_ALBUM_TITLES = new Set([
  "greatest hits",
  "best of",
  "soundtrack",
  "original soundtrack",
  "ost",
  "singles",
  "unplugged",
  "live",
  "anthology",
  "collection",
  "hits",
]);

function primaryArtistToken(artist: string): string {
  const first = (artist || "").split(/[;,&/]|feat\.?|ft\.?/i)[0]?.trim() ?? "";
  return normalizeArtistFingerprint(first);
}

/**
 * Groups albums sharing the same normalized base title + canonical artist into edition families,
 * and also folds lesser-format copies (e.g. MP3/Opus/AAC alongside FLAC/WAV) under the highest-quality primary album.
 */
export function groupAlbumEditions(
  albums: Album[],
  tracksByAlbumId?: ReadonlyMap<string, Track[]>
): AlbumEditionGroup[] {
  const byKey = new Map<string, Album[]>();
  const order: string[] = [];

  for (const alb of albums) {
    const key = getAlbumEditionKey(alb) || `id:${alb.id}`;
    let list = byKey.get(key);
    if (!list) {
      list = [];
      byKey.set(key, list);
      order.push(key);
    }
    list.push(alb);
  }

  // Secondary pass: fold lesser-quality format duplicates whose normalized base title matches
  // and primary artist overlaps (e.g. "Artist A; Artist B" WAV vs "Artist A" MP3, or Various Artists OST).
  if (tracksByAlbumId && tracksByAlbumId.size > 0 && order.length > 1) {
    const groupsByBaseTitle = new Map<string, string[]>();
    for (const k of order) {
      const first = byKey.get(k)?.[0];
      if (!first) continue;
      const baseTitle = stripEditionSuffix(first.name);
      if (!baseTitle || baseTitle.length < 5 || GENERIC_ALBUM_TITLES.has(baseTitle)) continue;
      const arr = groupsByBaseTitle.get(baseTitle) ?? [];
      arr.push(k);
      groupsByBaseTitle.set(baseTitle, arr);
    }

    for (const keys of groupsByBaseTitle.values()) {
      if (keys.length < 2) continue;
      // Pick the highest-quality bucket as anchor
      const scoredKeys = keys
        .map((k) => {
          const albs = byKey.get(k) ?? [];
          const maxQ = Math.max(0, ...albs.map((a) => getAlbumMaxQualityScore(tracksByAlbumId.get(a.id))));
          return { k, albs, maxQ };
        })
        .sort((a, b) => b.maxQ - a.maxQ);

      const anchor = scoredKeys[0];
      if (!anchor || anchor.maxQ <= 0) continue;
      const anchorArtist = primaryArtistToken(anchor.albs[0]?.artist || "");
      const anchorTracks = new Set(
        anchor.albs
          .flatMap((a) => tracksByAlbumId.get(a.id) ?? [])
          .map((t) => t.title.trim().toLowerCase())
          .filter(Boolean)
      );

      for (let i = 1; i < scoredKeys.length; i++) {
        const cand = scoredKeys[i];
        // Only merge across artist-string mismatch when it's a clearly different quality tier (lesser file)
        if (cand.maxQ >= anchor.maxQ || cand.maxQ <= 0) continue;
        const candArtist = primaryArtistToken(cand.albs[0]?.artist || "");
        const artistMatches =
          (anchorArtist && candArtist && (anchorArtist === candArtist || anchorArtist.includes(candArtist) || candArtist.includes(anchorArtist))) ||
          /various|unknown/i.test(cand.albs[0]?.artist || "") ||
          /various|unknown/i.test(anchor.albs[0]?.artist || "");
        let trackOverlap = false;
        if (!artistMatches && anchorTracks.size > 0) {
          const candTrackTitles = cand.albs
            .flatMap((a) => tracksByAlbumId.get(a.id) ?? [])
            .map((t) => t.title.trim().toLowerCase())
            .filter(Boolean);
          const shared = candTrackTitles.filter((title) => anchorTracks.has(title)).length;
          trackOverlap = candTrackTitles.length > 0 && shared / candTrackTitles.length >= 0.5;
        }
        if (artistMatches || trackOverlap) {
          byKey.get(anchor.k)?.push(...cand.albs);
          byKey.delete(cand.k);
        }
      }
    }
  }

  return order
    .filter((key) => byKey.has(key))
    .map((key) => {
      const list = byKey.get(key)!;
      if (list.length === 1) {
        return { key, primary: list[0], editions: list };
      }
      const sorted = [...list].sort((a, b) => {
        const aQual = getAlbumMaxQualityScore(tracksByAlbumId?.get(a.id));
        const bQual = getAlbumMaxQualityScore(tracksByAlbumId?.get(b.id));
        if (bQual !== aQual) return bQual - aQual;
        const aStd = extractEditionLabel(a.name) === "Standard" ? 1 : 0;
        const bStd = extractEditionLabel(b.name) === "Standard" ? 1 : 0;
        if (bStd !== aStd) return bStd - aStd;
        return (b.songCount || 0) - (a.songCount || 0);
      });
      const primaryQual = getAlbumMaxQualityScore(tracksByAlbumId?.get(sorted[0].id));
      const lesserFormatIds =
        primaryQual > 0
          ? sorted
              .slice(1)
              .filter((ed) => {
                const q = getAlbumMaxQualityScore(tracksByAlbumId?.get(ed.id));
                return q > 0 && q < primaryQual;
              })
              .map((ed) => ed.id)
          : [];
      return {
        key,
        primary: sorted[0],
        editions: sorted,
        ...(lesserFormatIds.length > 0 ? { lesserFormatIds } : {}),
      };
    });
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

function isLatinArtistDisplay(name: string): boolean {
  return /[a-z]/i.test(name) && !/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(name);
}

export function detectDuplicateArtists(
  tracks: Track[],
  artists: Array<{ id: string; name: string; albumCount?: number; roles?: string[] }> = [],
  ignoredKeys?: ReadonlySet<string>
): DuplicateArtistGroup[] {
  interface RawGroupEntry {
    key: string;
    keys: Set<string>;
    variants: Map<string, { name: string; artistIds: Set<string>; trackCount: number }>;
    tracks: Track[];
    trackIds: Set<string>;
  }

  const groups: RawGroupEntry[] = [];
  const keyToGroupIdx = new Map<string, number>();

  const computeMatchKeys = (trimmed: string): { fp: string; matchKeys: string[] } | null => {
    const fp = normalizeArtistFingerprint(trimmed);
    if (!fp || fp === "variousartists" || fp === "unknownartist") return null;
    const keys = new Set<string>([fp]);
    // Only unify cross-script / translated keys for single-artist entries so collabs ("A; B") don't merge A and B
    const isSingle = isCompoundBandName(trimmed) || splitArtistString(trimmed).length <= 1;
    if (isSingle) {
      for (const ck of resolveCanonicalArtistKeys(trimmed)) {
        if (!ck.startsWith("id:")) {
          keys.add(ck);
          const ckFp = normalizeArtistFingerprint(ck.replace(/^name:/, ""));
          if (ckFp) keys.add(ckFp);
        }
      }
    }
    return { fp, matchKeys: Array.from(keys) };
  };

  const ensureGroup = (rawName: string) => {
    const trimmed = (rawName || "").trim();
    if (!trimmed) return null;
    const computed = computeMatchKeys(trimmed);
    if (!computed) return null;
    const { fp, matchKeys } = computed;

    // Check if any matchKey maps to an existing group (merging multiple matching groups if bridged transitively)
    const matchedIndices = new Set<number>();
    for (const k of matchKeys) {
      const idx = keyToGroupIdx.get(k);
      if (idx !== undefined) matchedIndices.add(idx);
    }

    let entry: RawGroupEntry;
    let targetIdx: number;
    if (matchedIndices.size === 0) {
      targetIdx = groups.length;
      entry = {
        key: fp,
        keys: new Set(matchKeys),
        variants: new Map(),
        tracks: [],
        trackIds: new Set(),
      };
      groups.push(entry);
    } else {
      const sortedIdx = Array.from(matchedIndices).sort((a, b) => a - b);
      targetIdx = sortedIdx[0];
      entry = groups[targetIdx];
      for (const k of matchKeys) entry.keys.add(k);
      // Merge any secondary bridged groups into targetIdx
      for (let i = 1; i < sortedIdx.length; i++) {
        const other = groups[sortedIdx[i]];
        if (!other || other === entry) continue;
        for (const k of other.keys) {
          entry.keys.add(k);
          keyToGroupIdx.set(k, targetIdx);
        }
        for (const [vName, vData] of other.variants.entries()) {
          const existing = entry.variants.get(vName);
          if (existing) {
            for (const id of vData.artistIds) existing.artistIds.add(id);
            existing.trackCount += vData.trackCount;
          } else {
            entry.variants.set(vName, vData);
          }
        }
        for (const t of other.tracks) {
          if (!entry.trackIds.has(t.id)) {
            entry.trackIds.add(t.id);
            entry.tracks.push(t);
          }
        }
        other.variants.clear();
        other.tracks = [];
        other.trackIds.clear();
      }
    }

    for (const k of entry.keys) {
      keyToGroupIdx.set(k, targetIdx);
    }
    return { fp: entry.key, trimmed, entry, targetIdx };
  };

  // Seed performer artist IDs from Navidrome's getArtists() (skipping composer-only roles and unsplit combined names).
  // Note: 0-track variants are pruned at the end so orphaned/composer entries NEVER show as "(0)" ghost variants!
  for (const artist of artists) {
    const raw = (artist.name || "").trim();
    if (!raw) continue;
    if (
      Array.isArray(artist.roles) &&
      artist.roles.length > 0 &&
      !artist.roles.some((r) => {
        const rl = r.toLowerCase();
        return rl === "artist" || rl === "albumartist";
      })
    ) {
      continue;
    }
    if (!isCompoundBandName(raw) && splitArtistString(raw).length > 1) {
      continue;
    }
    const res = ensureGroup(raw);
    if (!res) continue;
    const { trimmed, entry } = res;
    let v = entry.variants.get(trimmed);
    if (!v) {
      v = { name: trimmed, artistIds: new Set(), trackCount: 0 };
      entry.variants.set(trimmed, v);
    }
    if (artist.id) {
      v.artistIds.add(artist.id);
    }
  }

  // Count actual track credits across structured `track.artists` / `track.albumArtists` and split collab tokens
  for (const track of tracks) {
    const trackCredits: Array<{ name: string; id?: string }> = [];
    const seenCreditLower = new Set<string>();
    const pushCredit = (name: string, id?: string) => {
      const clean = name.trim();
      if (!clean) return;
      const low = clean.toLowerCase();
      if (seenCreditLower.has(low)) return;
      seenCreditLower.add(low);
      trackCredits.push({ name: clean, id });
    };

    if (Array.isArray(track.artists) && track.artists.length > 0) {
      for (const ref of track.artists) {
        const refName = (ref?.name || "").trim();
        if (!refName) continue;
        const parts = isCompoundBandName(refName) ? [refName] : splitArtistString(refName);
        if (parts.length <= 1) {
          pushCredit(parts[0] || refName, ref.id);
        } else {
          for (const part of parts) pushCredit(part);
        }
      }
    } else if (track.artist && track.artist.trim()) {
      const rawArtist = track.artist.trim();
      const parts = isCompoundBandName(rawArtist) ? [rawArtist] : splitArtistString(rawArtist);
      if (parts.length <= 1) {
        pushCredit(parts[0] || rawArtist, track.artistId);
      } else {
        for (const part of parts) pushCredit(part);
      }
    }

    if (Array.isArray(track.albumArtists) && track.albumArtists.length > 0) {
      for (const ref of track.albumArtists) {
        const refName = (ref?.name || "").trim();
        if (!refName) continue;
        const parts = isCompoundBandName(refName) ? [refName] : splitArtistString(refName);
        if (parts.length <= 1) {
          pushCredit(parts[0] || refName, ref.id);
        } else {
          for (const part of parts) pushCredit(part);
        }
      }
    } else if (track.albumArtist && track.albumArtist.trim()) {
      const rawAA = track.albumArtist.trim();
      const parts = isCompoundBandName(rawAA) ? [rawAA] : splitArtistString(rawAA);
      for (const part of parts) pushCredit(part);
    }

    const seenVariantKeyForTrack = new Set<string>();
    for (const credit of trackCredits) {
      const res = ensureGroup(credit.name);
      if (!res) continue;
      const { trimmed, entry } = res;
      let v = entry.variants.get(trimmed);
      if (!v) {
        v = { name: trimmed, artistIds: new Set(), trackCount: 0 };
        entry.variants.set(trimmed, v);
      }
      if (credit.id) {
        v.artistIds.add(credit.id);
      }
      const vKey = `${entry.key}::${trimmed}`;
      if (!seenVariantKeyForTrack.has(vKey)) {
        seenVariantKeyForTrack.add(vKey);
        v.trackCount += 1;
      }
      if (!entry.trackIds.has(track.id)) {
        entry.trackIds.add(track.id);
        entry.tracks.push(track);
      }
    }
  }

  const results: DuplicateArtistGroup[] = [];
  for (const entry of groups) {
    if (entry.variants.size === 0 || entry.tracks.length === 0) continue;

    // Strictly prune 0-track ghost variants (orphaned server entries / composer-only credits)
    const variants: DuplicateArtistVariant[] = Array.from(entry.variants.values())
      .filter((v) => v.trackCount > 0)
      .map((v) => ({
        name: v.name,
        artistIds: Array.from(v.artistIds),
        trackCount: v.trackCount,
      }))
      .sort((a, b) => {
        const aLat = isLatinArtistDisplay(a.name) ? 1 : 0;
        const bLat = isLatinArtistDisplay(b.name) ? 1 : 0;
        if (aLat !== bLat) return bLat - aLat;
        return b.trackCount - a.trackCount || a.name.localeCompare(b.name);
      });

    // Require at least 2 distinct active spellings with actual tracks (> 0) — never emit 1-variant or (0)-track cards!
    if (variants.length < 2) continue;

    const groupKey = normalizeArtistFingerprint(variants[0]?.name ?? entry.key) || entry.key;
    if (
      ignoredKeys &&
      (ignoredKeys.has(groupKey) || Array.from(entry.keys).some((k) => ignoredKeys.has(k)))
    ) {
      continue;
    }

    const hasCrossScript =
      variants.some((v) => isLatinArtistDisplay(v.name)) &&
      variants.some((v) => !isLatinArtistDisplay(v.name));

    const reason = hasCrossScript
      ? `Translated / cross-script artist (${variants.map((v) => v.name).join(" vs ")})`
      : `Split across ${variants.length} spellings (${variants.map((v) => v.name).join(" vs ")})`;

    results.push({
      key: groupKey,
      suggestedName: variants[0]?.name ?? "",
      variants,
      tracks: entry.tracks,
      reason,
    });
  }

  return results.sort((a, b) => b.tracks.length - a.tracks.length || a.key.localeCompare(b.key));
}
