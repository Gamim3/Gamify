import { IS_GAMIFY_LITE } from "./appFlavor";
import type { DiscordRpcRuntimeStatus } from "./discordPresence";

export type GamifyRuntimePlatform = "electron" | "tauri_desktop" | "tauri_mobile" | "web";

export interface GlobalShortcutBindings {
  starTrack?: string;
  toggleFloatingLyrics?: string;
  toggleMiniPlayer?: string;
}

export const DEFAULT_GLOBAL_SHORTCUTS: Required<Pick<GlobalShortcutBindings, "starTrack" | "toggleFloatingLyrics">> = {
  starTrack: "CommandOrControl+Alt+S",
  toggleFloatingLyrics: "CommandOrControl+Alt+L",
};

export const GLOBAL_SHORTCUTS_STORAGE_KEY = "gamify_global_shortcuts_v1";

export function loadSavedGlobalShortcuts(): GlobalShortcutBindings {
  if (IS_GAMIFY_LITE || typeof localStorage === "undefined") {
    return { ...DEFAULT_GLOBAL_SHORTCUTS };
  }
  try {
    const raw = localStorage.getItem(GLOBAL_SHORTCUTS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_GLOBAL_SHORTCUTS };
    const parsed = JSON.parse(raw) as Partial<GlobalShortcutBindings>;
    if (!parsed || typeof parsed !== "object") return { ...DEFAULT_GLOBAL_SHORTCUTS };
    return {
      starTrack:
        typeof parsed.starTrack === "string" && parsed.starTrack.trim()
          ? parsed.starTrack.trim()
          : DEFAULT_GLOBAL_SHORTCUTS.starTrack,
      toggleFloatingLyrics:
        typeof parsed.toggleFloatingLyrics === "string" && parsed.toggleFloatingLyrics.trim()
          ? parsed.toggleFloatingLyrics.trim()
          : DEFAULT_GLOBAL_SHORTCUTS.toggleFloatingLyrics,
      ...(typeof parsed.toggleMiniPlayer === "string" && parsed.toggleMiniPlayer.trim()
        ? { toggleMiniPlayer: parsed.toggleMiniPlayer.trim() }
        : {}),
    };
  } catch {
    return { ...DEFAULT_GLOBAL_SHORTCUTS };
  }
}

export function saveGlobalShortcuts(bindings: GlobalShortcutBindings): GlobalShortcutBindings {
  const merged: GlobalShortcutBindings = {
    starTrack:
      typeof bindings.starTrack === "string" && bindings.starTrack.trim()
        ? bindings.starTrack.trim()
        : DEFAULT_GLOBAL_SHORTCUTS.starTrack,
    toggleFloatingLyrics:
      typeof bindings.toggleFloatingLyrics === "string" && bindings.toggleFloatingLyrics.trim()
        ? bindings.toggleFloatingLyrics.trim()
        : DEFAULT_GLOBAL_SHORTCUTS.toggleFloatingLyrics,
    ...(typeof bindings.toggleMiniPlayer === "string" && bindings.toggleMiniPlayer.trim()
      ? { toggleMiniPlayer: bindings.toggleMiniPlayer.trim() }
      : {}),
  };
  if (!IS_GAMIFY_LITE && typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(GLOBAL_SHORTCUTS_STORAGE_KEY, JSON.stringify(merged));
    } catch {
      // ignore storage quota errors
    }
  }
  return merged;
}

export interface DesktopShellUiState {
  miniPlayerMode: boolean;
  miniPlayerAlwaysOnTop: boolean;
  floatingLyricOpen: boolean;
  floatingLyricClickThrough: boolean;
}

let desktopShellUiState: DesktopShellUiState = {
  miniPlayerMode: false,
  miniPlayerAlwaysOnTop: true,
  floatingLyricOpen: false,
  floatingLyricClickThrough: false,
};

const desktopShellListeners = new Set<() => void>();

export function getDesktopShellState(): DesktopShellUiState {
  return desktopShellUiState;
}

export function setDesktopShellState(patch: Partial<DesktopShellUiState>): DesktopShellUiState {
  if (IS_GAMIFY_LITE) return desktopShellUiState;
  const next: DesktopShellUiState = {
    ...desktopShellUiState,
    ...patch,
  };
  if (
    next.miniPlayerMode === desktopShellUiState.miniPlayerMode &&
    next.miniPlayerAlwaysOnTop === desktopShellUiState.miniPlayerAlwaysOnTop &&
    next.floatingLyricOpen === desktopShellUiState.floatingLyricOpen &&
    next.floatingLyricClickThrough === desktopShellUiState.floatingLyricClickThrough
  ) {
    return desktopShellUiState;
  }
  desktopShellUiState = next;
  for (const fn of desktopShellListeners) {
    try {
      fn();
    } catch {
      // ignore subscriber errors
    }
  }
  return desktopShellUiState;
}

export function resetDesktopShellState(): void {
  desktopShellUiState = {
    miniPlayerMode: false,
    miniPlayerAlwaysOnTop: true,
    floatingLyricOpen: false,
    floatingLyricClickThrough: false,
  };
  for (const fn of desktopShellListeners) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
}

export function subscribeDesktopShellState(listener: () => void): () => void {
  desktopShellListeners.add(listener);
  return () => {
    desktopShellListeners.delete(listener);
  };
}

export interface MiniPlayerResult {
  enabled: boolean;
  alwaysOnTop?: boolean;
}

export interface FloatingLyricStatus {
  open: boolean;
  clickThrough?: boolean;
}

export interface FloatingLyricWordFrame {
  text: string;
  progress: number;
  isBackground?: boolean;
}

export interface FloatingLyricFrame {
  trackTitle?: string;
  trackArtist?: string;
  lineText: string;
  romajiText?: string;
  translationText?: string;
  activeWordIndex?: number;
  words?: FloatingLyricWordFrame[];
  singer?: "v1" | "v2" | "duet";
  isPlaying: boolean;
}

export type WindowVisibilityState = "visible" | "blurred" | "minimized" | "hidden";

export interface WindowVisibilityPayload {
  state: WindowVisibilityState;
}

export interface NativeCatalogCounts {
  totalTracks: number;
  totalAlbums: number;
  totalArtists: number;
  starredCount: number;
  losslessCount: number;
  topGenres: Array<[string, number]>;
}

export interface NativeCatalogTrackRecord {
  id: string;
  title?: string;
  artist?: string;
  album?: string;
  albumId?: string;
  artistId?: string;
  genre?: string;
  year?: number;
  durationSecs?: number;
  plays?: number;
  rating?: number;
  starred?: boolean;
  suffix?: string;
  bitrateKbps?: number;
  sampleRateHz?: number;
  bitDepth?: number;
  bpm?: number;
  dateAdded?: string;
  lastPlayed?: string;
  coverArtUrl?: string;
  streamUrl?: string;
  rawJson?: string;
  raw_json?: string;
  [key: string]: unknown;
}

