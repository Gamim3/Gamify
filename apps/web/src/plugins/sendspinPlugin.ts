import {
  gamifyPluginRegistry,
  resolveCompanionApiBase,
  type GamifyPluginRegistry,
} from "../lib/pluginRegistry";

export const SENDSPIN_PLUGIN_ID = "sendspin";

export interface SendSpinDevice {
  id: string;
  name: string;
  model?: string;
  host?: string;
  port?: number;
  codec?: string;
  codecSupport?: string[];
  sampleRate?: number;
  paired?: boolean;
  active?: boolean;
  pairingProtocol?: string;
  pairingTokenId?: string;
  pairedAt?: string;
  protocol?: string;
  capabilities?: string[];
  [key: string]: unknown;
}

export interface SendSpinDevicesResponse {
  enabled: boolean;
  devices: SendSpinDevice[];
}

export interface SendSpinPairPayload {
  deviceId: string;
  deviceName?: string;
  name?: string;
  model?: string;
  codecSupport?: string[];
  pairingCode?: string;
}

export interface SendSpinPairResult {
  ok: boolean;
  enabled: boolean;
  paired?: boolean;
  device?: SendSpinDevice;
  pairingTokenMeta?: Record<string, unknown>;
  error?: string;
  status?: number;
}

export interface SendSpinStreamPayload {
  deviceId: string;
  trackId?: string;
  trackUrl?: string;
  title?: string;
  artist?: string;
  album?: string;
  format?: string;
  sampleRateHz?: number;
  bitDepth?: number;
  positionMs?: number;
  positionSecs?: number;
  state?: "playing" | "paused" | "stopped" | string;
  playing?: boolean;
}

export interface SendSpinStreamResult {
  ok: boolean;
  enabled: boolean;
  state?: unknown;
  error?: string;
  status?: number;
}

export interface SendSpinRequestOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  registry?: GamifyPluginRegistry;
}

function getFetchImpl(fetchImpl?: typeof fetch): typeof fetch | undefined {
  return fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
}

/**
 * Returns whether the opt-in SendSpin plugin is currently enabled in the registry.
 */
export function isSendSpinEnabled(
  registry: GamifyPluginRegistry = gamifyPluginRegistry
): boolean {
  return registry.isPluginEnabled(SENDSPIN_PLUGIN_ID);
}

/**
 * Register SendSpin as an opt-in (`defaultEnabled: false`), Companion-backed plugin.
 */
export function registerSendSpinPlugin(
  registry: GamifyPluginRegistry = gamifyPluginRegistry
): boolean {
  return registry.registerPlugin({
    id: SENDSPIN_PLUGIN_ID,
    name: "SendSpin Multi-Room Audio",
    version: "1.0.0",
    author: "Gamify",
    description:
      "Opt-in SendSpin speaker discovery, Noise/CPace pairing, and FLAC/PCM handoff via Companion.",
    defaultEnabled: false,
    builtin: false,
    source: "companion",
    origin: "official",
    installState: "available",
    permissions: ["companion-proxy", "ui-slots"],
    capabilities: ["sendspin", "multi-room", "flac-pcm-handoff"],
    endpoints: [
      "/api/v1/sendspin/devices",
      "/api/v1/sendspin/pair",
      "/api/v1/sendspin/stream",
    ],
  });
}

// Register on default global registry as opt-in (`defaultEnabled: false`).
registerSendSpinPlugin();

/**
 * Fetch discovered SendSpin speakers (`GET /api/v1/sendspin/devices`).
 * Short-circuits with ZERO network requests whenever SendSpin is disabled.
 */
export async function fetchSendSpinDevices(
  companionBase: string,
  headers: Record<string, string> = {},
  options?: SendSpinRequestOptions
): Promise<SendSpinDevicesResponse> {
  const registry = options?.registry ?? gamifyPluginRegistry;
  if (!isSendSpinEnabled(registry)) {
    return { enabled: false, devices: [] };
  }

  const baseUrl = resolveCompanionApiBase(companionBase);
  const fetchFn = getFetchImpl(options?.fetchImpl);
  if (!baseUrl || !fetchFn) {
    return { enabled: false, devices: [] };
  }

  try {
    const res = await fetchFn(`${baseUrl}/api/v1/sendspin/devices`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...headers,
      },
      signal: options?.signal,
    });
    if (!res.ok) {
      return { enabled: false, devices: [] };
    }
    const data = (await res.json()) as { enabled?: boolean; devices?: unknown[] };
    const rawDevices = Array.isArray(data?.devices) ? data.devices : [];
    const devices: SendSpinDevice[] = [];
    for (const raw of rawDevices) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const id = typeof item.id === "string" ? item.id.trim() : "";
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (!id || !name) continue;
      devices.push({ ...item, id, name });
    }
    return {
      enabled: data?.enabled !== false,
      devices,
    };
  } catch {
    return { enabled: false, devices: [] };
  }
}

