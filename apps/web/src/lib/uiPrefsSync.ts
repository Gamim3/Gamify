import { useSyncExternalStore } from "react";
import { companionAuthHeaders } from "../store/clientContext";
import type { ServerConfig } from "../types/music";
import { getFeatureConfig, setSidebarNavOrder } from "./featurePacks";
import { getMemorySaverMode, setMemorySaverMode, type MemorySaverMode } from "./memorySaver";
import {
  loadAccentColor,
  loadBackdropPrefs,
  loadCustomAccent,
  loadCustomTheme,
  loadFullscreenBackdropPrefs,
  loadThemeMode,
  setAccentColor,
  setBackdropPrefs,
  setCustomAccent,
  setCustomTheme,
  setFullscreenBackdropPrefs,
  setThemeMode,
  type BackdropPrefs,
  type CustomAccentConfig,
  type CustomThemeConfig,
  type FullscreenBackdropPrefs,
  type GamifyAccentColor,
  type GamifyThemeMode,
} from "./themeManager";

export type UiDeviceClass = "desktop" | "mobile";

export interface SyncedThemeBundle {
  themeMode: GamifyThemeMode;
  accentColor: GamifyAccentColor;
  customTheme: CustomThemeConfig;
  customAccent: CustomAccentConfig;
  backdropPrefs: BackdropPrefs;
  fullscreenBackdropPrefs: FullscreenBackdropPrefs;
  memorySaverMode: MemorySaverMode;
  updatedAt: number;
}

export interface SyncedSidebarOrder {
  libraryOrder: string[];
  moreOrder: string[];
  updatedAt: number;
}

export interface UiLayoutPrefs {
  /** Sort modes synced account-wide across all devices (tracks, favorites, albums, artists, playlists). */
  sort: Record<string, string>;
  /** View modes (list / grid / cd / folder) synced separately for Desktop. */
  desktopViews: Record<string, string>;
  /** View modes (list / grid / cd / folder) synced separately for Phone / Mobile. */
  mobileViews: Record<string, string>;
  /** Per-user synced theme bundle (stored server-side per Navidrome user account). */
  themeSync?: SyncedThemeBundle | null;
  /** Per-user sidebar ordering for Library & More sections. */
  sidebarOrder?: SyncedSidebarOrder | null;
  updatedAt: number;
}

const STORAGE_KEY = "gamify_ui_layout_prefs_v1";
const THEME_SYNC_ENABLED_KEY = "gamify_theme_sync_enabled_v1";

export function isThemeSyncEnabled(): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    return localStorage.getItem(THEME_SYNC_ENABLED_KEY) === "true";
  } catch {
    return false;
  }
}

export function setThemeSyncEnabled(enabled: boolean): void {
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(THEME_SYNC_ENABLED_KEY, enabled ? "true" : "false");
    } catch {
      // ignore
    }
  }
}

export function captureLocalThemeBundle(): SyncedThemeBundle {
  return {
    themeMode: loadThemeMode(),
    accentColor: loadAccentColor(),
    customTheme: loadCustomTheme(),
    customAccent: loadCustomAccent(),
    backdropPrefs: loadBackdropPrefs(),
    fullscreenBackdropPrefs: loadFullscreenBackdropPrefs(),
    memorySaverMode: getMemorySaverMode(),
    updatedAt: Date.now(),
  };
}

export function applySyncedThemeBundle(bundle: Partial<SyncedThemeBundle>): void {
  if (!bundle || typeof bundle !== "object") return;
  if (bundle.customTheme) setCustomTheme(bundle.customTheme);
  if (bundle.customAccent) setCustomAccent(bundle.customAccent);
  if (bundle.themeMode) setThemeMode(bundle.themeMode);
  if (bundle.accentColor) setAccentColor(bundle.accentColor);
  if (bundle.backdropPrefs) setBackdropPrefs(bundle.backdropPrefs);
  if (bundle.fullscreenBackdropPrefs) setFullscreenBackdropPrefs(bundle.fullscreenBackdropPrefs);
  if (bundle.memorySaverMode) setMemorySaverMode(bundle.memorySaverMode);
}

export function detectUiDeviceClass(): UiDeviceClass {
  if (typeof window === "undefined") return "desktop";
  if (window.innerWidth < 768) return "mobile";
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches &&
    window.innerWidth < 1024
  ) {
    return "mobile";
  }
  return "desktop";
}

