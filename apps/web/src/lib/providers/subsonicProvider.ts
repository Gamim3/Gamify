import { SubsonicClient } from "../subsonic";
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
import type {
  MusicProvider,
  ProviderPingResult,
  ProviderSearchOptions,
  ProviderSearchResult,
  ProviderStreamOptions,
} from "./types";

export class SubsonicProvider implements MusicProvider {
  readonly type: MusicProviderType = "subsonic";
  readonly baseUrl: string;
  readonly client: SubsonicClient;

  constructor(
    configOrClient: SubsonicClient | Pick<ServerConfig, "navidromeUrl" | "username" | "password">,
    timeoutMs?: number
  ) {
    if (configOrClient instanceof SubsonicClient) {
      this.client = configOrClient;
      const probe = configOrClient.getStreamUrl("__probe__");
      const restIdx = probe.indexOf("/rest/stream.view");
      this.baseUrl = restIdx >= 0 ? probe.slice(0, restIdx) : "";
    } else {
      this.baseUrl = configOrClient.navidromeUrl.trim().replace(/\/+$/, "");
      this.client = new SubsonicClient(configOrClient, timeoutMs);
    }
  }

  async ping(): Promise<ProviderPingResult> {
    const res = await this.client.ping();
    return {
      ok: true,
      serverVersion: res.serverVersion,
      openSubsonic: res.openSubsonic,
    };
  }

  async getTracks(limit = 200, offset = 0, signal?: AbortSignal): Promise<Track[]> {
    const target = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 200;
    const startOffset = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
    if (target <= 500) {
      return this.client.getSongsPage(target, startOffset, signal);
    }
    const collected: Track[] = [];
    let curOffset = startOffset;
    while (collected.length < target) {
      const pageSize = Math.min(500, target - collected.length);
      const page = await this.client.getSongsPage(pageSize, curOffset, signal);
      collected.push(...page);
      if (page.length < pageSize) break;
      curOffset += page.length;
    }
    return collected;
  }

  async getAlbums(size = 60, offset = 0): Promise<Album[]> {
    return this.client.getAlbums("newest", size, offset);
  }

  async getArtists(): Promise<ArtistSummary[]> {
    return this.client.getArtists();
  }

  async getAlbumTracks(albumId: string): Promise<Track[]> {
    return this.client.getAlbumTracks(albumId);
  }

  async getArtistAlbums(artistId: string): Promise<Album[]> {
    return this.client.getArtistAlbums(artistId);
  }

  async getPlaylists(): Promise<PlaylistSummary[]> {
    return this.client.getPlaylists();
  }

  async getPlaylistTracks(playlistId: string): Promise<Track[]> {
    return this.client.getPlaylistTracks(playlistId);
  }

  async search(query: string, opts?: ProviderSearchOptions): Promise<ProviderSearchResult> {
    return this.client.search(query, opts);
  }

  getStreamUrl(trackId: string, opts?: ProviderStreamOptions): string {
    return this.client.getStreamUrl(trackId, opts);
  }

  getCoverArtUrl(coverId?: string, size = 300): string | undefined {
    return this.client.getCoverArtUrl(coverId, size);
  }

  async getLyrics(trackId: string): Promise<LyricLine[]> {
    return this.client.getLyrics(trackId);
  }

  async toggleStar(trackId: string, starred: boolean): Promise<void> {
    return this.client.setStarred(trackId, starred);
  }

  async setRating(trackId: string, rating: number): Promise<void> {
    return this.client.setRating(trackId, rating);
  }

  async scrobble(trackId: string, submission = true, timeMs?: number): Promise<void> {
    return this.client.scrobble(trackId, submission, timeMs);
  }

  async getSimilarTracks(trackId: string, count = 15): Promise<Track[]> {
    return this.client.getSimilarSongs(trackId, count);
  }

  async createPlaylist(name: string, trackIds: string[] = []): Promise<PlaylistSummary> {
    return this.client.createPlaylist(name, trackIds);
  }

  setStreamOptions(opts: { streamingQuality?: StreamingQuality; streamFormat?: StreamFormat }): void {
    this.client.setStreamOptions(opts);
  }

  getDownloadUrl(trackId: string, quality: StreamingQuality = "original"): string {
    return this.client.getDownloadUrl(trackId, quality);
  }

  async getGenres(): Promise<GenreItem[]> {
    return this.client.getGenres();
  }

  async getStarred(): Promise<{ tracks: Track[]; albums: Album[]; artists: ArtistSummary[] }> {
    return this.client.getStarred();
  }

  async deletePlaylist(playlistId: string): Promise<void> {
    return this.client.deletePlaylist(playlistId);
  }
}
