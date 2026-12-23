import { companionAuthHeaders, getCachedCompanionSession } from "../store/clientContext";
import type {
  CastDiagnostics,
  CastTarget,
  ConnectDevice,
  DevicePlatform,
  JamPermissions,
  JamSession,
  JamTrackRef,
  PlaybackSnapshot,
  RealtimeMessage,
  RepeatMode,
  ServerConfig,
  WsStatus,
} from "../types/music";

const DEFAULT_PING_INTERVAL_MS = 10_000;
const AUTH_ACK_TIMEOUT_MS = 8_000;
const PLAYBACK_PUBLISH_THROTTLE_MS = 1_500;
const MAX_BACKOFF_MS = 30_000;

export const TERMINAL_REALTIME_ERROR_CODES = new Set([
  "session_replaced",
  "kicked",
  "jam_ended",
  "host_timeout",
  "jam_expired",
  "auth_failed",
]);

export interface RealtimeConnectOptions {
  companionUrl: string;
  deviceId: string;
  deviceName?: string;
  platform?: DevicePlatform;
  user?: string;
  password?: string;
  sessionToken?: string;
  guestToken?: string;
  roomCode?: string | null;
  autoReconnect?: boolean;
  pingIntervalMs?: number;
}

export interface RealtimeErrorEvent {
  code: string;
  message: string;
  fatal: boolean;
}

export interface RealtimeClientHandlers {
  onStatusChange?: (
    status: WsStatus,
    meta: { authenticated: boolean; role: string }
  ) => void;
  onClockOffset?: (offsetMs: number, rttMs: number | null) => void;
  onDeviceList?: (devices: ConnectDevice[]) => void;
  onDeviceAnnounce?: (device: ConnectDevice) => void;
  onPlaybackState?: (msg: Extract<RealtimeMessage, { type: "playback_state" }>) => void;
  onRemoteCommand?: (msg: Extract<RealtimeMessage, { type: "remote_command" }>) => void;
  onPlaybackTransfer?: (msg: Extract<RealtimeMessage, { type: "playback_transfer" }>) => void;
  onCastTargets?: (
    targets: CastTarget[],
    diagnostics?: CastDiagnostics
  ) => void;
  onJamStateSync?: (msg: Extract<RealtimeMessage, { type: "jam_state_sync" }>) => void;
  onError?: (err: RealtimeErrorEvent) => void;
  onRawMessage?: (msg: RealtimeMessage) => void;
}

export interface PublicJamSummary {
  roomCode: string;
  hostUser: string;
  partyRemoteOnly: boolean;
  queueLocked: boolean;
  participantCount: number;
  isPlaying: boolean;
  currentTrack?: JamTrackRef;
  permissions: JamPermissions;
  expiresInSecs: number;
}

export interface CreateJamRoomResponse {
  session: JamSession;
  hostToken: string;
  guestToken: string;
  invitePath: string;
  qrPayload: string;
}

export interface JoinJamRoomResponse {
  session: JamSession;
  participantId: string;
  participantToken: string;
  isGuest: boolean;
}

export interface RotateInviteResponse {
  roomCode: string;
  guestToken: string;
  invitePath: string;
  qrPayload: string;
}

export function buildRealtimeWsUrl(companionUrl: string): string {
  const trimmed = companionUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/^https?:/i.test(trimmed)) {
    return trimmed
      .replace(/^http:/i, "ws:")
      .replace(/^https:/i, "wss:")
      .concat("/ws/realtime");
  }
  if (/^wss?:/i.test(trimmed)) {
    return `${trimmed}/ws/realtime`;
  }
  return "";
}

export function normalizeUnitVolumeToPercent(unitVol: number): number {
  const safe = Number.isFinite(unitVol) ? unitVol : 0;
  return Math.round(Math.max(0, Math.min(1, safe)) * 100);
}

export function clampPercentInt(pct: number): number {
  const safe = Number.isFinite(pct) ? pct : 0;
  return Math.round(Math.max(0, Math.min(100, safe)));
}

export function clampUInt(val: number): number {
  const safe = Number.isFinite(val) ? val : 0;
  return Math.max(0, Math.round(safe));
}

