import type {
  Album,
  ArtistSummary,
  LyricLine,
  MusicProviderType,
  PlaylistSummary,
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

export interface PlexProviderConfig {
  baseUrl: string;
  /** Plex authentication token (`X-Plex-Token`). */
  token?: string;
  /** Alias for `token` to align with `ServerConfig.apiKey`. */
  apiKey?: string;
  /**
   * Optional Gamify Companion base URL (e.g. `http://localhost:4534`) used as a Web CORS
   * fallback via `/api/v1/proxy/plex/...`. PlexProvider works directly without this.
   */
  companionProxyBaseUrl?: string;
  /** Optional Plex client identifier header value. */
  clientIdentifier?: string;
  /** Optional pre-selected music library section key (auto-discovered via `/library/sections`). */
  musicSectionKey?: string;
}

interface PlexDirectory {
  key?: string;
  type?: string;
  title?: string;
}

interface PlexMediaPart {
  id?: number | string;
  key?: string;
  duration?: number;
  file?: string;
  size?: number;
  container?: string;
}

interface PlexMedia {
  bitrate?: number;
  audioChannels?: number;
  audioCodec?: string;
  container?: string;
  duration?: number;
  Part?: PlexMediaPart[];
}

interface PlexTag {
  tag?: string;
}

interface PlexMetadata {
  ratingKey?: string;
  key?: string;
  parentRatingKey?: string;
  grandparentRatingKey?: string;
  type?: string;
  title?: string;
  parentTitle?: string;
  grandparentTitle?: string;
  originalTitle?: string;
  index?: number;
  parentIndex?: number;
  year?: number;
  duration?: number;
  viewCount?: number;
  userRating?: number;
  addedAt?: number;
  lastViewedAt?: number;
  thumb?: string;
  parentThumb?: string;
  grandparentThumb?: string;
  composite?: string;
  leafCount?: number;
  childCount?: number;
  Genre?: PlexTag[];
  Mood?: PlexTag[];
  Media?: PlexMedia[];
}

interface PlexHub {
  type?: string;
  Metadata?: PlexMetadata[];
}

interface PlexMediaContainer {
  machineIdentifier?: string;
  version?: string;
  friendlyName?: string;
  Directory?: PlexDirectory[];
  Metadata?: PlexMetadata[];
  Hub?: PlexHub[];
}

interface PlexEnvelope {
  MediaContainer?: PlexMediaContainer;
}

const PALETTE_PRESETS: Array<[string, string, string]> = [
  ["#e5a00d", "#9b6400", "#1f1808"],
  ["#f59e0b", "#b45309", "#1c1305"],
  ["#ec4899", "#9d174d", "#1f0915"],
  ["#8b5cf6", "#5b21b6", "#140b24"],
  ["#3b82f6", "#1d4ed8", "#0b1426"],
  ["#10b981", "#047857", "#071f17"],
  ["#ef4444", "#b91c1c", "#240a0a"],
  ["#06b6d4", "#0e7490", "#071b22"],
];

function paletteForId(id: string): [string, string, string] {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = (hash * 31 + id.charCodeAt(i)) | 0;
  }
  const idx = Math.abs(hash) % PALETTE_PRESETS.length;
  return PALETTE_PRESETS[idx];
}

function formatDurationLabel(totalSecs: number): string {
  const safe = Math.max(0, Math.round(totalSecs));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  if (hours > 0) {
    return `${hours}h ${mins}m`;
  }
  return `${mins}m`;
}

function unixSecToIso(sec?: number): string | undefined {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return undefined;
  return new Date(sec * 1000).toISOString();
}

export class PlexProvider implements MusicProvider {
  readonly type: MusicProviderType = "plex";
  readonly baseUrl: string;

  private readonly token: string;
  private readonly companionProxyBaseUrl?: string;
  private readonly clientIdentifier: string;
  private musicSectionKey?: string;
  private machineIdentifier?: string;
  private useCompanionProxy = false;
  private readonly partKeyByTrackId = new Map<string, string>();

  constructor(config: PlexProviderConfig) {
    this.baseUrl = config.baseUrl.trim().replace(/\/+$/, "");
    this.token = (config.token ?? config.apiKey ?? "").trim();
    const proxy = config.companionProxyBaseUrl?.trim().replace(/\/+$/, "");
    this.companionProxyBaseUrl = proxy || undefined;
    this.clientIdentifier = config.clientIdentifier?.trim() || "gamify-music-client";
    this.musicSectionKey = config.musicSectionKey?.trim() || undefined;
  }

