import { useSyncExternalStore } from "react";
import { getNativeBridge } from "./nativeBridge";

const MEMORY_SAVER_KEY = "gamify_memory_saver_v1";

export type MemorySaverMode = "off" | "normal" | "heavy";

export interface MemorySaverSnapshot {
  /** 3-stage memory saver: off | normal (pauses when hidden/minimized) | heavy (smoothly falls back to default & pauses when clicked off) */
  mode: MemorySaverMode;
  /** Convenience boolean: true when mode !== "off" */
  enabled: boolean;
  /** True when the document is hidden (tab switched / minimized / mobile backgrounded) */
  hidden: boolean;
  /** True when the native desktop window explicitly reported minimized or hidden-to-tray (Wayland-safe) */
  minimizedHidden: boolean;
  /** True when the browser/desktop window does not have focus (clicked off to another app) */
  unfocused: boolean;
  /** True when prefers-reduced-motion: reduce is active */
  reducedMotion: boolean;
  /** True when heavy visual effects (WebGL, canvas rAF, CSS loops, bg video) should pause */
  shouldPauseEffects: boolean;
  /** True in Heavy mode when unfocused/hidden: smoothly crossfade background to lightweight Default */
  shouldFallbackToDefault: boolean;
}

const listeners = new Set<() => void>();
let initialized = false;
let modePref: MemorySaverMode = "normal";
let nativeMinimizedHidden = false;
let nativeBlurred = false;
let unsubNativeVisibility: (() => void) | null = null;
let cachedSnapshot: MemorySaverSnapshot | null = null;

function readModePref(): MemorySaverMode {
  if (typeof localStorage === "undefined") return "normal";
  try {
    const raw = localStorage.getItem(MEMORY_SAVER_KEY);
    if (raw === "off" || raw === "false") return "off";
    if (raw === "heavy") return "heavy";
    if (raw === "normal" || raw === "true") return "normal";
  } catch {
    // ignore
  }
  return "normal";
}

function readReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function computeSnapshot(): MemorySaverSnapshot {
  const docHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
  const minimizedHidden = nativeMinimizedHidden;
  const hidden = docHidden || minimizedHidden;
  const unfocused =
    nativeBlurred ||
    (typeof document !== "undefined" && typeof document.hasFocus === "function"
      ? !document.hasFocus()
      : false);
  const reducedMotion = readReducedMotion();

  const shouldFallbackToDefault = modePref === "heavy" && (hidden || unfocused);
  const shouldPauseEffects =
    reducedMotion ||
    (modePref === "normal" && hidden) ||
    (modePref === "heavy" && (hidden || unfocused));

  return {
    mode: modePref,
    enabled: modePref !== "off",
    hidden,
    minimizedHidden,
    unfocused,
    reducedMotion,
    shouldPauseEffects,
    shouldFallbackToDefault,
  };
}

function syncDomPauseFlag(snap: MemorySaverSnapshot): void {
  if (typeof document === "undefined") return;
  if (snap.shouldPauseEffects) {
    document.documentElement.dataset.effectsPaused = "true";
  } else {
    delete document.documentElement.dataset.effectsPaused;
  }
}

function refreshSnapshot(): void {
  const next = computeSnapshot();
  if (
    cachedSnapshot &&
    cachedSnapshot.mode === next.mode &&
    cachedSnapshot.hidden === next.hidden &&
    cachedSnapshot.minimizedHidden === next.minimizedHidden &&
    cachedSnapshot.unfocused === next.unfocused &&
    cachedSnapshot.reducedMotion === next.reducedMotion &&
    cachedSnapshot.shouldPauseEffects === next.shouldPauseEffects &&
    cachedSnapshot.shouldFallbackToDefault === next.shouldFallbackToDefault
  ) {
    return;
  }
  cachedSnapshot = next;
  syncDomPauseFlag(next);
  listeners.forEach((fn) => fn());
}

function bindNativeWindowVisibility(): void {
  unsubNativeVisibility?.();
  unsubNativeVisibility = null;
  try {
    const desktop = getNativeBridge().desktop;
    if (desktop?.onWindowVisibility) {
      unsubNativeVisibility = desktop.onWindowVisibility((payload) => {
        const state = payload?.state;
        let nextHidden = nativeMinimizedHidden;
        let nextBlurred = nativeBlurred;
        if (state === "minimized" || state === "hidden") {
          nextHidden = true;
          nextBlurred = false;
        } else if (state === "blurred") {
          nextHidden = false;
          nextBlurred = true;
        } else if (state === "visible") {
          nextHidden = false;
          nextBlurred = false;
        }
        if (nativeMinimizedHidden !== nextHidden || nativeBlurred !== nextBlurred) {
          nativeMinimizedHidden = nextHidden;
          nativeBlurred = nextBlurred;
          refreshSnapshot();
        }
      });
    }
  } catch {
    // ignore
  }
}

function ensureInitialized(): void {
  if (initialized) return;
  initialized = true;
  modePref = readModePref();
  cachedSnapshot = computeSnapshot();
  syncDomPauseFlag(cachedSnapshot);

  if (typeof window !== "undefined") {
    window.addEventListener("blur", refreshSnapshot);
    window.addEventListener("focus", refreshSnapshot);
    window.addEventListener("pageshow", refreshSnapshot);
    window.addEventListener("pagehide", refreshSnapshot);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", refreshSnapshot);
  }
  bindNativeWindowVisibility();
}

export function resetMemorySaverForTests(): void {
  unsubNativeVisibility?.();
  unsubNativeVisibility = null;
  nativeMinimizedHidden = false;
  nativeBlurred = false;
  initialized = false;
  cachedSnapshot = null;
}

export function getMemorySaverSnapshot(): MemorySaverSnapshot {
  ensureInitialized();
  return cachedSnapshot!;
}

export function getMemorySaverMode(): MemorySaverMode {
  ensureInitialized();
  return modePref;
}

export function isMemorySaverEnabled(): boolean {
  ensureInitialized();
  return modePref !== "off";
}

export function setMemorySaverMode(mode: MemorySaverMode): MemorySaverSnapshot {
  ensureInitialized();
  modePref = mode === "off" || mode === "heavy" ? mode : "normal";
  try {
    localStorage.setItem(MEMORY_SAVER_KEY, modePref);
  } catch {
    // ignore
  }
  refreshSnapshot();
  return cachedSnapshot!;
}

export function setMemorySaverEnabled(enabled: boolean): MemorySaverSnapshot {
  return setMemorySaverMode(enabled ? "normal" : "off");
}

export function subscribeMemorySaver(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useMemorySaver(): MemorySaverSnapshot {
  return useSyncExternalStore(
    subscribeMemorySaver,
    getMemorySaverSnapshot,
    getMemorySaverSnapshot
  );
}