export function computeJamPlaybackPositionMs(
  session: JamSession,
  clockOffsetMs: number,
  nowMs = Date.now()
): number {
  if (!session.isPlaying) {
    return Math.max(0, Math.round(session.positionMs));
  }
  const estimatedServerNow = nowMs + clockOffsetMs;
  const elapsed = Math.max(0, estimatedServerNow - session.anchorServerTsMs);
  const raw = Math.max(0, Math.round(session.positionMs + elapsed));
  const durationMs =
    session.currentTrack?.durationSec && session.currentTrack.durationSec > 0
      ? session.currentTrack.durationSec * 1000
      : Number.POSITIVE_INFINITY;
  return Math.min(durationMs, raw);
}

export function sanitizeOutboundRealtimeMessage(
  msg: RealtimeMessage
): RealtimeMessage {
  switch (msg.type) {
    case "playback_state":
      return {
        ...msg,
        positionMs: clampUInt(msg.positionMs),
        volume: clampPercentInt(msg.volume),
        durationSec:
          msg.durationSec !== undefined ? clampUInt(msg.durationSec) : undefined,
        serverTsMs: Math.round(msg.serverTsMs),
      };
    case "remote_command":
      return {
        ...msg,
        positionMs:
          msg.positionMs !== undefined ? clampUInt(msg.positionMs) : undefined,
        volume:
          msg.volume !== undefined ? clampPercentInt(msg.volume) : undefined,
      };
    case "playback_transfer":
      return {
        ...msg,
        positionMs: clampUInt(msg.positionMs),
      };
    case "cast_command":
      return {
        ...msg,
        positionMs:
          msg.positionMs !== undefined ? clampUInt(msg.positionMs) : undefined,
        volume:
          msg.volume !== undefined ? clampPercentInt(msg.volume) : undefined,
      };
    case "jam_command":
      return {
        ...msg,
        positionMs:
          msg.positionMs !== undefined ? clampUInt(msg.positionMs) : undefined,
      };
    default:
      return msg;
  }
}

export async function parseCompanionHttpError(res: Response): Promise<string> {
  try {
    const raw = (await res.text()).trim();
    if (!raw) return `Companion error (${res.status})`;
    try {
      const parsed = JSON.parse(raw) as { error?: unknown; message?: unknown };
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        return parsed.error.trim();
      }
      if (typeof parsed.message === "string" && parsed.message.trim()) {
        return parsed.message.trim();
      }
    } catch {
      // plain-text error response from Companion
    }
    return raw;
  } catch {
    return `Companion error (${res.status})`;
  }
}

export class RealtimeClient {
  private ws: WebSocket | null = null;
  private connectOptions: RealtimeConnectOptions | null = null;
  private handlers: RealtimeClientHandlers = {};
  private intentionallyClosed = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private authTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPlaybackPublishAt = 0;

  private wsStatus: WsStatus = "disconnected";
  private authenticated = false;
  private role = "none";
  private clockOffsetMs = 0;
  private bestRttMs = Number.POSITIVE_INFINITY;
  private lastRttMs: number | null = null;
  private lastError: RealtimeErrorEvent | null = null;

  getStatus(): WsStatus {
    return this.wsStatus;
  }

  isAuthenticated(): boolean {
    return this.authenticated;
  }

  getRole(): string {
    return this.role;
  }

  getClockOffsetMs(): number {
    return this.clockOffsetMs;
  }

  getLastRttMs(): number | null {
    return this.lastRttMs;
  }

  getCurrentRoomCode(): string | null {
    return this.connectOptions?.roomCode?.trim().toUpperCase() || null;
  }

  setHandlers(handlers: RealtimeClientHandlers): void {
    this.handlers = handlers;
  }

  connect(
    options: RealtimeConnectOptions,
    handlers?: RealtimeClientHandlers
  ): void {
    if (handlers) {
      this.handlers = handlers;
    }

    const wsUrl = buildRealtimeWsUrl(options.companionUrl);
    if (!wsUrl || typeof WebSocket === "undefined") {
      return;
    }

    this.clearTimers();
    this.detachSocket();

    this.connectOptions = {
      ...options,
      roomCode: options.roomCode?.trim().toUpperCase() || null,
      autoReconnect: options.autoReconnect ?? true,
    };
    this.intentionallyClosed = false;
    this.reconnectAttempt = 0;
    this.authenticated = false;
    this.role = "none";
    this.lastError = null;
    this.bestRttMs = Number.POSITIVE_INFINITY;
    this.lastRttMs = null;

    this.openSocket();
  }

