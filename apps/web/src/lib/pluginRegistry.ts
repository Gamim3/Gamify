import type { ReactNode } from "react";
import type { LyricLine, Track } from "../types/music";

export const ENABLED_PLUGINS_STORAGE_KEY = "gamify_enabled_plugins_v1";

/**
 * Typed event payloads emitted by Gamify's internal extension core.
 * Designed so future Third-Party Plugins & Gamify DJ+ modules can subscribe
 * without coupling directly to Zustand store internals.
 */
export interface GamifyPluginEvents {
  "track:changed": { track: Track | null };
  "playback:state": { isPlaying: boolean; currentTime: number; duration: number };
  "queue:updated": { length: number; activeIndex: number };
  "dsp:updated": { enabled: boolean; preampDb: number; playbackSpeed: number };
  "offline:cached": { trackId: string; bytes: number };
}

export type GamifyPluginEventName = keyof GamifyPluginEvents;

export type GamifyUiSlotId =
  | "player-bar-right"
  | "now-playing-tabs"
  | "settings-tabs"
  | "dsp-rack-modules"
  | "sidebar-nav";

export type GamifyPluginPermission = "events" | "ui-slots" | "companion-proxy";
export type GamifyPluginSource = "builtin" | "companion" | "local";
export type GamifyPluginInstallState = "builtin" | "installed" | "available";
export type GamifyPluginOrigin = "official" | "custom";

export interface GamifyLyricsProvider {
  id: string;
  label: string;
  /** Lower priority runs first (e.g., 10 = LRCLIB, 20 = Subsonic). */
  priority: number;
  fetchLyrics: (
    track: Pick<Track, "id" | "title" | "artist" | "album" | "durationSecs">,
    signal?: AbortSignal
  ) => Promise<LyricLine[]>;
}

export interface GamifyUiSlotDescriptor {
  id: string;
  pluginId: string;
  slot: GamifyUiSlotId;
  label: string;
  order?: number;
  navTabId?: string;
  iconName?: string;
  description?: string;
  badge?: string;
  render?: () => ReactNode;
}

export interface GamifyPluginManifest {
  id: string;
  name: string;
  version: string;
  author?: string;
  description?: string;
  /** Built-in vs future external plugin boundary (external loading gated until v3.0). */
  builtin?: boolean;
  source?: GamifyPluginSource;
  permissions?: GamifyPluginPermission[];
  /** Whether the plugin is enabled by default when no user preference is saved. Defaults to true. */
  defaultEnabled?: boolean;
  navTabId?: string;
  iconName?: string;
  capabilities?: string[];
  endpoints?: string[];
  installState?: GamifyPluginInstallState;
  sha256?: string;
  origin?: GamifyPluginOrigin;
  etag?: string;
  onActivate?: (api: GamifyPluginApi) => void;
  onDeactivate?: () => void;
}

export interface CompanionPluginManifestResponse {
  id: string;
  name: string;
  version?: string;
  description?: string;
  enabled?: boolean;
  capabilities?: string[];
  endpoints?: string[];
  source?: GamifyPluginSource;
  permissions?: GamifyPluginPermission[];
  installState?: GamifyPluginInstallState;
  sha256?: string;
  origin?: GamifyPluginOrigin;
  etag?: string;
}

export interface CompanionPluginCatalogItem {
  id: string;
  name: string;
  version: string;
  description?: string;
  origin: GamifyPluginOrigin;
  source: GamifyPluginSource;
  permissions: string[];
  capabilities: string[];
  endpoints: string[];
  sha256?: string;
  etag?: string;
  installState: GamifyPluginInstallState;
  installedVersion?: string;
  updateAvailable?: boolean;
}

export interface InstallCompanionPluginPayload {
  catalogId?: string;
  manifestUrl?: string;
  acceptPermissions: boolean;
}

export interface InstallCompanionPluginResult {
  ok: boolean;
  plugin?: GamifyPluginManifest;
  sha256?: string;
  error?: string;
  status?: number;
}

export interface UninstallCompanionPluginResult {
  ok: boolean;
  pluginId: string;
  error?: string;
  status?: number;
}

export interface CompanionPluginBundle {
  manifest: CompanionPluginManifestResponse;
  uiSlots?: unknown[];
  capabilities?: string[];
  endpoints?: string[];
  sha256?: string;
  [key: string]: unknown;
}

export interface FetchPluginBundleResult {
  ok: boolean;
  notModified?: boolean;
  bundle?: CompanionPluginBundle;
  etag?: string;
  sha256?: string;
  sha256Verified?: boolean;
  error?: string;
  status?: number;
}

export interface CompanionRequestOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface GamifyPluginApi {
  on: <K extends GamifyPluginEventName>(
    event: K,
    handler: (payload: GamifyPluginEvents[K]) => void
  ) => () => void;
  registerLyricsProvider: (provider: GamifyLyricsProvider) => () => void;
  registerUiSlot: (descriptor: Omit<GamifyUiSlotDescriptor, "pluginId">) => () => void;
}

