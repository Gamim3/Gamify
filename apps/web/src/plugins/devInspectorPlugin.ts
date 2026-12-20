import { APP_VERSION } from "../lib/appFlavor";
import { gamifyPluginRegistry, type GamifyPluginRegistry } from "../lib/pluginRegistry";

export const DEV_INSPECTOR_PLUGIN_ID = "dev-inspector";
export const DEV_INSPECTOR_NAV_TAB = "dev-inspector";
export const DEV_DOCS_BASE_URL_STORAGE_KEY = "gamify_dev_docs_base_url_v1";

export function normalizeDevDocsBaseUrl(baseUrl: string): string {
  const trimmed = (baseUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return "";
  }
}

export function loadDevDocsBaseUrl(): string {
  if (typeof localStorage === "undefined") return "";
  try {
    return normalizeDevDocsBaseUrl(localStorage.getItem(DEV_DOCS_BASE_URL_STORAGE_KEY) ?? "");
  } catch {
    return "";
  }
}

export function saveDevDocsBaseUrl(baseUrl: string): string {
  const normalized = normalizeDevDocsBaseUrl(baseUrl);
  if (typeof localStorage !== "undefined") {
    try {
      if (normalized) {
        localStorage.setItem(DEV_DOCS_BASE_URL_STORAGE_KEY, normalized);
      } else {
        localStorage.removeItem(DEV_DOCS_BASE_URL_STORAGE_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }
  return normalized;
}

export function buildDevDocUrl(
  baseUrl: string,
  page: "dev.html" | "roadmap.html" | "wiki.html"
): string {
  const cleanBase = normalizeDevDocsBaseUrl(baseUrl);
  if (!cleanBase) return page;
  return `${cleanBase}/${page}`;
}

/**
 * Built-in Opt-In "Gamify Dev Inspector" plugin.
 * Strictly disabled by default (`defaultEnabled: false`): regular users never see it
 * unless explicitly toggled ON in Settings -> Plugins & Extensions.
 */
export function registerDevInspectorPlugin(
  registry: GamifyPluginRegistry = gamifyPluginRegistry
): boolean {
  return registry.registerPlugin({
    id: DEV_INSPECTOR_PLUGIN_ID,
    name: "Gamify Dev Inspector",
    version: APP_VERSION,
    author: "Gamify",
    description:
      "Live Auto-Queue pipeline stepper, per-track score breakdown, runtime audio/Multi-Room telemetry, and developer docs quick-links",
    defaultEnabled: false,
    builtin: true,
    source: "builtin",
    permissions: ["ui-slots"],
    navTabId: DEV_INSPECTOR_NAV_TAB,
    iconName: "Terminal",
    onActivate(api) {
      api.registerUiSlot({
        id: "dev-inspector-nav",
        slot: "sidebar-nav",
        label: "Dev Inspector",
        order: 95,
        navTabId: DEV_INSPECTOR_NAV_TAB,
        iconName: "Terminal",
        description:
          "Inspect live Auto-Queue scoring, metadata skip-steering, frozen Next-3 buffer, and runtime telemetry",
        badge: "Dev",
      });
    },
  });
}
