import { APP_DISPLAY_NAME, APP_VERSION } from "../appFlavor";
import { parseLyricsAuto } from "../lyricsParser";
import type {
  Album,
  ArtistSummary,
  GenreItem,
  LyricLine,
  MusicProviderType,
  PlaylistSummary,
  ServerConfig,
  StreamFormat,
  StreamingQuality,
  Track,
} from "../../types/music";
import {
  ProviderError,
  type MusicProvider,
  type ProviderPingResult,
  type ProviderSearchOptions,
  type ProviderSearchResult,
  type ProviderStreamOptions,
} from "./types";

export const JELLYFIN_TICKS_PER_SECOND = 10_000_000;

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_AUDIO_CONTAINERS =
  "opus,webm|opus,mp3,aac,m4a|aac,m4b|aac,flac,webma,webm|webma,wav,ogg";

const PALETTES: [string, string, string][] = [
  ["#6366f1", "#4c1d95", "#0f1018"],
  ["#0ea5e9", "#4f46e5", "#0c101d"],
  ["#8b5cf6", "#3b82f6", "#111224"],
  ["#10b981", "#0284c7", "#0a161a"],
  ["#64748b", "#4338ca", "#0e1018"],
  ["#7c3aed", "#1d4ed8", "#10111c"],
];

const GENRE_ACCENTS = [
  "#6366f1",
  "#0ea5e9",
  "#8b5cf6",
  "#10b981",
  "#f59e0b",
  "#ec4899",
  "#14b8a6",
  "#ef4444",
];

const TRACK_FIELDS = [
  "MediaSources",
  "Genres",
  "Tags",
  "DateCreated",
  "Path",
  "ParentId",
  "AlbumId",
  "ArtistItems",
  "AlbumArtists",
  "UserData",
  "RunTimeTicks",
  "ProductionYear",
  "IndexNumber",
  "ParentIndexNumber",
  "SortName",
  "ImageTags",
].join(",");

const ALBUM_FIELDS = [
  "Genres",
  "Tags",
  "DateCreated",
  "ChildCount",
  "RecursiveItemCount",
  "ProductionYear",
  "AlbumArtists",
  "ArtistItems",
  "ImageTags",
].join(",");

function paletteForId(id: string): [string, string, string] {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return PALETTES[hash % PALETTES.length];
}

function accentForName(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return GENRE_ACCENTS[hash % GENRE_ACCENTS.length];
}

/** Converts Jellyfin ticks (10,000,000 ticks/sec) to seconds. */
export function jellyfinTicksToSeconds(ticks?: number | null): number {
  if (typeof ticks !== "number" || !Number.isFinite(ticks) || ticks <= 0) {
    return 0;
  }
  return ticks / JELLYFIN_TICKS_PER_SECOND;
}

function formatDurationLabel(totalSecs: number): string {
  const safe = Math.max(0, Math.round(totalSecs));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  if (hrs > 0) {
    return `${hrs} hr ${mins} min`;
  }
  return `${Math.max(0, mins)} min`;
}

function generateDeviceId(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return `gamify-jf-${hash.toString(16)}`;
}

function resolveMaxBitrateBps(
  opts?: ProviderStreamOptions,
  fallback?: { streamingQuality?: StreamingQuality }
): number | undefined {
  if (opts?.maxBitRate && opts.maxBitRate > 0) {
    // Subsonic/UI passes kbps (e.g. 320); convert to bps if <= 10_000
    return opts.maxBitRate <= 10_000 ? opts.maxBitRate * 1000 : opts.maxBitRate;
  }
  const quality = opts?.streamingQuality ?? fallback?.streamingQuality;
  switch (quality) {
    case "320":
      return 320_000;
    case "192":
      return 192_000;
    case "128":
      return 128_000;
    default:
      return undefined;
  }
}

export interface JellyfinProviderConfig
  extends Partial<Pick<ServerConfig, "navidromeUrl" | "username" | "password" | "apiKey">> {
  /** Base Jellyfin server URL (falls back to `navidromeUrl` for ServerConfig compatibility). */
  baseUrl?: string;
  userId?: string;
  deviceId?: string;
  clientName?: string;
  clientVersion?: string;
}

interface JellyfinPublicSystemInfo {
  ServerName?: string;
  Version?: string;
  Id?: string;
}