type AnyHandler = (payload: unknown) => void;
type RegistrySubscriber = () => void;

function loadEnabledOverridesFromStorage(): Map<string, boolean> {
  const map = new Map<string, boolean>();
  if (typeof localStorage === "undefined") return map;
  try {
    const raw = localStorage.getItem(ENABLED_PLUGINS_STORAGE_KEY);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof key === "string" && key.length > 0 && typeof value === "boolean") {
          map.set(key, value);
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return map;
}

function persistEnabledOverridesToStorage(overrides: Map<string, boolean>): void {
  if (typeof localStorage === "undefined") return;
  try {
    const record: Record<string, boolean> = {};
    for (const [k, v] of overrides.entries()) {
      record[k] = v;
    }
    localStorage.setItem(ENABLED_PLUGINS_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // ignore storage errors
  }
}

const SAFE_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

interface CachedPluginBundleEntry {
  etag: string;
  bundle: CompanionPluginBundle;
  sha256?: string;
}

const pluginBundleCache = new Map<string, CachedPluginBundleEntry>();

export function clearPluginBundleCache(): void {
  pluginBundleCache.clear();
}

export function isSafePluginId(id: string): boolean {
  return SAFE_PLUGIN_ID_RE.test(id);
}

export function resolveCompanionApiBase(companionBase?: string | null): string {
  return (companionBase ?? "").trim().replace(/\/+$/, "");
}

export function normalizeSha256Hex(value?: string | null): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value
    .trim()
    .replace(/^W\//i, "")
    .replace(/^["']|["']$/g, "")
    .replace(/^sha256[:-]/i, "")
    .toLowerCase();
  return SHA256_HEX_RE.test(cleaned) ? cleaned : null;
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function normalizePermissions(value: unknown): GamifyPluginPermission[] {
  const allowed = new Set<GamifyPluginPermission>(["events", "ui-slots", "companion-proxy"]);
  return normalizeStringList(value).filter((p): p is GamifyPluginPermission =>
    allowed.has(p as GamifyPluginPermission)
  );
}

function normalizeInstallState(value: unknown): GamifyPluginInstallState | undefined {
  if (value === "builtin" || value === "installed" || value === "available") {
    return value;
  }
  return undefined;
}

function normalizeOrigin(value: unknown): GamifyPluginOrigin | undefined {
  if (value === "official" || value === "custom") {
    return value;
  }
  return undefined;
}

function normalizeSource(value: unknown): GamifyPluginSource | undefined {
  if (value === "builtin" || value === "companion") {
    return value;
  }
  return undefined;
}

export async function computeSha256Hex(
  input: string | ArrayBuffer | Uint8Array
): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") {
    return null;
  }
  try {
    let bytes: ArrayBuffer;
    if (typeof input === "string") {
      const encoded = new TextEncoder().encode(input);
      bytes = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
    } else if (input instanceof Uint8Array) {
      bytes = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength) as ArrayBuffer;
    } else {
      bytes = input;
    }
    const digest = await subtle.digest("SHA-256", bytes);
    const view = new Uint8Array(digest);
    let hex = "";
    for (let i = 0; i < view.length; i += 1) {
      hex += view[i].toString(16).padStart(2, "0");
    }
    return hex;
  } catch {
    return null;
  }
}

export async function verifyBundleSha256(
  rawInput: string | ArrayBuffer | Uint8Array,
  expectedSha256?: string | null
): Promise<{
  verified: boolean;
  computed: string | null;
  expected: string | null;
  skipped: boolean;
}> {
  const expected = normalizeSha256Hex(expectedSha256);
  if (!expected) {
    return { verified: true, computed: null, expected: null, skipped: true };
  }
  const computed = await computeSha256Hex(rawInput);
  if (!computed) {
    return { verified: true, computed: null, expected, skipped: true };
  }
  return {
    verified: computed === expected,
    computed,
    expected,
    skipped: false,
  };
}

function getFetchImpl(fetchImpl?: typeof fetch): typeof fetch | undefined {
  return fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
}

function buildCompanionManifest(
  item: CompanionPluginManifestResponse,
  fallbackInstallState: GamifyPluginInstallState = "installed"
): GamifyPluginManifest | null {
  const id = typeof item.id === "string" ? item.id.trim() : "";
  const name = typeof item.name === "string" ? item.name.trim() : "";
  if (!id || !name) return null;

  const capabilities = normalizeStringList(item.capabilities);
  const endpoints = normalizeStringList(item.endpoints);
  const permissions = normalizePermissions(item.permissions);
  const source = normalizeSource(item.source) ?? "companion";
  const installState = normalizeInstallState(item.installState) ?? fallbackInstallState;
  const origin = normalizeOrigin(item.origin);
  const sha256 = normalizeSha256Hex(item.sha256) ?? (typeof item.sha256 === "string" && item.sha256.trim() ? item.sha256.trim() : undefined);
  const etag = typeof item.etag === "string" && item.etag.trim() ? item.etag.trim() : undefined;

  return {
    id,
    name,
    version: typeof item.version === "string" && item.version.trim() ? item.version.trim() : "1.0.0",
    description: typeof item.description === "string" ? item.description : undefined,
    builtin: source === "builtin",
    source,
    permissions: permissions.length > 0 ? permissions : ["companion-proxy"],
    defaultEnabled:
      id === "sendspin"
        ? false
        : typeof item.enabled === "boolean"
          ? item.enabled
          : true,
    capabilities: capabilities.length > 0 ? capabilities : undefined,
    endpoints: endpoints.length > 0 ? endpoints : undefined,
    installState,
    sha256,
    origin,
    etag,
  };
}

/**
 * Internal Extension Core (`v2.4.2` -> `v2.7.0`):
 * Provides a clean, typed extension seam for Built-in & Companion Plugins and
 * Gamify DJ+ (event bus, lyrics/metadata providers, UI slot descriptors, toggle
 * persistence, and Companion plugin discovery) with zero untrusted code execution.
 */
export class GamifyPluginRegistry {
  private plugins = new Map<string, GamifyPluginManifest>();
  private activePlugins = new Set<string>();
  private enabledOverrides = new Map<string, boolean>();
  private cleanups = new Map<string, Array<() => void>>();
  private listeners = new Map<GamifyPluginEventName, Set<AnyHandler>>();
  private lyricsProviders = new Map<string, GamifyLyricsProvider>();
  private uiSlots = new Map<string, GamifyUiSlotDescriptor>();
  private subscribers = new Set<RegistrySubscriber>();
  private snapshotVersion = 0;

  constructor() {
    this.enabledOverrides = loadEnabledOverridesFromStorage();
  }

  private notifySubscribers(): void {
    this.snapshotVersion += 1;
    for (const fn of this.subscribers) {
      try {
        fn();
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private activatePlugin(manifest: GamifyPluginManifest): boolean {
    if (this.activePlugins.has(manifest.id)) return true;
    const disposers: Array<() => void> = [];
    this.cleanups.set(manifest.id, disposers);

    const api: GamifyPluginApi = {
      on: (event, handler) => {
        const unsub = this.on(event, handler);
        disposers.push(unsub);
        return unsub;
      },
      registerLyricsProvider: (provider) => {
        const unsub = this.registerLyricsProvider(provider);
        disposers.push(unsub);
        return unsub;
      },
      registerUiSlot: (descriptor) => {
        const unsub = this.registerUiSlot({ ...descriptor, pluginId: manifest.id });
        disposers.push(unsub);
        return unsub;
      },
    };

    try {
      manifest.onActivate?.(api);
      this.activePlugins.add(manifest.id);
      return true;
    } catch {
      this.deactivatePlugin(manifest.id);
      return false;
    }
  }

  private deactivatePlugin(id: string): void {
    const manifest = this.plugins.get(id);
    const disposers = this.cleanups.get(id) ?? [];
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // ignore cleanup errors
      }
    }
    this.cleanups.delete(id);
    if (this.activePlugins.has(id)) {
      this.activePlugins.delete(id);
      try {
        manifest?.onDeactivate?.();
      } catch {
        // ignore deactivate errors
      }
    }
  }

  subscribe(fn: RegistrySubscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  getSnapshotVersion(): number {
    return this.snapshotVersion;
  }

  registerPlugin(manifest: GamifyPluginManifest): boolean {
    if (!manifest.id || this.plugins.has(manifest.id)) return false;
    const normalized: GamifyPluginManifest = {
      ...manifest,
      source: manifest.source ?? (manifest.builtin === false ? "companion" : "builtin"),
    };
    this.plugins.set(normalized.id, normalized);

    if (this.isPluginEnabled(normalized.id)) {
      const activated = this.activatePlugin(normalized);
      if (!activated) {
        this.plugins.delete(normalized.id);
        return false;
      }
    }

    this.notifySubscribers();
    return true;
  }

  unregisterPlugin(id: string): boolean {
    const manifest = this.plugins.get(id);
    if (!manifest) return false;
    this.deactivatePlugin(id);
    this.plugins.delete(id);
    this.notifySubscribers();
    return true;
  }

  isPluginEnabled(id: string): boolean {
    if (this.enabledOverrides.has(id)) {
      return Boolean(this.enabledOverrides.get(id));
    }
    const manifest = this.plugins.get(id);
    if (!manifest) return false;
    return manifest.defaultEnabled ?? true;
  }

  setPluginEnabled(id: string, enabled: boolean): boolean {
    const next = Boolean(enabled);
    const prev = this.isPluginEnabled(id);
    this.enabledOverrides.set(id, next);
    persistEnabledOverridesToStorage(this.enabledOverrides);

    const manifest = this.plugins.get(id);
    if (manifest) {
      if (next && !this.activePlugins.has(id)) {
        const ok = this.activatePlugin(manifest);
        if (!ok) {
          this.enabledOverrides.set(id, false);
          persistEnabledOverridesToStorage(this.enabledOverrides);
          this.notifySubscribers();
          return false;
        }
      } else if (!next && this.activePlugins.has(id)) {
        this.deactivatePlugin(id);
      }
    }

    if (prev !== next || manifest) {
      this.notifySubscribers();
    }
    return true;
  }

  listPlugins(): GamifyPluginManifest[] {
    return Array.from(this.plugins.values());
  }

  async discoverCompanionPlugins(
    companionUrl: string,
    options?: {
      fetchImpl?: typeof fetch;
      signal?: AbortSignal;
      headers?: Record<string, string>;
    }
  ): Promise<GamifyPluginManifest[]> {
    const baseUrl = companionUrl.trim().replace(/\/+$/, "");
    if (!baseUrl) return [];

    const fetchFn = options?.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
    if (!fetchFn) return [];

    try {
      const res = await fetchFn(`${baseUrl}/api/v1/plugins`, {
        method: "GET",
        headers: {
          Accept: "application/json",
          ...(options?.headers ?? {}),
        },
        signal: options?.signal,
      });
      if (!res.ok) return [];
      const payload = (await res.json()) as
        | CompanionPluginManifestResponse[]
        | { plugins?: CompanionPluginManifestResponse[] };

      const rawList = Array.isArray(payload)
        ? payload
        : payload && typeof payload === "object" && Array.isArray(payload.plugins)
          ? payload.plugins
          : [];

      const discovered: GamifyPluginManifest[] = [];
      let changed = false;

      for (const item of rawList) {
        if (!item || typeof item !== "object") continue;
        const id = typeof item.id === "string" ? item.id.trim() : "";
        const name = typeof item.name === "string" ? item.name.trim() : "";
        if (!id || !name) continue;

        const capabilities = Array.isArray(item.capabilities)
          ? item.capabilities.filter((c): c is string => typeof c === "string")
          : undefined;
        const endpoints = Array.isArray(item.endpoints)
          ? item.endpoints.filter((e): e is string => typeof e === "string")
          : undefined;
        const installState = normalizeInstallState(item.installState);
        const origin = normalizeOrigin(item.origin);
        const sha256 =
          normalizeSha256Hex(item.sha256) ??
          (typeof item.sha256 === "string" && item.sha256.trim() ? item.sha256.trim() : undefined);
        const etag = typeof item.etag === "string" && item.etag.trim() ? item.etag.trim() : undefined;
        const permissions = normalizePermissions(item.permissions);

        const existing = this.plugins.get(id);
        if (existing) {
          // Preserve builtin plugin hooks & slots, only enrich metadata
          const nextInstallState =
            existing.builtin === true
              ? existing.installState ?? "builtin"
              : installState ?? "installed";
          const updated: GamifyPluginManifest = {
            ...existing,
            version:
              existing.builtin === true
                ? existing.version
                : typeof item.version === "string" && item.version.trim()
                  ? item.version.trim()
                  : existing.version,
            description:
              existing.description ??
              (typeof item.description === "string" ? item.description : undefined),
            capabilities: capabilities ?? existing.capabilities,
            endpoints: endpoints ?? existing.endpoints,
            permissions: permissions.length > 0 ? permissions : existing.permissions,
            installState: nextInstallState,
            sha256: sha256 ?? existing.sha256,
            origin: origin ?? existing.origin,
            etag: etag ?? existing.etag,
          };
          this.plugins.set(id, updated);
          discovered.push(updated);
          changed = true;
          continue;
        }

        // Declarative metadata-only manifest — zero untrusted JS eval
        const manifest = buildCompanionManifest(item, installState ?? "installed");
        if (manifest && this.registerPlugin(manifest)) {
          discovered.push(manifest);
          changed = true;
        }
      }

      if (changed) {
        this.notifySubscribers();
      }
      return discovered;
    } catch {
      return [];
    }
  }

  upsertSyncedPlugin(manifest: GamifyPluginManifest): GamifyPluginManifest {
    const existing = this.plugins.get(manifest.id);
    if (existing) {
      const updated: GamifyPluginManifest = {
        ...existing,
        name: existing.builtin ? existing.name : manifest.name,
        version: existing.builtin ? existing.version : manifest.version,
        description: existing.description ?? manifest.description,
        capabilities: manifest.capabilities ?? existing.capabilities,
        endpoints: manifest.endpoints ?? existing.endpoints,
        permissions:
          manifest.permissions && manifest.permissions.length > 0
            ? manifest.permissions
            : existing.permissions,
        installState: existing.builtin ? existing.installState ?? "builtin" : manifest.installState ?? "installed",
        sha256: manifest.sha256 ?? existing.sha256,
        origin: manifest.origin ?? existing.origin,
        etag: manifest.etag ?? existing.etag,
      };
      this.plugins.set(manifest.id, updated);
      this.notifySubscribers();
      return updated;
    }
    this.registerPlugin(manifest);
    return this.plugins.get(manifest.id) ?? manifest;
  }

  on<K extends GamifyPluginEventName>(
    event: K,
    handler: (payload: GamifyPluginEvents[K]) => void
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler as AnyHandler);
    return () => {
      set?.delete(handler as AnyHandler);
    };
  }

  emit<K extends GamifyPluginEventName>(event: K, payload: GamifyPluginEvents[K]): void {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return;
    for (const handler of set) {
      try {
        handler(payload);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  registerLyricsProvider(provider: GamifyLyricsProvider): () => void {
    this.lyricsProviders.set(provider.id, provider);
    return () => {
      this.lyricsProviders.delete(provider.id);
    };
  }

  getLyricsProviders(): GamifyLyricsProvider[] {
    return Array.from(this.lyricsProviders.values()).sort((a, b) => a.priority - b.priority);
  }

  registerUiSlot(descriptor: GamifyUiSlotDescriptor): () => void {
    const key = `${descriptor.slot}::${descriptor.id}`;
    this.uiSlots.set(key, descriptor);
    this.notifySubscribers();
    return () => {
      if (this.uiSlots.delete(key)) {
        this.notifySubscribers();
      }
    };
  }

  getUiSlots(slot: GamifyUiSlotId): GamifyUiSlotDescriptor[] {
    return Array.from(this.uiSlots.values())
      .filter((d) => {
        if (d.slot !== slot) return false;
        if (this.plugins.has(d.pluginId)) {
          return this.isPluginEnabled(d.pluginId);
        }
        return this.enabledOverrides.get(d.pluginId) !== false;
      })
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }
}

export const gamifyPluginRegistry = new GamifyPluginRegistry();

/**
 * Fetch the curated Companion Plugin Hub catalog (`GET /api/v1/plugins/catalog`).
 */
export async function fetchCompanionPluginCatalog(
  companionBase: string,
  headers: Record<string, string> = {},
  options?: CompanionRequestOptions
): Promise<CompanionPluginCatalogItem[]> {
  const baseUrl = resolveCompanionApiBase(companionBase);
  const fetchFn = getFetchImpl(options?.fetchImpl);
  if (!baseUrl || !fetchFn) return [];

  try {
    const res = await fetchFn(`${baseUrl}/api/v1/plugins/catalog`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...headers,
      },
      signal: options?.signal,
    });
    if (!res.ok) return [];
    const payload = (await res.json()) as
      | CompanionPluginCatalogItem[]
      | { catalog?: unknown[]; plugins?: unknown[] };
    const rawList = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.catalog)
        ? payload.catalog
        : Array.isArray(payload?.plugins)
          ? payload.plugins
          : [];

    const items: CompanionPluginCatalogItem[] = [];
    for (const raw of rawList) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as Record<string, unknown>;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      const name = typeof entry.name === "string" ? entry.name.trim() : "";
      if (!id || !name) continue;
      const sha256 =
        normalizeSha256Hex(typeof entry.sha256 === "string" ? entry.sha256 : null) ??
        (typeof entry.sha256 === "string" && entry.sha256.trim() ? entry.sha256.trim() : undefined);
      items.push({
        id,
        name,
        version: typeof entry.version === "string" && entry.version.trim() ? entry.version.trim() : "1.0.0",
        description: typeof entry.description === "string" ? entry.description : undefined,
        origin: normalizeOrigin(entry.origin) ?? "official",
        source: normalizeSource(entry.source) ?? "companion",
        permissions: normalizeStringList(entry.permissions),
        capabilities: normalizeStringList(entry.capabilities),
        endpoints: normalizeStringList(entry.endpoints),
        sha256,
        etag: typeof entry.etag === "string" && entry.etag.trim() ? entry.etag.trim() : undefined,
        installState: normalizeInstallState(entry.installState) ?? "available",
        installedVersion:
          typeof entry.installedVersion === "string" ? entry.installedVersion : undefined,
        updateAvailable: entry.updateAvailable === true,
      });
    }
    return items;
  } catch {
    return [];
  }
}

/**
 * Install an official catalog plugin or custom HTTPS manifest into Companion
 * (`POST /api/v1/plugins/install`) and immediately sync it into the client registry.
 */
export async function installCompanionPlugin(
  companionBase: string,
  headers: Record<string, string> = {},
  payload: InstallCompanionPluginPayload,
  options?: CompanionRequestOptions & { registry?: GamifyPluginRegistry }
): Promise<InstallCompanionPluginResult> {
  if (!payload.acceptPermissions) {
    return {
      ok: false,
      error: "You must accept plugin permissions before installing.",
      status: 400,
    };
  }
  const baseUrl = resolveCompanionApiBase(companionBase);
  const fetchFn = getFetchImpl(options?.fetchImpl);
  if (!baseUrl || !fetchFn) {
    return { ok: false, error: "Companion server is not configured." };
  }

  try {
    const res = await fetchFn(`${baseUrl}/api/v1/plugins/install`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(payload),
      signal: options?.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        ok: false,
        status: res.status,
        error: errText.trim() || `Install failed (HTTP ${res.status})`,
      };
    }

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const rawPlugin =
      data.plugin && typeof data.plugin === "object"
        ? (data.plugin as CompanionPluginManifestResponse)
        : typeof data.id === "string"
          ? (data as unknown as CompanionPluginManifestResponse)
          : undefined;

    const registry = options?.registry ?? gamifyPluginRegistry;
    let synced: GamifyPluginManifest | undefined;
    if (rawPlugin) {
      const manifest = buildCompanionManifest(
        {
          ...rawPlugin,
          installState: normalizeInstallState(rawPlugin.installState) ?? "installed",
          sha256:
            (typeof rawPlugin.sha256 === "string" ? rawPlugin.sha256 : undefined) ??
            (typeof data.sha256 === "string" ? data.sha256 : undefined),
        },
        "installed"
      );
      if (manifest) {
        synced = registry.upsertSyncedPlugin(manifest);
      }
    }

    const sha256 =
      normalizeSha256Hex(typeof data.sha256 === "string" ? data.sha256 : synced?.sha256) ??
      synced?.sha256;
    return {
      ok: true,
      status: res.status,
      plugin: synced,
      sha256,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to install plugin.",
    };
  }
}

/**
 * Uninstall a Companion plugin (`DELETE /api/v1/plugins/:id`), clear its cached
 * bundle ETag, and remove it from the client registry if it is non-builtin.
 */
export async function uninstallCompanionPlugin(
  companionBase: string,
  headers: Record<string, string> = {},
  pluginId: string,
  options?: CompanionRequestOptions & { registry?: GamifyPluginRegistry }
): Promise<UninstallCompanionPluginResult> {
  const cleanId = pluginId.trim();
  if (!isSafePluginId(cleanId)) {
    return {
      ok: false,
      pluginId: cleanId,
      error: "Invalid plugin ID.",
      status: 400,
    };
  }
  const baseUrl = resolveCompanionApiBase(companionBase);
  const fetchFn = getFetchImpl(options?.fetchImpl);
  if (!baseUrl || !fetchFn) {
    return { ok: false, pluginId: cleanId, error: "Companion server is not configured." };
  }

  try {
    const res = await fetchFn(`${baseUrl}/api/v1/plugins/${encodeURIComponent(cleanId)}`, {
      method: "DELETE",
      headers: {
        Accept: "application/json",
        ...headers,
      },
      signal: options?.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        ok: false,
        pluginId: cleanId,
        status: res.status,
        error: errText.trim() || `Uninstall failed (HTTP ${res.status})`,
      };
    }

    pluginBundleCache.delete(`${baseUrl}::${cleanId}`);
    const registry = options?.registry ?? gamifyPluginRegistry;
    const existing = registry.listPlugins().find((p) => p.id === cleanId);
    if (existing && !existing.builtin) {
      registry.unregisterPlugin(cleanId);
    }

    return { ok: true, pluginId: cleanId, status: res.status };
  } catch (err) {
    return {
      ok: false,
      pluginId: cleanId,
      error: err instanceof Error ? err.message : "Failed to uninstall plugin.",
    };
  }
}

/**
 * Fetch a plugin's declarative JSON bundle (`GET /api/v1/plugins/:id/bundle`)
 * with `ETag` / `If-None-Match` caching and optional WebCrypto SHA-256 verification.
 */
export async function fetchCompanionPluginBundle(
  companionBase: string,
  headers: Record<string, string> = {},
  pluginId: string,
  etag?: string,
  options?: CompanionRequestOptions & { expectedSha256?: string }
): Promise<FetchPluginBundleResult> {
  const cleanId = pluginId.trim();
  if (!isSafePluginId(cleanId)) {
    return { ok: false, error: "Invalid plugin ID.", status: 400 };
  }
  const baseUrl = resolveCompanionApiBase(companionBase);
  const fetchFn = getFetchImpl(options?.fetchImpl);
  if (!baseUrl || !fetchFn) {
    return { ok: false, error: "Companion server is not configured." };
  }

  const cacheKey = `${baseUrl}::${cleanId}`;
  const cached = pluginBundleCache.get(cacheKey);
  const ifNoneMatch = (etag ?? cached?.etag)?.trim();

  try {
    const reqHeaders: Record<string, string> = {
      Accept: "application/json",
      ...headers,
    };
    if (ifNoneMatch) {
      reqHeaders["If-None-Match"] = ifNoneMatch;
    }

    const res = await fetchFn(
      `${baseUrl}/api/v1/plugins/${encodeURIComponent(cleanId)}/bundle`,
      {
        method: "GET",
        headers: reqHeaders,
        signal: options?.signal,
      }
    );

    if (res.status === 304) {
      return {
        ok: true,
        notModified: true,
        status: 304,
        etag: res.headers.get("ETag") ?? ifNoneMatch,
        bundle: cached?.bundle,
        sha256: cached?.sha256,
        sha256Verified: true,
      };
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        ok: false,
        status: res.status,
        error: errText.trim() || `Bundle fetch failed (HTTP ${res.status})`,
      };
    }

    const rawText = await res.text();
    const responseEtag = res.headers.get("ETag") ?? undefined;
    const parsed = JSON.parse(rawText) as CompanionPluginBundle;

    if (options?.expectedSha256) {
      let verification = await verifyBundleSha256(rawText, options.expectedSha256);
      if (!verification.verified && parsed && typeof parsed.manifest === "object" && parsed.manifest) {
        const m = parsed.manifest;
        const canonicalPack = {
          id: m.id,
          name: m.name,
          version: m.version ?? "",
          description: m.description ?? "",
          origin: m.origin ?? "official",
          source: m.source ?? "companion",
          permissions: Array.isArray(m.permissions) ? m.permissions : [],
          capabilities: Array.isArray(parsed.capabilities)
            ? parsed.capabilities
            : Array.isArray(m.capabilities)
              ? m.capabilities
              : [],
          endpoints: Array.isArray(parsed.endpoints)
            ? parsed.endpoints
            : Array.isArray(m.endpoints)
              ? m.endpoints
              : [],
          uiSlots: Array.isArray(parsed.uiSlots) ? parsed.uiSlots : [],
        };
        const canonicalJson = JSON.stringify(canonicalPack);
        verification = await verifyBundleSha256(canonicalJson, options.expectedSha256);
      }
      if (!verification.verified) {
        return {
          ok: false,
          status: res.status,
          etag: responseEtag,
          sha256: verification.computed ?? undefined,
          sha256Verified: false,
          error: "Plugin bundle SHA-256 verification failed (hash mismatch).",
        };
      }
    }

    const bundleSha256 =
      normalizeSha256Hex(options?.expectedSha256 ?? parsed.sha256 ?? responseEtag) ??
      (typeof parsed.sha256 === "string" ? parsed.sha256 : undefined);

    if (responseEtag) {
      pluginBundleCache.set(cacheKey, {
        etag: responseEtag,
        bundle: parsed,
        sha256: bundleSha256,
      });
    }

    return {
      ok: true,
      status: res.status,
      bundle: parsed,
      etag: responseEtag,
      sha256: bundleSha256,
      sha256Verified: Boolean(options?.expectedSha256) || !parsed.sha256 ? true : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to fetch plugin bundle.",
    };
  }
}