export interface NativeCatalogPagedTracks {
  total: number;
  offset?: number;
  limit?: number;
  tracks?: NativeCatalogTrackRecord[];
  trackIds?: string[];
  rawTracks?: unknown[];
}

export interface NativeCatalogAlbumSummary {
  id: string;
  name: string;
  artist: string;
  artistId?: string;
  year?: number;
  genre?: string;
  songCount: number;
  durationSecs?: number;
  coverArtUrl?: string;
  coverArtId?: string;
  palette?: [string, string, string];
  [key: string]: unknown;
}

export interface NativeCatalogPagedAlbums {
  total: number;
  offset?: number;
  limit?: number;
  albums: NativeCatalogAlbumSummary[];
}

export interface NativeCatalogArtistSummary {
  id?: string;
  name: string;
  trackCount?: number;
  albumCount: number;
  totalPlays?: number;
  coverArtUrl?: string;
  [key: string]: unknown;
}

export interface NativeCatalogPagedArtists {
  total: number;
  offset?: number;
  limit?: number;
  artists: NativeCatalogArtistSummary[];
}

export interface NativeCatalogSearchAllResult {
  tracks: NativeCatalogTrackRecord[];
  albums: NativeCatalogAlbumSummary[];
  artists: NativeCatalogArtistSummary[];
}

export interface GamifyNativeCatalogApi {
  available: boolean;
  upsertTracks?: (serverKey: string, tracks: unknown[], replaceAll?: boolean) => Promise<number>;
  getCounts?: (serverKey: string) => Promise<NativeCatalogCounts>;
  queryPage?: (
    serverKey: string,
    request: {
      query?: string;
      starredOnly?: boolean;
      losslessOnly?: boolean;
      genre?: string;
      sort?: string;
      offset?: number;
      limit?: number;
    }
  ) => Promise<NativeCatalogPagedTracks>;
  queryAlbumsPage?: (
    serverKey: string,
    request: {
      query?: string;
      sort?: string;
      offset?: number;
      limit?: number;
    }
  ) => Promise<NativeCatalogPagedAlbums>;
  queryArtistsPage?: (
    serverKey: string,
    request: {
      query?: string;
      sort?: string;
      offset?: number;
      limit?: number;
    }
  ) => Promise<NativeCatalogPagedArtists>;
  getAlbumTracks?: (
    serverKey: string,
    params: { albumId?: string; albumName?: string; artistName?: string }
  ) => Promise<NativeCatalogTrackRecord[]>;
  getArtistTracks?: (serverKey: string, artistName: string) => Promise<NativeCatalogTrackRecord[]>;
  getTracksByIds?: (serverKey: string, ids: string[]) => Promise<NativeCatalogTrackRecord[]>;
  getWorkingSet?: (serverKey: string, limit?: number) => Promise<NativeCatalogTrackRecord[]>;
  exportFlowCorpus?: (serverKey: string) => Promise<NativeCatalogTrackRecord[]>;
  searchAll?: (
    serverKey: string,
    query: string,
    limit?: number
  ) => Promise<NativeCatalogSearchAllResult>;
  evalSmartPlaylist?: (
    serverKey: string,
    rulesJson: string | Record<string, unknown>,
    matchAll?: boolean,
    limit?: number
  ) => Promise<NativeCatalogTrackRecord[] | string[]>;
  recordPlay?: (serverKey: string, entry: Record<string, unknown>) => Promise<void>;
  lookbackStats?: (
    serverKey: string,
    sinceMs: number,
    untilMs: number,
    topLimit?: number
  ) => Promise<unknown>;
  upsertMyxerAnalysis?: (
    serverKey: string,
    trackId: string,
    analysisJson: string
  ) => Promise<void>;
  getMyxerAnalysis?: (serverKey: string, trackId: string) => Promise<string | null>;
}

export interface GamifyNativeDesktopApi {
  getPrefs?: () => Promise<{
    closeToTray?: boolean;
    legacyGlobalMediaKeys?: boolean;
    globalShortcuts?: GlobalShortcutBindings;
  }>;
  setCloseToTray?: (enabled: boolean) => Promise<unknown>;
  onPrefsChanged?: (cb: (prefs: { closeToTray?: boolean; legacyGlobalMediaKeys?: boolean }) => void) => () => void;
  updateMprisState?: (state: Record<string, unknown>) => Promise<unknown>;
  onMediaCommand?: (cb: (payload: { action: string; [key: string]: unknown }) => void) => () => void;
  onWindowVisibility?: (cb: (payload: WindowVisibilityPayload) => void) => () => void;
  purgeRendererMemory?: () => void | Promise<unknown>;
  onPrepareTrayHandoff?: (cb: (reqId: string) => void) => () => void;
  sendTrayHandoffSnapshot?: (reqId: string, snapshot: Record<string, unknown>) => void;
  consumeTraySession?: () => Promise<Record<string, unknown> | null>;
  setMiniPlayerMode?: (enabled: boolean, opts?: { alwaysOnTop?: boolean }) => Promise<MiniPlayerResult>;
  updateGlobalShortcuts?: (
    bindings: GlobalShortcutBindings
  ) => Promise<{ ok: boolean; registered: Record<string, boolean> }>;
  setFloatingLyricOpen?: (open: boolean, opts?: { clickThrough?: boolean }) => Promise<FloatingLyricStatus>;
  setFloatingLyricClickThrough?: (clickThrough: boolean) => Promise<FloatingLyricStatus>;
  pushFloatingLyricFrame?: (frame: FloatingLyricFrame) => Promise<void>;
  showOsNotification?: (title: string, body: string) => Promise<void>;
}

export interface GamifyNativeWindowApi {
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<boolean>;
  close: () => Promise<void>;
  startDragging: () => Promise<void>;
  setTitle: (title: string) => Promise<void>;
}

export interface GamifyNativeDiscordRpcApi {
  update: (payload: {
    clientId: string;
    title: string;
    artist: string;
    album?: string;
    coverUrl?: string;
    isPlaying: boolean;
    positionSec: number;
    durationSec: number;
  }) => Promise<DiscordRpcRuntimeStatus>;
  clear: () => Promise<void>;
  status: () => Promise<DiscordRpcRuntimeStatus>;
}

export interface GamifyNativeOfflineTrackMeta {
  title?: string;
  artist?: string;
  album?: string;
  durationSecs?: number;
}

