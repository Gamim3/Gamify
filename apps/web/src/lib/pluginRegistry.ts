import type { ReactNode } from "react";
import type { LyricLine, Track } from "../types/music";
import { sealPluginSecrets, unsealPluginSecrets } from "./credentialVault";

export const ENABLED_PLUGINS_STORAGE_KEY = "gamify_enabled_plugins_v1";
export const PLUGIN_SETTINGS_STORAGE_KEY = "gamify_plugin_settings_v1";
export const PLUGIN_SECRETS_STORAGE_KEY = "gamify_plugin_secrets_v1";
export const EXTERNAL_PLUGIN_TIMEOUT_MS = 15_000;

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
export type GamifyPluginUiTier = "simple" | "normal" | "custom";

export function normalizePluginUiTiers(raw: unknown): GamifyPluginUiTier[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: GamifyPluginUiTier[] = [];
  for (const item of raw) {
    if (
      (item === "simple" || item === "normal" || item === "custom") &&
      !out.includes(item)
    ) {
      out.push(item);
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Gamify API v2 UI-tier visibility check:
 * - Plugins with `uiTiers: ["simple", "normal", "custom"]` appear in all UI presets.
 * - Plugins with `uiTiers: ["normal", "custom"]` (or omitted) appear in Normal & Custom, hidden in Simple.
 * - Plugins with `uiTiers: ["custom"]` are Custom-only opt-in (must be explicitly enabled in Custom mode).
 */
export function isPluginVisibleInExperience(
  manifest: Pick<GamifyPluginManifest, "id" | "uiTiers">,
  featureConfig: { preset: GamifyPluginUiTier; customEnabledPluginIds?: string[] }
): boolean {
  const tiers: GamifyPluginUiTier[] =
    manifest.uiTiers && manifest.uiTiers.length > 0 ? manifest.uiTiers : ["normal", "custom"];
  if (featureConfig.preset === "simple") {
    return tiers.includes("simple");
  }
  if (featureConfig.preset === "normal") {
    return tiers.includes("normal");
  }
  // Custom mode
  const isCustomOnly = tiers.length === 1 && tiers[0] === "custom";
  if (isCustomOnly) {
    return Boolean(featureConfig.customEnabledPluginIds?.includes(manifest.id));
  }
  return tiers.includes("custom") || tiers.includes("normal") || tiers.includes("simple");
}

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

export interface GamifyPluginExternalService {
  baseUrl: string;
  healthPath?: string;
  authHeader?: string;
}

export type GamifyPluginSettingFieldType = "url" | "text" | "secret" | "toggle" | "select";

export interface GamifyPluginSettingField {
  key: string;
  label: string;
  type: GamifyPluginSettingFieldType;
  placeholder?: string;
  defaultValue?: string | boolean;
  options?: string[];
}

export type GamifyPluginActionSlot =
  | "track-menu"
  | "album-menu"
  | "artist-menu"
  | "artist-missing-release"
  | "sidebar-nav"
  | "settings-panel"
  | "discover-release-card";

export interface GamifyPluginAction {
  id: string;
  label: string;
  slot: GamifyPluginActionSlot;
  method: "GET" | "POST";
  path: string;
  resolvePath?: string;
  resolveQueryParam?: string;
  payloadTemplate?: Record<string, string>;
}

export interface GamifyPluginUiOption {
  key: string;
  label: string;
  type: "select" | "toggle";
  options?: string[];
  defaultValue?: string | boolean;
  includeInSearch?: boolean;
}

export interface GamifyPluginUiFormField {
  key: string;
  label: string;
  type: "text" | "url" | "select" | "toggle";
  placeholder?: string;
  options?: string[];
  defaultValue?: string | boolean;
  required?: boolean;
}

export interface GamifyPluginUiFormSection {
  type: "form-action";
  id: string;
  title: string;
  description?: string;
  submitLabel: string;
  path: string;
  method?: "POST" | "GET" | "DELETE";
  fields: GamifyPluginUiFormField[];
}

export interface GamifyPluginUiSearchSection {
  type: "search-action";
  id: string;
  title: string;
  placeholder?: string;
  searchPath: string;
  queryParam?: string;
  resultsKey?: string;
  actionLabel: string;
  actionPath: string;
  actionMethod?: "POST" | "GET" | "DELETE";
  actionPayloadMap?: Record<string, string>;
  options?: GamifyPluginUiOption[];
}

export interface GamifyPluginUiListSection {
  type: "live-list";
  id: string;
  title: string;
  path: string;
  itemsKey?: string;
  pollIntervalMs?: number;
  emptyText?: string;
  itemAction?: { label: string; pathTemplate: string; method: "POST" | "DELETE" };
  headerAction?: { label: string; path: string; method: "POST" | "DELETE" };
}

export interface GamifyPluginUiJsonSection {
  type: "json-panel";
  id: string;
  title: string;
  path: string;
  refreshLabel?: string;
}

export type GamifyPluginUiSection =
  | GamifyPluginUiFormSection
  | GamifyPluginUiSearchSection
  | GamifyPluginUiListSection
  | GamifyPluginUiJsonSection;

export interface GamifyPluginUiView {
  navLabel?: string;
  navIcon?: string;
  title?: string;
  subtitle?: string;
  sections: GamifyPluginUiSection[];
}

export type GamifyPluginSettingsValues = Record<string, string | boolean>;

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
  /** GamifyAPI v2 declarative external service bridge (zero arbitrary JS execution). */
  externalService?: GamifyPluginExternalService;
  /** GamifyAPI v2 declarative settings schema rendered in SettingsModal. */
  settingsSchema?: GamifyPluginSettingField[];
  /** GamifyAPI v2 declarative HTTP actions bound to UI slots. */
  actions?: GamifyPluginAction[];
  /** GamifyAPI v2 declarative full-page plugin view rendered generically (zero JS execution). */
  uiView?: GamifyPluginUiView;
  /** GamifyAPI v2 UI experience tiers where this plugin may appear (default: ["normal", "custom"]). */
  uiTiers?: GamifyPluginUiTier[];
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
  externalService?: GamifyPluginExternalService;
  settingsSchema?: GamifyPluginSettingField[];
  actions?: GamifyPluginAction[];
  uiView?: GamifyPluginUiView;
  uiTiers?: GamifyPluginUiTier[];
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
  const trimmed = (companionBase ?? "").trim();
  if (trimmed === "same-origin") {
    if (typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null") {
      return window.location.origin.replace(/\/+$/, "");
    }
    return "";
  }
  return trimmed.replace(/\/+$/, "");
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
  if (value === "builtin" || value === "companion" || value === "local") {
    return value;
  }
  return undefined;
}

const VALID_SETTING_TYPES = new Set<GamifyPluginSettingFieldType>([
  "url",
  "text",
  "secret",
  "toggle",
  "select",
]);

const VALID_ACTION_SLOTS = new Set<GamifyPluginActionSlot>([
  "track-menu",
  "album-menu",
  "artist-menu",
  "artist-missing-release",
  "sidebar-nav",
  "settings-panel",
  "discover-release-card",
]);

function normalizeExternalService(value: unknown): GamifyPluginExternalService | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const baseUrl = typeof obj.baseUrl === "string" ? obj.baseUrl.trim() : "";
  if (!baseUrl) return undefined;
  const healthPath =
    typeof obj.healthPath === "string" && obj.healthPath.trim().length > 0
      ? obj.healthPath.trim()
      : undefined;
  const authHeader =
    typeof obj.authHeader === "string" && obj.authHeader.trim().length > 0
      ? obj.authHeader.trim()
      : undefined;
  return { baseUrl, healthPath, authHeader };
}

function normalizeSettingsSchema(value: unknown): GamifyPluginSettingField[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const fields: GamifyPluginSettingField[] = [];
  const seenKeys = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    const key = typeof obj.key === "string" ? obj.key.trim() : "";
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    const type = typeof obj.type === "string" ? (obj.type.trim() as GamifyPluginSettingFieldType) : null;
    if (!key || !label || !type || !VALID_SETTING_TYPES.has(type) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const placeholder =
      typeof obj.placeholder === "string" && obj.placeholder.length > 0
        ? obj.placeholder
        : undefined;
    const defaultValue =
      typeof obj.defaultValue === "string" || typeof obj.defaultValue === "boolean"
        ? obj.defaultValue
        : undefined;
    const options =
      type === "select" && Array.isArray(obj.options)
        ? obj.options.filter((o): o is string => typeof o === "string" && o.trim().length > 0)
        : undefined;
    fields.push({ key, label, type, placeholder, defaultValue, options });
  }
  return fields.length > 0 ? fields : undefined;
}

function normalizePluginActions(value: unknown): GamifyPluginAction[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const actions: GamifyPluginAction[] = [];
  const seenIds = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    const slot = typeof obj.slot === "string" ? (obj.slot.trim() as GamifyPluginActionSlot) : null;
    const method = obj.method === "GET" || obj.method === "POST" ? obj.method : null;
    const path = typeof obj.path === "string" ? normalizeRelativeActionPath(obj.path) : null;
    const resolvePath =
      typeof obj.resolvePath === "string" && obj.resolvePath.trim().length > 0
        ? normalizeRelativeActionPath(obj.resolvePath) ?? undefined
        : undefined;
    const resolveQueryParam =
      typeof obj.resolveQueryParam === "string" && obj.resolveQueryParam.trim().length > 0
        ? obj.resolveQueryParam.trim().slice(0, 40)
        : undefined;
    if (!id || !label || !slot || !VALID_ACTION_SLOTS.has(slot) || !method || !path || seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);
    let payloadTemplate: Record<string, string> | undefined;
    if (obj.payloadTemplate && typeof obj.payloadTemplate === "object" && !Array.isArray(obj.payloadTemplate)) {
      const tpl: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj.payloadTemplate as Record<string, unknown>)) {
        if (typeof k === "string" && k.length > 0 && typeof v === "string") {
          tpl[k] = v;
        }
      }
      if (Object.keys(tpl).length > 0) {
        payloadTemplate = tpl;
      }
    }
    actions.push({ id, label, slot, method, path, resolvePath, resolveQueryParam, payloadTemplate });
  }
  return actions.length > 0 ? actions : undefined;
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
    // Fail closed when expectedSha256 is required but Web Crypto SHA-256 is unavailable
    return { verified: false, computed: null, expected, skipped: false };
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
  if (!id || !name || !isSafePluginId(id)) return null;

  const capabilities = normalizeStringList(item.capabilities);
  const endpoints = normalizeStringList(item.endpoints);
  const permissions = normalizePermissions(item.permissions);
  const source = normalizeSource(item.source) ?? "companion";
  const installState = normalizeInstallState(item.installState) ?? fallbackInstallState;
  const origin = normalizeOrigin(item.origin);
  const sha256 = normalizeSha256Hex(item.sha256) ?? (typeof item.sha256 === "string" && item.sha256.trim() ? item.sha256.trim() : undefined);
  const etag = typeof item.etag === "string" && item.etag.trim() ? item.etag.trim() : undefined;
  const externalService = normalizeExternalService(item.externalService);
  const settingsSchema = normalizeSettingsSchema(item.settingsSchema);
  const actions = normalizePluginActions(item.actions);
  const uiView = normalizeUiView(item.uiView);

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
    externalService,
    settingsSchema,
    actions,
    uiView,
  };
}

