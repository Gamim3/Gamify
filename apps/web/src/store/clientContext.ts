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

export interface CompanionSessionToken {
  token: string;
  user: string;
  expiresAt: number;
  canMutate: boolean;
  cacheKey: string;
}

const SESSION_EXPIRY_SKEW_MS = 60_000;
const SESSION_EXCHANGE_TIMEOUT_MS = 4_000;

let cachedCompanionSession: CompanionSessionToken | null = null;
let inFlightSessionExchange: {
  cacheKey: string;
  promise: Promise<CompanionSessionToken | null>;
} | null = null;
const unsupportedSessionBases = new Set<string>();

function resolveCompanionBaseUrl(rawUrl?: string | null): string {
  const trimmed = (rawUrl ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed === "same-origin") {
    return typeof window !== "undefined" && window.location?.origin
      ? window.location.origin.replace(/\/+$/, "")
      : "";
  }
  return trimmed;
}

function buildCompanionSessionCacheKey(
  baseUrl: string,
  username: string,
  password: string
): string {
  return `${baseUrl.toLowerCase()}\0${username.trim()}\0${password}`;
}

export function isInsecureRemoteCompanionUrl(rawUrl?: string | null): boolean {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed || trimmed === "same-origin") return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "::1" ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function clearCompanionSession(): void {
  cachedCompanionSession = null;
  inFlightSessionExchange = null;
  unsupportedSessionBases.clear();
}

export function getCachedCompanionSession(
  config: Pick<ServerConfig, "companionUrl" | "username" | "password" | "demoMode">,
  baseUrlOverride?: string
): CompanionSessionToken | null {
  if (!cachedCompanionSession) return null;
  if (config.demoMode || !config.username || !config.password) return null;
  const baseUrl = resolveCompanionBaseUrl(baseUrlOverride ?? config.companionUrl);
  if (!baseUrl) return null;
  const cacheKey = buildCompanionSessionCacheKey(baseUrl, config.username, config.password);
  if (cachedCompanionSession.cacheKey !== cacheKey) return null;
  if (cachedCompanionSession.expiresAt * 1000 <= Date.now() + SESSION_EXPIRY_SKEW_MS) {
    cachedCompanionSession = null;
    return null;
  }
  return cachedCompanionSession;
}

export async function exchangeCompanionSession(
  config: Pick<ServerConfig, "companionUrl" | "username" | "password" | "demoMode">,
  opts?: { forceRefresh?: boolean; baseUrlOverride?: string }
): Promise<CompanionSessionToken | null> {
  if (config.demoMode || !config.username || !config.password) {
    return null;
  }
  const baseUrl = resolveCompanionBaseUrl(opts?.baseUrlOverride ?? config.companionUrl);
  if (!baseUrl) {
    return null;
  }
  const normalizedBase = baseUrl.toLowerCase();
  const cacheKey = buildCompanionSessionCacheKey(baseUrl, config.username, config.password);

  if (!opts?.forceRefresh) {
    if (unsupportedSessionBases.has(normalizedBase)) {
      return null;
    }
    const existing = getCachedCompanionSession(config, baseUrl);
    if (existing) {
      return existing;
    }
    if (inFlightSessionExchange && inFlightSessionExchange.cacheKey === cacheKey) {
      return inFlightSessionExchange.promise;
    }
  }

  const exchangePromise = (async (): Promise<CompanionSessionToken | null> => {
    const controller =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(), SESSION_EXCHANGE_TIMEOUT_MS)
      : null;
    try {
      const res = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: {
          "X-Emify-User": config.username,
          "X-Emify-Pass": config.password,
        },
        signal: controller?.signal,
      });
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        unsupportedSessionBases.add(normalizedBase);
        return null;
      }
      if (!res.ok) {
        if (
          (res.status === 401 || res.status === 403) &&
          cachedCompanionSession?.cacheKey === cacheKey
        ) {
          cachedCompanionSession = null;
        }
        return null;
      }
      const data = (await res.json().catch(() => null)) as {
        token?: unknown;
        user?: unknown;
        expiresAt?: unknown;
        canMutate?: unknown;
      } | null;
      if (
        !data ||
        typeof data.token !== "string" ||
        !data.token.trim() ||
        typeof data.expiresAt !== "number" ||
        !Number.isFinite(data.expiresAt)
      ) {
        return null;
      }
      const session: CompanionSessionToken = {
        token: data.token.trim(),
        user: typeof data.user === "string" && data.user.trim() ? data.user.trim() : config.username,
        expiresAt: data.expiresAt,
        canMutate: Boolean(data.canMutate),
        cacheKey,
      };
      cachedCompanionSession = session;
      unsupportedSessionBases.delete(normalizedBase);
      return session;
    } catch {
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (inFlightSessionExchange?.cacheKey === cacheKey) {
        inFlightSessionExchange = null;
      }
    }
  })();

  inFlightSessionExchange = { cacheKey, promise: exchangePromise };
  return exchangePromise;
}

export function companionAuthHeaders(config: ServerConfig): Record<string, string> {
  const cached = getCachedCompanionSession(config);
  if (cached) {
    return {
      Authorization: `Bearer ${cached.token}`,
    };
  }
  const headers: Record<string, string> = {};
  if (config.username && config.password) {
    headers["X-Emify-User"] = config.username;
    headers["X-Emify-Pass"] = config.password;
  }
  return headers;
}
