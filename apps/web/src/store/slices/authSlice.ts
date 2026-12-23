import { clearAutoSession, isAndroidTauriRuntime, sendAutoSyncQueue } from "../../lib/androidAutoBridge";
import { audioEngine } from "../../lib/audioEngine";
import { applyGamifyTagsToAlbums, applyGamifyTagsToTracks } from "../../lib/gamifyTagStore";
import {
  clearCredentialVaultKey,
  computeServerId,
  sealCredentials,
  sealServerProfiles,
  unsealCredentials,
  unsealServerProfiles,
  type SavedServerEntry,
  type SavedServerProfile,
} from "../../lib/credentialVault";
import {
  clearAllCatalogSnapshots,
  deleteCatalogSnapshot,
  loadCatalogSnapshot,
  rehydrateCatalogUrls,
  saveCatalogSnapshot,
} from "../../lib/catalogCache";
import {
  DEMO_ALBUMS,
  DEMO_DEVICES,
  DEMO_GENRES,
  DEMO_INGEST_JOBS,
  DEMO_MIXES,
  DEMO_PLAYLISTS,
  DEMO_TRACKS,
} from "../../lib/demoData";
import {
  clearOfflineCache,
  listLocalPrivateTracks,
  listOfflineTracks,
  revokeAllObjectUrls,
  setOfflineCacheServerId,
} from "../../lib/offlineCache";
import { clearPluginSecretSettings } from "../../lib/pluginRegistry";
import { detectRuntimePlatform } from "../../lib/nativeBridge";
import { parseRoute } from "../../lib/router";
import {
  resolveTrackStreamUrl,
  SubsonicClient,
  SubsonicError,
  type StreamUrlOptions,
} from "../../lib/subsonic";
import { JellyfinProvider } from "../../lib/providers/jellyfinProvider";
import { PlexProvider } from "../../lib/providers/plexProvider";
import { SubsonicProvider } from "../../lib/providers/subsonicProvider";
import { ProviderError, type MusicProvider } from "../../lib/providers/types";
import type {
  Album,
  ArtistSummary,
  LyricLine,
  MusicProviderType,
  PlaylistSummary,
  RepeatMode,
  ServerConfig,
  SessionStatus,
  Track,
} from "../../types/music";
import {
  registerDontRecommendSyncContext,
  syncDontRecommendWithCompanion,
} from "../../lib/smartQueueEngine";
import {
  clearCompanionSession,
  companionAuthHeaders,
  deriveArtistsFromCatalog,
  exchangeCompanionSession,
  setActiveMusicProvider,
  setActiveSubsonicClient,
} from "../clientContext";
import type { EmifySliceCreator } from "../types";
import { loadPersistedActiveQueue } from "./playbackSlice";

export const PREFS_STORAGE_KEY = "emify_server_prefs_v1";
export const SESSION_STORAGE_KEY = "emify_session_v1";
export const REMEMBERED_STORAGE_KEY = "emify_remembered_session_v1";
export const DEMO_SESSION_KEY = "emify_demo_session_v1";
export const LOCAL_ONLY_SESSION_KEY = "emify_local_only_session_v1";
export const LEGACY_CONFIG_KEY = "emify_server_config_v1";
export const SERVER_PROFILES_KEY = "emify_server_profiles_v1";
export const SERVER_PROFILES_META_KEY = "emify_server_profiles_meta_v1";
export const SERVER_PROVIDER_META_KEY = "emify_server_provider_meta_v1";

interface ServerProviderMeta {
  providerType: MusicProviderType;
  usesApiKey?: boolean;
}

function isValidProviderType(v: unknown): v is MusicProviderType {
  return v === "subsonic" || v === "jellyfin" || v === "plex";
}