export function normalizeUiView(raw: unknown): GamifyPluginUiView | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.sections)) return undefined;
  const sections: GamifyPluginUiSection[] = [];
  for (const entry of obj.sections.slice(0, 12)) {
    if (!entry || typeof entry !== "object") continue;
    const s = entry as Record<string, unknown>;
    const id = typeof s.id === "string" && s.id.trim() ? s.id.trim().slice(0, 64) : `sec-${sections.length + 1}`;
    const title = typeof s.title === "string" && s.title.trim() ? s.title.trim().slice(0, 120) : "";
    if (!title) continue;

    if (s.type === "form-action") {
      const path = typeof s.path === "string" ? normalizeRelativeActionPath(s.path) : null;
      const submitLabel = typeof s.submitLabel === "string" && s.submitLabel.trim() ? s.submitLabel.trim().slice(0, 60) : "Submit";
      if (!path || !Array.isArray(s.fields)) continue;
      const fields: GamifyPluginUiFormField[] = [];
      for (const fRaw of s.fields.slice(0, 16)) {
        if (!fRaw || typeof fRaw !== "object") continue;
        const f = fRaw as Record<string, unknown>;
        const key = typeof f.key === "string" ? f.key.trim() : "";
        const label = typeof f.label === "string" ? f.label.trim() : "";
        const type = f.type === "text" || f.type === "url" || f.type === "select" || f.type === "toggle" ? f.type : null;
        if (!key || !label || !type) continue;
        fields.push({
          key: key.slice(0, 64),
          label: label.slice(0, 100),
          type,
          placeholder: typeof f.placeholder === "string" ? f.placeholder.slice(0, 200) : undefined,
          options: Array.isArray(f.options) ? f.options.filter((o): o is string => typeof o === "string").slice(0, 24) : undefined,
          defaultValue: typeof f.defaultValue === "string" || typeof f.defaultValue === "boolean" ? f.defaultValue : undefined,
          required: typeof f.required === "boolean" ? f.required : undefined,
        });
      }
      if (fields.length === 0) continue;
      const method = s.method === "GET" || s.method === "DELETE" ? s.method : "POST";
      sections.push({
        type: "form-action",
        id,
        title,
        description: typeof s.description === "string" ? s.description.slice(0, 240) : undefined,
        submitLabel,
        path,
        method,
        fields,
      });
    } else if (s.type === "search-action") {
      const searchPath = typeof s.searchPath === "string" ? normalizeRelativeActionPath(s.searchPath) : null;
      const actionPath = typeof s.actionPath === "string" ? normalizeRelativeActionPath(s.actionPath) : null;
      if (!searchPath || !actionPath) continue;
      const options: GamifyPluginUiOption[] = [];
      if (Array.isArray(s.options)) {
        for (const oRaw of s.options.slice(0, 8)) {
          if (!oRaw || typeof oRaw !== "object") continue;
          const o = oRaw as Record<string, unknown>;
          const key = typeof o.key === "string" ? o.key.trim() : "";
          const label = typeof o.label === "string" ? o.label.trim() : "";
          const type = o.type === "select" || o.type === "toggle" ? o.type : null;
          if (!key || !label || !type) continue;
          options.push({
            key: key.slice(0, 64),
            label: label.slice(0, 80),
            type,
            options: Array.isArray(o.options) ? o.options.filter((x): x is string => typeof x === "string").slice(0, 24) : undefined,
            defaultValue: typeof o.defaultValue === "string" || typeof o.defaultValue === "boolean" ? o.defaultValue : undefined,
            includeInSearch: typeof o.includeInSearch === "boolean" ? o.includeInSearch : undefined,
          });
        }
      }
      let actionPayloadMap: Record<string, string> | undefined;
      if (s.actionPayloadMap && typeof s.actionPayloadMap === "object" && !Array.isArray(s.actionPayloadMap)) {
        actionPayloadMap = {};
        for (const [k, v] of Object.entries(s.actionPayloadMap as Record<string, unknown>).slice(0, 16)) {
          if (typeof v === "string") actionPayloadMap[k.slice(0, 64)] = v.slice(0, 160);
        }
      }
      sections.push({
        type: "search-action",
        id,
        title,
        placeholder: typeof s.placeholder === "string" ? s.placeholder.slice(0, 160) : undefined,
        searchPath,
        queryParam: typeof s.queryParam === "string" && s.queryParam.trim() ? s.queryParam.trim().slice(0, 40) : undefined,
        resultsKey: typeof s.resultsKey === "string" && s.resultsKey.trim() ? s.resultsKey.trim().slice(0, 40) : undefined,
        actionLabel: typeof s.actionLabel === "string" && s.actionLabel.trim() ? s.actionLabel.trim().slice(0, 40) : "Run",
        actionPath,
        actionMethod: s.actionMethod === "GET" || s.actionMethod === "DELETE" ? s.actionMethod : "POST",
        actionPayloadMap,
        options: options.length > 0 ? options : undefined,
      });
    } else if (s.type === "live-list") {
      const path = typeof s.path === "string" ? normalizeRelativeActionPath(s.path) : null;
      if (!path) continue;
      let itemAction: GamifyPluginUiListSection["itemAction"];
      if (s.itemAction && typeof s.itemAction === "object") {
        const ia = s.itemAction as Record<string, unknown>;
        const tpl = typeof ia.pathTemplate === "string" ? normalizeRelativeActionPath(ia.pathTemplate) : null;
        const label = typeof ia.label === "string" && ia.label.trim() ? ia.label.trim().slice(0, 40) : "Delete";
        if (tpl) {
          itemAction = { label, pathTemplate: tpl, method: ia.method === "DELETE" ? "DELETE" : "POST" };
        }
      }
      let headerAction: GamifyPluginUiListSection["headerAction"];
      if (s.headerAction && typeof s.headerAction === "object") {
        const ha = s.headerAction as Record<string, unknown>;
        const hPath = typeof ha.path === "string" ? normalizeRelativeActionPath(ha.path) : null;
        const label = typeof ha.label === "string" && ha.label.trim() ? ha.label.trim().slice(0, 40) : "Clear";
        if (hPath) {
          headerAction = { label, path: hPath, method: ha.method === "DELETE" ? "DELETE" : "POST" };
        }
      }
      const rawPoll = typeof s.pollIntervalMs === "number" && Number.isFinite(s.pollIntervalMs) ? s.pollIntervalMs : undefined;
      sections.push({
        type: "live-list",
        id,
        title,
        path,
        itemsKey: typeof s.itemsKey === "string" && s.itemsKey.trim() ? s.itemsKey.trim().slice(0, 40) : undefined,
        pollIntervalMs: rawPoll ? Math.min(60000, Math.max(2000, Math.round(rawPoll))) : undefined,
        emptyText: typeof s.emptyText === "string" ? s.emptyText.slice(0, 160) : undefined,
        itemAction,
        headerAction,
      });
    } else if (s.type === "json-panel") {
      const path = typeof s.path === "string" ? normalizeRelativeActionPath(s.path) : null;
      if (!path) continue;
      sections.push({
        type: "json-panel",
        id,
        title,
        path,
        refreshLabel: typeof s.refreshLabel === "string" ? s.refreshLabel.slice(0, 40) : undefined,
      });
    }
  }
  if (sections.length === 0) return undefined;
  return {
    navLabel: typeof obj.navLabel === "string" && obj.navLabel.trim() ? obj.navLabel.trim().slice(0, 40) : undefined,
    navIcon: typeof obj.navIcon === "string" && obj.navIcon.trim() ? obj.navIcon.trim().slice(0, 32) : undefined,
    title: typeof obj.title === "string" && obj.title.trim() ? obj.title.trim().slice(0, 120) : undefined,
    subtitle: typeof obj.subtitle === "string" && obj.subtitle.trim() ? obj.subtitle.trim().slice(0, 240) : undefined,
    sections,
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
    const baseUrl = resolveCompanionApiBase(companionUrl);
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
        if (!id || !name || !isSafePluginId(id)) continue;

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
        const externalService = normalizeExternalService(item.externalService);
        const settingsSchema = normalizeSettingsSchema(item.settingsSchema);
        const actions = normalizePluginActions(item.actions);
        const uiView = normalizeUiView(item.uiView);
        const uiTiers = normalizePluginUiTiers(item.uiTiers);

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
            externalService: externalService ?? existing.externalService,
            settingsSchema: settingsSchema ?? existing.settingsSchema,
            actions: actions ?? existing.actions,
            uiView: uiView ?? existing.uiView,
            uiTiers: uiTiers ?? existing.uiTiers,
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
        externalService: manifest.externalService ?? existing.externalService,
        settingsSchema: manifest.settingsSchema ?? existing.settingsSchema,
        actions: manifest.actions ?? existing.actions,
        uiView: manifest.uiView ?? existing.uiView,
        uiTiers: manifest.uiTiers ?? existing.uiTiers,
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

  getEnabledUiViewPlugins(): GamifyPluginManifest[] {
    return Array.from(this.plugins.values())
      .filter(
        (p) =>
          Boolean(p.uiView && p.uiView.sections.length > 0 && p.externalService?.baseUrl) &&
          this.isPluginEnabled(p.id)
      )
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getEnabledActionsForSlot(
    slot: GamifyPluginActionSlot
  ): Array<{ plugin: GamifyPluginManifest; action: GamifyPluginAction }> {
    const out: Array<{ plugin: GamifyPluginManifest; action: GamifyPluginAction }> = [];
    for (const plugin of this.plugins.values()) {
      if (!plugin.externalService?.baseUrl || !this.isPluginEnabled(plugin.id)) continue;
      for (const action of plugin.actions ?? []) {
        if (action.slot === slot) {
          out.push({ plugin, action });
        }
      }
    }
    return out;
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
  "picard-tagger",
  "sendspin",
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
  externalService?: GamifyPluginExternalService;
  settingsSchema?: GamifyPluginSettingField[];
  actions?: GamifyPluginAction[];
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
  const externalService = normalizeExternalService(obj.externalService);
  if (obj.externalService !== undefined && !externalService) {
    return { ok: false, error: "Invalid 'externalService' block (requires a valid baseUrl)." };
  }
  if (externalService) {
    const urlCheck = validateExternalPluginUrl(externalService.baseUrl);
    if (!urlCheck.valid) {
      return {
        ok: false,
        error: `Invalid externalService.baseUrl: ${urlCheck.reason ?? "blocked URL"}`,
      };
    }
  }
  const settingsSchema = normalizeSettingsSchema(obj.settingsSchema);
  const actions = normalizePluginActions(obj.actions);

  return {
    ok: true,
    input: {
      id,
      name,
      version,
      description,
      author,
      permissions,
      capabilities,
      endpoints,
      externalService,
      settingsSchema,
      actions,
    },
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
    externalService: input.externalService,
    settingsSchema: input.settingsSchema,
    actions: input.actions,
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
          ...(parsed.input.externalService ? { externalService: parsed.input.externalService } : {}),
          ...(parsed.input.settingsSchema ? { settingsSchema: parsed.input.settingsSchema } : {}),
          ...(parsed.input.actions ? { actions: parsed.input.actions } : {}),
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

/* ============================================================================
 * GamifyAPI v2: Extended External Plugin & Sidecar Bridge (Zero Arbitrary JS)
 * ============================================================================ */

export interface ValidateExternalPluginUrlResult {
  valid: boolean;
  normalizedUrl?: string;
  reason?: string;
}

const BLOCKED_METADATA_HOSTS = new Set<string>([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "fd00:ec2::254",
]);

function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isIpv4LinkLocalOrUnspecified(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  // 169.254.0.0/16 (link-local / cloud metadata) or 0.0.0.0/8 (unspecified)
  return (a === 169 && b === 254) || a === 0;
}

function isIpv4LoopbackOrPrivateLan(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  return false;
}

function isLoopbackOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return true;
  }
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") {
    return true;
  }
  const octets = parseIpv4Octets(host);
  if (octets) {
    return isIpv4LoopbackOrPrivateLan(octets);
  }
  // IPv6 ULA fc00::/7 (excluding AWS IMDS fd00:ec2::254 which is blocked earlier)
  if (host.includes(":") && /^f[cd][0-9a-f]{2}:/i.test(host)) {
    return true;
  }
  return false;
}

function isBlockedMetadataOrLinkLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (BLOCKED_METADATA_HOSTS.has(host)) return true;
  if (host === "::" || host === "0:0:0:0:0:0:0:0") return true;

  const octets = parseIpv4Octets(host);
  if (octets && isIpv4LinkLocalOrUnspecified(octets)) {
    return true;
  }

  // IPv6 link-local fe80::/10 (fe80..febf)
  if (host.includes(":") && /^fe[89ab][0-9a-f]:/i.test(host)) {
    return true;
  }

  // IPv4-mapped IPv6 addresses targeting 169.254.0.0/16 or 0.0.0.0/8 (dotted or hex form)
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice("::ffff:".length);
    const mappedOctets = parseIpv4Octets(mapped);
    if (mappedOctets && isIpv4LinkLocalOrUnspecified(mappedOctets)) {
      return true;
    }
    if (/^a9fe:/i.test(mapped) || /^0{1,4}:/i.test(mapped)) {
      return true;
    }
  }

  return false;
}

