import type { DiscordRpcRuntimeStatus } from "./discordPresence";

export type GamifyRuntimePlatform = "electron" | "tauri_desktop" | "tauri_mobile" | "web";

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

export interface GamifyNativeAudioApi {
  available: boolean;
  getState?: () => Promise<NativeAudioStateSnapshot>;
  getFft?: () => Promise<number[]>;
  listOutputDevices?: () => Promise<NativeAudioDevice[]>;
  loadAndPlay?: (request: NativeAudioLoadRequest) => Promise<void>;
  preloadNext?: (request: NativeAudioLoadRequest) => Promise<void>;
  play?: () => Promise<void>;
  pause?: () => Promise<void>;
  stop?: () => Promise<void>;
  seek?: (positionSecs: number) => Promise<void>;
  setVolume?: (volume: number) => Promise<void>;
  setMuted?: (muted: boolean) => Promise<void>;
  setSpeed?: (speed: number) => Promise<void>;
  setEq?: (config: { enabled: boolean; preampDb: number; bands: number[]; preset?: string }) => Promise<void>;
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
  audioEngine?: GamifyNativeAudioApi;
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
    const existing = (window as unknown as { __GAMIFY_NATIVE__?: GamifyNativeBridge })
      .__GAMIFY_NATIVE__;
    if (existing) return existing;
  }

  const platform = detectRuntimePlatform();
  const isDesktop = platform === "electron" || platform === "tauri_desktop";
  const invoke = getTauriInvoke();

  return {
    platform,
    isDesktop,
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