interface JellyfinUserDto {
  Id: string;
  Name?: string;
}

interface JellyfinAuthResponse {
  AccessToken?: string;
  User?: JellyfinUserDto;
  ServerId?: string;
}

interface JellyfinMediaStream {
  Type?: string;
  Codec?: string;
  BitRate?: number;
  BitDepth?: number;
  SampleRate?: number;
  Channels?: number;
}

interface JellyfinMediaSource {
  Container?: string;
  Bitrate?: number;
  Size?: number;
  Path?: string;
  MediaStreams?: JellyfinMediaStream[];
}

interface JellyfinUserData {
  PlayCount?: number;
  IsFavorite?: boolean;
  LastPlayedDate?: string;
  Likes?: boolean;
}

interface JellyfinNameIdPair {
  Id?: string;
  Name?: string;
}

interface JellyfinItemDto {
  Id: string;
  Name?: string;
  Type?: string;
  Artists?: string[];
  ArtistItems?: JellyfinNameIdPair[];
  Album?: string;
  AlbumId?: string;
  AlbumArtist?: string;
  AlbumArtists?: JellyfinNameIdPair[];
  ParentId?: string;
  RunTimeTicks?: number;
  IndexNumber?: number;
  ParentIndexNumber?: number;
  ProductionYear?: number;
  Genres?: string[];
  Tags?: string[];
  DateCreated?: string;
  Path?: string;
  ChildCount?: number;
  RecursiveItemCount?: number;
  AlbumCount?: number;
  SongCount?: number;
  NormalizationGain?: number;
  ImageTags?: { Primary?: string };
  AlbumPrimaryImageTag?: string;
  MediaSources?: JellyfinMediaSource[];
  UserData?: JellyfinUserData;
}

interface JellyfinItemsResponse {
  Items?: JellyfinItemDto[];
  TotalRecordCount?: number;
}

interface JellyfinLyricEntry {
  Text?: string;
  Start?: number;
}

interface JellyfinLyricsResponse {
  Metadata?: Record<string, unknown>;
  Lyrics?: JellyfinLyricEntry[];
}

interface JellyfinCreatePlaylistResponse {
  Id?: string;
}

type QueryParamValue = string | number | boolean | undefined;

export class JellyfinProvider implements MusicProvider {
  readonly type: MusicProviderType = "jellyfin";
  readonly baseUrl: string;

  private readonly username: string;
  private readonly password: string;
  private readonly deviceId: string;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly timeoutMs: number;

  private accessToken: string | null;
  private userId: string | null;
  private authInFlight: Promise<{ accessToken: string; userId: string }> | null = null;
  private streamOptions: { streamingQuality?: StreamingQuality; streamFormat?: StreamFormat } = {};

  constructor(config: JellyfinProviderConfig, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const rawUrl = (config.baseUrl ?? config.navidromeUrl ?? "").trim();
    this.baseUrl = rawUrl.replace(/\/+$/, "");
    this.username = (config.username ?? "").trim();
    this.password = config.password ?? "";
    this.accessToken = config.apiKey?.trim() || null;
    this.userId = config.userId?.trim() || null;
    this.clientName = config.clientName ?? APP_DISPLAY_NAME;
    this.clientVersion = config.clientVersion ?? APP_VERSION;
    this.deviceId =
      config.deviceId?.trim() || generateDeviceId(`${this.baseUrl}:${this.username || "apikey"}`);
    this.timeoutMs = timeoutMs;
  }

  setStreamOptions(opts: { streamingQuality?: StreamingQuality; streamFormat?: StreamFormat }): void {
    this.streamOptions = { ...this.streamOptions, ...opts };
  }

  /** Returns the current Jellyfin access token (or API key) once authenticated. */
  getAccessToken(): string | null {
    return this.accessToken;
  }

  /** Returns the resolved Jellyfin user ID once authenticated. */
  getUserId(): string | null {
    return this.userId;
  }

  private buildAuthHeader(token?: string | null): string {
    const parts = [
      `Client="${this.clientName}"`,
      `Device="Gamify Web"`,
      `DeviceId="${this.deviceId}"`,
      `Version="${this.clientVersion}"`,
    ];
    if (token) {
      parts.push(`Token="${token}"`);
    }
    return `MediaBrowser ${parts.join(", ")}`;
  }

