export interface MaterialYouTokens {
  supported: boolean;
  primary?: string;
  primaryContainer?: string;
  secondary?: string;
  surface?: string;
  surfaceContainer?: string;
  onSurface?: string;
  outline?: string;
}

export type ParsedGamifyDeepLink =
  | { type: "now-playing" }
  | { type: "search" }
  | { type: "favorites" }
  | { type: "queue" }
  | { type: "offline" }
  | { type: "album"; id: string }
  | { type: "artist"; id: string }
  | { type: "playlist"; id: string }
  | { type: "ingest"; url: string };

interface AndroidSystemNativeInterface {
  consumePendingDeepLink?: () => string;
  getMaterialYouTokens?: () => string;
  shareContent?: (title: string, text: string, url: string) => void;
  enterPipMode?: () => boolean;
  setPipAutoEnter?: (enabled: boolean) => void;
  setSystemBarAppearance?: (isDark: boolean) => void;
}

declare global {
  interface Window {
    GamifyAndroidSystem?: AndroidSystemNativeInterface;
    __GAMIFY_PENDING_DEEP_LINK__?: string;
    __GAMIFY_PENDING_INGEST_URL__?: string;
    __GAMIFY_PENDING_OFFLINE_FILTER__?: boolean;
    __GAMIFY_HANDLE_BACK__?: () => boolean;
  }
}

const MATERIAL_YOU_PREF_KEY = "gamify.android.materialYouEnabled";

export function isAndroidSystemBridgeAvailable(): boolean {
  return typeof window !== "undefined" && Boolean(window.GamifyAndroidSystem);
}

export function parseGamifyDeepLink(raw: string | null | undefined): ParsedGamifyDeepLink | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^gamify:\/\//i.test(trimmed)) return null;

  const withoutScheme = trimmed.slice("gamify://".length).replace(/^\/+/, "");
  const [pathPart, queryPart = ""] = withoutScheme.split("?");
  const segments = pathPart.split("/").filter(Boolean);
  const head = (segments[0] ?? "").toLowerCase();

  switch (head) {
    case "":
    case "now-playing":
      return { type: "now-playing" };
    case "search":
      return { type: "search" };
    case "favorites":
      return { type: "favorites" };
    case "queue":
      return { type: "queue" };
    case "offline":
      return { type: "offline" };
    case "album": {
      const id = segments[1] ? decodeURIComponent(segments[1]) : "";
      return id ? { type: "album", id } : null;
    }
    case "artist": {
      const id = segments[1] ? decodeURIComponent(segments[1]) : "";
      return id ? { type: "artist", id } : null;
    }
    case "playlist": {
      const id = segments[1] ? decodeURIComponent(segments[1]) : "";
      return id ? { type: "playlist", id } : null;
    }
    case "ingest": {
      const params = new URLSearchParams(queryPart);
      const url = params.get("url")?.trim() ?? "";
      return url ? { type: "ingest", url } : null;
    }
    default:
      return null;
  }
}

export function consumePendingAndroidDeepLink(): ParsedGamifyDeepLink | null {
  if (typeof window === "undefined") return null;
  const fromNative = window.GamifyAndroidSystem?.consumePendingDeepLink?.() ?? "";
  const fromWindow = window.__GAMIFY_PENDING_DEEP_LINK__ ?? "";
  window.__GAMIFY_PENDING_DEEP_LINK__ = undefined;
  return parseGamifyDeepLink(fromNative || fromWindow);
}

export function subscribeAndroidDeepLinks(
  handler: (link: ParsedGamifyDeepLink) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const pending = consumePendingAndroidDeepLink();
  if (pending) {
    handler(pending);
  }
  const onEvent = (e: Event) => {
    const custom = e as CustomEvent<{ route?: string }>;
    const parsed = parseGamifyDeepLink(custom.detail?.route);
    if (parsed) {
      window.__GAMIFY_PENDING_DEEP_LINK__ = undefined;
      handler(parsed);
    }
  };
  window.addEventListener("gamify:deeplink", onEvent);
  return () => window.removeEventListener("gamify:deeplink", onEvent);
}

