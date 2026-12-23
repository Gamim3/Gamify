/**
 * Serverless WebRTC DataChannel peer-to-peer link for Gamify.
 *
 * Enables direct device pairing, remote playback control, queue handoff,
 * and SHA-256 verified chunked transfer with ZERO Companion server.
 */

export const PAIRING_SIGNAL_PREFIX = "GP2P1:";
export const P2P_PROTOCOL_VERSION = 1 as const;
export const P2P_DATA_CHANNEL_LABEL = "gamify-p2p-link";

export type P2pPairingSignalType = "offer" | "answer";

export interface P2pPairingSignal {
  v: 1;
  type: P2pPairingSignalType;
  sdp: string;
  deviceName: string;
  createdAt?: number;
}

export type P2pRemoteCommandAction =
  | "play"
  | "pause"
  | "next"
  | "prev"
  | "seek"
  | "volume";

export interface P2pHandoffTrackRef {
  id: string;
  title: string;
  artist: string;
  album?: string;
  durationSecs?: number;
  coverArtUrl?: string;
}

export type P2pLinkMessage =
  | {
      type: "hello";
      deviceName: string;
      protocolVersion: 1;
      capabilities?: string[];
    }
  | {
      type: "command";
      action: P2pRemoteCommandAction;
      value?: number;
    }
  | {
      type: "state_sync";
      title: string;
      artist: string;
      album?: string;
      trackId?: string;
      positionSec: number;
      durationSec?: number;
      isPlaying: boolean;
      volume?: number;
    }
  | {
      type: "queue_handoff";
      tracks: P2pHandoffTrackRef[];
      activeIndex: number;
      positionSec: number;
      isPlaying?: boolean;
    }
  | {
      type: "track_chunk";
      transferId: string;
      trackId: string;
      chunkIndex: number;
      totalChunks: number;
      dataBase64: string;
      sha256?: string;
    }
  | {
      type: "track_chunk_ack";
      transferId: string;
      chunkIndex: number;
      ok: boolean;
      verifiedSha256?: string;
      error?: string;
    };

export type P2pLinkStatus =
  | "idle"
  | "creating_offer"
  | "awaiting_answer"
  | "creating_answer"
  | "connecting"
  | "connected"
  | "disconnected"
  | "error";

export interface MobileP2pLinkSessionOptions {
  deviceName?: string;
  iceServers?: RTCIceServer[];
  iceGatheringTimeoutMs?: number;
  onStatusChange?: (status: P2pLinkStatus) => void;
  onMessage?: (message: P2pLinkMessage) => void;
  onPeerInfo?: (peerDeviceName: string) => void;
  onError?: (error: string) => void;
  rtcPeerConnectionFactory?: (config?: RTCConfiguration) => RTCPeerConnection;
}

const VALID_COMMAND_ACTIONS = new Set<P2pRemoteCommandAction>([
  "play",
  "pause",
  "next",
  "prev",
  "seek",
  "volume",
]);

const MAX_SIGNAL_RAW_LENGTH = 65_536;
const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
];

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) {
    return null;
  }
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Encodes a WebRTC SDP offer/answer and device name into a compact base64url pairing code.
 */