  private buildUrl(path: string, params: Record<string, QueryParamValue> = {}): string {
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === "") continue;
      search.set(k, typeof v === "boolean" ? (v ? "true" : "false") : String(v));
    }
    const qs = search.toString();
    return qs ? `${this.baseUrl}${cleanPath}?${qs}` : `${this.baseUrl}${cleanPath}`;
  }

  private async requestJson<T>(
    path: string,
    options: {
      method?: "GET" | "POST" | "DELETE";
      params?: Record<string, QueryParamValue>;
      body?: unknown;
      requiresAuth?: boolean;
      allowEmptyBody?: boolean;
      signal?: AbortSignal;
    } = {}
  ): Promise<T> {
    const {
      method = "GET",
      params = {},
      body,
      requiresAuth = true,
      allowEmptyBody = false,
      signal: externalSignal,
    } = options;

    if (externalSignal?.aborted) {
      throw new ProviderError("Request aborted", "timeout");
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: this.buildAuthHeader(requiresAuth ? this.accessToken : null),
    };
    if (requiresAuth && this.accessToken) {
      headers["X-Emby-Token"] = this.accessToken;
    }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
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
      res = await fetch(this.buildUrl(path, params), {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (err instanceof Error && err.name === "AbortError") {
        if (externalSignal?.aborted) {
          throw new ProviderError("Request aborted", "timeout");
        }
        throw new ProviderError(
          "Connection timed out. Jellyfin server did not respond in time.",
          "timeout"
        );
      }
      throw new ProviderError(
        "Unable to reach Jellyfin server. Check the URL, network connectivity, and server CORS settings.",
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
        throw new ProviderError(
          "Invalid Jellyfin credentials or API key.",
          "auth",
          res.status
        );
      }
      throw new ProviderError(
        `Jellyfin server returned HTTP ${res.status}.`,
        "http",
        res.status
      );
    }

    if (allowEmptyBody || res.status === 204) {
      return undefined as T;
    }

    const contentLength = res.headers?.get?.("content-length");
    if (contentLength === "0") {
      return undefined as T;
    }

    try {
      return (await res.json()) as T;
    } catch {
      if (allowEmptyBody) {
        return undefined as T;
      }
      throw new ProviderError(
        `Jellyfin server returned invalid JSON (HTTP ${res.status}).`,
        "http",
        res.status
      );
    }
  }

  /**
   * Authenticates against Jellyfin using either the configured `apiKey`
   * (validating via `/Users/Me`, falling back to `/Users` for server-level API keys)
   * or `username` + `password` via `/Users/AuthenticateByName`.
   */
  async authenticate(): Promise<{ accessToken: string; userId: string }> {
    if (this.accessToken && this.userId) {
      return { accessToken: this.accessToken, userId: this.userId };
    }
    if (this.authInFlight) {
      return this.authInFlight;
    }

    const run = (async () => {
      if (this.accessToken) {
        // Direct API key or existing token: resolve current user via /Users/Me
        try {
          const me = await this.requestJson<JellyfinUserDto>("/Users/Me", {
            requiresAuth: true,
          });
          if (me?.Id) {
            this.userId = me.Id;
            return { accessToken: this.accessToken, userId: this.userId };
          }
        } catch (err) {
          // Propagate explicit auth failures (401/403); for server-level dashboard API keys
          // Jellyfin returns 400/404 on /Users/Me, so fall back to /Users.
          if (err instanceof ProviderError && err.kind === "auth") {
            throw err;
          }
        }

        const users = await this.requestJson<JellyfinUserDto[]>("/Users", {
          requiresAuth: true,
        });
        if (!Array.isArray(users) || users.length === 0) {
          throw new ProviderError(
            "Jellyfin API key did not resolve any user account.",
            "auth"
          );
        }
        const matched = this.username
          ? users.find((u) => u.Name?.toLowerCase() === this.username.toLowerCase())
          : undefined;
        const chosen = matched ?? users[0];
        this.userId = chosen.Id;
        return { accessToken: this.accessToken, userId: this.userId };
      }

      if (!this.username) {
        throw new ProviderError(
          "Jellyfin requires either an API key or a username and password.",
          "auth"
        );
      }

      const authRes = await this.requestJson<JellyfinAuthResponse>("/Users/AuthenticateByName", {
        method: "POST",
        requiresAuth: false,
        body: {
          Username: this.username,
          Pw: this.password,
        },
      });

      if (!authRes?.AccessToken || !authRes?.User?.Id) {
        throw new ProviderError(
          "Jellyfin authentication response did not include an access token and user ID.",
          "auth"
        );
      }

      this.accessToken = authRes.AccessToken;
      this.userId = authRes.User.Id;
      return { accessToken: this.accessToken, userId: this.userId };
    })();

    this.authInFlight = run;
    try {
      return await run;
    } finally {
      this.authInFlight = null;
    }
  }

  private async ensureAuth(): Promise<{ accessToken: string; userId: string }> {
    if (this.accessToken && this.userId) {
      return { accessToken: this.accessToken, userId: this.userId };
    }
    return this.authenticate();
  }

  async ping(): Promise<ProviderPingResult> {
    const publicInfo = await this.requestJson<JellyfinPublicSystemInfo>("/System/Info/Public", {
      requiresAuth: false,
    });

    // Always verify credentials/token on ping.
    const hadBoth = Boolean(this.accessToken && this.userId);
    await this.authenticate();
    if (hadBoth) {
      // Re-validate active token against /Users/Me
      try {
        const me = await this.requestJson<JellyfinUserDto>("/Users/Me", {
          requiresAuth: true,
        });
        if (me?.Id) {
          this.userId = me.Id;
        }
      } catch (err) {
        if (err instanceof ProviderError && err.kind === "auth") {
          throw err;
        }
      }
    }

    return {
      ok: true,
      serverVersion: publicInfo?.Version,
      serverName: publicInfo?.ServerName ?? "Jellyfin",
      openSubsonic: false,
    };
  }

  async getTracks(limit = 500, offset = 0, signal?: AbortSignal): Promise<Track[]> {
    const { userId } = await this.ensureAuth();
    const res = await this.requestJson<JellyfinItemsResponse>(
      `/Users/${encodeURIComponent(userId)}/Items`,
      {
        params: {
          IncludeItemTypes: "Audio",
          Recursive: true,
          Fields: TRACK_FIELDS,
          SortBy: "SortName",
          SortOrder: "Ascending",
          StartIndex: offset,
          Limit: limit,
        },
        signal,
      }
    );
    return (res?.Items ?? []).map((item) => this.mapTrack(item));
  }

  async getAlbums(size = 500, offset = 0): Promise<Album[]> {
    const { userId } = await this.ensureAuth();
    const res = await this.requestJson<JellyfinItemsResponse>(
      `/Users/${encodeURIComponent(userId)}/Items`,
      {
        params: {
          IncludeItemTypes: "MusicAlbum",
          Recursive: true,
          Fields: ALBUM_FIELDS,
          SortBy: "SortName",
          SortOrder: "Ascending",
          StartIndex: offset,
          Limit: size,
        },
      }
    );
    return (res?.Items ?? []).map((item) => this.mapAlbum(item));
  }

  async getArtists(): Promise<ArtistSummary[]> {
    const { userId } = await this.ensureAuth();
    const res = await this.requestJson<JellyfinItemsResponse>("/Artists", {
      params: {
        UserId: userId,
        Recursive: true,
        Fields: "ImageTags,ChildCount,AlbumCount",
        SortBy: "SortName",
        SortOrder: "Ascending",
        Limit: 1000,
      },
    });
    return (res?.Items ?? []).map((item) => this.mapArtist(item));
  }

  async getAlbumTracks(albumId: string): Promise<Track[]> {
    const { userId } = await this.ensureAuth();
    const res = await this.requestJson<JellyfinItemsResponse>(
      `/Users/${encodeURIComponent(userId)}/Items`,
      {
        params: {
          ParentId: albumId,
          IncludeItemTypes: "Audio",
          Recursive: true,
          Fields: TRACK_FIELDS,
          SortBy: "ParentIndexNumber,IndexNumber,SortName",
          SortOrder: "Ascending",
        },
      }
    );
    return (res?.Items ?? []).map((item) => this.mapTrack(item));
  }

  async getArtistAlbums(artistId: string): Promise<Album[]> {
    const { userId } = await this.ensureAuth();
    const res = await this.requestJson<JellyfinItemsResponse>(
      `/Users/${encodeURIComponent(userId)}/Items`,
      {
        params: {
          ArtistIds: artistId,
          IncludeItemTypes: "MusicAlbum",
          Recursive: true,
          Fields: ALBUM_FIELDS,
          SortBy: "ProductionYear,SortName",
          SortOrder: "Descending",
        },
      }
    );
    return (res?.Items ?? []).map((item) => this.mapAlbum(item));
  }

  async getPlaylists(): Promise<PlaylistSummary[]> {
    const { userId } = await this.ensureAuth();
    const res = await this.requestJson<JellyfinItemsResponse>(
      `/Users/${encodeURIComponent(userId)}/Items`,
      {
        params: {
          IncludeItemTypes: "Playlist",
          Recursive: true,
          Fields: "ChildCount,RecursiveItemCount,RunTimeTicks,ImageTags",
          SortBy: "SortName",
          SortOrder: "Ascending",
        },
      }
    );
    return (res?.Items ?? []).map((item) => this.mapPlaylist(item));
  }

  async getPlaylistTracks(playlistId: string): Promise<Track[]> {
    const { userId } = await this.ensureAuth();
    const res = await this.requestJson<JellyfinItemsResponse>(
      `/Playlists/${encodeURIComponent(playlistId)}/Items`,
      {
        params: {
          UserId: userId,
          Fields: TRACK_FIELDS,
        },
      }
    );
    return (res?.Items ?? []).map((item) => this.mapTrack(item));
  }

  async search(query: string, opts?: ProviderSearchOptions): Promise<ProviderSearchResult> {
    const trimmed = query.trim();
    if (!trimmed) {
      return { tracks: [], albums: [], artists: [] };
    }
    const { userId } = await this.ensureAuth();
    const basePath = `/Users/${encodeURIComponent(userId)}/Items`;

    const [tracksRes, albumsRes, artistsRes] = await Promise.all([
      this.requestJson<JellyfinItemsResponse>(basePath, {
        params: {
          SearchTerm: trimmed,
          IncludeItemTypes: "Audio",
          Recursive: true,
          Fields: TRACK_FIELDS,
          Limit: opts?.songCount ?? 30,
          StartIndex: opts?.songOffset ?? 0,
        },
      }),
      this.requestJson<JellyfinItemsResponse>(basePath, {
        params: {
          SearchTerm: trimmed,
          IncludeItemTypes: "MusicAlbum",
          Recursive: true,
          Fields: ALBUM_FIELDS,
          Limit: opts?.albumCount ?? 20,
          StartIndex: opts?.albumOffset ?? 0,
        },
      }),
      this.requestJson<JellyfinItemsResponse>(basePath, {
        params: {
          SearchTerm: trimmed,
          IncludeItemTypes: "MusicArtist",
          Recursive: true,
          Fields: "ImageTags,ChildCount,AlbumCount",
          Limit: opts?.artistCount ?? 20,
          StartIndex: opts?.artistOffset ?? 0,
        },
      }),
    ]);

    return {
      tracks: (tracksRes?.Items ?? []).map((item) => this.mapTrack(item)),
      albums: (albumsRes?.Items ?? []).map((item) => this.mapAlbum(item)),
      artists: (artistsRes?.Items ?? []).map((item) => this.mapArtist(item)),
    };
  }

  getStreamUrl(trackId: string, opts?: ProviderStreamOptions): string {
    const params = new URLSearchParams();
    if (this.userId) {
      params.set("UserId", this.userId);
    }
    params.set("DeviceId", this.deviceId);

    const requestedFormat = opts?.format ?? opts?.streamFormat ?? this.streamOptions.streamFormat;
    if (requestedFormat && requestedFormat !== "raw") {
      params.set("Container", requestedFormat);
      params.set("AudioCodec", requestedFormat);
      params.set("TranscodingContainer", requestedFormat === "opus" ? "ogg" : requestedFormat);
      params.set("TranscodingProtocol", "http");
    } else {
      params.set("Container", DEFAULT_AUDIO_CONTAINERS);
      params.set("TranscodingContainer", "ts");
      params.set("TranscodingProtocol", "http");
    }

    const maxBitrateBps = resolveMaxBitrateBps(opts, this.streamOptions);
    if (maxBitrateBps) {
      params.set("MaxStreamingBitrate", String(maxBitrateBps));
      params.set("AudioBitRate", String(maxBitrateBps));
    }

    params.set("EnableRedirection", "true");
    params.set("EnableRemoteMedia", "true");

    if (this.accessToken) {
      params.set("api_key", this.accessToken);
    }

    return `${this.baseUrl}/Audio/${encodeURIComponent(trackId)}/universal?${params.toString()}`;
  }

  getDownloadUrl(trackId: string): string {
    const params = new URLSearchParams();
    if (this.accessToken) {
      params.set("api_key", this.accessToken);
    }
    const qs = params.toString();
    return qs
      ? `${this.baseUrl}/Items/${encodeURIComponent(trackId)}/Download?${qs}`
      : `${this.baseUrl}/Items/${encodeURIComponent(trackId)}/Download`;
  }

  getCoverArtUrl(coverId?: string, size = 500): string | undefined {
    if (!coverId) return undefined;
    const maxWidth = Math.max(64, Math.round(size));
    return `${this.baseUrl}/Items/${encodeURIComponent(coverId)}/Images/Primary?maxWidth=${maxWidth}&quality=90`;
  }

  async getLyrics(trackId: string): Promise<LyricLine[]> {
    await this.ensureAuth();
    try {
      const res = await this.requestJson<JellyfinLyricsResponse>(
        `/Audio/${encodeURIComponent(trackId)}/Lyrics`
      );
      const entries = res?.Lyrics;
      if (!Array.isArray(entries) || entries.length === 0) {
        return [];
      }

      const hasTimestamps = entries.some(
        (entry) => typeof entry.Start === "number" && Number.isFinite(entry.Start)
      );

      if (hasTimestamps) {
        return entries
          .map((entry) => ({
            timeSec: jellyfinTicksToSeconds(entry.Start),
            text: (entry.Text ?? "").trim(),
          }))
          .filter((line) => line.text.length > 0);
      }

      const joined = entries
        .map((entry) => entry.Text ?? "")
        .join("\n")
        .trim();
      if (!joined) return [];
      const parsed = parseLyricsAuto(joined);
      if (parsed.length > 0) {
        return parsed;
      }
      return entries
        .map((entry) => ({
          timeSec: 0,
          text: (entry.Text ?? "").trim(),
        }))
        .filter((line) => line.text.length > 0);
    } catch {
      return [];
    }
  }

  async toggleStar(trackId: string, starred: boolean): Promise<void> {
    const { userId } = await this.ensureAuth();
    await this.requestJson<void>(
      `/Users/${encodeURIComponent(userId)}/FavoriteItems/${encodeURIComponent(trackId)}`,
      {
        method: starred ? "POST" : "DELETE",
        allowEmptyBody: true,
      }
    );
  }

  async setRating(trackId: string, rating: number): Promise<void> {
    const { userId } = await this.ensureAuth();
    const clamped = Math.max(0, Math.min(5, Math.round(rating)));
    const path = `/Users/${encodeURIComponent(userId)}/Items/${encodeURIComponent(trackId)}/Rating`;
    if (clamped === 0) {
      await this.requestJson<void>(path, {
        method: "DELETE",
        allowEmptyBody: true,
      });
      return;
    }
    await this.requestJson<void>(path, {
      method: "POST",
      params: { likes: clamped >= 3 },
      allowEmptyBody: true,
    });
  }

  async scrobble(trackId: string, submission = true, timeMs?: number): Promise<void> {
    await this.ensureAuth();
    const positionTicks =
      typeof timeMs === "number" && Number.isFinite(timeMs) && timeMs > 0
        ? Math.round(timeMs * 10_000)
        : 0;
    const endpoint = submission ? "/Sessions/Playing/Stopped" : "/Sessions/Playing";
    await this.requestJson<void>(endpoint, {
      method: "POST",
      allowEmptyBody: true,
      body: {
        ItemId: trackId,
        PositionTicks: positionTicks,
        IsPaused: false,
      },
    });
  }

  async getSimilarTracks(trackId: string, count = 25): Promise<Track[]> {
    const { userId } = await this.ensureAuth();
    const res = await this.requestJson<JellyfinItemsResponse>(
      `/Items/${encodeURIComponent(trackId)}/Similar`,
      {
        params: {
          UserId: userId,
          Limit: count,
          Fields: TRACK_FIELDS,
        },
      }
    );
    return (res?.Items ?? []).map((item) => this.mapTrack(item));
  }

  async createPlaylist(name: string, trackIds: string[] = []): Promise<PlaylistSummary> {
    const { userId } = await this.ensureAuth();
    const res = await this.requestJson<JellyfinCreatePlaylistResponse>("/Playlists", {
      method: "POST",
      body: {
        Name: name,
        Ids: trackIds,
        UserId: userId,
        MediaType: "Audio",
      },
    });
    const id = res?.Id ?? "";
    return {
      id,
      name,
      songCount: trackIds.length,
      durationLabel: "0 min",
      coverArtUrl: this.getCoverArtUrl(id, 400) ?? "",
      trackIds: [...trackIds],
    };
  }

  async deletePlaylist(playlistId: string): Promise<void> {
    await this.ensureAuth();
    await this.requestJson<void>(`/Items/${encodeURIComponent(playlistId)}`, {
      method: "DELETE",
      allowEmptyBody: true,
    });
  }

  async getGenres(): Promise<GenreItem[]> {
    const { userId } = await this.ensureAuth();
    const res = await this.requestJson<JellyfinItemsResponse>("/MusicGenres", {
      params: {
        UserId: userId,
        Recursive: true,
        SortBy: "SortName",
        SortOrder: "Ascending",
      },
    });
    return (res?.Items ?? [])
      .filter((item) => Boolean(item.Name))
      .map((item) => ({
        name: item.Name!,
        accent: accentForName(item.Name!),
        songCount: item.SongCount ?? item.RecursiveItemCount,
        albumCount: item.AlbumCount ?? item.ChildCount,
      }));
  }

  async getStarred(): Promise<{ tracks: Track[]; albums: Album[]; artists: ArtistSummary[] }> {
    const { userId } = await this.ensureAuth();
    const basePath = `/Users/${encodeURIComponent(userId)}/Items`;

    const [tracksRes, albumsRes, artistsRes] = await Promise.all([
      this.requestJson<JellyfinItemsResponse>(basePath, {
        params: {
          IncludeItemTypes: "Audio",
          Filters: "IsFavorite",
          Recursive: true,
          Fields: TRACK_FIELDS,
          Limit: 500,
        },
      }),
      this.requestJson<JellyfinItemsResponse>(basePath, {
        params: {
          IncludeItemTypes: "MusicAlbum",
          Filters: "IsFavorite",
          Recursive: true,
          Fields: ALBUM_FIELDS,
          Limit: 500,
        },
      }),
      this.requestJson<JellyfinItemsResponse>(basePath, {
        params: {
          IncludeItemTypes: "MusicArtist",
          Filters: "IsFavorite",
          Recursive: true,
          Fields: "ImageTags,ChildCount,AlbumCount",
          Limit: 500,
        },
      }),
    ]);

    return {
      tracks: (tracksRes?.Items ?? []).map((item) => this.mapTrack(item)),
      albums: (albumsRes?.Items ?? []).map((item) => this.mapAlbum(item)),
      artists: (artistsRes?.Items ?? []).map((item) => this.mapArtist(item)),
    };
  }

  private mapTrack(item: JellyfinItemDto): Track {
    const id = String(item.Id);
    const mediaSource = item.MediaSources?.[0];
    const audioStream = mediaSource?.MediaStreams?.find((s) => s.Type === "Audio");

    const rawBitrateBps = mediaSource?.Bitrate ?? audioStream?.BitRate;
    const bitrateKbps =
      typeof rawBitrateBps === "number" && Number.isFinite(rawBitrateBps) && rawBitrateBps > 0
        ? Math.round(rawBitrateBps / 1000)
        : undefined;

    const coverArtId = item.ImageTags?.Primary
      ? id
      : item.AlbumPrimaryImageTag && item.AlbumId
        ? item.AlbumId
        : item.AlbumId || undefined;

    const artist =
      item.Artists?.[0] ||
      item.ArtistItems?.[0]?.Name ||
      item.AlbumArtist ||
      item.AlbumArtists?.[0]?.Name ||
      "Unknown Artist";

    const artistId = item.ArtistItems?.[0]?.Id || item.AlbumArtists?.[0]?.Id;
    const albumArtist = item.AlbumArtist || item.AlbumArtists?.[0]?.Name;

    const genres = Array.isArray(item.Genres) && item.Genres.length > 0 ? item.Genres : undefined;
    const tags = Array.isArray(item.Tags) && item.Tags.length > 0 ? item.Tags : undefined;

    const rating =
      item.UserData?.Likes === true ? 5 : item.UserData?.Likes === false ? 1 : undefined;

    return {
      id,
      title: item.Name || "Unknown Title",
      artist,
      artistId,
      album: item.Album || "Unknown Album",
      albumId: item.AlbumId || item.ParentId,
      albumArtist,
      durationSecs: Math.round(jellyfinTicksToSeconds(item.RunTimeTicks)),
      trackNumber: item.IndexNumber,
      discNumber: item.ParentIndexNumber,
      year: item.ProductionYear,
      genre: genres?.[0],
      genres,
      tags,
      bitrateKbps,
      bitDepth: audioStream?.BitDepth,
      sampleRateHz: audioStream?.SampleRate,
      channels: audioStream?.Channels,
      sizeBytes: mediaSource?.Size,
      path: item.Path ?? mediaSource?.Path,
      dateAdded: item.DateCreated,
      lastPlayed: item.UserData?.LastPlayedDate,
      plays: item.UserData?.PlayCount,
      rating,
      suffix: mediaSource?.Container || audioStream?.Codec,
      coverArtId,
      coverArtUrl: this.getCoverArtUrl(coverArtId, 500),
      streamUrl: this.getStreamUrl(id),
      starred: Boolean(item.UserData?.IsFavorite),
      palette: paletteForId(id),
      source: "navidrome",
      replayGainTrackDb:
        typeof item.NormalizationGain === "number" && Number.isFinite(item.NormalizationGain)
          ? item.NormalizationGain
          : undefined,
    };
  }

  private mapAlbum(item: JellyfinItemDto): Album {
    const id = String(item.Id);
    const artist =
      item.AlbumArtist ||
      item.AlbumArtists?.[0]?.Name ||
      item.Artists?.[0] ||
      item.ArtistItems?.[0]?.Name ||
      "Unknown Artist";
    const artistId = item.AlbumArtists?.[0]?.Id || item.ArtistItems?.[0]?.Id;
    const genres = Array.isArray(item.Genres) && item.Genres.length > 0 ? item.Genres : undefined;
    const tags = Array.isArray(item.Tags) && item.Tags.length > 0 ? item.Tags : undefined;
    const coverArtId = item.ImageTags?.Primary ? id : undefined;

    return {
      id,
      name: item.Name || "Unknown Album",
      artist,
      artistId,
      year: item.ProductionYear,
      genre: genres?.[0],
      genres,
      tags,
      songCount: item.RecursiveItemCount ?? item.ChildCount ?? item.SongCount ?? 0,
      coverArtId,
      coverArtUrl: this.getCoverArtUrl(coverArtId ?? id, 500),
      palette: paletteForId(id),
    };
  }

  private mapArtist(item: JellyfinItemDto): ArtistSummary {
    const id = String(item.Id);
    return {
      id,
      name: item.Name || "Unknown Artist",
      albumCount: item.AlbumCount ?? item.ChildCount ?? 0,
      coverArtUrl: item.ImageTags?.Primary ? this.getCoverArtUrl(id, 400) : undefined,
    };
  }

  private mapPlaylist(item: JellyfinItemDto): PlaylistSummary {
    const id = String(item.Id);
    const durationSecs = jellyfinTicksToSeconds(item.RunTimeTicks);
    return {
      id,
      name: item.Name || "Untitled Playlist",
      songCount: item.RecursiveItemCount ?? item.ChildCount ?? 0,
      durationLabel: formatDurationLabel(durationSecs),
      coverArtUrl: this.getCoverArtUrl(id, 400) ?? "",
      trackIds: [],
    };
  }
}