/**
 * Strictly validates an external plugin service URL:
 * - Allows `https://` for public, loopback, or LAN hosts
 * - Allows `http://` ONLY for loopback or private LAN hosts (localhost, 127.0.0.0/8, ::1, RFC1918, .local)
 * - ALWAYS blocks cloud metadata (`169.254.169.254`, `metadata.google.internal`, `fd00:ec2::254`),
 *   link-local ranges (`169.254.0.0/16`, `fe80::/10`), `file://`, `javascript:`, `data:`,
 *   and credentials embedded in the URL (`user:pass@host`).
 */
export function validateExternalPluginUrl(rawUrl: string): ValidateExternalPluginUrlResult {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return { valid: false, reason: "External service URL is required." };
  }
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: "Invalid URL format." };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      valid: false,
      reason: `Unsupported URL scheme '${parsed.protocol}'. Only http:// (LAN/loopback) and https:// are allowed.`,
    };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: "Embedded credentials in URL are not allowed." };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || isBlockedMetadataOrLinkLocalHost(hostname)) {
    return {
      valid: false,
      reason: "Blocked host: cloud metadata, link-local, and unspecified addresses are forbidden.",
    };
  }

  if (parsed.protocol === "http:" && !isLoopbackOrPrivateHost(hostname)) {
    return {
      valid: false,
      reason: "Public external plugin services must use HTTPS. Plain HTTP is only allowed for localhost or private LAN hosts.",
    };
  }

  const normalizedUrl = parsed.toString().replace(/\/+$/, "");
  return { valid: true, normalizedUrl };
}

