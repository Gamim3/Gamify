import { md5 } from "js-md5";
import { IS_GAMIFY_LITE } from "./appFlavor";
import { extractElrcWords, parseLyricsAuto } from "./lyricsParser";
import type {
  Album,
  ArtistCreditRef,
  ArtistSummary,
  GenreItem,
  LyricLine,
  PlaylistSummary,
  ServerConfig,
  StreamFormat,
  StreamingQuality,
  Track,
} from "../types/music";

const DEFAULT_TIMEOUT_MS = 10_000;

let coverArtCacheVersion = 0;

/** Bump cover-art URL cache-buster after cover art is updated on disk so browsers fetch fresh art immediately. */
export function bumpCoverArtCacheVersion(): number {
  coverArtCacheVersion = Date.now();
  return coverArtCacheVersion;
}

export type SubsonicErrorKind = "auth" | "network" | "http" | "timeout" | "subsonic";

export class SubsonicError extends Error {
  readonly kind: SubsonicErrorKind;
  readonly code?: number;
  readonly status?: number;

  constructor(message: string, kind: SubsonicErrorKind, code?: number, status?: number) {
    super(message);
    this.name = "SubsonicError";
    this.kind = kind;
    this.code = code;
    this.status = status;
  }
}

const PALETTES: [string, string, string][] = [
  ["#6366f1", "#4c1d95", "#0f1018"],
  ["#0ea5e9", "#4f46e5", "#0c101d"],
  ["#8b5cf6", "#3b82f6", "#111224"],
  ["#10b981", "#0284c7", "#0a161a"],
  ["#64748b", "#4338ca", "#0e1018"],
  ["#7c3aed", "#1d4ed8", "#10111c"],
];

function paletteForId(id: string): [string, string, string] {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return PALETTES[hash % PALETTES.length];
}