/**
 * Pair a discovered SendSpin speaker (`POST /api/v1/sendspin/pair`).
 * Short-circuits with ZERO network requests whenever SendSpin is disabled.
 */
export async function pairSendSpinDevice(
  companionBase: string,
  headers: Record<string, string> = {},
  payload: SendSpinPairPayload,
  options?: SendSpinRequestOptions
): Promise<SendSpinPairResult> {
  const registry = options?.registry ?? gamifyPluginRegistry;
  if (!isSendSpinEnabled(registry)) {
    return {
      ok: false,
      enabled: false,
      error: "SendSpin plugin is disabled.",
    };
  }

  const baseUrl = resolveCompanionApiBase(companionBase);
  const fetchFn = getFetchImpl(options?.fetchImpl);
  if (!baseUrl || !fetchFn) {
    return {
      ok: false,
      enabled: false,
      error: "Companion server is not configured.",
    };
  }

  try {
    const normalizedBody: Record<string, unknown> = {
      deviceId: payload.deviceId,
      deviceName: (payload.deviceName ?? payload.name ?? payload.deviceId).trim(),
    };
    if (payload.model !== undefined) normalizedBody.model = payload.model;
    if (payload.codecSupport !== undefined) normalizedBody.codecSupport = payload.codecSupport;
    if (payload.pairingCode !== undefined) normalizedBody.pairingCode = payload.pairingCode;

    const res = await fetchFn(`${baseUrl}/api/v1/sendspin/pair`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(normalizedBody),
      signal: options?.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        ok: false,
        enabled: res.status !== 403 && res.status !== 503,
        status: res.status,
        error: errText.trim() || `Pairing failed (HTTP ${res.status})`,
      };
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      ok: true,
      enabled: true,
      status: res.status,
      paired: data.paired !== false,
      device:
        data.device && typeof data.device === "object"
          ? (data.device as SendSpinDevice)
          : undefined,
      pairingTokenMeta:
        data.pairingTokenMeta && typeof data.pairingTokenMeta === "object"
          ? (data.pairingTokenMeta as Record<string, unknown>)
          : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      enabled: true,
      error: err instanceof Error ? err.message : "SendSpin pairing failed.",
    };
  }
}

/**
 * Route current playback stream metadata/FLAC/PCM handoff to a paired SendSpin speaker
 * (`POST /api/v1/sendspin/stream`).
 * Short-circuits with ZERO network requests whenever SendSpin is disabled.
 */
export async function routeStreamToSendSpin(
  companionBase: string,
  headers: Record<string, string> = {},
  payload: SendSpinStreamPayload,
  options?: SendSpinRequestOptions
): Promise<SendSpinStreamResult> {
  const registry = options?.registry ?? gamifyPluginRegistry;
  if (!isSendSpinEnabled(registry)) {
    return {
      ok: false,
      enabled: false,
      error: "SendSpin plugin is disabled.",
    };
  }

  const baseUrl = resolveCompanionApiBase(companionBase);
  const fetchFn = getFetchImpl(options?.fetchImpl);
  if (!baseUrl || !fetchFn) {
    return {
      ok: false,
      enabled: false,
      error: "Companion server is not configured.",
    };
  }

  try {
    const positionMs =
      typeof payload.positionMs === "number" && Number.isFinite(payload.positionMs)
        ? Math.max(0, Math.round(payload.positionMs))
        : typeof payload.positionSecs === "number" && Number.isFinite(payload.positionSecs)
          ? Math.max(0, Math.round(payload.positionSecs * 1000))
          : 0;
    const state =
      payload.state ??
      (typeof payload.playing === "boolean"
        ? payload.playing
          ? "playing"
          : "paused"
        : "playing");

    const normalizedBody: Record<string, unknown> = {
      deviceId: payload.deviceId,
      title: payload.title ?? "",
      artist: payload.artist ?? "",
      album: payload.album ?? "",
      trackUrl: payload.trackUrl ?? "",
      positionMs,
      state,
    };
    if (payload.trackId !== undefined) normalizedBody.trackId = payload.trackId;
    if (payload.format !== undefined) normalizedBody.format = payload.format;
    if (payload.sampleRateHz !== undefined) normalizedBody.sampleRateHz = payload.sampleRateHz;
    if (payload.bitDepth !== undefined) normalizedBody.bitDepth = payload.bitDepth;

    const res = await fetchFn(`${baseUrl}/api/v1/sendspin/stream`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(normalizedBody),
      signal: options?.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        ok: false,
        enabled: res.status !== 403 && res.status !== 503,
        status: res.status,
        error: errText.trim() || `Stream handoff failed (HTTP ${res.status})`,
      };
    }
    const data = await res.json().catch(() => ({}));
    return {
      ok: true,
      enabled: true,
      status: res.status,
      state: data,
    };
  } catch (err) {
    return {
      ok: false,
      enabled: true,
      error: err instanceof Error ? err.message : "Failed to route stream to SendSpin.",
    };
  }
}