function loadLocalPrefs(): UiLayoutPrefs {
  if (typeof localStorage === "undefined") {
    return { sort: {}, desktopViews: {}, mobileViews: {}, updatedAt: 0 };
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { sort: {}, desktopViews: {}, mobileViews: {}, updatedAt: 0 };
    const parsed = JSON.parse(raw) as Partial<UiLayoutPrefs>;
    return {
      sort: parsed.sort && typeof parsed.sort === "object" ? { ...parsed.sort } : {},
      desktopViews:
        parsed.desktopViews && typeof parsed.desktopViews === "object"
          ? { ...parsed.desktopViews }
          : {},
      mobileViews:
        parsed.mobileViews && typeof parsed.mobileViews === "object"
          ? { ...parsed.mobileViews }
          : {},
      themeSync: parsed.themeSync ?? null,
      sidebarOrder: parsed.sidebarOrder ?? null,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return { sort: {}, desktopViews: {}, mobileViews: {}, updatedAt: 0 };
  }
}

let state: UiLayoutPrefs = loadLocalPrefs();
const listeners = new Set<() => void>();
let activeServerConfig: ServerConfig | null = null;
let pushTimer: ReturnType<typeof setTimeout> | null = null;

function resolveCompanionBase(config: ServerConfig): string {
  const raw = (config.companionUrl ?? "").trim().replace(/\/+$/, "");
  if (raw === "same-origin" && typeof window !== "undefined") {
    return window.location.origin;
  }
  return raw;
}

function persistAndEmit(next: UiLayoutPrefs) {
  state = next;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore quota errors
    }
  }
  for (const l of listeners) l();
}

function scheduleServerPush() {
  if (!activeServerConfig || activeServerConfig.demoMode) return;
  const base = resolveCompanionBase(activeServerConfig);
  if (!base) return;
  if (pushTimer) clearTimeout(pushTimer);
  const cfg = activeServerConfig;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void fetch(`${base}/api/v1/preferences/ui-layout`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        ...companionAuthHeaders(cfg),
      },
      body: JSON.stringify(state),
    }).catch(() => {
      // non-fatal offline fallback
    });
  }, 450);
}

export function subscribeUiLayoutPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getUiLayoutPrefs(): UiLayoutPrefs {
  return state;
}

export function useUiLayoutPrefs(): UiLayoutPrefs {
  return useSyncExternalStore(subscribeUiLayoutPrefs, getUiLayoutPrefs, getUiLayoutPrefs);
}

export function getSyncedSort<T extends string>(viewKey: string, fallback: T): T {
  const v = state.sort[viewKey];
  return (v as T) || fallback;
}

export function setSyncedSort(viewKey: string, sortValue: string): void {
  if (state.sort[viewKey] === sortValue) return;
  persistAndEmit({
    ...state,
    sort: { ...state.sort, [viewKey]: sortValue },
    updatedAt: Date.now(),
  });
  scheduleServerPush();
}

export function getSyncedViewMode<T extends string>(
  viewKey: string,
  fallback: T,
  deviceClass: UiDeviceClass = detectUiDeviceClass()
): T {
  const bucket = deviceClass === "mobile" ? state.mobileViews : state.desktopViews;
  const v = bucket[viewKey];
  return (v as T) || fallback;
}

export function setSyncedViewMode(
  viewKey: string,
  viewValue: string,
  deviceClass: UiDeviceClass = detectUiDeviceClass()
): void {
  const bucket = deviceClass === "mobile" ? state.mobileViews : state.desktopViews;
  if (bucket[viewKey] === viewValue) return;
  const next: UiLayoutPrefs =
    deviceClass === "mobile"
      ? {
          ...state,
          mobileViews: { ...state.mobileViews, [viewKey]: viewValue },
          updatedAt: Date.now(),
        }
      : {
          ...state,
          desktopViews: { ...state.desktopViews, [viewKey]: viewValue },
          updatedAt: Date.now(),
        };
  persistAndEmit(next);
  scheduleServerPush();
}

export function pushSidebarOrderToServer(libraryOrder: string[], moreOrder: string[]): void {
  persistAndEmit({
    ...state,
    sidebarOrder: {
      libraryOrder: [...libraryOrder],
      moreOrder: [...moreOrder],
      updatedAt: Date.now(),
    },
    updatedAt: Date.now(),
  });
  scheduleServerPush();
}

/**
 * Push the current user's theme, accent, custom colors, background & fullscreen settings
 * to the per-user Companion server store.
 */
