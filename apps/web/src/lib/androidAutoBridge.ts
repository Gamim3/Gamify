import type { RepeatMode, StreamFormat, StreamingQuality, Track } from "../types/music";

interface TauriInternals {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

export interface DirectAndroidAutoBridge {
  dispatchCommand?: (commandJson: string) => boolean | Promise<boolean>;
  getLatestState?: () => string | null | Promise<string | null>;
}

function getTauriInvoke(): TauriInternals["invoke"] | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as { __TAURI_INTERNALS__?: TauriInternals };
  return typeof win.__TAURI_INTERNALS__?.invoke === "function"
    ? win.__TAURI_INTERNALS__.invoke
    : null;
}

function getDirectAutoBridge(): DirectAndroidAutoBridge | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    GamifyAutoBridge?: DirectAndroidAutoBridge;
    __GAMIFY_AUTO_BRIDGE__?: DirectAndroidAutoBridge;
  };
  return win.GamifyAutoBridge ?? win.__GAMIFY_AUTO_BRIDGE__ ?? null;
}

export function isDirectAutoBridgeAvailable(): boolean {
  const bridge = getDirectAutoBridge();
  return typeof bridge?.dispatchCommand === "function";
}

export function isAndroidTauriRuntime(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Android/i.test(navigator.userAgent) && (getTauriInvoke() !== null || isDirectAutoBridgeAvailable());
}

export interface AndroidAutoPlayerState {
  trackId: string;
  title: string;
  artist: string;
  album: string;
  coverUrl: string;
  isPlaying: boolean;
  positionSec: number;
  durationSec: number;
  queueIndex: number;
  queueSize: number;
  shuffle: boolean;
  repeatMode: RepeatMode;
  isStarred: boolean;
  queueTrackIds: string[];
  errorMessage?: string;
  updatedAtMs: number;
}

export interface AndroidAutoConfigPayload {
  navidromeUrl: string;
  username: string;
  password: string;
  streamingQuality?: StreamingQuality;
  streamFormat?: StreamFormat;
  infiniteQueue?: boolean;
  scrobbleEnabled?: boolean;
  crossfadeSec?: number;
}

export interface AndroidAutoMixConfig {
  crossfadeSec: number;
  infiniteQueue?: boolean;
  smartSkipEnabled?: boolean;
  dynamicSkipDurationSec?: number;
  queueClickMixEnabled?: boolean;
  multiSkipMixEnabled?: boolean;
}

export function computeAndroidCrossfadeSec(
  transitionMode: string,
  autoMixDurationSec: number
): number {
  if (transitionMode === "off" || transitionMode === "gapless") return 0;
  if (transitionMode === "smart_crossfade") return 4.5;
  return Number.isFinite(autoMixDurationSec)
    ? Math.max(2, Math.min(30, autoMixDurationSec))
    : 8;
}

let cmdSeq = Date.now();

async function sendAutoCommand(payload: Record<string, unknown>): Promise<void> {
  const directBridge = getDirectAutoBridge();
  const invoke = getTauriInvoke();
  if (!directBridge?.dispatchCommand && !invoke) return;

  cmdSeq = Math.max(cmdSeq + 1, Date.now());
  const commandJson = JSON.stringify({ seq: cmdSeq, ...payload });

  if (typeof directBridge?.dispatchCommand === "function") {
    try {
      const deliveredDirect = await directBridge.dispatchCommand(commandJson);
      if (deliveredDirect) return;
    } catch {
      // Clean fallback to durable FIFO queue via Tauri command
    }
  }

  if (!invoke) return;
  await invoke("auto_player_command", {
    commandJson,
  }).catch(() => {});
}

export function qualityToMaxBitRate(quality?: StreamingQuality): number {
  if (!quality || quality === "original") return 0;
  const parsed = Number(quality);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export async function saveAutoConfig(config: AndroidAutoConfigPayload): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  const args: Record<string, unknown> = {
    navidromeUrl: config.navidromeUrl,
    username: config.username,
    password: config.password,
    maxBitRate: qualityToMaxBitRate(config.streamingQuality),
    streamFormat: config.streamFormat && config.streamFormat !== "raw" ? config.streamFormat : "",
    infiniteQueue: config.infiniteQueue ?? true,
    scrobbleEnabled: config.scrobbleEnabled ?? true,
  };
  if (typeof config.crossfadeSec === "number" && Number.isFinite(config.crossfadeSec)) {
    args.crossfadeSec = Math.max(0, Math.min(30, config.crossfadeSec));
  }
  await invoke("save_auto_credentials", args).catch(() => {});
}