function loadServerProviderMetaMap(): Record<string, ServerProviderMeta> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(SERVER_PROVIDER_META_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, ServerProviderMeta> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v === "object" && isValidProviderType((v as ServerProviderMeta).providerType)) {
        out[k] = {
          providerType: (v as ServerProviderMeta).providerType,
          usesApiKey: Boolean((v as ServerProviderMeta).usesApiKey),
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveServerProviderMeta(serverId: string, meta: ServerProviderMeta): void {
  if (typeof localStorage === "undefined") return;
  try {
    const existing = loadServerProviderMetaMap();
    existing[serverId] = meta;
    localStorage.setItem(SERVER_PROVIDER_META_KEY, JSON.stringify(existing));
  } catch {
    // ignore storage errors
  }
}

function providerDisplayName(type: MusicProviderType): string {
  switch (type) {
    case "jellyfin":
      return "Jellyfin";
    case "plex":
      return "Plex";
    default:
      return "Navidrome";
  }
}

function hasStoredSessionHint(): boolean {
  try {
    if (typeof sessionStorage !== "undefined") {
      if (sessionStorage.getItem(SESSION_STORAGE_KEY) || sessionStorage.getItem(DEMO_SESSION_KEY)) {
        return true;
      }
    }
    if (typeof localStorage !== "undefined") {
      if (
        localStorage.getItem(REMEMBERED_STORAGE_KEY) ||
        localStorage.getItem(LOCAL_ONLY_SESSION_KEY) ||
        localStorage.getItem(LEGACY_CONFIG_KEY)
      ) {
        return true;
      }
    }
  } catch {
    // ignore storage errors
  }
  return false;
}

function loadSavedServerProfilesMeta(): SavedServerProfile[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(SERVER_PROFILES_META_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is SavedServerProfile =>
        Boolean(p) &&
        typeof p === "object" &&
        typeof (p as SavedServerProfile).serverId === "string" &&
        typeof (p as SavedServerProfile).navidromeUrl === "string" &&
        typeof (p as SavedServerProfile).username === "string"
    );
  } catch {
    return [];
  }
}

function saveServerProfilesMeta(profiles: SavedServerProfile[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    // Strictly non-secret metadata only — passwords are kept exclusively in sealed SERVER_PROFILES_KEY
    localStorage.setItem(SERVER_PROFILES_META_KEY, JSON.stringify(profiles));
  } catch {
    // ignore storage errors
  }
}

function deriveServerLabel(navidromeUrl: string, username: string): string {
  try {
    const u = new URL(navidromeUrl);
    return `${username}@${u.host}`;
  } catch {
    return `${username}@${navidromeUrl}`;
  }
}

export function deriveAlbumsFromLocalTracks(tracks: Track[]): Album[] {
  const byKey = new Map<string, Album>();
  for (const t of tracks) {
    const albumName = (t.album || "Local Library").trim() || "Local Library";
    const artistName = (t.artist || "Local Artist").trim() || "Local Artist";
    const key = `${albumName.toLowerCase()}::${artistName.toLowerCase()}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.songCount += 1;
    } else {
      byKey.set(key, {
        id: `local-album-${key}`,
        name: albumName,
        artist: artistName,
        year: t.year,
        genre: t.genre,
        songCount: 1,
        coverArtUrl: t.coverArtUrl,
        palette: t.palette,
      });
    }
  }
  return Array.from(byKey.values());
}

const COMPANION_HEALTH_TIMEOUT_MS = 5_000;
const CATALOG_PAGE_SIZE = 200;
const MAX_CATALOG_PAGES = 50;
let hydrateInFlightPromise: Promise<void> | null = null;
let authEpoch = 0;
let catalogSyncController: AbortController | null = null;

function abortCatalogSync(): void {
  catalogSyncController?.abort();
  catalogSyncController = null;
}

async function fetchPaginatedServerAlbums(
  client: SubsonicClient,
  isCurrent: () => boolean
): Promise<Album[]> {
  const PAGE_SIZE = 500;
  const MAX_ALBUM_PAGES = 20;
  const collected: Album[] = [];
  const seen = new Set<string>();
  for (let pageIdx = 0; pageIdx < MAX_ALBUM_PAGES; pageIdx++) {
    if (!isCurrent()) break;
    let page: Album[];
    try {
      page = await client.getAlbums("newest", PAGE_SIZE, pageIdx * PAGE_SIZE);
    } catch {
      if (pageIdx === 0) throw new Error("Failed to load albums from Navidrome");
      break;
    }
    if (!isCurrent() || page.length === 0) break;
    let added = 0;
    for (const alb of page) {
      if (!seen.has(alb.id)) {
        seen.add(alb.id);
        collected.push(alb);
        added++;
      }
    }
    if (page.length < PAGE_SIZE || added === 0) break;
  }
  return collected;
}

async function fetchPaginatedServerSongs(
  client: SubsonicClient,
  isCurrent: () => boolean,
  signal?: AbortSignal
): Promise<Track[]> {
  const collected: Track[] = [];
  const seen = new Set<string>();
  for (let pageIdx = 0; pageIdx < MAX_CATALOG_PAGES; pageIdx++) {
    if (!isCurrent()) break;
    let page: Track[];
    try {
      page = await client.getSongsPage(
        CATALOG_PAGE_SIZE,
        pageIdx * CATALOG_PAGE_SIZE,
        signal
      );
    } catch {
      break;
    }
    if (!isCurrent() || page.length === 0) break;
    let added = 0;
    for (const tr of page) {
      if (!seen.has(tr.id)) {
        seen.add(tr.id);
        collected.push(tr);
        added++;
      }
    }
    if (page.length < CATALOG_PAGE_SIZE || added === 0) break;
  }
  return collected;
}

interface ServerPrefs {
  providerType?: MusicProviderType;
  navidromeUrl: string;
  companionUrl: string;
  username: string;
  rememberSession: boolean;
}

interface StoredCredentials {
  navidromeUrl: string;
  username: string;
  password: string;
  companionUrl?: string;
}

interface ViteImportMetaEnv {
  VITE_NAVIDROME_URL?: string;
  VITE_COMPANION_URL?: string;
  PROD?: boolean;
}

function getViteEnv(): ViteImportMetaEnv {
  return ((import.meta as unknown as { env?: ViteImportMetaEnv }).env) ?? {};
}

function getDefaultNavidromeUrl(): string {
  const env = getViteEnv();
  const envUrl = env.VITE_NAVIDROME_URL;
  if (typeof envUrl === "string" && envUrl.trim()) {
    const trimmed = envUrl.trim();
    if (trimmed === "same-origin" && typeof window !== "undefined" && window.location?.origin) {
      return window.location.origin.replace(/\/+$/, "");
    }
    return trimmed.replace(/\/+$/, "");
  }
  if (env.PROD && typeof window !== "undefined") {
    const host = window.location.hostname;
    if (host && host !== "localhost" && host !== "127.0.0.1") {
      return window.location.origin;
    }
  }
  return "";
}

function getDefaultCompanionUrl(): string {
  const envUrl = getViteEnv().VITE_COMPANION_URL;
  if (typeof envUrl === "string" && envUrl.trim()) {
    const trimmed = envUrl.trim();
    if (trimmed === "same-origin" && typeof window !== "undefined" && window.location?.origin) {
      return window.location.origin.replace(/\/+$/, "");
    }
    return trimmed.replace(/\/+$/, "");
  }
  return "";
}

function loadServerPrefs(): ServerPrefs {
  if (typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(PREFS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<ServerPrefs>;
        return {
          providerType: isValidProviderType(parsed.providerType) ? parsed.providerType : "subsonic",
          navidromeUrl: typeof parsed.navidromeUrl === "string" ? parsed.navidromeUrl : getDefaultNavidromeUrl(),
          companionUrl: typeof parsed.companionUrl === "string" ? parsed.companionUrl : getDefaultCompanionUrl(),
          username: typeof parsed.username === "string" ? parsed.username : "",
          rememberSession: Boolean(parsed.rememberSession),
        };
      }
    } catch {
      // ignore storage errors
    }
  }
  return {
    providerType: "subsonic",
    navidromeUrl: getDefaultNavidromeUrl(),
    companionUrl: getDefaultCompanionUrl(),
    username: "",
    rememberSession: false,
  };
}

function saveServerPrefs(prefs: ServerPrefs): void {
  if (typeof localStorage === "undefined") return;
  try {
    // Strictly non-secret metadata only — password / apiKey is never stored here
    localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({
        providerType: prefs.providerType ?? "subsonic",
        navidromeUrl: prefs.navidromeUrl,
        companionUrl: prefs.companionUrl,
        username: prefs.username,
        rememberSession: prefs.rememberSession,
      })
    );
  } catch {
    // ignore storage errors
  }
}

async function readStoredCredentials(
  storage: Storage | undefined,
  key: string
): Promise<StoredCredentials | null> {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const unsealed = await unsealCredentials(raw);
    if (!unsealed) return null;
    if (unsealed.wasLegacy) {
      // Automatically migrate legacy plaintext entry to AES-256-GCM sealed payload
      try {
        storage.setItem(key, await sealCredentials(unsealed.creds));
      } catch {
        // ignore storage quota errors during migration
      }
    }
    return unsealed.creds;
  } catch {
    return null;
  }
}

export function normalizeServerUrl(
  raw: string,
  label = "Navidrome server"
): { url: string; error?: string } {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) {
    return { url: "", error: `Enter a valid http:// or https:// ${label} URL.` };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { url: "", error: `Enter a valid http:// or https:// ${label} URL.` };
    }
    return { url: trimmed };
  } catch {
    return { url: "", error: `Enter a valid http:// or https:// ${label} URL.` };
  }
}

function clearLocalOnlyStorage(): void {
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(LOCAL_ONLY_SESSION_KEY);
    } catch {
      // ignore
    }
  }
}

function clearActiveTabStorage(): void {
  if (typeof sessionStorage !== "undefined") {
    try {
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
      sessionStorage.removeItem(DEMO_SESSION_KEY);
    } catch {
      // ignore
    }
  }
  clearLocalOnlyStorage();
}

function clearSecretStorage(): void {
  clearActiveTabStorage();
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(REMEMBERED_STORAGE_KEY);
      localStorage.removeItem(LEGACY_CONFIG_KEY);
      localStorage.removeItem(LOCAL_ONLY_SESSION_KEY);
    } catch {
      // ignore
    }
  }
  clearPluginSecretSettings();
  void clearCredentialVaultKey();
}

export interface LoginOptions {
  allowOfflineFallback?: boolean;
}