/* ============================================================================
 * Local Desktop / File-Based Plugin Side-Loader & Companion Push
 * ============================================================================ */

const LOCAL_PLUGINS_STORAGE_KEY = "gamify_local_plugins_v1";
export const MAX_LOCAL_PLUGIN_FILE_BYTES = 128 * 1024;
export const RESERVED_BUILTIN_PLUGIN_IDS = new Set<string>([
  "yubal-ingest",
  "picard-tagger",
  "sendspin",
  "dev-inspector",
  "gamify-flow",
]);
export const ALLOWED_PLUGIN_PERMISSIONS = new Set<GamifyPluginPermission>([
  "events",
  "ui-slots",
  "companion-proxy",
]);

export interface LocalPluginManifestInput {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  permissions?: string[];
  capabilities?: string[];
  routes?: string[];
  endpoints?: string[];
}

export function parseLocalPluginManifest(raw: unknown): {
  ok: boolean;
  input?: LocalPluginManifestInput;
  error?: string;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Plugin file must be a JSON object." };
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  const version = typeof obj.version === "string" ? obj.version.trim() : "1.0.0";
  if (!id || !isSafePluginId(id)) {
    return { ok: false, error: "Invalid or missing plugin 'id' (use lowercase letters, numbers, '-' or '_')." };
  }
  if (RESERVED_BUILTIN_PLUGIN_IDS.has(id)) {
    return {
      ok: false,
      error: `Plugin id '${id}' is reserved for a built-in Gamify plugin and cannot be overridden locally.`,
    };
  }
  if (!name) {
    return { ok: false, error: "Plugin manifest is missing 'name'." };
  }
  const description = typeof obj.description === "string" ? obj.description.trim() : "";
  const author = typeof obj.author === "string" ? obj.author.trim() : "Local Plugin";
  const permissions = Array.isArray(obj.permissions)
    ? obj.permissions.filter(
        (p): p is GamifyPluginPermission =>
          typeof p === "string" && ALLOWED_PLUGIN_PERMISSIONS.has(p as GamifyPluginPermission)
      )
    : [];
  const capabilities = Array.isArray(obj.capabilities)
    ? obj.capabilities.filter((c): c is string => typeof c === "string")
    : [];
  const endpoints = Array.isArray(obj.endpoints)
    ? obj.endpoints.filter((e): e is string => typeof e === "string")
    : Array.isArray(obj.routes)
      ? obj.routes.filter((e): e is string => typeof e === "string")
      : [];

  return {
    ok: true,
    input: { id, name, version, description, author, permissions, capabilities, endpoints },
  };
}