export async function clearAutoSession(): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  if (isAndroidTauriRuntime()) {
    await sendAutoCommand({ action: "clear_session" });
  }
  await invoke("clear_auto_credentials").catch(() => {});
}

function buildAutoQueuePayload(
  action: "play_queue" | "sync_queue",
  queue: Track[],
  startIndex: number,
  options?: {
    positionSec?: number;
    shuffle?: boolean;
    repeatMode?: RepeatMode;
    onlyIfIdle?: boolean;
  }
): Record<string, unknown> {
  const clampedStart = Math.max(0, Math.min(queue.length - 1, startIndex));
  const sliceStart = Math.max(0, clampedStart - 5);
  const sliceEnd = Math.min(queue.length, clampedStart + 35);
  const windowTracks = queue.slice(sliceStart, sliceEnd);
  const adjustedStart = clampedStart - sliceStart;

  const payload: Record<string, unknown> = {
    action,
    startIndex: adjustedStart,
    tracks: windowTracks.map((t) => ({
      id: t.id,
      title: t.title,
      artist: t.artist,
      album: t.album,
      durationSecs: t.durationSecs || 0,
      starred: Boolean(t.starred),
      streamUrl: t.streamUrl || "",
      coverUrl: t.coverArtUrl || "",
    })),
  };
  if (typeof options?.positionSec === "number" && Number.isFinite(options.positionSec) && options.positionSec > 0) {
    payload.positionMs = Math.round(options.positionSec * 1000);
  }
  if (typeof options?.shuffle === "boolean") {
    payload.shuffle = options.shuffle;
  }
  if (options?.repeatMode) {
    payload.repeatMode = options.repeatMode;
  }
  if (options?.onlyIfIdle) {
    payload.onlyIfIdle = true;
  }
  return payload;
}

export function sendAutoPlayQueue(
  queue: Track[],
  startIndex: number,
  options?: { positionSec?: number; shuffle?: boolean; repeatMode?: RepeatMode }
): void {
  if (!isAndroidTauriRuntime() || queue.length === 0) return;
  void sendAutoCommand(buildAutoQueuePayload("play_queue", queue, startIndex, options));
}

export function sendAutoSyncQueue(
  queue: Track[],
  startIndex: number,
  options?: {
    positionSec?: number;
    shuffle?: boolean;
    repeatMode?: RepeatMode;
    onlyIfIdle?: boolean;
  }
): void {
  if (!isAndroidTauriRuntime() || queue.length === 0) return;
  void sendAutoCommand(buildAutoQueuePayload("sync_queue", queue, startIndex, options));
}

export function sendAutoTransport(
  action: "play" | "pause" | "next" | "prev" | "instant_skip",
  options?: { instant?: boolean }
): void {
  if (!isAndroidTauriRuntime()) return;
  const payload: Record<string, unknown> = { action };
  if (typeof options?.instant === "boolean") {
    payload.instant = options.instant;
  }
  void sendAutoCommand(payload);
}

export function sendAutoSeek(positionSec: number): void {
  if (!isAndroidTauriRuntime()) return;
  void sendAutoCommand({
    action: "seek",
    positionMs: Math.max(0, Math.round(positionSec * 1000)),
  });
}

export function sendAutoDsp(eq: {
  enabled: boolean;
  preampDb: number;
  bands: number[];
  playbackSpeed: number;
  replayGain?: string;
  replayGainDb?: number;
  replayGainPeak?: number;
}): void {
  if (!isAndroidTauriRuntime()) return;
  void sendAutoCommand({
    action: "set_dsp",
    enabled: Boolean(eq.enabled),
    preampDb: Number.isFinite(eq.preampDb) ? eq.preampDb : 0,
    bands: Array.isArray(eq.bands) ? eq.bands : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    playbackSpeed: Number.isFinite(eq.playbackSpeed) ? eq.playbackSpeed : 1.0,
    replayGain: eq.replayGain ?? "off",
    replayGainDb: Number.isFinite(eq.replayGainDb) ? eq.replayGainDb : 0,
    replayGainPeak: Number.isFinite(eq.replayGainPeak) ? eq.replayGainPeak : 0,
  });
}

export function enqueueAndroidOfflineSync(
  tracks: Array<{
    id: string;
    url: string;
    title: string;
    artist: string;
    album: string;
    durationSecs: number;
    suffix?: string;
  }>,
  wifiOnly = true,
  origin: "manual" | "precache" = "manual",
  maxQuotaBytes = 0
): void {
  if (!isAndroidTauriRuntime() || tracks.length === 0) return;
  void sendAutoCommand({
    action: "enqueue_offline_sync",
    wifiOnly,
    origin,
    maxQuotaBytes,
    tracks: tracks.slice(0, 200),
  });
}

