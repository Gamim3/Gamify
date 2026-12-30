import { audioEngine } from "../../lib/audioEngine";
import { IS_GAMIFY_LITE } from "../../lib/appFlavor";
import {
  detectDevicePlatform,
  resolveLocalDeviceName,
  saveConnectIndependentMode,
  saveCustomDeviceName,
} from "../../lib/deviceIdentity";
import { getNativeBridge } from "../../lib/nativeBridge";
import { castManager, type ManualCastTargetInput } from "../../lib/castManager";
import { resolveEffectiveCompanionBase } from "../../lib/pluginSidecarClient";
import { generateTunableRadio } from "../../lib/radioEngine";
import { notify } from "../useToastStore";
import {
  computeJamPlaybackPositionMs,
  createJamRoom,
  endJamRoomRest,
  joinJamRoom,
  realtimeClient,
  resolveJamMediaUrl,
  rotateJamInvite as rotateJamInviteRest,
  searchJamCatalog,
} from "../../lib/realtimeClient";
import type {
  CastCommandAction,
  CastDiagnostics,
  CastProtocol,
  CastTarget,
  ConnectDevice,
  IngestJob,
  JamHistoryEntry,
  JamParticipant,
  JamPermissions,
  JamQueueItem,
  JamReactionEvent,
  JamRole,
  JamSession,
  JamTrackRef,
  PlaybackSnapshot,
  PlaylistSubscription,
  RealtimeMessage,
  RemoteCommandPayload,
  Track,
  WsStatus,
} from "../../types/music";
import {
  companionAuthHeaders,
  getActiveMusicProvider,
  getActiveSubsonicClient,
  getCachedCompanionSession,
} from "../clientContext";
import type { EmifySliceCreator } from "../types";

const DEVICE_ID_STORAGE_KEY = "emify_device_id_v1";
const INDEPENDENT_MODE_STORAGE_KEY = "gamify_connect_independent_mode";

export interface RemoteDeviceSession {
  deviceId: string;
  snapshot: PlaybackSnapshot;
  startedPlayingAtMs: number;
  lastUpdatedAtMs: number;
}

export function getRemoteSessionKey(
  deviceId: string,
  startedPlayingAtMs: number
): string {
  return `${deviceId}:${startedPlayingAtMs}`;
}

export function selectPrimaryRemoteSession(
  sessions: Record<string, RemoteDeviceSession>,
  ignoredKeys: Record<string, number>,
  localDeviceId: string
): RemoteDeviceSession | null {
  const candidates = Object.values(sessions).filter((entry) => {
    if (!entry.deviceId || entry.deviceId === localDeviceId) return false;
    if (!entry.snapshot.isPlaying) return false;
    const key = getRemoteSessionKey(entry.deviceId, entry.startedPlayingAtMs);
    return !ignoredKeys[key];
  });
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.startedPlayingAtMs !== b.startedPlayingAtMs) {
      return a.startedPlayingAtMs - b.startedPlayingAtMs;
    }
    return a.deviceId.localeCompare(b.deviceId);
  });
  return candidates[0];
}

function resolveInitialConnectIndependentMode(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const saved = window.localStorage.getItem(INDEPENDENT_MODE_STORAGE_KEY);
    if (saved === "false") return false;
    if (saved === "true") return true;
    return true;
  } catch {
    return true;
  }
}

async function resolveTrackById(trackId: string): Promise<Track | null> {
  const cleanId = trackId.trim();
  if (!cleanId) return null;
  try {
    const provider = getActiveMusicProvider() as
      | (ReturnType<typeof getActiveMusicProvider> & {
          getTrack?: (id: string) => Promise<Track | null>;
        })
      | null;
    if (provider && typeof provider.getTrack === "function") {
      const found = await provider.getTrack(cleanId);
      if (found) return found;
    }
  } catch {
    // Fall through to Subsonic client lookup
  }
  try {
    const subClient = getActiveSubsonicClient();
    if (subClient && typeof subClient.getSong === "function") {
      const found = await subClient.getSong(cleanId);
      if (found) return found;
    }
  } catch {
    // Track unavailable remotely
  }
  return null;
}