  private getEffectiveBaseUrl(): string {
    if (this.useCompanionProxy && this.companionProxyBaseUrl) {
      return `${this.companionProxyBaseUrl}/api/v1/proxy/plex`;
    }
    return this.baseUrl;
  }

  private buildRequestHeaders(viaProxy: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-Plex-Client-Identifier": this.clientIdentifier,
      "X-Plex-Product": "Gamify",
    };
    if (this.token) {
      headers["X-Plex-Token"] = this.token;
    }
    if (viaProxy) {
      headers["X-Plex-Target"] = this.baseUrl;
    }
    return headers;
  }

  private async request<T = PlexEnvelope>(
    path: string,
    options?: {
      method?: "GET" | "POST" | "PUT" | "DELETE";
      signal?: AbortSignal;
      expectJson?: boolean;
    },
  ): Promise<T> {
    const method = options?.method ?? "GET";
    const expectJson = options?.expectJson ?? true;
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;

    const executeFetch = async (viaProxy: boolean): Promise<Response> => {
      const targetUrl = viaProxy && this.companionProxyBaseUrl
        ? `${this.companionProxyBaseUrl}/api/v1/proxy/plex${normalizedPath}`
        : `${this.baseUrl}${normalizedPath}`;
      return fetch(targetUrl, {
        method,
        headers: this.buildRequestHeaders(viaProxy),
        signal: options?.signal,
      });
    };

    let response: Response;
    try {
      response = await executeFetch(this.useCompanionProxy);
    } catch (err) {
      // Automatic Web CORS fallback when companionProxyBaseUrl is configured
      if (!this.useCompanionProxy && this.companionProxyBaseUrl) {
        try {
          response = await executeFetch(true);
          this.useCompanionProxy = true;
        } catch (proxyErr) {
          throw new ProviderError(
            proxyErr instanceof Error ? proxyErr.message : "Failed to reach Plex server via proxy",
            "network",
          );
        }
      } else {
        const isAbort = err instanceof DOMException && err.name === "AbortError";
        throw new ProviderError(
          err instanceof Error ? err.message : "Failed to reach Plex Media Server",
          isAbort ? "timeout" : "network",
        );
      }
    }

    if (response.status === 401 || response.status === 403) {
      throw new ProviderError(
        "Plex authentication failed. Check your X-Plex-Token.",
        "auth",
        response.status,
      );
    }

    if (!response.ok) {
      throw new ProviderError(
        `Plex request failed (${response.status} ${response.statusText})`,
        "http",
        response.status,
      );
    }

    if (!expectJson) {
      return undefined as T;
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("json")) {
      const text = await response.text();
      if (!text.trim()) {
        return {} as T;
      }
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new ProviderError("Plex server returned non-JSON response", "provider");
      }
    }

    return (await response.json()) as T;
  }

  private async ensureMusicSectionKey(signal?: AbortSignal): Promise<string> {
    if (this.musicSectionKey) {
      return this.musicSectionKey;
    }
    const data = await this.request<PlexEnvelope>("/library/sections", { signal });
    const directories = data.MediaContainer?.Directory ?? [];
    const musicSection = directories.find((d) => d.type === "artist" && d.key);
    if (!musicSection?.key) {
      throw new ProviderError(
        "No Plex music library section (type='artist') found on server",
        "provider",
      );
    }
    this.musicSectionKey = String(musicSection.key);
    return this.musicSectionKey;
  }

  private async ensureMachineIdentifier(): Promise<string> {
    if (this.machineIdentifier) {
      return this.machineIdentifier;
    }
    const identity = await this.request<PlexEnvelope>("/identity");
    const id = identity.MediaContainer?.machineIdentifier;
    if (id) {
      this.machineIdentifier = id;
      return id;
    }
    return "local";
  }

  private mapTrack(raw: PlexMetadata): Track {
    const id = String(raw.ratingKey ?? raw.key ?? "");
    const media = raw.Media?.[0];
    const part = media?.Part?.[0];
    if (id && part?.key) {
      this.partKeyByTrackId.set(id, part.key);
    }

    const durationMs = raw.duration ?? media?.duration ?? part?.duration ?? 0;
    const durationSecs = Math.max(0, Math.round(durationMs / 1000));
    const coverPath = raw.thumb || raw.parentThumb || raw.grandparentThumb;
    const genres = (raw.Genre ?? []).map((g) => g.tag?.trim()).filter((g): g is string => Boolean(g));
    const moods = (raw.Mood ?? []).map((m) => m.tag?.trim()).filter((m): m is string => Boolean(m));
    const rating5 =
      typeof raw.userRating === "number" && raw.userRating > 0
        ? Math.min(5, Math.max(0, Math.round(raw.userRating / 2)))
        : undefined;
    const starred = typeof raw.userRating === "number" && raw.userRating >= 8;

    return {
      id,
      title: raw.title || "Untitled Track",
      artist: raw.originalTitle || raw.grandparentTitle || "Unknown Artist",
      artistId: raw.grandparentRatingKey ? String(raw.grandparentRatingKey) : undefined,
      album: raw.parentTitle || "Unknown Album",
      albumId: raw.parentRatingKey ? String(raw.parentRatingKey) : undefined,
      albumArtist: raw.grandparentTitle || undefined,
      durationSecs,
      trackNumber: raw.index,
      discNumber: raw.parentIndex,
      year: raw.year,
      genre: genres[0],
      genres: genres.length > 0 ? genres : undefined,
      moods: moods.length > 0 ? moods : undefined,
      bitrateKbps: media?.bitrate,
      channels: media?.audioChannels,
      sizeBytes: part?.size,
      path: part?.file,
      dateAdded: unixSecToIso(raw.addedAt),
      lastPlayed: unixSecToIso(raw.lastViewedAt),
      plays: raw.viewCount,
      rating: rating5,
      starred,
      suffix: part?.container || media?.container || media?.audioCodec,
      coverArtId: coverPath,
      coverArtUrl: this.getCoverArtUrl(coverPath, 400),
      streamUrl: this.getStreamUrl(id),
      palette: paletteForId(raw.parentRatingKey || id),
      source: "navidrome",
    };
  }

  private mapAlbum(raw: PlexMetadata): Album {
    const id = String(raw.ratingKey ?? raw.key ?? "");
    const coverPath = raw.thumb || raw.parentThumb;
    const genres = (raw.Genre ?? []).map((g) => g.tag?.trim()).filter((g): g is string => Boolean(g));
    const moods = (raw.Mood ?? []).map((m) => m.tag?.trim()).filter((m): m is string => Boolean(m));

    return {
      id,
      name: raw.title || "Untitled Album",
      artist: raw.parentTitle || "Unknown Artist",
      artistId: raw.parentRatingKey ? String(raw.parentRatingKey) : undefined,
      year: raw.year,
      genre: genres[0],
      genres: genres.length > 0 ? genres : undefined,
      moods: moods.length > 0 ? moods : undefined,
      songCount: raw.leafCount ?? raw.childCount ?? 0,
      coverArtId: coverPath,
      coverArtUrl: this.getCoverArtUrl(coverPath, 400),
      palette: paletteForId(id),
    };
  }

  private mapArtist(raw: PlexMetadata): ArtistSummary {
    const id = String(raw.ratingKey ?? raw.key ?? "");
    return {
      id,
      name: raw.title || "Unknown Artist",
      albumCount: raw.childCount ?? raw.leafCount ?? 0,
      coverArtUrl: this.getCoverArtUrl(raw.thumb, 400),
    };
  }

  private mapPlaylist(raw: PlexMetadata): PlaylistSummary {
    const id = String(raw.ratingKey ?? raw.key ?? "");
    const coverPath = raw.composite || raw.thumb;
    const durationSecs = Math.round((raw.duration ?? 0) / 1000);
    return {
      id,
      name: raw.title || "Untitled Playlist",
      songCount: raw.leafCount ?? 0,
      durationLabel: formatDurationLabel(durationSecs),
      coverArtUrl: this.getCoverArtUrl(coverPath, 400) ?? "",
      trackIds: [],
    };
  }

  async ping(): Promise<ProviderPingResult> {
    const [identity, sections] = await Promise.all([
      this.request<PlexEnvelope>("/identity"),
      this.request<PlexEnvelope>("/library/sections"),
    ]);

    const idContainer = identity.MediaContainer;
    if (idContainer?.machineIdentifier) {
      this.machineIdentifier = idContainer.machineIdentifier;
    }

    const dirs = sections.MediaContainer?.Directory ?? [];
    const musicSection = dirs.find((d) => d.type === "artist" && d.key);
    if (musicSection?.key) {
      this.musicSectionKey = String(musicSection.key);
    }

    return {
      ok: true,
      serverVersion: idContainer?.version,
      serverName: idContainer?.friendlyName || "Plex Media Server",
      openSubsonic: false,
    };
  }

  async getTracks(limit = 500, offset = 0, signal?: AbortSignal): Promise<Track[]> {
    const sectionKey = await this.ensureMusicSectionKey(signal);
    const params = new URLSearchParams({
      type: "10",
      "X-Plex-Container-Start": String(Math.max(0, offset)),
      "X-Plex-Container-Size": String(Math.max(1, limit)),
    });
    const data = await this.request<PlexEnvelope>(
      `/library/sections/${encodeURIComponent(sectionKey)}/all?${params.toString()}`,
      { signal },
    );
    return (data.MediaContainer?.Metadata ?? []).map((item) => this.mapTrack(item));
  }

  async getAlbums(size = 200, offset = 0): Promise<Album[]> {
    const sectionKey = await this.ensureMusicSectionKey();
    const params = new URLSearchParams({
      type: "9",
      "X-Plex-Container-Start": String(Math.max(0, offset)),
      "X-Plex-Container-Size": String(Math.max(1, size)),
    });
    const data = await this.request<PlexEnvelope>(
      `/library/sections/${encodeURIComponent(sectionKey)}/all?${params.toString()}`,
    );
    return (data.MediaContainer?.Metadata ?? []).map((item) => this.mapAlbum(item));
  }

  async getArtists(): Promise<ArtistSummary[]> {
    const sectionKey = await this.ensureMusicSectionKey();
    const data = await this.request<PlexEnvelope>(
      `/library/sections/${encodeURIComponent(sectionKey)}/all?type=8`,
    );
    return (data.MediaContainer?.Metadata ?? []).map((item) => this.mapArtist(item));
  }

  async getAlbumTracks(albumId: string): Promise<Track[]> {
    const data = await this.request<PlexEnvelope>(
      `/library/metadata/${encodeURIComponent(albumId)}/children`,
    );
    return (data.MediaContainer?.Metadata ?? []).map((item) => this.mapTrack(item));
  }

  async getArtistAlbums(artistId: string): Promise<Album[]> {
    const data = await this.request<PlexEnvelope>(
      `/library/metadata/${encodeURIComponent(artistId)}/children`,
    );
    return (data.MediaContainer?.Metadata ?? []).map((item) => this.mapAlbum(item));
  }

  async getPlaylists(): Promise<PlaylistSummary[]> {
    const data = await this.request<PlexEnvelope>("/playlists?playlistType=audio");
    return (data.MediaContainer?.Metadata ?? []).map((item) => this.mapPlaylist(item));
  }

  async getPlaylistTracks(playlistId: string): Promise<Track[]> {
    const data = await this.request<PlexEnvelope>(
      `/playlists/${encodeURIComponent(playlistId)}/items`,
    );
    return (data.MediaContainer?.Metadata ?? []).map((item) => this.mapTrack(item));
  }

  async search(query: string, opts?: ProviderSearchOptions): Promise<ProviderSearchResult> {
    const trimmed = query.trim();
    if (!trimmed) {
      return { tracks: [], albums: [], artists: [] };
    }
    const limit = Math.max(
      opts?.songCount ?? 20,
      opts?.albumCount ?? 20,
      opts?.artistCount ?? 20,
    );
    const params = new URLSearchParams({
      query: trimmed,
      limit: String(limit),
    });
    const data = await this.request<PlexEnvelope>(`/hubs/search?${params.toString()}`);
    const hubs = data.MediaContainer?.Hub ?? [];

    const tracks: Track[] = [];
    const albums: Album[] = [];
    const artists: ArtistSummary[] = [];

    for (const hub of hubs) {
      const items = hub.Metadata ?? [];
      if (hub.type === "track") {
        for (const item of items) tracks.push(this.mapTrack(item));
      } else if (hub.type === "album") {
        for (const item of items) albums.push(this.mapAlbum(item));
      } else if (hub.type === "artist") {
        for (const item of items) artists.push(this.mapArtist(item));
      }
    }

    return {
      tracks: opts?.songCount ? tracks.slice(0, opts.songCount) : tracks,
      albums: opts?.albumCount ? albums.slice(0, opts.albumCount) : albums,
      artists: opts?.artistCount ? artists.slice(0, opts.artistCount) : artists,
    };
  }

  getStreamUrl(trackId: string, opts?: ProviderStreamOptions): string {
    const base = this.getEffectiveBaseUrl();
    const partKey = this.partKeyByTrackId.get(trackId) ?? (trackId.startsWith("/library/parts/") ? trackId : undefined);

    if (partKey) {
      const sep = partKey.includes("?") ? "&" : "?";
      const tokenParam = this.token ? `${sep}X-Plex-Token=${encodeURIComponent(this.token)}` : "";
      return `${base}${partKey}${tokenParam}`;
    }

    // Fallback to Plex universal audio transcode/direct endpoint when media part key is not yet cached
    const params = new URLSearchParams({
      path: `/library/metadata/${trackId}`,
      "X-Plex-Client-Identifier": this.clientIdentifier,
    });
    if (opts?.maxBitRate && opts.maxBitRate > 0) {
      params.set("maxAudioBitrate", String(opts.maxBitRate));
    }
    if (this.token) {
      params.set("X-Plex-Token", this.token);
    }
    return `${base}/music/:/transcode/universal/start.mp3?${params.toString()}`;
  }

  getCoverArtUrl(coverId?: string, size = 400): string | undefined {
    if (!coverId) return undefined;
    if (/^https?:\/\//i.test(coverId)) {
      return coverId;
    }
    const base = this.getEffectiveBaseUrl();
    const params = new URLSearchParams({
      width: String(size),
      height: String(size),
      minSize: "1",
      upscale: "1",
      url: coverId,
    });
    if (this.token) {
      params.set("X-Plex-Token", this.token);
    }
    return `${base}/photo/:/transcode?${params.toString()}`;
  }

  async getLyrics(_trackId: string): Promise<LyricLine[]> {
    // Plex does not expose a standard JSON synced-lyrics API; Gamify falls back to LRCLIB automatically.
    return [];
  }

  async toggleStar(trackId: string, starred: boolean): Promise<void> {
    const rating = starred ? 10 : -1;
    const params = new URLSearchParams({
      key: trackId,
      identifier: "com.plexapp.plugins.library",
      rating: String(rating),
    });
    await this.request(`/:/rate?${params.toString()}`, {
      method: "PUT",
      expectJson: false,
    });
  }

  async setRating(trackId: string, rating: number): Promise<void> {
    const clamped5 = Math.max(0, Math.min(5, rating));
    const plexRating = clamped5 <= 0 ? -1 : Math.round(clamped5 * 2);
    const params = new URLSearchParams({
      key: trackId,
      identifier: "com.plexapp.plugins.library",
      rating: String(plexRating),
    });
    await this.request(`/:/rate?${params.toString()}`, {
      method: "PUT",
      expectJson: false,
    });
  }

  async scrobble(trackId: string, submission = true, timeMs = 0): Promise<void> {
    if (submission) {
      const params = new URLSearchParams({
        key: trackId,
        identifier: "com.plexapp.plugins.library",
      });
      await this.request(`/:/scrobble?${params.toString()}`, {
        method: "GET",
        expectJson: false,
      });
      return;
    }

    const params = new URLSearchParams({
      ratingKey: trackId,
      key: `/library/metadata/${trackId}`,
      state: "playing",
      time: String(Math.max(0, Math.round(timeMs))),
      duration: "0",
    });
    await this.request(`/:/timeline?${params.toString()}`, {
      method: "GET",
      expectJson: false,
    });
  }

  async getSimilarTracks(trackId: string, count = 20): Promise<Track[]> {
    const params = new URLSearchParams({
      count: String(Math.max(1, count)),
    });
    try {
      const data = await this.request<PlexEnvelope>(
        `/library/metadata/${encodeURIComponent(trackId)}/similar?${params.toString()}`,
      );
      return (data.MediaContainer?.Metadata ?? []).map((item) => this.mapTrack(item));
    } catch {
      return [];
    }
  }

  async createPlaylist(name: string, trackIds: string[] = []): Promise<PlaylistSummary> {
    const machineId = await this.ensureMachineIdentifier();
    const params = new URLSearchParams({
      type: "audio",
      title: name,
      smart: "0",
    });
    if (trackIds.length > 0) {
      const uri = `server://${machineId}/com.plexapp.plugins.library/library/metadata/${trackIds.join(",")}`;
      params.set("uri", uri);
    }
    const data = await this.request<PlexEnvelope>(`/playlists?${params.toString()}`, {
      method: "POST",
    });
    const created = data.MediaContainer?.Metadata?.[0];
    if (created) {
      const summary = this.mapPlaylist(created);
      return { ...summary, trackIds: [...trackIds] };
    }
    return {
      id: `plex-pl-${Date.now()}`,
      name,
      songCount: trackIds.length,
      durationLabel: "0m",
      coverArtUrl: "",
      trackIds: [...trackIds],
    };
  }

  async deletePlaylist(playlistId: string): Promise<void> {
    await this.request(`/playlists/${encodeURIComponent(playlistId)}`, {
      method: "DELETE",
      expectJson: false,
    });
  }
}
