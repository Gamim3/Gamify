import { companionAuthHeaders } from "../store/clientContext";
import type { ServerConfig } from "../types/music";
import {
  gamifyPluginRegistry,
  type GamifyPluginAction,
  type GamifyPluginManifest,
} from "./pluginRegistry";

export interface SidecarInvokeEnvelope<T = unknown> {
  pluginId: string;
  ok: boolean;
  status: number;
  data?: T;
  text?: string;
}

/**
 * Resolves the effective Companion HTTP base URL cleanly, handling `"same-origin"`,
 * empty string (when served behind nginx reverse proxy), and local GCI loopback mode.
 */
export function resolveEffectiveCompanionBase(
  companionUrl?: string | null,
  gciToolsetEnabled = false
): string {
  const trimmed = (companionUrl ?? "").trim();
  if (!trimmed || trimmed === "same-origin") {
    if (gciToolsetEnabled) return "http://127.0.0.1:4534";
    if (typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null") {
      return window.location.origin.replace(/\/+$/, "");
    }
    return "";
  }
  return trimmed.replace(/\/+$/, "");
}

/**
 * Returns true if the given plugin is registered/discovered with a Gamify API v2
 * `externalService`.
 */
export function hasPluginExternalService(pluginId: string): boolean {
  const manifest = gamifyPluginRegistry.listPlugins().find((p) => p.id === pluginId);
  if (!manifest) return false;
  return Boolean(
    manifest.externalService &&
      typeof manifest.externalService.baseUrl === "string" &&
      manifest.externalService.baseUrl.trim()
  );
}

/**
 * Invokes an installed Gamify API v2 external sidecar plugin via Companion's
 * authenticated SSRF-protected proxy (`POST /api/v1/plugins/{pluginId}/invoke`).
 */
export async function invokePluginSidecar<T = unknown>(
  pluginId: string,
  serverConfig: ServerConfig,
  gciToolsetEnabled: boolean,
  path: string,
  method: "GET" | "POST" | "DELETE" = "GET",
  body?: unknown,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; status: number; data?: T; error?: string }> {
  const base = resolveEffectiveCompanionBase(serverConfig.companionUrl, gciToolsetEnabled);
  if (!base) {
    return { ok: false, status: 0, error: "Companion URL is not configured." };
  }
  try {
    const res = await fetchImpl(`${base}/api/v1/plugins/${encodeURIComponent(pluginId)}/invoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...companionAuthHeaders(serverConfig),
      },
      body: JSON.stringify({
        path,
        method,
        ...(body !== undefined ? { body } : {}),
      }),
    });

    if (res.status === 404) {
      return {
        ok: false,
        status: 404,
        error: `Plugin '${pluginId}' is not installed on Companion.`,
      };
    }

    const parsed = (await res.json().catch(() => null)) as SidecarInvokeEnvelope<T> | null;
    if (!res.ok || !parsed || !parsed.ok) {
      const msg =
        (parsed && typeof parsed.text === "string" && parsed.text.trim()) ||
        (parsed &&
          parsed.data &&
          typeof parsed.data === "object" &&
          "detail" in (parsed.data as Record<string, unknown>) &&
          String((parsed.data as Record<string, unknown>).detail)) ||
        `Sidecar request failed (HTTP ${parsed?.status ?? res.status})`;
      return { ok: false, status: parsed?.status ?? res.status, error: msg };
    }
    return { ok: true, status: parsed.status, data: parsed.data };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : "Sidecar unreachable",
    };
  }
}

export async function fetchLyricsPlusViaSidecar(
  serverConfig: ServerConfig,
  gciToolsetEnabled: boolean,
  params: { title: string; artist: string; album?: string; duration?: number },
  fetchImpl: typeof fetch = fetch
): Promise<unknown | null> {
  const q = new URLSearchParams({
    title: params.title,
    artist: params.artist,
  });
  if (params.album) q.set("album", params.album);
  if (params.duration && Number.isFinite(params.duration) && params.duration > 0) {
    q.set("duration", String(Math.round(params.duration)));
  }
  const res = await invokePluginSidecar(
    "lyricsplus-mirrors",
    serverConfig,
    gciToolsetEnabled,
    `/v1/lyricsplus/fetch?${q.toString()}`,
    "GET",
    undefined,
    fetchImpl
  );
  return res.ok ? (res.data ?? null) : null;
}

/**
 * Executes a declarative Gamify API v2 plugin action (optionally performing a
 * `resolvePath` GET lookup first, then substituting `{{...}}` placeholders into
 * `payloadTemplate` and invoking `action.path` via Companion's SSRF-protected proxy).
 */
export async function runDeclarativePluginAction(
  plugin: GamifyPluginManifest,
  action: GamifyPluginAction,
  serverConfig: ServerConfig,
  gciToolsetEnabled: boolean,
  context: Record<string, string>,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; error?: string; resolved?: Record<string, unknown> }> {
  let resolved: Record<string, unknown> = {};
  if (action.resolvePath) {
    const query = (context.query ?? context["release.query"] ?? context["album.query"] ?? "").trim();
    const param = action.resolveQueryParam || "q";
    const sep = action.resolvePath.includes("?") ? "&" : "?";
    const res = await invokePluginSidecar<Record<string, unknown>>(
      plugin.id,
      serverConfig,
      gciToolsetEnabled,
      `${action.resolvePath}${sep}${encodeURIComponent(param)}=${encodeURIComponent(query)}`,
      "GET",
      undefined,
      fetchImpl
    );
    if (!res.ok || !res.data || typeof res.data !== "object") {
      return { ok: false, error: res.error ?? `Could not resolve target via ${plugin.name}.` };
    }
    resolved = res.data;
  }

  const mergedCtx: Record<string, string> = { ...context };
  for (const [k, v] of Object.entries(resolved)) {
    if (v !== undefined && v !== null) mergedCtx[`resolved.${k}`] = String(v);
  }

  const payload: Record<string, unknown> = {};
  if (action.payloadTemplate) {
    for (const [k, tpl] of Object.entries(action.payloadTemplate)) {
      payload[k] = tpl.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_m, key) => mergedCtx[key] ?? "");
    }
  } else {
    Object.assign(payload, mergedCtx);
  }

  const invokeRes = await invokePluginSidecar(
    plugin.id,
    serverConfig,
    gciToolsetEnabled,
    action.path,
    action.method,
    payload,
    fetchImpl
  );
  if (!invokeRes.ok) {
    return { ok: false, error: invokeRes.error ?? `${plugin.name} action failed.` };
  }
  return { ok: true, resolved };
}
