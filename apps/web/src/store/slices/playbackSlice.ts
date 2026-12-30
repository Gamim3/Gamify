import {
  isAndroidTauriRuntime,
  sendAutoPlayQueue,
  sendAutoRepeat,
  sendAutoSeek,
  sendAutoShuffle,
  sendAutoSyncQueue,
  sendAutoTransport,
} from "../../lib/androidAutoBridge";
import { IS_GAMIFY_LITE } from "../../lib/appFlavor";
import { audioEngine, EQ_PRESETS, type AutoMixTelemetry } from "../../lib/audioEngine";
import {
  hydrateGamifaiCacheFromIdb,
  isGamifyMixPlusEnabled,
  prefetchGamifaiProfiles,
  setGamifyMixPlusEnabledStorage,
} from "../../lib/gamifaiClient";
import { normalizeWebAudioBiquadType } from "../../lib/parametricEq";
import {
  getLocalPlaylistById,
  getLocalPlaylistsAccountKey,
  getPlaylistTransitionPref,
  peekPlaylistPlaybackQueue,
  registerPlaylistPlaybackQueue,
  resolveEffectiveTransitionMode,
} from "../../lib/localPlaylists";
import { stripCredentialParams } from "../../lib/catalogCache";
import { DEMO_TRACKS } from "../../lib/demoData";
import {
  computeFallbackIntervalBreaks,
  fetchTrackBreaks,
  findNextBreakSec,
  findPrevBreakSec,
  formatBreakTimestamp,
  getCachedTrackBreaks,
  loadLongListenSkipEnabled,
  LONG_LISTEN_MIN_DURATION_SEC,
} from "../../lib/longListenBreaks";
import { fetchLyricsFromLrcLib } from "../../lib/lrclibClient";
import { fetchLyricsFromLyricsPlus } from "../../lib/lyricsPlusClient";
import { isPlaylistExcludedFromFlow, recordPlayEvent } from "../../lib/playHistory";
import { gamifyPluginRegistry } from "../../lib/pluginRegistry";
import {
  buildInstantRadioQueue,
  generateMultiStopSonicAdventure,
  generateTunableRadio,
  type RadioTuning,
  type TunableRadioFlowOptions,
} from "../../lib/radioEngine";
import {
  AUTO_QUEUE_FROZEN_BUFFER,
  buildSmartQueueBatch,
  cacheSonicMatches,
  getCachedSonicMatches,
  getSessionFeedbackState,
  isDontRecommendArtist,
  isDontRecommendTrack,
  mergeSonicMatches,
  optimizeQueueOrder,
  recordManualPlayRedemption,
  recordSessionTrackPlayed,
  recordTrackPlayOutcome,
  rerankAutoQueueTail,
  resetSessionFeedback,
  syncDontRecommendWithCompanion,
  type SmartQueueMode,
} from "../../lib/smartQueueEngine";
import {
  buildFlowQueueBatch,
  buildServerNativeBatch,
  buildSmartShuffleOrder,
  computeAlbumCentroid,
  consumeFlowGeneratedQueue,
  getFlowSeedContext,
  getFlowSessionRolloutSeedHex,
  getFlowSessionSeed,
  loadQueueEngineMode,
  quickSteerAndRerankFlowTail,
  recordRecentRadioBatch,
  rerankFlowQueueTail,
  rerankSmartShuffleOrder,
  resetFlowLenses,
  rotateFlowSessionRolloutSeed,
  samplePlaylistAnchors,
  setFlowSeedContext,
  setFlowSessionSeed,
  type ShuffleMode,
} from "../../lib/smartQueueFlowEngine";

export type { ShuffleMode };
import { resolveTrackStreamUrl } from "../../lib/subsonic";
import type {
  ArtistSummary,
  EqSettings,
  LyricLine,
  MyxerPreviewBadge,
  MyxerStylePreset,
  MyxerTuning,
  ParametricEqBand,
  RepeatMode,
  SavedQueueSnapshot,
  Track,
  TransitionMode,
  VocalPreset,
} from "../../types/music";
import { companionAuthHeaders, getActiveSubsonicClient } from "../clientContext";
import type { EmifySliceCreator, EmifyStore } from "../types";
import { notify } from "../useToastStore";

export const EQ_STORAGE_KEY = "emify_eq_settings_v1";
export const SAVED_QUEUES_KEY = "emify_saved_queues_v1";
export const VOLUME_STORAGE_KEY = "emify_volume_v1";
export const ACTIVE_QUEUE_STORAGE_KEY = "emify_active_queue_v1";
export const INFINITE_QUEUE_STORAGE_KEY = "gamify_infinite_queue_v1";

export function loadSavedInfiniteQueue(): boolean {
  if (typeof localStorage === "undefined") return true;
  try {
    const raw = localStorage.getItem(INFINITE_QUEUE_STORAGE_KEY);
    if (raw === null) return true;
    return raw !== "0" && raw !== "false";
  } catch {
    return true;
  }
}

function persistInfiniteQueue(enabled: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(INFINITE_QUEUE_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}

const TRANSITION_MODE_STORAGE_KEY = "gamify_transition_mode_v1";
const DEFAULT_TRANSITION_MODE: TransitionMode = IS_GAMIFY_LITE ? "auto_mix" : "myxer";

export function loadTransitionMode(): TransitionMode {
  if (typeof localStorage === "undefined") return DEFAULT_TRANSITION_MODE;
  try {
    const raw = localStorage.getItem(TRANSITION_MODE_STORAGE_KEY);
    if (
      raw === "off" ||
      raw === "gapless" ||
      raw === "smart_crossfade" ||
      raw === "auto_mix" ||
      (!IS_GAMIFY_LITE && raw === "myxer")
    ) {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_TRANSITION_MODE;
}

function persistTransitionMode(mode: TransitionMode): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(TRANSITION_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage errors
  }
}

function buildInfiniteQueueBatch(
  seed: Track | null,
  catalog: Track[],
  existingQueue: Track[],
  relatedTracks: Track[],
  count = 12,
  mode: SmartQueueMode = "balanced",
  artists?: ArtistSummary[]
): Track[] {
  const engineMode = loadQueueEngineMode();
  if (engineMode === "server_native") {
    return buildServerNativeBatch(seed, catalog, existingQueue, relatedTracks, count);
  }
  if (engineMode === "gamify_flow") {
    return buildFlowQueueBatch(seed, catalog, existingQueue, relatedTracks, mode, count, {
      artists,
    });
  }
  return buildSmartQueueBatch(seed, catalog, existingQueue, relatedTracks, mode, count);
}

const MAX_PERSISTED_QUEUE_LENGTH = 250;

export interface PersistedActiveQueue {
  serverScope: string;
  queue: Track[];
  queueIndex: number;
  currentTrackId: string | null;
  currentTime: number;
  shuffle: boolean;
  shuffleMode?: ShuffleMode;
  repeatMode: RepeatMode;
  updatedAt: number;
}

export function buildQueueServerScope(navidromeUrl: string, username: string): string {
  return `${navidromeUrl.trim().replace(/\/+$/, "")}::${username.trim().toLowerCase()}`;
}

export function loadSavedVolume(): number {
  if (typeof localStorage === "undefined") return 0.82;
  try {
    const raw = localStorage.getItem(VOLUME_STORAGE_KEY);
    if (raw === null) return 0.82;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
      return parsed;
    }
  } catch {
    // ignore storage errors
  }
  return 0.82;
}

export function persistVolume(vol: number): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(VOLUME_STORAGE_KEY, String(Math.max(0, Math.min(1, vol))));
  } catch {
    // ignore storage errors
  }
}

let volumePersistTimer: number | null = null;
function schedulePersistVolume(vol: number): void {
  if (typeof window === "undefined") {
    persistVolume(vol);
    return;
  }
  if (volumePersistTimer !== null) {
    window.clearTimeout(volumePersistTimer);
  }
  volumePersistTimer = window.setTimeout(() => {
    volumePersistTimer = null;
    persistVolume(vol);
  }, 180);
}