export interface GamifyNativeOfflineFsApi {
  available: boolean;
  saveTrack?: (
    trackId: string,
    bytes: Uint8Array,
    mimeType: string,
    meta?: GamifyNativeOfflineTrackMeta
  ) => Promise<string>;
  downloadTrack?: (
    trackId: string,
    url: string,
    mimeType: string,
    meta?: GamifyNativeOfflineTrackMeta
  ) => Promise<{ nativeUrl: string; sizeBytes: number; mimeType?: string }>;
  readTrackUrl?: (trackId: string) => Promise<string | null>;
  deleteTrack?: (trackId: string) => Promise<void>;
  listTrackIds?: () => Promise<string[]>;
  getUsageBytes?: () => Promise<number>;
}

export interface GamifyNativeCompanionSidecarApi {
  available: boolean;
  start?: (config?: { navidromeUrl?: string; musicDir?: string }) => Promise<{
    installed?: boolean;
    running?: boolean;
    url: string;
    error?: string;
  }>;
  stop?: () => Promise<void>;
  status?: () => Promise<{
    installed?: boolean;
    running: boolean;
    url?: string;
    binaryPath?: string;
    defaultMusicDir?: string;
    error?: string;
  }>;
  pickMusicDir?: () => Promise<string | null>;
}

export interface LinkedLocalTrackRecord {
  id: string;
  title: string;
  artist: string;
  album: string;
  durationSecs: number;
  suffix?: string;
  path?: string;
  source: "local_private";
  streamUrl: string;
  palette: [string, string, string];
}

export interface GamifyNativeLocalFoldersApi {
  available: boolean;
  list?: () => Promise<{ folders: string[]; tracks: LinkedLocalTrackRecord[] }>;
  pickAndLink?: () => Promise<{
    canceled: boolean;
    addedFolder?: string;
    folders: string[];
    tracks: LinkedLocalTrackRecord[];
  }>;
  unlink?: (folder: string) => Promise<{ folders: string[]; tracks: LinkedLocalTrackRecord[] }>;
  onChanged?: (cb: (payload?: { count?: number }) => void) => () => void;
}

export interface NativeAudioDevice {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface NativeAudioLoadRequest {
  trackId: string;
  uri: string;
  suffix?: string;
  durationSecs?: number;
  startPositionSecs?: number;
  bpm?: number;
  replayGain?: {
    trackDb?: number | null;
    albumDb?: number | null;
    trackPeak?: number | null;
    albumPeak?: number | null;
  };
  autoplay?: boolean;
}

export interface NativeAudioStateSnapshot {
  available: boolean;
  isPlaying: boolean;
  isBuffering: boolean;
  trackId: string | null;
  positionSecs: number;
  durationSecs: number;
  activeDeck: "A" | "B";
  isTransitioning: boolean;
  transitionProgressPct: number;
  volume: number;
  muted: boolean;
  playbackSpeed: number;
  bitPerfect: boolean;
  bitPerfectActive: boolean;
  codec: string | null;
  decoderBackend: "symphonia" | "ffmpeg_fallback" | null;
  sourceSampleRate: number | null;
  outputSampleRate: number;
  bitsPerSample: number | null;
  outputDeviceId: string | null;
  outputDeviceName: string | null;
  eqEnabled: boolean;
  eqPreset: string;
  preampDb: number;
  replayGainMode: "off" | "track" | "album";
  replayGainAppliedDb: number;
  replayGainLinear: number;
  replayGainClippingPrevented: boolean;
  karaokeEnabled: boolean;
  vocalAttenuation: number;
  transitionMode: "off" | "gapless" | "smart_crossfade" | "auto_mix";
  signalChain: string[];
  error: string | null;
}

export type NativeAudioEvent =
  | { event: "state"; data: NativeAudioStateSnapshot }
  | { event: "track_ended"; data: { trackId: string } }
  | { event: "track_advanced"; data: { fromTrackId: string; toTrackId: string } }
  | { event: "error"; data: { message: string } };

export interface NativeAudioMyxerPlan {
  moveKind: string;
  crossfadeSecs: number;
  mixOutSec?: number | null;
  cueInSec: number;
  bassSwapAtFraction: number;
  initialPlaybackRate: number;
  postMixReturnBars: number;
  vocalDuckDb: number;
  echoDelaySec: number;
  echoFeedback: number;
}

export interface NativeAudioCrossfadeRequest {
  track: NativeAudioLoadRequest;
  crossfadeSecs?: number;
  eqSweep?: boolean;
}

export interface GamifyNativeAudioApi {
  available: boolean;
  getState?: () => Promise<NativeAudioStateSnapshot>;
  getFft?: () => Promise<number[]>;
  listOutputDevices?: () => Promise<NativeAudioDevice[]>;
  loadAndPlay?: (request: NativeAudioLoadRequest) => Promise<void>;
  preloadNext?: (request: NativeAudioLoadRequest) => Promise<void>;
  setMyxerPlan?: (plan: NativeAudioMyxerPlan | null) => Promise<void>;
  crossfadeToTrack?: (request: NativeAudioCrossfadeRequest) => Promise<void>;
  play?: () => Promise<void>;
  pause?: () => Promise<void>;
  stop?: () => Promise<void>;
  seek?: (positionSecs: number) => Promise<void>;
  setVolume?: (volume: number) => Promise<void>;
  setMuted?: (muted: boolean) => Promise<void>;
  setSpeed?: (speed: number) => Promise<void>;
  setEq?: (config: {
    enabled: boolean;
    preampDb: number;
    bands: number[];
    preset?: string;
    mode?: "graphic" | "parametric";
    parametricBands?: Array<{
      id: string;
      enabled: boolean;
      type: "peaking" | "lowshelf" | "highshelf" | "highpass" | "lowpass" | "notch";
      frequency: number;
      gainDb: number;
      q: number;
    }>;
    crossfeed?: number;
    stereoBalance?: number;
    monoDownmix?: boolean;
  }) => Promise<void>;
  setReplayGainMode?: (mode: "off" | "track" | "album") => Promise<void>;
  setKaraoke?: (config: { enabled: boolean; attenuation: number }) => Promise<void>;
  setTransition?: (config: { mode: "off" | "gapless" | "smart_crossfade" | "auto_mix"; crossfadeSecs: number }) => Promise<void>;
  setBitPerfect?: (enabled: boolean) => Promise<void>;
  setExclusiveMode?: (enabled: boolean) => Promise<void>;
  setOutputDevice?: (deviceId: string | null) => Promise<void>;
  onEvent?: (cb: (event: NativeAudioEvent) => void) => () => void;
}

export interface GamifyNativeDeviceInfoApi {
  hostname?: string;
  osPlatform?: string;
  getHostname?: () => Promise<string>;
}

export interface GamifyNativeBridge {
  platform: GamifyRuntimePlatform;
  isDesktop: boolean;
  deviceInfo?: GamifyNativeDeviceInfoApi;
  window: GamifyNativeWindowApi;
  discordRpc: GamifyNativeDiscordRpcApi;
  offlineFs: GamifyNativeOfflineFsApi;
  companionSidecar: GamifyNativeCompanionSidecarApi;
  localFolders?: GamifyNativeLocalFoldersApi;
  catalog?: GamifyNativeCatalogApi;
  audioEngine?: GamifyNativeAudioApi;
  desktop?: GamifyNativeDesktopApi;
  setMiniPlayerMode?: (enabled: boolean, opts?: { alwaysOnTop?: boolean }) => Promise<MiniPlayerResult>;
  updateGlobalShortcuts?: (
    bindings: GlobalShortcutBindings
  ) => Promise<{ ok: boolean; registered: Record<string, boolean> }>;
  setFloatingLyricOpen?: (open: boolean, opts?: { clickThrough?: boolean }) => Promise<FloatingLyricStatus>;
  setFloatingLyricClickThrough?: (clickThrough: boolean) => Promise<FloatingLyricStatus>;
  pushFloatingLyricFrame?: (frame: FloatingLyricFrame) => Promise<void>;
  showOsNotification?: (title: string, body: string) => Promise<void>;
}

type TauriInvoke = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

function getTauriInvoke(): TauriInvoke | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    __TAURI__?: { core?: { invoke?: TauriInvoke } };
    __TAURI_INTERNALS__?: { invoke?: TauriInvoke };
  };
  return w.__TAURI__?.core?.invoke ?? w.__TAURI_INTERNALS__?.invoke ?? null;
}