function finiteNum(val: unknown): number | undefined {
  if (typeof val === "number") {
    return Number.isFinite(val) ? val : undefined;
  }
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** Redacts Subsonic/Jellyfin/Plex auth credentials before UI display or logging. */
export function maskSubsonicUrl(rawUrl?: string): string {
  if (!rawUrl) return "";
  if (rawUrl.startsWith("blob:") || rawUrl.startsWith("data:")) {
    return rawUrl;
  }
  return rawUrl.replace(/([?&](?:t|s|p|api_key|apikey|x-plex-token|token|auth)=)[^&#]+/gi, "$1***");
}

function generateSubsonicSalt(length = 12): string {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    let out = "";
    for (let i = 0; i < length; i++) {
      out += alphabet[bytes[i] % alphabet.length];
    }
    return out;
  }
  return Math.random().toString(36).slice(2, 2 + length);
}

export type AlbumListType =
  | "newest"
  | "frequent"
  | "recent"
  | "random"
  | "alphabeticalByName"
  | "alphabeticalByArtist"
  | "byYear"
  | "byGenre"
  | "starred"
  | "highest";

export interface StreamUrlOptions {
  streamingQuality?: StreamingQuality;
  streamFormat?: StreamFormat;
  maxBitRate?: number;
  format?: string;
}

export type OfflineCacheFormat = "original" | "opus_160";

/**
 * Returns Subsonic `stream.view` transcode parameters for offline caching.
 * When `cacheFormat === "opus_160"` (Gamify Full only), requests Opus 160 kbps;
 * otherwise returns `null` (use bit-perfect original download).
 */
export function buildOfflineStreamOptions(
  cacheFormat: OfflineCacheFormat
): StreamUrlOptions | null {
  if (!IS_GAMIFY_LITE && cacheFormat === "opus_160") {
    return { format: "opus", maxBitRate: 160 };
  }
  return null;
}

export interface ArtistInfoDetail {
  biography?: string;
  largeImageUrl?: string;
  similarArtists: ArtistSummary[];
}

type QueryParamValue = string | number | boolean | Array<string | number> | undefined;

interface SubsonicArtistCreditRaw {
  id?: string;
  name?: string;
}

function mapArtistCreditRefs(raw?: SubsonicArtistCreditRaw[]): ArtistCreditRef[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ArtistCreditRef[] = [];
  for (const item of raw) {
    const name = typeof item?.name === "string" ? item.name.trim() : "";
    if (!name) continue;
    const id = typeof item?.id === "string" && item.id.trim() ? item.id.trim() : undefined;
    out.push(id ? { id, name } : { name });
  }
  return out.length > 0 ? out : undefined;
}

interface SubsonicSongRaw {
  id: string;
  title: string;
  artist?: string;
  artistId?: string;
  artists?: SubsonicArtistCreditRaw[];
  displayArtist?: string;
  album?: string;
  albumId?: string;
  albumArtist?: string;
  albumArtists?: SubsonicArtistCreditRaw[];
  displayAlbumArtist?: string;
  duration?: number;
  track?: number;
  discNumber?: number;
  year?: number;
  genre?: string;
  genres?: Array<{ name?: string }>;
  moods?: string[];
  comment?: string;
  grouping?: string;
  language?: string;
  bitRate?: number;
  bitDepth?: number;
  samplingRate?: number;
  channelCount?: number;
  size?: number;
  path?: string;
  created?: string;
  played?: string;
  playCount?: number;
  userRating?: number;
  suffix?: string;
  coverArt?: string;
  starred?: string;
  bpm?: number;
  replayGain?: {
    trackGain?: number;
    albumGain?: number;
    trackPeak?: number;
    albumPeak?: number;
  };
}

interface SubsonicAlbumRaw {
  id: string;
  name: string;
  artist?: string;
  artistId?: string;
  artists?: SubsonicArtistCreditRaw[];
  albumArtists?: SubsonicArtistCreditRaw[];
  displayArtist?: string;
  isCompilation?: boolean;
  year?: number;
  genre?: string;
  genres?: Array<{ name?: string }>;
  moods?: string[];
  comment?: string;
  grouping?: string;
  language?: string;
  songCount?: number;
  coverArt?: string;
  song?: SubsonicSongRaw[];
}

interface SubsonicArtistRaw {
  id: string;
  name: string;
  albumCount?: number;
  coverArt?: string;
  roles?: string[];
  musicBrainzId?: string;
  album?: SubsonicAlbumRaw[];
}

interface SubsonicPlaylistRaw {
  id: string;
  name: string;
  songCount?: number;
  duration?: number;
  coverArt?: string;
  entry?: SubsonicSongRaw[];
}

export class SubsonicClient {
  private readonly baseUrl: string;
  private readonly username: string;
  private readonly password: string;
  private readonly timeoutMs: number;
  private readonly coverArtSalt: string;
  private readonly coverArtToken: string;
  private streamOptions: { streamingQuality?: StreamingQuality; streamFormat?: StreamFormat } = {};

  constructor(
    config: Pick<ServerConfig, "navidromeUrl" | "username" | "password">,
    timeoutMs = DEFAULT_TIMEOUT_MS
  ) {
    this.baseUrl = config.navidromeUrl.trim().replace(/\/+$/, "");
    this.username = config.username.trim();
    this.password = config.password;
    this.timeoutMs = timeoutMs;
    // Deterministic salted token for cacheable cover art URLs so the browser/WebKitGTK
    // HTTP disk cache reuses identical cover art across tracks, views, and app restarts.
    this.coverArtSalt = md5(`${this.baseUrl}:${this.username}:coverart`).slice(0, 12);
    this.coverArtToken = md5(`${this.password}${this.coverArtSalt}`);
  }

  setStreamOptions(opts: { streamingQuality?: StreamingQuality; streamFormat?: StreamFormat }): void {
    this.streamOptions = { ...this.streamOptions, ...opts };
  }

  private buildUrl(endpoint: string, extraParams: Record<string, QueryParamValue> = {}): string {
    const salt = generateSubsonicSalt(12);
    const token = md5(`${this.password}${salt}`);
    const params = new URLSearchParams({
      u: this.username,
      t: token,
      s: salt,
      v: "1.16.1",
      c: "Gamify",
      f: "json",
    });

    for (const [k, v] of Object.entries(extraParams)) {
      if (Array.isArray(v)) {
        for (const item of v) {
          if (item !== undefined && item !== "") {
            params.append(k, String(item));
          }
        }
      } else if (typeof v === "boolean") {
        params.set(k, v ? "true" : "false");
      } else if (v !== undefined && (v !== "" || k === "query")) {
        params.set(k, String(v));
      }
    }

    return `${this.baseUrl}/rest/${endpoint}?${params.toString()}`;
  }

  private async request<T>(
    endpoint: string,
    params: Record<string, QueryParamValue> = {},
    externalSignal?: AbortSignal
  ): Promise<T> {
    if (externalSignal?.aborted) {
      throw new SubsonicError("Request aborted", "timeout");
    }
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const onExternalAbort = () => controller?.abort();
    if (externalSignal && controller) {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timer =
      controller && this.timeoutMs > 0
        ? setTimeout(() => controller.abort(), this.timeoutMs)
        : null;

    let res: Response;
    try {
      res = await fetch(
        this.buildUrl(endpoint, params),
        controller ? { signal: controller.signal } : undefined
      );
    } catch (err) {
      if (err instanceof SubsonicError) throw err;
      if (err instanceof Error && err.name === "AbortError") {
        if (externalSignal?.aborted) {
          throw new SubsonicError("Request aborted", "timeout");
        }
        throw new SubsonicError(
          "Connection timed out. Navidrome server did not respond within 10 seconds.",
          "timeout"
        );
      }
      throw new SubsonicError(
        "Unable to reach Navidrome server. Check the URL, network connectivity, and server CORS settings.",
        "network"
      );
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (externalSignal && controller) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }

    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        throw new SubsonicError(
          "Invalid username or password. Please check your Navidrome credentials.",
          "auth",
          undefined,
          res.status
        );
      }
      throw new SubsonicError(
        `Server returned an unexpected response (HTTP ${res.status}). Verify this is a Navidrome URL.`,
        "http",
        undefined,
        res.status
      );
    }

    let json: { "subsonic-response"?: { status?: string; error?: { code?: number; message?: string } } };
    try {
      json = await res.json();
    } catch {
      throw new SubsonicError(
        `Server returned an unexpected response (HTTP ${res.status}). Verify this is a Navidrome URL.`,
        "http",
        undefined,
        res.status
      );
    }

    const body = json["subsonic-response"];
    if (!body || body.status !== "ok") {
      const code = body?.error?.code;
      const rawMsg = body?.error?.message;
      if (code === 40 || code === 50) {
        throw new SubsonicError(
          rawMsg || "Invalid username or password. Please check your Navidrome credentials.",
          "auth",
          code,
          res.status
        );
      }
      throw new SubsonicError(
        rawMsg || "Unknown Navidrome / Subsonic error",
        "subsonic",
        code,
        res.status
      );
    }

    return body as unknown as T;
  }

  getCoverArtUrl(coverArtId?: string, size = 300): string | undefined {
    if (!coverArtId) return undefined;
    const params = new URLSearchParams({
      u: this.username,
      t: this.coverArtToken,
      s: this.coverArtSalt,
      v: "1.16.1",
      c: "Gamify",
      f: "json",
      id: coverArtId,
      size: String(size),
    });
    if (coverArtCacheVersion > 0) {
      params.set("_cb", String(coverArtCacheVersion));
    }
    return `${this.baseUrl}/rest/getCoverArt.view?${params.toString()}`;
  }

  getStreamUrl(songId: string, opts?: StreamUrlOptions): string {
    const quality = opts?.streamingQuality ?? this.streamOptions.streamingQuality ?? "original";
    const formatPref = opts?.format ?? opts?.streamFormat ?? this.streamOptions.streamFormat ?? "raw";
    const explicitMaxBitRate = finiteNum(opts?.maxBitRate);

    const maxBitRate =
      explicitMaxBitRate !== undefined && explicitMaxBitRate > 0
        ? explicitMaxBitRate
        : quality !== "original"
          ? finiteNum(quality)
          : undefined;
    const format = formatPref && formatPref !== "raw" ? formatPref : undefined;

    return this.buildUrl("stream.view", {
      id: songId,
      maxBitRate,
      format,
    });
  }

  getDownloadUrl(songId: string, quality: "original" | "320" | "192" | "128" = "original"): string {
    if (quality === "original") {
      return this.buildUrl("download.view", { id: songId });
    }
    return this.buildUrl("stream.view", {
      id: songId,
      maxBitRate: Number(quality),
    });
  }

  /**
   * Builds the offline cache download URL for a track.
   * In Gamify Full, `cacheFormat === "opus_160"` requests `stream.view` with
   * `format=opus&maxBitRate=160` so mobile devices cache ~10x more tracks while
   * live streaming and Desktop retain bit-perfect FLAC.
   */
  getOfflineCacheUrl(songId: string, cacheFormat: OfflineCacheFormat = "original"): string {
    const opusOpts = buildOfflineStreamOptions(cacheFormat);
    if (opusOpts) {
      return this.getStreamUrl(songId, opusOpts);
    }
    return this.getDownloadUrl(songId, "original");
  }

  private mapAlbum(a: SubsonicAlbumRaw): Album {
    const artists = mapArtistCreditRefs(a.artists);
    const albumArtists = mapArtistCreditRefs(a.albumArtists);
    return {
      id: a.id,
      name: a.name,
      artist: a.artist || a.displayArtist || "Unknown Artist",
      artistId: a.artistId,
      ...(artists ? { artists } : {}),
      ...(albumArtists ? { albumArtists } : {}),
      ...(a.displayArtist ? { displayArtist: a.displayArtist } : {}),
      ...(typeof a.isCompilation === "boolean" ? { isCompilation: a.isCompilation } : {}),
      year: finiteNum(a.year),
      genre: a.genre,
      songCount: finiteNum(a.songCount) ?? 0,
      coverArtId: a.coverArt,
      coverArtUrl: this.getCoverArtUrl(a.coverArt),
      palette: paletteForId(a.id),
    };
  }

  private mapTrack(raw: SubsonicSongRaw): Track {
    const bpm = finiteNum(raw.bpm);
    const artists = mapArtistCreditRefs(raw.artists);
    const albumArtists = mapArtistCreditRefs(raw.albumArtists);
    const genres = Array.isArray(raw.genres)
      ? raw.genres
          .map((g) => (typeof g?.name === "string" ? g.name.trim() : ""))
          .filter(Boolean)
      : undefined;
    const moods = Array.isArray(raw.moods)
      ? raw.moods.map((m) => (typeof m === "string" ? m.trim() : "")).filter(Boolean)
      : undefined;
    const rawTagParts: string[] = [];
    if (typeof raw.grouping === "string" && raw.grouping.trim()) {
      rawTagParts.push(...raw.grouping.split(/[;,/|]+/));
    }
    if (typeof raw.comment === "string" && raw.comment.trim()) {
      const hashtags = raw.comment.match(/#[a-z0-9_-]+/gi);
      if (hashtags) rawTagParts.push(...hashtags.map((h) => h.slice(1)));
      else if (raw.comment.length <= 64) rawTagParts.push(...raw.comment.split(/[;,/|]+/));
    }
    const tags =
      rawTagParts.length > 0
        ? Array.from(new Set(rawTagParts.map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 2)))
        : undefined;
    return {
      id: raw.id,
      title: raw.title,
      artist: raw.artist || raw.displayArtist || "Unknown Artist",
      artistId: raw.artistId,
      ...(artists ? { artists } : {}),
      ...(raw.displayArtist ? { displayArtist: raw.displayArtist } : {}),
      album: raw.album || "Unknown Album",
      albumId: raw.albumId,
      albumArtist: raw.albumArtist || raw.displayAlbumArtist,
      ...(albumArtists ? { albumArtists } : {}),
      ...(raw.displayAlbumArtist ? { displayAlbumArtist: raw.displayAlbumArtist } : {}),
      durationSecs: finiteNum(raw.duration) ?? 0,
      trackNumber: finiteNum(raw.track),
      discNumber: finiteNum(raw.discNumber),
      year: finiteNum(raw.year),
      genre: raw.genre || genres?.[0],
      genres: genres && genres.length > 0 ? genres : undefined,
      moods: moods && moods.length > 0 ? moods : undefined,
      tags,
      language: typeof raw.language === "string" && raw.language.trim() ? raw.language.trim() : undefined,
      bitrateKbps: finiteNum(raw.bitRate),
      bitDepth: finiteNum(raw.bitDepth),
      sampleRateHz: finiteNum(raw.samplingRate),
      channels: finiteNum(raw.channelCount),
      sizeBytes: finiteNum(raw.size),
      path: raw.path,
      dateAdded: raw.created,
      lastPlayed: raw.played,
      plays: finiteNum(raw.playCount) ?? 0,
      rating: finiteNum(raw.userRating) ?? 0,
      suffix: raw.suffix?.toLowerCase(),
      coverArtId: raw.coverArt,
      coverArtUrl: this.getCoverArtUrl(raw.coverArt),
      streamUrl: this.getStreamUrl(raw.id),
      starred: Boolean(raw.starred),
      bpm: bpm && bpm > 0 ? bpm : undefined,
      palette: paletteForId(raw.albumId || raw.id),
      source: "navidrome",
      replayGainTrackDb: finiteNum(raw.replayGain?.trackGain),
      replayGainAlbumDb: finiteNum(raw.replayGain?.albumGain),
      replayGainTrackPeak: finiteNum(raw.replayGain?.trackPeak),
      replayGainAlbumPeak: finiteNum(raw.replayGain?.albumPeak),
    };
  }

  private mapPlaylist(p: SubsonicPlaylistRaw): PlaylistSummary {
    const mins = Math.round((p.duration ?? 0) / 60);
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    const entryIds = (p.entry ?? []).map((s) => s.id);
    return {
      id: p.id,
      name: p.name,
      songCount: p.songCount ?? entryIds.length,
      durationLabel: hrs > 0 ? `${hrs}h ${rem}m` : `${rem}m`,
      coverArtUrl: this.getCoverArtUrl(p.coverArt, 200) || "",
      trackIds: entryIds,
    };
  }

  async ping(): Promise<{ serverVersion?: string; openSubsonic?: boolean }> {
    const data = await this.request<{ serverVersion?: string; openSubsonic?: boolean }>("ping.view");
    return { serverVersion: data.serverVersion, openSubsonic: data.openSubsonic };
  }

  async startScan(fullScan = false): Promise<{ scanning: boolean; count?: number }> {
    const data = await this.request<{ scanStatus?: { scanning?: boolean; count?: number } }>(
      "startScan.view",
      { fullScan: fullScan ? "true" : "false" }
    );
    return {
      scanning: Boolean(data.scanStatus?.scanning ?? true),
      count: data.scanStatus?.count,
    };
  }

  async getScanStatus(): Promise<{ scanning: boolean; count?: number }> {
    const data = await this.request<{ scanStatus?: { scanning?: boolean; count?: number } }>(
      "getScanStatus.view"
    );
    return {
      scanning: Boolean(data.scanStatus?.scanning),
      count: data.scanStatus?.count,
    };
  }

  async getAlbums(
    type: AlbumListType = "newest",
    size = 60,
    offset = 0,
    extra?: { genre?: string; fromYear?: number; toYear?: number }
  ): Promise<Album[]> {
    const data = await this.request<{ albumList2?: { album?: SubsonicAlbumRaw[] } }>("getAlbumList2.view", {
      type,
      size,
      offset: offset > 0 ? offset : undefined,
      genre: extra?.genre,
      fromYear: extra?.fromYear,
      toYear: extra?.toYear,
    });
    const albums = data.albumList2?.album ?? [];
    return albums.map((a) => this.mapAlbum(a));
  }

  async getGenres(): Promise<GenreItem[]> {
    const GENRE_ACCENTS = [
      "#8b5cf6", "#6366f1", "#3b82f6", "#0ea5e9", "#10b981", "#22c55e",
      "#84cc16", "#eab308", "#a855f7", "#64748b", "#94a3b8", "#14b8a6",
    ];
    const data = await this.request<{
      genres?: { genre?: Array<{ value: string; songCount?: number; albumCount?: number }> };
    }>("getGenres.view");
    const list = data.genres?.genre ?? [];
    return list
      .filter((g) => g.value && g.value.trim().length > 0)
      .sort((a, b) => (b.songCount ?? 0) - (a.songCount ?? 0))
      .map((g, idx) => ({
        name: g.value.trim(),
        accent: GENRE_ACCENTS[idx % GENRE_ACCENTS.length],
        songCount: g.songCount,
        albumCount: g.albumCount,
      }));
  }

  async getSongsByGenre(genre: string, count = 100, offset = 0): Promise<Track[]> {
    const data = await this.request<{ songsByGenre?: { song?: SubsonicSongRaw[] } }>("getSongsByGenre.view", {
      genre,
      count,
      offset: offset > 0 ? offset : undefined,
    });
    return (data.songsByGenre?.song ?? []).map((s) => this.mapTrack(s));
  }

  async getTopSongs(artistName: string, count = 20): Promise<Track[]> {
    const data = await this.request<{ topSongs?: { song?: SubsonicSongRaw[] } }>("getTopSongs.view", {
      artist: artistName,
      count,
    });
    return (data.topSongs?.song ?? []).map((s) => this.mapTrack(s));
  }

  async getArtistInfo(artistId: string, count = 12): Promise<ArtistInfoDetail> {
    try {
      const data = await this.request<{
        artistInfo2?: {
          biography?: string;
          largeImageUrl?: string;
          similarArtist?: SubsonicArtistRaw[];
        };
      }>("getArtistInfo2.view", { id: artistId, count });
      const info = data.artistInfo2;
      const cleanBio = info?.biography
        ? info.biography.replace(/<a[^>]*>.*?<\/a>/gi, "").replace(/<[^>]+>/g, "").trim()
        : undefined;
      return {
        biography: cleanBio || undefined,
        largeImageUrl: info?.largeImageUrl,
        similarArtists: (info?.similarArtist ?? []).map((a) => ({
          id: a.id,
          name: a.name,
          albumCount: finiteNum(a.albumCount) ?? 0,
          coverArtUrl: this.getCoverArtUrl(a.coverArt, 300),
        })),
      };
    } catch {
      return { similarArtists: [] };
    }
  }

  async getStarred(): Promise<{ tracks: Track[]; albums: Album[]; artists: ArtistSummary[] }> {
    const data = await this.request<{
      starred2?: {
        song?: SubsonicSongRaw[];
        album?: SubsonicAlbumRaw[];
        artist?: SubsonicArtistRaw[];
      };
    }>("getStarred2.view");
    return {
      tracks: (data.starred2?.song ?? []).map((s) => this.mapTrack(s)),
      albums: (data.starred2?.album ?? []).map((a) => this.mapAlbum(a)),
      artists: (data.starred2?.artist ?? []).map((a) => ({
        id: a.id,
        name: a.name,
        albumCount: finiteNum(a.albumCount) ?? 0,
        coverArtUrl: this.getCoverArtUrl(a.coverArt, 300),
      })),
    };
  }

  async getRandomSongs(size = 40): Promise<Track[]> {
    const data = await this.request<{ randomSongs?: { song?: SubsonicSongRaw[] } }>("getRandomSongs.view", {
      size,
    });
    return (data.randomSongs?.song ?? []).map((s) => this.mapTrack(s));
  }

  async getSongsPage(size = 200, offset = 0, signal?: AbortSignal): Promise<Track[]> {
    const safeSize = Number.isFinite(size) ? Math.max(1, Math.min(500, Math.floor(size))) : 200;
    const safeOffset = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
    const data = await this.request<{
      searchResult3?: { song?: SubsonicSongRaw[] };
    }>(
      "search3.view",
      {
        query: "",
        songCount: safeSize,
        songOffset: safeOffset,
        albumCount: 0,
        artistCount: 0,
      },
      signal
    );
    return (data.searchResult3?.song ?? []).map((s) => this.mapTrack(s));
  }

  async getSong(songId: string): Promise<Track> {
    const data = await this.request<{ song?: SubsonicSongRaw }>("getSong.view", { id: songId });
    if (!data.song) {
      throw new SubsonicError("Track not found", "subsonic");
    }
    return this.mapTrack(data.song);
  }

  async getAlbum(albumId: string): Promise<{ album: Album; tracks: Track[] }> {
    const data = await this.request<{ album?: Partial<SubsonicAlbumRaw> & { song?: SubsonicSongRaw[] } }>(
      "getAlbum.view",
      { id: albumId }
    );
    const tracks = (data.album?.song ?? []).map((s) => this.mapTrack(s));
    const first = tracks[0];
    const rawAlb = data.album;
    const album: Album = {
      id: rawAlb?.id || albumId,
      name: rawAlb?.name || first?.album || "Album",
      artist: rawAlb?.artist || first?.artist || "Unknown Artist",
      artistId: rawAlb?.artistId || first?.artistId,
      year: finiteNum(rawAlb?.year) ?? first?.year,
      genre: rawAlb?.genre ?? first?.genre,
      songCount: finiteNum(rawAlb?.songCount) ?? tracks.length,
      coverArtId: rawAlb?.coverArt ?? first?.coverArtId,
      coverArtUrl: this.getCoverArtUrl(rawAlb?.coverArt ?? first?.coverArtId) ?? first?.coverArtUrl,
      palette: paletteForId(rawAlb?.id || albumId),
    };
    return { album, tracks };
  }

  async getAlbumTracks(albumId: string): Promise<Track[]> {
    const { tracks } = await this.getAlbum(albumId);
    return tracks;
  }

  async getSimilarSongs(songId: string, count = 15): Promise<Track[]> {
    const data = await this.request<{ similarSongs2?: { song?: SubsonicSongRaw[] } }>("getSimilarSongs2.view", {
      id: songId,
      count,
    });
    return (data.similarSongs2?.song ?? []).map((s) => this.mapTrack(s));
  }

  async search(
    query: string,
    opts?: {
      songCount?: number;
      songOffset?: number;
      albumCount?: number;
      albumOffset?: number;
      artistCount?: number;
      artistOffset?: number;
    }
  ): Promise<{ tracks: Track[]; albums: Album[]; artists: ArtistSummary[] }> {
    const trimmed = query.trim();
    if (!trimmed) {
      return { tracks: [], albums: [], artists: [] };
    }
    const data = await this.request<{
      searchResult3?: {
        song?: SubsonicSongRaw[];
        album?: SubsonicAlbumRaw[];
        artist?: SubsonicArtistRaw[];
      };
    }>("search3.view", {
      query: trimmed,
      songCount: opts?.songCount ?? 40,
      songOffset: opts?.songOffset,
      albumCount: opts?.albumCount ?? 16,
      albumOffset: opts?.albumOffset,
      artistCount: opts?.artistCount ?? 12,
      artistOffset: opts?.artistOffset,
    });
    return {
      tracks: (data.searchResult3?.song ?? []).map((s) => this.mapTrack(s)),
      albums: (data.searchResult3?.album ?? []).map((a) => this.mapAlbum(a)),
      artists: (data.searchResult3?.artist ?? []).map((a) => ({
        id: a.id,
        name: a.name,
        albumCount: finiteNum(a.albumCount) ?? 0,
        coverArtUrl: this.getCoverArtUrl(a.coverArt, 300),
      })),
    };
  }

  async setStarred(id: string, starred: boolean): Promise<void> {
    await this.request(starred ? "star.view" : "unstar.view", { id });
  }

  async setArtistStarred(artistId: string, starred: boolean): Promise<void> {
    await this.request(starred ? "star.view" : "unstar.view", { artistId });
  }

  async setAlbumStarred(albumId: string, starred: boolean): Promise<void> {
    await this.request(starred ? "star.view" : "unstar.view", { albumId });
  }

  async setRating(id: string, rating: number): Promise<void> {
    await this.request("setRating.view", { id, rating: Math.max(0, Math.min(5, Math.round(rating))) });
  }

  async getArtists(): Promise<ArtistSummary[]> {
    const data = await this.request<{
      artists?: { index?: Array<{ artist?: SubsonicArtistRaw[] }> };
    }>("getArtists.view");
    const out: ArtistSummary[] = [];
    for (const idx of data.artists?.index ?? []) {
      for (const a of idx.artist ?? []) {
        const roles = Array.isArray(a.roles)
          ? a.roles.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
          : undefined;
        out.push({
          id: a.id,
          name: a.name,
          albumCount: a.albumCount ?? 0,
          coverArtUrl: this.getCoverArtUrl(a.coverArt, 300),
          ...(roles && roles.length > 0 ? { roles } : {}),
          ...(a.musicBrainzId ? { musicBrainzId: a.musicBrainzId } : {}),
        });
      }
    }
    return out;
  }

  async getArtist(artistId: string): Promise<{ artist: ArtistSummary; albums: Album[] }> {
    const data = await this.request<{ artist?: SubsonicArtistRaw }>("getArtist.view", { id: artistId });
    const raw = data.artist;
    const albums = (raw?.album ?? []).map((a) => this.mapAlbum(a));
    return {
      artist: {
        id: raw?.id || artistId,
        name: raw?.name || albums[0]?.artist || "Unknown Artist",
        albumCount: finiteNum(raw?.albumCount) ?? albums.length,
        coverArtUrl: this.getCoverArtUrl(raw?.coverArt, 300) ?? albums[0]?.coverArtUrl,
      },
      albums,
    };
  }

  async getArtistAlbums(artistId: string): Promise<Album[]> {
    const { albums } = await this.getArtist(artistId);
    return albums;
  }

  async getPlaylists(): Promise<PlaylistSummary[]> {
    const data = await this.request<{
      playlists?: { playlist?: SubsonicPlaylistRaw[] };
    }>("getPlaylists.view");
    return (data.playlists?.playlist ?? []).map((p) => this.mapPlaylist(p));
  }

  async getPlaylistTracks(playlistId: string): Promise<Track[]> {
    const data = await this.request<{ playlist?: { entry?: SubsonicSongRaw[] } }>("getPlaylist.view", { id: playlistId });
    return (data.playlist?.entry ?? []).map((s) => this.mapTrack(s));
  }

  async createPlaylist(name: string, songIds: string[] = []): Promise<PlaylistSummary> {
    const data = await this.request<{ playlist?: SubsonicPlaylistRaw }>("createPlaylist.view", {
      name,
      songId: songIds,
    });
    if (data.playlist) {
      const mapped = this.mapPlaylist(data.playlist);
      if (mapped.trackIds.length === 0 && songIds.length > 0) {
        mapped.trackIds = [...songIds];
        mapped.songCount = songIds.length;
      }
      return mapped;
    }
    return {
      id: `nd-pl-${Date.now()}`,
      name,
      songCount: songIds.length,
      durationLabel: "0m",
      coverArtUrl: "",
      trackIds: [...songIds],
    };
  }

  async updatePlaylist(
    playlistId: string,
    opts: {
      name?: string;
      comment?: string;
      public?: boolean;
      songIdToAdd?: string[];
      songIndexToRemove?: number[];
    }
  ): Promise<void> {
    await this.request("updatePlaylist.view", {
      playlistId,
      name: opts.name,
      comment: opts.comment,
      public: opts.public,
      songIdToAdd: opts.songIdToAdd,
      songIndexToRemove: opts.songIndexToRemove,
    });
  }

  async replacePlaylistTracks(playlistId: string, name: string, songIds: string[]): Promise<void> {
    await this.request("createPlaylist.view", {
      playlistId,
      name,
      songId: songIds,
    });
  }

  async deletePlaylist(playlistId: string): Promise<void> {
    await this.request("deletePlaylist.view", { id: playlistId });
  }

  async createShare(id: string, description?: string): Promise<string> {
    const data = await this.request<{
      shares?: { share?: Array<{ id: string; url: string }> };
    }>("createShare.view", {
      id,
      description: description || "Shared from Gamify",
    });
    const share = data.shares?.share?.[0];
    if (!share?.url) {
      throw new SubsonicError(
        "Navidrome sharing is disabled on this server (enable ND_ENABLESHARING=true).",
        "subsonic"
      );
    }
    return share.url;
  }

  async scrobble(id: string, submission = true, timeMs?: number): Promise<void> {
    await this.request("scrobble.view", {
      id,
      submission: submission ? "true" : "false",
      time: timeMs !== undefined && Number.isFinite(timeMs) ? Math.round(timeMs) : undefined,
    });
  }

  async getLyrics(songId: string): Promise<LyricLine[]> {
    try {
      const data = await this.request<{
        lyricsList?: {
          structuredLyrics?: Array<{
            synced?: boolean;
            line?: Array<{ start?: number; value: string }>;
          }>;
        };
      }>("getLyricsBySongId.view", { id: songId });

      const list = data.lyricsList?.structuredLyrics ?? [];
      // Prefer structured lyrics that contain Enhanced LRC word tags (<mm:ss.xx>), else synced, else first
      const withWordTags = list.find(
        (s) => s.line?.some((l) => /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/.test(l.value || ""))
      );
      const first =
        withWordTags ?? list.find((s) => s.synced && s.line?.length) ?? list[0];
      if (!first?.line?.length) return [];

      // If a single line contains raw LRC/ELRC/TTML text, parse it directly
      if (first.line.length === 1 && (/^\s*<\?xml|^\s*<tt\b/i.test(first.line[0].value) || /\[\d{1,3}:\d{2}/.test(first.line[0].value))) {
        const auto = parseLyricsAuto(first.line[0].value);
        if (auto.length > 0) return auto;
      }

      const mapped: LyricLine[] = first.line.map((l, idx) => {
        const timeSec = l.start !== undefined ? l.start / 1000 : idx * 4;
        const { cleanText, words } = extractElrcWords(l.value || "");
        return {
          timeSec,
          text: cleanText || l.value || "♪",
          ...(words && words.length > 0 ? { words } : {}),
        };
      });

      // Fill endSec for word-synced lines so the last word of each line sweeps cleanly
      for (let i = 0; i < mapped.length - 1; i++) {
        const nextStart = mapped[i + 1].timeSec;
        const w = mapped[i].words;
        if (w && w.length > 0) {
          if (mapped[i].endSec === undefined) mapped[i].endSec = nextStart;
          if (w[w.length - 1].endSec === undefined) w[w.length - 1].endSec = nextStart;
        }
      }
      return mapped;
    } catch {
      return [];
    }
  }

  async getInternetRadioStations(): Promise<InternetRadioStation[]> {
    const data = await this.request<{
      internetRadioStations?: {
        internetRadioStation?: Array<{
          id: string;
          name: string;
          streamUrl: string;
          homePageUrl?: string;
        }>;
      };
    }>("getInternetRadioStations.view");
    return (data.internetRadioStations?.internetRadioStation ?? []).map((s) => ({
      id: String(s.id),
      name: s.name || "Untitled Station",
      streamUrl: s.streamUrl,
      homePageUrl: s.homePageUrl || undefined,
    }));
  }

  async createInternetRadioStation(
    name: string,
    streamUrl: string,
    homePageUrl?: string
  ): Promise<void> {
    await this.request("createInternetRadioStation.view", {
      name: name.trim(),
      streamUrl: streamUrl.trim(),
      homepageUrl: homePageUrl?.trim() || undefined,
    });
  }

  async updateInternetRadioStation(
    id: string,
    name: string,
    streamUrl: string,
    homePageUrl?: string
  ): Promise<void> {
    await this.request("updateInternetRadioStation.view", {
      id,
      name: name.trim(),
      streamUrl: streamUrl.trim(),
      homepageUrl: homePageUrl?.trim() || undefined,
    });
  }

  async deleteInternetRadioStation(id: string): Promise<void> {
    await this.request("deleteInternetRadioStation.view", { id });
  }
}

export interface InternetRadioStation {
  id: string;
  name: string;
  streamUrl: string;
  homePageUrl?: string;
}

export function resolveTrackStreamUrl(
  track: Track,
  client: SubsonicClient | null,
  prefs?: StreamUrlOptions
): string | undefined {
  if (track.source !== "navidrome" || !client) {
    return track.streamUrl;
  }
  return client.getStreamUrl(track.id, prefs);
}