function readStoredLocalPlugins(): LocalPluginManifestInput[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(LOCAL_PLUGINS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeStoredLocalPlugins(list: LocalPluginManifestInput[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(LOCAL_PLUGINS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage errors
  }
}

function toLocalRegistryManifest(input: LocalPluginManifestInput): GamifyPluginManifest {
  return {
    id: input.id,
    name: input.name,
    version: input.version || "1.0.0",
    description: input.description || "Locally installed plugin.",
    author: input.author || "Local Plugin",
    builtin: false,
    defaultEnabled: true,
    source: "local",
    capabilities: input.capabilities ?? [],
    permissions: (input.permissions ?? []) as GamifyPluginPermission[],
  };
}

/**
 * Installs & enables a local desktop plugin manifest JSON into the client registry
 * and persists it in localStorage so it works standalone on Desktop/Web without a server.
 */
export function installLocalPluginManifest(
  raw: unknown,
  registry: GamifyPluginRegistry = gamifyPluginRegistry
): { ok: boolean; manifest?: GamifyPluginManifest; error?: string } {
  const parsed = parseLocalPluginManifest(raw);
  if (!parsed.ok || !parsed.input) {
    return { ok: false, error: parsed.error ?? "Invalid plugin manifest." };
  }
  const manifest = toLocalRegistryManifest(parsed.input);
  registry.registerPlugin(manifest);
  registry.setPluginEnabled(manifest.id, true);

  const existing = readStoredLocalPlugins().filter((p) => p.id !== parsed.input!.id);
  writeStoredLocalPlugins([parsed.input, ...existing]);
  return { ok: true, manifest };
}

export function removeLocalPluginManifest(
  pluginId: string,
  registry: GamifyPluginRegistry = gamifyPluginRegistry
): void {
  const cleanId = pluginId.trim();
  const next = readStoredLocalPlugins().filter((p) => p.id !== cleanId);
  writeStoredLocalPlugins(next);
  const existing = registry.listPlugins().find((p) => p.id === cleanId);
  if (existing && !existing.builtin) {
    registry.unregisterPlugin(cleanId);
  }
}

/**
 * Uploads a local desktop plugin manifest JSON directly to a connected Companion / LXC server
 * (`POST /api/v1/plugins/install` with inline `manifest`) and also enables it locally.
 */
export async function installLocalManifestOnCompanion(
  companionBase: string,
  headers: Record<string, string> = {},
  raw: unknown,
  options?: CompanionRequestOptions & { registry?: GamifyPluginRegistry }
): Promise<{ ok: boolean; pluginId?: string; sha256?: string; error?: string }> {
  const parsed = parseLocalPluginManifest(raw);
  if (!parsed.ok || !parsed.input) {
    return { ok: false, error: parsed.error ?? "Invalid plugin manifest." };
  }
  const baseUrl = resolveCompanionApiBase(companionBase);
  const fetchFn = getFetchImpl(options?.fetchImpl);
  if (!baseUrl || !fetchFn) {
    return { ok: false, error: "Companion / LXC server is not configured." };
  }

  try {
    const res = await fetchFn(`${baseUrl}/api/v1/plugins/install`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...headers,
      },
      body: JSON.stringify({
        manifest: {
          id: parsed.input.id,
          name: parsed.input.name,
          version: parsed.input.version,
          description: parsed.input.description ?? "",
          permissions: parsed.input.permissions ?? [],
          capabilities: parsed.input.capabilities ?? [],
          endpoints: parsed.input.endpoints ?? [],
          uiSlots: [],
        },
        acceptPermissions: true,
      }),
      signal: options?.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        ok: false,
        error: errText.trim() || `Server install failed (HTTP ${res.status})`,
      };
    }
    const body = (await res.json()) as { sha256?: string };
    // Also register & enable locally immediately
    installLocalPluginManifest(parsed.input, options?.registry ?? gamifyPluginRegistry);
    return { ok: true, pluginId: parsed.input.id, sha256: body.sha256 };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to upload plugin to server.",
    };
  }
}

// Rehydrate locally side-loaded desktop plugins on startup
for (const stored of readStoredLocalPlugins()) {
  const m = toLocalRegistryManifest(stored);
  gamifyPluginRegistry.registerPlugin(m);
}
