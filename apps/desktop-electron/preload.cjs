const { contextBridge, ipcRenderer } = require("electron");

const deviceInfo = (() => {
  try {
    return ipcRenderer.sendSync("device_info_sync") || { hostname: "Desktop", osPlatform: "unknown" };
  } catch {
    return { hostname: "Desktop", osPlatform: "unknown" };
  }
})();

const ALLOWED_COMMANDS = new Set([
  "window_minimize",
  "window_toggle_maximize",
  "window_close",
  "window_start_dragging",
  "window_set_title",
  "discord_rpc_update",
  "discord_rpc_clear",
  "discord_rpc_status",
  "offline_fs_save",
  "offline_fs_read_url",
  "offline_fs_delete",
  "offline_fs_list",
  "offline_fs_usage",
  "companion_sidecar_start",
  "companion_sidecar_stop",
  "companion_sidecar_status",
  "companion_sidecar_logs",
  "companion_sidecar_pick_music_dir",
  "companion_sidecar_pick_updates_dir",
  "local_update_download_and_install",
  "local_folders_list",
  "local_folders_pick_and_link",
  "local_folders_unlink",
  "native_audio_state",
  "native_audio_get_fft",
  "native_audio_list_devices",
  "native_audio_load_and_play",
  "native_audio_preload_next",
  "native_audio_play",
  "native_audio_pause",
  "native_audio_stop",
  "native_audio_seek",
  "native_audio_set_volume",
  "native_audio_set_muted",
  "native_audio_set_speed",
  "native_audio_set_eq",
  "native_audio_set_replay_gain",
  "native_audio_set_karaoke",
  "native_audio_set_transition",
  "native_audio_set_bit_perfect",
  "native_audio_set_exclusive_mode",
  "native_audio_set_output_device",
  "desktop_get_prefs",
  "desktop_set_close_to_tray",
  "desktop_mpris_state",
  "desktop_set_mini_player",
  "desktop_update_global_shortcuts",
  "desktop_show_notification",
  "floating_lyric_set_open",
  "floating_lyric_set_click_through",
  "floating_lyric_push_frame",
]);

function safeInvoke(cmd, args = {}) {
  if (!ALLOWED_COMMANDS.has(cmd)) {
    return Promise.reject(new Error(`Blocked IPC command: ${cmd}`));
  }
  return ipcRenderer.invoke(cmd, args);
}

// Legacy Tauri-compatible invoke shim
contextBridge.exposeInMainWorld("__TAURI_INTERNALS__", {
  invoke: safeInvoke,
});

contextBridge.exposeInMainWorld("__EMIFY_ELECTRON__", true);