function readAllPluginSettingsRaw(): Record<string, GamifyPluginSettingsValues> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(PLUGIN_SETTINGS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, GamifyPluginSettingsValues> = {};
    for (const [pluginId, settingsObj] of Object.entries(parsed as Record<string, unknown>)) {
      if (!pluginId || !settingsObj || typeof settingsObj !== "object" || Array.isArray(settingsObj)) {
        continue;
      }
      const clean: GamifyPluginSettingsValues = {};
      for (const [k, v] of Object.entries(settingsObj as Record<string, unknown>)) {
        if (typeof k === "string" && k.length > 0 && (typeof v === "string" || typeof v === "boolean")) {
          clean[k] = v;
        }
      }
      out[pluginId] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

function writeAllPluginSettingsRaw(all: Record<string, GamifyPluginSettingsValues>): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    localStorage.setItem(PLUGIN_SETTINGS_STORAGE_KEY, JSON.stringify(all));
    return true;
  } catch {
    return false;
  }
}

export function getDefaultPluginSettings(
  schema?: GamifyPluginSettingField[]
): GamifyPluginSettingsValues {
  const defaults: GamifyPluginSettingsValues = {};
  if (!Array.isArray(schema)) return defaults;
  for (const field of schema) {
    if (field.defaultValue !== undefined) {
      defaults[field.key] = field.defaultValue;
    } else if (field.type === "toggle") {
      defaults[field.key] = false;
    } else if (field.type === "select" && field.options && field.options.length > 0) {
      defaults[field.key] = field.options[0];
    } else {
      defaults[field.key] = "";
    }
  }
  return defaults;
}

