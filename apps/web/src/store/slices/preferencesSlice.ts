import { audioEngine } from "../../lib/audioEngine";
import {
  GCI_SIDECAR_DEFAULT_URL,
  isGciSupportedPlatform,
  loadGciMusicDir,
  loadGciToolsetEnabled,
  loadRemoteCompanionBackup,
  persistGciMusicDir,
  persistGciToolsetEnabled,
  saveRemoteCompanionBackup,
  waitForGciHealth,
} from "../../lib/gciToolset";
import { getNativeBridge } from "../../lib/nativeBridge";
import {
  loadSmartQueueMode,
  persistSmartQueueMode,
  type SmartQueueMode,
} from "../../lib/smartQueueEngine";
import { DEFAULT_DISCORD_CLIENT_ID, type DiscordRpcConfig } from "../../lib/discordPresence";
import type {
  LocalizationProvider,
  LyricsOverlayMode,
  MetadataLocalizationMode,
  PlayerBarControlsConfig,
  PlayerBarPreset,
  StreamFormat,
  StreamingQuality,
  Track,
  TrackTableColumn,
  UiDensity,
  UserPreferences,
} from "../../types/music";

export const PLAYER_BAR_STORAGE_KEY = "emify_playerbar_controls_v1";
export const FAVORITE_PLAYLISTS_KEY = "emify_favorite_playlists_v1";
export const PAGE_LAYOUTS_STORAGE_KEY = "emify_page_layouts_v1";
export const EXTERNAL_BACKENDS_STORAGE_KEY = "gamify_external_backends_v1";
export const DISCORD_RPC_STORAGE_KEY = "gamify_discord_rpc_v1";

const DEFAULT_DISCORD_RPC_CONFIG: DiscordRpcConfig = {
  enabled: true,
  clientId: DEFAULT_DISCORD_CLIENT_ID,
  showCoverArt: true,
  clearOnPause: true,
};

function loadDiscordRpcConfig(): DiscordRpcConfig {
  if (typeof localStorage === "undefined") return { ...DEFAULT_DISCORD_RPC_CONFIG };
  try {
    const raw = localStorage.getItem(DISCORD_RPC_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_DISCORD_RPC_CONFIG };
    const parsed = JSON.parse(raw) as Partial<DiscordRpcConfig>;
    const savedId = typeof parsed.clientId === "string" ? parsed.clientId.trim() : "";
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : true,
      clientId: savedId || DEFAULT_DISCORD_CLIENT_ID,
      showCoverArt: typeof parsed.showCoverArt === "boolean" ? parsed.showCoverArt : true,
      clearOnPause: typeof parsed.clearOnPause === "boolean" ? parsed.clearOnPause : true,
    };
  } catch {
    return { ...DEFAULT_DISCORD_RPC_CONFIG };
  }
}

function persistDiscordRpcConfig(cfg: DiscordRpcConfig): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(DISCORD_RPC_STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // ignore storage errors
  }
}

export interface ExternalBackendSetting {
  enabled: boolean;
  url: string;
  apiKey: string;
}

export interface ExternalBackendsConfig {
  spotidrome: ExternalBackendSetting;
  jamidrome: ExternalBackendSetting;
}

const DEFAULT_EXTERNAL_BACKENDS: ExternalBackendsConfig = {
  spotidrome: { enabled: false, url: "", apiKey: "" },
  jamidrome: { enabled: false, url: "", apiKey: "" },
};

function loadExternalBackends(): ExternalBackendsConfig {
  const empty = (): ExternalBackendsConfig => ({
    spotidrome: { ...DEFAULT_EXTERNAL_BACKENDS.spotidrome },
    jamidrome: { ...DEFAULT_EXTERNAL_BACKENDS.jamidrome },
  });
  if (typeof localStorage === "undefined") {
    return empty();
  }
  try {
    const raw = localStorage.getItem(EXTERNAL_BACKENDS_STORAGE_KEY);
    if (!raw) return empty();
    const parsed = JSON.parse(raw) as Partial<ExternalBackendsConfig>;
    let sessionKeys: { spotidrome?: string; jamidrome?: string } = {};
    if (typeof sessionStorage !== "undefined") {
      try {
        const sRaw = sessionStorage.getItem(`${EXTERNAL_BACKENDS_STORAGE_KEY}_keys`);
        if (sRaw) sessionKeys = JSON.parse(sRaw) as { spotidrome?: string; jamidrome?: string };
      } catch {
        // ignore
      }
    }
    return {
      spotidrome: {
        enabled: Boolean(parsed.spotidrome?.enabled),
        url: typeof parsed.spotidrome?.url === "string" ? parsed.spotidrome.url : "",
        apiKey:
          typeof sessionKeys.spotidrome === "string"
            ? sessionKeys.spotidrome
            : typeof parsed.spotidrome?.apiKey === "string"
              ? parsed.spotidrome.apiKey
              : "",
      },
      jamidrome: {
        enabled: Boolean(parsed.jamidrome?.enabled),
        url: typeof parsed.jamidrome?.url === "string" ? parsed.jamidrome.url : "",
        apiKey:
          typeof sessionKeys.jamidrome === "string"
            ? sessionKeys.jamidrome
            : typeof parsed.jamidrome?.apiKey === "string"
              ? parsed.jamidrome.apiKey
              : "",
      },
    };
  } catch {
    return empty();
  }
}