export function persistActiveQueueState(state: EmifyStore): void {
  if (typeof localStorage === "undefined") return;
  if (state.sessionStatus !== "authenticated" || state.serverConfig.demoMode) return;
  const scope = buildQueueServerScope(
    state.serverConfig.navidromeUrl,
    state.serverConfig.username
  );
  if (!scope || scope === "::") return;

  try {
    if (state.queue.length === 0) {
      localStorage.removeItem(ACTIVE_QUEUE_STORAGE_KEY);
      return;
    }

    // Window around queueIndex if queue exceeds MAX_PERSISTED_QUEUE_LENGTH
    let sliceStart = 0;
    let sliceEnd = state.queue.length;
    if (state.queue.length > MAX_PERSISTED_QUEUE_LENGTH) {
      const half = Math.floor(MAX_PERSISTED_QUEUE_LENGTH / 2);
      sliceStart = Math.max(0, state.queueIndex - half);
      sliceEnd = Math.min(state.queue.length, sliceStart + MAX_PERSISTED_QUEUE_LENGTH);
      sliceStart = Math.max(0, sliceEnd - MAX_PERSISTED_QUEUE_LENGTH);
    }

    const compactQueue: Track[] = state.queue.slice(sliceStart, sliceEnd).map((t) => ({
      ...t,
      streamUrl: stripCredentialParams(t.streamUrl),
      coverArtUrl: stripCredentialParams(t.coverArtUrl),
      syncedLyrics: undefined,
      plainLyrics: undefined,
    }));

    const adjustedIndex = Math.max(
      0,
      Math.min(compactQueue.length - 1, state.queueIndex - sliceStart)
    );

    const payload: PersistedActiveQueue = {
      serverScope: scope,
      queue: compactQueue,
      queueIndex: adjustedIndex,
      currentTrackId: state.currentTrack?.id ?? compactQueue[adjustedIndex]?.id ?? null,
      currentTime:
        Number.isFinite(state.currentTime) && state.currentTime >= 0 ? state.currentTime : 0,
      shuffle: Boolean(state.shuffle),
      shuffleMode: state.shuffleMode,
      repeatMode: state.repeatMode,
      updatedAt: Date.now(),
    };

    localStorage.setItem(ACTIVE_QUEUE_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // ignore quota / storage errors
  }
}

export function loadPersistedActiveQueue(
  navidromeUrl: string,
  username: string
): PersistedActiveQueue | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(ACTIVE_QUEUE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedActiveQueue>;
    const expectedScope = buildQueueServerScope(navidromeUrl, username);
    if (parsed.serverScope !== expectedScope) return null;
    if (!Array.isArray(parsed.queue) || parsed.queue.length === 0) return null;

    const validQueue = parsed.queue.filter(
      (t): t is Track => Boolean(t && typeof t.id === "string" && typeof t.title === "string")
    );
    if (validQueue.length === 0) return null;

    const queueIndex =
      typeof parsed.queueIndex === "number" && Number.isFinite(parsed.queueIndex)
        ? Math.max(0, Math.min(validQueue.length - 1, Math.floor(parsed.queueIndex)))
        : 0;
    const repeatMode: RepeatMode =
      parsed.repeatMode === "all" || parsed.repeatMode === "one" ? parsed.repeatMode : "off";

    return {
      serverScope: expectedScope,
      queue: validQueue,
      queueIndex,
      currentTrackId: typeof parsed.currentTrackId === "string" ? parsed.currentTrackId : null,
      currentTime:
        typeof parsed.currentTime === "number" && Number.isFinite(parsed.currentTime) && parsed.currentTime >= 0
          ? parsed.currentTime
          : 0,
      shuffle: Boolean(parsed.shuffle),
      shuffleMode:
        parsed.shuffleMode === "smart" || parsed.shuffleMode === "random" || parsed.shuffleMode === "off"
          ? parsed.shuffleMode
          : parsed.shuffle
            ? "random"
            : "off",
      repeatMode,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

let sleepTimeoutId: number | null = null;
let lastLongListenNextClickMs = 0;

function resolveLongListenCompanionBase(s: EmifyStore): string {
  const raw = (s.serverConfig.companionUrl || "").trim();
  if (!raw || raw === "same-origin") {
    if (s.gciToolsetEnabled) return "http://127.0.0.1:4534";
    return typeof window !== "undefined" ? window.location.origin : "";
  }
  return raw.replace(/\/+$/, "");
}

function syncRepeatModeToEngine(mode: RepeatMode): void {
  (audioEngine as { setRepeatMode?: (m: RepeatMode) => void }).setRepeatMode?.(mode);
}

export function maybeSubmitScrobble(
  getState: () => EmifyStore,
  setState: (partial: Partial<EmifyStore>) => void,
  currentTimeSec: number,
  durationSec: number
): void {
  const s = getState();
  if (
    !s.scrobbleEnabled ||
    s.sessionStatus !== "authenticated" ||
    s.serverConfig.demoMode ||
    !s.currentTrack ||
    s.currentTrack.source === "local_private"
  ) {
    return;
  }
  if (s.scrobbledPlaySessionId === s.playSessionId) return;

  const effectiveDur = durationSec > 0 ? durationSec : s.currentTrack.durationSecs;
  if (!Number.isFinite(effectiveDur) || effectiveDur < 5) return;

  const threshold = Math.min(240, effectiveDur * 0.5);
  if (currentTimeSec >= threshold) {
    setState({ scrobbledPlaySessionId: s.playSessionId });
    const client = getActiveSubsonicClient();
    if (client) {
      void client.scrobble(s.currentTrack.id, true, Date.now()).catch(() => {});
    }
  }
}

export function loadSavedEq(): EqSettings {
  const defaults: EqSettings = {
    enabled: false,
    preset: "Flat",
    preampDb: 0,
    bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    replayGain: "track",
    playbackSpeed: 1.0,
    mode: "graphic",
    crossfeed: 0,
    stereoBalance: 0,
    monoDownmix: false,
  };
  if (typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(EQ_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<EqSettings>;
        const preampDb =
          typeof parsed.preampDb === "number" && Number.isFinite(parsed.preampDb)
            ? Math.max(-24, Math.min(24, parsed.preampDb))
            : defaults.preampDb;
        const playbackSpeed =
          typeof parsed.playbackSpeed === "number" &&
          Number.isFinite(parsed.playbackSpeed) &&
          parsed.playbackSpeed > 0
            ? Math.max(0.5, Math.min(2, parsed.playbackSpeed))
            : defaults.playbackSpeed;
        const bands =
          Array.isArray(parsed.bands) && parsed.bands.length === 10
            ? parsed.bands.map((b) =>
                typeof b === "number" && Number.isFinite(b) ? Math.max(-12, Math.min(12, b)) : 0
              )
            : defaults.bands;
        const replayGain =
          parsed.replayGain === "off" ||
          parsed.replayGain === "track" ||
          parsed.replayGain === "album"
            ? parsed.replayGain
            : defaults.replayGain;
        const mode: "graphic" | "parametric" =
          parsed.mode === "parametric" || parsed.mode === "graphic"
            ? parsed.mode
            : "graphic";
        const parametricBands: ParametricEqBand[] | undefined = Array.isArray(parsed.parametricBands)
          ? (parsed.parametricBands as unknown[])
              .slice(0, 10)
              .filter((b): b is Partial<ParametricEqBand> => Boolean(b && typeof b === "object"))
              .map((b, idx) => ({
                id: typeof b.id === "string" && b.id.trim().length > 0 ? b.id : `band-${idx + 1}`,
                enabled: typeof b.enabled === "boolean" ? b.enabled : true,
                type:
                  typeof b.type === "string" ? normalizeWebAudioBiquadType(b.type) : "peaking",
                frequency:
                  typeof b.frequency === "number" && Number.isFinite(b.frequency)
                    ? Math.max(20, Math.min(20000, b.frequency))
                    : 1000,
                gainDb:
                  typeof b.gainDb === "number" && Number.isFinite(b.gainDb)
                    ? Math.max(-24, Math.min(24, b.gainDb))
                    : 0,
                q:
                  typeof b.q === "number" && Number.isFinite(b.q) && b.q > 0
                    ? Math.max(0.05, Math.min(18, b.q))
                    : 1.0,
              }))
          : undefined;
        const crossfeed =
          typeof parsed.crossfeed === "number" && Number.isFinite(parsed.crossfeed)
            ? Math.max(0, Math.min(1, parsed.crossfeed))
            : defaults.crossfeed;
        const stereoBalance =
          typeof parsed.stereoBalance === "number" && Number.isFinite(parsed.stereoBalance)
            ? Math.max(-1, Math.min(1, parsed.stereoBalance))
            : defaults.stereoBalance;
        const monoDownmix =
          typeof parsed.monoDownmix === "boolean" ? parsed.monoDownmix : defaults.monoDownmix;
        return {
          enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : defaults.enabled,
          preset: typeof parsed.preset === "string" && parsed.preset ? parsed.preset : defaults.preset,
          preampDb,
          bands,
          replayGain,
          playbackSpeed,
          mode,
          ...(parametricBands !== undefined ? { parametricBands } : {}),
          crossfeed,
          stereoBalance,
          monoDownmix,
        };
      }
    } catch {
      // ignore storage errors
    }
  }
  return defaults;
}

function loadSavedQueues(): SavedQueueSnapshot[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(SAVED_QUEUES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedQueueSnapshot[]) : [];
  } catch {
    return [];
  }
}

function persistSavedQueues(snapshots: SavedQueueSnapshot[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    const sanitized = snapshots.map((snap) => ({
      ...snap,
      tracks: (snap.tracks ?? []).map((t) => ({
        ...t,
        streamUrl: stripCredentialParams(t.streamUrl),
        coverArtUrl: stripCredentialParams(t.coverArtUrl),
        syncedLyrics: undefined,
        plainLyrics: undefined,
      })),
    }));
    localStorage.setItem(SAVED_QUEUES_KEY, JSON.stringify(sanitized));
  } catch {
    // ignore storage errors
  }
}

/**
 * Fisher-Yates shuffle returning a permutation of `[0..length-1]` with `startIdx`
 * pinned at position 0 so the currently playing track stays first and back-history
 * walks cleanly through the exact shuffled sequence.
 */
function buildShuffleOrder(length: number, startIdx: number): number[] {
  if (length <= 0) return [];
  const safeStart = Math.max(0, Math.min(length - 1, startIdx));
  const rest: number[] = [];
  for (let i = 0; i < length; i++) {
    if (i !== safeStart) rest.push(i);
  }
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return [safeStart, ...rest];
}

let activeMultiSkipPending = false;

export function isMultiSkipPending(): boolean {
  return activeMultiSkipPending;
}

export interface PlaybackSlice {
  queue: Track[];
  queueIndex: number;
  shuffleOrder: number[];
  shuffleCursor: number;
  unshuffledQueue: Track[] | null;
  savedQueues: SavedQueueSnapshot[];
  recentTrackIds: string[];
  recentTracks: Track[];
  currentTrack: Track | null;
  playSessionId: number;
  scrobbledPlaySessionId: number | null;
  lastAutoEndedPlaySessionId: number | null;
  isPlaying: boolean;
  isTransitioning: boolean;
  activeDeck: "A" | "B";
  autoMixStatus: AutoMixTelemetry | null;
  nextMyxerPreview: MyxerPreviewBadge | null;
  myxerPreset: MyxerStylePreset;
  myxerTuning: MyxerTuning;
  gamifyMixPlusEnabled: boolean;
  smartSkipTarget: {
    trackId: string;
    title: string;
    artist: string;
    coverArtUrl?: string;
    queueIndex: number;
  } | null;
  smartSkipInstantArmed: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  shuffle: boolean;
  shuffleMode: ShuffleMode;
  repeatMode: RepeatMode;
  infiniteQueue: boolean;
  transitionMode: TransitionMode;
  userTransitionMode: TransitionMode;
  eqSettings: EqSettings;
  eqModalOpen: boolean;
  sleepTimerEndsAt: number | null;
  sleepTimerMinutes: number | null;
  sleepAfterTrack: boolean;
  lastUserInteractionAt: number;
  activeFlowPlaylistId: string | null;
  activeLyrics: LyricLine[];
  activeLyricsSource: "lyricsplus" | "lrclib" | "navidrome" | "embedded" | null;
  relatedTracks: Track[];

  karaokeEnabled: boolean;
  vocalAttenuation: number;
  vocalPreset: VocalPreset;
  lyricsOffsetSec: number;

  playTrack: (
    track: Track,
    newQueue?: Track[],
    preferredIndex?: number,
    fromJamSync?: boolean,
    useDynamicMix?: boolean,
    syncStartSec?: number
  ) => void;
  startRadio: (
    seed: Track,
    tuning?: RadioTuning,
    flowOptions?: TunableRadioFlowOptions & { fallbackTracks?: Track[]; label?: string }
  ) => void;
  rerollFlowQueue: () => { count: number; seedHex: string };
  togglePlay: () => void;
  nextTrack: (fromAutoEnd?: boolean | unknown) => void;
  prevTrack: () => void;
  instantSkipNow: () => void;
  seek: (sec: number) => void;
  setVolume: (vol: number) => void;
  toggleShuffle: () => void;
  setShuffleMode: (mode: ShuffleMode) => void;
  shuffleUpcomingOnce: () => void;
  playShuffled: (tracks: Track[], mode?: Exclude<ShuffleMode, "off">) => void;
  cycleRepeatMode: () => void;
  toggleInfiniteQueue: () => void;
  ensureInfiniteQueueAhead: () => void;
  setTransitionMode: (mode: TransitionMode) => void;
  setMyxerPreset: (preset: MyxerStylePreset) => void;
  setMyxerTuning: (patch: Partial<MyxerTuning>) => void;
  setGamifyMixPlusEnabled: (enabled: boolean) => void;
  applyPlaylistTransitionOverride: (playlistId: string | null) => TransitionMode;
  quickSteerQueueTrack: (
    targetTrack: Track,
    direction: "more" | "less",
    overrideQueue?: Track[],
    overrideActiveIndex?: number
  ) => Track[];
  previewAutoMixNow: () => void;
  playNext: (track: Track) => void;
  addToQueue: (track: Track) => void;
  queueAdventureToTrack: (targetTrack: Track, intermediateCount?: number) => number;
  removeFromQueue: (index: number) => void;
  clearQueue: () => void;
  shuffleQueue: () => void;
  reorderQueue: (fromIndex: number, toIndex: number) => void;
  saveQueueSnapshot: (name: string) => SavedQueueSnapshot;
  restoreQueueSnapshot: (snapshotId: string) => void;
  deleteQueueSnapshot: (snapshotId: string) => void;
  clearCompletedQueue: () => void;
  optimizeUpcomingQueue: () => number;
  refreshUpcomingWithSmartMode: (mode: SmartQueueMode) => number;
  rerankUpcomingAutoQueue: () => number;
  resetAutoQueueSessionFeedback: () => void;
  pruneQueueByDontRecommend: (opts: { trackId?: string; artistName?: string }) => number;
  syncUpcomingNextTrack: (options?: { triggerPreCache?: boolean; syncAndroid?: boolean }) => void;

  setKaraokeEnabled: (enabled: boolean) => void;
  setVocalAttenuation: (amount: number) => void;
  setVocalPreset: (preset: VocalPreset) => void;
  setLyricsOffsetSec: (offsetSec: number) => void;

  setEqModalOpen: (open: boolean) => void;
  updateEqSettings: (patch: Partial<EqSettings>) => void;
  selectEqPreset: (presetName: string) => void;
  setSleepTimer: (mode: number | "track" | null) => void;
  touchUserInteraction: () => void;
}

const RECENT_TRACK_IDS_KEY = "emify_recent_track_ids_v1";

function loadRecentTrackIds(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(RECENT_TRACK_IDS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string").slice(0, 40) : [];
  } catch {
    return [];
  }
}

function persistRecentTrackIds(ids: string[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(RECENT_TRACK_IDS_KEY, JSON.stringify(ids.slice(0, 40)));
  } catch {
    // ignore storage errors
  }
}

export function getActiveRemoteConnectDeviceId(s: {
  wsStatus: string;
  connectIndependentMode: boolean;
  jamSession: unknown;
  localDeviceId: string;
  devices: Array<{ deviceId?: string; id?: string; isActive?: boolean; active?: boolean }>;
  remotePlaybackState: {
    activeDeviceId?: string;
    isPlaying?: boolean;
    serverTsMs?: number;
  } | null;
}): string | null {
  if (s.wsStatus !== "connected" || s.connectIndependentMode || s.jamSession) {
    return null;
  }
  const activeDev = s.devices.find((d) => d.isActive ?? d.active);
  const candidateId = activeDev
    ? (activeDev.deviceId ?? activeDev.id ?? null)
    : (s.remotePlaybackState?.activeDeviceId ?? null);
  if (!candidateId || candidateId === s.localDeviceId) {
    return null;
  }
  // Never route playback commands to an offline / ghost device no longer in the live device list
  const isOnline = s.devices.some((d) => (d.deviceId ?? d.id) === candidateId);
  if (!isOnline) {
    return null;
  }
  // If the remote device has been paused/idle for >2 minutes, let this device take over locally
  if (
    s.remotePlaybackState &&
    s.remotePlaybackState.activeDeviceId === candidateId &&
    s.remotePlaybackState.isPlaying === false &&
    typeof s.remotePlaybackState.serverTsMs === "number" &&
    Date.now() - s.remotePlaybackState.serverTsMs > 120_000
  ) {
    return null;
  }
  return candidateId;
}

export const createPlaybackSlice: EmifySliceCreator<PlaybackSlice> = (set, get) => {
  const initialEq = loadSavedEq();
  const initialVolume = loadSavedVolume();
  const emitPlaybackState = () => {
    const st = get();
    gamifyPluginRegistry.emit("playback:state", {
      isPlaying: st.isPlaying,
      currentTime: st.currentTime,
      duration: st.duration,
    });
  };
  const emitQueueUpdated = () => {
    const st = get();
    gamifyPluginRegistry.emit("queue:updated", {
      length: st.queue.length,
      activeIndex: st.queueIndex,
    });
  };
  const MULTI_SKIP_DEBOUNCE_MS = 260;
  const AUTO_QUEUE_RERANK_DEBOUNCE_MS = 400;
  let multiSkipTimer: ReturnType<typeof setTimeout> | null = null;
  let multiSkipSeq = 0;
  let autoQueueRerankTimer: ReturnType<typeof setTimeout> | null = null;
  let radioEnrichSeq = 0;
  const manualQueuedTrackIds = new Set<string>();
  const autoQueuedTrackIds = new Set<string>();
  let lastFeedbackPlaySessionId: number | null = null;
  let lastPlayHistorySessionId: number | null = null;
  let hadSeekBackInSession = false;
  let currentTrackWasManualPick = false;
  let isAutoAdvancing = false;

  const touchInteraction = () => {
    set({ lastUserInteractionAt: Date.now() });
  };

  const buildOutcomeGuardrailContext = (st: EmifyStore, nowMs = Date.now()) => {
    const sleepTimerActive =
      Boolean(st.sleepTimerEndsAt && st.sleepTimerEndsAt > nowMs) || st.sleepAfterTrack;
    const afkMinutes = Math.max(0, (nowMs - st.lastUserInteractionAt) / 60_000);
    const excludedPlaylist = isPlaylistExcludedFromFlow(st.activeFlowPlaylistId);
    const afkDampened = sleepTimerActive || afkMinutes > 45;
    return { sleepTimerActive, afkMinutes, excludedPlaylist, afkDampened };
  };

  const recordTransitionOutcome = (
    leavingTrack: Track,
    listenedSecs: number,
    durationSecs: number,
    st: EmifyStore,
    opts: { isReplay?: boolean; isAutoEnd?: boolean } = {}
  ) => {
    const nowMs = Date.now();
    const ctx = buildOutcomeGuardrailContext(st, nowMs);
    const safeListened = Math.max(0, Number.isFinite(listenedSecs) ? listenedSecs : 0);
    const safeDur = Math.max(0, Number.isFinite(durationSecs) ? durationSecs : leavingTrack.durationSecs);

    const outcomeResult = recordTrackPlayOutcome(leavingTrack, safeListened, safeDur, {
      isReplay: opts.isReplay,
      isPassiveAutoplay: opts.isAutoEnd,
      isManualPick: !opts.isAutoEnd && currentTrackWasManualPick,
      isStarred: Boolean(leavingTrack.starred),
      hadSeekBack: hadSeekBackInSession,
      sleepTimerActive: ctx.sleepTimerActive,
      afkMinutes: ctx.afkMinutes,
      excludedPlaylist: ctx.excludedPlaylist,
      nowMs,
    });

    if (
      !ctx.excludedPlaylist &&
      lastPlayHistorySessionId !== st.playSessionId &&
      (safeListened >= 2 || opts.isAutoEnd || opts.isReplay)
    ) {
      const completionPct =
        safeDur > 0 ? Math.max(0, Math.min(100, Math.round((safeListened / safeDur) * 100))) : undefined;
      recordPlayEvent(leavingTrack, nowMs, {
        listenedSecs: safeListened,
        completionPct,
        outcome: outcomeResult.outcome,
        afkDampened: ctx.afkDampened,
        isReplay: opts.isReplay,
      });
      lastPlayHistorySessionId = st.playSessionId;
    }

    return outcomeResult;
  };

  const syncEffectiveTransitionForPlaylist = (
    playlistId: string | null,
    baseGlobalMode: TransitionMode
  ): TransitionMode => {
    const pref =
      !IS_GAMIFY_LITE && playlistId ? getPlaylistTransitionPref(playlistId) : "default";
    const effective = resolveEffectiveTransitionMode(pref, baseGlobalMode);
    audioEngine.setTransitionMode(effective);
    return effective;
  };

  const inferAndSetFlowSeedContext = (
    track: Track,
    sourceQueue: Track[] | undefined,
    st: EmifyStore,
    fromShuffle = false
  ): string | null => {
    const queueList = sourceQueue && sourceQueue.length > 0 ? sourceQueue : [track];

    // 1a. Explicit playlist queue tagged via registerPlaylistPlaybackQueue (works from any view!)
    const taggedPlaylistId = peekPlaylistPlaybackQueue(sourceQueue);
    if (taggedPlaylistId) {
      const accountKey = getLocalPlaylistsAccountKey(st.serverConfig);
      const localPl = getLocalPlaylistById(accountKey, taggedPlaylistId);
      const plName =
        localPl?.name ??
        st.playlists.find((p) => p.id === taggedPlaylistId)?.name ??
        "Playlist";
      setFlowSeedContext({
        kind: "playlist",
        label: plName,
        playlistId: taggedPlaylistId,
        playlistAnchors: samplePlaylistAnchors(queueList, 5),
        seedTrackId: track.id,
      });
      return taggedPlaylistId;
    }

    // 1b. Playlist context (active playlist detail view or matching selectedPlaylistTracks)
    let isSelectedPlaylistQueue = false;
    if (st.selectedPlaylistId) {
      if (st.selectedPlaylistTracks.length > 0 && sourceQueue === st.selectedPlaylistTracks) {
        isSelectedPlaylistQueue = true;
      } else if (st.activeTab === "playlist_detail") {
        const accountKey = getLocalPlaylistsAccountKey(st.serverConfig);
        const localPl = getLocalPlaylistById(accountKey, st.selectedPlaylistId);
        const serverPl = st.playlists.find((p) => p.id === st.selectedPlaylistId);
        const knownIds = new Set<string>([
          ...st.selectedPlaylistTracks.map((t) => t.id),
          ...(localPl?.trackIds ?? []),
          ...(serverPl?.trackIds ?? []),
        ]);
        // Only match when queue overlaps the selected playlist (or playlist tracks aren't loaded in synthetic tests)
        isSelectedPlaylistQueue =
          knownIds.size === 0 || queueList.some((t) => knownIds.has(t.id));
      }
    }
    if (isSelectedPlaylistQueue && st.selectedPlaylistId) {
      const plName =
        st.playlists.find((p) => p.id === st.selectedPlaylistId)?.name ?? "Playlist";
      setFlowSeedContext({
        kind: "playlist",
        label: plName,
        playlistId: st.selectedPlaylistId,
        playlistAnchors: samplePlaylistAnchors(queueList, 5),
        seedTrackId: track.id,
      });
      return st.selectedPlaylistId;
    }

    // 2. Album context (all/most tracks share the same album, or in album detail view)
    if (queueList.length > 1) {
      const seedAlbumKey = (track.albumId || track.album || "").trim().toLowerCase();
      const sameAlbumCount = seedAlbumKey
        ? queueList.filter(
            (t) => (t.albumId || t.album || "").trim().toLowerCase() === seedAlbumKey
          ).length
        : 0;
      if (
        st.activeTab === "album_detail" ||
        (seedAlbumKey && sameAlbumCount / queueList.length >= 0.85)
      ) {
        const albumName = track.album || st.selectedAlbum?.name || "Album";
        setFlowSeedContext({
          kind: "album",
          label: albumName,
          albumId: track.albumId || st.selectedAlbum?.id,
          albumName,
          albumCentroid: computeAlbumCentroid(queueList),
          seedTrackId: track.id,
        });
        return null;
      }

      // 3. Artist context (all/most tracks share the same artist, or in artist detail view)
      const seedArtistKey = (track.artist || "").trim().toLowerCase();
      const sameArtistCount = seedArtistKey
        ? queueList.filter((t) => (t.artist || "").trim().toLowerCase() === seedArtistKey).length
        : 0;
      if (
        st.activeTab === "artist_detail" ||
        (seedArtistKey && sameArtistCount / queueList.length >= 0.85)
      ) {
        const artistName = track.artist || st.selectedArtistName || "Artist";
        setFlowSeedContext({
          kind: "artist",
          label: artistName,
          artistName,
          seedTrackId: track.id,
        });
        return null;
      }

      // 4. Shuffled / playlists tab multi-track launch -> multi-anchor playlist context
      if (fromShuffle || st.activeTab === "playlists") {
        setFlowSeedContext({
          kind: "playlist",
          label: "Playlist",
          playlistId: null,
          playlistAnchors: samplePlaylistAnchors(queueList, 5),
          seedTrackId: track.id,
        });
        return null;
      }
    }

    // 5. Default single-song seed context
    setFlowSeedContext({
      kind: "song",
      label: track.title,
      artistName: track.artist,
      seedTrackId: track.id,
    });
    return null;
  };

  const markAutoQueued = (batch: Track[]) => {
    for (const t of batch) {
      if (!manualQueuedTrackIds.has(t.id)) {
        autoQueuedTrackIds.add(t.id);
      }
    }
  };

  const buildPinnedTailIds = (tail: Track[], strictAutoOnly: boolean): Set<string> => {
    const pinned = new Set<string>();
    for (const t of tail) {
      if (manualQueuedTrackIds.has(t.id)) {
        pinned.add(t.id);
      } else if (strictAutoOnly && !autoQueuedTrackIds.has(t.id)) {
        pinned.add(t.id);
      }
    }
    return pinned;
  };

  const clearPendingMultiSkip = () => {
    multiSkipSeq += 1;
    activeMultiSkipPending = false;
    if (multiSkipTimer !== null) {
      clearTimeout(multiSkipTimer);
      multiSkipTimer = null;
    }
  };

  const clearPendingAutoQueueRerank = () => {
    if (autoQueueRerankTimer !== null) {
      clearTimeout(autoQueueRerankTimer);
      autoQueueRerankTimer = null;
    }
  };

  let smartSkipDisarmTimer: ReturnType<typeof setTimeout> | null = null;
  let androidSmartSkipClearTimer: ReturnType<typeof setTimeout> | null = null;
  let smartSkipWatchdogTimer: ReturnType<typeof setTimeout> | null = null;

  const armSmartSkipWatchdog = () => {
    if (smartSkipWatchdogTimer !== null) {
      clearTimeout(smartSkipWatchdogTimer);
    }
    smartSkipWatchdogTimer = setTimeout(() => {
      smartSkipWatchdogTimer = null;
      const st = get();
      if (st.smartSkipTarget !== null && !st.isTransitioning && !activeMultiSkipPending) {
        set({ smartSkipTarget: null, smartSkipInstantArmed: false });
      }
    }, 5000);
  };

  const clearSmartSkipGuard = () => {
    if (smartSkipDisarmTimer !== null) {
      clearTimeout(smartSkipDisarmTimer);
      smartSkipDisarmTimer = null;
    }
    if (androidSmartSkipClearTimer !== null) {
      clearTimeout(androidSmartSkipClearTimer);
      androidSmartSkipClearTimer = null;
    }
    if (smartSkipWatchdogTimer !== null) {
      clearTimeout(smartSkipWatchdogTimer);
      smartSkipWatchdogTimer = null;
    }
    const st = get();
    if (st.smartSkipTarget !== null || st.smartSkipInstantArmed) {
      set({ smartSkipTarget: null, smartSkipInstantArmed: false });
    }
  };

  const handleSmartSkipInProgressGuard = (): boolean => {
    const st = get();
    const activeSmartSkip =
      st.smartSkipTarget !== null && (st.isTransitioning || androidSmartSkipClearTimer !== null);
    if (!activeSmartSkip) return false;

    if (!st.smartSkipInstantArmed) {
      set({ smartSkipInstantArmed: true });
      if (smartSkipDisarmTimer !== null) clearTimeout(smartSkipDisarmTimer);
      smartSkipDisarmTimer = setTimeout(() => {
        smartSkipDisarmTimer = null;
        if (get().smartSkipInstantArmed) {
          set({ smartSkipInstantArmed: false });
        }
      }, 3000);
      notify("Smart Skip in progress — skip again to instant skip");
      return true;
    }

    get().instantSkipNow();
    return true;
  };

  const clearActiveAutoMixTransition = () => {
    try {
      (
        audioEngine as unknown as {
          cancelActiveTransition?: (resetStandbyTime?: boolean) => boolean;
        }
      ).cancelActiveTransition?.(true);
    } catch {
      // ignore in synthetic/mocked audioEngine environments
    }
    clearSmartSkipGuard();
    const st = get();
    if (st.isTransitioning || st.autoMixStatus !== null) {
      set({ isTransitioning: false, autoMixStatus: null });
    }
  };

  const resolveEffectiveShuffleMode = (st: { shuffle: boolean; shuffleMode?: ShuffleMode }): ShuffleMode => {
    if (st.shuffleMode === "smart" || st.shuffleMode === "random") return st.shuffleMode;
    return st.shuffle ? "random" : "off";
  };

  const scheduleDebouncedAutoQueueRerank = (seedTrackId?: string | null) => {
    clearPendingAutoQueueRerank();
    autoQueueRerankTimer = setTimeout(() => {
      autoQueueRerankTimer = null;
      const st = get();
      if (st.jamSession || st.queue.length === 0) return;

      const safeIdx = Math.max(0, Math.min(st.queue.length - 1, st.queueIndex));
      const lockedHistory = st.queue.slice(0, safeIdx + 1);
      const effShuffleMode = resolveEffectiveShuffleMode(st);
      // Smart Shuffle: on early skip, linearly re-rank queue[safeIdx + 4..] in-place
      // (strictly locking already-played history 0..safeIdx AND Frozen Next-3 buffer)
      if (effShuffleMode === "smart") {
        if (st.queue.length > safeIdx + AUTO_QUEUE_FROZEN_BUFFER + 2) {
          const identityOrder = st.queue.map((_, i) => i);
          const rerankedOrder = rerankSmartShuffleOrder(st.queue, identityOrder, safeIdx, {
            artists: st.artists,
            mode: st.smartQueueMode,
          });
          const rerankedQueue = rerankedOrder.map((i) => st.queue[i]).filter(Boolean);
          const nextQueue = [...lockedHistory, ...rerankedQueue.slice(safeIdx + 1)];
          set({ queue: nextQueue, shuffleOrder: [], shuffleCursor: 0 });
          emitQueueUpdated();
          get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: false });
        }
        return;
      }

      if (
        !st.infiniteQueue ||
        st.shuffle ||
        st.queue.length <= safeIdx + AUTO_QUEUE_FROZEN_BUFFER + 2
      ) {
        return;
      }
      const movableTail = st.queue.slice(safeIdx + 1 + AUTO_QUEUE_FROZEN_BUFFER);
      const pinnedIds = buildPinnedTailIds(movableTail, true);
      const movableAutoCount = movableTail.filter((t) => !pinnedIds.has(t.id)).length;
      if (movableAutoCount >= 2) {
        const engineMode = loadQueueEngineMode();
        if (engineMode !== "server_native") {
          const sonicMatches = mergeSonicMatches(
            st.relatedTracks,
            getCachedSonicMatches(seedTrackId ?? st.currentTrack?.id)
          );
          const reRanked =
            engineMode === "gamify_flow"
              ? rerankFlowQueueTail(st.queue, safeIdx, {
                  manualTrackIds: pinnedIds,
                  sonicMatches,
                  sessionDepth: getSessionFeedbackState().sessionTrackDepth,
                  mode: st.smartQueueMode,
                  catalog: st.tracks,
                  artists: st.artists,
                })
              : rerankAutoQueueTail(st.queue, safeIdx, {
                  manualTrackIds: pinnedIds,
                  sonicMatches,
                  sessionDepth: getSessionFeedbackState().sessionTrackDepth,
                  mode: st.smartQueueMode,
                });
          const nextQueue = [...lockedHistory, ...reRanked.slice(safeIdx + 1)];
          set({ queue: nextQueue, shuffleOrder: [], shuffleCursor: 0 });
          emitQueueUpdated();
        }
      }
      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: false });
    }, AUTO_QUEUE_RERANK_DEBOUNCE_MS);
  };

  const dispatchSkip = (
    targetTrack: Track,
    targetQueue: Track[],
    targetIdx: number,
    shouldMixSkip: boolean
  ) => {
    const st = get();
    const isNativeRustActive = Boolean(
      (audioEngine as { isUsingNativeRust?: () => boolean }).isUsingNativeRust?.()
    );
    const canShowSmartSkipBadge =
      shouldMixSkip &&
      st.isPlaying &&
      !isNativeRustActive &&
      st.transitionMode !== "off" &&
      st.transitionMode !== "gapless";

    // Only force-cancel an active AutoMix transition when NOT doing a mixed skip;
    // when shouldMixSkip is true, let crossfadeToTrack handle mid-mix tightening cleanly!
    if (!shouldMixSkip) {
      clearActiveAutoMixTransition();
    } else if (canShowSmartSkipBadge) {
      set({
        smartSkipTarget: {
          trackId: targetTrack.id,
          title: targetTrack.title,
          artist: targetTrack.artist,
          coverArtUrl: targetTrack.coverArtUrl,
          queueIndex: targetIdx,
        },
        smartSkipInstantArmed: false,
      });
      armSmartSkipWatchdog();
    } else {
      clearSmartSkipGuard();
    }
    if (shouldMixSkip && st.smartSkipEnabled && st.multiSkipMixEnabled && st.isPlaying) {
      // Update queueIndex & displayed track immediately on every click,
      // while letting the playing audio continue uninterrupted until clicks settle.
      set({
        queue: targetQueue,
        queueIndex: targetIdx,
        currentTrack: targetTrack,
        duration: targetTrack.durationSecs,
        currentTime: 0,
      });
      clearPendingMultiSkip();
      const skipToken = multiSkipSeq;
      activeMultiSkipPending = true;
      multiSkipTimer = setTimeout(() => {
        multiSkipTimer = null;
        activeMultiSkipPending = false;
        if (skipToken !== multiSkipSeq) return;
        const latest = get();
        const latestQueue = latest.queue.length > 0 ? latest.queue : targetQueue;
        const latestIdx =
          latestQueue[targetIdx]?.id === targetTrack.id
            ? targetIdx
            : Math.max(0, latestQueue.findIndex((t) => t.id === targetTrack.id));
        get().playTrack(targetTrack, latestQueue, latestIdx, false, true);
      }, MULTI_SKIP_DEBOUNCE_MS);
      return;
    }
    clearPendingMultiSkip();
    get().playTrack(targetTrack, targetQueue, targetIdx, false, shouldMixSkip);
  };

  return {
    queue: DEMO_TRACKS,
    queueIndex: 0,
    shuffleOrder: [],
    shuffleCursor: 0,
    unshuffledQueue: null,
    savedQueues: loadSavedQueues(),
    recentTrackIds: loadRecentTrackIds(),
    recentTracks: [],
    currentTrack: DEMO_TRACKS[0],
    playSessionId: 0,
    scrobbledPlaySessionId: null,
    lastAutoEndedPlaySessionId: null,
    isPlaying: false,
    isTransitioning: false,
    activeDeck: "A",
    autoMixStatus: null,
    nextMyxerPreview: null,
    myxerPreset: audioEngine.getMyxerPreset(),
    myxerTuning: audioEngine.getMyxerTuning(),
    gamifyMixPlusEnabled: (() => {
      const enabled = IS_GAMIFY_LITE ? false : isGamifyMixPlusEnabled();
      (
        audioEngine as { setGamifyMixPlusEnabled?: (v: boolean) => void }
      ).setGamifyMixPlusEnabled?.(enabled);
      if (enabled) {
        void hydrateGamifaiCacheFromIdb();
      }
      return enabled;
    })(),
    smartSkipTarget: null,
    smartSkipInstantArmed: false,
    currentTime: 0,
    duration: DEMO_TRACKS[0].durationSecs,
    volume: initialVolume,
    shuffle: false,
    shuffleMode: "off",
    repeatMode: "off",
    infiniteQueue: loadSavedInfiniteQueue(),
    userTransitionMode: loadTransitionMode(),
    transitionMode: (() => {
      const saved = loadTransitionMode();
      audioEngine.setTransitionMode(saved);
      return saved;
    })(),
    eqSettings: initialEq,
    eqModalOpen: false,
    sleepTimerEndsAt: null,
    sleepTimerMinutes: null,
    sleepAfterTrack: false,
    lastUserInteractionAt: Date.now(),
    activeFlowPlaylistId: null,
    activeLyrics: DEMO_TRACKS[0].syncedLyrics ?? [],
    activeLyricsSource: DEMO_TRACKS[0].syncedLyrics?.length ? "embedded" : null,
    relatedTracks: DEMO_TRACKS.slice(1, 5),

    karaokeEnabled: false,
    vocalAttenuation: 0,
    vocalPreset: "original",
    lyricsOffsetSec: 0,

    startRadio: (seed, tuning = "Blend", flowOptions) => {
      const st = get();
      // Remember tracks from the previous queue so restarting Radio immediately explores fresh picks
      if (st.queue.length > 1) {
        const prevAuto = st.queue.filter((t) => autoQueuedTrackIds.has(t.id));
        if (prevAuto.length > 0) {
          recordRecentRadioBatch(prevAuto);
        }
      }
      const sessionRolloutSeed = rotateFlowSessionRolloutSeed(flowOptions?.rolloutSeed);
      const catalog = st.tracks.length > 0 ? st.tracks : (flowOptions?.fallbackTracks ?? [seed]);
      const resolvedFlowOptions: TunableRadioFlowOptions = {
        seedContext: flowOptions?.seedContext,
        artists: flowOptions?.artists ?? st.artists,
        rolloutSeed: sessionRolloutSeed,
      };
      // 1. Instant zero-latency Flow v2 queue using cached sonic matches + local catalog (<15ms)
      const instantTracks = buildInstantRadioQueue(seed, tuning, catalog, resolvedFlowOptions, 25);
      const initialQueue =
        instantTracks.length > 1
          ? instantTracks
          : flowOptions?.fallbackTracks && flowOptions.fallbackTracks.length > 0
            ? flowOptions.fallbackTracks
            : [seed];
      const isSeedAlreadyActive = Boolean(
        st.currentTrack &&
          st.currentTrack.id === seed.id &&
          (st.isPlaying || st.currentTime > 0)
      );
      const label = flowOptions?.label || seed.title;
      if (isSeedAlreadyActive) {
        // Seed track is already active: preserve current playback position & active deck,
        // and seamlessly build the Endless Queue tail behind it without restarting the song.
        const tail = initialQueue.filter((t) => t.id !== seed.id);
        const nextQueue = [st.currentTrack!, ...tail];
        markAutoQueued(tail);
        setFlowSessionSeed(st.currentTrack!);
        if (flowOptions?.seedContext) {
          setFlowSeedContext(flowOptions.seedContext);
        }
        set({
          queue: nextQueue,
          queueIndex: 0,
          infiniteQueue: true,
          shuffleOrder: [],
          shuffleCursor: 0,
        });
        emitQueueUpdated();
        get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: false });
        notify(`Started ${label} Endless Queue (${nextQueue.length} tracks)`, { tone: "success" });
      } else {
        get().playTrack(initialQueue[0], initialQueue, 0);
        notify(`Started ${label} Endless Queue (${initialQueue.length} tracks)`, {
          tone: "success",
        });
      }

      // 2. Background AudioMuse-AI / OpenSubsonic enrichment without blocking playback
      const reqSeq = ++radioEnrichSeq;
      void generateTunableRadio(
        seed,
        tuning,
        catalog,
        st.serverConfig.companionUrl,
        st.companionConnected,
        undefined,
        [],
        resolvedFlowOptions
      )
        .then((res) => {
          if (reqSeq !== radioEnrichSeq) return;
          if (res.source !== "audiomuse_ai" || res.tracks.length <= 2) return;
          const live = get();
          if (live.jamSession || live.queue.length === 0) return;
          if (getFlowSessionSeed()?.id !== seed.id) return;

          const safeIdx = Math.max(0, Math.min(live.queue.length - 1, live.queueIndex));
          // Preserve currently playing track + next 1 pre-cached track so audio never hitches
          const keepCount = Math.min(live.queue.length, safeIdx + 2);
          const lockedHead = live.queue.slice(0, keepCount);
          const lockedIds = new Set(lockedHead.map((t) => t.id));
          const manualTail = live.queue
            .slice(keepCount)
            .filter((t) => manualQueuedTrackIds.has(t.id) && !lockedIds.has(t.id));
          for (const t of manualTail) lockedIds.add(t.id);

          const enrichedTail = res.tracks.slice(1).filter((t) => !lockedIds.has(t.id));
          if (enrichedTail.length === 0) return;

          markAutoQueued(enrichedTail);
          const nextQueue = [...lockedHead, ...manualTail, ...enrichedTail];
          set({ queue: nextQueue, shuffleOrder: [], shuffleCursor: 0 });
          emitQueueUpdated();
          get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: false });
        })
        .catch(() => {
          // Keep instant local Flow queue on network error
        });
    },

    rerollFlowQueue: () => {
      const st = get();
      const seedTrack = st.currentTrack ?? st.queue[st.queueIndex] ?? null;
      const newSeed = rotateFlowSessionRolloutSeed();
      const seedHex = getFlowSessionRolloutSeedHex();
      if (
        !seedTrack ||
        st.jamSession ||
        ((st as { totalTrackCount?: number }).totalTrackCount || st.tracks.length) < 2
      ) {
        return { count: 0, seedHex };
      }

      const safeIdx = Math.max(0, Math.min(st.queue.length - 1, st.queueIndex));
      const lockedHead = st.queue.slice(0, safeIdx + 1);
      const currentTail = st.queue.slice(safeIdx + 1);
      if (currentTail.length > 0) {
        recordRecentRadioBatch(currentTail);
      }

      const manualTail = currentTail.filter((t) => manualQueuedTrackIds.has(t.id));
      const keepIds = new Set([...lockedHead, ...manualTail].map((t) => t.id));
      const desiredCount = Math.max(20, currentTail.length - manualTail.length);
      const sonicMatches = mergeSonicMatches(
        st.relatedTracks,
        getCachedSonicMatches(seedTrack.id)
      );

      const freshBatch = buildFlowQueueBatch(
        seedTrack,
        st.tracks,
        [...lockedHead, ...manualTail],
        sonicMatches,
        st.smartQueueMode,
        desiredCount,
        {
          originalSeed: getFlowSessionSeed() ?? seedTrack,
          seedContext: getFlowSeedContext(),
          artists: st.artists,
          sessionDepth: getSessionFeedbackState().sessionTrackDepth,
          rolloutSeed: newSeed,
        }
      ).filter((t) => !keepIds.has(t.id));

      if (freshBatch.length === 0) {
        return { count: 0, seedHex };
      }

      // Clear old auto-queued IDs in the replaced tail and mark the fresh batch as auto-queued
      for (const t of currentTail) {
        if (!manualQueuedTrackIds.has(t.id)) {
          autoQueuedTrackIds.delete(t.id);
        }
      }
      markAutoQueued(freshBatch);

      const nextQueue = [...lockedHead, ...manualTail, ...freshBatch];
      set({ queue: nextQueue, shuffleOrder: [], shuffleCursor: 0 });
      emitQueueUpdated();
      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: false });
      return { count: freshBatch.length, seedHex };
    },

    playTrack: (
      track,
      newQueue,
      preferredIndex,
      fromJamSync = false,
      useDynamicMix = false,
      syncStartSec
    ) => {
      clearPendingMultiSkip();
      const s0 = get();
      const remoteTarget = !fromJamSync ? getActiveRemoteConnectDeviceId(s0) : null;
      if (remoteTarget) {
        s0.sendRemoteCommand({
          targetDeviceId: remoteTarget,
          command: "play_track",
          trackId: track.id,
        });
        return;
      }
      const prevQueue = s0.queue;
      const prevTrack = s0.currentTrack;
      const prevWasPlaying = s0.isPlaying;
      const prevPlaySessionId = s0.playSessionId;
      const prevCurrentTime = s0.currentTime;
      const prevDuration = s0.duration > 0 ? s0.duration : (prevTrack?.durationSecs ?? 0);

      const isNewSessionQueue = Boolean(newQueue && newQueue.length > 0 && newQueue !== prevQueue);

      // Track 4-zone play outcome, replay, completion, and Energy Curve session depth cleanly (once per session)
      if (!fromJamSync && !isAutoAdvancing) {
        touchInteraction();
      }
      if (!fromJamSync && prevTrack) {
        if (prevTrack.id === track.id && prevCurrentTime > 0) {
          recordTransitionOutcome(prevTrack, prevCurrentTime, prevDuration, s0, {
            isReplay: true,
          });
          lastFeedbackPlaySessionId = prevPlaySessionId;
        } else if (prevTrack.id !== track.id) {
          // Manual new song / Radio / playlist picks should NEVER punish the previous unfinished track as a skip.
          // Real skips are recorded in nextTrack(); here only record completion if the previous track actually finished (>=85%).
          const prevFinished =
            isAutoAdvancing || (prevDuration > 0 && prevCurrentTime / prevDuration >= 0.85);
          if (lastFeedbackPlaySessionId !== prevPlaySessionId && prevDuration > 0 && prevFinished) {
            recordTransitionOutcome(prevTrack, prevCurrentTime, prevDuration, s0, {
              isAutoEnd: isAutoAdvancing,
            });
            lastFeedbackPlaySessionId = prevPlaySessionId;
          }
          recordSessionTrackPlayed();
        }
      }
      hadSeekBackInSession = false;
      currentTrackWasManualPick = !fromJamSync && !isAutoAdvancing;

      if (isNewSessionQueue) {
        clearPendingAutoQueueRerank();
        resetSessionFeedback();
        resetFlowLenses();
        manualQueuedTrackIds.clear();
        autoQueuedTrackIds.clear();
      }
      const client = getActiveSubsonicClient();
      const prefs = {
        streamingQuality: get().streamingQuality,
        streamFormat: get().streamFormat,
      };
      const resolvedTrack: Track =
        track.source === "navidrome" && client && !get().serverConfig.demoMode
          ? {
              ...track,
              streamUrl: resolveTrackStreamUrl(track, client, prefs) ?? track.streamUrl,
            }
          : track;
      const autoGenMeta = isNewSessionQueue ? consumeFlowGeneratedQueue(newQueue) : null;
      let nextActivePlaylistId = s0.activeFlowPlaylistId;
      if (isNewSessionQueue || !getFlowSessionSeed()) {
        setFlowSessionSeed(resolvedTrack);
        if (autoGenMeta?.isAutoGenerated && autoGenMeta.seedContext) {
          setFlowSeedContext(autoGenMeta.seedContext);
          nextActivePlaylistId = autoGenMeta.seedContext.playlistId ?? null;
        } else {
          nextActivePlaylistId = inferAndSetFlowSeedContext(resolvedTrack, newQueue, s0);
        }
      }
      const baseUserMode =
        !s0.activeFlowPlaylistId ||
        getPlaylistTransitionPref(s0.activeFlowPlaylistId) === "default"
          ? s0.transitionMode
          : s0.userTransitionMode;
      const nextEffectiveTransition = isNewSessionQueue
        ? syncEffectiveTransitionForPlaylist(nextActivePlaylistId, baseUserMode)
        : s0.transitionMode;
      if (autoGenMeta?.isAutoGenerated && newQueue && newQueue.length > 1) {
        markAutoQueued(newQueue.slice(1));
      }
      if (isNewSessionQueue && !isPlaylistExcludedFromFlow(nextActivePlaylistId)) {
        recordManualPlayRedemption(resolvedTrack);
      }

      const rawBaseQueue = newQueue && newQueue.length > 0 ? newQueue : get().queue;
      const baseQueue = rawBaseQueue.length > 0 ? rawBaseQueue : [resolvedTrack];
      const foundIdx = baseQueue.findIndex((t) => t.id === resolvedTrack.id);
      const idx =
        typeof preferredIndex === "number" &&
        preferredIndex >= 0 &&
        preferredIndex < baseQueue.length &&
        baseQueue[preferredIndex]?.id === resolvedTrack.id
          ? preferredIndex
          : foundIdx >= 0
            ? foundIdx
            : 0;
      const queue =
        foundIdx >= 0 || (typeof preferredIndex === "number" && baseQueue[preferredIndex]?.id === resolvedTrack.id)
          ? baseQueue.map((t, i) => (i === idx ? resolvedTrack : t))
          : [resolvedTrack, ...baseQueue];
      const curRepeat = get().repeatMode;
      // Queue is ALWAYS the linear single source of truth: next track is always idx + 1
      const rawNext =
        queue.length > 1
          ? idx + 1 < queue.length
            ? queue[idx + 1] ?? null
            : curRepeat === "all"
              ? queue[0] ?? null
              : null
          : null;
      const resolvedNext: Track | null = rawNext
        ? rawNext.source === "navidrome" && client && !get().serverConfig.demoMode
          ? {
              ...rawNext,
              streamUrl: resolveTrackStreamUrl(rawNext, client, prefs) ?? rawNext.streamUrl,
            }
          : rawNext
        : null;
      const nextPlaySessionId = get().playSessionId + 1;
      const nextRecentIds = [
        resolvedTrack.id,
        ...get().recentTrackIds.filter((id) => id !== resolvedTrack.id),
      ].slice(0, 40);
      const nextRecentTracks = [
        resolvedTrack,
        ...get().recentTracks.filter((t) => t.id !== resolvedTrack.id),
      ].slice(0, 40);
      persistRecentTrackIds(nextRecentIds);

      set({
        queue,
        queueIndex: idx,
        shuffleOrder: [],
        shuffleCursor: 0,
        ...(isNewSessionQueue ? { unshuffledQueue: null, shuffle: false, shuffleMode: "off" as ShuffleMode } : {}),
        recentTrackIds: nextRecentIds,
        recentTracks: nextRecentTracks,
        currentTrack: resolvedTrack,
        playSessionId: nextPlaySessionId,
        scrobbledPlaySessionId: null,
        lastAutoEndedPlaySessionId: null,
        activeFlowPlaylistId: nextActivePlaylistId,
        userTransitionMode: baseUserMode,
        transitionMode: nextEffectiveTransition,
        duration: resolvedTrack.durationSecs,
        currentTime: 0,
        activeLyrics: resolvedTrack.syncedLyrics ?? [],
        activeLyricsSource: resolvedTrack.syncedLyrics?.length ? "embedded" : null,
      });

      if (isAndroidTauriRuntime() && resolvedTrack.source !== "local_private") {
        audioEngine.pause();
        audioEngine.syncAndroidDsp(resolvedTrack);
        set({ isPlaying: true });
        sendAutoPlayQueue(queue, idx, {
          shuffle: get().shuffle,
          repeatMode: get().repeatMode,
        });
      } else {
        const isAutoMixHandoff = Boolean(
          (audioEngine as { isHandedOffTrack?: (id: string) => boolean }).isHandedOffTrack?.(
            resolvedTrack.id
          )
        );
        const effectiveDynamicMix =
          !isAutoMixHandoff &&
          (useDynamicMix ||
            (!fromJamSync &&
              s0.queueClickMixEnabled &&
              prevWasPlaying &&
              Boolean(prevTrack) &&
              prevTrack?.id !== resolvedTrack.id));
        if (effectiveDynamicMix && typeof audioEngine.crossfadeToTrack === "function") {
          void audioEngine.crossfadeToTrack(resolvedTrack, true, syncStartSec);
        } else {
          clearSmartSkipGuard();
          void audioEngine.loadAndPlay(
            resolvedTrack,
            true,
            false,
            typeof syncStartSec === "number" && Number.isFinite(syncStartSec)
              ? Math.max(0, syncStartSec)
              : 0
          );
        }
        audioEngine.preloadNext(resolvedNext);
        const curSt = get();
        if (!IS_GAMIFY_LITE && curSt.queue.length > 1 && curSt.repeatMode !== "one") {
          const upcomingBatch = curSt.queue.slice(curSt.queueIndex + 1, curSt.queueIndex + 6);
          if (upcomingBatch.length > 0) {
            void audioEngine.prewarmQueueLoudness(upcomingBatch);
          }
        }
      }

      // Reset Long-Listen tap state, emit plugin event & trigger Next-N pre-cache
      // (Enriched play history with listenedSecs/completionPct/outcome is recorded on track transition;
      //  only record an immediate entry on cold start when there was no previous track and playlist is not excluded.)
      lastLongListenNextClickMs = 0;
      if (!prevTrack && !isPlaylistExcludedFromFlow(nextActivePlaylistId)) {
        const startCtx = buildOutcomeGuardrailContext({ ...s0, activeFlowPlaylistId: nextActivePlaylistId });
        recordPlayEvent(resolvedTrack, Date.now(), { afkDampened: startCtx.afkDampened });
      }
      gamifyPluginRegistry.emit("track:changed", { track: resolvedTrack });
      emitPlaybackState();
      emitQueueUpdated();
      void get().preCacheUpcomingQueue();

      // Pre-warm Long-Listen break timestamps in background for >= 20 min tracks
      if (
        resolvedTrack.durationSecs >= LONG_LISTEN_MIN_DURATION_SEC &&
        loadLongListenSkipEnabled()
      ) {
        const prewarmState = get();
        const companionBase = prewarmState.companionConnected
          ? resolveLongListenCompanionBase(prewarmState)
          : "";
        void fetchTrackBreaks(
          companionBase,
          companionAuthHeaders(prewarmState.serverConfig),
          resolvedTrack
        ).catch(() => {});
      }

      // Link host playback to active Jamify session when user initiates playback from anywhere in the app
      const postState = get();
      if (
        !fromJamSync &&
        postState.jamSession &&
        postState.jamRole === "host" &&
        resolvedTrack.source !== "local_private"
      ) {
        const isNewContextQueue =
          Boolean(newQueue && newQueue.length > 1) && newQueue !== prevQueue;
        const extraTracks = isNewContextQueue
          ? queue.slice(idx + 1, idx + 1 + 20)
          : undefined;
        postState.jamPlayNow(resolvedTrack, extraTracks);
      }

      if (!get().serverConfig.demoMode || get().serverConfig.localOnlyMode) {
        // Fetch Navidrome embedded/structured lyrics, LyricsPlus (Apple/Musixmatch word-synced),
        // and LRCLIB in parallel; prefer whichever source provides real word-by-word lyrics!
        void (async () => {
          const [navLines, plusLines, lrcLines] = await Promise.all([
            client && resolvedTrack.source !== "local_private"
              ? client.getLyrics(resolvedTrack.id).catch(() => [] as LyricLine[])
              : Promise.resolve([] as LyricLine[]),
            fetchLyricsFromLyricsPlus(resolvedTrack).catch(() => [] as LyricLine[]),
            fetchLyricsFromLrcLib(resolvedTrack).catch(() => [] as LyricLine[]),
          ]);
          if (
            get().sessionStatus === "unauthenticated" ||
            get().currentTrack?.id !== resolvedTrack.id
          ) {
            return;
          }
          const navHasWords = navLines.some((l) => Boolean(l.words?.length));
          const plusHasWords = plusLines.some((l) => Boolean(l.words?.length));
          const lrcHasWords = lrcLines.some((l) => Boolean(l.words?.length));
          if (navHasWords) {
            set({ activeLyrics: navLines, activeLyricsSource: "navidrome" });
          } else if (plusHasWords) {
            set({ activeLyrics: plusLines, activeLyricsSource: "lyricsplus" });
          } else if (lrcHasWords) {
            set({ activeLyrics: lrcLines, activeLyricsSource: "lrclib" });
          } else if (lrcLines.length > 0) {
            set({ activeLyrics: lrcLines, activeLyricsSource: "lrclib" });
          } else if (plusLines.length > 0) {
            set({ activeLyrics: plusLines, activeLyricsSource: "lyricsplus" });
          } else if (navLines.length > 0) {
            set({ activeLyrics: navLines, activeLyricsSource: "navidrome" });
          }
        })();
      }

      if (client && !get().serverConfig.demoMode && resolvedTrack.source !== "local_private") {
        client
          .getSimilarSongs(resolvedTrack.id, 30)
          .then((similar) => {
            if (
              get().sessionStatus !== "unauthenticated" &&
              get().currentTrack?.id === resolvedTrack.id
            ) {
              const seen = new Set<string>([resolvedTrack.id]);
              const cleaned = similar.filter((t) => {
                if (seen.has(t.id)) return false;
                seen.add(t.id);
                return true;
              });
              if (cleaned.length > 0) {
                cacheSonicMatches(resolvedTrack.id, cleaned);
                set({ relatedTracks: cleaned });
              } else {
                set({
                  relatedTracks: buildInfiniteQueueBatch(
                    resolvedTrack,
                    get().tracks,
                    get().queue,
                    [],
                    12
                  ),
                });
              }
            }
          })
          .catch(() => {});
        if (get().scrobbleEnabled) {
          client.scrobble(resolvedTrack.id, false).catch(() => {});
        }
      } else {
        set({
          relatedTracks: buildInfiniteQueueBatch(
            resolvedTrack,
            get().tracks,
            get().queue,
            [],
            12
          ),
        });
      }
      // Playing locally: clear any stale remote output target so this device cleanly owns playback
      if (s0.wsStatus === "connected" && !s0.connectIndependentMode) {
        const hasRemote = s0.remotePlaybackState?.activeDeviceId && s0.remotePlaybackState.activeDeviceId !== s0.localDeviceId;
        if (hasRemote) {
          set({
            remotePlaybackState: null,
            devices: s0.devices.map((d) => {
              const isLocal = (d.deviceId ?? d.id) === s0.localDeviceId;
              return { ...d, isActive: isLocal, active: isLocal };
            }),
          });
        }
      }
      get().broadcastPlaybackState();
    },

    togglePlay: () => {
      clearPendingMultiSkip();
      touchInteraction();
      const s = get();
      if (s.jamSession) {
        const canControl =
          s.jamRole === "host" || s.jamSession.permissions.guestCanControlPlayback;
        if (!canControl) return;
        s.jamPlaybackCommand(s.isPlaying ? "pause" : "play");
      }
      const remoteTarget = getActiveRemoteConnectDeviceId(s);
      if (remoteTarget) {
        s.sendRemoteCommand({ targetDeviceId: remoteTarget, command: "toggle" });
        return;
      }
      if (isAndroidTauriRuntime() && s.currentTrack?.source !== "local_private") {
        const nextPlaying = !s.isPlaying;
        set({ isPlaying: nextPlaying });
        emitPlaybackState();
        sendAutoTransport(nextPlaying ? "play" : "pause");
        return;
      }
      // Resume Play recovery: after page reload / mobile tab eviction, currentTrack is restored in
      // Zustand without an active audioEngine deck. Load & play from saved position immediately.
      if (
        !s.isPlaying &&
        s.currentTrack &&
        typeof audioEngine.hasLoadedTrack === "function" &&
        !audioEngine.hasLoadedTrack(s.currentTrack.id)
      ) {
        s.playTrack(
          s.currentTrack,
          s.queue,
          s.queueIndex,
          false,
          false,
          s.currentTime > 1 ? s.currentTime : undefined
        );
        return;
      }
      if (s.currentTrack) {
        set({ isPlaying: !s.isPlaying });
        emitPlaybackState();
      }
      void audioEngine.togglePlay();
      get().broadcastPlaybackState();
    },

    nextTrack: (fromAutoEnd = false) => {
      const isAutoEnd = fromAutoEnd === true;
      const s = get();
      if (isAutoEnd) {
        if (s.lastAutoEndedPlaySessionId === s.playSessionId) {
          return;
        }
        set({ lastAutoEndedPlaySessionId: s.playSessionId });
      }
      clearPendingMultiSkip();
      if (s.jamSession) {
        const canControl =
          s.jamRole === "host" || s.jamSession.permissions.guestCanControlPlayback;
        if (canControl) {
          s.jamPlaybackCommand("next");
        }
        return;
      }
      const remoteTarget = getActiveRemoteConnectDeviceId(s);
      if (remoteTarget) {
        s.sendRemoteCommand({ targetDeviceId: remoteTarget, command: "next" });
        return;
      }
      if (!isAutoEnd && handleSmartSkipInProgressGuard()) {
        return;
      }
      if (isAndroidTauriRuntime() && s.currentTrack?.source !== "local_private") {
        if (!isAutoEnd && (s.dynamicSkipEnabled || s.smartSkipEnabled) && s.isPlaying) {
          const safeIdx = Math.max(0, Math.min(s.queue.length - 1, s.queueIndex));
          const nextIdx = s.queue.length > 0 ? (safeIdx + 1) % s.queue.length : 0;
          const nextTarget = s.queue[nextIdx];
          if (nextTarget) {
            set({
              smartSkipTarget: {
                trackId: nextTarget.id,
                title: nextTarget.title,
                artist: nextTarget.artist,
                coverArtUrl: nextTarget.coverArtUrl,
                queueIndex: nextIdx,
              },
              smartSkipInstantArmed: false,
            });
            if (androidSmartSkipClearTimer !== null) clearTimeout(androidSmartSkipClearTimer);
            const clearMs = Math.max(1800, Math.round((s.dynamicSkipDurationSec || 2.5) * 1000) + 600);
            androidSmartSkipClearTimer = setTimeout(() => {
              androidSmartSkipClearTimer = null;
              clearSmartSkipGuard();
            }, clearMs);
          }
        }
        sendAutoTransport("next");
        return;
      }

      const {
        queue,
        queueIndex,
        repeatMode,
        dynamicSkipEnabled,
        smartSkipEnabled,
      } = s;
      // Natural end / AutoMix handoff must advance synchronously via loadAndPlay (never debounced or re-crossfaded)
      const shouldMixSkip = !isAutoEnd && (dynamicSkipEnabled || smartSkipEnabled);
      if (queue.length === 0) return;

      // Long-Listen Break Skip: on >= 20 min tracks, single-tap Next jumps to next break;
      // double-tap Next (< 650 ms) or past the final break advances normally to the next track.
      if (!isAutoEnd) {
        const activeLongTrack = s.currentTrack ?? queue[queueIndex] ?? null;
        const longDur = Math.max(s.duration || 0, activeLongTrack?.durationSecs || 0);
        if (
          activeLongTrack &&
          longDur >= LONG_LISTEN_MIN_DURATION_SEC &&
          loadLongListenSkipEnabled()
        ) {
          const now = Date.now();
          const isDoubleTap =
            lastLongListenNextClickMs > 0 && now - lastLongListenNextClickMs < 650;
          if (!isDoubleTap) {
            const embeddedBreaks =
              Array.isArray(activeLongTrack.breaksSec) && activeLongTrack.breaksSec.length > 0
                ? activeLongTrack.breaksSec
                : null;
            const cached = embeddedBreaks ?? getCachedTrackBreaks(activeLongTrack.id);
            if (!cached && s.companionConnected) {
              const companionBase = resolveLongListenCompanionBase(s);
              void fetchTrackBreaks(
                companionBase,
                companionAuthHeaders(s.serverConfig),
                activeLongTrack,
                longDur
              ).catch(() => {});
            }
            const breaks =
              cached && cached.length > 0
                ? cached
                : computeFallbackIntervalBreaks(longDur);
            const nextBreak = findNextBreakSec(breaks, s.currentTime);
            if (nextBreak !== null) {
              lastLongListenNextClickMs = now;
              const breakNum = breaks.indexOf(nextBreak) + 1;
              audioEngine.seek(nextBreak);
              set({ currentTime: nextBreak });
              emitPlaybackState();
              notify(
                `Long-Listen Skip → Break #${breakNum} (${formatBreakTimestamp(nextBreak)})`
              );
              return;
            }
          }
          lastLongListenNextClickMs = 0;
        }
      }

      if (!isAutoEnd) {
        touchInteraction();
        clearPendingAutoQueueRerank();
        clearActiveAutoMixTransition();
      }

      // Record live 4-zone play outcome & enriched play history (with AFK/sleep-timer/excluded-playlist guardrails).
      // Never penalize a track that was skipped while paused (unless it had already reached >=85% completion).
      const leavingTrack = s.currentTrack ?? queue[queueIndex] ?? null;
      const leavingDuration = s.duration > 0 ? s.duration : (leavingTrack?.durationSecs ?? 0);
      const isPausedManualSkip = !isAutoEnd && !s.isPlaying;
      const alreadyFinished = leavingDuration > 0 && s.currentTime / leavingDuration >= 0.85;
      let wasEarlySkip = false;
      if (
        leavingTrack &&
        leavingDuration > 0 &&
        lastFeedbackPlaySessionId !== s.playSessionId &&
        (!isPausedManualSkip || alreadyFinished)
      ) {
        const listenedSecs = isAutoEnd
          ? Math.max(s.currentTime, leavingDuration)
          : Math.max(0, s.currentTime);
        const outcomeRes = recordTransitionOutcome(leavingTrack, listenedSecs, leavingDuration, s, {
          isAutoEnd,
        });
        wasEarlySkip = !isAutoEnd && outcomeRes.outcome === "early_skip" && !outcomeRes.ignored;
        lastFeedbackPlaySessionId = s.playSessionId;
      }

      const effShuffleMode = resolveEffectiveShuffleMode(s);
      if (
        wasEarlySkip &&
        !s.jamSession &&
        ((s.infiniteQueue && effShuffleMode === "off") || effShuffleMode === "smart")
      ) {
        scheduleDebouncedAutoQueueRerank(leavingTrack?.id);
      }

      // Queue is ALWAYS linear: nextTrack simply advances to safeQueueIndex + 1!
      const safeQueueIndex = Math.max(0, Math.min(queue.length - 1, queueIndex));
      if (safeQueueIndex + 1 >= queue.length && repeatMode === "off") {
        const { infiniteQueue, tracks, currentTrack, relatedTracks } = get();
        const isLiveRadio = currentTrack?.durationSecs === 0;
        const totalTracks =
          (get() as { totalTrackCount?: number }).totalTrackCount || tracks.length;
        if (infiniteQueue && !isLiveRadio && totalTracks > 1) {
          const seed = currentTrack ?? queue[safeQueueIndex] ?? null;
          const batch = buildInfiniteQueueBatch(
            seed,
            tracks,
            queue,
            relatedTracks,
            12,
            get().smartQueueMode,
            get().artists
          );
          if (batch.length > 0) {
            markAutoQueued(batch);
            const extendedQueue = [...queue, ...batch];
            isAutoAdvancing = isAutoEnd;
            try {
              dispatchSkip(batch[0], extendedQueue, queue.length, shouldMixSkip);
            } finally {
              isAutoAdvancing = false;
            }
            return;
          }
        }
        clearPendingMultiSkip();
        audioEngine.pause();
        set({ isPlaying: false });
        return;
      }
      const nextIdx = (safeQueueIndex + 1) % queue.length;
      isAutoAdvancing = isAutoEnd;
      try {
        dispatchSkip(queue[nextIdx], queue, nextIdx, shouldMixSkip);
      } finally {
        isAutoAdvancing = false;
      }
    },

    prevTrack: () => {
      clearPendingMultiSkip();
      touchInteraction();
      const s = get();
      if (s.jamSession) {
        const canControl =
          s.jamRole === "host" || s.jamSession.permissions.guestCanControlPlayback;
        if (canControl) {
          s.seek(0);
        }
        return;
      }
      const remoteTarget = getActiveRemoteConnectDeviceId(s);
      if (remoteTarget) {
        s.sendRemoteCommand({ targetDeviceId: remoteTarget, command: "prev" });
        return;
      }
      if (handleSmartSkipInProgressGuard()) {
        return;
      }
      if (isAndroidTauriRuntime() && s.currentTrack?.source !== "local_private") {
        if ((s.dynamicSkipEnabled || s.smartSkipEnabled) && s.isPlaying && s.currentTime <= 3) {
          const safeIdx = Math.max(0, Math.min(s.queue.length - 1, s.queueIndex));
          const prevIdx = s.queue.length > 0 ? (safeIdx - 1 + s.queue.length) % s.queue.length : 0;
          const prevTarget = s.queue[prevIdx];
          if (prevTarget) {
            set({
              smartSkipTarget: {
                trackId: prevTarget.id,
                title: prevTarget.title,
                artist: prevTarget.artist,
                coverArtUrl: prevTarget.coverArtUrl,
                queueIndex: prevIdx,
              },
              smartSkipInstantArmed: false,
            });
            if (androidSmartSkipClearTimer !== null) clearTimeout(androidSmartSkipClearTimer);
            const clearMs = Math.max(1800, Math.round((s.dynamicSkipDurationSec || 2.5) * 1000) + 600);
            androidSmartSkipClearTimer = setTimeout(() => {
              androidSmartSkipClearTimer = null;
              clearSmartSkipGuard();
            }, clearMs);
          }
        }
        sendAutoTransport("prev");
        return;
      }
      const {
        queue,
        queueIndex,
        currentTime,
        dynamicSkipEnabled,
        smartSkipEnabled,
      } = s;
      const shouldMixSkip = dynamicSkipEnabled || smartSkipEnabled;
      if (queue.length === 0) return;

      // Long-Listen Break Skip: on >= 20 min tracks, single-tap Prev jumps to previous break.
      const activeLongTrack = s.currentTrack ?? queue[queueIndex] ?? null;
      const longDur = Math.max(s.duration || 0, activeLongTrack?.durationSecs || 0);
      if (
        activeLongTrack &&
        longDur >= LONG_LISTEN_MIN_DURATION_SEC &&
        loadLongListenSkipEnabled()
      ) {
        const embeddedBreaks =
          Array.isArray(activeLongTrack.breaksSec) && activeLongTrack.breaksSec.length > 0
            ? activeLongTrack.breaksSec
            : null;
        const cached = embeddedBreaks ?? getCachedTrackBreaks(activeLongTrack.id);
        if (!cached && s.companionConnected) {
          const companionBase = resolveLongListenCompanionBase(s);
          void fetchTrackBreaks(
            companionBase,
            companionAuthHeaders(s.serverConfig),
            activeLongTrack,
            longDur
          ).catch(() => {});
        }
        const breaks =
          cached && cached.length > 0
            ? cached
            : computeFallbackIntervalBreaks(longDur);
        const prevBreak = findPrevBreakSec(breaks, currentTime);
        if (prevBreak !== null) {
          const breakNum = breaks.indexOf(prevBreak) + 1;
          audioEngine.seek(prevBreak);
          set({ currentTime: prevBreak });
          emitPlaybackState();
          notify(
            `Long-Listen Skip → Break #${breakNum} (${formatBreakTimestamp(prevBreak)})`
          );
          return;
        }
      }
      if (currentTime > 3) {
        audioEngine.seek(0);
        set({ currentTime: 0 });
        return;
      }
      clearPendingAutoQueueRerank();
      clearActiveAutoMixTransition();
      const safeQueueIndex = Math.max(0, Math.min(queue.length - 1, queueIndex));
      const prevIdx = (safeQueueIndex - 1 + queue.length) % queue.length;
      dispatchSkip(queue[prevIdx], queue, prevIdx, shouldMixSkip);
    },

    instantSkipNow: () => {
      clearPendingMultiSkip();
      const s = get();
      const target = s.smartSkipTarget;
      clearSmartSkipGuard();
      if (isAndroidTauriRuntime() && s.currentTrack?.source !== "local_private") {
        sendAutoTransport("instant_skip");
        return;
      }
      clearActiveAutoMixTransition();
      if (target) {
        const idx =
          s.queue[target.queueIndex]?.id === target.trackId
            ? target.queueIndex
            : s.queue.findIndex((t) => t.id === target.trackId);
        const trackObj = idx >= 0 ? s.queue[idx] : s.currentTrack;
        if (trackObj) {
          get().playTrack(trackObj, s.queue, idx >= 0 ? idx : s.queueIndex, false, false);
        }
      }
    },

    seek: (sec) => {
      const s = get();
      if (!Number.isFinite(sec)) return;
      touchInteraction();
      if (sec <= s.currentTime - 10) {
        hadSeekBackInSession = true;
      }
      const remoteTarget = getActiveRemoteConnectDeviceId(s);
      if (remoteTarget) {
        const remoteDur = s.remotePlaybackState?.durationSec || sec;
        const clampedRemote = Math.max(0, Math.min(remoteDur || sec, sec));
        s.sendRemoteCommand({
          targetDeviceId: remoteTarget,
          command: "seek",
          positionMs: Math.round(clampedRemote * 1000),
        });
        return;
      }
      const current = s.currentTrack;
      if (!current) return;
      if (s.jamSession) {
        const canControl =
          s.jamRole === "host" || s.jamSession.permissions.guestCanControlPlayback;
        if (!canControl) return;
      }
      const dur = Math.max(s.duration || 0, current.durationSecs || 0);
      const clamped = dur > 0 ? Math.max(0, Math.min(dur, sec)) : Math.max(0, sec);
      if (isAndroidTauriRuntime() && current.source !== "local_private") {
        set({ currentTime: clamped });
        sendAutoSeek(clamped);
      } else {
        audioEngine.seek(sec);
        set({ currentTime: clamped });
      }
      if (s.jamSession) {
        s.jamPlaybackCommand("seek", Math.round(clamped * 1000));
      }
      emitPlaybackState();
      maybeSubmitScrobble(get, set, clamped, dur);
      get().broadcastPlaybackState();
    },

    setVolume: (volume) => {
      if (!Number.isFinite(volume)) return;
      const clamped = Math.max(0, Math.min(1, volume));
      const s = get();
      const remoteTarget = getActiveRemoteConnectDeviceId(s);
      if (remoteTarget) {
        s.sendRemoteCommand({
          targetDeviceId: remoteTarget,
          command: "set_volume",
          volume: Math.round(clamped * 100),
        });
        return;
      }
      audioEngine.setVolume(clamped);
      schedulePersistVolume(clamped);
      set({ volume: clamped });
      get().broadcastPlaybackState();
    },

    shuffleUpcomingOnce: () => {
      clearPendingAutoQueueRerank();
      const s = get();
      if (s.queue.length <= 1) return;
      const safeIdx = Math.max(0, Math.min(s.queue.length - 1, s.queueIndex));
      // IRONCLAD RULE: history = queue[0..safeIdx] (already-played + current track) is NEVER touched!
      const history = s.queue.slice(0, safeIdx + 1);
      const upcoming = s.queue.slice(safeIdx + 1);
      if (upcoming.length <= 1) return;
      const copy = [...upcoming];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      set({
        queue: [...history, ...copy],
        queueIndex: safeIdx,
        shuffleMode: "off",
        shuffle: false,
        shuffleOrder: [],
        shuffleCursor: 0,
      });
      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: false });
      emitQueueUpdated();
      if (isAndroidTauriRuntime()) {
        sendAutoShuffle(false);
      }
    },

    setShuffleMode: (nextMode) => {
      clearPendingAutoQueueRerank();
      const s = get();
      const nextShuffle = nextMode !== "off";
      const safeIdx =
        s.queue.length > 0 ? Math.max(0, Math.min(s.queue.length - 1, s.queueIndex)) : 0;

      // IRONCLAD RULE: history = queue[0..safeIdx] (already-played + current track) is NEVER touched!
      const history = s.queue.length > 0 ? s.queue.slice(0, safeIdx + 1) : [];
      const upcoming = s.queue.length > safeIdx + 1 ? s.queue.slice(safeIdx + 1) : [];

      if (nextShuffle) {
        const savedUnshuffled = s.unshuffledQueue ?? [...s.queue];
        let nextUpcoming = upcoming;
        if (upcoming.length > 1) {
          if (nextMode === "smart") {
            const currentAnchor = history[history.length - 1];
            const pool = currentAnchor ? [currentAnchor, ...upcoming] : upcoming;
            const smartOrder = buildSmartShuffleOrder(pool, currentAnchor ? 0 : -1, {
              artists: s.artists,
              mode: s.smartQueueMode,
            });
            nextUpcoming = currentAnchor
              ? smartOrder.filter((i) => i !== 0).map((i) => pool[i]).filter(Boolean)
              : smartOrder.map((i) => pool[i]).filter(Boolean);
          } else {
            const copy = [...upcoming];
            for (let i = copy.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [copy[i], copy[j]] = [copy[j], copy[i]];
            }
            nextUpcoming = copy;
          }
        }
        set({
          queue: [...history, ...nextUpcoming],
          queueIndex: safeIdx,
          unshuffledQueue: savedUnshuffled,
          shuffleMode: nextMode,
          shuffle: true,
          shuffleOrder: [],
          shuffleCursor: 0,
        });
      } else {
        // Turn Smart Shuffle OFF cleanly while keeping the current linear queue intact
        // (never jumps tracks or shuffles played songs back into the queue)
        set({
          queue: s.queue,
          queueIndex: safeIdx,
          unshuffledQueue: null,
          shuffleMode: "off",
          shuffle: false,
          shuffleOrder: [],
          shuffleCursor: 0,
        });
      }
      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: false });
      emitQueueUpdated();
      if (isAndroidTauriRuntime()) {
        sendAutoShuffle(nextShuffle);
      }
    },

    toggleShuffle: () => {
      const s = get();
      const curMode = resolveEffectiveShuffleMode(s);
      const nextMode: ShuffleMode =
        curMode === "off" ? "smart" : curMode === "smart" ? "random" : "off";
      audioEngine.setShuffleEnabled(nextMode !== "off");
      get().setShuffleMode(nextMode);
    },

    playShuffled: (tracks, mode = "smart") => {
      if (!tracks || tracks.length === 0) return;
      touchInteraction();
      const order =
        mode === "smart"
          ? buildSmartShuffleOrder(tracks, -1, {
              artists: get().artists,
              mode: get().smartQueueMode,
            })
          : buildShuffleOrder(tracks.length, Math.floor(Math.random() * tracks.length));
      const shuffledQueue = order.map((i) => tracks[i]).filter(Boolean);
      const taggedPl = peekPlaylistPlaybackQueue(tracks);
      if (taggedPl) {
        registerPlaylistPlaybackQueue(shuffledQueue, taggedPl);
      }
      const startTrack = shuffledQueue[0] ?? tracks[0];
      const stBefore = get();
      get().playTrack(startTrack, shuffledQueue, 0);
      const plId = inferAndSetFlowSeedContext(startTrack, shuffledQueue, stBefore, true);
      const effTransition = syncEffectiveTransitionForPlaylist(plId, get().userTransitionMode);
      set({
        activeFlowPlaylistId: plId,
        transitionMode: effTransition,
        unshuffledQueue: [...tracks],
        shuffleMode: mode,
        shuffle: true,
        shuffleOrder: [],
        shuffleCursor: 0,
      });
      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: false });
      if (isAndroidTauriRuntime()) {
        sendAutoShuffle(true);
      }
    },

    cycleRepeatMode: () => {
      const order: RepeatMode[] = ["off", "all", "one"];
      const next = order[(order.indexOf(get().repeatMode) + 1) % order.length];
      syncRepeatModeToEngine(next);
      set({ repeatMode: next });
      get().syncUpcomingNextTrack({ triggerPreCache: false, syncAndroid: false });
      if (isAndroidTauriRuntime()) {
        sendAutoRepeat(next);
      }
    },

    toggleInfiniteQueue: () => {
      const next = !get().infiniteQueue;
      persistInfiniteQueue(next);
      set({ infiniteQueue: next });
      if (next) {
        get().ensureInfiniteQueueAhead();
      }
    },

    ensureInfiniteQueueAhead: () => {
      const {
        jamSession,
        infiniteQueue,
        repeatMode,
        queue,
        queueIndex,
        tracks,
        currentTrack,
        relatedTracks,
        serverConfig,
        streamingQuality,
        streamFormat,
      } = get();
      if (jamSession || !infiniteQueue || repeatMode !== "off") return;
      const st = get();
      const effShuffleMode = resolveEffectiveShuffleMode(st);
      // Strict Playlist Pool: never inject outside tracks mid-playlist while Smart Shuffle is active
      if (effShuffleMode === "smart" && queueIndex + 1 < queue.length) {
        return;
      }
      const remainingAfterCurrent = queue.length - 1 - queueIndex;
      if (queue.length === 0 || remainingAfterCurrent > 3) return;
      if (
        ((st as { totalTrackCount?: number }).totalTrackCount || tracks.length) <= 1 ||
        currentTrack?.durationSecs === 0
      )
        return;

      const tailSeed = queue[queue.length - 1] ?? currentTrack ?? null;
      const tailSonic = mergeSonicMatches(
        getCachedSonicMatches(tailSeed?.id),
        relatedTracks
      );
      const client = getActiveSubsonicClient();
      // Warm AudioMuse-AI sonic matches for the tail track in the background so the next batch chains seamlessly
      if (
        tailSeed &&
        tailSeed.source !== "local_private" &&
        client &&
        !serverConfig.demoMode &&
        getCachedSonicMatches(tailSeed.id).length === 0
      ) {
        client
          .getSimilarSongs(tailSeed.id, 24)
          .then((sim) => {
            if (sim.length > 0) {
              cacheSonicMatches(
                tailSeed.id,
                sim.filter((t) => t.id !== tailSeed.id)
              );
            }
          })
          .catch(() => {});
      }

      const batch = buildInfiniteQueueBatch(
        tailSeed,
        tracks,
        queue,
        tailSonic,
        12,
        get().smartQueueMode,
        get().artists
      );
      if (batch.length === 0) return;
      markAutoQueued(batch);

      const prefs = {
        streamingQuality,
        streamFormat,
      };
      const firstNext = batch[0];
      const resolvedNext: Track =
        firstNext.source === "navidrome" && client && !serverConfig.demoMode
          ? {
              ...firstNext,
              streamUrl: resolveTrackStreamUrl(firstNext, client, prefs) ?? firstNext.streamUrl,
            }
          : firstNext;

      const extendedQueue = [...queue, resolvedNext, ...batch.slice(1)];
      set({ queue: extendedQueue });
      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: true });
    },

    setTransitionMode: (transitionMode) => {
      const resolved: TransitionMode =
        IS_GAMIFY_LITE && transitionMode === "myxer" ? "auto_mix" : transitionMode;
      audioEngine.setTransitionMode(resolved);
      persistTransitionMode(resolved);
      set({
        userTransitionMode: resolved,
        transitionMode: resolved,
        nextMyxerPreview: audioEngine.getNextMyxerPreview(),
      });
    },

    setMyxerPreset: (preset) => {
      audioEngine.setMyxerPreset(preset);
      set({
        myxerPreset: preset,
        nextMyxerPreview: audioEngine.getNextMyxerPreview(),
      });
    },

    setMyxerTuning: (patch) => {
      const next = audioEngine.setMyxerTuning(patch);
      set({
        myxerTuning: next,
        nextMyxerPreview: audioEngine.getNextMyxerPreview(),
      });
    },

    setGamifyMixPlusEnabled: (enabled) => {
      const resolved = IS_GAMIFY_LITE ? false : setGamifyMixPlusEnabledStorage(enabled);
      (
        audioEngine as { setGamifyMixPlusEnabled?: (v: boolean) => void }
      ).setGamifyMixPlusEnabled?.(resolved);
      set({
        gamifyMixPlusEnabled: resolved,
        nextMyxerPreview: audioEngine.getNextMyxerPreview(),
      });
      if (resolved) {
        void hydrateGamifaiCacheFromIdb().then(() => {
          const s = get();
          const targets = [...s.queue, ...s.tracks];
          if (targets.length === 0) return;
          const cfg =
            !s.serverConfig.companionUrl && s.gciToolsetEnabled
              ? { ...s.serverConfig, companionUrl: "http://127.0.0.1:4534" }
              : s.serverConfig;
          void prefetchGamifaiProfiles(cfg, targets, { enqueueMissing: true });
        });
      }
    },

    applyPlaylistTransitionOverride: (playlistId) => {
      const s = get();
      const effective = syncEffectiveTransitionForPlaylist(playlistId, s.userTransitionMode);
      set({ transitionMode: effective });
      return effective;
    },

    quickSteerQueueTrack: (targetTrack, direction, overrideQueue, overrideActiveIndex) => {
      const s = get();
      const baseQueue = overrideQueue ?? s.queue;
      const rawIdx = overrideActiveIndex ?? s.queueIndex;
      const safeIdx =
        baseQueue.length > 0 ? Math.max(0, Math.min(baseQueue.length - 1, rawIdx)) : -1;
      const tail = safeIdx >= 0 ? baseQueue.slice(safeIdx + 1) : baseQueue;
      const pinnedIds = buildPinnedTailIds(tail, false);
      const anchor = (safeIdx >= 0 ? baseQueue[safeIdx] : null) ?? s.currentTrack ?? null;
      const sonicMatches = mergeSonicMatches(s.relatedTracks, getCachedSonicMatches(anchor?.id));
      const reranked = quickSteerAndRerankFlowTail(baseQueue, safeIdx, targetTrack, direction, {
        manualTrackIds: pinnedIds,
        sonicMatches,
        mode: s.smartQueueMode,
        catalog: s.tracks,
        artists: s.artists,
      });
      set({
        queue: reranked,
        ...(safeIdx >= 0 ? { queueIndex: safeIdx } : {}),
        shuffleOrder: [],
        shuffleCursor: 0,
      });
      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: true });
      emitQueueUpdated();
      return reranked;
    },

    previewAutoMixNow: () => {
      const cur = get().transitionMode;
      const previewMode = cur === "myxer" ? "myxer" : "auto_mix";
      audioEngine.setTransitionMode(previewMode);
      set({ transitionMode: previewMode });
      audioEngine.previewAutoMixNow();
    },

    playNext: (track) => {
      const s = get();
      manualQueuedTrackIds.add(track.id);
      autoQueuedTrackIds.delete(track.id);
      if (s.jamSession && s.jamRole === "host" && track.source !== "local_private") {
        s.jamAddNext(track);
      }
      set((st) => {
        const next = [...st.queue];
        const insertAt =
          next.length === 0 ? 0 : Math.max(0, Math.min(next.length, st.queueIndex + 1));
        next.splice(insertAt, 0, track);
        return { queue: next, shuffleOrder: [], shuffleCursor: 0 };
      });
      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: true });
      emitQueueUpdated();
    },

    addToQueue: (track) => {
      const s = get();
      manualQueuedTrackIds.add(track.id);
      autoQueuedTrackIds.delete(track.id);
      if (s.jamSession && track.source !== "local_private") {
        s.jamAddToQueue(track);
      }
      set((st) => ({
        queue: [...st.queue, track],
        shuffleOrder: [],
        shuffleCursor: 0,
      }));
      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: true });
      emitQueueUpdated();
    },

    queueAdventureToTrack: (targetTrack, intermediateCount = 5) => {
      const s = get();
      const current = s.currentTrack;
      if (!current || !targetTrack || current.id === targetTrack.id) {
        return 0;
      }

      const desiredSteps = Math.max(0, Math.min(20, Math.round(intermediateCount)));

      // Gather candidate pool from library, relatedTracks, and cached AudioMuse-AI sonic matches,
      // strictly excluding DontRecommend tracks/artists and duplicates.
      const seenIds = new Set<string>([current.id, targetTrack.id]);
      const candidates: Track[] = [];
      const addCandidate = (t: Track | undefined) => {
        if (!t || !t.id || seenIds.has(t.id)) return;
        if (isDontRecommendTrack(t.id) || isDontRecommendArtist(t.artist)) return;
        seenIds.add(t.id);
        candidates.push(t);
      };

      // Prioritize cached AudioMuse-AI matches around start & target, then relatedTracks & library
      const tracksById = new Map<string, Track>();
      for (const t of s.tracks) tracksById.set(t.id, t);
      for (const t of s.relatedTracks) tracksById.set(t.id, t);

      for (const match of [
        ...getCachedSonicMatches(current.id),
        ...getCachedSonicMatches(targetTrack.id),
      ]) {
        addCandidate(tracksById.get(match.id) ?? match);
      }
      for (const t of s.relatedTracks) addCandidate(t);
      for (const t of s.tracks) addCandidate(t);

      let bridgeTracks: Track[] = [];
      if (desiredSteps > 0 && candidates.length > 0) {
        try {
          const adventure = generateMultiStopSonicAdventure(
            [current, targetTrack],
            candidates,
            { tracksPerLeg: desiredSteps, maxTotal: desiredSteps + 2 }
          );
          bridgeTracks = adventure.legs[0]?.bridgeTracks ?? [];
        } catch {
          bridgeTracks = candidates.slice(0, desiredSteps);
        }
      }

      const toInsert: Track[] = [...bridgeTracks, targetTrack];
      for (const t of toInsert) {
        manualQueuedTrackIds.add(t.id);
        autoQueuedTrackIds.delete(t.id);
      }

      set((st) => {
        const baseQueue = st.queue.length > 0 ? [...st.queue] : [current];
        const curIdx = st.queue.length > 0 ? Math.max(0, Math.min(baseQueue.length - 1, st.queueIndex)) : 0;
        const insertAt = Math.min(baseQueue.length, curIdx + 1);
        baseQueue.splice(insertAt, 0, ...toInsert);
        return { queue: baseQueue, queueIndex: curIdx, shuffleOrder: [], shuffleCursor: 0 };
      });

      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: true });
      emitQueueUpdated();
      notify(
        `Adventure queued: ${bridgeTracks.length} bridge track${bridgeTracks.length === 1 ? "" : "s"} → ${targetTrack.title}`,
        { tone: "success" }
      );
      return toInsert.length;
    },

    removeFromQueue: (index) => {
      const s = get();
      if (s.jamSession && s.jamRole === "host") {
        if (index === s.queueIndex) {
          s.jamPlaybackCommand("next");
          return;
        }
        const offset = index - s.queueIndex - 1;
        const targetTrack = s.queue[index];
        const jamItem =
          (offset >= 0 ? s.jamSession.queue[offset] : undefined) ??
          (targetTrack
            ? s.jamSession.queue.find((q) => q.trackId === targetTrack.id)
            : undefined);
        if (jamItem) {
          s.jamRemoveFromQueue(jamItem.itemId);
        }
      }
      set((st) => {
        if (index < 0 || index >= st.queue.length) return st;
        const next = [...st.queue];
        next.splice(index, 1);
        const nextIdx = index < st.queueIndex ? st.queueIndex - 1 : st.queueIndex;
        const clampedIdx = next.length === 0 ? 0 : Math.max(0, Math.min(next.length - 1, nextIdx));
        const isCurrentRemoved = index === st.queueIndex;
        return {
          queue: next,
          queueIndex: clampedIdx,
          shuffleOrder: [],
          shuffleCursor: 0,
          currentTrack:
            next.length === 0
              ? null
              : isCurrentRemoved
                ? (next[clampedIdx] ?? null)
                : st.currentTrack,
          ...(isCurrentRemoved
            ? {
                playSessionId: st.playSessionId + 1,
                scrobbledPlaySessionId: null,
                lastAutoEndedPlaySessionId: null,
              }
            : {}),
        };
      });
      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: true });
      emitQueueUpdated();
    },

    clearQueue: () => {
      const s = get();
      clearPendingMultiSkip();
      clearPendingAutoQueueRerank();
      resetFlowLenses();
      manualQueuedTrackIds.clear();
      autoQueuedTrackIds.clear();
      if (s.jamSession && s.jamRole === "host") {
        s.jamClearQueue();
      }
      const current = s.currentTrack;
      const revertedTransition = syncEffectiveTransitionForPlaylist(null, s.userTransitionMode);
      set({
        queue: current ? [current] : [],
        queueIndex: 0,
        shuffleOrder: [],
        shuffleCursor: 0,
        activeFlowPlaylistId: null,
        transitionMode: revertedTransition,
      });
      get().syncUpcomingNextTrack({ triggerPreCache: false, syncAndroid: true });
      emitQueueUpdated();
    },

    shuffleQueue: () => {
      get().setShuffleMode("smart");
    },

    reorderQueue: (fromIndex, toIndex) => {
      const s = get();
      if (
        s.jamSession &&
        s.jamRole === "host" &&
        fromIndex > s.queueIndex &&
        toIndex > s.queueIndex
      ) {
        const jamFrom = fromIndex - s.queueIndex - 1;
        const jamTo = toIndex - s.queueIndex - 1;
        if (
          jamFrom >= 0 &&
          jamTo >= 0 &&
          jamFrom < s.jamSession.queue.length &&
          jamTo < s.jamSession.queue.length
        ) {
          s.jamReorderQueue(jamFrom, jamTo);
        }
      }
      set((st) => {
        const len = st.queue.length;
        if (
          !Number.isInteger(fromIndex) ||
          !Number.isInteger(toIndex) ||
          fromIndex < 0 ||
          fromIndex >= len ||
          toIndex < 0 ||
          toIndex >= len ||
          fromIndex === toIndex
        ) {
          return st;
        }
        const next = [...st.queue];
        const [moved] = next.splice(fromIndex, 1);
        next.splice(toIndex, 0, moved);

        let nextIdx = st.queueIndex;
        if (st.queueIndex === fromIndex) {
          nextIdx = toIndex;
        } else if (fromIndex < st.queueIndex && toIndex >= st.queueIndex) {
          nextIdx = st.queueIndex - 1;
        } else if (fromIndex > st.queueIndex && toIndex <= st.queueIndex) {
          nextIdx = st.queueIndex + 1;
        }

        return {
          queue: next,
          queueIndex: nextIdx,
          shuffleOrder: [],
          shuffleCursor: 0,
        };
      });
      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: true });
      emitQueueUpdated();
    },

    saveQueueSnapshot: (name) => {
      const { queue, queueIndex, savedQueues } = get();
      const trimmed = name.trim() || `Queue ${savedQueues.length + 1}`;
      const snapshot: SavedQueueSnapshot = {
        id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: trimmed,
        trackIds: queue.map((t) => t.id),
        tracks: queue,
        queueIndex,
        createdAt: Date.now(),
      };
      const next = [snapshot, ...savedQueues];
      persistSavedQueues(next);
      set({ savedQueues: next });
      return snapshot;
    },

    restoreQueueSnapshot: (snapshotId) => {
      const { savedQueues, tracks } = get();
      const snap = savedQueues.find((q) => q.id === snapshotId);
      if (!snap) return;

      const trackById = new Map(tracks.map((t) => [t.id, t]));
      let restored = snap.trackIds
        .map((id) => trackById.get(id))
        .filter((t): t is Track => Boolean(t));

      if (restored.length === 0 && snap.tracks && snap.tracks.length > 0) {
        restored = [...snap.tracks];
      }
      if (restored.length === 0) return;

      const clampedIdx = Math.max(0, Math.min(restored.length - 1, snap.queueIndex));
      clearPendingMultiSkip();
      clearPendingAutoQueueRerank();
      resetFlowLenses();
      manualQueuedTrackIds.clear();
      autoQueuedTrackIds.clear();
      const target = restored[clampedIdx];
      const client = getActiveSubsonicClient();
      const prefs = {
        streamingQuality: get().streamingQuality,
        streamFormat: get().streamFormat,
      };
      const resolvedTarget: Track =
        target.source === "navidrome" && client && !get().serverConfig.demoMode
          ? {
              ...target,
              streamUrl: resolveTrackStreamUrl(target, client, prefs) ?? target.streamUrl,
            }
          : target;
      const nextTrackItem = restored[(clampedIdx + 1) % restored.length] ?? null;

      const revertedTransition = syncEffectiveTransitionForPlaylist(null, get().userTransitionMode);
      set((s) => ({
        queue: restored,
        queueIndex: clampedIdx,
        shuffleOrder: [],
        shuffleCursor: 0,
        activeFlowPlaylistId: null,
        transitionMode: revertedTransition,
        currentTrack: resolvedTarget,
        playSessionId: s.playSessionId + 1,
        scrobbledPlaySessionId: null,
        lastAutoEndedPlaySessionId: null,
        isPlaying: false,
        currentTime: 0,
        duration: resolvedTarget.durationSecs,
        activeLyrics: resolvedTarget.syncedLyrics ?? [],
      }));
      void audioEngine.loadAndPlay(resolvedTarget, false);
      audioEngine.preloadNext(nextTrackItem);
    },

    deleteQueueSnapshot: (snapshotId) => {
      const next = get().savedQueues.filter((q) => q.id !== snapshotId);
      persistSavedQueues(next);
      set({ savedQueues: next });
    },

    clearCompletedQueue: () => {
      set((s) => {
        if (s.queue.length === 0) return s;
        const start = Math.max(0, Math.min(s.queue.length - 1, s.queueIndex));
        const trimmed = s.queue.slice(start);
        return {
          queue: trimmed,
          queueIndex: 0,
          shuffleOrder: [],
          shuffleCursor: 0,
        };
      });
      get().syncUpcomingNextTrack({ triggerPreCache: false, syncAndroid: false });
    },

    optimizeUpcomingQueue: () => {
      const s = get();
      if (s.queue.length <= s.queueIndex + 2) return 0;
      const head = s.queue.slice(0, s.queueIndex + 1);
      const upcoming = s.queue.slice(s.queueIndex + 1);
      const anchor = s.currentTrack ?? head[head.length - 1] ?? null;
      const sonicMatches = mergeSonicMatches(s.relatedTracks, getCachedSonicMatches(anchor?.id));
      const optimized = optimizeQueueOrder(anchor, upcoming, sonicMatches);
      const nextQueue = [...head, ...optimized];
      set({
        queue: nextQueue,
        shuffleOrder: [],
        shuffleCursor: 0,
      });
      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: true });
      return optimized.length;
    },

    refreshUpcomingWithSmartMode: (mode) => {
      const s = get();
      s.setSmartQueueMode(mode);
      if (s.jamSession) return 0;

      // When Smart Shuffle is active on a playlist/album, keep history + Track #1 (prebuffered for Smooth Smart Skip)
      // locked and re-order Track #2+ linearly in-place using the new Discovery mode!
      const safeIdx =
        s.queue.length > 0 ? Math.max(0, Math.min(s.queue.length - 1, s.queueIndex)) : 0;
      const effShuffleMode = resolveEffectiveShuffleMode(s);
      if (effShuffleMode === "smart" && s.queue.length > safeIdx + 2) {
        const lockedHistory = s.queue.slice(0, safeIdx + 1);
        const identityOrder = s.queue.map((_, i) => i);
        const rerankedOrder = rerankSmartShuffleOrder(s.queue, identityOrder, safeIdx, {
          artists: s.artists,
          mode,
          frozenBufferCount: 1,
        });
        const rerankedQueue = rerankedOrder.map((i) => s.queue[i]).filter(Boolean);
        const nextQueue = [...lockedHistory, ...rerankedQueue.slice(safeIdx + 1)];
        const movedCount = Math.max(0, nextQueue.length - (safeIdx + 2));
        set({ queue: nextQueue, queueIndex: safeIdx, shuffleOrder: [], shuffleCursor: 0 });
        get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: true });
        emitQueueUpdated();
        return movedCount;
      }

      if (((s as { totalTrackCount?: number }).totalTrackCount || s.tracks.length) <= 1) return 0;
      const seed = s.currentTrack ?? s.queue[safeIdx] ?? null;
      if (!seed) return 0;
      const head = s.queue.length > 0 ? s.queue.slice(0, safeIdx + 1) : [seed];
      const sonicMatches = mergeSonicMatches(s.relatedTracks, getCachedSonicMatches(seed.id));
      const freshBatch = buildInfiniteQueueBatch(
        seed,
        s.tracks,
        head,
        sonicMatches,
        14,
        mode,
        s.artists
      );
      if (freshBatch.length === 0) return 0;
      markAutoQueued(freshBatch);
      const nextQueue = [...head, ...freshBatch];
      set({
        queue: nextQueue,
        shuffleOrder: [],
        shuffleCursor: 0,
      });
      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: true });
      return freshBatch.length;
    },

    rerankUpcomingAutoQueue: () => {
      const s = get();
      if (s.jamSession || s.queue.length === 0) return 0;
      const safeIdx = Math.max(0, Math.min(s.queue.length - 1, s.queueIndex));
      if (s.queue.length <= safeIdx + 2) return 0;

      // IRONCLAD RULE: history = queue[0..safeIdx] (already-played + current track) is NEVER touched!
      const lockedHistory = s.queue.slice(0, safeIdx + 1);
      const effShuffleMode = resolveEffectiveShuffleMode(s);
      if (effShuffleMode === "smart") {
        const identityOrder = s.queue.map((_, i) => i);
        const rerankedOrder = rerankSmartShuffleOrder(s.queue, identityOrder, safeIdx, {
          artists: s.artists,
          mode: s.smartQueueMode,
        });
        const rerankedQueue = rerankedOrder.map((i) => s.queue[i]).filter(Boolean);
        const nextQueue = [...lockedHistory, ...rerankedQueue.slice(safeIdx + 1)];
        const steerableCount = Math.max(
          0,
          nextQueue.length - (safeIdx + 1 + AUTO_QUEUE_FROZEN_BUFFER)
        );
        set({ queue: nextQueue, queueIndex: safeIdx, shuffleOrder: [], shuffleCursor: 0 });
        get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: true });
        emitQueueUpdated();
        return steerableCount;
      }

      const tail = s.queue.slice(safeIdx + 1);
      const pinnedIds = buildPinnedTailIds(tail, false);
      const anchor = s.currentTrack ?? s.queue[safeIdx] ?? null;
      const sonicMatches = mergeSonicMatches(s.relatedTracks, getCachedSonicMatches(anchor?.id));
      const engineMode = loadQueueEngineMode();
      if (engineMode === "server_native") {
        return 0;
      }
      const reRanked =
        engineMode === "gamify_flow"
          ? rerankFlowQueueTail(s.queue, safeIdx, {
              manualTrackIds: pinnedIds,
              sonicMatches,
              sessionDepth: getSessionFeedbackState().sessionTrackDepth,
              mode: s.smartQueueMode,
              catalog: s.tracks,
              artists: s.artists,
            })
          : rerankAutoQueueTail(s.queue, safeIdx, {
              manualTrackIds: pinnedIds,
              sonicMatches,
              sessionDepth: getSessionFeedbackState().sessionTrackDepth,
              mode: s.smartQueueMode,
            });
      const nextQueue = [...lockedHistory, ...reRanked.slice(safeIdx + 1)];
      set({
        queue: nextQueue,
        queueIndex: safeIdx,
        shuffleOrder: [],
        shuffleCursor: 0,
      });
      get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: true });
      emitQueueUpdated();
      return tail.length - pinnedIds.size;
    },

    resetAutoQueueSessionFeedback: () => {
      resetSessionFeedback();
      if (get().infiniteQueue) {
        get().rerankUpcomingAutoQueue();
      }
    },

    pruneQueueByDontRecommend: ({ trackId, artistName }) => {
      const targetTrackId = trackId?.trim() || "";
      const normArtist = artistName?.trim().toLowerCase() || "";
      if (!targetTrackId && !normArtist) return 0;

      const s = get();
      if (s.companionConnected && s.serverConfig.companionUrl) {
        void syncDontRecommendWithCompanion(
          s.serverConfig.companionUrl,
          companionAuthHeaders(s.serverConfig)
        );
      }
      if (s.queue.length === 0) return 0;

      const matchesTrack = (t: Track): boolean => {
        if (targetTrackId && t.id === targetTrackId) return true;
        if (normArtist && (t.artist || "").trim().toLowerCase() === normArtist) return true;
        return false;
      };

      const nextQueue: Track[] = [];
      let removedBeforeCurrent = 0;
      let currentWasPruned = false;

      for (let i = 0; i < s.queue.length; i++) {
        const item = s.queue[i];
        if (matchesTrack(item)) {
          if (i < s.queueIndex) removedBeforeCurrent += 1;
          if (i === s.queueIndex) currentWasPruned = true;
          manualQueuedTrackIds.delete(item.id);
          autoQueuedTrackIds.delete(item.id);
        } else {
          nextQueue.push(item);
        }
      }

      const removedCount = s.queue.length - nextQueue.length;
      if (removedCount === 0) return 0;

      if (nextQueue.length === 0) {
        clearPendingMultiSkip();
        clearPendingAutoQueueRerank();
        clearActiveAutoMixTransition();
        audioEngine.pause();
        set({
          queue: [],
          queueIndex: 0,
          shuffleOrder: [],
          shuffleCursor: 0,
          currentTrack: null,
          isPlaying: false,
          isTransitioning: false,
          autoMixStatus: null,
    nextMyxerPreview: null,
    myxerPreset: audioEngine.getMyxerPreset(),
    myxerTuning: audioEngine.getMyxerTuning(),
          currentTime: 0,
          duration: 0,
        });
        emitPlaybackState();
        emitQueueUpdated();
        return removedCount;
      }

      const nextIndex = Math.max(
        0,
        Math.min(nextQueue.length - 1, s.queueIndex - removedBeforeCurrent)
      );

      if (currentWasPruned) {
        clearPendingMultiSkip();
        clearPendingAutoQueueRerank();
        clearActiveAutoMixTransition();
        const nextTrackItem = nextQueue[nextIndex];
        set({
          queue: nextQueue,
          queueIndex: nextIndex,
          shuffleOrder: [],
          shuffleCursor: 0,
          isTransitioning: false,
          autoMixStatus: null,
    nextMyxerPreview: null,
    myxerPreset: audioEngine.getMyxerPreset(),
    myxerTuning: audioEngine.getMyxerTuning(),
        });
        if (s.isPlaying) {
          get().playTrack(nextTrackItem, nextQueue, nextIndex, false, false);
        } else {
          set({
            currentTrack: nextTrackItem,
            duration: nextTrackItem.durationSecs,
            currentTime: 0,
            playSessionId: s.playSessionId + 1,
            scrobbledPlaySessionId: null,
            lastAutoEndedPlaySessionId: null,
            activeLyrics: nextTrackItem.syncedLyrics ?? [],
            activeLyricsSource: nextTrackItem.syncedLyrics?.length ? "embedded" : null,
          });
          get().syncUpcomingNextTrack({ triggerPreCache: false, syncAndroid: true });
          emitQueueUpdated();
        }
      } else {
        set({
          queue: nextQueue,
          queueIndex: nextIndex,
          shuffleOrder: [],
          shuffleCursor: 0,
        });
        get().syncUpcomingNextTrack({ triggerPreCache: true, syncAndroid: true });
        emitQueueUpdated();
      }

      return removedCount;
    },

    syncUpcomingNextTrack: (options) => {
      const s = get();
      const {
        queue,
        queueIndex,
        repeatMode,
        shuffle,
        currentTrack,
        serverConfig,
        streamingQuality,
        streamFormat,
      } = s;

      let rawNext: Track | null = null;
      if (queue.length > 1 && repeatMode !== "one") {
        if (queueIndex + 1 < queue.length) {
          rawNext = queue[queueIndex + 1] ?? null;
        } else if (repeatMode === "all") {
          rawNext = queue[0] ?? null;
        }
      }

      const client = getActiveSubsonicClient();
      const prefs = { streamingQuality, streamFormat };
      let resolvedNext: Track | null = null;
      if (rawNext) {
        if (rawNext.source === "navidrome" && client && !serverConfig.demoMode) {
          resolvedNext = {
            ...rawNext,
            streamUrl: resolveTrackStreamUrl(rawNext, client, prefs) ?? rawNext.streamUrl,
          };
        } else if (rawNext.source === "downloaded" && !rawNext.streamUrl && client && !serverConfig.demoMode) {
          // Guard against a downloaded track whose blob URL was evicted/revoked
          resolvedNext = {
            ...rawNext,
            source: "navidrome",
            streamUrl: resolveTrackStreamUrl(rawNext, client, prefs) ?? rawNext.streamUrl,
          };
        } else {
          resolvedNext = rawNext;
        }
      }

      audioEngine.preloadNext(resolvedNext);

      // Batch pre-warm Companion ebur128 loudness for the next 5 upcoming tracks
      // so every upcoming song enters standby with exact LUFS locked before frame 0.
      if (!IS_GAMIFY_LITE && queue.length > 1 && repeatMode !== "one") {
        const upcomingBatch = queue.slice(queueIndex + 1, queueIndex + 6);
        if (upcomingBatch.length > 0) {
          void audioEngine.prewarmQueueLoudness(upcomingBatch);
        }
      }

      if (
        options?.syncAndroid &&
        isAndroidTauriRuntime() &&
        currentTrack?.source !== "local_private" &&
        queue.length > 0
      ) {
        sendAutoSyncQueue(queue, queueIndex, {
          shuffle,
          repeatMode,
        });
      }

      if (options?.triggerPreCache) {
        void get().preCacheUpcomingQueue();
      }
    },

    setKaraokeEnabled: (karaokeEnabled) => {
      const { vocalAttenuation, vocalPreset } = get();
      audioEngine.setKaraokeSettings({
        enabled: karaokeEnabled,
        attenuation: vocalAttenuation,
        preset: vocalPreset,
      });
      set({ karaokeEnabled });
    },

    setVocalAttenuation: (amount) => {
      if (!Number.isFinite(amount)) return;
      const clamped = Math.max(0, Math.min(1, amount));
      const vocalPreset: VocalPreset =
        clamped <= 0.05 ? "original" : clamped < 0.9 ? "lead_reduced" : "instrumental";
      audioEngine.setKaraokeSettings({
        enabled: get().karaokeEnabled,
        attenuation: clamped,
        preset: vocalPreset,
      });
      set({ vocalAttenuation: clamped, vocalPreset });
    },

    setVocalPreset: (vocalPreset) => {
      const vocalAttenuation =
        vocalPreset === "original" ? 0 : vocalPreset === "lead_reduced" ? 0.7 : 1.0;
      const karaokeEnabled = vocalPreset !== "original";
      audioEngine.setKaraokeSettings({
        enabled: karaokeEnabled,
        attenuation: vocalAttenuation,
        preset: vocalPreset,
      });
      set({
        vocalPreset,
        vocalAttenuation,
        karaokeEnabled,
      });
    },

    setLyricsOffsetSec: (lyricsOffsetSec) => {
      if (!Number.isFinite(lyricsOffsetSec)) return;
      set({ lyricsOffsetSec });
    },

    setEqModalOpen: (eqModalOpen) => set({ eqModalOpen }),

    updateEqSettings: (patch) => {
      const current = get().eqSettings;
      const next: EqSettings = { ...current, ...patch };
      if (!Number.isFinite(next.preampDb)) {
        next.preampDb = current.preampDb;
      }
      if (!Number.isFinite(next.playbackSpeed) || next.playbackSpeed <= 0) {
        next.playbackSpeed = current.playbackSpeed;
      }
      if (Array.isArray(next.bands)) {
        next.bands = next.bands.map((b, i) =>
          Number.isFinite(b) ? b : (current.bands[i] ?? 0)
        );
      }
      audioEngine.applyEqSettings(next);
      if (typeof localStorage !== "undefined") {
        try {
          localStorage.setItem(EQ_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore
        }
      }
      set({ eqSettings: next });
      gamifyPluginRegistry.emit("dsp:updated", {
        enabled: next.enabled,
        preampDb: next.preampDb,
        playbackSpeed: next.playbackSpeed,
      });
    },

    selectEqPreset: (presetName) => {
      const preset = EQ_PRESETS[presetName];
      if (!preset) return;
      get().updateEqSettings({
        enabled: true,
        preset: presetName,
        preampDb: preset.preampDb,
        bands: [...preset.bands],
      });
    },

    setSleepTimer: (mode) => {
      touchInteraction();
      if (typeof mode === "number" && (!Number.isFinite(mode) || mode <= 0)) {
        return;
      }
      if (mode === "track") {
        // Toggleable modifier: works standalone OR combined with a timed countdown
        // (finishes the current song with a smooth fade-out after time runs out)
        const nextAfterTrack = !get().sleepAfterTrack;
        set({ sleepAfterTrack: nextAfterTrack });
        if (nextAfterTrack && !get().sleepTimerEndsAt) {
          audioEngine.preloadNext(null);
        } else if (!nextAfterTrack) {
          get().syncUpcomingNextTrack();
        }
        return;
      }
      if (sleepTimeoutId !== null && typeof window !== "undefined") {
        window.clearTimeout(sleepTimeoutId);
        sleepTimeoutId = null;
      }
      if (mode === null) {
        set({ sleepTimerEndsAt: null, sleepTimerMinutes: null, sleepAfterTrack: false });
        get().syncUpcomingNextTrack();
        return;
      }
      const ms = mode * 60 * 1000;
      const endsAt = Date.now() + ms;
      set({ sleepTimerEndsAt: endsAt, sleepTimerMinutes: mode });
      if (typeof window !== "undefined") {
        sleepTimeoutId = window.setTimeout(() => {
          sleepTimeoutId = null;
          if (get().sleepAfterTrack) {
            // Timer elapsed with End of Track armed: keep playing current song,
            // prevent AutoMix into next track, and stop smoothly when it finishes.
            audioEngine.preloadNext(null);
            set({
              sleepTimerEndsAt: null,
              sleepTimerMinutes: null,
              sleepAfterTrack: true,
            });
            return;
          }
          audioEngine.pause();
          if (isAndroidTauriRuntime()) {
            sendAutoTransport("pause");
          }
          set({
            isPlaying: false,
            sleepTimerEndsAt: null,
            sleepTimerMinutes: null,
            sleepAfterTrack: false,
          });
          emitPlaybackState();
        }, ms);
      }
    },

    touchUserInteraction: () => {
      touchInteraction();
    },
  };
};