// In-memory store for `type: "secret"` plugin settings.
// Persisted only when encrypted via WebCrypto AES-256-GCM (`credentialVault.ts`);
// never written in plaintext to `localStorage`.
const pluginSecretSettingsMemory = new Map<string, Record<string, string>>();

function getSecretFieldKeys(
  pluginId: string,
  schema?: GamifyPluginSettingField[]
): Set<string> {
  const effectiveSchema =
    schema ?? gamifyPluginRegistry.listPlugins().find((p) => p.id === pluginId)?.settingsSchema;
  const keys = new Set<string>();
  if (Array.isArray(effectiveSchema)) {
    for (const field of effectiveSchema) {
      if (field.type === "secret" && typeof field.key === "string" && field.key) {
        keys.add(field.key);
      }
    }
  }
  return keys;
}

function persistPluginSecretsAsync(): void {
  if (typeof localStorage === "undefined") return;
  const payload: Record<string, Record<string, string>> = {};
  for (const [pid, fields] of pluginSecretSettingsMemory.entries()) {
    if (Object.keys(fields).length > 0) {
      payload[pid] = { ...fields };
    }
  }
  if (Object.keys(payload).length === 0) {
    try {
      localStorage.removeItem(PLUGIN_SECRETS_STORAGE_KEY);
    } catch {
      // ignore
    }
    return;
  }
  void sealPluginSecrets(payload)
    .then((sealed) => {
      if (!sealed) return;
      try {
        localStorage.setItem(PLUGIN_SECRETS_STORAGE_KEY, sealed);
      } catch {
        // ignore storage quota errors
      }
    })
    .catch(() => {
      // keep session-only in memory if encryption fails
    });
}

