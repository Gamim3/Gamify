import { detectRuntimePlatform, type GamifyRuntimePlatform } from "./nativeBridge";

/**
 * Capabilities a native Desktop/Mobile extension may declare.
 * Web builds never execute native extensions and receive a safe `unsupported` response.
 */
export type NativeExtensionCapability =
  | "rust-dsp"
  | "hardware-dac"
  | "os-media"
  | "local-sidecar"
  | "android-auto"
  | "wear-os";

export const NATIVE_EXTENSION_CAPABILITIES: readonly NativeExtensionCapability[] = [
  "rust-dsp",
  "hardware-dac",
  "os-media",
  "local-sidecar",
  "android-auto",
  "wear-os",
] as const;

const CAPABILITY_SET = new Set<string>(NATIVE_EXTENSION_CAPABILITIES);

export type NativeExtensionTargetPlatform = Exclude<GamifyRuntimePlatform, "web">;

export interface NativeExtensionManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  capabilities: NativeExtensionCapability[];
  platforms?: NativeExtensionTargetPlatform[];
  methods?: string[];
  builtin?: boolean;
  available?: boolean;
}

export type NativeExtensionInvokeStatus = "ok" | "unsupported" | "not_found" | "error";

export interface NativeExtensionInvokeResult<T = unknown> {
  ok: boolean;
  status: NativeExtensionInvokeStatus;
  extensionId: string;
  method: string;
  platform: GamifyRuntimePlatform;
  data?: T;
  error?: string;
}

export interface NativeExtensionHost {
  readonly platform: GamifyRuntimePlatform;
  readonly isSupported: boolean;
  listNativeExtensions: () => Promise<NativeExtensionManifest[]>;
  invokeNativeExtension: <T = unknown>(
    id: string,
    method: string,
    payload?: Record<string, unknown>
  ) => Promise<NativeExtensionInvokeResult<T>>;
}

/**
 * Optional preload/IPC bridge shape exposed by Electron or custom native hosts
 * on `window.__GAMIFY_NATIVE__.extensions` or `window.__GAMIFY_NATIVE_EXTENSIONS__`.
 */
export interface NativeExtensionBridgeTransport {
  list?: () => Promise<unknown>;
  invoke?: (
    id: string,
    method: string,
    payload?: Record<string, unknown>
  ) => Promise<unknown>;
}

type TauriInvokeFn = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

interface NativeWindowGlobals {
  __GAMIFY_NATIVE__?: {
    platform?: GamifyRuntimePlatform;
    extensions?: NativeExtensionBridgeTransport;
  };
  __GAMIFY_NATIVE_EXTENSIONS__?: NativeExtensionBridgeTransport;
  __TAURI__?: { core?: { invoke?: TauriInvokeFn } };
  __TAURI_INTERNALS__?: { invoke?: TauriInvokeFn };
}

function getNativeGlobals(): NativeWindowGlobals | null {
  if (typeof window === "undefined") return null;
  return window as unknown as NativeWindowGlobals;
}

function getBridgeTransport(): NativeExtensionBridgeTransport | null {
  const g = getNativeGlobals();
  if (!g) return null;
  return g.__GAMIFY_NATIVE__?.extensions ?? g.__GAMIFY_NATIVE_EXTENSIONS__ ?? null;
}

function getTauriInvoke(): TauriInvokeFn | null {
  const g = getNativeGlobals();
  if (!g) return null;
  return g.__TAURI__?.core?.invoke ?? g.__TAURI_INTERNALS__?.invoke ?? null;
}

export function isValidNativeExtensionCapability(
  value: unknown
): value is NativeExtensionCapability {
  return typeof value === "string" && CAPABILITY_SET.has(value);
}

export function isNativeExtensionHostSupported(
  platform: GamifyRuntimePlatform = detectRuntimePlatform()
): boolean {
  return platform === "electron" || platform === "tauri_desktop" || platform === "tauri_mobile";
}

function normalizeManifest(raw: unknown): NativeExtensionManifest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!id || !name) return null;

  const version =
    typeof obj.version === "string" && obj.version.trim().length > 0
      ? obj.version.trim()
      : "1.0.0";

  const capabilities = Array.isArray(obj.capabilities)
    ? obj.capabilities.filter(isValidNativeExtensionCapability)
    : [];

  const platforms = Array.isArray(obj.platforms)
    ? obj.platforms.filter(
        (p): p is NativeExtensionTargetPlatform =>
          p === "electron" || p === "tauri_desktop" || p === "tauri_mobile"
      )
    : undefined;

  const methods = Array.isArray(obj.methods)
    ? obj.methods.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
    : undefined;

  return {
    id,
    name,
    version,
    description: typeof obj.description === "string" ? obj.description : undefined,
    author: typeof obj.author === "string" ? obj.author : undefined,
    capabilities,
    platforms,
    methods,
    builtin: typeof obj.builtin === "boolean" ? obj.builtin : undefined,
    available: typeof obj.available === "boolean" ? obj.available : true,
  };
}