  reconnectForRoom(
    roomCode: string | null,
    guestTokenOverride?: string
  ): void {
    if (!this.connectOptions) return;

    const nextRoom = roomCode?.trim().toUpperCase() || null;
    const prevRoom = this.connectOptions.roomCode?.trim().toUpperCase() || null;
    const nextGuestToken =
      guestTokenOverride !== undefined
        ? guestTokenOverride.trim() || undefined
        : this.connectOptions.guestToken;

    const roomChanged = nextRoom !== prevRoom;
    const tokenChanged = nextGuestToken !== this.connectOptions.guestToken;

    this.connectOptions = {
      ...this.connectOptions,
      roomCode: nextRoom,
      guestToken: nextGuestToken,
    };

    const isActive =
      this.ws !== null ||
      this.reconnectTimer !== null ||
      this.wsStatus === "connecting" ||
      this.wsStatus === "connected";

    if (!isActive || (!roomChanged && !tokenChanged)) {
      return;
    }

    this.clearTimers();
    this.detachSocket();
    this.intentionallyClosed = false;
    this.reconnectAttempt = 0;
    this.authenticated = false;
    this.openSocket();
  }

  setJamRoom(roomCode: string | null): void {
    this.reconnectForRoom(roomCode);
  }

  disconnect(): void {
    this.intentionallyClosed = true;
    this.clearTimers();
    this.detachSocket();
    this.authenticated = false;
    this.role = "none";
    this.lastError = null;
    this.setStatus("disconnected");
  }

  send(msg: RealtimeMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const sanitized = sanitizeOutboundRealtimeMessage(msg);
    this.ws.send(JSON.stringify(sanitized));
    return true;
  }

  sendPing(): boolean {
    return this.send({
      type: "ping",
      clientTsMs: Date.now(),
    });
  }

  publishPlaybackState(
    snapshot: {
      sourceDeviceId: string;
      activeDeviceId: string;
      trackId?: string;
      title?: string;
      artist?: string;
      album?: string;
      durationSec?: number;
      positionMs: number;
      isPlaying: boolean;
      unitVolume: number;
      shuffle: boolean;
      repeatMode: RepeatMode;
      queueTrackIds: string[];
    },
    force = false
  ): boolean {
    const now = Date.now();
    if (!force && now - this.lastPlaybackPublishAt < PLAYBACK_PUBLISH_THROTTLE_MS) {
      return false;
    }
    const payload: PlaybackSnapshot = {
      sourceDeviceId: snapshot.sourceDeviceId,
      activeDeviceId: snapshot.activeDeviceId,
      trackId: snapshot.trackId,
      title: snapshot.title,
      artist: snapshot.artist,
      album: snapshot.album,
      durationSec:
        snapshot.durationSec !== undefined
          ? clampUInt(snapshot.durationSec)
          : undefined,
      positionMs: clampUInt(snapshot.positionMs),
      isPlaying: snapshot.isPlaying,
      volume: normalizeUnitVolumeToPercent(snapshot.unitVolume),
      shuffle: snapshot.shuffle,
      repeatMode: snapshot.repeatMode,
      queueTrackIds: snapshot.queueTrackIds,
      serverTsMs: now + this.clockOffsetMs,
    };
    const sent = this.send({
      type: "playback_state",
      ...payload,
    });
    if (sent) {
      this.lastPlaybackPublishAt = now;
    }
    return sent;
  }

  private openSocket(): void {
    if (!this.connectOptions || typeof WebSocket === "undefined") {
      return;
    }
    const wsUrl = buildRealtimeWsUrl(this.connectOptions.companionUrl);
    if (!wsUrl) {
      this.setStatus("error");
      return;
    }

    this.setStatus("connecting");

    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      this.setStatus("error");
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws || !this.connectOptions) return;
      this.setStatus("connected");
      const opts = this.connectOptions;
      const resolvedSessionToken =
        opts.sessionToken?.trim() ||
        (opts.user?.trim() && opts.password
          ? getCachedCompanionSession(
              {
                companionUrl: opts.companionUrl,
                username: opts.user.trim(),
                password: opts.password,
                demoMode: false,
              },
              opts.companionUrl
            )?.token
          : undefined);
      const hasSessionToken = Boolean(resolvedSessionToken);
      const hasUser = Boolean(opts.user?.trim() && opts.password);
      const hasGuest = Boolean(opts.guestToken?.trim() && opts.roomCode?.trim());