function persistExternalBackends(cfg: ExternalBackendsConfig): void {
  if (typeof localStorage !== "undefined") {
    try {
      // Never persist external backend API keys in plaintext localStorage
      localStorage.setItem(
        EXTERNAL_BACKENDS_STORAGE_KEY,
        JSON.stringify({
          spotidrome: { enabled: cfg.spotidrome.enabled, url: cfg.spotidrome.url, apiKey: "" },
          jamidrome: { enabled: cfg.jamidrome.enabled, url: cfg.jamidrome.url, apiKey: "" },
        })
      );
    } catch {
      // ignore storage errors
    }
  }
  if (typeof sessionStorage !== "undefined") {
    try {
      sessionStorage.setItem(
        `${EXTERNAL_BACKENDS_STORAGE_KEY}_keys`,
        JSON.stringify({
          spotidrome: cfg.spotidrome.apiKey,
          jamidrome: cfg.jamidrome.apiKey,
        })
      );
    } catch {
      // ignore storage errors
    }
  }
}

export interface PageLayoutsConfig {
  albums: "grid" | "table" | "shelf";
  tracks: "table" | "grid" | "shelf";
  favorites: "table" | "grid" | "shelf";
  artists: "grid" | "table";
  playlists: "grid" | "table";
  artistAlbums: "shelf" | "grid";
}

const DEFAULT_PAGE_LAYOUTS: PageLayoutsConfig = {
  albums: "grid",
  tracks: "table",
  favorites: "table",
  artists: "grid",
  playlists: "grid",
  artistAlbums: "shelf",
};

function loadPageLayouts(): PageLayoutsConfig {
  if (typeof localStorage === "undefined") return { ...DEFAULT_PAGE_LAYOUTS };
  try {
    const raw = localStorage.getItem(PAGE_LAYOUTS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PAGE_LAYOUTS };
    const parsed = JSON.parse(raw) as Partial<PageLayoutsConfig>;
    return {
      albums: parsed.albums === "table" || parsed.albums === "shelf" ? parsed.albums : "grid",
      tracks: parsed.tracks === "grid" || parsed.tracks === "shelf" ? parsed.tracks : "table",
      favorites:
        parsed.favorites === "grid" || parsed.favorites === "shelf" ? parsed.favorites : "table",
      artists: parsed.artists === "table" ? "table" : "grid",
      playlists: parsed.playlists === "table" ? "table" : "grid",
      artistAlbums: parsed.artistAlbums === "grid" ? "grid" : "shelf",
    };
  } catch {
    return { ...DEFAULT_PAGE_LAYOUTS };
  }
}

function persistPageLayouts(layouts: PageLayoutsConfig): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(PAGE_LAYOUTS_STORAGE_KEY, JSON.stringify(layouts));
  } catch {
    // ignore
  }
}

