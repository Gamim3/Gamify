import { companionAuthHeaders } from "../store/clientContext";
import type { ServerConfig } from "../types/music";
import { APP_DISPLAY_NAME, APP_FLAVOR, APP_VERSION } from "./appFlavor";

export interface ReleaseAssetInfo {
  filename: string;
  platform: string;
  sizeBytes: number;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseName?: string;
  publishedAt?: string;
  source: "companion" | "github_proxy" | "none";
  assets: ReleaseAssetInfo[];
  recommendedAsset: ReleaseAssetInfo | null;
  error?: string;
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function resolveCompanionBase(serverConfig?: Pick<ServerConfig, "companionUrl">): string {
  const raw = (serverConfig?.companionUrl || "").trim();
  if (!raw) return "";
  if (raw === "same-origin") {
    return typeof window !== "undefined" ? window.location.origin.replace(/\/+$/, "") : "";
  }
  return raw.replace(/\/+$/, "");
}

export function pickRecommendedAsset(assets: ReleaseAssetInfo[]): ReleaseAssetInfo | null {
  if (assets.length === 0) return null;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  const isAndroid = /Android/i.test(ua);
  const isWindows = /Windows/i.test(ua);
  const isMac = /Macintosh|Mac OS X/i.test(ua);

  const findBy = (platforms: string[]) => {
    for (const p of platforms) {
      const hit = assets.find((a) => a.platform === p);
      if (hit) return hit;
    }
    return null;
  };

  if (isAndroid) return findBy(["android"]);
  if (isWindows) return findBy(["windows"]);
  if (isMac) return findBy(["macos"]);
  if (APP_FLAVOR === "lite") {
    return findBy(["linux_lite_appimage", "linux_lite_deb", "flatpak", "linux_deb"]);
  }
  return findBy(["flatpak", "linux_deb", "linux_arch", "linux_appimage"]);
}

/**
 * Checks for a newer Gamify release via the authenticated Gamify Connect server
 * (`GET /api/v1/updates/latest`, strictly behind Navidrome login).
 */
export async function checkForAppUpdate(
  serverConfig?: Pick<ServerConfig, "companionUrl" | "username" | "password">
): Promise<UpdateCheckResult> {
  const base = resolveCompanionBase(serverConfig);
  if (!base) {
    return {
      currentVersion: `${APP_DISPLAY_NAME} v${APP_VERSION}`,
      latestVersion: null,
      updateAvailable: false,
      source: "none",
      assets: [],
      recommendedAsset: null,
      error: "Connect to Gamify Connect (logged in) to check for private updates",
    };
  }

  try {
    const res = await fetch(`${base}/api/v1/updates/latest`, {
      headers: {
        Accept: "application/json",
        ...(serverConfig ? companionAuthHeaders(serverConfig as ServerConfig) : {}),
      },
    });
    if (res.status === 401 || res.status === 403) {
      return {
        currentVersion: `${APP_DISPLAY_NAME} v${APP_VERSION}`,
        latestVersion: null,
        updateAvailable: false,
        source: "companion",
        assets: [],
        recommendedAsset: null,
        error: "Sign in to Navidrome to check for updates",
      };
    }
    if (!res.ok) {
      return {
        currentVersion: `${APP_DISPLAY_NAME} v${APP_VERSION}`,
        latestVersion: null,
        updateAvailable: false,
        source: "companion",
        assets: [],
        recommendedAsset: null,
        error: `Gamify Connect returned HTTP ${res.status}`,
      };
    }

    const data = (await res.json()) as {
      latestVersion?: string | null;
      releaseName?: string;
      publishedAt?: string;
      source?: "companion" | "github_proxy";
      assets?: ReleaseAssetInfo[];
    };
    const latestVersion = (data.latestVersion || "").trim().replace(/^v/i, "") || null;
    const effectiveCurrent =
      APP_FLAVOR === "lite" && APP_VERSION === "1.0.0" ? "2.0.0" : APP_VERSION;
    const updateAvailable = Boolean(
      latestVersion && compareSemver(latestVersion, effectiveCurrent) > 0
    );
    const assets = Array.isArray(data.assets) ? data.assets : [];

    return {
      currentVersion: `${APP_DISPLAY_NAME} v${APP_VERSION}`,
      latestVersion,
      updateAvailable,
      releaseName: data.releaseName,
      publishedAt: data.publishedAt,
      source: data.source || "companion",
      assets,
      recommendedAsset: pickRecommendedAsset(assets),
    };
  } catch (err) {
    return {
      currentVersion: `${APP_DISPLAY_NAME} v${APP_VERSION}`,
      latestVersion: null,
      updateAvailable: false,
      source: "companion",
      assets: [],
      recommendedAsset: null,
      error: err instanceof Error ? err.message : "Network error checking for updates",
    };
  }
}

/**
 * Mints a short-lived 5-minute single-file download token behind Navidrome login
 * and triggers a clean browser/Android/Electron file download without credentials in the URL.
 */
export async function downloadAuthenticatedUpdate(
  serverConfig: Pick<ServerConfig, "companionUrl" | "username" | "password">,
  filename: string
): Promise<{ ok: boolean; error?: string }> {
  const base = resolveCompanionBase(serverConfig);
  if (!base) return { ok: false, error: "Gamify Connect URL not configured" };

  try {
    const res = await fetch(`${base}/api/v1/updates/download-token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...companionAuthHeaders(serverConfig as ServerConfig),
      },
      body: JSON.stringify({ filename }),
    });
    if (!res.ok) {
      return { ok: false, error: `Authorization failed (HTTP ${res.status})` };
    }
    const data = (await res.json()) as { downloadPath?: string };
    if (!data.downloadPath) {
      return { ok: false, error: "Server did not return a download link" };
    }
    const url = `${base}${data.downloadPath}`;
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener noreferrer";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Download failed",
    };
  }
}
