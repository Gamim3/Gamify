import { companionAuthHeaders } from "../store/clientContext";
import type {
  CastCommandAction,
  CastDiagnostics,
  CastProtocol,
  CastTarget,
  ServerConfig,
} from "../types/music";
import { clampUInt, parseCompanionHttpError } from "./realtimeClient";

export interface ManualCastTargetInput {
  name?: string;
  protocol: CastProtocol;
  host: string;
  port?: number;
  descriptionUrl?: string;
}

export interface CastControlInput {
  targetId: string;
  action: CastCommandAction;
  trackId?: string;
  positionMs?: number;
  volume?: number;
  isUnitVolume?: boolean;
}

export interface CastControlResult {
  ok: boolean;
  target: CastTarget;
  mediaToken?: string;
  mediaUrl?: string;
  coverUrl?: string;
}

export interface CastScanResult {
  targets: CastTarget[];
  diagnostics: CastDiagnostics | null;
}

export interface FormattedCastDiagnostics {
  severity: "ok" | "warn";
  summary: string;
  hints: string[];
}

export interface BrowserCastCapabilities {
  remotePlaybackApi: boolean;
  chromeCastSdk: boolean;
}

const DEMO_CAST_TARGETS: CastTarget[] = [
  {
    targetId: "demo-cast-living",
    name: "Living Room Speaker",
    protocol: "chromecast",
    host: "192.168.1.40",
    port: 8009,
    model: "Nest Audio (Simulated)",
    isManual: false,
    status: "available",
  },
  {
    targetId: "demo-dlna-amp",
    name: "Studio Amp",
    protocol: "dlna",
    host: "192.168.1.55",
    port: 1400,
    model: "WiiM Pro (Simulated)",
    isManual: false,
    status: "available",
  },
];

export function normalizeCastVolumePercent(
  val: number,
  isUnitFloat = false
): number {
  const safe = Number.isFinite(val) ? val : 0;
  if (isUnitFloat || (safe > 0 && safe < 1)) {
    return Math.round(Math.max(0, Math.min(1, safe)) * 100);
  }
  return Math.round(Math.max(0, Math.min(100, safe)));
}

export function validateManualCastTarget(
  input: ManualCastTargetInput
):
  | { ok: true; normalized: ManualCastTargetInput & { port: number } }
  | { ok: false; error: string } {
  const host = input.host.trim();
  if (!host) {
    return { ok: false, error: "Enter a device IP address or hostname." };
  }
  if (
    host.includes("://") ||
    host.includes("/") ||
    host.includes("?") ||
    host.includes("#") ||
    /\s/.test(host)
  ) {
    return {
      ok: false,
      error: "Host must be an IP or hostname without scheme or path.",
    };
  }

  const defaultPort = input.protocol === "chromecast" ? 8009 : 1400;
  const rawPort = input.port ?? defaultPort;
  if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    return {
      ok: false,
      error: "Port must be an integer between 1 and 65535.",
    };
  }

  const descriptionUrl = input.descriptionUrl?.trim();
  if (
    descriptionUrl &&
    !/^https?:\/\/.+/i.test(descriptionUrl)
  ) {
    return {
      ok: false,
      error: "Description URL must start with http:// or https://.",
    };
  }

  return {
    ok: true,
    normalized: {
      name: input.name?.trim() || undefined,
      protocol: input.protocol,
      host,
      port: rawPort,
      descriptionUrl: descriptionUrl || undefined,
    },
  };
}

export function formatCastDiagnostics(
  diag: CastDiagnostics | null
): FormattedCastDiagnostics {
  if (!diag) {
    return {
      severity: "ok",
      summary: "Scan LAN to discover Chromecast and UPnP/DLNA renderers.",
      hints: [],
    };
  }

  const hints: string[] = [];
  if (diag.dockerBridgeSuspected && !diag.multicastAvailable) {
    hints.push(
      "Docker bridge networking may block multicast mDNS/SSDP discovery. Use network_mode: host or add your speaker manually by IP."
    );
  } else if (!diag.multicastAvailable) {
    hints.push(
      "Multicast discovery is restricted on this network. You can still add Chromecast or DLNA devices manually by IP."
    );
  }
  if (!diag.mdnsEnabled) {
    hints.push("mDNS (Chromecast discovery) is currently disabled.");
  }
  if (!diag.ssdpEnabled) {
    hints.push("SSDP (UPnP/DLNA discovery) is currently disabled.");
  }

  const severity: "ok" | "warn" =
    diag.dockerBridgeSuspected || !diag.multicastAvailable || !diag.mdnsEnabled || !diag.ssdpEnabled
      ? "warn"
      : "ok";

  const summary =
    diag.message?.trim() ||
    (severity === "warn"
      ? "Multicast discovery limited — manual IP target entry is available below."
      : "mDNS & SSDP discovery active.");

  return { severity, summary, hints };
}