function isMobileUserAgent(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "");
}

export function detectRuntimePlatform(): GamifyRuntimePlatform {
  if (typeof window === "undefined") return "web";
  const w = window as unknown as {
    __GAMIFY_NATIVE__?: GamifyNativeBridge;
    __EMIFY_ELECTRON__?: boolean;
  };
  if (w.__GAMIFY_NATIVE__?.platform) return w.__GAMIFY_NATIVE__.platform;
  if (w.__EMIFY_ELECTRON__) return "electron";
  if (getTauriInvoke() !== null) {
    return isMobileUserAgent() ? "tauri_mobile" : "tauri_desktop";
  }
  return "web";
}

export function getNativeBridge(): GamifyNativeBridge {
  if (typeof window !== "undefined") {
    const win = window as unknown as {
      __GAMIFY_NATIVE__?: GamifyNativeBridge;
      emifyDesktop?: Record<string, unknown>;
    };
    const existing = win.__GAMIFY_NATIVE__;
    const electronApi = win.emifyDesktop;

    const buildElectronCatalogFallback = (): GamifyNativeCatalogApi | undefined => {
      if (existing?.catalog?.available) return existing.catalog;
      if (!electronApi) return undefined;
      const fn = <T extends (...args: never[]) => unknown>(name: string): T | undefined =>
        typeof electronApi[name] === "function" ? (electronApi[name] as T) : undefined;
      const getCounts = fn<(serverKey: string) => Promise<NativeCatalogCounts>>("catalogGetCounts");
      if (!getCounts) return undefined;
      return {
        available: true,
        upsertTracks: fn("catalogUpsertTracks"),
        getCounts,
        queryPage: fn("catalogQueryPage"),
        queryAlbumsPage: fn("catalogQueryAlbumsPage"),
        queryArtistsPage: fn("catalogQueryArtistsPage"),
        getAlbumTracks: fn("catalogGetAlbumTracks"),
        getArtistTracks: fn("catalogGetArtistTracks"),
        getTracksByIds: fn("catalogGetTracksByIds"),
        getWorkingSet: fn("catalogGetWorkingSet"),
        exportFlowCorpus: fn("catalogExportFlowCorpus"),
        searchAll: fn("catalogSearchAll"),
        evalSmartPlaylist: fn("catalogEvalSmartPlaylist"),
        recordPlay: fn("catalogRecordPlay"),
        lookbackStats: fn("catalogLookbackStats"),
        upsertMyxerAnalysis: fn("catalogUpsertMyxerAnalysis"),
        getMyxerAnalysis: fn("catalogGetMyxerAnalysis"),
      };
    };

    if (existing) {
      const resolvedCatalog = buildElectronCatalogFallback();
      const resolvedOnWindowVisibility =
        existing.desktop?.onWindowVisibility ??
        (typeof electronApi?.onWindowVisibility === "function"
          ? (electronApi.onWindowVisibility as GamifyNativeDesktopApi["onWindowVisibility"])
          : undefined);
      const resolvedPurgeMemory =
        existing.desktop?.purgeRendererMemory ??
        (typeof electronApi?.purgeRendererMemory === "function"
          ? (electronApi.purgeRendererMemory as GamifyNativeDesktopApi["purgeRendererMemory"])
          : undefined);
      const rawOnPrepareTrayHandoff =
        existing.desktop?.onPrepareTrayHandoff ??
        (typeof electronApi?.onPrepareTrayHandoff === "function"
          ? (electronApi.onPrepareTrayHandoff as (
              cb: (payload: string | { requestId?: string; reqId?: string }) => void
            ) => () => void)
          : undefined);
      const resolvedOnPrepareTrayHandoff: GamifyNativeDesktopApi["onPrepareTrayHandoff"] =
        rawOnPrepareTrayHandoff
          ? (cb) =>
              rawOnPrepareTrayHandoff((payload: unknown) => {
                const reqId =
                  typeof payload === "string"
                    ? payload
                    : payload && typeof payload === "object"
                      ? String(
                          (payload as { requestId?: unknown; reqId?: unknown }).requestId ??
                            (payload as { reqId?: unknown }).reqId ??
                            ""
                        )
                      : "";
                cb(reqId);
              })
          : undefined;
      const rawRespondTrayHandoff =
        (existing.desktop as Record<string, unknown> | undefined)?.respondTrayHandoff ??
        electronApi?.respondTrayHandoff;
      const resolvedSendTrayHandoffSnapshot: GamifyNativeDesktopApi["sendTrayHandoffSnapshot"] =
        existing.desktop?.sendTrayHandoffSnapshot ??
        (typeof electronApi?.sendTrayHandoffSnapshot === "function"
          ? (electronApi.sendTrayHandoffSnapshot as GamifyNativeDesktopApi["sendTrayHandoffSnapshot"])
          : typeof rawRespondTrayHandoff === "function"
            ? (reqId, snapshot) => {
                void (rawRespondTrayHandoff as (p: Record<string, unknown>) => unknown)({
                  requestId: reqId,
                  reqId,
                  snapshot,
                });
              }
            : undefined);
      const resolvedConsumeTraySession =
        existing.desktop?.consumeTraySession ??
        (typeof electronApi?.consumeTraySession === "function"
          ? (electronApi.consumeTraySession as GamifyNativeDesktopApi["consumeTraySession"])
          : undefined);
      const resolvedOfflineFs: GamifyNativeOfflineFsApi =
        existing.offlineFs?.downloadTrack || typeof electronApi?.offlineFsDownloadTrack !== "function"
          ? existing.offlineFs
          : {
              ...existing.offlineFs,
              downloadTrack: electronApi.offlineFsDownloadTrack as GamifyNativeOfflineFsApi["downloadTrack"],
            };

      if (IS_GAMIFY_LITE) {
        return {
          ...existing,
          offlineFs: resolvedOfflineFs,
          catalog: resolvedCatalog ?? existing.catalog,
          desktop: existing.desktop
            ? {
                ...existing.desktop,
                onWindowVisibility: resolvedOnWindowVisibility,
                purgeRendererMemory: resolvedPurgeMemory,
                onPrepareTrayHandoff: resolvedOnPrepareTrayHandoff,
                sendTrayHandoffSnapshot: resolvedSendTrayHandoffSnapshot,
                consumeTraySession: resolvedConsumeTraySession,
                setMiniPlayerMode: async () => ({ enabled: false }),
                updateGlobalShortcuts: async () => ({ ok: false, registered: {} }),
                setFloatingLyricOpen: async () => ({ open: false }),
                setFloatingLyricClickThrough: async () => ({ open: false, clickThrough: false }),
                pushFloatingLyricFrame: async () => {},
                showOsNotification: async () => {},
              }
            : undefined,
          setMiniPlayerMode: async () => ({ enabled: false }),
          updateGlobalShortcuts: async () => ({ ok: false, registered: {} }),
          setFloatingLyricOpen: async () => ({ open: false }),
          setFloatingLyricClickThrough: async () => ({ open: false, clickThrough: false }),
          pushFloatingLyricFrame: async () => {},
          showOsNotification: async () => {},
        };
      }
      const rawSetMini =
        existing.setMiniPlayerMode ??
        existing.desktop?.setMiniPlayerMode ??
        (async (): Promise<MiniPlayerResult> => ({ enabled: false }));
      const wrappedSetMini = async (
        enabled: boolean,
        opts?: { alwaysOnTop?: boolean }
      ): Promise<MiniPlayerResult> => {
        const res = await rawSetMini(enabled, opts);
        setDesktopShellState({
          miniPlayerMode: Boolean(res?.enabled),
          ...(res?.alwaysOnTop !== undefined
            ? { miniPlayerAlwaysOnTop: Boolean(res.alwaysOnTop) }
            : opts?.alwaysOnTop !== undefined
              ? { miniPlayerAlwaysOnTop: Boolean(opts.alwaysOnTop) }
              : {}),
        });
        return res;
      };
      const rawSetFloatingOpen =
        existing.setFloatingLyricOpen ??
        existing.desktop?.setFloatingLyricOpen ??
        (async (): Promise<FloatingLyricStatus> => ({ open: false }));
      const wrappedSetFloatingOpen = async (
        open: boolean,
        opts?: { clickThrough?: boolean }
      ): Promise<FloatingLyricStatus> => {
        const res = await rawSetFloatingOpen(open, opts);
        setDesktopShellState({
          floatingLyricOpen: Boolean(res?.open),
          ...(res?.clickThrough !== undefined
            ? { floatingLyricClickThrough: Boolean(res.clickThrough) }
            : opts?.clickThrough !== undefined
              ? { floatingLyricClickThrough: Boolean(opts.clickThrough) }
              : {}),
        });
        return res;
      };
      const rawSetFloatingCt =
        existing.setFloatingLyricClickThrough ??
        existing.desktop?.setFloatingLyricClickThrough ??
        (async () => ({ open: false, clickThrough: false }));
      const wrappedSetFloatingCt = async (clickThrough: boolean): Promise<FloatingLyricStatus> => {
        const res = await rawSetFloatingCt(clickThrough);
        setDesktopShellState({
          floatingLyricOpen: Boolean(res?.open),
          floatingLyricClickThrough: Boolean(res?.clickThrough ?? clickThrough),
        });
        return res;
      };
      const updateShortcuts =
        existing.updateGlobalShortcuts ??
        existing.desktop?.updateGlobalShortcuts ??
        (async () => ({ ok: false, registered: {} }));
      const pushFrame =
        existing.pushFloatingLyricFrame ??
        existing.desktop?.pushFloatingLyricFrame ??
        (async () => {});
      const showNotif =
        existing.showOsNotification ??
        existing.desktop?.showOsNotification ??
        (async () => {});

      return {
        ...existing,
        offlineFs: resolvedOfflineFs,
        catalog: resolvedCatalog ?? existing.catalog,
        desktop: existing.desktop
          ? {
              ...existing.desktop,
              onWindowVisibility: resolvedOnWindowVisibility,
              purgeRendererMemory: resolvedPurgeMemory,
              onPrepareTrayHandoff: resolvedOnPrepareTrayHandoff,
              sendTrayHandoffSnapshot: resolvedSendTrayHandoffSnapshot,
              consumeTraySession: resolvedConsumeTraySession,
              setMiniPlayerMode: wrappedSetMini,
              updateGlobalShortcuts: updateShortcuts,
              setFloatingLyricOpen: wrappedSetFloatingOpen,
              setFloatingLyricClickThrough: wrappedSetFloatingCt,
              pushFloatingLyricFrame: pushFrame,
              showOsNotification: showNotif,
            }
          : undefined,
        setMiniPlayerMode: wrappedSetMini,
        updateGlobalShortcuts: updateShortcuts,
        setFloatingLyricOpen: wrappedSetFloatingOpen,
        setFloatingLyricClickThrough: wrappedSetFloatingCt,
        pushFloatingLyricFrame: pushFrame,
        showOsNotification: showNotif,
      };
    }
  }

  const platform = detectRuntimePlatform();
  const isDesktop = platform === "electron" || platform === "tauri_desktop";
  const invoke = getTauriInvoke();

  const setMiniPlayerModeImpl = async (
    enabled: boolean,
    opts?: { alwaysOnTop?: boolean }
  ): Promise<MiniPlayerResult> => {
    if (IS_GAMIFY_LITE || !isDesktop || !invoke) return { enabled: false };
    const res = await invoke<MiniPlayerResult>("desktop_set_mini_player", {
      enabled: Boolean(enabled),
      alwaysOnTop: opts?.alwaysOnTop,
    }).catch((): MiniPlayerResult => ({ enabled: false }));
    setDesktopShellState({
      miniPlayerMode: Boolean(res?.enabled),
      ...(res?.alwaysOnTop !== undefined
        ? { miniPlayerAlwaysOnTop: Boolean(res.alwaysOnTop) }
        : opts?.alwaysOnTop !== undefined
          ? { miniPlayerAlwaysOnTop: Boolean(opts.alwaysOnTop) }
          : {}),
    });
    return res;
  };

  const updateGlobalShortcutsImpl = async (
    bindings: GlobalShortcutBindings
  ): Promise<{ ok: boolean; registered: Record<string, boolean> }> => {
    if (IS_GAMIFY_LITE || !isDesktop || !invoke) return { ok: false, registered: {} };
    return invoke<{ ok: boolean; registered: Record<string, boolean> }>(
      "desktop_update_global_shortcuts",
      { bindings }
    ).catch(() => ({ ok: false, registered: {} }));
  };

  const setFloatingLyricOpenImpl = async (
    open: boolean,
    opts?: { clickThrough?: boolean }
  ): Promise<FloatingLyricStatus> => {
    if (IS_GAMIFY_LITE || !isDesktop || !invoke) return { open: false };
    const res = await invoke<FloatingLyricStatus>("floating_lyric_set_open", {
      open: Boolean(open),
      clickThrough: opts?.clickThrough,
    }).catch((): FloatingLyricStatus => ({ open: false }));
    setDesktopShellState({
      floatingLyricOpen: Boolean(res?.open),
      ...(res?.clickThrough !== undefined
        ? { floatingLyricClickThrough: Boolean(res.clickThrough) }
        : opts?.clickThrough !== undefined
          ? { floatingLyricClickThrough: Boolean(opts.clickThrough) }
          : {}),
    });
    return res;
  };

  const setFloatingLyricClickThroughImpl = async (
    clickThrough: boolean
  ): Promise<FloatingLyricStatus> => {
    if (IS_GAMIFY_LITE || !isDesktop || !invoke) return { open: false, clickThrough: false };
    const res = await invoke<FloatingLyricStatus>("floating_lyric_set_click_through", {
      clickThrough: Boolean(clickThrough),
    }).catch(() => ({ open: false, clickThrough: false }));
    setDesktopShellState({
      floatingLyricOpen: Boolean(res?.open),
      floatingLyricClickThrough: Boolean(res?.clickThrough ?? clickThrough),
    });
    return res;
  };

  const pushFloatingLyricFrameImpl = async (frame: FloatingLyricFrame): Promise<void> => {
    if (IS_GAMIFY_LITE || !isDesktop || !invoke) return;
    await invoke("floating_lyric_push_frame", { frame }).catch(() => {});
  };

  const showOsNotificationImpl = async (title: string, body: string): Promise<void> => {
    if (IS_GAMIFY_LITE || !isDesktop || !invoke) return;
    await invoke("desktop_show_notification", { title, body }).catch(() => {});
  };

  const onMediaCommandImpl = (
    cb: (payload: { action: string; [key: string]: unknown }) => void
  ): (() => void) => {
    if (typeof window === "undefined") return () => {};
    const w = window as unknown as {
      __TAURI__?: {
        event?: {
          listen?: (
            event: string,
            handler: (ev: { payload?: { action: string; [key: string]: unknown } }) => void
          ) => Promise<() => void>;
        };
      };
    };
    let disposed = false;
    let unlisten: (() => void) | null = null;
    if (w.__TAURI__?.event?.listen) {
      void w.__TAURI__.event
        .listen("emify-media-command", (ev) => {
          if (!disposed && ev?.payload && typeof ev.payload.action === "string") {
            cb(ev.payload);
          }
        })
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  };

  const onWindowVisibilityImpl = (
    cb: (payload: WindowVisibilityPayload) => void
  ): (() => void) => {
    if (typeof window === "undefined") return () => {};
    const w = window as unknown as {
      __TAURI__?: {
        event?: {
          listen?: (
            event: string,
            handler: (ev: { payload?: WindowVisibilityPayload }) => void
          ) => Promise<() => void>;
        };
      };
    };
    let disposed = false;
    let unlisten: (() => void) | null = null;
    if (w.__TAURI__?.event?.listen) {
      void w.__TAURI__.event
        .listen("emify-window-visibility", (ev) => {
          if (!disposed && ev?.payload && typeof ev.payload.state === "string") {
            cb(ev.payload);
          }
        })
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  };

  const onPrefsChangedImpl = (
    cb: (prefs: { closeToTray?: boolean; legacyGlobalMediaKeys?: boolean }) => void
  ): (() => void) => {
    if (typeof window === "undefined") return () => {};
    const w = window as unknown as {
      __TAURI__?: {
        event?: {
          listen?: (
            event: string,
            handler: (ev: { payload?: { closeToTray?: boolean; legacyGlobalMediaKeys?: boolean } }) => void
          ) => Promise<() => void>;
        };
      };
    };
    let disposed = false;
    let unlisten: (() => void) | null = null;
    if (w.__TAURI__?.event?.listen) {
      void w.__TAURI__.event
        .listen("emify-desktop-prefs-changed", (ev) => {
          if (!disposed && ev?.payload) {
            cb(ev.payload);
          }
        })
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  };

  const onPrepareTrayHandoffImpl = (cb: (reqId: string) => void): (() => void) => {
    if (typeof window === "undefined") return () => {};
    const w = window as unknown as {
      __TAURI__?: {
        event?: {
          listen?: (
            event: string,
            handler: (ev: { payload?: { requestId?: string; reqId?: string } | string }) => void
          ) => Promise<() => void>;
        };
      };
    };
    let disposed = false;
    let unlisten: (() => void) | null = null;
    if (w.__TAURI__?.event?.listen) {
      void w.__TAURI__.event
        .listen("emify-prepare-tray-handoff", (ev) => {
          if (disposed) return;
          const p = ev?.payload;
          const reqId =
            typeof p === "string"
              ? p
              : p && typeof p === "object"
                ? String(p.requestId ?? p.reqId ?? "")
                : "";
          cb(reqId);
        })
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  };

  const getPrefsImpl = async (): Promise<{
    closeToTray?: boolean;
    legacyGlobalMediaKeys?: boolean;
  }> => {
    if (!isDesktop || !invoke) return {};
    return invoke<{ closeToTray?: boolean; legacyGlobalMediaKeys?: boolean }>(
      "desktop_get_prefs"
    ).catch(() => ({}));
  };

  const setCloseToTrayImpl = async (enabled: boolean): Promise<unknown> => {
    if (!isDesktop || !invoke) return null;
    return invoke("desktop_set_close_to_tray", { enabled: Boolean(enabled) }).catch(() => null);
  };

  const updateMprisStateImpl = async (state: Record<string, unknown>): Promise<unknown> => {
    if (!isDesktop || !invoke) return null;
    return invoke("desktop_mpris_state", { payload: state }).catch(() => null);
  };

  const sendTrayHandoffSnapshotImpl = (reqId: string, snapshot: Record<string, unknown>): void => {
    if (!isDesktop || !invoke) return;
    void invoke("desktop_tray_handoff_response", {
      requestId: reqId,
      snapshot,
    }).catch(() => {});
  };

  const consumeTraySessionImpl = async (): Promise<Record<string, unknown> | null> => {
    if (!isDesktop || !invoke) return null;
    return invoke<Record<string, unknown> | null>("desktop_consume_tray_session").catch(
      () => null
    );
  };

  const purgeRendererMemoryImpl = (): void => {
    try {
      const g = globalThis as unknown as { gc?: () => void };
      if (typeof g.gc === "function") g.gc();
    } catch {
      // ignore
    }
  };

  return {
    platform,
    isDesktop,
    setMiniPlayerMode: setMiniPlayerModeImpl,
    updateGlobalShortcuts: updateGlobalShortcutsImpl,
    setFloatingLyricOpen: setFloatingLyricOpenImpl,
    setFloatingLyricClickThrough: setFloatingLyricClickThroughImpl,
    pushFloatingLyricFrame: pushFloatingLyricFrameImpl,
    showOsNotification: showOsNotificationImpl,
    desktop: isDesktop
      ? {
          getPrefs: getPrefsImpl,
          setCloseToTray: setCloseToTrayImpl,
          onPrefsChanged: onPrefsChangedImpl,
          updateMprisState: updateMprisStateImpl,
          setMiniPlayerMode: setMiniPlayerModeImpl,
          updateGlobalShortcuts: updateGlobalShortcutsImpl,
          setFloatingLyricOpen: setFloatingLyricOpenImpl,
          setFloatingLyricClickThrough: setFloatingLyricClickThroughImpl,
          pushFloatingLyricFrame: pushFloatingLyricFrameImpl,
          showOsNotification: showOsNotificationImpl,
          onMediaCommand: onMediaCommandImpl,
          onWindowVisibility: onWindowVisibilityImpl,
          onPrepareTrayHandoff: onPrepareTrayHandoffImpl,
          sendTrayHandoffSnapshot: sendTrayHandoffSnapshotImpl,
          consumeTraySession: consumeTraySessionImpl,
          purgeRendererMemory: purgeRendererMemoryImpl,
        }
      : undefined,
    deviceInfo: invoke
      ? {
          getHostname: () => invoke<string>("get_device_hostname").catch(() => ""),
        }
      : undefined,
    window: {
      minimize: async () => {
        if (isDesktop && invoke) await invoke("window_minimize").catch(() => {});
      },
      toggleMaximize: async () => {
        if (isDesktop && invoke) {
          const res = await invoke<boolean>("window_toggle_maximize").catch(() => false);
          return Boolean(res);
        }
        return false;
      },
      close: async () => {
        if (isDesktop && invoke) await invoke("window_close").catch(() => {});
      },
      startDragging: async () => {
        if (isDesktop && invoke) await invoke("window_start_dragging").catch(() => {});
      },
      setTitle: async (title: string) => {
        if (isDesktop && invoke) await invoke("window_set_title", { title }).catch(() => {});
      },
    },
    discordRpc: {
      update: async (payload) => {
        if (isDesktop && invoke) {
          const res = await invoke<{ connected?: boolean; error?: string }>("discord_rpc_update", {
            payload,
          }).catch((e) => ({ connected: false, error: String(e) }));
          return {
            mode: "tauri_ipc",
            connected: Boolean(res?.connected),
            error: res?.error,
          };
        }
        return { mode: "web_mediasession", connected: false };
      },
      clear: async () => {
        if (isDesktop && invoke) await invoke("discord_rpc_clear").catch(() => {});
      },
      status: async () => {
        if (isDesktop && invoke) {
          const res = await invoke<{ connected?: boolean; error?: string }>(
            "discord_rpc_status"
          ).catch(() => ({ connected: false, error: undefined }));
          return {
            mode: "tauri_ipc",
            connected: Boolean(res?.connected),
            error: res?.error,
          };
        }
        return { mode: "web_mediasession", connected: false };
      },
    },
    offlineFs:
      invoke && (platform === "tauri_mobile" || platform === "tauri_desktop")
        ? {
            available: true,
            saveTrack: async (trackId, bytes, mimeType, meta) =>
              invoke<string>("offline_fs_save_track", {
                trackId,
                bytes: Array.from(bytes),
                mimeType,
                title: meta?.title,
                artist: meta?.artist,
                album: meta?.album,
                durationSecs: meta?.durationSecs ? Math.round(meta.durationSecs) : 0,
              }),
            downloadTrack: async (trackId, url, mimeType, meta) =>
              invoke<{ nativeUrl: string; sizeBytes: number; mimeType?: string }>(
                "offline_fs_download_track",
                {
                  trackId,
                  url,
                  mimeType: mimeType || "audio/mpeg",
                  title: meta?.title,
                  artist: meta?.artist,
                  album: meta?.album,
                  durationSecs: meta?.durationSecs ? Math.round(meta.durationSecs) : 0,
                  meta,
                }
              ),
            readTrackUrl: async (trackId) =>
              invoke<string | null>("offline_fs_read_track_url", { trackId }).catch(() => null),
            deleteTrack: async (trackId) => {
              await invoke("offline_fs_delete_track", { trackId }).catch(() => {});
            },
            listTrackIds: async () =>
              invoke<string[]>("offline_fs_list_tracks").catch(() => []),
            getUsageBytes: async () =>
              invoke<number>("offline_fs_get_usage_bytes").catch(() => 0),
          }
        : { available: false },
    companionSidecar:
      invoke && (platform === "tauri_desktop" || platform === "tauri_mobile")
        ? {
            available: true,
            start: async (config) =>
              invoke<{ installed?: boolean; running?: boolean; url: string; error?: string }>(
                "companion_sidecar_start",
                {
                  navidromeUrl: config?.navidromeUrl,
                  musicDir: config?.musicDir,
                }
              ),
            stop: async () => {
              await invoke("companion_sidecar_stop").catch(() => {});
            },
            status: async () =>
              invoke<{
                installed?: boolean;
                running: boolean;
                url?: string;
                binaryPath?: string;
                error?: string;
              }>("companion_sidecar_status").catch(() => ({
                installed: false,
                running: false,
                url: "http://127.0.0.1:4534",
              })),
          }
        : { available: false },
    catalog:
      invoke && (platform === "tauri_desktop" || platform === "tauri_mobile")
        ? {
            available: true,
            upsertTracks: async (serverKey, tracks, replaceAll = false) =>
              invoke<number>("catalog_upsert_tracks", { serverKey, tracks, replaceAll }),
            getCounts: async (serverKey) =>
              invoke<NativeCatalogCounts>("catalog_get_counts", { serverKey }),
            queryPage: async (serverKey, request) =>
              invoke<NativeCatalogPagedTracks>("catalog_query_page", {
                serverKey,
                ...request,
                request,
              }),
            queryAlbumsPage: async (serverKey, request) =>
              invoke<NativeCatalogPagedAlbums>("catalog_query_albums_page", {
                serverKey,
                ...request,
                request,
              }),
            queryArtistsPage: async (serverKey, request) =>
              invoke<NativeCatalogPagedArtists>("catalog_query_artists_page", {
                serverKey,
                ...request,
                request,
              }),
            getAlbumTracks: async (serverKey, params) =>
              invoke<NativeCatalogTrackRecord[]>("catalog_get_album_tracks", {
                serverKey,
                albumId: params.albumId,
                albumName: params.albumName,
                artistName: params.artistName,
              }),
            getArtistTracks: async (serverKey, artistName) =>
              invoke<NativeCatalogTrackRecord[]>("catalog_get_artist_tracks", {
                serverKey,
                artistName,
              }),
            getTracksByIds: async (serverKey, ids) =>
              invoke<NativeCatalogTrackRecord[]>("catalog_get_tracks_by_ids", {
                serverKey,
                ids,
              }),
            getWorkingSet: async (serverKey, limit = 300) =>
              invoke<NativeCatalogTrackRecord[]>("catalog_get_working_set", {
                serverKey,
                limit,
              }),
            exportFlowCorpus: async (serverKey) =>
              invoke<NativeCatalogTrackRecord[]>("catalog_export_flow_corpus", { serverKey }),
            searchAll: async (serverKey, query, limit = 25) =>
              invoke<NativeCatalogSearchAllResult>("catalog_search_all", {
                serverKey,
                query,
                limit,
              }),
            evalSmartPlaylist: async (serverKey, rulesJson, matchAll = true, limit = 500) =>
              invoke<NativeCatalogTrackRecord[] | string[]>("catalog_eval_smart_playlist", {
                serverKey,
                rulesJson: typeof rulesJson === "string" ? rulesJson : JSON.stringify(rulesJson),
                matchAll,
                limit,
              }),
            recordPlay: async (serverKey, entry) => {
              await invoke("catalog_record_play", { serverKey, entry }).catch(() => {});
            },
            lookbackStats: async (serverKey, sinceMs, untilMs, topLimit = 20) =>
              invoke("catalog_lookback_stats", {
                serverKey,
                sinceMs,
                untilMs,
                topLimit,
              }),
            upsertMyxerAnalysis: async (serverKey, trackId, analysisJson) => {
              await invoke("catalog_upsert_myxer_analysis", {
                serverKey,
                trackId,
                analysisJson,
              }).catch(() => {});
            },
            getMyxerAnalysis: async (serverKey, trackId) =>
              invoke<string | null>("catalog_get_myxer_analysis", {
                serverKey,
                trackId,
              }).catch(() => null),
          }
        : { available: false },
    audioEngine:
      invoke && platform === "tauri_desktop"
        ? {
            available: true,
            getState: () => invoke<NativeAudioStateSnapshot>("native_audio_state"),
            getFft: () => invoke<number[]>("native_audio_get_fft").catch(() => []),
            listOutputDevices: () =>
              invoke<NativeAudioDevice[]>("native_audio_list_devices").catch(() => []),
            loadAndPlay: async (request) => {
              await invoke("native_audio_load_and_play", { request });
            },
            preloadNext: async (request) => {
              await invoke("native_audio_preload_next", { request });
            },
            setMyxerPlan: async (plan) => {
              await invoke("native_audio_set_myxer_plan", { plan });
            },
            crossfadeToTrack: async (request) => {
              await invoke("native_audio_crossfade_to_track", { request });
            },
            play: async () => {
              await invoke("native_audio_play");
            },
            pause: async () => {
              await invoke("native_audio_pause");
            },
            stop: async () => {
              await invoke("native_audio_stop");
            },
            seek: async (positionSecs) => {
              await invoke("native_audio_seek", { positionSecs });
            },
            setVolume: async (volume) => {
              await invoke("native_audio_set_volume", { volume });
            },
            setMuted: async (muted) => {
              await invoke("native_audio_set_muted", { muted });
            },
            setSpeed: async (speed) => {
              await invoke("native_audio_set_speed", { speed });
            },
            setEq: async (config) => {
              await invoke("native_audio_set_eq", {
                config: {
                  enabled: config.enabled,
                  preampDb: config.preampDb,
                  bands: config.bands.slice(0, 10),
                  preset: config.preset ?? "Custom",
                  ...(config.mode !== undefined ? { mode: config.mode } : {}),
                  ...(Array.isArray(config.parametricBands)
                    ? { parametricBands: config.parametricBands.slice(0, 16) }
                    : {}),
                  ...(typeof config.crossfeed === "number" ? { crossfeed: config.crossfeed } : {}),
                  ...(typeof config.stereoBalance === "number"
                    ? { stereoBalance: config.stereoBalance }
                    : {}),
                  ...(typeof config.monoDownmix === "boolean"
                    ? { monoDownmix: config.monoDownmix }
                    : {}),
                },
              });
            },
            setReplayGainMode: async (mode) => {
              await invoke("native_audio_set_replay_gain", { mode });
            },
            setKaraoke: async (config) => {
              await invoke("native_audio_set_karaoke", { config });
            },
            setTransition: async (config) => {
              await invoke("native_audio_set_transition", { config });
            },
            setBitPerfect: async (enabled) => {
              await invoke("native_audio_set_bit_perfect", { enabled });
            },
            setExclusiveMode: async (enabled) => {
              await invoke("native_audio_set_exclusive_mode", { enabled });
            },
            setOutputDevice: async (deviceId) => {
              await invoke("native_audio_set_output_device", { deviceId });
            },
          }
        : { available: false },
  };
}