      const authHello: RealtimeMessage = hasSessionToken
        ? {
            type: "auth_hello",
            deviceId: opts.deviceId,
            deviceName: opts.deviceName?.trim() || "Gamify Web",
            platform: opts.platform ?? "Web",
            sessionToken: resolvedSessionToken,
            roomCode: opts.roomCode?.trim().toUpperCase() || undefined,
          }
        : hasUser
          ? {
              type: "auth_hello",
              deviceId: opts.deviceId,
              deviceName: opts.deviceName?.trim() || "Gamify Web",
              platform: opts.platform ?? "Web",
              user: opts.user?.trim(),
              password: opts.password,
              roomCode: opts.roomCode?.trim().toUpperCase() || undefined,
            }
          : hasGuest
            ? {
                type: "auth_hello",
                deviceId: opts.deviceId,
                deviceName: opts.deviceName?.trim() || "Gamify Web",
                platform: opts.platform ?? "Web",
                guestToken: opts.guestToken?.trim(),
                roomCode: opts.roomCode?.trim().toUpperCase(),
              }
            : {
                type: "auth_hello",
                deviceId: opts.deviceId,
                deviceName: opts.deviceName?.trim() || "Gamify Web",
                platform: opts.platform ?? "Web",
                user: opts.user?.trim() || undefined,
                password: opts.password || undefined,
                guestToken: opts.guestToken?.trim() || undefined,
                roomCode: opts.roomCode?.trim().toUpperCase() || undefined,
              };

      this.send(authHello);