export async function hydratePluginSecretSettings(): Promise<void> {
  if (typeof localStorage === "undefined") return;
  try {
    const raw = localStorage.getItem(PLUGIN_SECRETS_STORAGE_KEY);
    if (!raw) return;
    const unsealed = await unsealPluginSecrets(raw);
    if (!unsealed) return;
    for (const [pid, fields] of Object.entries(unsealed)) {
      const existing = pluginSecretSettingsMemory.get(pid) ?? {};
      pluginSecretSettingsMemory.set(pid, { ...fields, ...existing });
    }
  } catch {
    // ignore
  }
}

export function clearPluginSecretSettings(): void {
  pluginSecretSettingsMemory.clear();
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(PLUGIN_SECRETS_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

export function loadPluginSettings(
  pluginId: string,
  schema?: GamifyPluginSettingField[]
): GamifyPluginSettingsValues {
  const cleanId = pluginId.trim();
  const defaults = getDefaultPluginSettings(schema);
  if (!cleanId) return defaults;
  const all = readAllPluginSettingsRaw();
  const saved = { ...(all[cleanId] ?? {}) };
  const secretKeys = getSecretFieldKeys(cleanId, schema);
  const memSecrets = pluginSecretSettingsMemory.get(cleanId);
  if (memSecrets) {
    for (const [k, v] of Object.entries(memSecrets)) {
      saved[k] = v;
    }
  } else if (secretKeys.size > 0) {
    // Migrate any legacy plaintext secrets found in localStorage out to memory/vault
    const migrated: Record<string, string> = {};
    let hadLegacy = false;
    for (const key of secretKeys) {
      if (typeof saved[key] === "string" && saved[key] !== "") {
        migrated[key] = saved[key] as string;
        hadLegacy = true;
      }
    }
    if (hadLegacy) {
      pluginSecretSettingsMemory.set(cleanId, migrated);
      if (all[cleanId]) {
        for (const key of secretKeys) {
          delete all[cleanId][key];
        }
        writeAllPluginSettingsRaw(all);
      }
      persistPluginSecretsAsync();
    }
  }
  return { ...defaults, ...saved };
}

export function savePluginSettings(
  pluginId: string,
  values: GamifyPluginSettingsValues,
  schema?: GamifyPluginSettingField[]
): boolean {
  const cleanId = pluginId.trim();
  if (!cleanId) return false;
  const secretKeys = getSecretFieldKeys(cleanId, schema);
  const publicValues: GamifyPluginSettingsValues = {};
  const secretValues: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    if (typeof k !== "string" || k.length === 0) continue;
    if (typeof v !== "string" && typeof v !== "boolean") continue;
    if (secretKeys.has(k)) {
      if (typeof v === "string" && v.length > 0) {
        secretValues[k] = v;
      }
    } else {
      publicValues[k] = v;
    }
  }
  if (secretKeys.size > 0) {
    if (Object.keys(secretValues).length > 0) {
      pluginSecretSettingsMemory.set(cleanId, secretValues);
    } else {
      pluginSecretSettingsMemory.delete(cleanId);
    }
    persistPluginSecretsAsync();
  }
  const all = readAllPluginSettingsRaw();
  all[cleanId] = publicValues;
  return writeAllPluginSettingsRaw(all);
}

export function resetPluginSettings(
  pluginId: string,
  schema?: GamifyPluginSettingField[]
): GamifyPluginSettingsValues {
  const cleanId = pluginId.trim();
  if (cleanId) {
    const all = readAllPluginSettingsRaw();
    delete all[cleanId];
    writeAllPluginSettingsRaw(all);
    if (pluginSecretSettingsMemory.delete(cleanId)) {
      persistPluginSecretsAsync();
    }
  }
  return getDefaultPluginSettings(schema);
}

export interface GamifyPluginActionContext {
  track?: {
    id?: string;
    title?: string;
    artist?: string;
    album?: string;
    durationSecs?: number;
  };
  album?: {
    id?: string;
    name?: string;
    artist?: string;
  };
  artist?: {
    id?: string;
    name?: string;
  };
}

const TEMPLATE_TOKEN_RE = /\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g;

function resolveAllowedTemplateToken(token: string, context: GamifyPluginActionContext): string {
  switch (token) {
    case "track.id":
      return context.track?.id ?? "";
    case "track.title":
      return context.track?.title ?? "";
    case "track.artist":
      return context.track?.artist ?? "";
    case "track.album":
      return context.track?.album ?? "";
    case "track.durationSecs":
      return context.track?.durationSecs !== undefined ? String(context.track.durationSecs) : "";
    case "album.id":
      return context.album?.id ?? "";
    case "album.name":
      return context.album?.name ?? "";
    case "album.artist":
      return context.album?.artist ?? "";
    case "artist.id":
      return context.artist?.id ?? "";
    case "artist.name":
      return context.artist?.name ?? "";
    default:
      return "";
  }
}

/**
 * Safely interpolates declarative payload templates (`{{track.title}}`, `{{track.artist}}`,
 * `{{album.name}}`, `{{artist.name}}`, etc.) using an explicit allowlist with zero JS eval.
 */
export function interpolatePluginPayload(
  template: Record<string, string> | undefined,
  context: GamifyPluginActionContext = {}
): Record<string, string> {
  if (!template || typeof template !== "object" || Array.isArray(template)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, rawVal] of Object.entries(template)) {
    if (typeof key !== "string" || key.length === 0 || typeof rawVal !== "string") continue;
    result[key] = rawVal.replace(TEMPLATE_TOKEN_RE, (_match, token: string) =>
      resolveAllowedTemplateToken(token, context)
    );
  }
  return result;
}