export function probeBrowserCastSupport(): BrowserCastCapabilities {
  const remotePlaybackApi =
    typeof HTMLMediaElement !== "undefined" &&
    "remote" in HTMLMediaElement.prototype;
  const chromeGlobal = (
    globalThis as { chrome?: { cast?: unknown } }
  ).chrome;
  const chromeCastSdk = Boolean(chromeGlobal?.cast);
  return { remotePlaybackApi, chromeCastSdk };
}

export class CastManagerClient {
  private demoTargets: CastTarget[] = DEMO_CAST_TARGETS.map((t) => ({ ...t }));

  resetDemoState(): void {
    this.demoTargets = DEMO_CAST_TARGETS.map((t) => ({ ...t }));
  }

  async listTargets(
    companionUrl: string,
    config: ServerConfig
  ): Promise<CastScanResult> {
    const base = companionUrl.trim().replace(/\/+$/, "");
    if (config.demoMode && !base) {
      return {
        targets: this.demoTargets.map((t) => ({ ...t })),
        diagnostics: {
          multicastAvailable: true,
          dockerBridgeSuspected: false,
          mdnsEnabled: true,
          ssdpEnabled: true,
          lastScanAt: Date.now(),
          message: "Demo Mode: simulated Chromecast & UPnP/DLNA targets active.",
        },
      };
    }
    if (!base) {
      return { targets: [], diagnostics: null };
    }

    const res = await fetch(`${base}/api/v1/cast/targets`, {
      headers: companionAuthHeaders(config),
    });
    if (!res.ok) {
      throw new Error(await parseCompanionHttpError(res));
    }
    const data = (await res.json()) as {
      targets?: CastTarget[];
      diagnostics?: CastDiagnostics;
    };
    return {
      targets: Array.isArray(data.targets) ? data.targets : [],
      diagnostics: data.diagnostics ?? null,
    };
  }

  async scanTargets(
    companionUrl: string,
    config: ServerConfig
  ): Promise<CastScanResult> {
    const base = companionUrl.trim().replace(/\/+$/, "");
    if (config.demoMode && !base) {
      return {
        targets: this.demoTargets.map((t) => ({ ...t })),
        diagnostics: {
          multicastAvailable: true,
          dockerBridgeSuspected: false,
          mdnsEnabled: true,
          ssdpEnabled: true,
          lastScanAt: Date.now(),
          message: "Demo Mode: simulated Chromecast & UPnP/DLNA targets active.",
        },
      };
    }
    const nativeBridge =
      typeof window !== "undefined"
        ? (
            window as unknown as {
              __EMIFY_NATIVE__?: {
                castDiscovery?: {
                  available?: boolean;
                  scanLan?: () => Promise<CastScanResult>;
                };
              };
            }
          ).__EMIFY_NATIVE__
        : undefined;

    const localScanPromise: Promise<CastScanResult | null> =
      nativeBridge?.castDiscovery?.available &&
      typeof nativeBridge.castDiscovery.scanLan === "function"
        ? nativeBridge.castDiscovery.scanLan().catch(() => null)
        : Promise.resolve(null);

    if (!base) {
      const localRes = await localScanPromise;
      if (localRes) return localRes;
      throw new Error("Companion URL is not configured.");
    }

    const companionScanPromise: Promise<CastScanResult | null> = (async () => {
      const res = await fetch(`${base}/api/v1/cast/scan`, {
        method: "POST",
        headers: companionAuthHeaders(config),
      });
      if (!res.ok) {
        throw new Error(await parseCompanionHttpError(res));
      }

      const body = (await res.json()) as {
        targets?: CastTarget[];
        diagnostics?: CastDiagnostics;
      };

      if (Array.isArray(body?.targets)) {
        return {
          targets: body.targets,
          diagnostics: body.diagnostics ?? null,
        };
      }

      // Compatibility fallback for mocks returning `{ ok: true }` on /scan
      return this.listTargets(base, config);
    })();

    const [companionRes, localRes] = await Promise.all([
      companionScanPromise,
      localScanPromise,
    ]);

    const merged = new Map<string, CastTarget>();
    for (const t of companionRes?.targets ?? []) {
      merged.set(`${t.protocol}:${t.host}:${t.port}`, t);
    }

    // Any TV/speaker found on the local LAN that Companion missed (e.g., Docker bridge or remote LXC)
    // is registered with Companion so cast control works immediately, and merged into the UI list.
    for (const localTarget of localRes?.targets ?? []) {
      const key = `${localTarget.protocol}:${localTarget.host}:${localTarget.port}`;
      if (!merged.has(key)) {
        try {
          const registered = await this.addManualTarget(base, config, {
            name: localTarget.name,
            protocol: localTarget.protocol,
            host: localTarget.host,
            port: localTarget.port,
            descriptionUrl: (localTarget as CastTarget & { descriptionUrl?: string }).descriptionUrl,
          });
          merged.set(key, registered);
        } catch {
          merged.set(key, localTarget);
        }
      }
    }

    const diagnostics =
      merged.size > 0 && companionRes?.diagnostics?.dockerBridgeSuspected && localRes?.diagnostics
        ? {
            ...companionRes.diagnostics,
            multicastAvailable: true,
            message: `Local LAN scan discovered ${merged.size} Cast/DLNA device${merged.size === 1 ? "" : "s"} directly from this device.`,
          }
        : companionRes?.diagnostics ?? localRes?.diagnostics ?? null;

    return {
      targets: Array.from(merged.values()),
      diagnostics,
    };
  }