      if (this.authTimeoutTimer !== null) {
        clearTimeout(this.authTimeoutTimer);
      }
      this.authTimeoutTimer = setTimeout(() => {
        this.authTimeoutTimer = null;
        if (this.ws === ws && !this.authenticated) {
          try {
            ws.close();
          } catch {
            // ignore close error
          }
        }
      }, AUTH_ACK_TIMEOUT_MS);
    };

    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      let parsed: RealtimeMessage;
      try {
        parsed = JSON.parse(String(event.data)) as RealtimeMessage;
      } catch {
        // Ignore malformed JSON frames cleanly
        return;
      }
      if (!parsed || typeof parsed !== "object" || !("type" in parsed)) {
        return;
      }
      this.handleMessage(ws, parsed);
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.setStatus("error");
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.clearTimers();
      this.ws = null;
      this.authenticated = false;

      if (this.intentionallyClosed || this.connectOptions?.autoReconnect === false) {
        if (this.wsStatus !== "error" || !this.lastError?.fatal) {
          this.setStatus("disconnected");
        }
        return;
      }

      this.scheduleReconnect();
    };
  }

  private handleMessage(ws: WebSocket, msg: RealtimeMessage): void {
    this.handlers.onRawMessage?.(msg);

    switch (msg.type) {
      case "auth_ack": {
        if (this.authTimeoutTimer !== null) {
          clearTimeout(this.authTimeoutTimer);
          this.authTimeoutTimer = null;
        }
        if (msg.ok) {
          this.authenticated = true;
          this.role = msg.role || "user";
          this.reconnectAttempt = 0;
          this.bestRttMs = Number.POSITIVE_INFINITY;
          this.lastRttMs = null;
          this.clockOffsetMs = msg.serverTsMs - Date.now();
          this.setStatus("connected");
          this.handlers.onClockOffset?.(this.clockOffsetMs, null);
          this.startPingLoop();
        } else {
          this.authenticated = false;
          this.role = "none";
          const errEvent: RealtimeErrorEvent = {
            code: "auth_failed",
            message: msg.error || "Realtime authentication failed",
            fatal: true,
          };
          this.lastError = errEvent;
          this.intentionallyClosed = true;
          this.setStatus("error");
          this.handlers.onError?.(errEvent);
          this.clearTimers();
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
        break;
      }

      case "pong": {
        const now = Date.now();
        const rtt = Math.max(0, now - msg.clientTsMs);
        const serverTs =
          typeof msg.serverTsMs === "number" ? msg.serverTsMs : now;
        const sampleOffset = serverTs + Math.round(rtt / 2) - now;
        if (this.lastRttMs === null) {
          this.bestRttMs = rtt;
          this.clockOffsetMs = sampleOffset;
        } else if (
          rtt <= Math.max(this.bestRttMs, 1) * 1.25 ||
          this.bestRttMs === Number.POSITIVE_INFINITY
        ) {
          this.bestRttMs = Math.min(this.bestRttMs, rtt);
          this.clockOffsetMs = Math.round(
            this.clockOffsetMs * 0.6 + sampleOffset * 0.4
          );
        }
        this.lastRttMs = rtt;
        this.handlers.onClockOffset?.(this.clockOffsetMs, rtt);
        break;
      }

      case "device_list":
        this.handlers.onDeviceList?.(msg.devices);
        break;

      case "device_announce":
        this.handlers.onDeviceAnnounce?.(msg.device);
        break;

      case "playback_state":
        this.handlers.onPlaybackState?.(msg);
        break;

      case "remote_command":
        this.handlers.onRemoteCommand?.(msg);
        break;

      case "playback_transfer":
        this.handlers.onPlaybackTransfer?.(msg);
        break;

      case "cast_targets":
        this.handlers.onCastTargets?.(msg.targets, msg.diagnostics);
        break;

      case "jam_state_sync":
        this.clockOffsetMs = msg.serverTsMs - Date.now();
        this.handlers.onJamStateSync?.(msg);
        break;

      case "error": {
        const fatal = TERMINAL_REALTIME_ERROR_CODES.has(msg.code);
        const errEvent: RealtimeErrorEvent = {
          code: msg.code,
          message: msg.message,
          fatal,
        };
        this.lastError = errEvent;
        this.handlers.onError?.(errEvent);
        if (fatal) {
          this.intentionallyClosed = true;
          this.clearTimers();
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
        break;
      }

      default:
        break;
    }
  }

  private startPingLoop(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
    }
    const intervalMs =
      this.connectOptions?.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.pingTimer = setInterval(() => {
      this.sendPing();
    }, intervalMs);
  }

  private scheduleReconnect(): void {
    if (
      this.intentionallyClosed ||
      !this.connectOptions ||
      this.connectOptions.autoReconnect === false
    ) {
      return;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
    }
    const baseDelay = Math.min(
      MAX_BACKOFF_MS,
      1_000 * 2 ** Math.min(this.reconnectAttempt, 5)
    );
    const jitter = Math.floor(Math.random() * 150);
    this.reconnectAttempt += 1;
    this.setStatus("connecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.intentionallyClosed) {
        this.openSocket();
      }
    }, baseDelay + jitter);
  }

  private setStatus(status: WsStatus): void {
    this.wsStatus = status;
    this.handlers.onStatusChange?.(status, {
      authenticated: this.authenticated,
      role: this.role,
    });
  }

  private detachSocket(): void {
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close();
      } catch {
        // ignore close errors
      }
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.authTimeoutTimer !== null) {
      clearTimeout(this.authTimeoutTimer);
      this.authTimeoutTimer = null;
    }
  }
}

export const realtimeClient = new RealtimeClient();

// ─── Companion Jam REST API Helpers ──────────────────────────────────────────