export async function pushThemeBundleToServer(
  config: ServerConfig
): Promise<{ ok: boolean; error?: string }> {
  activeServerConfig = config;
  if (config.demoMode) return { ok: false, error: "Demo mode cannot sync to server" };
  const base = resolveCompanionBase(config);
  if (!base) return { ok: false, error: "Companion server URL is not configured" };

  const bundle = captureLocalThemeBundle();
  const next: UiLayoutPrefs = {
    ...state,
    themeSync: bundle,
    updatedAt: Date.now(),
  };
  persistAndEmit(next);

  try {
    const res = await fetch(`${base}/api/v1/preferences/ui-layout`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        ...companionAuthHeaders(config),
      },
      body: JSON.stringify(next),
    });
    if (!res.ok) {
      return { ok: false, error: `Server returned HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Network error" };
  }
}

/**
 * Pull the per-user synced theme from the server and apply it immediately on this device.
 */
export async function pullThemeBundleFromServer(
  config: ServerConfig
): Promise<{ ok: boolean; applied: boolean; error?: string }> {
  activeServerConfig = config;
  if (config.demoMode) return { ok: false, applied: false, error: "Demo mode" };
  const base = resolveCompanionBase(config);
  if (!base) return { ok: false, applied: false, error: "Companion server URL is not configured" };
  try {
    const res = await fetch(`${base}/api/v1/preferences/ui-layout`, {
      headers: companionAuthHeaders(config),
    });
    if (!res.ok) return { ok: false, applied: false, error: `HTTP ${res.status}` };
    const remote = (await res.json()) as Partial<UiLayoutPrefs>;
    if (remote.themeSync && typeof remote.themeSync === "object") {
      applySyncedThemeBundle(remote.themeSync);
      persistAndEmit({
        ...state,
        themeSync: remote.themeSync,
        updatedAt: Math.max(state.updatedAt, remote.updatedAt ?? 0),
      });
      return { ok: true, applied: true };
    }
    return { ok: true, applied: false };
  } catch (err) {
    return { ok: false, applied: false, error: err instanceof Error ? err.message : "Network error" };
  }
}

export async function syncUiLayoutPrefsWithServer(config: ServerConfig): Promise<void> {
  activeServerConfig = config;
  if (config.demoMode) return;
  const base = resolveCompanionBase(config);
  if (!base) return;
  try {
    const res = await fetch(`${base}/api/v1/preferences/ui-layout`, {
      headers: companionAuthHeaders(config),
    });
    if (!res.ok) return;
    const remote = (await res.json()) as Partial<UiLayoutPrefs>;
    const remoteTs = typeof remote.updatedAt === "number" ? remote.updatedAt : 0;
    const merged: UiLayoutPrefs = {
      sort:
        remoteTs >= state.updatedAt
          ? { ...state.sort, ...(remote.sort ?? {}) }
          : { ...(remote.sort ?? {}), ...state.sort },
      desktopViews:
        remoteTs >= state.updatedAt
          ? { ...state.desktopViews, ...(remote.desktopViews ?? {}) }
          : { ...(remote.desktopViews ?? {}), ...state.desktopViews },
      mobileViews:
        remoteTs >= state.updatedAt
          ? { ...state.mobileViews, ...(remote.mobileViews ?? {}) }
          : { ...(remote.mobileViews ?? {}), ...state.mobileViews },
      themeSync:
        remote.themeSync &&
        (!state.themeSync || (remote.themeSync.updatedAt ?? 0) >= (state.themeSync.updatedAt ?? 0))
          ? remote.themeSync
          : state.themeSync ?? null,
      sidebarOrder:
        remote.sidebarOrder &&
        (!state.sidebarOrder ||
          (remote.sidebarOrder.updatedAt ?? 0) >= (state.sidebarOrder.updatedAt ?? 0))
          ? remote.sidebarOrder
          : state.sidebarOrder ?? null,
      updatedAt: Math.max(state.updatedAt, remoteTs),
    };
    persistAndEmit(merged);

    // Apply per-user synced sidebar order if present
    if (merged.sidebarOrder) {
      const localFc = getFeatureConfig();
      if (
        merged.sidebarOrder.libraryOrder?.length &&
        JSON.stringify(localFc.libraryNavOrder) !== JSON.stringify(merged.sidebarOrder.libraryOrder)
      ) {
        setSidebarNavOrder("library", merged.sidebarOrder.libraryOrder);
      }
      if (
        merged.sidebarOrder.moreOrder?.length &&
        JSON.stringify(localFc.moreNavOrder) !== JSON.stringify(merged.sidebarOrder.moreOrder)
      ) {
        setSidebarNavOrder("more", merged.sidebarOrder.moreOrder);
      }
    }

    // Apply per-user synced theme automatically when Sync Theme Across Devices is enabled
    if (isThemeSyncEnabled() && merged.themeSync) {
      applySyncedThemeBundle(merged.themeSync);
    }
  } catch {
    // non-fatal offline fallback
  }
}