function rehydratePersistedQueue(
  navidromeUrl: string,
  username: string,
  catalogTracks: Track[],
  client: SubsonicClient | null,
  streamPrefs: StreamUrlOptions
): {
  queue: Track[];
  queueIndex: number;
  currentTrack: Track | null;
  currentTime: number;
  duration: number;
  shuffle: boolean;
  repeatMode: RepeatMode;
} | null {
  const saved = loadPersistedActiveQueue(navidromeUrl, username);
  if (!saved) return null;

  const byId = new Map(catalogTracks.map((t) => [t.id, t]));
  const restored: Track[] = [];
  for (const item of saved.queue) {
    const fresh = byId.get(item.id);
    if (fresh) {
      restored.push(fresh);
      continue;
    }
    if (item.source === "local_private") {
      // Ephemeral blob URLs cannot survive a reload unless rehydrated into catalogTracks
      continue;
    }
    if (item.source === "navidrome" && client) {
      const freshStreamUrl = resolveTrackStreamUrl(item, client, streamPrefs) ?? item.streamUrl;
      const freshCoverArtUrl = item.coverArtId
        ? client.getCoverArtUrl(item.coverArtId)
        : item.coverArtUrl;
      restored.push({
        ...item,
        streamUrl: freshStreamUrl,
        coverArtUrl: freshCoverArtUrl,
      });
      continue;
    }
    restored.push(item);
  }

  if (restored.length === 0) return null;

  let idx = Math.max(0, Math.min(restored.length - 1, saved.queueIndex));
  if (saved.currentTrackId && restored[idx]?.id !== saved.currentTrackId) {
    const found = restored.findIndex((t) => t.id === saved.currentTrackId);
    if (found >= 0) idx = found;
  }

  const currentTrack = restored[idx] ?? null;
  const duration = currentTrack?.durationSecs ?? 0;
  const currentTime =
    duration > 0 ? Math.max(0, Math.min(duration - 1, saved.currentTime)) : 0;

  return {
    queue: restored,
    queueIndex: idx,
    currentTrack,
    currentTime,
    duration,
    shuffle: saved.shuffle,
    repeatMode: saved.repeatMode,
  };
}

export interface AuthSlice {
  sessionStatus: SessionStatus;
  hydratingSession: boolean;
  authError: string | null;
  serverConfig: ServerConfig;
  rememberSession: boolean;
  serverVersion: string | null;
  companionConnected: boolean;
  serverModalOpen: boolean;
  guestJamCode: string | null;
  guestJamToken: string | null;
  activeServerId: string | null;
  savedServers: SavedServerProfile[];

  // Legacy compatibility aliases
  config: ServerConfig;
  connectionStatus: "demo" | "connected" | "connecting" | "error" | "disconnected";
  connectionError: string | null;

  login: (
    cfg: Omit<ServerConfig, "demoMode"> | ServerConfig,
    remember?: boolean,
    options?: LoginOptions
  ) => Promise<boolean>;
  switchServer: (serverId: string) => Promise<boolean>;
  removeServerProfile: (serverId: string) => Promise<void>;
  enterDemoMode: () => void;
  enterLocalLibraryMode: () => Promise<void>;
  enterGuestJam: (code: string, token?: string) => void;
  exitGuestJam: (options?: { updateUrl?: boolean }) => void;
  logout: () => void;
  hydrateSession: () => Promise<void>;

  // Legacy aliases
  connectServer: (cfg: ServerConfig, remember?: boolean) => Promise<boolean>;
  useDemoMode: () => void;
  setServerModalOpen: (open: boolean) => void;
}