export function sendAutoShuffle(enabled: boolean): void {
  if (!isAndroidTauriRuntime()) return;
  void sendAutoCommand({ action: "shuffle", enabled });
}

export function sendAutoRepeat(mode: RepeatMode): void {
  if (!isAndroidTauriRuntime()) return;
  void sendAutoCommand({ action: "repeat", mode });
}

export function sendAutoFavorite(trackId: string, starred: boolean): void {
  if (!isAndroidTauriRuntime() || !trackId) return;
  void sendAutoCommand({ action: "toggle_favorite", trackId, starred });
}

export function sendAutoSyncStarred(trackIds: string[]): void {
  if (!isAndroidTauriRuntime()) return;
  void sendAutoCommand({ action: "sync_starred", trackIds: trackIds.slice(0, 500) });
}

export function sendAutoQueueJump(index: number): void {
  if (!isAndroidTauriRuntime() || index < 0) return;
  void sendAutoCommand({ action: "queue_jump", index });
}

export function sendAutoStartRadio(): void {
  if (!isAndroidTauriRuntime()) return;
  void sendAutoCommand({ action: "start_radio" });
}

export function sendAutoMixConfig(config: AndroidAutoMixConfig): void {
  if (!isAndroidTauriRuntime()) return;
  const crossfadeSec = Number.isFinite(config.crossfadeSec)
    ? Math.max(0, Math.min(30, config.crossfadeSec))
    : 0;
  const payload: Record<string, unknown> = {
    action: "set_automix",
    crossfadeSec,
  };
  if (typeof config.infiniteQueue === "boolean") {
    payload.infiniteQueue = config.infiniteQueue;
  }
  if (typeof config.smartSkipEnabled === "boolean") {
    payload.smartSkipEnabled = config.smartSkipEnabled;
  }
  if (
    typeof config.dynamicSkipDurationSec === "number" &&
    Number.isFinite(config.dynamicSkipDurationSec)
  ) {
    payload.dynamicSkipDurationSec = Math.max(0.5, Math.min(10, config.dynamicSkipDurationSec));
  }
  if (typeof config.queueClickMixEnabled === "boolean") {
    payload.queueClickMixEnabled = config.queueClickMixEnabled;
  }
  if (typeof config.multiSkipMixEnabled === "boolean") {
    payload.multiSkipMixEnabled = config.multiSkipMixEnabled;
  }
  void sendAutoCommand(payload);
}

function normalizeRepeatMode(raw: unknown): RepeatMode {
  if (raw === "one" || raw === "all" || raw === "off") return raw;
  return "off";
}

function parseAndroidAutoState(raw: string | null | undefined): AndroidAutoPlayerState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AndroidAutoPlayerState>;
    if (!parsed.trackId) return null;
    return {
      trackId: parsed.trackId,
      title: parsed.title || "Unknown Track",
      artist: parsed.artist || "Unknown Artist",
      album: parsed.album || "",
      coverUrl: parsed.coverUrl || "",
      isPlaying: Boolean(parsed.isPlaying),
      positionSec: typeof parsed.positionSec === "number" ? parsed.positionSec : 0,
      durationSec: typeof parsed.durationSec === "number" ? parsed.durationSec : 0,
      queueIndex: typeof parsed.queueIndex === "number" ? parsed.queueIndex : 0,
      queueSize: typeof parsed.queueSize === "number" ? parsed.queueSize : 0,
      shuffle: Boolean(parsed.shuffle),
      repeatMode: normalizeRepeatMode(parsed.repeatMode),
      isStarred: Boolean(parsed.isStarred),
      queueTrackIds: Array.isArray(parsed.queueTrackIds)
        ? parsed.queueTrackIds.filter((id): id is string => typeof id === "string")
        : [],
      errorMessage: typeof parsed.errorMessage === "string" ? parsed.errorMessage : undefined,
      updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : 0,
    };
  } catch {
    return null;
  }
}

export async function fetchAndroidAutoState(): Promise<AndroidAutoPlayerState | null> {
  if (!isAndroidTauriRuntime()) return null;

  const directBridge = getDirectAutoBridge();
  if (typeof directBridge?.getLatestState === "function") {
    try {
      const directRaw = await directBridge.getLatestState();
      const parsed = parseAndroidAutoState(directRaw);
      if (parsed) return parsed;
    } catch {
      // fall through to Tauri state read
    }
  }

  const invoke = getTauriInvoke();
  if (!invoke) return null;
  try {
    const raw = await invoke<string | null>("auto_player_state");
    return parseAndroidAutoState(raw);
  } catch {
    return null;
  }
}