const FORBIDDEN_EXTERNAL_HEADER_PREFIXES = ["x-emify-", "x-navidrome-", "x-subsonic-", "x-gamify-"];
const FORBIDDEN_EXTERNAL_HEADER_NAMES = new Set<string>([
  "cookie",
  "set-cookie",
  "host",
  "origin",
  "referer",
]);

function isSafeExternalHeaderName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower || !/^[a-z0-9-]+$/.test(lower)) return false;
  if (FORBIDDEN_EXTERNAL_HEADER_NAMES.has(lower)) return false;
  return !FORBIDDEN_EXTERNAL_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function normalizeRelativeActionPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  if (trimmed.includes("://") || trimmed.includes("..")) return null;
  return trimmed;
}

function resolveEffectiveExternalBaseUrl(
  manifest: GamifyPluginManifest,
  settings: GamifyPluginSettingsValues
): string {
  const overrideCandidate =
    (typeof settings.baseUrl === "string" && settings.baseUrl.trim()) ||
    (typeof settings.serviceUrl === "string" && settings.serviceUrl.trim()) ||
    (typeof settings.url === "string" && settings.url.trim()) ||
    "";
  if (overrideCandidate) return overrideCandidate;
  return manifest.externalService?.baseUrl?.trim() ?? "";
}

