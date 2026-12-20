import { SubsonicClient } from "../lib/subsonic";
import { SubsonicProvider } from "../lib/providers/subsonicProvider";
import type { MusicProvider } from "../lib/providers/types";
import type { Album, ArtistSummary, ServerConfig, Track } from "../types/music";

let activeClient: SubsonicClient | null = null;
let activeProvider: MusicProvider | null = null;

export function getActiveMusicProvider(): MusicProvider | null {
  return activeProvider;
}

export function setActiveMusicProvider(provider: MusicProvider | null): void {
  activeProvider = provider;
  activeClient = provider instanceof SubsonicProvider ? provider.client : null;
}

export function getActiveSubsonicClient(): SubsonicClient | null {
  if (activeClient) return activeClient;
  if (activeProvider instanceof SubsonicProvider) {
    return activeProvider.client;
  }
  return null;
}

export function setActiveSubsonicClient(client: SubsonicClient | null): void {
  activeClient = client;
  if (client) {
    activeProvider = new SubsonicProvider(client);
  } else if (activeProvider instanceof SubsonicProvider) {
    activeProvider = null;
  }
}

export function deriveArtistsFromCatalog(tracks: Track[], albums: Album[]): ArtistSummary[] {
  const map = new Map<string, ArtistSummary>();
  for (const alb of albums) {
    const existing = map.get(alb.artist);
    if (existing) {
      existing.albumCount += 1;
    } else {
      map.set(alb.artist, {
        id: alb.artistId || alb.artist,
        name: alb.artist,
        albumCount: 1,
        coverArtUrl: alb.coverArtUrl,
      });
    }
  }
  for (const t of tracks) {
    if (!map.has(t.artist)) {
      map.set(t.artist, {
        id: t.artistId || t.artist,
        name: t.artist,
        albumCount: 1,
        coverArtUrl: t.coverArtUrl,
      });
    }
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function mergeArtists(
  existingArtists: ArtistSummary[],
  extraTracks: Track[],
  albums: Album[]
): ArtistSummary[] {
  if (existingArtists.length === 0) {
    return deriveArtistsFromCatalog(extraTracks, albums);
  }
  if (extraTracks.length === 0) {
    return existingArtists;
  }
  const seenIds = new Set(existingArtists.map((a) => a.id));
  const seenNames = new Set(existingArtists.map((a) => a.name.trim().toLowerCase()));
  const added = deriveArtistsFromCatalog(extraTracks, []).filter((a) => {
    const normName = a.name.trim().toLowerCase();
    if (seenIds.has(a.id) || seenNames.has(normName)) return false;
    seenIds.add(a.id);
    seenNames.add(normName);
    return true;
  });
  return added.length > 0 ? [...existingArtists, ...added] : existingArtists;
}

export function companionAuthHeaders(config: ServerConfig): Record<string, string> {
  const headers: Record<string, string> = {};
  if (config.username && config.password) {
    headers["X-Emify-User"] = config.username;
    headers["X-Emify-Pass"] = config.password;
  }
  return headers;
}