export function encodePairingSignal(
  signal: Omit<P2pPairingSignal, "v"> & { v?: 1 }
): string {
  const type = signal.type;
  if (type !== "offer" && type !== "answer") {
    throw new Error(`Unsupported pairing signal type: ${String(type)}`);
  }
  const sdp = typeof signal.sdp === "string" ? signal.sdp.trim() : "";
  if (!sdp) {
    throw new Error("Pairing signal requires a non-empty SDP payload");
  }
  const deviceName =
    typeof signal.deviceName === "string" && signal.deviceName.trim()
      ? signal.deviceName.trim().slice(0, 64)
      : "Gamify Device";

  const payload: P2pPairingSignal = {
    v: 1,
    type,
    sdp,
    deviceName,
    ...(typeof signal.createdAt === "number" && Number.isFinite(signal.createdAt)
      ? { createdAt: Math.round(signal.createdAt) }
      : {}),
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
  return `${PAIRING_SIGNAL_PREFIX}${bytesToBase64Url(jsonBytes)}`;
}

/**
 * Decodes and validates a compact base64url pairing code.
 * Returns null if the input is malformed, truncated, or fails schema validation.
 */
export function decodePairingSignal(rawCode: string): P2pPairingSignal | null {
  if (typeof rawCode !== "string") return null;
  const trimmed = rawCode.trim();
  if (!trimmed || trimmed.length > MAX_SIGNAL_RAW_LENGTH) return null;
  if (!trimmed.startsWith(PAIRING_SIGNAL_PREFIX)) return null;

  const encoded = trimmed.slice(PAIRING_SIGNAL_PREFIX.length).trim();
  if (!encoded) return null;

  const bytes = base64UrlToBytes(encoded);
  if (!bytes || bytes.length === 0) return null;

  let parsed: unknown;
  try {
    const jsonText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  if (record.v !== 1) return null;
  if (record.type !== "offer" && record.type !== "answer") return null;
  if (typeof record.sdp !== "string" || !record.sdp.trim()) return null;
  if (typeof record.deviceName !== "string" || !record.deviceName.trim()) {
    return null;
  }

  const out: P2pPairingSignal = {
    v: 1,
    type: record.type,
    sdp: record.sdp.trim(),
    deviceName: record.deviceName.trim().slice(0, 64),
  };

  if (typeof record.createdAt === "number" && Number.isFinite(record.createdAt)) {
    out.createdAt = Math.round(record.createdAt);
  }

  return out;
}

/**
 * Serializes a typed P2P link protocol message to JSON.
 */
export function serializeP2pMessage(message: P2pLinkMessage): string {
  return JSON.stringify(message);
}

/**
 * Parses and validates an incoming JSON P2P link protocol message.
 * Returns null for malformed JSON or unknown/invalid message payloads.
 */
export function parseP2pMessage(raw: string): P2pLinkMessage | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const rec = parsed as Record<string, unknown>;
  switch (rec.type) {
    case "hello": {
      if (typeof rec.deviceName !== "string" || !rec.deviceName.trim()) {
        return null;
      }
      if (rec.protocolVersion !== 1) return null;
      const capabilities = Array.isArray(rec.capabilities)
        ? rec.capabilities.filter((c): c is string => typeof c === "string")
        : undefined;
      return {
        type: "hello",
        deviceName: rec.deviceName.trim().slice(0, 64),
        protocolVersion: 1,
        ...(capabilities ? { capabilities } : {}),
      };
    }

    case "command": {
      if (
        typeof rec.action !== "string" ||
        !VALID_COMMAND_ACTIONS.has(rec.action as P2pRemoteCommandAction)
      ) {
        return null;
      }
      const action = rec.action as P2pRemoteCommandAction;
      if (rec.value !== undefined) {
        if (typeof rec.value !== "number" || !Number.isFinite(rec.value)) {
          return null;
        }
      }
      return {
        type: "command",
        action,
        ...(rec.value !== undefined ? { value: rec.value } : {}),
      };
    }

    case "state_sync": {
      if (typeof rec.title !== "string" || typeof rec.artist !== "string") {
        return null;
      }
      if (
        typeof rec.positionSec !== "number" ||
        !Number.isFinite(rec.positionSec) ||
        rec.positionSec < 0
      ) {
        return null;
      }
      if (typeof rec.isPlaying !== "boolean") return null;
      return {
        type: "state_sync",
        title: rec.title,
        artist: rec.artist,
        ...(typeof rec.album === "string" ? { album: rec.album } : {}),
        ...(typeof rec.trackId === "string" ? { trackId: rec.trackId } : {}),
        positionSec: rec.positionSec,
        ...(typeof rec.durationSec === "number" && Number.isFinite(rec.durationSec)
          ? { durationSec: rec.durationSec }
          : {}),
        isPlaying: rec.isPlaying,
        ...(typeof rec.volume === "number" && Number.isFinite(rec.volume)
          ? { volume: Math.max(0, Math.min(1, rec.volume)) }
          : {}),
      };
    }

    case "queue_handoff": {
      if (!Array.isArray(rec.tracks)) return null;
      if (
        typeof rec.activeIndex !== "number" ||
        !Number.isInteger(rec.activeIndex) ||
        rec.activeIndex < 0
      ) {
        return null;
      }
      if (
        typeof rec.positionSec !== "number" ||
        !Number.isFinite(rec.positionSec) ||
        rec.positionSec < 0
      ) {
        return null;
      }
      const tracks: P2pHandoffTrackRef[] = [];
      for (const item of rec.tracks) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return null;
        }
        const t = item as Record<string, unknown>;
        if (
          typeof t.id !== "string" ||
          !t.id.trim() ||
          typeof t.title !== "string" ||
          typeof t.artist !== "string"
        ) {
          return null;
        }
        tracks.push({
          id: t.id,
          title: t.title,
          artist: t.artist,
          ...(typeof t.album === "string" ? { album: t.album } : {}),
          ...(typeof t.durationSecs === "number" && Number.isFinite(t.durationSecs)
            ? { durationSecs: t.durationSecs }
            : {}),
          ...(typeof t.coverArtUrl === "string" ? { coverArtUrl: t.coverArtUrl } : {}),
        });
      }
      return {
        type: "queue_handoff",
        tracks,
        activeIndex: rec.activeIndex,
        positionSec: rec.positionSec,
        ...(typeof rec.isPlaying === "boolean" ? { isPlaying: rec.isPlaying } : {}),
      };
    }

    case "track_chunk": {
      if (
        typeof rec.transferId !== "string" ||
        !rec.transferId.trim() ||
        typeof rec.trackId !== "string" ||
        !rec.trackId.trim() ||
        typeof rec.chunkIndex !== "number" ||
        !Number.isInteger(rec.chunkIndex) ||
        rec.chunkIndex < 0 ||
        typeof rec.totalChunks !== "number" ||
        !Number.isInteger(rec.totalChunks) ||
        rec.totalChunks <= 0 ||
        rec.chunkIndex >= rec.totalChunks ||
        typeof rec.dataBase64 !== "string"
      ) {
        return null;
      }
      return {
        type: "track_chunk",
        transferId: rec.transferId,
        trackId: rec.trackId,
        chunkIndex: rec.chunkIndex,
        totalChunks: rec.totalChunks,
        dataBase64: rec.dataBase64,
        ...(typeof rec.sha256 === "string" ? { sha256: rec.sha256 } : {}),
      };
    }

    case "track_chunk_ack": {
      if (
        typeof rec.transferId !== "string" ||
        !rec.transferId.trim() ||
        typeof rec.chunkIndex !== "number" ||
        !Number.isInteger(rec.chunkIndex) ||
        rec.chunkIndex < 0 ||
        typeof rec.ok !== "boolean"
      ) {
        return null;
      }
      return {
        type: "track_chunk_ack",
        transferId: rec.transferId,
        chunkIndex: rec.chunkIndex,
        ok: rec.ok,
        ...(typeof rec.verifiedSha256 === "string"
          ? { verifiedSha256: rec.verifiedSha256 }
          : {}),
        ...(typeof rec.error === "string" ? { error: rec.error } : {}),
      };
    }

    default:
      return null;
  }
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let totalBytes = 0;
  for (const chunk of chunks) {
    totalBytes += chunk.byteLength;
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Computes lowercase hexadecimal SHA-256 digest using WebCrypto SubtleCrypto.
 */
export async function computeSha256Hex(
  data: Uint8Array | readonly Uint8Array[]
): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("WebCrypto SubtleCrypto is unavailable in this environment");
  }
  const bytes = Array.isArray(data)
    ? concatUint8Arrays(data)
    : new Uint8Array(data as Uint8Array);
  const digestBuffer = await subtle.digest("SHA-256", bytes.buffer as ArrayBuffer);
  const digestBytes = new Uint8Array(digestBuffer);
  let hex = "";
  for (let i = 0; i < digestBytes.length; i += 1) {
    hex += digestBytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export interface ChunkedTransferVerificationResult {
  ok: boolean;
  actualSha256: string;
  expectedSha256: string;
  totalBytes: number;
}

/**
 * Concatenates received track chunks and verifies their combined SHA-256 digest via WebCrypto.
 */
export async function verifyChunkedTransferSha256(
  chunks: readonly Uint8Array[],
  expectedSha256Hex: string
): Promise<ChunkedTransferVerificationResult> {
  const normalizedExpected = expectedSha256Hex.trim().toLowerCase();
  const merged = concatUint8Arrays(chunks);
  const actualSha256 = await computeSha256Hex(merged);
  const isValidHex = /^[0-9a-f]{64}$/.test(normalizedExpected);
  return {
    ok: isValidHex && actualSha256 === normalizedExpected,
    actualSha256,
    expectedSha256: normalizedExpected,
    totalBytes: merged.byteLength,
  };
}

/**
 * Returns true if WebRTC RTCPeerConnection is available in the current runtime.
 */
export function isWebRtcSupported(): boolean {
  return typeof globalThis.RTCPeerConnection === "function";
}

/**
 * Manages a serverless WebRTC DataChannel peer-to-peer session between two Gamify devices.
 */
export class MobileP2pLinkSession {
  private readonly deviceName: string;
  private readonly iceServers: RTCIceServer[];
  private readonly iceGatheringTimeoutMs: number;
  private readonly onStatusChange?: (status: P2pLinkStatus) => void;
  private readonly onMessage?: (message: P2pLinkMessage) => void;
  private readonly onPeerInfo?: (peerDeviceName: string) => void;
  private readonly onError?: (error: string) => void;
  private readonly rtcPeerConnectionFactory?: (
    config?: RTCConfiguration
  ) => RTCPeerConnection;

  private pc: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private status: P2pLinkStatus = "idle";
  private peerDeviceName: string | null = null;
  private iceWaitTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: MobileP2pLinkSessionOptions = {}) {
    this.deviceName = options.deviceName?.trim() || "Gamify Device";
    this.iceServers = options.iceServers ?? DEFAULT_ICE_SERVERS;
    this.iceGatheringTimeoutMs = options.iceGatheringTimeoutMs ?? 1500;
    this.onStatusChange = options.onStatusChange;
    this.onMessage = options.onMessage;
    this.onPeerInfo = options.onPeerInfo;
    this.onError = options.onError;
    this.rtcPeerConnectionFactory = options.rtcPeerConnectionFactory;
  }

  getStatus(): P2pLinkStatus {
    return this.status;
  }

  getPeerDeviceName(): string | null {
    return this.peerDeviceName;
  }

  isSupported(): boolean {
    return Boolean(this.rtcPeerConnectionFactory) || isWebRtcSupported();
  }

  private setStatus(next: P2pLinkStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.onStatusChange?.(next);
  }

  private emitError(message: string): void {
    this.setStatus("error");
    this.onError?.(message);
  }

  private createPeerConnection(): RTCPeerConnection {
    if (!this.isSupported()) {
      throw new Error(
        "WebRTC is not supported in this environment. Direct P2P Link requires a WebRTC-capable browser."
      );
    }

    this.cleanupConnectionOnly();

    const config: RTCConfiguration = {
      iceServers: this.iceServers,
    };
    const pc = this.rtcPeerConnectionFactory
      ? this.rtcPeerConnectionFactory(config)
      : new RTCPeerConnection(config);

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === "connected") {
        this.setStatus("connected");
      } else if (state === "disconnected" || state === "closed") {
        if (this.status !== "idle") {
          this.setStatus("disconnected");
        }
      } else if (state === "failed") {
        this.emitError("Direct P2P connection failed (ICE/NAT traversal error)");
      }
    };

    pc.ondatachannel = (event: RTCDataChannelEvent) => {
      this.attachDataChannel(event.channel);
    };

    this.pc = pc;
    return pc;
  }

  private attachDataChannel(channel: RTCDataChannel): void {
    this.channel = channel;

    channel.onopen = () => {
      this.setStatus("connected");
      this.sendMessage({
        type: "hello",
        deviceName: this.deviceName,
        protocolVersion: P2P_PROTOCOL_VERSION,
        capabilities: ["command", "state_sync", "queue_handoff", "track_chunk"],
      });
    };

    channel.onclose = () => {
      if (this.status === "connected" || this.status === "connecting") {
        this.setStatus("disconnected");
      }
    };

    channel.onerror = () => {
      this.emitError("P2P DataChannel encountered a transport error");
    };

    channel.onmessage = (event: MessageEvent) => {
      const raw = typeof event.data === "string" ? event.data : "";
      const parsed = parseP2pMessage(raw);
      if (!parsed) return;
      if (parsed.type === "hello") {
        this.peerDeviceName = parsed.deviceName;
        this.onPeerInfo?.(parsed.deviceName);
      }
      this.onMessage?.(parsed);
    };
  }

  private waitForIceGathering(pc: RTCPeerConnection): Promise<void> {
    if (pc.iceGatheringState === "complete") {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (this.iceWaitTimer !== null) {
          clearTimeout(this.iceWaitTimer);
          this.iceWaitTimer = null;
        }
        resolve();
      };

      const prevHandler = pc.onicegatheringstatechange;
      pc.onicegatheringstatechange = (ev: Event) => {
        prevHandler?.call(pc, ev);
        if (pc.iceGatheringState === "complete") {
          finish();
        }
      };

      this.iceWaitTimer = setTimeout(finish, this.iceGatheringTimeoutMs);
    });
  }

  /**
   * Host flow step 1: generates a compact Offer pairing code to share with the joining device.
   */
  async createOfferCode(): Promise<string> {
    try {
      this.setStatus("creating_offer");
      const pc = this.createPeerConnection();
      const dc = pc.createDataChannel(P2P_DATA_CHANNEL_LABEL, { ordered: true });
      this.attachDataChannel(dc);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await this.waitForIceGathering(pc);

      const sdp = pc.localDescription?.sdp || offer.sdp || "";
      if (!sdp) {
        throw new Error("Failed to generate local WebRTC offer SDP");
      }

      this.setStatus("awaiting_answer");
      return encodePairingSignal({
        type: "offer",
        sdp,
        deviceName: this.deviceName,
        createdAt: Date.now(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to create P2P offer";
      this.emitError(msg);
      throw err instanceof Error ? err : new Error(msg);
    }
  }

  /**
   * Join flow: accepts a Host's Offer pairing code and returns an Answer pairing code.
   */
  async acceptOfferAndCreateAnswer(offerCode: string): Promise<string> {
    const decoded = decodePairingSignal(offerCode);
    if (!decoded || decoded.type !== "offer") {
      const msg = "Invalid P2P Offer pairing code";
      this.emitError(msg);
      throw new Error(msg);
    }

    try {
      this.setStatus("creating_answer");
      this.peerDeviceName = decoded.deviceName;
      this.onPeerInfo?.(decoded.deviceName);

      const pc = this.createPeerConnection();
      await pc.setRemoteDescription({ type: "offer", sdp: decoded.sdp });

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await this.waitForIceGathering(pc);

      const sdp = pc.localDescription?.sdp || answer.sdp || "";
      if (!sdp) {
        throw new Error("Failed to generate local WebRTC answer SDP");
      }

      this.setStatus("connecting");
      return encodePairingSignal({
        type: "answer",
        sdp,
        deviceName: this.deviceName,
        createdAt: Date.now(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to accept P2P offer";
      this.emitError(msg);
      throw err instanceof Error ? err : new Error(msg);
    }
  }

  /**
   * Host flow step 2: accepts the joining device's Answer pairing code to complete the link.
   */
  async acceptAnswerCode(answerCode: string): Promise<void> {
    const decoded = decodePairingSignal(answerCode);
    if (!decoded || decoded.type !== "answer") {
      const msg = "Invalid P2P Answer pairing code";
      this.emitError(msg);
      throw new Error(msg);
    }
    if (!this.pc) {
      const msg = "Generate an Offer pairing code first before accepting an Answer";
      this.emitError(msg);
      throw new Error(msg);
    }

    try {
      this.peerDeviceName = decoded.deviceName;
      this.onPeerInfo?.(decoded.deviceName);
      this.setStatus("connecting");
      await this.pc.setRemoteDescription({ type: "answer", sdp: decoded.sdp });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to accept P2P answer";
      this.emitError(msg);
      throw err instanceof Error ? err : new Error(msg);
    }
  }

  /**
   * Sends a typed P2P message over the open DataChannel.
   */
  sendMessage(message: P2pLinkMessage): boolean {
    if (!this.channel || this.channel.readyState !== "open") {
      return false;
    }
    try {
      this.channel.send(serializeP2pMessage(message));
      return true;
    } catch {
      return false;
    }
  }

  sendCommand(action: P2pRemoteCommandAction, value?: number): boolean {
    return this.sendMessage({
      type: "command",
      action,
      ...(value !== undefined ? { value } : {}),
    });
  }

  sendStateSync(
    state: Omit<Extract<P2pLinkMessage, { type: "state_sync" }>, "type">
  ): boolean {
    return this.sendMessage({
      type: "state_sync",
      ...state,
    });
  }

  sendQueueHandoff(
    handoff: Omit<Extract<P2pLinkMessage, { type: "queue_handoff" }>, "type">
  ): boolean {
    return this.sendMessage({
      type: "queue_handoff",
      ...handoff,
    });
  }

  private cleanupConnectionOnly(): void {
    if (this.iceWaitTimer !== null) {
      clearTimeout(this.iceWaitTimer);
      this.iceWaitTimer = null;
    }
    if (this.channel) {
      try {
        this.channel.onopen = null;
        this.channel.onclose = null;
        this.channel.onerror = null;
        this.channel.onmessage = null;
        this.channel.close();
      } catch {
        // ignore close errors
      }
      this.channel = null;
    }
    if (this.pc) {
      try {
        this.pc.onconnectionstatechange = null;
        this.pc.onicegatheringstatechange = null;
        this.pc.ondatachannel = null;
        this.pc.close();
      } catch {
        // ignore close errors
      }
      this.pc = null;
    }
  }

  disconnect(): void {
    this.cleanupConnectionOnly();
    this.peerDeviceName = null;
    this.setStatus("idle");
  }
}