export function getAndroidMaterialYouTokens(): MaterialYouTokens {
  if (typeof window === "undefined" || !window.GamifyAndroidSystem?.getMaterialYouTokens) {
    return { supported: false };
  }
  try {
    const raw = window.GamifyAndroidSystem.getMaterialYouTokens();
    const parsed = JSON.parse(raw) as MaterialYouTokens;
    return parsed?.supported ? parsed : { supported: false };
  } catch {
    return { supported: false };
  }
}

export function isMaterialYouThemeEnabled(): boolean {
  try {
    return localStorage.getItem(MATERIAL_YOU_PREF_KEY) === "true";
  } catch {
    return false;
  }
}

export function applyMaterialYouTheme(enabled: boolean): boolean {
  if (typeof document === "undefined") return false;
  try {
    localStorage.setItem(MATERIAL_YOU_PREF_KEY, enabled ? "true" : "false");
  } catch {
    // ignore storage errors
  }

  const root = document.documentElement;
  if (!enabled) {
    root.removeAttribute("data-gamify-material-you");
    for (const prop of [
      "--gamify-mu-primary",
      "--gamify-mu-primary-container",
      "--gamify-mu-secondary",
      "--gamify-mu-surface",
      "--gamify-mu-surface-container",
      "--gamify-mu-on-surface",
      "--gamify-mu-outline",
    ]) {
      root.style.removeProperty(prop);
    }
    return false;
  }

  const tokens = getAndroidMaterialYouTokens();
  if (!tokens.supported) {
    root.removeAttribute("data-gamify-material-you");
    return false;
  }

  root.setAttribute("data-gamify-material-you", "true");
  if (tokens.primary) root.style.setProperty("--gamify-mu-primary", tokens.primary);
  if (tokens.primaryContainer) {
    root.style.setProperty("--gamify-mu-primary-container", tokens.primaryContainer);
  }
  if (tokens.secondary) root.style.setProperty("--gamify-mu-secondary", tokens.secondary);
  if (tokens.surface) root.style.setProperty("--gamify-mu-surface", tokens.surface);
  if (tokens.surfaceContainer) {
    root.style.setProperty("--gamify-mu-surface-container", tokens.surfaceContainer);
  }
  if (tokens.onSurface) root.style.setProperty("--gamify-mu-on-surface", tokens.onSurface);
  if (tokens.outline) root.style.setProperty("--gamify-mu-outline", tokens.outline);
  return true;
}

export async function shareNativeContent(payload: {
  title?: string;
  text?: string;
  url?: string;
}): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if (window.GamifyAndroidSystem?.shareContent) {
    window.GamifyAndroidSystem.shareContent(
      payload.title ?? "",
      payload.text ?? "",
      payload.url ?? ""
    );
    return true;
  }
  if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
    try {
      await navigator.share(payload);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function enterAndroidPip(): boolean {
  return window.GamifyAndroidSystem?.enterPipMode?.() ?? false;
}

export function setAndroidPipAutoEnter(enabled: boolean): void {
  window.GamifyAndroidSystem?.setPipAutoEnter?.(enabled);
}

export function setAndroidSystemBarAppearance(isDark: boolean): void {
  window.GamifyAndroidSystem?.setSystemBarAppearance?.(isDark);
}

export function subscribeAndroidPip(handler: (active: boolean) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onPip = (e: Event) => {
    const custom = e as CustomEvent<{ active?: boolean }>;
    handler(Boolean(custom.detail?.active));
  };
  window.addEventListener("gamify:pip", onPip);
  return () => window.removeEventListener("gamify:pip", onPip);
}

export function registerAndroidBackHandler(handler: () => boolean): () => void {
  if (typeof window === "undefined") return () => {};
  window.__GAMIFY_HANDLE_BACK__ = handler;
  return () => {
    if (window.__GAMIFY_HANDLE_BACK__ === handler) {
      window.__GAMIFY_HANDLE_BACK__ = undefined;
    }
  };
}