function loadFavoritePlaylistIds(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(FAVORITE_PLAYLISTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function persistFavoritePlaylistIds(ids: string[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(FAVORITE_PLAYLISTS_KEY, JSON.stringify(ids));
  } catch {
    // ignore
  }
}

export const PLAYER_BAR_PRESETS: Record<Exclude<PlayerBarPreset, "custom">, PlayerBarControlsConfig> = {
  balanced: {
    signalPath: true,
    rating: true,
    favorite: true,
    radio: false,
    share: false,
    addToPlaylist: false,
    connectJam: true,
    eq: true,
    karaoke: true,
    autoMix: true,
    queueToggle: true,
    fullscreen: true,
  },
  power: {
    signalPath: true,
    rating: true,
    favorite: true,
    radio: true,
    share: true,
    addToPlaylist: true,
    connectJam: true,
    eq: true,
    karaoke: true,
    autoMix: true,
    queueToggle: true,
    fullscreen: true,
  },
  minimal: {
    signalPath: false,
    rating: false,
    favorite: true,
    radio: false,
    share: false,
    addToPlaylist: false,
    connectJam: true,
    eq: false,
    karaoke: false,
    autoMix: true,
    queueToggle: true,
    fullscreen: true,
  },
};

function loadPlayerBarConfig(): { preset: PlayerBarPreset; controls: PlayerBarControlsConfig } {
  const fallback = { preset: "balanced" as PlayerBarPreset, controls: { ...PLAYER_BAR_PRESETS.balanced } };
  if (typeof localStorage === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(PLAYER_BAR_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as { preset?: PlayerBarPreset; controls?: Partial<PlayerBarControlsConfig> };
    return {
      preset: parsed.preset ?? "balanced",
      controls: { ...PLAYER_BAR_PRESETS.balanced, ...(parsed.controls ?? {}) },
    };
  } catch {
    return fallback;
  }
}

function persistPlayerBarConfig(preset: PlayerBarPreset, controls: PlayerBarControlsConfig): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(PLAYER_BAR_STORAGE_KEY, JSON.stringify({ preset, controls }));
  } catch {
    // ignore
  }
}
import { getActiveSubsonicClient } from "../clientContext";
import type { EmifySliceCreator } from "../types";

export const PREFERENCES_STORAGE_KEY = "emify_preferences_v1";

const DEFAULT_COLUMNS: TrackTableColumn[] = [
  "index",
  "title",
  "album",
  "source",
  "codec",
  "duration",
  "actions",
];

const DEFAULT_PREFERENCES: UserPreferences = {
  density: "comfortable",
  visibleColumns: DEFAULT_COLUMNS,
  streamingQuality: "original",
  streamFormat: "raw",
  scrobbleEnabled: true,
  autoMixDurationSec: 7,
  playPauseFadeEnabled: true,
  playPauseFadeMs: 320,
  dynamicSkipEnabled: true,
  dynamicSkipDurationSec: 2.5,
  audioOutputDeviceId: "",
  lyricsOverlayMode: "both",
  metadataLocalizationMode: "alongside",
  localizationTargetLang: "en",
  localizationProvider: "auto",
  localizationCustomEndpoint: "",
  localizationCustomApiKey: "",
};

function loadSavedPreferences(): UserPreferences {
  if (typeof localStorage === "undefined") return { ...DEFAULT_PREFERENCES };
  try {
    const raw = localStorage.getItem(PREFERENCES_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<UserPreferences>;
    return {
      density:
        parsed.density === "compact" || parsed.density === "comfortable" || parsed.density === "spacious"
          ? parsed.density
          : DEFAULT_PREFERENCES.density,
      visibleColumns:
        Array.isArray(parsed.visibleColumns) && parsed.visibleColumns.length > 0
          ? parsed.visibleColumns
          : [...DEFAULT_COLUMNS],
      streamingQuality:
        parsed.streamingQuality === "original" ||
        parsed.streamingQuality === "320" ||
        parsed.streamingQuality === "192" ||
        parsed.streamingQuality === "128"
          ? parsed.streamingQuality
          : DEFAULT_PREFERENCES.streamingQuality,
      streamFormat:
        parsed.streamFormat === "raw" ||
        parsed.streamFormat === "opus" ||
        parsed.streamFormat === "mp3" ||
        parsed.streamFormat === "aac" ||
        parsed.streamFormat === "flac"
          ? parsed.streamFormat
          : DEFAULT_PREFERENCES.streamFormat,
      scrobbleEnabled:
        typeof parsed.scrobbleEnabled === "boolean"
          ? parsed.scrobbleEnabled
          : DEFAULT_PREFERENCES.scrobbleEnabled,
      autoMixDurationSec:
        typeof parsed.autoMixDurationSec === "number" && Number.isFinite(parsed.autoMixDurationSec)
          ? Math.max(1, Math.min(20, Math.round(parsed.autoMixDurationSec)))
          : DEFAULT_PREFERENCES.autoMixDurationSec,
      playPauseFadeEnabled:
        typeof parsed.playPauseFadeEnabled === "boolean"
          ? parsed.playPauseFadeEnabled
          : DEFAULT_PREFERENCES.playPauseFadeEnabled,
      playPauseFadeMs:
        typeof parsed.playPauseFadeMs === "number" && Number.isFinite(parsed.playPauseFadeMs)
          ? Math.max(50, Math.min(1500, Math.round(parsed.playPauseFadeMs)))
          : DEFAULT_PREFERENCES.playPauseFadeMs,
      dynamicSkipEnabled:
        typeof parsed.dynamicSkipEnabled === "boolean"
          ? parsed.dynamicSkipEnabled
          : DEFAULT_PREFERENCES.dynamicSkipEnabled,
      dynamicSkipDurationSec:
        typeof parsed.dynamicSkipDurationSec === "number" &&
        Number.isFinite(parsed.dynamicSkipDurationSec)
          ? Math.max(0.5, Math.min(8, Math.round(parsed.dynamicSkipDurationSec * 2) / 2))
          : DEFAULT_PREFERENCES.dynamicSkipDurationSec,
      audioOutputDeviceId:
        typeof parsed.audioOutputDeviceId === "string"
          ? parsed.audioOutputDeviceId
          : DEFAULT_PREFERENCES.audioOutputDeviceId,
      lyricsOverlayMode:
        parsed.lyricsOverlayMode === "off" ||
        parsed.lyricsOverlayMode === "romanized" ||
        parsed.lyricsOverlayMode === "translated" ||
        parsed.lyricsOverlayMode === "both"
          ? parsed.lyricsOverlayMode
          : DEFAULT_PREFERENCES.lyricsOverlayMode,
      metadataLocalizationMode:
        parsed.metadataLocalizationMode === "off" ||
        parsed.metadataLocalizationMode === "alongside" ||
        parsed.metadataLocalizationMode === "prefer_localized"
          ? parsed.metadataLocalizationMode
          : DEFAULT_PREFERENCES.metadataLocalizationMode,
      localizationTargetLang:
        typeof parsed.localizationTargetLang === "string" &&
        parsed.localizationTargetLang.trim().length > 0
          ? parsed.localizationTargetLang.trim().toLowerCase()
          : DEFAULT_PREFERENCES.localizationTargetLang,
      localizationProvider:
        parsed.localizationProvider === "auto" ||
        parsed.localizationProvider === "libretranslate" ||
        parsed.localizationProvider === "deepl"
          ? parsed.localizationProvider
          : DEFAULT_PREFERENCES.localizationProvider,
      localizationCustomEndpoint:
        typeof parsed.localizationCustomEndpoint === "string"
          ? parsed.localizationCustomEndpoint
          : DEFAULT_PREFERENCES.localizationCustomEndpoint,
      localizationCustomApiKey:
        typeof parsed.localizationCustomApiKey === "string"
          ? parsed.localizationCustomApiKey
          : DEFAULT_PREFERENCES.localizationCustomApiKey,
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

function persistPreferences(prefs: UserPreferences): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(PREFERENCES_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

function syncStreamOptionsToClient(streamingQuality: StreamingQuality, streamFormat: StreamFormat): void {
  getActiveSubsonicClient()?.setStreamOptions({ streamingQuality, streamFormat });
}

function syncAutoMixDurationToEngine(sec: number): void {
  (audioEngine as { setAutoMixDurationSec?: (s: number) => void }).setAutoMixDurationSec?.(sec);
}

function syncPlayPauseFadeToEngine(enabled: boolean, durationMs: number): void {
  (
    audioEngine as { setPlayPauseFade?: (e: boolean, ms: number) => void }
  ).setPlayPauseFade?.(enabled, durationMs);
}

function syncDynamicSkipToEngine(enabled: boolean, durationSec: number): void {
  (
    audioEngine as { setDynamicSkip?: (e: boolean, sec: number) => void }
  ).setDynamicSkip?.(enabled, durationSec);
}

export type ShareTarget =
  | { kind: "track"; track: Track }
  | {
      kind: "album";
      id: string;
      title: string;
      subtitle: string;
      coverArtUrl?: string;
      tracks: Track[];
    }
  | {
      kind: "playlist";
      id: string;
      title: string;
      subtitle: string;
      coverArtUrl?: string;
      tracks: Track[];
    };

const SMART_SKIP_STORAGE_KEY = "gamify_smart_skip_v1";
const QUEUE_CLICK_MIX_STORAGE_KEY = "gamify_queue_click_mix_v1";
const MULTI_SKIP_MIX_STORAGE_KEY = "gamify_multi_skip_mix_v1";

function loadBoolPref(key: string, defaultVal: boolean): boolean {
  if (typeof localStorage === "undefined") return defaultVal;
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return defaultVal;
    return raw !== "0" && raw !== "false";
  } catch {
    return defaultVal;
  }
}

function persistBoolPref(key: string, enabled: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(key, enabled ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}

function loadSmartSkipEnabled(): boolean {
  return loadBoolPref(SMART_SKIP_STORAGE_KEY, true);
}

function persistSmartSkipEnabled(enabled: boolean): void {
  persistBoolPref(SMART_SKIP_STORAGE_KEY, enabled);
}

function syncSmartSkipToEngine(enabled: boolean): void {
  (audioEngine as { setSmartSkipEnabled?: (v: boolean) => void }).setSmartSkipEnabled?.(enabled);
}

export interface PreferencesSlice {
  density: UiDensity;
  visibleColumns: TrackTableColumn[];
  streamingQuality: StreamingQuality;
  streamFormat: StreamFormat;
  scrobbleEnabled: boolean;
  autoMixDurationSec: number;
  playPauseFadeEnabled: boolean;
  playPauseFadeMs: number;
  dynamicSkipEnabled: boolean;
  dynamicSkipDurationSec: number;
  audioOutputDeviceId: string;
  lyricsOverlayMode: LyricsOverlayMode;
  metadataLocalizationMode: MetadataLocalizationMode;
  localizationTargetLang: string;
  localizationProvider: LocalizationProvider;
  localizationCustomEndpoint: string;
  localizationCustomApiKey: string;

  nowPlayingOpen: boolean;
  carModeOpen: boolean;
  nowPlayingTab: "lyrics" | "up_next" | "related";
  mobileQueueOpen: boolean;
  sidebarCollapsed: boolean;
  rightPaneOpen: boolean;
  settingsModalOpen: boolean;
  inspectedTrack: Track | null;
  shareTrack: Track | null;
  shareTarget: ShareTarget | null;
  playerBarPreset: PlayerBarPreset;
  playerBarControls: PlayerBarControlsConfig;
  favoritePlaylistIds: string[];
  pageLayouts: PageLayoutsConfig;
  spotidromeConfig: ExternalBackendSetting;
  jamidromeConfig: ExternalBackendSetting;
  discordRpcConfig: DiscordRpcConfig;
  smartSkipEnabled: boolean;
  queueClickMixEnabled: boolean;
  multiSkipMixEnabled: boolean;
  smartQueueMode: SmartQueueMode;
  gciToolsetEnabled: boolean;
  gciMusicDir: string;

  setDensity: (density: UiDensity) => void;
  setVisibleColumns: (columns: TrackTableColumn[]) => void;
  toggleVisibleColumn: (column: TrackTableColumn) => void;
  setStreamingQuality: (quality: StreamingQuality) => void;
  setStreamFormat: (format: StreamFormat) => void;
  setScrobbleEnabled: (enabled: boolean) => void;
  setAutoMixDurationSec: (sec: number) => void;
  setPlayPauseFadeEnabled: (enabled: boolean) => void;
  setPlayPauseFadeMs: (ms: number) => void;
  setDynamicSkipEnabled: (enabled: boolean) => void;
  setDynamicSkipDurationSec: (sec: number) => void;
  setSmartSkipEnabled: (enabled: boolean) => void;
  setQueueClickMixEnabled: (enabled: boolean) => void;
  setMultiSkipMixEnabled: (enabled: boolean) => void;
  setSmartQueueMode: (mode: SmartQueueMode) => void;
  setAudioOutputDeviceId: (deviceId: string) => void;
  setLyricsOverlayMode: (mode: LyricsOverlayMode) => void;
  setMetadataLocalizationMode: (mode: MetadataLocalizationMode) => void;
  setLocalizationTargetLang: (lang: string) => void;
  setLocalizationProvider: (provider: LocalizationProvider) => void;
  setLocalizationCustomEndpoint: (endpoint: string) => void;
  setLocalizationCustomApiKey: (apiKey: string) => void;
  hydratePreferences: () => void;
  resetPreferences: () => void;

  setNowPlayingOpen: (open: boolean) => void;
  setCarModeOpen: (open: boolean) => void;
  setNowPlayingTab: (tab: "lyrics" | "up_next" | "related") => void;
  setMobileQueueOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  toggleRightPane: () => void;
  setSettingsModalOpen: (open: boolean) => void;
  openTrackInspector: (track: Track) => void;
  closeTrackInspector: () => void;
  openShareModal: (target: Track | ShareTarget) => void;
  closeShareModal: () => void;
  setPlayerBarPreset: (preset: Exclude<PlayerBarPreset, "custom">) => void;
  togglePlayerBarControl: (key: keyof PlayerBarControlsConfig) => void;
  toggleFavoritePlaylist: (playlistId: string) => void;
  setPageLayout: <K extends keyof PageLayoutsConfig>(page: K, mode: PageLayoutsConfig[K]) => void;
  updateSpotiDromeConfig: (patch: Partial<ExternalBackendSetting>) => void;
  updateJamidromeConfig: (patch: Partial<ExternalBackendSetting>) => void;
  updateDiscordRpcConfig: (patch: Partial<DiscordRpcConfig>) => void;
  setGciToolsetEnabled: (enabled: boolean) => Promise<{ ok: boolean; url?: string; error?: string }>;
  setGciMusicDir: (dir: string) => Promise<{ ok: boolean; error?: string }>;
}

export const createPreferencesSlice: EmifySliceCreator<PreferencesSlice> = (set, get) => {
  const initial = loadSavedPreferences();
  const initialBar = loadPlayerBarConfig();
  const initialExternal = loadExternalBackends();
  const initialSmartSkip = loadSmartSkipEnabled();
  const initialQueueClickMix = loadBoolPref(QUEUE_CLICK_MIX_STORAGE_KEY, true);
  const initialMultiSkipMix = loadBoolPref(MULTI_SKIP_MIX_STORAGE_KEY, true);
  const initialSmartQueueMode = loadSmartQueueMode();
  const initialGciEnabled = isGciSupportedPlatform() ? loadGciToolsetEnabled() : false;
  const initialGciMusicDir = isGciSupportedPlatform() ? loadGciMusicDir() : "";
  syncSmartSkipToEngine(initialSmartSkip);

  const saveCurrent = (patch: Partial<UserPreferences>) => {
    const s = get();
    persistPreferences({
      density: patch.density ?? s.density,
      visibleColumns: patch.visibleColumns ?? s.visibleColumns,
      streamingQuality: patch.streamingQuality ?? s.streamingQuality,
      streamFormat: patch.streamFormat ?? s.streamFormat,
      scrobbleEnabled: patch.scrobbleEnabled ?? s.scrobbleEnabled,
      autoMixDurationSec: patch.autoMixDurationSec ?? s.autoMixDurationSec,
      playPauseFadeEnabled: patch.playPauseFadeEnabled ?? s.playPauseFadeEnabled,
      playPauseFadeMs: patch.playPauseFadeMs ?? s.playPauseFadeMs,
      dynamicSkipEnabled: patch.dynamicSkipEnabled ?? s.dynamicSkipEnabled,
      dynamicSkipDurationSec: patch.dynamicSkipDurationSec ?? s.dynamicSkipDurationSec,
      audioOutputDeviceId: patch.audioOutputDeviceId ?? s.audioOutputDeviceId,
      lyricsOverlayMode: patch.lyricsOverlayMode ?? s.lyricsOverlayMode,
      metadataLocalizationMode: patch.metadataLocalizationMode ?? s.metadataLocalizationMode,
      localizationTargetLang: patch.localizationTargetLang ?? s.localizationTargetLang,
      localizationProvider: patch.localizationProvider ?? s.localizationProvider,
      localizationCustomEndpoint: patch.localizationCustomEndpoint ?? s.localizationCustomEndpoint,
      localizationCustomApiKey: patch.localizationCustomApiKey ?? s.localizationCustomApiKey,
    });
  };

  return {
    density: initial.density,
    visibleColumns: initial.visibleColumns,
    streamingQuality: initial.streamingQuality,
    streamFormat: initial.streamFormat,
    scrobbleEnabled: initial.scrobbleEnabled,
    autoMixDurationSec: initial.autoMixDurationSec,
    playPauseFadeEnabled: initial.playPauseFadeEnabled,
    playPauseFadeMs: initial.playPauseFadeMs,
    dynamicSkipEnabled: initial.dynamicSkipEnabled,
    dynamicSkipDurationSec: initial.dynamicSkipDurationSec,
    audioOutputDeviceId: initial.audioOutputDeviceId,
    lyricsOverlayMode: initial.lyricsOverlayMode ?? "both",
    metadataLocalizationMode: initial.metadataLocalizationMode ?? "alongside",
    localizationTargetLang: initial.localizationTargetLang ?? "en",
    localizationProvider: initial.localizationProvider ?? "auto",
    localizationCustomEndpoint: initial.localizationCustomEndpoint ?? "",
    localizationCustomApiKey: initial.localizationCustomApiKey ?? "",

    nowPlayingOpen: false,
    carModeOpen: false,
    nowPlayingTab: "lyrics",
    mobileQueueOpen: false,
    sidebarCollapsed: false,
    rightPaneOpen: true,
    settingsModalOpen: false,
    inspectedTrack: null,
    shareTrack: null,
    shareTarget: null,
    playerBarPreset: initialBar.preset,
    playerBarControls: initialBar.controls,
    favoritePlaylistIds: loadFavoritePlaylistIds(),
    pageLayouts: loadPageLayouts(),
    spotidromeConfig: initialExternal.spotidrome,
    jamidromeConfig: initialExternal.jamidrome,
    discordRpcConfig: loadDiscordRpcConfig(),
    smartSkipEnabled: initialSmartSkip,
    queueClickMixEnabled: initialQueueClickMix,
    multiSkipMixEnabled: initialMultiSkipMix,
    smartQueueMode: initialSmartQueueMode,
    gciToolsetEnabled: initialGciEnabled,
    gciMusicDir: initialGciMusicDir,

    setDensity: (density) => {
      saveCurrent({ density });
      set({ density });
    },

    setVisibleColumns: (visibleColumns) => {
      const next = visibleColumns.length > 0 ? visibleColumns : [...DEFAULT_COLUMNS];
      saveCurrent({ visibleColumns: next });
      set({ visibleColumns: next });
    },

    toggleVisibleColumn: (column) => {
      const current = get().visibleColumns;
      const exists = current.includes(column);
      const next = exists
        ? current.length > 1
          ? current.filter((c) => c !== column)
          : current
        : [...current, column];
      saveCurrent({ visibleColumns: next });
      set({ visibleColumns: next });
    },

    setStreamingQuality: (streamingQuality) => {
      saveCurrent({ streamingQuality });
      syncStreamOptionsToClient(streamingQuality, get().streamFormat);
      set({ streamingQuality });
    },

    setStreamFormat: (streamFormat) => {
      saveCurrent({ streamFormat });
      syncStreamOptionsToClient(get().streamingQuality, streamFormat);
      set({ streamFormat });
    },

    setScrobbleEnabled: (scrobbleEnabled) => {
      saveCurrent({ scrobbleEnabled });
      set({ scrobbleEnabled });
    },

    setAutoMixDurationSec: (sec) => {
      if (typeof sec !== "number" || !Number.isFinite(sec)) return;
      const autoMixDurationSec = Math.max(1, Math.min(20, Math.round(sec)));
      saveCurrent({ autoMixDurationSec });
      syncAutoMixDurationToEngine(autoMixDurationSec);
      set({ autoMixDurationSec });
    },

    setPlayPauseFadeEnabled: (playPauseFadeEnabled) => {
      saveCurrent({ playPauseFadeEnabled });
      syncPlayPauseFadeToEngine(playPauseFadeEnabled, get().playPauseFadeMs);
      set({ playPauseFadeEnabled });
    },

    setPlayPauseFadeMs: (ms) => {
      if (typeof ms !== "number" || !Number.isFinite(ms)) return;
      const playPauseFadeMs = Math.max(50, Math.min(1500, Math.round(ms)));
      saveCurrent({ playPauseFadeMs });
      syncPlayPauseFadeToEngine(get().playPauseFadeEnabled, playPauseFadeMs);
      set({ playPauseFadeMs });
    },

    setDynamicSkipEnabled: (dynamicSkipEnabled) => {
      saveCurrent({ dynamicSkipEnabled });
      syncDynamicSkipToEngine(dynamicSkipEnabled, get().dynamicSkipDurationSec);
      set({ dynamicSkipEnabled });
    },

    setDynamicSkipDurationSec: (sec) => {
      if (typeof sec !== "number" || !Number.isFinite(sec)) return;
      const dynamicSkipDurationSec = Math.max(0.5, Math.min(8, Math.round(sec * 2) / 2));
      saveCurrent({ dynamicSkipDurationSec });
      syncDynamicSkipToEngine(get().dynamicSkipEnabled, dynamicSkipDurationSec);
      set({ dynamicSkipDurationSec });
    },

    setAudioOutputDeviceId: (deviceId) => {
      const clean = typeof deviceId === "string" ? deviceId : "";
      saveCurrent({ audioOutputDeviceId: clean });
      void (
        audioEngine as { setAudioOutputDevice?: (id: string) => Promise<unknown> }
      ).setAudioOutputDevice?.(clean);
      set({ audioOutputDeviceId: clean });
    },

    setLyricsOverlayMode: (lyricsOverlayMode) => {
      saveCurrent({ lyricsOverlayMode });
      set({ lyricsOverlayMode });
    },

    setMetadataLocalizationMode: (metadataLocalizationMode) => {
      saveCurrent({ metadataLocalizationMode });
      set({ metadataLocalizationMode });
    },

    setLocalizationTargetLang: (lang) => {
      const clean = (lang || "en").trim().toLowerCase() || "en";
      saveCurrent({ localizationTargetLang: clean });
      set({ localizationTargetLang: clean });
    },

    setLocalizationProvider: (localizationProvider) => {
      saveCurrent({ localizationProvider });
      set({ localizationProvider });
    },

    setLocalizationCustomEndpoint: (endpoint) => {
      const clean = (endpoint || "").trim();
      saveCurrent({ localizationCustomEndpoint: clean });
      set({ localizationCustomEndpoint: clean });
    },

    setLocalizationCustomApiKey: (apiKey) => {
      const clean = (apiKey || "").trim();
      saveCurrent({ localizationCustomApiKey: clean });
      set({ localizationCustomApiKey: clean });
    },

    setSmartSkipEnabled: (enabled) => {
      const next = Boolean(enabled);
      persistSmartSkipEnabled(next);
      syncSmartSkipToEngine(next);
      set({ smartSkipEnabled: next });
    },

    setQueueClickMixEnabled: (enabled) => {
      const next = Boolean(enabled);
      persistBoolPref(QUEUE_CLICK_MIX_STORAGE_KEY, next);
      set({ queueClickMixEnabled: next });
    },

    setMultiSkipMixEnabled: (enabled) => {
      const next = Boolean(enabled);
      persistBoolPref(MULTI_SKIP_MIX_STORAGE_KEY, next);
      set({ multiSkipMixEnabled: next });
    },

    setSmartQueueMode: (mode) => {
      persistSmartQueueMode(mode);
      set({ smartQueueMode: mode });
    },

    hydratePreferences: () => {
      const loaded = loadSavedPreferences();
      syncStreamOptionsToClient(loaded.streamingQuality, loaded.streamFormat);
      syncAutoMixDurationToEngine(loaded.autoMixDurationSec);
      syncPlayPauseFadeToEngine(loaded.playPauseFadeEnabled, loaded.playPauseFadeMs);
      syncDynamicSkipToEngine(loaded.dynamicSkipEnabled, loaded.dynamicSkipDurationSec);
      set({
        density: loaded.density,
        visibleColumns: loaded.visibleColumns,
        streamingQuality: loaded.streamingQuality,
        streamFormat: loaded.streamFormat,
        scrobbleEnabled: loaded.scrobbleEnabled,
        autoMixDurationSec: loaded.autoMixDurationSec,
        playPauseFadeEnabled: loaded.playPauseFadeEnabled,
        playPauseFadeMs: loaded.playPauseFadeMs,
        dynamicSkipEnabled: loaded.dynamicSkipEnabled,
        dynamicSkipDurationSec: loaded.dynamicSkipDurationSec,
      });
    },

    resetPreferences: () => {
      persistPreferences(DEFAULT_PREFERENCES);
      syncStreamOptionsToClient(DEFAULT_PREFERENCES.streamingQuality, DEFAULT_PREFERENCES.streamFormat);
      syncAutoMixDurationToEngine(DEFAULT_PREFERENCES.autoMixDurationSec);
      syncPlayPauseFadeToEngine(
        DEFAULT_PREFERENCES.playPauseFadeEnabled,
        DEFAULT_PREFERENCES.playPauseFadeMs
      );
      syncDynamicSkipToEngine(
        DEFAULT_PREFERENCES.dynamicSkipEnabled,
        DEFAULT_PREFERENCES.dynamicSkipDurationSec
      );
      set({
        density: DEFAULT_PREFERENCES.density,
        visibleColumns: [...DEFAULT_COLUMNS],
        streamingQuality: DEFAULT_PREFERENCES.streamingQuality,
        streamFormat: DEFAULT_PREFERENCES.streamFormat,
        scrobbleEnabled: DEFAULT_PREFERENCES.scrobbleEnabled,
        autoMixDurationSec: DEFAULT_PREFERENCES.autoMixDurationSec,
        playPauseFadeEnabled: DEFAULT_PREFERENCES.playPauseFadeEnabled,
        playPauseFadeMs: DEFAULT_PREFERENCES.playPauseFadeMs,
        dynamicSkipEnabled: DEFAULT_PREFERENCES.dynamicSkipEnabled,
        dynamicSkipDurationSec: DEFAULT_PREFERENCES.dynamicSkipDurationSec,
      });
    },

    setNowPlayingOpen: (nowPlayingOpen) => set({ nowPlayingOpen }),
    setCarModeOpen: (carModeOpen) => set({ carModeOpen }),
    setNowPlayingTab: (nowPlayingTab) => set({ nowPlayingTab }),
    setMobileQueueOpen: (mobileQueueOpen) => set({ mobileQueueOpen }),
    toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
    toggleRightPane: () => set((s) => ({ rightPaneOpen: !s.rightPaneOpen })),
    setSettingsModalOpen: (settingsModalOpen) => set({ settingsModalOpen }),
    openTrackInspector: (inspectedTrack) => set({ inspectedTrack }),
    closeTrackInspector: () => set({ inspectedTrack: null }),
    openShareModal: (target) => {
      if ("kind" in target && (target.kind === "track" || target.kind === "album" || target.kind === "playlist")) {
        set({
          shareTarget: target,
          shareTrack: target.kind === "track" ? target.track : null,
        });
      } else {
        set({
          shareTrack: target,
          shareTarget: { kind: "track", track: target },
        });
      }
    },
    closeShareModal: () => set({ shareTrack: null, shareTarget: null }),
    setPlayerBarPreset: (preset) => {
      const controls = { ...PLAYER_BAR_PRESETS[preset] };
      persistPlayerBarConfig(preset, controls);
      set({ playerBarPreset: preset, playerBarControls: controls });
    },
    togglePlayerBarControl: (key) => {
      const next: PlayerBarControlsConfig = {
        ...get().playerBarControls,
        [key]: !get().playerBarControls[key],
      };
      persistPlayerBarConfig("custom", next);
      set({ playerBarPreset: "custom", playerBarControls: next });
    },
    toggleFavoritePlaylist: (playlistId) => {
      const current = get().favoritePlaylistIds;
      const next = current.includes(playlistId)
        ? current.filter((id) => id !== playlistId)
        : [playlistId, ...current];
      persistFavoritePlaylistIds(next);
      set({ favoritePlaylistIds: next });
    },
    setPageLayout: (page, mode) => {
      const next: PageLayoutsConfig = {
        ...get().pageLayouts,
        [page]: mode,
      };
      persistPageLayouts(next);
      set({ pageLayouts: next });
    },
    updateSpotiDromeConfig: (patch) => {
      const next: ExternalBackendSetting = { ...get().spotidromeConfig, ...patch };
      persistExternalBackends({
        spotidrome: next,
        jamidrome: get().jamidromeConfig,
      });
      set({ spotidromeConfig: next });
    },
    updateJamidromeConfig: (patch) => {
      const next: ExternalBackendSetting = { ...get().jamidromeConfig, ...patch };
      persistExternalBackends({
        spotidrome: get().spotidromeConfig,
        jamidrome: next,
      });
      set({ jamidromeConfig: next });
    },
    updateDiscordRpcConfig: (patch) => {
      const next: DiscordRpcConfig = { ...get().discordRpcConfig, ...patch };
      persistDiscordRpcConfig(next);
      set({ discordRpcConfig: next });
    },
    setGciToolsetEnabled: async (enabled) => {
      const bridge = getNativeBridge();
      if (!isGciSupportedPlatform(bridge.platform) || !bridge.companionSidecar.available) {
        persistGciToolsetEnabled(false);
        set({ gciToolsetEnabled: false });
        return {
          ok: false,
          error: "GCI - Toolset is only available on Desktop and Mobile apps.",
        };
      }

      if (enabled) {
        const currentUrl = get().serverConfig.companionUrl || "";
        if (currentUrl) saveRemoteCompanionBackup(currentUrl);
        try {
          const startRes = await bridge.companionSidecar.start?.({
            navidromeUrl: get().serverConfig.navidromeUrl,
            musicDir: get().gciMusicDir || undefined,
          });
          if (startRes && startRes.installed === false) {
            persistGciToolsetEnabled(false);
            set({ gciToolsetEnabled: false });
            return {
              ok: false,
              error:
                startRes.error ||
                "GCI - Toolset is not installed. Install the optional GCI - Toolset add-on first.",
            };
          }
          if (startRes && startRes.running === false && startRes.error) {
            persistGciToolsetEnabled(false);
            set({ gciToolsetEnabled: false });
            return { ok: false, error: startRes.error };
          }
          const localUrl = startRes?.url || GCI_SIDECAR_DEFAULT_URL;
          const healthy = await waitForGciHealth(localUrl, 6, 300);
          persistGciToolsetEnabled(true);
          set((s) => {
            const nextServerConfig = { ...s.serverConfig, companionUrl: localUrl };
            return {
              gciToolsetEnabled: true,
              serverConfig: nextServerConfig,
              config: nextServerConfig,
              companionConnected: healthy || true,
            };
          });
          return { ok: true, url: localUrl };
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Failed to start GCI - Toolset";
          persistGciToolsetEnabled(false);
          set({ gciToolsetEnabled: false });
          return { ok: false, error: msg };
        }
      } else {
        await bridge.companionSidecar.stop?.().catch(() => {});
        persistGciToolsetEnabled(false);
        const restoredRemote = loadRemoteCompanionBackup();
        set((s) => {
          const nextServerConfig = {
            ...s.serverConfig,
            companionUrl: restoredRemote,
          };
          return {
            gciToolsetEnabled: false,
            serverConfig: nextServerConfig,
            config: nextServerConfig,
            companionConnected: false,
          };
        });
        return { ok: true };
      }
    },
    setGciMusicDir: async (dir) => {
      const cleaned = dir.trim();
      persistGciMusicDir(cleaned);
      set({ gciMusicDir: cleaned });
      if (get().gciToolsetEnabled) {
        const bridge = getNativeBridge();
        if (bridge.companionSidecar.available) {
          await bridge.companionSidecar.stop?.().catch(() => {});
          return get().setGciToolsetEnabled(true);
        }
      }
      return { ok: true };
    },
  };
};
