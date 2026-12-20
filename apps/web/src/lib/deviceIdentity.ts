import type { DevicePlatform } from "../types/music";
import { IS_GAMIFY_LITE } from "./appFlavor";
import { getNativeBridge } from "./nativeBridge";

const CUSTOM_DEVICE_NAME_KEY = "gamify_custom_device_name";
const INDEPENDENT_MODE_KEY = "gamify_connect_independent_mode";

function parseBrowserName(ua: string): string {
  if (/Edg\//i.test(ua)) return "Edge";
  if (/Firefox\//i.test(ua)) return "Firefox";
  if (/OPR\/|Opera/i.test(ua)) return "Opera";
  if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) return "Chrome";
  if (/Safari\//i.test(ua) && !/Chrome|Chromium/i.test(ua)) return "Safari";
  return "Browser";
}

function parseMobileModel(ua: string): string {
  // Common Android UA format: "Android 14; Pixel 9 Build/..." or "Android 14; SM-S918B)"
  const match = /Android[^;]*;\s*([^;)]+?)(?:\s+Build\/|[)])/i.exec(ua);
  if (match && match[1]) {
    const model = match[1].trim();
    if (model && model.toLowerCase() !== "k" && model.toLowerCase() !== "wv") {
      return model;
    }
  }
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  return "Android";
}

export function detectDevicePlatform(): DevicePlatform {
  const bridge = getNativeBridge();
  if (bridge.platform === "tauri_mobile") return "Android";
  if (bridge.platform === "electron" || bridge.platform === "tauri_desktop") {
    const osPlat = bridge.deviceInfo?.osPlatform?.toLowerCase() || "";
    const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
    if (osPlat === "win32" || /Windows/i.test(ua)) return "Windows";
    return "Linux";
  }
  return "Web";
}

export function computeDefaultDeviceName(hostnameOverride?: string): string {
  const bridge = getNativeBridge();
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  const host = (hostnameOverride ?? bridge.deviceInfo?.hostname ?? "")
    .trim()
    .replace(/\.local$/i, "");

  if (bridge.platform === "tauri_mobile") {
    return `Mobile · ${parseMobileModel(ua)}`;
  }

  if (bridge.platform === "tauri_desktop") {
    const prefix = IS_GAMIFY_LITE ? "Gamify Lite" : "Desktop";
    return host ? `${prefix} · ${host}` : prefix;
  }

  if (bridge.platform === "electron") {
    return host ? `Desktop · ${host}` : "Desktop";
  }

  const isMobileBrowser = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  const browser = parseBrowserName(ua);
  if (isMobileBrowser) {
    return `Mobile Web · ${parseMobileModel(ua)}`;
  }
  return `Web · ${browser}`;
}

export function getCustomDeviceName(): string {
  if (typeof window === "undefined") return "";
  try {
    return (window.localStorage.getItem(CUSTOM_DEVICE_NAME_KEY) || "").trim();
  } catch {
    return "";
  }
}

export function saveCustomDeviceName(name: string): string {
  const cleaned = name.trim().slice(0, 48);
  if (typeof window !== "undefined") {
    try {
      if (cleaned) {
        window.localStorage.setItem(CUSTOM_DEVICE_NAME_KEY, cleaned);
      } else {
        window.localStorage.removeItem(CUSTOM_DEVICE_NAME_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }
  return cleaned;
}

export function resolveLocalDeviceName(hostnameOverride?: string): string {
  const custom = getCustomDeviceName();
  if (custom) return custom;
  return computeDefaultDeviceName(hostnameOverride);
}

export function getConnectIndependentMode(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(INDEPENDENT_MODE_KEY) === "true";
  } catch {
    return false;
  }
}

export function saveConnectIndependentMode(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(INDEPENDENT_MODE_KEY, enabled ? "true" : "false");
  } catch {
    // ignore storage errors
  }
}