function resolvePluginSpecificSecret(
  manifest: GamifyPluginManifest,
  settings: GamifyPluginSettingsValues,
  explicitToken?: string
): string | undefined {
  if (typeof explicitToken === "string" && explicitToken.trim().length > 0) {
    return explicitToken.trim();
  }
  const secretField = manifest.settingsSchema?.find((f) => f.type === "secret");
  if (secretField) {
    const val = settings[secretField.key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function createTimeoutSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`External plugin request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

export interface InvokeExternalPluginOptions {
  companionBase?: string;
  companionHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  registry?: GamifyPluginRegistry;
  timeoutMs?: number;
  pluginAuthToken?: string;
}

export interface InvokeExternalPluginResult {
  ok: boolean;
  status?: number;
  data?: unknown;
  error?: string;
  viaCompanion?: boolean;
}

/**
 * Invokes a declarative GamifyAPI v2 external plugin action with:
 * - Strict SSRF/scheme/metadata URL validation
 * - 15s AbortController timeout & `redirect: "error"`
 * - ZERO forwarding of Navidrome or Companion credentials to the external service
 */
export async function invokeExternalPluginAction(
  pluginId: string,
  actionId: string,
  context: GamifyPluginActionContext = {},
  companionOpts?: InvokeExternalPluginOptions
): Promise<InvokeExternalPluginResult> {
  const cleanPluginId = pluginId.trim();
  const cleanActionId = actionId.trim();
  if (!isSafePluginId(cleanPluginId)) {
    return { ok: false, error: "Invalid plugin ID." };
  }

  const registry = companionOpts?.registry ?? gamifyPluginRegistry;
  const manifest = registry.listPlugins().find((p) => p.id === cleanPluginId);
  if (!manifest) {
    return { ok: false, error: `Plugin '${cleanPluginId}' is not registered.` };
  }
  if (!registry.isPluginEnabled(cleanPluginId)) {
    return { ok: false, error: `Plugin '${cleanPluginId}' is currently disabled.` };
  }
  if (!manifest.externalService) {
    return { ok: false, error: `Plugin '${cleanPluginId}' does not declare an externalService.` };
  }

  const action = manifest.actions?.find((a) => a.id === cleanActionId);
  if (!action) {
    return { ok: false, error: `Action '${cleanActionId}' not found on plugin '${cleanPluginId}'.` };
  }

  const safePath = normalizeRelativeActionPath(action.path);
  if (!safePath) {
    return { ok: false, error: `Invalid action path '${action.path}'.` };
  }

  const settings = loadPluginSettings(cleanPluginId, manifest.settingsSchema);
  const rawBaseUrl = resolveEffectiveExternalBaseUrl(manifest, settings);
  const urlCheck = validateExternalPluginUrl(rawBaseUrl);
  if (!urlCheck.valid || !urlCheck.normalizedUrl) {
    return { ok: false, error: urlCheck.reason ?? "External service URL is blocked." };
  }

  const fetchFn = getFetchImpl(companionOpts?.fetchImpl);
  if (!fetchFn) {
    return { ok: false, error: "Fetch API is unavailable in this environment." };
  }

  const payload = interpolatePluginPayload(action.payloadTemplate, context);
  const timeoutMs = companionOpts?.timeoutMs ?? EXTERNAL_PLUGIN_TIMEOUT_MS;
  const { signal, cleanup } = createTimeoutSignal(timeoutMs, companionOpts?.signal);

  const authHeaderName = manifest.externalService.authHeader?.trim();
  const pluginToken = resolvePluginSpecificSecret(
    manifest,
    settings,
    companionOpts?.pluginAuthToken
  );

  try {
    const companionBase = resolveCompanionApiBase(companionOpts?.companionBase);
    if (companionBase) {
      const proxyHeaders: Record<string, string> = {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(companionOpts?.companionHeaders ?? {}),
      };
      const proxyBody: Record<string, unknown> = {
        actionId: action.id,
        method: action.method,
        path: safePath,
        payload,
      };
      if (authHeaderName && isSafeExternalHeaderName(authHeaderName) && pluginToken) {
        proxyBody.pluginAuthHeader = authHeaderName;
        proxyBody.pluginAuthValue = pluginToken;
      }

      const res = await fetchFn(
        `${companionBase}/api/v1/plugins/${encodeURIComponent(cleanPluginId)}/invoke`,
        {
          method: "POST",
          headers: proxyHeaders,
          body: JSON.stringify(proxyBody),
          redirect: "error",
          signal,
        }
      );

      const contentType = res.headers.get("content-type") ?? "";
      const data = contentType.includes("application/json")
        ? await res.json().catch(() => null)
        : await res.text().catch(() => "");

      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          data,
          viaCompanion: true,
          error:
            typeof data === "string" && data.trim()
              ? data.trim()
              : `External plugin invoke failed (HTTP ${res.status})`,
        };
      }

      return { ok: true, status: res.status, data, viaCompanion: true };
    }

    // Direct mode: ZERO Navidrome/Companion headers or ambient cookies are ever sent
    const externalHeaders: Record<string, string> = {
      Accept: "application/json",
    };
    if (action.method === "POST") {
      externalHeaders["Content-Type"] = "application/json";
    }
    if (authHeaderName && isSafeExternalHeaderName(authHeaderName) && pluginToken) {
      externalHeaders[authHeaderName] = pluginToken;
    }

    const targetUrl = `${urlCheck.normalizedUrl}${safePath}`;
    const res = await fetchFn(targetUrl, {
      method: action.method,
      headers: externalHeaders,
      body: action.method === "POST" ? JSON.stringify(payload) : undefined,
      credentials: "omit",
      redirect: "error",
      signal,
    });

    const contentType = res.headers.get("content-type") ?? "";
    const data = contentType.includes("application/json")
      ? await res.json().catch(() => null)
      : await res.text().catch(() => "");

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data,
        viaCompanion: false,
        error:
          typeof data === "string" && data.trim()
            ? data.trim()
            : `External service responded with HTTP ${res.status}`,
      };
    }

    return { ok: true, status: res.status, data, viaCompanion: false };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "External plugin action failed.",
    };
  } finally {
    cleanup();
  }
}

/**
 * Tests connectivity to a plugin's external service health endpoint (`healthPath || "/health"`)
 * with strict URL validation, 15s timeout, `redirect: "error"`, and zero Navidrome/Companion creds.
 */
export async function testExternalPluginConnection(
  manifest: GamifyPluginManifest,
  settingsOverride?: GamifyPluginSettingsValues,
  options?: { fetchImpl?: typeof fetch; signal?: AbortSignal; timeoutMs?: number }
): Promise<{ ok: boolean; status?: number; latencyMs?: number; error?: string }> {
  const settings = settingsOverride ?? loadPluginSettings(manifest.id, manifest.settingsSchema);
  const rawBaseUrl = resolveEffectiveExternalBaseUrl(manifest, settings);
  const urlCheck = validateExternalPluginUrl(rawBaseUrl);
  if (!urlCheck.valid || !urlCheck.normalizedUrl) {
    return { ok: false, error: urlCheck.reason ?? "Invalid external service URL." };
  }

  const rawHealthPath = manifest.externalService?.healthPath?.trim() || "/health";
  const safeHealthPath = normalizeRelativeActionPath(rawHealthPath);
  if (!safeHealthPath) {
    return { ok: false, error: `Invalid healthPath '${rawHealthPath}'.` };
  }

  const fetchFn = getFetchImpl(options?.fetchImpl);
  if (!fetchFn) {
    return { ok: false, error: "Fetch API is unavailable in this environment." };
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  const authHeaderName = manifest.externalService?.authHeader?.trim();
  const pluginToken = resolvePluginSpecificSecret(manifest, settings);
  if (authHeaderName && isSafeExternalHeaderName(authHeaderName) && pluginToken) {
    headers[authHeaderName] = pluginToken;
  }

  const startedAt = Date.now();
  const { signal, cleanup } = createTimeoutSignal(
    options?.timeoutMs ?? EXTERNAL_PLUGIN_TIMEOUT_MS,
    options?.signal
  );

  try {
    const res = await fetchFn(`${urlCheck.normalizedUrl}${safeHealthPath}`, {
      method: "GET",
      headers,
      credentials: "omit",
      redirect: "error",
      signal,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        error: `Health check failed (HTTP ${res.status}).`,
      };
    }
    return { ok: true, status: res.status, latencyMs };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Health check request failed.",
    };
  } finally {
    cleanup();
  }
}

// Rehydrate locally side-loaded desktop plugins on startup
for (const stored of readStoredLocalPlugins()) {
  const m = toLocalRegistryManifest(stored);
  gamifyPluginRegistry.registerPlugin(m);
}