export async function createJamRoom(
  companionUrl: string,
  config: ServerConfig,
  body: {
    hostDeviceId: string;
    hostDisplayName?: string;
    partyRemoteOnly: boolean;
    permissions?: Partial<JamPermissions>;
  }
): Promise<CreateJamRoomResponse> {
  const base = companionUrl.trim().replace(/\/+$/, "");
  const res = await fetch(`${base}/api/v1/jam/sessions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...companionAuthHeaders(config),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(await parseCompanionHttpError(res));
  }
  return (await res.json()) as CreateJamRoomResponse;
}

export async function fetchPublicJamSummary(
  companionUrl: string,
  code: string
): Promise<PublicJamSummary> {
  const base = companionUrl.trim().replace(/\/+$/, "");
  const res = await fetch(
    `${base}/api/v1/jam/${encodeURIComponent(code.trim())}`
  );
  if (!res.ok) {
    throw new Error(await parseCompanionHttpError(res));
  }
  return (await res.json()) as PublicJamSummary;
}

export async function joinJamRoom(
  companionUrl: string,
  code: string,
  body: {
    guestToken?: string;
    displayName?: string;
    deviceId?: string;
  },
  config?: ServerConfig
): Promise<JoinJamRoomResponse> {
  const base = companionUrl.trim().replace(/\/+$/, "");
  const authHeaders =
    config && !config.demoMode && config.username && config.password
      ? companionAuthHeaders(config)
      : {};
  const res = await fetch(
    `${base}/api/v1/jam/${encodeURIComponent(code.trim())}/join`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
      },
      body: JSON.stringify(body),
    }
  );
  if (!res.ok) {
    throw new Error(await parseCompanionHttpError(res));
  }
  return (await res.json()) as JoinJamRoomResponse;
}

export async function rotateJamInvite(
  companionUrl: string,
  code: string,
  opts: { hostToken?: string | null; config?: ServerConfig }
): Promise<RotateInviteResponse> {
  const base = companionUrl.trim().replace(/\/+$/, "");
  const headers: Record<string, string> = {};
  if (opts.config && !opts.config.demoMode) {
    Object.assign(headers, companionAuthHeaders(opts.config));
  }
  if (opts.hostToken?.trim()) {
    headers["X-Jam-Host-Token"] = opts.hostToken.trim();
  }
  const res = await fetch(
    `${base}/api/v1/jam/${encodeURIComponent(code.trim())}/invite`,
    {
      method: "POST",
      headers,
    }
  );
  if (!res.ok) {
    throw new Error(await parseCompanionHttpError(res));
  }
  return (await res.json()) as RotateInviteResponse;
}

export async function endJamRoomRest(
  companionUrl: string,
  code: string,
  opts: { hostToken?: string | null; config?: ServerConfig }
): Promise<void> {
  const base = companionUrl.trim().replace(/\/+$/, "");
  const headers: Record<string, string> = {};
  if (opts.config && !opts.config.demoMode) {
    Object.assign(headers, companionAuthHeaders(opts.config));
  }
  if (opts.hostToken?.trim()) {
    headers["X-Jam-Host-Token"] = opts.hostToken.trim();
  }
  const res = await fetch(
    `${base}/api/v1/jam/${encodeURIComponent(code.trim())}`,
    {
      method: "DELETE",
      headers,
    }
  );
  if (!res.ok && res.status !== 204 && res.status !== 404) {
    throw new Error(await parseCompanionHttpError(res));
  }
}

export async function searchJamCatalog(
  companionUrl: string,
  code: string,
  query: string,
  opts: { token?: string | null; config?: ServerConfig; limit?: number }
): Promise<JamTrackRef[]> {
  const base = companionUrl.trim().replace(/\/+$/, "");
  const params = new URLSearchParams({
    q: query,
    limit: String(opts.limit ?? 20),
  });
  if (opts.token?.trim()) {
    params.set("token", opts.token.trim());
  }
  const headers: Record<string, string> = {};
  if (opts.token?.trim()) {
    headers["X-Jam-Token"] = opts.token.trim();
  }
  if (opts.config && !opts.config.demoMode) {
    Object.assign(headers, companionAuthHeaders(opts.config));
  }

  const res = await fetch(
    `${base}/api/v1/jam/${encodeURIComponent(code.trim())}/search?${params.toString()}`,
    { headers }
  );
  if (!res.ok) {
    throw new Error(await parseCompanionHttpError(res));
  }
  const data = (await res.json()) as { tracks?: JamTrackRef[] };
  return Array.isArray(data.tracks) ? data.tracks : [];
}

export function resolveJamMediaUrl(
  companionUrl: string,
  relativeOrFullUrl?: string | null,
  token?: string | null
): string | undefined {
  if (!relativeOrFullUrl?.trim()) return undefined;
  const raw = relativeOrFullUrl.trim();
  let full: string;
  if (/^https?:\/\//i.test(raw) || raw.startsWith("data:") || raw.startsWith("blob:")) {
    full = raw;
  } else {
    const base = companionUrl.trim().replace(/\/+$/, "");
    if (!base) return raw;
    full = `${base}${raw.startsWith("/") ? "" : "/"}${raw}`;
  }

  if (token?.trim() && !full.includes("token=") && !full.startsWith("data:") && !full.startsWith("blob:")) {
    const sep = full.includes("?") ? "&" : "?";
    full = `${full}${sep}token=${encodeURIComponent(token.trim())}`;
  }
  return full;
}