export const createAuthSlice: EmifySliceCreator<AuthSlice> = (set, get) => {
  const initialPrefs = loadServerPrefs();
  const initialConfig: ServerConfig = {
    providerType: initialPrefs.providerType ?? "subsonic",
    navidromeUrl: initialPrefs.navidromeUrl,
    username: initialPrefs.username,
    password: "",
    companionUrl: initialPrefs.companionUrl,
    demoMode: false,
  };

  const teardownActiveSession = () => {
    abortCatalogSync();
    get().cancelDownloads();
    hydrateInFlightPromise = null;
    audioEngine.stop();
    get().setSleepTimer(null);
    get().disconnectRealtime();
    get().leaveJamSession();
    setActiveMusicProvider(null);
    setActiveSubsonicClient(null);
    clearCompanionSession();
    registerDontRecommendSyncContext(null);
    revokeAllObjectUrls();
  };

  const getEmptySessionCatalogAndMediaState = () => ({
    serverVersion: null,
    companionConnected: false,
    serverModalOpen: false,
    settingsModalOpen: false,
    inspectedTrack: null,
    nowPlayingOpen: false,
    mobileQueueOpen: false,
    eqModalOpen: false,
    guestJamCode: null,
    guestJamToken: null,
    jamRoomCode: null,
    selectedAlbum: null,
    selectedAlbumTracks: [] as Track[],
    selectedArtistName: null,
    selectedArtistAlbums: [] as Album[],
    selectedPlaylistId: null,
    selectedPlaylistTracks: [] as Track[],
    tracks: [] as Track[],
    albums: [] as Album[],
    artists: [] as ArtistSummary[],
    playlists: [] as PlaylistSummary[],
    queue: [] as Track[],
    queueIndex: 0,
    currentTrack: null,
    playSessionId: get().playSessionId + 1,
    scrobbledPlaySessionId: null,
    downloadingIds: {} as Record<string, boolean>,
    offlineTrackIds: [] as string[],
    localTracks: [] as Track[],
    offlineStorageBytes: 0,
    localStorageBytes: 0,
    cacheStats: {
      ...get().cacheStats,
      offlineTrackCount: 0,
      offlineStorageBytes: 0,
      localTrackCount: 0,
      localStorageBytes: 0,
    },
    isPlaying: false,
    isTransitioning: false,
    autoMixStatus: null,
    sleepTimerEndsAt: null,
    sleepAfterTrack: false,
    duration: 0,
    currentTime: 0,
    activeLyrics: [] as LyricLine[],
    relatedTracks: [] as Track[],
    wsError: null,
    castError: null,
    activeCastTargetId: null,
    remotePlaybackState: null,
    jamError: null,
    jamEndedReason: null,
  });

  const transitionToUnauthenticatedWithError = (msg: string) => {
    teardownActiveSession();
    clearActiveTabStorage();
    set({
      ...getEmptySessionCatalogAndMediaState(),
      sessionStatus: "unauthenticated",
      authError: msg,
      connectionStatus: "error",
      connectionError: msg,
    });
  };

  return {
    sessionStatus: "unauthenticated",
    hydratingSession: hasStoredSessionHint(),
    authError: null,
    serverConfig: initialConfig,
    rememberSession: initialPrefs.rememberSession,
    serverVersion: null,
    companionConnected: false,
    serverModalOpen: false,
    guestJamCode: null,
    guestJamToken: null,
    activeServerId: null,
    savedServers: loadSavedServerProfilesMeta(),

    config: initialConfig,
    connectionStatus: "disconnected",
    connectionError: null,

    login: async (cfg, remember = get().rememberSession, options) => {
      const providerType: MusicProviderType = cfg.providerType ?? "subsonic";
      const label = `${providerDisplayName(providerType)} server`;
      const urlCheck = normalizeServerUrl(cfg.navidromeUrl, label);
      if (urlCheck.error) {
        authEpoch++;
        transitionToUnauthenticatedWithError(urlCheck.error);
        return false;
      }

      const rawUsername = (cfg.username ?? "").trim();
      const rawPassword = cfg.password ?? "";
      const rawApiKey = (cfg.apiKey ?? "").trim();

      if (providerType === "subsonic") {
        if (!rawUsername) {
          authEpoch++;
          transitionToUnauthenticatedWithError("Enter your Navidrome username.");
          return false;
        }
        if (!rawPassword) {
          authEpoch++;
          transitionToUnauthenticatedWithError("Enter your Navidrome password.");
          return false;
        }
      } else if (providerType === "jellyfin") {
        if (!rawApiKey && (!rawUsername || !rawPassword)) {
          authEpoch++;
          transitionToUnauthenticatedWithError(
            "Enter your Jellyfin username and password, or provide an API key."
          );
          return false;
        }
      } else if (providerType === "plex") {
        if (!rawApiKey && !rawPassword) {
          authEpoch++;
          transitionToUnauthenticatedWithError("Enter your X-Plex-Token.");
          return false;
        }
      }

      const usesApiKey =
        providerType === "plex" || (providerType === "jellyfin" && Boolean(rawApiKey));
      const effectiveToken = rawApiKey || (providerType === "plex" ? rawPassword : "");
      const username =
        rawUsername ||
        (providerType === "plex" ? "plex" : providerType === "jellyfin" ? "jellyfin-apikey" : "");

      let companionUrl = "";
      if (cfg.companionUrl?.trim()) {
        const compCheck = normalizeServerUrl(cfg.companionUrl, "Gamify Connect");
        if (compCheck.error) {
          authEpoch++;
          transitionToUnauthenticatedWithError(compCheck.error);
          return false;
        }
        companionUrl = compCheck.url;
      }

      const epoch = ++authEpoch;
      abortCatalogSync();
      get().cancelDownloads();

      set({
        sessionStatus: "authenticating",
        authError: null,
        connectionStatus: "connecting",
        connectionError: null,
      });

      const normalizedConfig: ServerConfig = {
        providerType,
        navidromeUrl: urlCheck.url,
        username,
        password: rawPassword,
        apiKey: effectiveToken || undefined,
        companionUrl,
        demoMode: false,
      };

      try {
        let provider: MusicProvider;
        let subsonicClient: SubsonicClient | null = null;

        if (providerType === "jellyfin") {
          const jf = new JellyfinProvider({
            baseUrl: normalizedConfig.navidromeUrl,
            username: rawUsername,
            password: normalizedConfig.password,
            apiKey: effectiveToken || undefined,
          });
          jf.setStreamOptions({
            streamingQuality: get().streamingQuality,
            streamFormat: get().streamFormat,
          });
          provider = jf;
        } else if (providerType === "plex") {
          provider = new PlexProvider({
            baseUrl: normalizedConfig.navidromeUrl,
            token: effectiveToken,
            companionProxyBaseUrl: companionUrl || undefined,
          });
        } else {
          subsonicClient = new SubsonicClient(normalizedConfig);
          subsonicClient.setStreamOptions({
            streamingQuality: get().streamingQuality,
            streamFormat: get().streamFormat,
          });
          provider = new SubsonicProvider(subsonicClient);
        }

        const ping = await provider.ping();
        if (epoch !== authEpoch) return false;

        const catalogController =
          typeof AbortController !== "undefined" ? new AbortController() : null;
        catalogSyncController = catalogController;

        let albums: Album[];
        let serverTracks: Track[];
        let serverPlaylists: PlaylistSummary[];
        let serverArtists: ArtistSummary[];
        let serverGenres: Awaited<ReturnType<SubsonicClient["getGenres"]>>;

        if (subsonicClient) {
          const [subAlbums, pagedTracks, subPlaylists, subArtists, subGenres] = await Promise.all([
            fetchPaginatedServerAlbums(
              subsonicClient,
              () => epoch === authEpoch && !catalogController?.signal.aborted
            ),
            fetchPaginatedServerSongs(
              subsonicClient,
              () => epoch === authEpoch && !catalogController?.signal.aborted,
              catalogController?.signal
            ),
            subsonicClient.getPlaylists().catch(() => []),
            subsonicClient.getArtists().catch(() => []),
            subsonicClient.getGenres().catch(() => []),
          ]);
          albums = subAlbums;
          serverTracks = pagedTracks;
          serverPlaylists = subPlaylists;
          serverArtists = subArtists;
          serverGenres = subGenres;
        } else {
          const [provAlbums, provTracks, provPlaylists, provArtists, provGenres] =
            await Promise.all([
              provider.getAlbums(500, 0).catch(() => [] as Album[]),
              provider.getTracks(1000, 0, catalogController?.signal).catch(() => [] as Track[]),
              provider.getPlaylists().catch(() => [] as PlaylistSummary[]),
              provider.getArtists().catch(() => [] as ArtistSummary[]),
              provider.getGenres ? provider.getGenres().catch(() => []) : Promise.resolve([]),
            ]);
          albums = provAlbums;
          serverTracks = provTracks;
          serverPlaylists = provPlaylists;
          serverArtists = provArtists;
          serverGenres = provGenres;
        }

        if (catalogSyncController === catalogController) {
          catalogSyncController = null;
        }
        if (epoch !== authEpoch) return false;

        if (serverTracks.length === 0 && subsonicClient) {
          serverTracks = await subsonicClient.getRandomSongs(80).catch(() => [] as Track[]);
          if (epoch !== authEpoch) return false;
        }

        let companionConnected = false;
        const probeHealth = async (
          baseUrl: string,
          requireServiceMatch: boolean,
          timeoutMs = COMPANION_HEALTH_TIMEOUT_MS
        ): Promise<boolean> => {
          const controller =
            typeof AbortController !== "undefined" ? new AbortController() : null;
          const timer = controller
            ? setTimeout(() => controller.abort(), timeoutMs)
            : null;
          try {
            const res = await fetch(
              `${baseUrl}/health`,
              controller ? { signal: controller.signal } : undefined
            );
            if (!res.ok) return false;
            if (!requireServiceMatch) return true;
            const body = (await res.json().catch(() => null)) as
              | { status?: string; service?: string }
              | null;
            return body?.status === "ok" && body?.service === "emify-companion";
          } catch {
            return false;
          } finally {
            if (timer !== null) clearTimeout(timer);
          }
        };

        if (companionUrl) {
          companionConnected = await probeHealth(companionUrl, false);
        } else {
          // Single-URL auto-discovery: if the unified server URL (or current web origin)
          // also proxies Gamify Connect (/health), link it automatically with no 2nd IP needed.
          const candidates: string[] = [urlCheck.url];
          if (
            typeof window !== "undefined" &&
            window.location?.origin &&
            (window.location.protocol === "http:" || window.location.protocol === "https:")
          ) {
            const origin = window.location.origin.replace(/\/+$/, "");
            if (origin && !candidates.includes(origin)) {
              candidates.push(origin);
            }
          }
          for (const candidate of candidates) {
            if (epoch !== authEpoch) return false;
            if (await probeHealth(candidate, true, 2_500)) {
              companionUrl = candidate;
              normalizedConfig.companionUrl = candidate;
              companionConnected = true;
              break;
            }
          }
        }
        if (epoch !== authEpoch) return false;

        setActiveMusicProvider(provider);

        const vaultSecret = usesApiKey ? effectiveToken : normalizedConfig.password;

        // Scope credential storage securely using AES-256-GCM sealed payloads (never plaintext)
        const canSealSecurely = typeof crypto !== "undefined" && Boolean(crypto.subtle);
        const sealedPayload = canSealSecurely
          ? await sealCredentials({
              navidromeUrl: normalizedConfig.navidromeUrl,
              username: normalizedConfig.username,
              password: vaultSecret,
              companionUrl: normalizedConfig.companionUrl,
            })
          : null;
        if (epoch !== authEpoch) return false;

        if (typeof sessionStorage !== "undefined") {
          try {
            sessionStorage.removeItem(DEMO_SESSION_KEY);
            if (sealedPayload) {
              sessionStorage.setItem(SESSION_STORAGE_KEY, sealedPayload);
            } else {
              sessionStorage.removeItem(SESSION_STORAGE_KEY);
            }
          } catch {
            // ignore
          }
        }

        saveServerPrefs({
          providerType,
          navidromeUrl: normalizedConfig.navidromeUrl,
          companionUrl: normalizedConfig.companionUrl ?? "",
          username: normalizedConfig.username,
          rememberSession: Boolean(remember),
        });

        const activeServerId = computeServerId(
          normalizedConfig.navidromeUrl,
          normalizedConfig.username
        );
        saveServerProviderMeta(activeServerId, { providerType, usesApiKey });
        setOfflineCacheServerId(activeServerId);

        if (typeof localStorage !== "undefined") {
          try {
            localStorage.removeItem(LEGACY_CONFIG_KEY);
            // Only persist remembered credentials in localStorage when Web Crypto AES-GCM is available
            if (remember && sealedPayload) {
              localStorage.setItem(REMEMBERED_STORAGE_KEY, sealedPayload);
              // Upsert into multi-server sealed vault
              const existingEntries = await unsealServerProfiles(
                localStorage.getItem(SERVER_PROFILES_KEY)
              );
              const nextEntry: SavedServerEntry = {
                serverId: activeServerId,
                label: deriveServerLabel(normalizedConfig.navidromeUrl, normalizedConfig.username),
                navidromeUrl: normalizedConfig.navidromeUrl,
                username: normalizedConfig.username,
                password: vaultSecret,
                companionUrl: normalizedConfig.companionUrl ?? "",
                lastUsedAt: Date.now(),
              };
              const mergedEntries = [
                nextEntry,
                ...existingEntries.filter((e) => e.serverId !== activeServerId),
              ].slice(0, 12);
              const sealedProfiles = await sealServerProfiles(mergedEntries);
              if (sealedProfiles) {
                localStorage.setItem(SERVER_PROFILES_KEY, sealedProfiles);
                const meta: SavedServerProfile[] = mergedEntries.map(
                  ({ password: _pw, ...rest }) => rest
                );
                saveServerProfilesMeta(meta);
                set({ savedServers: meta, activeServerId });
              }
            } else {
              localStorage.removeItem(REMEMBERED_STORAGE_KEY);
              set({ activeServerId });
            }
          } catch {
            // ignore
          }
        } else {
          set({ activeServerId });
        }

        const [offline, local] = await Promise.all([
          listOfflineTracks(),
          listLocalPrivateTracks(),
        ]);
        if (epoch !== authEpoch) {
          const status = get().sessionStatus;
          if (status === "unauthenticated" || status === "guest_jam") {
            revokeAllObjectUrls();
          }
          return false;
        }

        const offlineMap = new Map(offline.tracks.map((t) => [t.id, t]));
        const seenInitialIds = new Set<string>();
        const unified: Track[] = [];
        for (const lt of local.tracks) {
          if (!seenInitialIds.has(lt.id)) {
            seenInitialIds.add(lt.id);
            unified.push(lt);
          }
        }
        for (const st of serverTracks) {
          if (!seenInitialIds.has(st.id)) {
            seenInitialIds.add(st.id);
            unified.push(offlineMap.get(st.id) ?? st);
          }
        }

        const resolvedArtists =
          serverArtists.length > 0
            ? serverArtists
            : deriveArtistsFromCatalog(unified, albums);
        const resolvedPlaylists =
          serverPlaylists.length > 0 ? serverPlaylists : DEMO_PLAYLISTS;

        void saveCatalogSnapshot({
          navidromeUrl: normalizedConfig.navidromeUrl,
          username: normalizedConfig.username,
          serverVersion: ping.serverVersion,
          tracks: serverTracks,
          albums,
          artists: resolvedArtists,
          playlists: resolvedPlaylists,
        });

        get().setSleepTimer(null);
        get().disconnectRealtime();
        get().leaveJamSession();

        const restoredQueue = rehydratePersistedQueue(
          normalizedConfig.navidromeUrl,
          normalizedConfig.username,
          unified,
          subsonicClient,
          {
            streamingQuality: get().streamingQuality,
            streamFormat: get().streamFormat,
          }
        );

        if (restoredQueue && restoredQueue.queue.length > 0) {
          sendAutoSyncQueue(restoredQueue.queue, restoredQueue.queueIndex, {
            positionSec: restoredQueue.currentTime,
            shuffle: restoredQueue.shuffle,
            repeatMode: restoredQueue.repeatMode,
            onlyIfIdle: true,
          });
        }

        set({
          ...getEmptySessionCatalogAndMediaState(),
          sessionStatus: "authenticated",
          authError: null,
          serverConfig: normalizedConfig,
          config: normalizedConfig,
          rememberSession: Boolean(remember),
          connectionStatus: "connected",
          connectionError: null,
          serverVersion: ping.serverVersion || ping.serverName || providerDisplayName(providerType),
          companionConnected,
          albums: applyGamifyTagsToAlbums(albums),
          albumListType: "newest",
          albumListGenre: null,
          albumsHasMore: albums.length >= 500,
          tracks: applyGamifyTagsToTracks(unified),
          tracksHasMore: serverTracks.length >= 200,
          artists: resolvedArtists,
          playlists: resolvedPlaylists,
          genres: serverGenres.length > 0 ? serverGenres : DEMO_GENRES,
          mixes: DEMO_MIXES,
          queue: restoredQueue?.queue ?? [],
          queueIndex: restoredQueue?.queueIndex ?? 0,
          currentTrack: restoredQueue?.currentTrack ?? null,
          currentTime: restoredQueue?.currentTime ?? 0,
          duration: restoredQueue?.duration ?? 0,
          shuffle: restoredQueue?.shuffle ?? false,
          repeatMode: restoredQueue?.repeatMode ?? "off",
          activeLyrics: restoredQueue?.currentTrack?.syncedLyrics ?? [],
          relatedTracks: [],
          offlineTrackIds: offline.tracks.map((t) => t.id),
          localTracks: local.tracks,
          offlineStorageBytes: offline.totalBytes,
          localStorageBytes: local.totalBytes,
          cacheStats: {
            offlineTrackCount: offline.tracks.length,
            offlineStorageBytes: offline.totalBytes,
            localTrackCount: local.tracks.length,
            localStorageBytes: local.totalBytes,
            quotaBytes: get().cacheStats.quotaBytes,
          },
        });

        if (restoredQueue?.currentTrack) {
          const restoredTrack = restoredQueue.currentTrack;
          const restoredNext =
            restoredQueue.queue.length > 1
              ? restoredQueue.queue[(restoredQueue.queueIndex + 1) % restoredQueue.queue.length] ??
                null
              : null;
          if (!isAndroidTauriRuntime() || restoredTrack.source === "local_private") {
            void audioEngine.loadAndPlay(restoredTrack, false).then(() => {
              if (restoredQueue.currentTime > 1 && get().currentTrack?.id === restoredTrack.id) {
                audioEngine.seek(restoredQueue.currentTime);
              }
            });
            audioEngine.preloadNext(restoredNext);
          }
          if (restoredTrack.source !== "local_private") {
            provider
              .getLyrics(restoredTrack.id)
              .then((lines) => {
                if (
                  get().sessionStatus !== "unauthenticated" &&
                  get().currentTrack?.id === restoredTrack.id &&
                  lines.length > 0
                ) {
                  set({ activeLyrics: lines });
                }
              })
              .catch(() => {});
          }
        } else {
          audioEngine.stop();
        }

        if (companionConnected) {
          if (companionUrl && normalizedConfig.username && normalizedConfig.password) {
            await exchangeCompanionSession(normalizedConfig).catch(() => null);
            if (epoch !== authEpoch) return false;
          }
          void get().refreshCompanionData();
          get().connectRealtime();
          if (companionUrl) {
            registerDontRecommendSyncContext(() => {
              const cur = get();
              if (!cur.companionConnected || !cur.serverConfig.companionUrl) return null;
              return {
                companionBase: cur.serverConfig.companionUrl,
                headers: companionAuthHeaders(cur.serverConfig),
              };
            });
            audioEngine.setCompanionLoudnessProvider(() => {
              const cur = get();
              if (!cur.companionConnected || !cur.serverConfig.companionUrl) return null;
              return {
                companionBase: cur.serverConfig.companionUrl,
                headers: companionAuthHeaders(cur.serverConfig),
              };
            });
            void syncDontRecommendWithCompanion(
              companionUrl,
              companionAuthHeaders(normalizedConfig)
            );
          }
        }
        if (epoch !== authEpoch) return false;
        await get().resolveActiveRouteDetail();
        return epoch === authEpoch;
      } catch (err) {
        if (epoch !== authEpoch) return false;
        abortCatalogSync();
        const msg =
          err instanceof Error
            ? err.message
            : `Failed to connect to ${providerDisplayName(providerType)}`;

        const errKind =
          err instanceof SubsonicError || err instanceof ProviderError ? err.kind : null;

        if (errKind === "auth") {
          void deleteCatalogSnapshot(normalizedConfig.navidromeUrl, normalizedConfig.username);
          clearSecretStorage();
        } else if (
          options?.allowOfflineFallback &&
          (errKind === "network" || errKind === "timeout")
        ) {
          const cached = await loadCatalogSnapshot(
            normalizedConfig.navidromeUrl,
            normalizedConfig.username
          );
          if (epoch !== authEpoch) return false;
          if (cached) {
            const [offline, local] = await Promise.all([
              listOfflineTracks(),
              listLocalPrivateTracks(),
            ]);
            if (epoch !== authEpoch) {
              const status = get().sessionStatus;
              if (status === "unauthenticated" || status === "guest_jam") {
                revokeAllObjectUrls();
              }
              return false;
            }
            const hydrated = rehydrateCatalogUrls(
              cached,
              null,
              offline.tracks,
              local.tracks
            );
            get().setSleepTimer(null);
            get().disconnectRealtime();
            get().leaveJamSession();
            const restoredOfflineQueue = rehydratePersistedQueue(
              normalizedConfig.navidromeUrl,
              normalizedConfig.username,
              hydrated.tracks,
              null,
              {
                streamingQuality: get().streamingQuality,
                streamFormat: get().streamFormat,
              }
            );
            if (restoredOfflineQueue && restoredOfflineQueue.queue.length > 0) {
              sendAutoSyncQueue(restoredOfflineQueue.queue, restoredOfflineQueue.queueIndex, {
                positionSec: restoredOfflineQueue.currentTime,
                shuffle: restoredOfflineQueue.shuffle,
                repeatMode: restoredOfflineQueue.repeatMode,
                onlyIfIdle: true,
              });
            }
            set({
              ...getEmptySessionCatalogAndMediaState(),
              sessionStatus: "authenticated",
              authError: null,
              serverConfig: normalizedConfig,
              config: normalizedConfig,
              rememberSession: Boolean(remember),
              connectionStatus: "disconnected",
              connectionError: "Offline mode — showing cached library",
              serverVersion: cached.serverVersion || "Navidrome (Offline)",
              albums: applyGamifyTagsToAlbums(hydrated.albums),
              tracks: applyGamifyTagsToTracks(hydrated.tracks),
              artists:
                hydrated.artists.length > 0
                  ? hydrated.artists
                  : deriveArtistsFromCatalog(hydrated.tracks, hydrated.albums),
              playlists: hydrated.playlists,
              genres: DEMO_GENRES,
              mixes: DEMO_MIXES,
              queue: restoredOfflineQueue?.queue ?? [],
              queueIndex: restoredOfflineQueue?.queueIndex ?? 0,
              currentTrack: restoredOfflineQueue?.currentTrack ?? null,
              currentTime: restoredOfflineQueue?.currentTime ?? 0,
              duration: restoredOfflineQueue?.duration ?? 0,
              shuffle: restoredOfflineQueue?.shuffle ?? false,
              repeatMode: restoredOfflineQueue?.repeatMode ?? "off",
              activeLyrics: restoredOfflineQueue?.currentTrack?.syncedLyrics ?? [],
              relatedTracks: [],
              offlineTrackIds: offline.tracks.map((t) => t.id),
              localTracks: local.tracks,
              offlineStorageBytes: offline.totalBytes,
              localStorageBytes: local.totalBytes,
              cacheStats: {
                offlineTrackCount: offline.tracks.length,
                offlineStorageBytes: offline.totalBytes,
                localTrackCount: local.tracks.length,
                localStorageBytes: local.totalBytes,
                quotaBytes: get().cacheStats.quotaBytes,
              },
            });
            if (restoredOfflineQueue?.currentTrack) {
              const restoredTrack = restoredOfflineQueue.currentTrack;
              if (!isAndroidTauriRuntime() || restoredTrack.source === "local_private") {
                void audioEngine.loadAndPlay(restoredTrack, false).then(() => {
                  if (
                    restoredOfflineQueue.currentTime > 1 &&
                    get().currentTrack?.id === restoredTrack.id
                  ) {
                    audioEngine.seek(restoredOfflineQueue.currentTime);
                  }
                });
              }
            } else {
              audioEngine.stop();
            }
            return true;
          }
        }

        transitionToUnauthenticatedWithError(msg);
        return false;
      }
    },

    switchServer: async (serverId) => {
      if (typeof localStorage === "undefined") return false;
      const entries = await unsealServerProfiles(localStorage.getItem(SERVER_PROFILES_KEY));
      const target = entries.find((e) => e.serverId === serverId);
      if (!target) {
        set({ authError: "Saved server credentials unavailable. Please sign in again." });
        return false;
      }
      teardownActiveSession();
      setOfflineCacheServerId(target.serverId);
      const providerMeta = loadServerProviderMetaMap()[target.serverId];
      const targetProviderType: MusicProviderType = providerMeta?.providerType ?? "subsonic";
      const targetUsesApiKey =
        Boolean(providerMeta?.usesApiKey) || targetProviderType === "plex";
      return get().login(
        {
          providerType: targetProviderType,
          navidromeUrl: target.navidromeUrl,
          username: target.username,
          password: targetUsesApiKey ? "" : target.password,
          apiKey: targetUsesApiKey ? target.password : undefined,
          companionUrl: target.companionUrl ?? "",
          demoMode: false,
        },
        true
      );
    },

    removeServerProfile: async (serverId) => {
      if (typeof localStorage !== "undefined") {
        try {
          const entries = await unsealServerProfiles(localStorage.getItem(SERVER_PROFILES_KEY));
          const remaining = entries.filter((e) => e.serverId !== serverId);
          const sealed = await sealServerProfiles(remaining);
          if (sealed && remaining.length > 0) {
            localStorage.setItem(SERVER_PROFILES_KEY, sealed);
          } else {
            localStorage.removeItem(SERVER_PROFILES_KEY);
          }
          const meta: SavedServerProfile[] = remaining.map(({ password: _pw, ...rest }) => rest);
          saveServerProfilesMeta(meta);
          set({ savedServers: meta });
        } catch {
          // ignore
        }
      }
      await clearOfflineCache(serverId).catch(() => {});
    },

    enterDemoMode: () => {
      setOfflineCacheServerId(null);
      authEpoch++;
      teardownActiveSession();
      if (typeof sessionStorage !== "undefined") {
        try {
          sessionStorage.removeItem(SESSION_STORAGE_KEY);
          sessionStorage.setItem(DEMO_SESSION_KEY, "1");
        } catch {
          // ignore
        }
      }
      clearLocalOnlyStorage();

      const demoCfg: ServerConfig = {
        ...get().serverConfig,
        password: "",
        demoMode: true,
        localOnlyMode: false,
      };

      set({
        ...getEmptySessionCatalogAndMediaState(),
        sessionStatus: "demo",
        authError: null,
        serverConfig: demoCfg,
        config: demoCfg,
        connectionStatus: "demo",
        connectionError: null,
        serverVersion: "Demo Catalog",
        tracks: DEMO_TRACKS,
        albums: DEMO_ALBUMS,
        artists: deriveArtistsFromCatalog(DEMO_TRACKS, DEMO_ALBUMS),
        playlists: DEMO_PLAYLISTS,
        genres: DEMO_GENRES,
        mixes: DEMO_MIXES,
        queue: DEMO_TRACKS,
        queueIndex: 0,
        currentTrack: DEMO_TRACKS[0],
        duration: DEMO_TRACKS[0].durationSecs,
        activeLyrics: DEMO_TRACKS[0].syncedLyrics ?? [],
        relatedTracks: DEMO_TRACKS.slice(1, 5),
        devices: DEMO_DEVICES.map((dev) => ({
          ...dev,
          deviceId: dev.deviceId ?? dev.id ?? "unknown",
          id: dev.deviceId ?? dev.id ?? "unknown",
          isActive: dev.isActive ?? dev.active ?? false,
          active: dev.isActive ?? dev.active ?? false,
        })),
        ingestJobs: DEMO_INGEST_JOBS,
        subscriptions: [],
      });

      audioEngine.loadAndPlay(DEMO_TRACKS[0], false);
      void get().hydrateOffline();
      void get().resolveActiveRouteDetail();
    },

    enterLocalLibraryMode: async () => {
      if (detectRuntimePlatform() === "web") {
        clearLocalOnlyStorage();
        return;
      }
      const epoch = ++authEpoch;
      teardownActiveSession();
      if (typeof sessionStorage !== "undefined") {
        try {
          sessionStorage.removeItem(SESSION_STORAGE_KEY);
          sessionStorage.removeItem(DEMO_SESSION_KEY);
        } catch {
          // ignore
        }
      }
      if (typeof localStorage !== "undefined") {
        try {
          localStorage.setItem(LOCAL_ONLY_SESSION_KEY, "1");
        } catch {
          // ignore
        }
      }

      const localCfg: ServerConfig = {
        ...get().serverConfig,
        password: "",
        demoMode: true,
        localOnlyMode: true,
      };

      const { tracks: localTracks, totalBytes } = await listLocalPrivateTracks().catch(() => ({
        tracks: [] as Track[],
        totalBytes: 0,
      }));
      if (epoch !== authEpoch) return;

      const localAlbums = deriveAlbumsFromLocalTracks(localTracks);
      const localArtists = deriveArtistsFromCatalog(localTracks, localAlbums);
      const genreCounts = new Map<string, number>();
      for (const t of localTracks) {
        if (t.genre && t.genre.trim()) {
          const g = t.genre.trim();
          genreCounts.set(g, (genreCounts.get(g) ?? 0) + 1);
        }
      }
      const localGenres = Array.from(genreCounts.entries()).map(([name, songCount]) => ({
        name,
        songCount,
        albumCount: localAlbums.filter((a) => a.genre?.trim() === name).length,
        accent: "#7c3aed",
      }));
      const firstTrack = localTracks[0] ?? null;

      set({
        ...getEmptySessionCatalogAndMediaState(),
        sessionStatus: "demo",
        authError: null,
        serverConfig: localCfg,
        config: localCfg,
        connectionStatus: "demo",
        connectionError: null,
        serverVersion: "Local Library Only",
        tracks: localTracks,
        localTracks,
        albums: localAlbums,
        artists: localArtists,
        playlists: [],
        genres: localGenres,
        mixes: [],
        sourceFilter: "local_private",
        localStorageBytes: totalBytes,
        queue: localTracks,
        queueIndex: firstTrack ? 0 : -1,
        currentTrack: firstTrack,
        duration: firstTrack?.durationSecs ?? 0,
        activeLyrics: firstTrack?.syncedLyrics ?? [],
        relatedTracks: localTracks.slice(1, 5),
        cacheStats: {
          ...get().cacheStats,
          localTrackCount: localTracks.length,
          localStorageBytes: totalBytes,
        },
      });

      if (firstTrack) {
        audioEngine.loadAndPlay(firstTrack, false);
      }
      if (get().gciToolsetEnabled) {
        void get().setGciToolsetEnabled(true);
      }
      if (get().activeTab === "home" || get().activeTab === "jam_guest") {
        get().navigate("tracks", {}, { replace: true });
      }
    },

    enterGuestJam: (code, token) => {
      const cleanCode = code.trim();
      if (!cleanCode) return;
      authEpoch++;
      teardownActiveSession();
      clearActiveTabStorage();
      const cleanToken = token?.trim() || undefined;
      const params = cleanToken ? { code: cleanCode, token: cleanToken } : { code: cleanCode };

      let companionFromQuery = "";
      if (typeof window !== "undefined" && window.location.search) {
        const queryCompanion = new URLSearchParams(window.location.search).get("companion");
        if (queryCompanion?.trim()) {
          const check = normalizeServerUrl(queryCompanion, "Gamify Connect");
          if (!check.error && check.url) {
            // Only accept ?companion= override if it matches current page host or already-configured Companion origin
            try {
              const candidateUrl = new URL(check.url);
              const pageUrl = new URL(window.location.href);
              const existingCompanion = get().serverConfig.companionUrl?.trim();
              const existingOrigin =
                existingCompanion && existingCompanion !== "same-origin"
                  ? new URL(existingCompanion).origin
                  : pageUrl.origin;
              const sameHost =
                candidateUrl.hostname.toLowerCase() === pageUrl.hostname.toLowerCase();
              if (sameHost || candidateUrl.origin === existingOrigin) {
                companionFromQuery = check.url;
              }
            } catch {
              // ignore untrusted companion URL
            }
          }
        }
      }

      const nextServerConfig: ServerConfig = companionFromQuery
        ? {
            ...get().serverConfig,
            password: "",
            companionUrl: companionFromQuery,
            demoMode: false,
          }
        : {
            ...get().serverConfig,
            password: "",
            demoMode: false,
          };

      set({
        ...getEmptySessionCatalogAndMediaState(),
        sessionStatus: "guest_jam",
        authError: null,
        serverConfig: nextServerConfig,
        config: nextServerConfig,
        connectionStatus: "disconnected",
        connectionError: null,
        guestJamCode: cleanCode,
        guestJamToken: cleanToken ?? null,
        jamRoomCode: cleanCode,
        jamRole: "guest",
      });

      const alreadyOnJam =
        typeof window !== "undefined" &&
        parseRoute(window.location.pathname, window.location.search).isJamInvite;
      get().navigate("jam_guest", params, { replace: alreadyOnJam });
    },

    exitGuestJam: (options) => {
      authEpoch++;
      teardownActiveSession();
      set({
        ...getEmptySessionCatalogAndMediaState(),
        sessionStatus: "unauthenticated",
        authError: null,
        connectionStatus: "disconnected",
        connectionError: null,
        activeTab: "home",
        routeParams: {},
        history: [{ tab: "home", params: {} }],
        historyIndex: 0,
      });
      if (options?.updateUrl !== false && typeof window !== "undefined") {
        window.history.replaceState(null, "", "/");
      }
    },

    logout: () => {
      authEpoch++;
      setOfflineCacheServerId(null);
      teardownActiveSession();
      void clearAllCatalogSnapshots();
      void clearAutoSession();

      clearSecretStorage();
      const prefs = loadServerPrefs();
      saveServerPrefs({
        ...prefs,
        rememberSession: false,
      });

      const clearedConfig: ServerConfig = {
        navidromeUrl: prefs.navidromeUrl,
        username: prefs.username,
        password: "",
        companionUrl: prefs.companionUrl,
        demoMode: false,
      };

      set({
        ...getEmptySessionCatalogAndMediaState(),
        sessionStatus: "unauthenticated",
        authError: null,
        rememberSession: false,
        serverConfig: clearedConfig,
        config: clearedConfig,
        connectionStatus: "disconnected",
        connectionError: null,
        activeTab: "home",
        routeParams: {},
        history: [{ tab: "home", params: {} }],
        historyIndex: 0,
      });

      if (typeof window !== "undefined") {
        window.history.replaceState(null, "", "/");
      }
    },

    hydrateSession: async () => {
      if (hydrateInFlightPromise) {
        return hydrateInFlightPromise;
      }
      if (get().sessionStatus !== "unauthenticated") {
        if (get().hydratingSession) set({ hydratingSession: false });
        return;
      }
      if (hasStoredSessionHint() && !get().hydratingSession) {
        set({ hydratingSession: true });
      }

      const promise = (async () => {
        const pathname = typeof window !== "undefined" ? window.location.pathname : "/";
        const search = typeof window !== "undefined" ? window.location.search : "";
        const parsed = parseRoute(pathname, search);

        // Migrate & remove legacy plaintext config if present
        if (typeof localStorage !== "undefined") {
          try {
            const legacyRaw = localStorage.getItem(LEGACY_CONFIG_KEY);
            if (legacyRaw) {
              const legacy = JSON.parse(legacyRaw) as Partial<ServerConfig>;
              if (legacy.navidromeUrl || legacy.username || legacy.companionUrl) {
                saveServerPrefs({
                  navidromeUrl: legacy.navidromeUrl ?? "",
                  companionUrl: legacy.companionUrl ?? "",
                  username: legacy.username ?? "",
                  rememberSession: Boolean(!legacy.demoMode && legacy.password),
                });
              }
              if (!legacy.demoMode && legacy.navidromeUrl && legacy.username && legacy.password) {
                localStorage.setItem(
                  REMEMBERED_STORAGE_KEY,
                  await sealCredentials({
                    navidromeUrl: legacy.navidromeUrl,
                    username: legacy.username,
                    password: legacy.password,
                    companionUrl: legacy.companionUrl ?? "",
                  })
                );
              }
              localStorage.removeItem(LEGACY_CONFIG_KEY);
            }
          } catch {
            // ignore migration errors
          }
        }

        const isLocalOnlySaved =
          detectRuntimePlatform() !== "web" &&
          typeof localStorage !== "undefined" &&
          localStorage.getItem(LOCAL_ONLY_SESSION_KEY) === "1";

        if (isLocalOnlySaved && !parsed.isJamInvite) {
          await get().enterLocalLibraryMode();
          if (parsed.tab !== "home" || parsed.params.id) {
            get().navigate(parsed.tab, parsed.params, { replace: true });
            await get().resolveActiveRouteDetail();
          }
          return;
        }

        const tabSession = await readStoredCredentials(
          typeof sessionStorage !== "undefined" ? sessionStorage : undefined,
          SESSION_STORAGE_KEY
        );
        const rememberedSession = await readStoredCredentials(
          typeof localStorage !== "undefined" ? localStorage : undefined,
          REMEMBERED_STORAGE_KEY
        );

        const activeCreds = tabSession ?? rememberedSession;
        const isRemembered = Boolean(rememberedSession);

        if (activeCreds) {
          const srvId = computeServerId(activeCreds.navidromeUrl, activeCreds.username);
          const providerMeta = loadServerProviderMetaMap()[srvId];
          const savedPrefs = loadServerPrefs();
          const hydratedProviderType: MusicProviderType =
            providerMeta?.providerType ?? savedPrefs.providerType ?? "subsonic";
          const hydratedUsesApiKey =
            Boolean(providerMeta?.usesApiKey) || hydratedProviderType === "plex";
          const ok = await get().login(
            {
              providerType: hydratedProviderType,
              navidromeUrl: activeCreds.navidromeUrl,
              username: activeCreds.username,
              password: hydratedUsesApiKey ? "" : activeCreds.password,
              apiKey: hydratedUsesApiKey ? activeCreds.password : undefined,
              companionUrl: activeCreds.companionUrl ?? "",
            },
            isRemembered,
            {
              allowOfflineFallback: true,
            }
          );
          if (ok && get().sessionStatus === "authenticated") {
            if (parsed.isJamInvite && parsed.params.code) {
              get().navigate("connect", parsed.params, { replace: true });
            } else if (parsed.tab !== "home" || parsed.params.id) {
              get().navigate(parsed.tab, parsed.params, { replace: true });
              await get().resolveActiveRouteDetail();
            }
            return;
          }
          if (parsed.isJamInvite && parsed.params.code) {
            get().enterGuestJam(parsed.params.code, parsed.params.token);
          }
          return;
        }

        const isDemoTab =
          typeof sessionStorage !== "undefined" &&
          sessionStorage.getItem(DEMO_SESSION_KEY) === "1";

        if (isDemoTab) {
          get().enterDemoMode();
          if (parsed.isJamInvite && parsed.params.code) {
            get().navigate("connect", parsed.params, { replace: true });
          } else if (parsed.tab !== "home" || parsed.params.id) {
            get().navigate(parsed.tab, parsed.params, { replace: true });
            await get().resolveActiveRouteDetail();
          }
          return;
        }

        if (parsed.isJamInvite && parsed.params.code) {
          get().enterGuestJam(parsed.params.code, parsed.params.token);
          return;
        }

        // Sync non-secret prefs into state for LoginPage pre-fill
        const prefs = loadServerPrefs();
        const prefill: ServerConfig = {
          providerType: prefs.providerType ?? "subsonic",
          navidromeUrl: prefs.navidromeUrl,
          username: prefs.username,
          password: "",
          companionUrl: prefs.companionUrl,
          demoMode: false,
        };
        set({
          sessionStatus: "unauthenticated",
          rememberSession: prefs.rememberSession,
          serverConfig: prefill,
          config: prefill,
        });
      })().finally(() => {
        if (hydrateInFlightPromise === promise) {
          hydrateInFlightPromise = null;
        }
        if (get().hydratingSession) {
          set({ hydratingSession: false });
        }
      });

      hydrateInFlightPromise = promise;
      return promise;
    },

    connectServer: async (cfg, remember) => {
      return get().login(cfg, remember ?? get().rememberSession);
    },

    useDemoMode: () => {
      get().enterDemoMode();
    },

    setServerModalOpen: (serverModalOpen) => set({ serverModalOpen }),
  };
};