// Unified typed native bridge (shared contract across Electron Desktop & Tauri Desktop/Mobile)
contextBridge.exposeInMainWorld("__GAMIFY_NATIVE__", {
  platform: "electron",
  isDesktop: true,
  deviceInfo: {
    hostname: deviceInfo.hostname,
    osPlatform: deviceInfo.osPlatform,
  },
  window: {
    minimize: () => safeInvoke("window_minimize"),
    toggleMaximize: () => safeInvoke("window_toggle_maximize"),
    close: () => safeInvoke("window_close"),
    startDragging: () => safeInvoke("window_start_dragging"),
    setTitle: (title) => safeInvoke("window_set_title", { title }),
  },
  discordRpc: {
    update: (payload) => safeInvoke("discord_rpc_update", { payload }),
    clear: () => safeInvoke("discord_rpc_clear"),
    status: () => safeInvoke("discord_rpc_status"),
  },
  offlineFs: {
    available: true,
    saveTrack: (trackId, bytes, mimeType) =>
      safeInvoke("offline_fs_save", { trackId, bytes: Array.from(bytes), mimeType }),
    readTrackUrl: (trackId) => safeInvoke("offline_fs_read_url", { trackId }),
    deleteTrack: (trackId) => safeInvoke("offline_fs_delete", { trackId }),
    listTrackIds: () => safeInvoke("offline_fs_list"),
    getUsageBytes: () => safeInvoke("offline_fs_usage"),
  },
  companionSidecar: {
    available: true,
    start: (opts) => safeInvoke("companion_sidecar_start", opts || {}),
    stop: () => safeInvoke("companion_sidecar_stop"),
    status: () => safeInvoke("companion_sidecar_status"),
    logs: () => safeInvoke("companion_sidecar_logs"),
    pickMusicDir: () => safeInvoke("companion_sidecar_pick_music_dir"),
    pickUpdatesDir: () => safeInvoke("companion_sidecar_pick_updates_dir"),
  },
  localUpdater: {
    available: true,
    downloadAndInstall: (opts) => safeInvoke("local_update_download_and_install", opts || {}),
  },
  castDiscovery: {
    available: true,
    scanLan: () => safeInvoke("cast_scan_lan"),
  },
  localFolders: {
    available: true,
    list: () => safeInvoke("local_folders_list"),
    pickAndLink: () => safeInvoke("local_folders_pick_and_link"),
    unlink: (folder) => safeInvoke("local_folders_unlink", { folder }),
    onChanged: (cb) => {
      const listener = (_evt, payload) => {
        if (typeof cb === "function") cb(payload);
      };
      ipcRenderer.on("emify-local-folders-changed", listener);
      return () => {
        ipcRenderer.removeListener("emify-local-folders-changed", listener);
      };
    },
  },
  audioEngine: {
    available: true,
    getState: () => safeInvoke("native_audio_state"),
    getFft: () => safeInvoke("native_audio_get_fft"),
    listOutputDevices: () => safeInvoke("native_audio_list_devices"),
    loadAndPlay: (request) => safeInvoke("native_audio_load_and_play", { request }),
    preloadNext: (request) => safeInvoke("native_audio_preload_next", { request }),
    play: () => safeInvoke("native_audio_play"),
    pause: () => safeInvoke("native_audio_pause"),
    stop: () => safeInvoke("native_audio_stop"),
    seek: (positionSecs) => safeInvoke("native_audio_seek", { positionSecs }),
    setVolume: (volume) => safeInvoke("native_audio_set_volume", { volume }),
    setMuted: (muted) => safeInvoke("native_audio_set_muted", { muted }),
    setSpeed: (speed) => safeInvoke("native_audio_set_speed", { speed }),
    setEq: (config) => safeInvoke("native_audio_set_eq", { config }),
    setReplayGainMode: (mode) => safeInvoke("native_audio_set_replay_gain", { mode }),
    setKaraoke: (config) => safeInvoke("native_audio_set_karaoke", { config }),
    setTransition: (config) => safeInvoke("native_audio_set_transition", { config }),
    setBitPerfect: (enabled) => safeInvoke("native_audio_set_bit_perfect", { enabled }),
    setExclusiveMode: (enabled) => safeInvoke("native_audio_set_exclusive_mode", { enabled }),
    setOutputDevice: (deviceId) => safeInvoke("native_audio_set_output_device", { deviceId }),
    onEvent: (cb) => {
      const listener = (_evt, payload) => {
        if (typeof cb === "function") cb(payload);
      };
      ipcRenderer.on("emify-audio-event", listener);
      return () => {
        ipcRenderer.removeListener("emify-audio-event", listener);
      };
    },
  },
  desktop: {
    getPrefs: () => safeInvoke("desktop_get_prefs"),
    setCloseToTray: (enabled) => safeInvoke("desktop_set_close_to_tray", { enabled }),
    updateMprisState: (state) => safeInvoke("desktop_mpris_state", state),
    setMiniPlayerMode: (enabled, opts) =>
      safeInvoke("desktop_set_mini_player", {
        enabled: Boolean(enabled),
        alwaysOnTop: opts?.alwaysOnTop,
      }),
    updateGlobalShortcuts: (bindings) =>
      safeInvoke("desktop_update_global_shortcuts", { bindings: bindings || {} }),
    showOsNotification: (title, body) =>
      safeInvoke("desktop_show_notification", { title, body }),
    setFloatingLyricOpen: (open, opts) =>
      safeInvoke("floating_lyric_set_open", {
        open: Boolean(open),
        clickThrough: opts?.clickThrough,
      }),
    setFloatingLyricClickThrough: (clickThrough) =>
      safeInvoke("floating_lyric_set_click_through", {
        clickThrough: Boolean(clickThrough),
      }),
    pushFloatingLyricFrame: (frame) => safeInvoke("floating_lyric_push_frame", { frame }),
    onMediaCommand: (cb) => {
      const listener = (_evt, payload) => {
        if (typeof cb === "function") cb(payload);
      };
      ipcRenderer.on("emify-media-command", listener);
      return () => {
        ipcRenderer.removeListener("emify-media-command", listener);
      };
    },
  },
  setMiniPlayerMode: (enabled, opts) =>
    safeInvoke("desktop_set_mini_player", {
      enabled: Boolean(enabled),
      alwaysOnTop: opts?.alwaysOnTop,
    }),
  updateGlobalShortcuts: (bindings) =>
    safeInvoke("desktop_update_global_shortcuts", { bindings: bindings || {} }),
  setFloatingLyricOpen: (open, opts) =>
    safeInvoke("floating_lyric_set_open", {
      open: Boolean(open),
      clickThrough: opts?.clickThrough,
    }),
  setFloatingLyricClickThrough: (clickThrough) =>
    safeInvoke("floating_lyric_set_click_through", {
      clickThrough: Boolean(clickThrough),
    }),
  pushFloatingLyricFrame: (frame) => safeInvoke("floating_lyric_push_frame", { frame }),
  showOsNotification: (title, body) =>
    safeInvoke("desktop_show_notification", { title, body }),
});