function getOrCreateLocalDeviceId(): string {
  if (typeof localStorage !== "undefined") {
    try {
      const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
      if (existing) return existing;
      const created = `web-${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(DEVICE_ID_STORAGE_KEY, created);
      return created;
    } catch {
      // ignore storage errors
    }
  }
  return `web-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeDevice(dev: ConnectDevice): ConnectDevice {
  const deviceId = dev.deviceId ?? dev.id ?? "unknown";
  const isActive = dev.isActive ?? dev.active ?? false;
  return {
    ...dev,
    deviceId,
    id: deviceId,
    isActive,
    active: isActive,
    lastSeen: dev.lastSeen ?? Date.now(),
    capabilities: dev.capabilities ?? ["playback", "volume", "queue"],
  };
}

function normalizeCompanionStatus(raw: string): IngestJob["status"] {
  if (raw === "scanning_navidrome") return "scanning";
  if (
    raw === "queued" ||
    raw === "downloading" ||
    raw === "tagging" ||
    raw === "scanning" ||
    raw === "completed" ||
    raw === "failed"
  ) {
    return raw;
  }
  return "queued";
}

function toJamTrackRef(track: JamTrackRef | Track): JamTrackRef {
  if ("trackId" in track) return track;
  return {
    trackId: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    durationSec: track.durationSecs,
    coverUrl: track.coverArtUrl,
    streamUrl: track.streamUrl,
  };
}

function resolveGuestCompanionBase(explicitCompanion?: string): string {
  const trimmed = explicitCompanion?.trim().replace(/\/+$/, "");
  if (trimmed) return trimmed;
  const envUrl = (
    (import.meta as unknown as { env?: { VITE_COMPANION_URL?: string } }).env
      ?.VITE_COMPANION_URL ?? ""
  )
    .trim()
    .replace(/\/+$/, "");
  if (envUrl && envUrl !== "same-origin") return envUrl;
  if (typeof window !== "undefined" && window.location?.origin) {
    return window.location.origin.replace(/\/+$/, "");
  }
  return "";
}

export interface ConnectJamSlice {
  wsStatus: WsStatus;
  wsError: string | null;
  clockOffsetMs: number;
  localDeviceId: string;
  localDeviceName: string;
  connectIndependentMode: boolean;
  devices: ConnectDevice[];
  remotePlaybackState: PlaybackSnapshot | null;
  remoteDeviceSessions: Record<string, RemoteDeviceSession>;
  ignoredRemoteSessionKeys: Record<string, number>;

  castTargets: CastTarget[];
  activeCastTargetId: string | null;
  castDiagnostics: CastDiagnostics | null;
  castError: string | null;
  castScanning: boolean;

  jamSession: JamSession | null;
  jamRole: JamRole;
  jamHostToken: string | null;
  jamGuestToken: string | null;
  jamInvitePath: string | null;
  jamParticipantId: string | null;
  jamParticipantToken: string | null;
  jamEndedReason: "kicked" | "ended" | null;
  jamError: string | null;
  jamInfiniteQueue: boolean;
  jamReactions: JamReactionEvent[];
  jamHistory: JamHistoryEntry[];

  // Legacy compatibility aliases
  jamRoomCode: string | null;
  jamPartyRemoteOnly: boolean;

  ingestJobs: IngestJob[];
  subscriptions: PlaylistSubscription[];

  connectRealtime: (urlOverride?: string) => void;
  disconnectRealtime: () => void;
  setLocalDeviceName: (name: string) => void;
  setConnectIndependentMode: (enabled: boolean) => void;
  handleRealtimeMessage: (msg: RealtimeMessage) => void;
  transferPlayback: (targetDeviceId: string) => void;
  sendRemoteCommand: (cmd: RemoteCommandPayload) => void;
  broadcastPlaybackState: () => void;
  copyRemoteQueueHere: (deviceId?: string) => Promise<boolean>;
  ignoreRemoteSession: (deviceId: string) => void;

  scanCastTargets: () => Promise<void>;
  addManualCastTarget: (target: {
    name: string;
    protocol: CastProtocol;
    host: string;
    port: number;
    descriptionUrl?: string;
  }) => Promise<CastTarget | null>;
  castToTarget: (targetId: string, action?: CastCommandAction) => Promise<void>;
  castControl: (
    targetId: string,
    action: CastCommandAction,
    opts?: {
      trackId?: string;
      positionMs?: number;
      volume?: number;
      isUnitVolume?: boolean;
    }
  ) => Promise<void>;
  clearCastError: () => void;

  createJamSession: (partyRemoteOnly?: boolean) => Promise<JamSession | null>;
  sendJamReaction: (emoji: string) => void;
  loadJamHistory: () => Promise<JamHistoryEntry[]>;
  deleteJamHistoryEntry: (id: string) => Promise<void>;
  exportJamTracksToPlaylist: (name: string, trackIds: string[]) => Promise<boolean>;
  joinJamSession: (
    code: string,
    displayName?: string,
    guestToken?: string
  ) => Promise<JamSession | null>;
  leaveJamSession: () => void;
  endJamSession: () => void;
  rotateJamInvite: () => Promise<string | null>;
  jamAddToQueue: (track: JamTrackRef | Track) => void;
  jamAddNext: (track: JamTrackRef | Track) => void;
  jamPlayNow: (track: JamTrackRef | Track, extraTracks?: Array<JamTrackRef | Track>) => void;
  jamClearQueue: () => void;
  jamAddTracksBatch: (tracks: Array<JamTrackRef | Track>) => number;
  toggleJamInfiniteQueue: () => void;
  ensureJamInfiniteQueueAhead: () => Promise<void>;
  jamVoteTrack: (itemId: string) => void;
  jamVoteSkip: () => void;
  publishJamLyrics: (
    trackId: string,
    lines: Array<{ timeMs: number; text: string }>,
    synced?: boolean
  ) => Promise<boolean>;
  jamReorderQueue: (fromIndex: number, toIndex: number) => void;
  jamRemoveFromQueue: (itemId: string) => void;
  jamLockQueue: (locked?: boolean) => void;
  jamPlaybackCommand: (
    action: "play" | "pause" | "seek" | "next",
    positionMs?: number
  ) => void;
  jamUpdatePermissions: (permissions: Partial<JamPermissions>) => void;
  jamKickParticipant: (participantId: string) => void;
  searchJamTracks: (query: string) => Promise<JamTrackRef[]>;
  clearJamError: () => void;

  // Legacy aliases
  selectConnectDevice: (deviceId?: string) => void;
  startJam: (partyRemoteOnly: boolean) => void;
  leaveJam: () => void;

  uploadFileToCompanion: (file: File) => Promise<void>;
  refreshCompanionData: () => Promise<void>;
  deleteSubscription: (id: string) => Promise<void>;
  cancelIngestJob: (jobId: string) => Promise<void>;
  cancelAllIngestJobs: () => Promise<void>;
}

export const createConnectJamSlice: EmifySliceCreator<ConnectJamSlice> = (
  set,
  get
) => {
  type PendingJamCommand =
    | { kind: "add"; itemId: string }
    | { kind: "other" };

  const pendingJamCommands: PendingJamCommand[] = [];
  const PLAYBACK_STATE_BROADCAST_MIN_INTERVAL_MS = 1500;
  let lastPlaybackBroadcastAtMs = 0;
  let lastPlaybackBroadcastTrackId: string | undefined = undefined;
  let lastPlaybackBroadcastIsPlaying: boolean | undefined = undefined;
  let hostJamWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  let lastPublishedHostLyricsKey: string | null = null;

  const stopHostJamWatchdog = () => {
    if (hostJamWatchdogTimer !== null) {
      clearInterval(hostJamWatchdogTimer);
      hostJamWatchdogTimer = null;
    }
  };

  const ensureHostJamWatchdog = () => {
    if (hostJamWatchdogTimer !== null) return;
    hostJamWatchdogTimer = setInterval(() => {
      const st = get();
      if (st.jamRole !== "host" || !st.jamSession) {
        stopHostJamWatchdog();
        return;
      }
      if (
        !st.serverConfig.demoMode &&
        Boolean(st.serverConfig.companionUrl?.trim()) &&
        realtimeClient.getStatus() === "disconnected"
      ) {
        st.connectRealtime();
      }
    }, 4000);
  };

  const clearPendingJamAdds = () => {
    for (let i = pendingJamCommands.length - 1; i >= 0; i--) {
      if (pendingJamCommands[i].kind === "add") {
        pendingJamCommands.splice(i, 1);
      }
    }
  };

  const clearAllPendingJamCommands = () => {
    pendingJamCommands.length = 0;
  };

  const popFailedJamAddItemId = (errorCode: string): string | undefined => {
    if (errorCode === "track_not_found" || errorCode === "queue_full") {
      for (let i = 0; i < pendingJamCommands.length; i++) {
        const cmd = pendingJamCommands[i];
        if (cmd.kind === "add") {
          pendingJamCommands.splice(i, 1);
          return cmd.itemId;
        }
      }
      return undefined;
    }
    if (errorCode === "invalid_index" || errorCode === "item_not_found") {
      for (let i = pendingJamCommands.length - 1; i >= 0; i--) {
        if (pendingJamCommands[i].kind === "other") {
          pendingJamCommands.splice(i, 1);
          break;
        }
      }
      return undefined;
    }
    const last = pendingJamCommands.pop();
    if (last?.kind === "add") {
      return last.itemId;
    }
    return undefined;
  };

  const buildRealtimeHandlers = () => ({
    onStatusChange: (status: WsStatus) => {
      set({ wsStatus: status });
    },
    onClockOffset: (clockOffsetMs: number) => {
      set({ clockOffsetMs });
    },
    onRawMessage: (msg: RealtimeMessage) => {
      get().handleRealtimeMessage(msg);
    },
    onError: (err: { code: string; message: string; fatal: boolean }) => {
      if (err.code === "auth_failed") {
        const st = get();
        const isGuestContext =
          st.sessionStatus === "guest_jam" ||
          Boolean(st.guestJamCode || st.jamRoomCode);
        set({
          wsStatus: "error",
          wsError: err.message,
          ...(isGuestContext ? { jamError: err.message } : {}),
        });
      }
    },
  });

  const resetJamState = () => {
    stopHostJamWatchdog();
    lastPublishedHostLyricsKey = null;
    clearAllPendingJamCommands();
    return {
      jamSession: null,
      jamRole: "none" as JamRole,
      jamRoomCode: null,
      jamPartyRemoteOnly: false,
      jamHostToken: null,
      jamGuestToken: null,
      jamInvitePath: null,
      jamParticipantId: null,
      jamParticipantToken: null,
      jamEndedReason: null,
      jamError: null,
    };
  };

  return {
    wsStatus: "disconnected",
    wsError: null,
    clockOffsetMs: 0,
    localDeviceId: getOrCreateLocalDeviceId(),
    localDeviceName: resolveLocalDeviceName(),
    connectIndependentMode: resolveInitialConnectIndependentMode(),
    devices: [],
    remotePlaybackState: null,
    remoteDeviceSessions: {},
    ignoredRemoteSessionKeys: {},

    castTargets: [],
    activeCastTargetId: null,
    castDiagnostics: null,
    castError: null,
    castScanning: false,

    jamSession: null,
    jamRole: "none",
    jamHostToken: null,
    jamGuestToken: null,
    jamInvitePath: null,
    jamParticipantId: null,
    jamParticipantToken: null,
    jamEndedReason: null,
    jamError: null,
    jamReactions: [],
    jamHistory: [],
    jamInfiniteQueue: (() => {
      if (typeof localStorage === "undefined") return false;
      try {
        return localStorage.getItem("gamify_jam_infinite_queue_v1") === "1";
      } catch {
        return false;
      }
    })(),

    jamRoomCode: null,
    jamPartyRemoteOnly: false,

    ingestJobs: [],
    subscriptions: [],

    connectRealtime: (urlOverride) => {
      const s = get();
      const rawBase =
        urlOverride?.trim() || s.serverConfig.companionUrl?.trim();
      if (!rawBase || typeof WebSocket === "undefined") {
        return;
      }

      const isGuest = s.sessionStatus === "guest_jam";
      const platform = detectDevicePlatform();
      const deviceName = s.localDeviceName || resolveLocalDeviceName();

      const doConnect = (resolvedName: string) => {
        const currentConfig = get().serverConfig;
        const cachedSession = !isGuest
          ? getCachedCompanionSession(currentConfig, rawBase)
          : null;
        realtimeClient.connect(
          {
            companionUrl: rawBase,
            deviceId: get().localDeviceId,
            deviceName: resolvedName,
            platform,
            sessionToken: cachedSession?.token || undefined,
            user: !isGuest ? currentConfig.username || undefined : undefined,
            password: !isGuest ? currentConfig.password || undefined : undefined,
            guestToken: isGuest
              ? get().jamParticipantToken || get().guestJamToken || undefined
              : undefined,
            roomCode: get().jamRoomCode || get().guestJamCode || undefined,
          },
          buildRealtimeHandlers()
        );
      };

      // On Tauri desktop, resolve OS hostname asynchronously once if user hasn't set a custom name
      const bridge = getNativeBridge();
      if (bridge.deviceInfo?.getHostname) {
        void bridge.deviceInfo
          .getHostname()
          .then((host) => {
            const refreshed = resolveLocalDeviceName(host);
            if (refreshed && refreshed !== get().localDeviceName) {
              set({ localDeviceName: refreshed });
            }
            doConnect(refreshed || deviceName);
          })
          .catch(() => doConnect(deviceName));
      } else {
        doConnect(deviceName);
      }
    },

    disconnectRealtime: () => {
      lastPlaybackBroadcastAtMs = 0;
      lastPlaybackBroadcastTrackId = undefined;
      lastPlaybackBroadcastIsPlaying = undefined;
      realtimeClient.disconnect();
      set({
        wsStatus: "disconnected",
        wsError: null,
        remoteDeviceSessions: {},
      });
    },

    setLocalDeviceName: (name) => {
      const saved = saveCustomDeviceName(name);
      const nextName = saved || resolveLocalDeviceName();
      set((s) => ({
        localDeviceName: nextName,
        devices: s.devices.map((d) =>
          (d.deviceId ?? d.id) === s.localDeviceId ? { ...d, name: nextName } : d
        ),
      }));
      if (get().wsStatus === "connected") {
        get().connectRealtime();
      }
    },

    setConnectIndependentMode: (enabled) => {
      saveConnectIndependentMode(enabled);
      set({
        connectIndependentMode: enabled,
        ...(enabled ? { remotePlaybackState: null } : {}),
      });
    },

    broadcastPlaybackState: () => {
      const s = get();
      if (s.wsStatus !== "connected") return;
      if (!s.connectIndependentMode) {
        const activeDev = s.devices.find((d) => d.isActive ?? d.active);
        const activeId = activeDev
          ? (activeDev.deviceId ?? activeDev.id)
          : s.localDeviceId;
        if (activeId && activeId !== s.localDeviceId) return;
      }
      const nowMs = Date.now();
      const trackId = s.currentTrack?.id;
      const isPlaying = s.isPlaying;
      const stateChanged =
        trackId !== lastPlaybackBroadcastTrackId ||
        isPlaying !== lastPlaybackBroadcastIsPlaying;
      if (
        !stateChanged &&
        lastPlaybackBroadcastAtMs > 0 &&
        nowMs >= lastPlaybackBroadcastAtMs &&
        nowMs - lastPlaybackBroadcastAtMs < PLAYBACK_STATE_BROADCAST_MIN_INTERVAL_MS
      ) {
        return;
      }
      lastPlaybackBroadcastAtMs = nowMs;
      lastPlaybackBroadcastTrackId = trackId;
      lastPlaybackBroadcastIsPlaying = isPlaying;

      realtimeClient.send({
        type: "playback_state",
        sourceDeviceId: s.localDeviceId,
        activeDeviceId: s.localDeviceId,
        trackId,
        title: s.currentTrack?.title,
        artist: s.currentTrack?.artist,
        album: s.currentTrack?.album,
        durationSec: s.duration || s.currentTrack?.durationSecs || 0,
        positionMs: Math.round(s.currentTime * 1000),
        isPlaying,
        volume: Math.round(s.volume * 100),
        shuffle: s.shuffle,
        repeatMode: s.repeatMode,
        queueTrackIds: (() => {
          const start = Math.max(0, s.queueIndex - 5);
          return s.queue.slice(start, start + 60).map((t) => t.id);
        })(),
        serverTsMs: nowMs,
      });
    },

    handleRealtimeMessage: (msg) => {
      switch (msg.type) {
        case "auth_ack":
          if (msg.ok) {
            set({
              wsStatus: "connected",
              wsError: null,
              clockOffsetMs: msg.serverTsMs - Date.now(),
            });
          } else {
            const st = get();
            const isGuestContext =
              st.sessionStatus === "guest_jam" ||
              Boolean(st.guestJamCode || st.jamRoomCode);
            const errMsg = msg.error || "Realtime authentication failed";
            set({
              wsStatus: "error",
              wsError: errMsg,
              ...(isGuestContext ? { jamError: errMsg } : {}),
            });
          }
          break;

        case "pong": {
          const now = Date.now();
          const serverTs =
            typeof msg.serverTsMs === "number" ? msg.serverTsMs : now;
          const rttMs = Math.max(0, now - msg.clientTsMs);
          const clockOffsetMs = Math.round(serverTs - (msg.clientTsMs + rttMs / 2));
          set({ clockOffsetMs });
          break;
        }

        case "device_list": {
          const nextDevices = msg.devices.map(normalizeDevice);
          const onlineIds = new Set(
            nextDevices.map((d) => d.deviceId ?? d.id).filter(Boolean)
          );
          const curState = get();
          const curRemote = curState.remotePlaybackState;
          const remoteStillOnline =
            !curRemote?.activeDeviceId ||
            onlineIds.has(curRemote.activeDeviceId);
          const nextSessions: Record<string, RemoteDeviceSession> = {};
          for (const [devId, session] of Object.entries(
            curState.remoteDeviceSessions
          )) {
            if (onlineIds.has(devId)) {
              nextSessions[devId] = session;
            }
          }
          set({
            devices: nextDevices,
            remoteDeviceSessions: nextSessions,
            ...(remoteStillOnline ? {} : { remotePlaybackState: null }),
          });
          break;
        }

        case "device_announce": {
          const incoming = normalizeDevice(msg.device);
          set((s) => {
            const exists = s.devices.some(
              (d) => (d.deviceId ?? d.id) === incoming.deviceId
            );
            return {
              devices: exists
                ? s.devices.map((d) =>
                    (d.deviceId ?? d.id) === incoming.deviceId ? incoming : d
                  )
                : [...s.devices, incoming],
            };
          });
          break;
        }

        case "cast_targets":
          set({
            castTargets: msg.targets,
            castDiagnostics: msg.diagnostics ?? get().castDiagnostics,
          });
          break;

        case "jam_state_sync": {
          clearPendingJamAdds();
          const s = get();
          // Ignore stale/out-of-order jam_state_sync packets for the same room so rapid host
          // skips never bounce listeners or host onto an older track.
          const prevRoomCode = s.jamSession?.roomCode ?? null;
          const incomingAnchorTs = msg.serverTsMs ?? 0;
          const prevAnchorTs = s.jamSession?.anchorServerTsMs ?? 0;
          if (
            prevRoomCode === msg.session.roomCode &&
            incomingAnchorTs > 0 &&
            prevAnchorTs > 0 &&
            incomingAnchorTs + 150 < prevAnchorTs &&
            msg.session.currentTrack?.trackId !== s.jamSession?.currentTrack?.trackId
          ) {
            break;
          }
          const prevJamTrackId = s.jamSession?.currentTrack?.trackId ?? null;
          let nextRole = s.jamRole;
          if (nextRole === "none") {
            if (msg.session.hostDeviceId === s.localDeviceId) {
              nextRole = "host";
            } else if (s.sessionStatus === "guest_jam") {
              nextRole = "guest";
            } else {
              nextRole = "participant";
            }
          }
          if (nextRole === "host") {
            ensureHostJamWatchdog();
          }
          const clockOffsetMs = msg.serverTsMs - Date.now();
          const incomingSkipVoters = msg.session.skipVoterIds ?? [];
          const memberCount = msg.session.participants?.length ?? 1;
          const thresholdReachedInPayload =
            nextRole === "host" &&
            Boolean(msg.session.currentTrack) &&
            incomingSkipVoters.length * 2 >= Math.max(2, memberCount);
          const shouldClearSkipVoters =
            incomingSkipVoters.length > 0 &&
            (thresholdReachedInPayload ||
              (prevJamTrackId !== null &&
                msg.session.currentTrack?.trackId !== prevJamTrackId));

          const normalizedSession: JamSession = shouldClearSkipVoters
            ? {
                ...msg.session,
                skipVoterIds: [],
              }
            : msg.session;

          set({
            jamSession: normalizedSession,
            jamRole: nextRole,
            jamRoomCode: normalizedSession.roomCode,
            jamPartyRemoteOnly: normalizedSession.partyRemoteOnly,
            jamEndedReason: null,
            clockOffsetMs,
          });

          if (thresholdReachedInPayload) {
            get().nextTrack();
            break;
          }

          // Drive the main audio player on the Host (always, even in background when
          // ConnectJamView is unmounted!) and authenticated Participants
          const shouldDriveMainPlayer =
            s.sessionStatus !== "guest_jam" &&
            (nextRole === "host" ||
              (nextRole === "participant" && !normalizedSession.partyRemoteOnly));

          if (shouldDriveMainPlayer) {
            const subClient = getActiveSubsonicClient();
            const companionBase = resolveGuestCompanionBase(s.serverConfig.companionUrl);
            const jamToken = s.jamParticipantToken || s.jamGuestToken || undefined;

            const toPlayableTrack = (ref: JamTrackRef): Track => {
              const localMatch = s.tracks.find((t) => t.id === ref.trackId);
              if (localMatch) return localMatch;
              const streamUrl =
                subClient && !s.serverConfig.demoMode
                  ? subClient.getStreamUrl(ref.trackId)
                  : ref.streamUrl
                    ? resolveJamMediaUrl(companionBase, ref.streamUrl, jamToken)
                    : undefined;
              const coverArtUrl =
                ref.coverUrl && !ref.coverUrl.startsWith("http") && !ref.coverUrl.startsWith("data:")
                  ? resolveJamMediaUrl(companionBase, ref.coverUrl, jamToken)
                  : ref.coverUrl;
              return {
                id: ref.trackId,
                title: ref.title,
                artist: ref.artist,
                album: ref.album || "Jamify",
                durationSecs: ref.durationSec || 0,
                coverArtUrl,
                streamUrl,
                palette: ["#6366f1", "#4c1d95", "#0f1018"],
                source: "navidrome",
              };
            };

            const jamTrack = normalizedSession.currentTrack;
            if (jamTrack) {
              const targetTrack = toPlayableTrack(jamTrack);
              const jamQueueTracks = normalizedSession.queue.map((q) => toPlayableTrack(q));
              // Always keep targetTrack at index 0 followed by the remaining Jam queue in exact
              // server order so queueIndex 0 and audioEngine.preloadNext(fullQueue[1]) never drift.
              const fullQueue = [
                targetTrack,
                ...jamQueueTracks.filter((t) => t.id !== targetTrack.id),
              ];

              const expectedPosMs = computeJamPlaybackPositionMs(
                normalizedSession,
                clockOffsetMs,
                Date.now()
              );

              if (s.currentTrack?.id !== targetTrack.id) {
                const syncStartSec = expectedPosMs > 1200 ? expectedPosMs / 1000 : 0;
                const hasMixerMode =
                  s.transitionMode === "myxer" ||
                  s.transitionMode === "auto_mix" ||
                  s.transitionMode === "smart_crossfade";
                const shouldJamMix =
                  normalizedSession.isPlaying &&
                  (s.isPlaying || Boolean(s.currentTrack)) &&
                  (s.dynamicSkipEnabled || s.smartSkipEnabled || hasMixerMode) &&
                  expectedPosMs < 25_000;
                s.playTrack(targetTrack, fullQueue, 0, true, shouldJamMix, syncStartSec);
                audioEngine.preloadNext(fullQueue[1] ?? null);
                if (!shouldJamMix && syncStartSec > 0) {
                  audioEngine.seek(syncStartSec);
                  set({ currentTime: syncStartSec });
                } else if (syncStartSec > 0) {
                  set({ currentTime: syncStartSec });
                }
                if (!normalizedSession.isPlaying) {
                  audioEngine.pause();
                  set({ isPlaying: false });
                }
              } else {
                // Keep local queue & next preload aligned with Jam queue without echoing commands back
                const nextJamTrack = fullQueue[1] ?? null;
                set({ queue: fullQueue, queueIndex: 0 });
                audioEngine.preloadNext(nextJamTrack);

                const driftMs = Math.abs(s.currentTime * 1000 - expectedPosMs);
                if (driftMs > 2000 && !s.isTransitioning) {
                  audioEngine.seek(expectedPosMs / 1000);
                  set({ currentTime: expectedPosMs / 1000 });
                }
                if (normalizedSession.isPlaying && !s.isPlaying) {
                  void audioEngine.togglePlay();
                } else if (!normalizedSession.isPlaying && s.isPlaying) {
                  audioEngine.pause();
                  set({ isPlaying: false });
                }
              }
            } else if (nextRole === "host" && prevJamTrackId !== null) {
              // 50% Vote-to-Skip or skip triggered on Companion when Jam queue was empty while
              // host may be browsing HomeView or LibraryView with local album/playlist tracks queued.
              get().nextTrack();
            } else if (s.isPlaying && !(nextRole === "host" && prevJamTrackId === null && s.currentTrack)) {
              audioEngine.pause();
              set({ isPlaying: false });
            }
          }
          if (get().jamInfiniteQueue && get().jamRole === "host") {
            void get().ensureJamInfiniteQueueAhead();
          }
          break;
        }

        case "playback_transfer": {
          const s = get();
          const targetId = msg.targetDeviceId;
          if (!s.connectIndependentMode) {
            set({
              devices: s.devices.map((d) => {
                const active = (d.deviceId ?? d.id) === targetId;
                return { ...d, isActive: active, active };
              }),
            });
          }
          if (targetId !== s.localDeviceId) {
            // Never auto-pause if independent mode is active
            if (!s.connectIndependentMode && s.isPlaying) {
              audioEngine.pause();
              set({ isPlaying: false });
            }
            break;
          }
          if (targetId === s.localDeviceId) {
            const resolvedQueue =
              msg.queueTrackIds.length > 0
                ? msg.queueTrackIds
                    .map((id) => s.tracks.find((t) => t.id === id))
                    .filter((t): t is Track => Boolean(t))
                : s.queue;
            const targetTrack = msg.trackId
              ? resolvedQueue.find((t) => t.id === msg.trackId) ??
                s.tracks.find((t) => t.id === msg.trackId)
              : undefined;
            if (targetTrack) {
              s.playTrack(
                targetTrack,
                resolvedQueue.length > 0 ? resolvedQueue : undefined
              );
              if (msg.positionMs > 0) {
                s.seek(msg.positionMs / 1000);
              }
              if (!msg.isPlaying) {
                audioEngine.pause();
                set({ isPlaying: false });
              }
            } else if (msg.positionMs >= 0) {
              s.seek(msg.positionMs / 1000);
              if (msg.isPlaying) {
                if (!s.isPlaying) {
                  s.togglePlay();
                }
                set({ isPlaying: true });
              } else {
                audioEngine.pause();
                set({ isPlaying: false });
              }
            }
          }
          break;
        }

        case "remote_command":
          if (msg.targetDeviceId === get().localDeviceId) {
            const s = get();
            if (msg.command === "play") {
              if (!s.isPlaying) {
                s.togglePlay();
                set({ isPlaying: true });
              }
            } else if (msg.command === "pause") {
              audioEngine.pause();
              set({ isPlaying: false });
            } else if (msg.command === "toggle") {
              s.togglePlay();
            } else if (msg.command === "next") {
              s.nextTrack();
            } else if (msg.command === "prev") {
              s.prevTrack();
            } else if (
              msg.command === "seek" &&
              msg.positionMs !== undefined
            ) {
              s.seek(msg.positionMs / 1000);
            } else if (
              msg.command === "set_volume" &&
              msg.volume !== undefined
            ) {
              s.setVolume(msg.volume > 1 ? msg.volume / 100 : msg.volume);
            } else if (msg.command === "play_track" && msg.trackId) {
              const track = s.tracks.find((t) => t.id === msg.trackId);
              if (track) s.playTrack(track);
            }
          }
          break;

        case "playback_state": {
          const st = get();
          const nextRemote: PlaybackSnapshot = {
            sourceDeviceId: msg.sourceDeviceId,
            activeDeviceId: msg.activeDeviceId,
            trackId: msg.trackId,
            title: msg.title,
            artist: msg.artist,
            album: msg.album,
            durationSec: msg.durationSec,
            positionMs: msg.positionMs,
            isPlaying: msg.isPlaying,
            volume: msg.volume,
            shuffle: msg.shuffle,
            repeatMode: msg.repeatMode,
            queueTrackIds: msg.queueTrackIds,
            serverTsMs: msg.serverTsMs,
          };

          // Track per-device remote sessions with first-playing priority (never pauses local audio)
          const senderId = msg.sourceDeviceId || msg.activeDeviceId;
          const nextSessions = { ...st.remoteDeviceSessions };
          if (senderId && senderId !== st.localDeviceId) {
            const now = Date.now();
            if (msg.isPlaying) {
              const prev = nextSessions[senderId];
              nextSessions[senderId] = {
                deviceId: senderId,
                snapshot: nextRemote,
                startedPlayingAtMs:
                  prev && prev.snapshot.isPlaying
                    ? prev.startedPlayingAtMs
                    : now,
                lastUpdatedAtMs: now,
              };
            } else {
              delete nextSessions[senderId];
            }
          }

          set({
            remoteDeviceSessions: nextSessions,
            ...(st.connectIndependentMode
              ? { remotePlaybackState: null }
              : {
                  remotePlaybackState: nextRemote,
                  ...(msg.activeDeviceId
                    ? {
                        devices: st.devices.map((d) => {
                          const active =
                            (d.deviceId ?? d.id) === msg.activeDeviceId;
                          return { ...d, isActive: active, active };
                        }),
                      }
                    : {}),
                }),
          });
          break;
        }

        case "jam_reaction": {
          const id = `rx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
          const ev: JamReactionEvent = {
            id,
            roomCode: msg.roomCode,
            participantId: msg.participantId,
            displayName: msg.displayName,
            emoji: msg.emoji,
            tsMs: msg.tsMs ?? Date.now(),
          };
          set((s) => ({
            jamReactions: [...s.jamReactions.slice(-14), ev],
          }));
          if (typeof window !== "undefined") {
            window.setTimeout(() => {
              set((s) => ({
                jamReactions: s.jamReactions.filter((r) => r.id !== id),
              }));
            }, 3200);
          }
          break;
        }

        case "error": {
          const message = msg.message || "Realtime error";
          if (msg.code === "kicked") {
            set({
              ...resetJamState(),
              jamEndedReason: "kicked",
              jamError: message,
              wsError: message,
            });
          } else if (
            msg.code === "jam_ended" ||
            msg.code === "host_timeout" ||
            msg.code === "jam_expired"
          ) {
            set({
              ...resetJamState(),
              jamEndedReason: "ended",
              jamError: message,
              wsError: message,
            });
          } else if (msg.code === "cast_error") {
            set({ castError: message, wsError: message });
          } else if (
            msg.code === "track_not_found" ||
            msg.code === "invalid_command" ||
            msg.code === "rate_limited" ||
            msg.code === "forbidden" ||
            msg.code === "queue_full" ||
            msg.code === "not_in_jam" ||
            msg.code === "queue_locked" ||
            msg.code === "not_host" ||
            msg.code === "room_not_found" ||
            msg.code === "invalid_index" ||
            msg.code === "item_not_found"
          ) {
            const failedItemId = popFailedJamAddItemId(msg.code);
            set((state) => ({
              jamSession:
                failedItemId && state.jamSession
                  ? {
                      ...state.jamSession,
                      queue: state.jamSession.queue.filter(
                        (item) => item.itemId !== failedItemId
                      ),
                    }
                  : state.jamSession,
              jamError: message,
              wsError: message,
            }));
          } else if (msg.code === "auth_failed") {
            const st = get();
            const isGuestContext =
              st.sessionStatus === "guest_jam" ||
              Boolean(st.guestJamCode || st.jamRoomCode);
            set({
              wsStatus: "error",
              wsError: message,
              ...(isGuestContext ? { jamError: message } : {}),
            });
          } else {
            set({ wsError: message });
          }
          break;
        }

        default:
          break;
      }
    },

    transferPlayback: (targetDeviceId) => {
      const s = get();
      if (s.connectIndependentMode) {
        // Re-enable Connect sync if user explicitly transfers playback
        saveConnectIndependentMode(false);
        set({ connectIndependentMode: false });
      }

      const remote = s.remotePlaybackState;
      const pullingFromRemote =
        targetDeviceId === s.localDeviceId &&
        remote &&
        remote.activeDeviceId &&
        remote.activeDeviceId !== s.localDeviceId;

      let trackId = s.currentTrack?.id;
      let positionMs = Math.round(s.currentTime * 1000);
      let isPlaying = s.isPlaying;
      let queueTrackIds = s.queue.map((t) => t.id);

      if (pullingFromRemote && remote) {
        const elapsedSinceSnap =
          remote.isPlaying && remote.serverTsMs
            ? Math.max(0, Date.now() + s.clockOffsetMs - remote.serverTsMs)
            : 0;
        const maxMs = Math.max(0, (remote.durationSec || 0) * 1000);
        positionMs =
          maxMs > 0
            ? Math.min(maxMs, Math.round(remote.positionMs + elapsedSinceSnap))
            : Math.round(remote.positionMs + elapsedSinceSnap);
        trackId = remote.trackId ?? trackId;
        isPlaying = remote.isPlaying;
        if (remote.queueTrackIds && remote.queueTrackIds.length > 0) {
          queueTrackIds = remote.queueTrackIds;
        }
      }

      set({
        devices: s.devices.map((d) => {
          const active = (d.deviceId ?? d.id) === targetDeviceId;
          return { ...d, isActive: active, active };
        }),
      });

      realtimeClient.send({
        type: "playback_transfer",
        fromDeviceId: s.localDeviceId,
        targetDeviceId,
        trackId,
        positionMs,
        isPlaying,
        queueTrackIds,
      });

      if (targetDeviceId !== s.localDeviceId && s.isPlaying) {
        // Handed off to another device — pause local audio immediately
        audioEngine.pause();
        set({ isPlaying: false });
      } else if (pullingFromRemote && trackId) {
        // Pull playback onto this device smoothly right now
        const resolvedQueue =
          queueTrackIds.length > 0
            ? queueTrackIds
                .map((id) => s.tracks.find((t) => t.id === id))
                .filter((t): t is Track => Boolean(t))
            : s.queue;
        const targetTrack =
          resolvedQueue.find((t) => t.id === trackId) ??
          s.tracks.find((t) => t.id === trackId);
        if (targetTrack) {
          s.playTrack(targetTrack, resolvedQueue.length > 0 ? resolvedQueue : undefined);
          if (positionMs > 0) {
            s.seek(positionMs / 1000);
          }
          if (!isPlaying) {
            audioEngine.pause();
            set({ isPlaying: false });
          }
        }
      }
    },

    copyRemoteQueueHere: async (deviceId) => {
      const s = get();
      const primary =
        (deviceId ? s.remoteDeviceSessions[deviceId] : null) ??
        selectPrimaryRemoteSession(
          s.remoteDeviceSessions,
          s.ignoredRemoteSessionKeys,
          s.localDeviceId
        );
      const snapshot = primary?.snapshot ?? s.remotePlaybackState;
      if (!snapshot) return false;

      const elapsedSinceSnap =
        snapshot.isPlaying && snapshot.serverTsMs
          ? Math.max(0, Date.now() + s.clockOffsetMs - snapshot.serverTsMs)
          : 0;
      const maxMs = Math.max(0, (snapshot.durationSec || 0) * 1000);
      const targetPosMs =
        maxMs > 0
          ? Math.min(maxMs, Math.round((snapshot.positionMs || 0) + elapsedSinceSnap))
          : Math.round((snapshot.positionMs || 0) + elapsedSinceSnap);
      const targetPosSec = Math.max(0, targetPosMs / 1000);

      const queueIds = Array.isArray(snapshot.queueTrackIds)
        ? snapshot.queueTrackIds
        : [];
      const resolvedQueue = queueIds
        .map(
          (id) =>
            s.queue.find((t) => t.id === id) ??
            s.tracks.find((t) => t.id === id)
        )
        .filter((t): t is Track => Boolean(t));

      let targetTrack: Track | undefined = snapshot.trackId
        ? resolvedQueue.find((t) => t.id === snapshot.trackId) ??
          s.queue.find((t) => t.id === snapshot.trackId) ??
          s.tracks.find((t) => t.id === snapshot.trackId)
        : resolvedQueue[0];

      if (!targetTrack && snapshot.trackId) {
        targetTrack = (await resolveTrackById(snapshot.trackId)) ?? undefined;
      }

      if (!targetTrack) {
        if (resolvedQueue.length > 0) {
          set({ queue: resolvedQueue, queueIndex: 0 });
          return true;
        }
        return false;
      }

      const clonedQueue = resolvedQueue.some((t) => t.id === targetTrack!.id)
        ? resolvedQueue
        : [targetTrack, ...resolvedQueue];
      const startIndex = Math.max(
        0,
        clonedQueue.findIndex((t) => t.id === targetTrack!.id)
      );

      // Clone locally without sending playback_transfer or pausing the remote device!
      const latest = get();
      latest.playTrack(
        targetTrack,
        clonedQueue,
        startIndex,
        false,
        false,
        targetPosSec > 0 ? targetPosSec : undefined
      );
      if (targetPosSec > 0) {
        set({ currentTime: targetPosSec });
      }
      if (!snapshot.isPlaying) {
        audioEngine.pause();
        set({ isPlaying: false });
      }
      return true;
    },

    ignoreRemoteSession: (deviceId) => {
      const s = get();
      const session = s.remoteDeviceSessions[deviceId];
      if (!session) return;
      const key = getRemoteSessionKey(deviceId, session.startedPlayingAtMs);
      set({
        ignoredRemoteSessionKeys: {
          ...s.ignoredRemoteSessionKeys,
          [key]: Date.now(),
        },
      });
    },

    sendRemoteCommand: (cmd) => {
      realtimeClient.send({
        type: "remote_command",
        ...cmd,
      });
      if (cmd.targetDeviceId === get().localDeviceId) {
        get().handleRealtimeMessage({ type: "remote_command", ...cmd });
      }
    },

    scanCastTargets: async () => {
      const s = get();
      const companionUrl = s.serverConfig.companionUrl?.trim() ?? "";
      if (!companionUrl && !s.serverConfig.demoMode) {
        set({ castError: "Configure Gamify Connect URL to scan Cast devices." });
        return;
      }
      set({ castScanning: true, castError: null });
      try {
        const result = await castManager.scanTargets(companionUrl, s.serverConfig);
        set({
          castTargets: result.targets,
          castDiagnostics: result.diagnostics,
          castScanning: false,
        });
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Failed to scan Cast devices";
        set({ castScanning: false, castError: message });
      }
    },

    addManualCastTarget: async (input) => {
      const s = get();
      const companionUrl = s.serverConfig.companionUrl?.trim() ?? "";
      set({ castError: null });
      try {
        const manualInput: ManualCastTargetInput = {
          name: input.name,
          protocol: input.protocol,
          host: input.host,
          port: input.port,
          descriptionUrl: input.descriptionUrl,
        };
        const target = await castManager.addManualTarget(
          companionUrl,
          s.serverConfig,
          manualInput
        );
        set((state) => ({
          castTargets: [
            ...state.castTargets.filter((t) => t.targetId !== target.targetId),
            target,
          ],
          castError: null,
        }));
        return target;
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Failed to add manual Cast target";
        set({ castError: message });
        return null;
      }
    },

    castControl: async (targetId, action, opts) => {
      const s = get();
      const companionUrl = s.serverConfig.companionUrl?.trim() ?? "";
      const currentTarget = s.castTargets.find((t) => t.targetId === targetId);
      set({ castError: null });

      try {
        const result = await castManager.controlTarget(
          companionUrl,
          s.serverConfig,
          {
            targetId,
            action,
            trackId: opts?.trackId ?? s.currentTrack?.id,
            positionMs: opts?.positionMs ?? Math.round(s.currentTime * 1000),
            volume: opts?.volume,
            isUnitVolume: opts?.isUnitVolume,
          },
          currentTarget
        );

        set((state) => ({
          activeCastTargetId:
            action === "stop"
              ? state.activeCastTargetId === targetId
                ? null
                : state.activeCastTargetId
              : targetId,
          castTargets: state.castTargets.map((t) =>
            t.targetId === targetId ? result.target : t
          ),
          castError: null,
        }));
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Cast control failed";
        set((state) => ({
          castError: message,
          castTargets: state.castTargets.map((t) =>
            t.targetId === targetId
              ? { ...t, status: "error", errorMessage: message }
              : t
          ),
        }));
      }
    },

    castToTarget: async (targetId, action = "load") => {
      await get().castControl(targetId, action);
    },

    clearCastError: () => set({ castError: null }),

    sendJamReaction: (emoji) => {
      const st = get();
      const code = st.jamSession?.roomCode ?? st.jamRoomCode;
      if (!code) return;
      realtimeClient.send({
        type: "jam_reaction",
        roomCode: code,
        emoji,
      });
    },

    loadJamHistory: async () => {
      const st = get();
      const base = st.serverConfig.companionUrl?.trim().replace(/\/+$/, "");
      if (!base) return [];
      try {
        const res = await fetch(`${base}/api/v1/jam/history`, {
          headers: companionAuthHeaders(st.serverConfig),
        });
        if (!res.ok) return [];
        const list = (await res.json()) as JamHistoryEntry[];
        const safeList = Array.isArray(list) ? list : [];
        set({ jamHistory: safeList });
        return safeList;
      } catch {
        return [];
      }
    },

    deleteJamHistoryEntry: async (id) => {
      const st = get();
      const base = st.serverConfig.companionUrl?.trim().replace(/\/+$/, "");
      if (!base) return;
      set((s) => ({ jamHistory: s.jamHistory.filter((h) => h.id !== id) }));
      try {
        await fetch(`${base}/api/v1/jam/history/${encodeURIComponent(id)}`, {
          method: "DELETE",
          headers: companionAuthHeaders(st.serverConfig),
        });
      } catch {
        // ignore network error
      }
    },

    exportJamTracksToPlaylist: async (name, trackIds) => {
      const uniqueIds = Array.from(new Set(trackIds.filter(Boolean)));
      if (uniqueIds.length === 0) return false;
      try {
        await get().createServerPlaylist(name.trim() || "Gamify Jam Export", uniqueIds);
        notify(`Exported ${uniqueIds.length} Jam tracks to "${name}"`, { tone: "success" });
        return true;
      } catch {
        notify("Could not export Jam queue to playlist", { tone: "warning" });
        return false;
      }
    },

    createJamSession: async (partyRemoteOnly = false) => {
      clearPendingJamAdds();
      const s = get();
      const companionUrl = s.serverConfig.companionUrl?.trim() ?? "";
      set({ jamError: null, jamEndedReason: null });

      if (companionUrl) {
        try {
          const data = await createJamRoom(companionUrl, s.serverConfig, {
            hostDeviceId: s.localDeviceId,
            hostDisplayName: s.serverConfig.username || "Host",
            partyRemoteOnly,
          });
          if (data?.session) {
            const hostPart = data.session.participants.find((p) => p.isHost);
            set({
              jamSession: data.session,
              jamRole: "host",
              jamRoomCode: data.session.roomCode,
              jamPartyRemoteOnly: data.session.partyRemoteOnly,
              jamHostToken: data.hostToken ?? null,
              jamGuestToken: data.guestToken ?? null,
              jamInvitePath: data.invitePath ?? null,
              jamParticipantId: hostPart?.participantId ?? s.localDeviceId,
              jamParticipantToken: null,
              jamEndedReason: null,
              jamError: null,
            });
            ensureHostJamWatchdog();
            const rtStatus = realtimeClient.getStatus();
            if (rtStatus === "connected" || rtStatus === "connecting") {
              realtimeClient.reconnectForRoom(data.session.roomCode);
            } else {
              get().connectRealtime();
            }
            return data.session;
          }
          if (!s.serverConfig.demoMode) {
            set({ jamError: "Companion returned an invalid Jam session response." });
            return null;
          }
        } catch (err) {
          if (!s.serverConfig.demoMode) {
            set({
              jamError:
                err instanceof Error ? err.message : "Failed to create Jam session",
            });
            return null;
          }
        }
      }

      if (!s.serverConfig.demoMode && !companionUrl) {
        set({
          jamError: "Connect Gamify Connect to host a live Jam session.",
        });
        return null;
      }

      const code = `EMIFY-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      const guestToken = `demo-${Math.random().toString(36).slice(2, 10)}`;
      const hostParticipant: JamParticipant = {
        participantId: s.localDeviceId,
        displayName: s.serverConfig.username || "Demo Host",
        isGuest: false,
        isHost: true,
        joinedAt: Date.now(),
      };
      const session: JamSession = {
        roomCode: code,
        hostDeviceId: s.localDeviceId,
        hostUser: s.serverConfig.username || "Demo Host",
        partyRemoteOnly,
        queueLocked: false,
        permissions: {
          guestCanAdd: true,
          guestCanVote: true,
          guestCanReorder: false,
          guestCanControlPlayback: !partyRemoteOnly,
        },
        participants: [hostParticipant],
        queue: [],
        currentTrack: s.currentTrack ? toJamTrackRef(s.currentTrack) : undefined,
        positionMs: Math.round(s.currentTime * 1000),
        isPlaying: s.isPlaying,
        anchorServerTsMs: Date.now(),
      };
      set({
        jamSession: session,
        jamRole: "host",
        jamRoomCode: code,
        jamPartyRemoteOnly: partyRemoteOnly,
        jamHostToken: "demo-host-token",
        jamGuestToken: guestToken,
        jamInvitePath: `/jam/${code}?token=${guestToken}`,
        jamParticipantId: hostParticipant.participantId,
        jamParticipantToken: null,
        jamEndedReason: null,
        jamError: null,
      });
      return session;
    },

    joinJamSession: async (code, displayName = "Guest", guestToken) => {
      const cleanCode = code.trim().toUpperCase();
      if (!cleanCode) return null;
      clearPendingJamAdds();
      const s = get();
      const explicitCompanion = s.serverConfig.companionUrl?.trim() ?? "";
      const isGuest = s.sessionStatus === "guest_jam" || Boolean(guestToken);
      const companionUrl = isGuest
        ? resolveGuestCompanionBase(explicitCompanion)
        : explicitCompanion;

      set({ jamError: null, jamEndedReason: null });

      if (companionUrl && (!s.serverConfig.demoMode || Boolean(explicitCompanion))) {
        try {
          const data = await joinJamRoom(
            companionUrl,
            cleanCode,
            {
              deviceId: s.localDeviceId,
              displayName: displayName.trim() || "Guest",
              guestToken: guestToken?.trim() || undefined,
            },
            s.serverConfig
          );

          if (data?.session) {
            const resolvedIsGuest = data.isGuest ?? isGuest;
            set({
              jamSession: data.session,
              jamRole: resolvedIsGuest ? "guest" : "participant",
              jamRoomCode: data.session.roomCode,
              jamPartyRemoteOnly: data.session.partyRemoteOnly,
              jamParticipantId: data.participantId ?? s.localDeviceId,
              jamParticipantToken: data.participantToken ?? guestToken ?? null,
              jamEndedReason: null,
              jamError: null,
            });

            if (
              realtimeClient.getStatus() === "connected" ||
              realtimeClient.getStatus() === "connecting"
            ) {
              realtimeClient.reconnectForRoom(
                data.session.roomCode,
                resolvedIsGuest ? data.participantToken : undefined
              );
            } else {
              const cachedSession = !resolvedIsGuest
                ? getCachedCompanionSession(s.serverConfig, companionUrl)
                : null;
              realtimeClient.connect(
                {
                  companionUrl,
                  deviceId: s.localDeviceId,
                  deviceName: displayName.trim() || "Gamify Guest",
                  platform: "Web",
                  sessionToken: cachedSession?.token || undefined,
                  user: !resolvedIsGuest
                    ? s.serverConfig.username || undefined
                    : undefined,
                  password: !resolvedIsGuest
                    ? s.serverConfig.password || undefined
                    : undefined,
                  guestToken: resolvedIsGuest
                    ? data.participantToken || guestToken || undefined
                    : undefined,
                  roomCode: data.session.roomCode,
                },
                buildRealtimeHandlers()
              );
            }
            return data.session;
          }
          if (!s.serverConfig.demoMode) {
            set({ jamError: "Jam room not found or invalid response." });
            return null;
          }
        } catch (err) {
          if (!s.serverConfig.demoMode) {
            set({
              jamError:
                err instanceof Error ? err.message : "Failed to join Jam room",
            });
            return null;
          }
        }
      }

      if (!s.serverConfig.demoMode) {
        set({ jamError: "Jam room not found or Companion unreachable." });
        return null;
      }

      const participant: JamParticipant = {
        participantId: s.localDeviceId,
        displayName: displayName.trim() || "Guest",
        isGuest,
        isHost: false,
        joinedAt: Date.now(),
      };
      const session: JamSession = {
        roomCode: cleanCode,
        hostDeviceId: "host-remote",
        hostUser: "Host",
        partyRemoteOnly: false,
        queueLocked: false,
        permissions: {
          guestCanAdd: true,
          guestCanVote: true,
          guestCanReorder: false,
          guestCanControlPlayback: false,
        },
        participants: [participant],
        queue: [],
        positionMs: 0,
        isPlaying: false,
        anchorServerTsMs: Date.now(),
      };
      set({
        jamSession: session,
        jamRole: isGuest ? "guest" : "participant",
        jamRoomCode: cleanCode,
        jamPartyRemoteOnly: false,
        jamParticipantId: participant.participantId,
        jamParticipantToken: guestToken ?? null,
        jamEndedReason: null,
        jamError: null,
      });
      return session;
    },

    leaveJamSession: () => {
      const s = get();
      set(resetJamState());
      if (s.sessionStatus === "guest_jam") {
        realtimeClient.disconnect();
      } else {
        realtimeClient.reconnectForRoom(null);
      }
    },

    endJamSession: () => {
      const s = get();
      const code = s.jamSession?.roomCode ?? s.jamRoomCode;
      if (code) {
        const sent = realtimeClient.send({
          type: "jam_command",
          roomCode: code,
          action: "end",
        });
        const companionUrl = s.serverConfig.companionUrl?.trim();
        if (!sent && companionUrl && !s.serverConfig.demoMode) {
          void endJamRoomRest(companionUrl, code, {
            hostToken: s.jamHostToken,
            config: s.serverConfig,
          }).catch(() => {});
        }
      }
      set(resetJamState());
      realtimeClient.reconnectForRoom(null);
    },

    rotateJamInvite: async () => {
      const s = get();
      const code = s.jamSession?.roomCode ?? s.jamRoomCode;
      if (!code) return null;
      const companionUrl = s.serverConfig.companionUrl?.trim();

      if (companionUrl && !s.serverConfig.demoMode) {
        try {
          const data = await rotateJamInviteRest(companionUrl, code, {
            hostToken: s.jamHostToken,
            config: s.serverConfig,
          });
          set({
            jamGuestToken: data.guestToken,
            jamInvitePath: data.invitePath,
            jamError: null,
          });
          return data.invitePath;
        } catch (err) {
          set({
            jamError:
              err instanceof Error ? err.message : "Failed to rotate invite link",
          });
          return null;
        }
      }

      const nextToken = `demo-${Math.random().toString(36).slice(2, 10)}`;
      const invitePath = `/jam/${code}?token=${nextToken}`;
      set({ jamGuestToken: nextToken, jamInvitePath: invitePath });
      return invitePath;
    },

    jamAddToQueue: (track) => {
      const ref = toJamTrackRef(track);
      const s = get();
      const session = s.jamSession;
      const roomCode = session?.roomCode ?? s.jamRoomCode;
      if (!roomCode) return;

      const isHost = s.jamRole === "host";
      if (session && !isHost && (session.queueLocked || !session.permissions.guestCanAdd)) {
        set({
          jamError: session.queueLocked
            ? "Queue is locked by the host."
            : "Host has disabled adding tracks.",
        });
        return;
      }

      const sent = realtimeClient.send({
        type: "jam_command",
        roomCode,
        action: "add",
        trackId: ref.trackId,
        track: ref,
      });

      if (!sent && !s.serverConfig.demoMode) {
        set({
          jamError:
            "Realtime connection is not active. Wait for reconnection and try again.",
        });
        return;
      }

      const newItem: JamQueueItem = {
        itemId: `jam-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        trackId: ref.trackId,
        title: ref.title,
        artist: ref.artist,
        album: ref.album,
        durationSec: ref.durationSec,
        coverUrl: ref.coverUrl,
        addedBy: s.serverConfig.username || "You",
        votes: 0,
        voterIds: [],
      };

      if (session) {
        pendingJamCommands.push({ kind: "add", itemId: newItem.itemId });
        set({
          jamSession: {
            ...session,
            queue: [...session.queue, newItem],
          },
          jamError: null,
        });
      }
    },

    jamAddNext: (track) => {
      const ref = toJamTrackRef(track);
      const s = get();
      const session = s.jamSession;
      const roomCode = session?.roomCode ?? s.jamRoomCode;
      if (!roomCode || s.jamRole !== "host") return;

      const sent = realtimeClient.send({
        type: "jam_command",
        roomCode,
        action: "add_next",
        trackId: ref.trackId,
        track: ref,
      });
      if (!sent && !s.serverConfig.demoMode) {
        set({
          jamError:
            "Realtime connection is not active. Wait for reconnection and try again.",
        });
        return;
      }

      if (session) {
        const newItem: JamQueueItem = {
          itemId: `jam-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          trackId: ref.trackId,
          title: ref.title,
          artist: ref.artist,
          album: ref.album,
          durationSec: ref.durationSec,
          coverUrl: ref.coverUrl,
          addedBy: s.serverConfig.username || "Host",
          votes: 0,
          voterIds: [],
        };
        pendingJamCommands.push({ kind: "other" });
        set({
          jamSession: {
            ...session,
            queue: [newItem, ...session.queue],
          },
          jamError: null,
        });
      }
    },

    jamPlayNow: (track, extraTracks) => {
      const ref = toJamTrackRef(track);
      const s = get();
      const session = s.jamSession;
      const roomCode = session?.roomCode ?? s.jamRoomCode;
      if (!roomCode || s.jamRole !== "host") return;

      const extraRefs =
        extraTracks && extraTracks.length > 0
          ? extraTracks
              .filter((t) => !("source" in t && t.source === "local_private"))
              .map(toJamTrackRef)
              .filter((r) => r.trackId !== ref.trackId)
              .slice(0, 25)
          : undefined;

      const sent = realtimeClient.send({
        type: "jam_command",
        roomCode,
        action: "play_now",
        trackId: ref.trackId,
        track: ref,
        ...(extraRefs && extraRefs.length > 0 ? { tracks: extraRefs } : {}),
      });
      if (!sent && !s.serverConfig.demoMode) {
        set({
          jamError:
            "Realtime connection is not active. Wait for reconnection and try again.",
        });
        return;
      }

      if (session) {
        const existingQueue = session.queue.filter((q) => q.trackId !== ref.trackId);
        const existingIds = new Set(existingQueue.map((q) => q.trackId));
        const addedItems: JamQueueItem[] = (extraRefs ?? [])
          .filter((r) => !existingIds.has(r.trackId))
          .map((r, idx) => ({
            itemId: `jam-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 5)}`,
            trackId: r.trackId,
            title: r.title,
            artist: r.artist,
            album: r.album,
            durationSec: r.durationSec,
            coverUrl: r.coverUrl,
            addedBy: s.serverConfig.username || "Host",
            votes: 0,
            voterIds: [],
          }));
        pendingJamCommands.push({ kind: "other" });
        set({
          jamSession: {
            ...session,
            currentTrack: ref,
            positionMs: 0,
            isPlaying: true,
            anchorServerTsMs: Date.now() + s.clockOffsetMs,
            skipVoterIds: [],
            queue: [...addedItems, ...existingQueue],
          },
          jamError: null,
        });
      }

      if (
        !IS_GAMIFY_LITE &&
        !s.serverConfig.demoMode &&
        s.jamHostToken &&
        s.jamHostToken !== "demo-host-token" &&
        !("trackId" in track) &&
        Array.isArray(track.syncedLyrics) &&
        track.syncedLyrics.length > 0
      ) {
        void get().publishJamLyrics(
          ref.trackId,
          track.syncedLyrics.map((l) => ({
            timeMs: Math.max(0, Math.round(l.timeSec * 1000)),
            text: l.text,
          })),
          true
        );
      }
    },

    jamClearQueue: () => {
      const s = get();
      const session = s.jamSession;
      const roomCode = session?.roomCode ?? s.jamRoomCode;
      if (!roomCode || s.jamRole !== "host") return;

      const sent = realtimeClient.send({
        type: "jam_command",
        roomCode,
        action: "clear_queue",
      });
      if (!sent && !s.serverConfig.demoMode) return;

      if (session) {
        pendingJamCommands.push({ kind: "other" });
        set({
          jamSession: {
            ...session,
            queue: [],
          },
          jamError: null,
        });
      }
    },

    jamAddTracksBatch: (tracksToAdd) => {
      const s = get();
      if (!s.jamSession && !s.jamRoomCode) return 0;
      let added = 0;
      for (const item of tracksToAdd.slice(0, 50)) {
        if ("source" in item && item.source === "local_private") continue;
        get().jamAddToQueue(item);
        added++;
      }
      return added;
    },

    toggleJamInfiniteQueue: () => {
      const next = !get().jamInfiniteQueue;
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem("gamify_jam_infinite_queue_v1", next ? "1" : "0");
        }
      } catch {
        // ignore
      }
      set({ jamInfiniteQueue: next });
      if (next) {
        void get().ensureJamInfiniteQueueAhead();
      }
    },

    ensureJamInfiniteQueueAhead: async () => {
      const s = get();
      const session = s.jamSession;
      if (
        !s.jamInfiniteQueue ||
        s.jamRole !== "host" ||
        !session ||
        session.queue.length > 3 ||
        ((s as { totalTrackCount?: number }).totalTrackCount || s.tracks.length) <= 1
      ) {
        return;
      }
      const now = Date.now();
      const win = globalThis as unknown as {
        __gamifyJamInfInFlight?: boolean;
        __gamifyJamInfLastTs?: number;
      };
      if (win.__gamifyJamInfInFlight) return;
      if (win.__gamifyJamInfLastTs && now - win.__gamifyJamInfLastTs < 3500) return;

      const seedId =
        session.queue[session.queue.length - 1]?.trackId ??
        session.currentTrack?.trackId ??
        s.currentTrack?.id;
      const seedTrack =
        (seedId ? s.tracks.find((t) => t.id === seedId) : undefined) ??
        s.currentTrack ??
        s.tracks[0];
      if (!seedTrack) return;

      win.__gamifyJamInfInFlight = true;
      win.__gamifyJamInfLastTs = now;
      try {
        const authHeaders = companionAuthHeaders(s.serverConfig);
        const res = await generateTunableRadio(
          seedTrack,
          "Blend",
          s.tracks,
          s.serverConfig.companionUrl,
          s.companionConnected,
          authHeaders
        );
        const latest = get();
        if (!latest.jamInfiniteQueue || latest.jamRole !== "host" || !latest.jamSession) {
          return;
        }
        const existingIds = new Set<string>([
          ...(latest.jamSession.currentTrack ? [latest.jamSession.currentTrack.trackId] : []),
          ...latest.jamSession.queue.map((q) => q.trackId),
        ]);
        const picks = res.tracks
          .filter((t) => t.source !== "local_private" && !existingIds.has(t.id))
          .slice(0, 4);
        for (const tr of picks) {
          get().jamAddToQueue(tr);
        }
      } catch {
        // ignore radio fallback errors
      } finally {
        win.__gamifyJamInfInFlight = false;
      }
    },

    publishJamLyrics: async (trackId, lines, synced = true) => {
      if (IS_GAMIFY_LITE) return false;
      const s = get();
      if (s.jamRole !== "host" || s.serverConfig.demoMode) return false;
      const roomCode = s.jamSession?.roomCode ?? s.jamRoomCode;
      const companionBase = resolveGuestCompanionBase(s.serverConfig.companionUrl);
      if (!roomCode || !companionBase || !trackId || lines.length === 0) return false;
      const dedupeKey = `${roomCode}::${trackId}::${lines.length}`;
      if (lastPublishedHostLyricsKey === dedupeKey) return true;
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...companionAuthHeaders(s.serverConfig),
      };
      if (s.jamHostToken) headers["X-Jam-Host-Token"] = s.jamHostToken;
      try {
        const res = await fetch(
          `${companionBase}/api/v1/jam/${encodeURIComponent(roomCode)}/lyrics`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              trackId,
              synced,
              source: "host",
              lines: lines.slice(0, 500),
            }),
          }
        );
        if (res.ok) {
          lastPublishedHostLyricsKey = dedupeKey;
          return true;
        }
      } catch {
        // ignore network errors
      }
      return false;
    },

    jamVoteSkip: () => {
      const s = get();
      const session = s.jamSession;
      const roomCode = session?.roomCode ?? s.jamRoomCode;
      if (!roomCode || !session?.currentTrack) return;

      const isHost = s.jamRole === "host";
      if (!isHost && !session.permissions.guestCanVote) {
        set({ jamError: "Host has disabled voting." });
        return;
      }

      const pid = s.jamParticipantId || s.localDeviceId;
      const currentVoters = session.skipVoterIds ?? [];
      const hasVoted = currentVoters.includes(pid);
      const nextVoters = hasVoted
        ? currentVoters.filter((v) => v !== pid)
        : [...currentVoters, pid];

      const sent = realtimeClient.send({
        type: "jam_command",
        roomCode,
        action: "vote_skip",
      });

      if (!sent && !s.serverConfig.demoMode) {
        const companionBase = resolveGuestCompanionBase(s.serverConfig.companionUrl);
        const token =
          (isHost ? s.jamHostToken : null) ||
          s.jamParticipantToken ||
          s.jamGuestToken ||
          s.guestJamToken ||
          undefined;
        if (!companionBase || (!token && s.sessionStatus === "guest_jam")) {
          set({ jamError: "Realtime connection is not active." });
          return;
        }
        set({
          jamSession: {
            ...session,
            skipVoterIds: nextVoters,
          },
          jamError: null,
        });
        const qs = token ? `?token=${encodeURIComponent(token)}` : "";
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (isHost && s.jamHostToken) {
          headers["X-Jam-Host-Token"] = s.jamHostToken;
        } else if (token) {
          headers["X-Jam-Token"] = token;
        } else {
          Object.assign(headers, companionAuthHeaders(s.serverConfig));
        }
        void fetch(
          `${companionBase}/api/v1/jam/${encodeURIComponent(roomCode)}/vote-skip${qs}`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ participantId: pid }),
          }
        )
          .then(async (r) => {
            if (!r.ok) {
              const msg = (await r.text().catch(() => "")) || "Vote-to-skip failed.";
              set({ jamError: msg });
              return;
            }
            const data = (await r.json().catch(() => null)) as {
              skipped?: boolean;
              skipVoterIds?: string[];
            } | null;
            const cur = get().jamSession;
            if (cur && data && Array.isArray(data.skipVoterIds)) {
              set({
                jamSession: {
                  ...cur,
                  skipVoterIds: data.skipVoterIds,
                },
              });
            }
          })
          .catch(() => {
            set({ jamError: "Realtime connection is not active." });
          });
        return;
      }

      if (
        s.serverConfig.demoMode &&
        isHost &&
        nextVoters.length * 2 >= Math.max(2, session.participants.length)
      ) {
        set({
          jamSession: {
            ...session,
            skipVoterIds: [],
          },
          jamError: null,
        });
        get().nextTrack();
        return;
      }

      set({
        jamSession: {
          ...session,
          skipVoterIds: nextVoters,
        },
        jamError: null,
      });
    },

    jamVoteTrack: (itemId) => {
      const s = get();
      const session = s.jamSession;
      const roomCode = session?.roomCode ?? s.jamRoomCode;
      if (!roomCode) return;

      const isHost = s.jamRole === "host";
      if (session && !isHost && !session.permissions.guestCanVote) {
        set({ jamError: "Host has disabled voting." });
        return;
      }

      const voterId = s.jamParticipantId ?? s.localDeviceId;
      if (session) {
        set({
          jamSession: {
            ...session,
            queue: session.queue.map((item) => {
              if (item.itemId !== itemId) return item;
              const voted = item.voterIds.includes(voterId);
              const voterIds = voted
                ? item.voterIds.filter((id) => id !== voterId)
                : [...item.voterIds, voterId];
              return {
                ...item,
                voterIds,
                votes: voterIds.length,
              };
            }),
          },
        });
      }

      if (
        realtimeClient.send({
          type: "jam_command",
          roomCode,
          action: "vote",
          itemId,
        })
      ) {
        pendingJamCommands.push({ kind: "other" });
      }
    },

    jamReorderQueue: (fromIndex, toIndex) => {
      const s = get();
      const session = s.jamSession;
      const roomCode = session?.roomCode ?? s.jamRoomCode;
      if (!roomCode) return;

      const isHost = s.jamRole === "host";
      if (
        session &&
        !isHost &&
        (session.queueLocked || !session.permissions.guestCanReorder)
      ) {
        set({ jamError: "Queue reordering is disabled." });
        return;
      }

      if (
        session &&
        fromIndex >= 0 &&
        fromIndex < session.queue.length &&
        toIndex >= 0 &&
        toIndex < session.queue.length &&
        fromIndex !== toIndex
      ) {
        const next = [...session.queue];
        const [moved] = next.splice(fromIndex, 1);
        next.splice(toIndex, 0, moved);
        set({
          jamSession: {
            ...session,
            queue: next,
          },
        });
      }

      if (
        realtimeClient.send({
          type: "jam_command",
          roomCode,
          action: "reorder",
          fromIndex,
          toIndex,
        })
      ) {
        pendingJamCommands.push({ kind: "other" });
      }
    },

    jamRemoveFromQueue: (itemId) => {
      const s = get();
      const session = s.jamSession;
      const roomCode = session?.roomCode ?? s.jamRoomCode;
      if (!roomCode) return;

      if (session) {
        set({
          jamSession: {
            ...session,
            queue: session.queue.filter((item) => item.itemId !== itemId),
          },
        });
      }

      if (
        realtimeClient.send({
          type: "jam_command",
          roomCode,
          action: "remove",
          itemId,
        })
      ) {
        pendingJamCommands.push({ kind: "other" });
      }
    },

    jamLockQueue: (locked) => {
      const s = get();
      const session = s.jamSession;
      const roomCode = session?.roomCode ?? s.jamRoomCode;
      if (!roomCode) return;
      const nextLocked = locked ?? !(session?.queueLocked ?? false);

      if (session) {
        set({
          jamSession: {
            ...session,
            queueLocked: nextLocked,
          },
        });
      }

      if (
        realtimeClient.send({
          type: "jam_command",
          roomCode,
          action: "lock_queue",
          queueLocked: nextLocked,
        })
      ) {
        pendingJamCommands.push({ kind: "other" });
      }
    },

    jamPlaybackCommand: (action, positionMs) => {
      const s = get();
      const session = s.jamSession;
      const roomCode = session?.roomCode ?? s.jamRoomCode;
      if (!roomCode) return;

      if (session) {
        if (action === "play") {
          set({
            jamSession: {
              ...session,
              isPlaying: true,
              anchorServerTsMs: Date.now() + s.clockOffsetMs,
            },
          });
        } else if (action === "pause") {
          set({
            jamSession: {
              ...session,
              isPlaying: false,
            },
          });
        } else if (action === "seek" && positionMs !== undefined) {
          set({
            jamSession: {
              ...session,
              positionMs: Math.max(0, Math.round(positionMs)),
              anchorServerTsMs: Date.now() + s.clockOffsetMs,
            },
          });
        } else if (action === "next") {
          if (session.queue.length > 0) {
            const [head, ...rest] = session.queue;
            set({
              jamSession: {
                ...session,
                currentTrack: {
                  trackId: head.trackId,
                  title: head.title,
                  artist: head.artist,
                  album: head.album,
                  durationSec: head.durationSec,
                  coverUrl: head.coverUrl,
                },
                queue: rest,
                positionMs: 0,
                isPlaying: true,
                skipVoterIds: [],
                anchorServerTsMs: Date.now() + s.clockOffsetMs,
              },
            });
            const localHead =
              s.tracks.find((t) => t.id === head.trackId) ??
              s.queue.find((t) => t.id === head.trackId);
            if (s.jamRole === "host" && localHead && s.serverConfig.demoMode) {
              s.playTrack(localHead, s.queue.length > 0 ? s.queue : [localHead], 0, true);
            }
          } else if (s.jamRole === "host") {
            const activeId = session.currentTrack?.trackId ?? s.currentTrack?.id ?? null;
            const curIdx =
              s.queueIndex >= 0 && s.queue[s.queueIndex]
                ? s.queueIndex
                : activeId
                  ? s.queue.findIndex((t) => t.id === activeId)
                  : -1;
            const nextIdx =
              curIdx >= 0 && curIdx + 1 < s.queue.length
                ? curIdx + 1
                : s.repeatMode === "all" && s.queue.length > 0
                  ? 0
                  : -1;
            const nextLocal = nextIdx >= 0 ? s.queue[nextIdx] : undefined;
            if (
              nextLocal &&
              nextLocal.source !== "local_private" &&
              (nextLocal.id !== activeId || s.repeatMode === "all")
            ) {
              s.playTrack(nextLocal, s.queue, nextIdx);
              return;
            }
            audioEngine.pause();
            set({
              isPlaying: false,
              jamSession: {
                ...session,
                currentTrack: undefined,
                positionMs: 0,
                isPlaying: false,
                skipVoterIds: [],
              },
            });
            if (!session.currentTrack) {
              return;
            }
          } else {
            set({
              jamSession: {
                ...session,
                skipVoterIds: [],
              },
            });
          }
        }
      }

      if (
        realtimeClient.send({
          type: "jam_command",
          roomCode,
          action,
          positionMs:
            positionMs !== undefined ? Math.max(0, Math.round(positionMs)) : undefined,
        })
      ) {
        pendingJamCommands.push({ kind: "other" });
      }
    },

    jamUpdatePermissions: (permissions) => {
      const s = get();
      const session = s.jamSession;
      const roomCode = session?.roomCode ?? s.jamRoomCode;
      if (!roomCode) return;

      if (session) {
        set({
          jamSession: {
            ...session,
            permissions: {
              ...session.permissions,
              ...permissions,
            },
          },
        });
      }

      if (
        realtimeClient.send({
          type: "jam_command",
          roomCode,
          action: "set_permissions",
          permissions,
        })
      ) {
        pendingJamCommands.push({ kind: "other" });
      }
    },

    jamKickParticipant: (participantId) => {
      const s = get();
      const session = s.jamSession;
      const roomCode = session?.roomCode ?? s.jamRoomCode;
      if (!roomCode) return;

      if (session) {
        set({
          jamSession: {
            ...session,
            participants: session.participants.filter(
              (p) => p.participantId !== participantId
            ),
          },
        });
      }

      if (
        realtimeClient.send({
          type: "jam_command",
          roomCode,
          action: "kick",
          participantId,
        })
      ) {
        pendingJamCommands.push({ kind: "other" });
      }
    },

    searchJamTracks: async (query) => {
      const s = get();
      const q = query.trim();
      const roomCode = s.jamSession?.roomCode ?? s.jamRoomCode;
      const explicitCompanion = s.serverConfig.companionUrl?.trim() ?? "";
      const isGuest = s.sessionStatus === "guest_jam";
      const companionUrl = isGuest
        ? resolveGuestCompanionBase(explicitCompanion)
        : explicitCompanion;

      if (
        roomCode &&
        companionUrl &&
        (!s.serverConfig.demoMode || Boolean(explicitCompanion))
      ) {
        try {
          return await searchJamCatalog(companionUrl, roomCode, q, {
            token: s.jamParticipantToken || s.guestJamToken || s.jamHostToken,
            config: s.serverConfig,
          });
        } catch (err) {
          if (!s.serverConfig.demoMode) {
            set({
              jamError:
                err instanceof Error ? err.message : "Jam catalog search failed",
            });
            return [];
          }
        }
      }

      const lower = q.toLowerCase();
      return s.tracks
        .filter(
          (t) =>
            !lower ||
            t.title.toLowerCase().includes(lower) ||
            t.artist.toLowerCase().includes(lower) ||
            t.album.toLowerCase().includes(lower)
        )
        .slice(0, 20)
        .map(toJamTrackRef);
    },

    clearJamError: () => set({ jamError: null }),

    selectConnectDevice: (deviceId) => {
      if (!deviceId) return;
      get().transferPlayback(deviceId);
    },

    startJam: (partyRemoteOnly) => {
      void get().createJamSession(partyRemoteOnly);
    },

    leaveJam: () => {
      get().leaveJamSession();
    },

    uploadFileToCompanion: async (file) => {
      const { serverConfig, companionConnected, sessionStatus } = get();
      const companionUrl = serverConfig.companionUrl?.trim();
      const isDemo = serverConfig.demoMode || sessionStatus === "demo";

      if (companionUrl && companionConnected) {
        try {
          const form = new FormData();
          form.append("file", file, file.name);
          const res = await fetch(
            `${companionUrl.replace(/\/+$/, "")}/api/v1/ingest/upload`,
            {
              method: "POST",
              headers: companionAuthHeaders(serverConfig),
              body: form,
            }
          );
          if (res.ok) {
            await get().refreshCompanionData();
            notify(`Uploaded ${file.name} to library`, { tone: "success" });
            return;
          }
          if (!isDemo) {
            const errText = await res.text().catch(() => "");
            notify(
              `Upload failed (HTTP ${res.status})${errText ? `: ${errText.slice(0, 120)}` : ""}`,
              { tone: "warning" }
            );
            return;
          }
        } catch (err) {
          if (!isDemo) {
            notify(
              `Upload failed: ${err instanceof Error ? err.message : "Companion unreachable"}`,
              { tone: "warning" }
            );
            return;
          }
        }
      } else if (!isDemo) {
        notify("Gamify Companion is not connected. Configure it in Settings to upload.", {
          tone: "warning",
        });
        return;
      }

      const job: IngestJob = {
        id: `job-${Date.now()}`,
        sourceLabel: file.name,
        kind: "upload",
        status: "queued",
        progressPct: 20,
        createdAt: "Just now",
      };
      set((s) => ({ ingestJobs: [job, ...s.ingestJobs] }));
    },

    refreshCompanionData: async () => {
      const { serverConfig, gciToolsetEnabled } = get();
      const base = resolveEffectiveCompanionBase(serverConfig.companionUrl, gciToolsetEnabled);
      if (!base) return;

      try {
        const headers = companionAuthHeaders(serverConfig);
        const [jobsRes, subsRes] = await Promise.all([
          fetch(`${base}/api/v1/ingest/jobs`, { headers }),
          fetch(`${base}/api/v1/subscriptions`, { headers }),
        ]);
        if (jobsRes.ok) {
          const rawJobs = (await jobsRes.json()) as Array<{
            id: string;
            sourceLabel: string;
            kind: { direct_upload?: unknown };
            status: string;
            progressPct: number;
            createdAt: string;
            error?: string;
          }>;
          const nativeJobs: IngestJob[] = rawJobs.map((j) => ({
            id: j.id,
            sourceLabel: j.sourceLabel,
            kind: "upload",
            status: normalizeCompanionStatus(j.status),
            progressPct: j.progressPct,
            createdAt: new Date(j.createdAt).toLocaleTimeString(),
            error: j.error,
          }));
          set({ ingestJobs: nativeJobs, companionConnected: true });
        }
        if (subsRes.ok) {
          const subs = (await subsRes.json()) as PlaylistSubscription[];
          set({ subscriptions: subs });
        }
      } catch {
        set({ companionConnected: false });
      }
    },

    deleteSubscription: async (id) => {
      const { serverConfig, companionConnected, gciToolsetEnabled } = get();
      const base = resolveEffectiveCompanionBase(serverConfig.companionUrl, gciToolsetEnabled);
      if (base && companionConnected) {
        await fetch(`${base}/api/v1/subscriptions/${id}`, {
          method: "DELETE",
          headers: companionAuthHeaders(serverConfig),
        }).catch(() => {});
      }
      set((s) => ({
        subscriptions: s.subscriptions.filter((sub) => sub.id !== id),
      }));
    },

    cancelIngestJob: async (jobId) => {
      const { serverConfig, companionConnected, gciToolsetEnabled } = get();
      const base = resolveEffectiveCompanionBase(serverConfig.companionUrl, gciToolsetEnabled);
      if (base && companionConnected) {
        await fetch(`${base}/api/v1/ingest/jobs/${encodeURIComponent(jobId)}/cancel`, {
          method: "POST",
          headers: companionAuthHeaders(serverConfig),
        }).catch(() => {});
      }
      set((s) => ({
        ingestJobs: s.ingestJobs.map((j) =>
          j.id === jobId
            ? { ...j, status: "failed", progressPct: 100, error: "Cancelled by user" }
            : j
        ),
      }));
    },

    cancelAllIngestJobs: async () => {
      const { serverConfig, companionConnected, gciToolsetEnabled } = get();
      const base = resolveEffectiveCompanionBase(serverConfig.companionUrl, gciToolsetEnabled);
      if (base && companionConnected) {
        await fetch(`${base}/api/v1/ingest/jobs/cancel-all`, {
          method: "POST",
          headers: companionAuthHeaders(serverConfig),
        }).catch(() => {});
      }
      set((s) => ({
        ingestJobs: s.ingestJobs.map((j) =>
          j.status !== "completed" && j.status !== "failed"
            ? { ...j, status: "failed", progressPct: 100, error: "Cancelled by user" }
            : j
        ),
      }));
    },
  };
};
