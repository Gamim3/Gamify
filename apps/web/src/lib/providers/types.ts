import type {
  Album,
  ArtistSummary,
  GenreItem,
  LyricLine,
  MusicProviderType,
  PlaylistSummary,
  StreamFormat,
  StreamingQuality,
  Track,
} from "../../types/music";

export type ProviderErrorKind = "auth" | "network" | "http" | "timeout" | "provider";

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly status?: number;
  readonly code?: number;

  constructor(message: string, kind: ProviderErrorKind, status?: number, code?: number) {
    super(message);
    this.name = "ProviderError";
    this.kind = kind;
    this.status = status;
    this.code = code;
  }
}

export interface ProviderPingResult {
  ok: boolean;
  serverVersion?: string;
  serverName?: string;
  openSubsonic?: boolean;
}

export interface ProviderStreamOptions {
  streamingQuality?: StreamingQuality;
  streamFormat?: StreamFormat;
  maxBitRate?: number;
  format?: string;
}

export interface ProviderSearchOptions {
  songCount?: number;
  songOffset?: number;
  albumCount?: number;
  albumOffset?: number;
  artistCount?: number;
  artistOffset?: number;
}

export interface ProviderSearchResult {
  tracks: Track[];
  albums: Album[];
  artists: ArtistSummary[];
}

export interface MusicProvider {
  readonly type: MusicProviderType;
  readonly baseUrl: string;

  ping(): Promise<ProviderPingResult>;
  getTracks(limit?: number, offset?: number, signal?: AbortSignal): Promise<Track[]>;
  getAlbums(size?: number, offset?: number): Promise<Album[]>;
  getArtists(): Promise<ArtistSummary[]>;
  getAlbumTracks(albumId: string): Promise<Track[]>;
  getArtistAlbums(artistId: string): Promise<Album[]>;
  getPlaylists(): Promise<PlaylistSummary[]>;
  getPlaylistTracks(playlistId: string): Promise<Track[]>;
  search(query: string, opts?: ProviderSearchOptions): Promise<ProviderSearchResult>;

  getStreamUrl(trackId: string, opts?: ProviderStreamOptions): string;
  getCoverArtUrl(coverId?: string, size?: number): string | undefined;

  getLyrics(trackId: string): Promise<LyricLine[]>;
  toggleStar(trackId: string, starred: boolean): Promise<void>;
  setRating(trackId: string, rating: number): Promise<void>;
  scrobble(trackId: string, submission?: boolean, timeMs?: number): Promise<void>;
  getSimilarTracks(trackId: string, count?: number): Promise<Track[]>;
  createPlaylist(name: string, trackIds?: string[]): Promise<PlaylistSummary>;

  // Optional extended capabilities (implemented where supported)
  setStreamOptions?(opts: { streamingQuality?: StreamingQuality; streamFormat?: StreamFormat }): void;
  getDownloadUrl?(trackId: string, quality?: StreamingQuality): string;
  getGenres?(): Promise<GenreItem[]>;
  getStarred?(): Promise<{ tracks: Track[]; albums: Album[]; artists: ArtistSummary[] }>;
  deletePlaylist?(playlistId: string): Promise<void>;
}