  async addManualTarget(
    companionUrl: string,
    config: ServerConfig,
    input: ManualCastTargetInput
  ): Promise<CastTarget> {
    const validation = validateManualCastTarget(input);
    if (!validation.ok) {
      throw new Error(validation.error);
    }

    const normalized = validation.normalized;
    const base = companionUrl.trim().replace(/\/+$/, "");

    if (config.demoMode && !base) {
      const target: CastTarget = {
        targetId: `manual-${normalized.protocol}-${normalized.host}-${normalized.port}`,
        name:
          normalized.name ||
          `${normalized.protocol === "chromecast" ? "Chromecast" : "DLNA"} (${normalized.host})`,
        protocol: normalized.protocol,
        host: normalized.host,
        port: normalized.port,
        isManual: true,
        status: "available",
      };
      this.demoTargets = [
        ...this.demoTargets.filter((t) => t.targetId !== target.targetId),
        target,
      ];
      return target;
    }

    if (!base) {
      throw new Error("Companion URL is not configured.");
    }

    const res = await fetch(`${base}/api/v1/cast/targets/manual`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...companionAuthHeaders(config),
      },
      body: JSON.stringify(normalized),
    });
    if (!res.ok) {
      throw new Error(await parseCompanionHttpError(res));
    }
    return (await res.json()) as CastTarget;
  }

  async controlTarget(
    companionUrl: string,
    config: ServerConfig,
    input: CastControlInput,
    currentTarget?: CastTarget
  ): Promise<CastControlResult> {
    const base = companionUrl.trim().replace(/\/+$/, "");
    const nextStatusForAction = (
      action: CastCommandAction,
      prevStatus: CastTarget["status"] = "available"
    ): CastTarget["status"] => {
      if (action === "stop") return "available";
      if (action === "pause") return "paused";
      if (action === "load" || action === "play") return "playing";
      return prevStatus;
    };

    if (config.demoMode && !base) {
      const found =
        this.demoTargets.find((t) => t.targetId === input.targetId) ??
        currentTarget;
      if (!found) {
        throw new Error(`Cast target '${input.targetId}' not found.`);
      }
      const updated: CastTarget = {
        ...found,
        status: nextStatusForAction(input.action, found.status),
        errorMessage: undefined,
      };
      this.demoTargets = this.demoTargets.map((t) =>
        t.targetId === updated.targetId ? updated : t
      );
      return { ok: true, target: updated };
    }

    if (!base) {
      throw new Error("Companion URL is not configured.");
    }

    const payload: {
      targetId: string;
      action: CastCommandAction;
      trackId?: string;
      positionMs?: number;
      volume?: number;
    } = {
      targetId: input.targetId,
      action: input.action,
    };

    if (input.trackId !== undefined) {
      payload.trackId = input.trackId;
    }
    if (input.positionMs !== undefined) {
      payload.positionMs = clampUInt(input.positionMs);
    }
    if (input.volume !== undefined) {
      payload.volume = normalizeCastVolumePercent(
        input.volume,
        Boolean(input.isUnitVolume)
      );
    }

    const res = await fetch(`${base}/api/v1/cast/control`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...companionAuthHeaders(config),
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw new Error(await parseCompanionHttpError(res));
    }

    const body = (await res.json()) as Partial<CastControlResult>;
    const fallbackTarget: CastTarget = currentTarget
      ? {
          ...currentTarget,
          status: nextStatusForAction(input.action, currentTarget.status),
          errorMessage: undefined,
        }
      : {
          targetId: input.targetId,
          name: input.targetId,
          protocol: "chromecast",
          host: "127.0.0.1",
          port: 8009,
          isManual: false,
          status: nextStatusForAction(input.action, "available"),
        };

    return {
      ok: body.ok ?? true,
      target: body.target ?? fallbackTarget,
      mediaToken: body.mediaToken,
      mediaUrl: body.mediaUrl,
      coverUrl: body.coverUrl,
    };
  }
}

export const castManager = new CastManagerClient();