function normalizeManifestList(raw: unknown): NativeExtensionManifest[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: NativeExtensionManifest[] = [];
  for (const item of raw) {
    const manifest = normalizeManifest(item);
    if (manifest && !seen.has(manifest.id)) {
      seen.add(manifest.id);
      out.push(manifest);
    }
  }
  return out;
}

/**
 * Lists native extensions registered on the current Desktop/Mobile native host.
 * Always returns an empty array on Web.
 */
export async function listNativeExtensions(): Promise<NativeExtensionManifest[]> {
  const platform = detectRuntimePlatform();
  if (!isNativeExtensionHostSupported(platform)) {
    return [];
  }

  const transport = getBridgeTransport();
  if (transport?.list) {
    try {
      const raw = await transport.list();
      return normalizeManifestList(raw);
    } catch {
      return [];
    }
  }

  const tauriInvoke = getTauriInvoke();
  if (tauriInvoke && (platform === "tauri_desktop" || platform === "tauri_mobile")) {
    try {
      const raw = await tauriInvoke<unknown>("native_extensions_list");
      return normalizeManifestList(raw);
    } catch {
      return [];
    }
  }

  return [];
}

/**
 * Invokes a typed method on a native extension via the Desktop/Mobile IPC bridge.
 * Safely returns `{ ok: false, status: "unsupported" }` on Web or when no native extension transport is available.
 */
export async function invokeNativeExtension<T = unknown>(
  id: string,
  method: string,
  payload: Record<string, unknown> = {}
): Promise<NativeExtensionInvokeResult<T>> {
  const platform = detectRuntimePlatform();
  const normalizedId = typeof id === "string" ? id.trim() : "";
  const normalizedMethod = typeof method === "string" ? method.trim() : "";

  if (!isNativeExtensionHostSupported(platform)) {
    return {
      ok: false,
      status: "unsupported",
      extensionId: normalizedId,
      method: normalizedMethod,
      platform,
      error: "Native extensions are only supported on Gamify Desktop and Mobile runtimes.",
    };
  }

  if (!normalizedId || !normalizedMethod) {
    return {
      ok: false,
      status: "error",
      extensionId: normalizedId,
      method: normalizedMethod,
      platform,
      error: "Extension id and method must be non-empty strings.",
    };
  }

  const transport = getBridgeTransport();
  if (transport?.invoke) {
    try {
      const raw = await transport.invoke(normalizedId, normalizedMethod, payload);
      if (raw && typeof raw === "object" && !Array.isArray(raw) && "status" in raw && "ok" in raw) {
        const res = raw as Partial<NativeExtensionInvokeResult<T>>;
        return {
          ok: Boolean(res.ok),
          status:
            res.status === "ok" ||
            res.status === "unsupported" ||
            res.status === "not_found" ||
            res.status === "error"
              ? res.status
              : res.ok
                ? "ok"
                : "error",
          extensionId: normalizedId,
          method: normalizedMethod,
          platform,
          data: res.data,
          error: typeof res.error === "string" ? res.error : undefined,
        };
      }
      return {
        ok: true,
        status: "ok",
        extensionId: normalizedId,
        method: normalizedMethod,
        platform,
        data: raw as T,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isNotFound = /not\s*found|unknown\s+extension/i.test(message);
      return {
        ok: false,
        status: isNotFound ? "not_found" : "error",
        extensionId: normalizedId,
        method: normalizedMethod,
        platform,
        error: message,
      };
    }
  }

  const tauriInvoke = getTauriInvoke();
  if (tauriInvoke && (platform === "tauri_desktop" || platform === "tauri_mobile")) {
    try {
      const data = await tauriInvoke<T>("native_extensions_invoke", {
        id: normalizedId,
        method: normalizedMethod,
        payload,
      });
      return {
        ok: true,
        status: "ok",
        extensionId: normalizedId,
        method: normalizedMethod,
        platform,
        data,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isUnsupported = /command .* not found|unknown command/i.test(message);
      const isNotFound = !isUnsupported && /not\s*found|unknown\s+extension/i.test(message);
      return {
        ok: false,
        status: isUnsupported ? "unsupported" : isNotFound ? "not_found" : "error",
        extensionId: normalizedId,
        method: normalizedMethod,
        platform,
        error: message,
      };
    }
  }

  return {
    ok: false,
    status: "unsupported",
    extensionId: normalizedId,
    method: normalizedMethod,
    platform,
    error: `Native extension host IPC bridge is not available on ${platform}.`,
  };
}

/**
 * Returns a snapshot `NativeExtensionHost` facade bound to the current runtime platform.
 */
export function getNativeExtensionHost(): NativeExtensionHost {
  const platform = detectRuntimePlatform();
  return {
    platform,
    isSupported: isNativeExtensionHostSupported(platform),
    listNativeExtensions,
    invokeNativeExtension,
  };
}

/**
 * Shared dynamic `NativeExtensionHost` handle whose `platform` and `isSupported`
 * reflect the active runtime bridge.
 */
export const nativeExtensionHost: NativeExtensionHost = {
  get platform() {
    return detectRuntimePlatform();
  },
  get isSupported() {
    return isNativeExtensionHostSupported();
  },
  listNativeExtensions,
  invokeNativeExtension,
};
