import { detectRuntimePlatform, type GamifyRuntimePlatform } from "./nativeBridge";

export const GCI_STORAGE_KEY = "gamify_gci_toolset_enabled_v1";
export const GCI_MUSIC_DIR_STORAGE_KEY = "gamify_gci_music_dir_v1";
export const GCI_UPDATES_DIR_STORAGE_KEY = "gamify_gci_updates_dir_v1";
export const GCI_MODULES_STORAGE_KEY = "gamify_gci_modules_v1";
export const GCI_REMOTE_BACKUP_KEY = "gamify_gci_remote_url_backup_v1";
export const GCI_SIDECAR_DEFAULT_URL = "http://127.0.0.1:4534";

export const GCI_TOOLSET_LABEL = "Use Gamify Connect Integrated toolset (GCI - Toolset)";

export const GCI_TOOLSET_TOOLTIP =
  "Unlock previously server-exclusive features such as Casting (Chromecast & DLNA / UPnP), Music Ingest & Discovery, On-Disk Library & Tag Tools, and Richer Scrobbling & Metadata.";

export interface GciFeatureItem {
  id: "casting" | "ingest" | "disk_tools" | "scrobble_metadata";
  label: string;
  summary: string;
}

export const GCI_TOOLSET_FEATURES: readonly GciFeatureItem[] = [
  {
    id: "casting",
    label: "Casting",
    summary: "Chromecast & DLNA / UPnP LAN discovery and playback",
  },
  {
    id: "ingest",
    label: "Music Ingest & Discovery",
    summary: "YouTube Music / Yubal downloads, Tracked Playlists & Discover releases",
  },
  {
    id: "disk_tools",
    label: "On-Disk Library Tools",
    summary: "Tag Editor, Music & BPM Taggers, Multi-Album Merge & Completeness Check",
  },
  {
    id: "scrobble_metadata",
    label: "Richer Scrobbling & Metadata",
    summary: "ListenBrainz / Last.fm sync, Smart Playlists & enhanced Radio/Deep Mixes",
  },
] as const;

export type GciModuleId =
  | "yubal-ingest"
  | "cast-dlna"
  | "local-discovery"
  | "rich-scrobble"
  | "local-updater";

export interface GciModuleDescriptor {
  id: GciModuleId;
  label: string;
  description: string;
  defaultEnabled: boolean;
}

export const GCI_MODULES: readonly GciModuleDescriptor[] = [
  {
    id: "yubal-ingest",
    label: "Yubal Music Ingest",
    description: "Download tracks, albums & tracked playlists locally into your music folder",
    defaultEnabled: true,
  },
  {
    id: "cast-dlna",
    label: "Chromecast & DLNA / UPnP",
    description: "Discover and stream to Chromecast and DLNA / UPnP speakers on your LAN",
    defaultEnabled: true,
  },
  {
    id: "local-discovery",
    label: "Local Library & Discovery",
    description: "On-disk tag editor, BPM/music taggers, multi-album merge & release radar",
    defaultEnabled: true,
  },
  {
    id: "rich-scrobble",
    label: "Rich Scrobbling & Metadata",
    description: "ListenBrainz / Last.fm sync, smart playlists & enhanced radio mixes",
    defaultEnabled: true,
  },
  {
    id: "local-updater",
    label: "Local LAN Update Server",
    description: "Host SHA-256 verified Gamify installers for devices on your local network",
    defaultEnabled: true,
  },
] as const;

export type GciModuleStates = Record<GciModuleId, boolean>;

export function getDefaultGciModules(): GciModuleStates {
  return {
    "yubal-ingest": true,
    "cast-dlna": true,
    "local-discovery": true,
    "rich-scrobble": true,
    "local-updater": true,
  };
}

/**
 * GCI - Toolset is strictly Desktop-only (`electron` / `tauri_desktop`).
 * Never enabled on Web or unbundled Mobile (`tauri_mobile`).
 */
export function isGciPlatformSupported(
  platform: GamifyRuntimePlatform = detectRuntimePlatform()
): boolean {
  return platform === "electron" || platform === "tauri_desktop";
}

/**
 * Alias retained for backwards compatibility with existing callers.
 */
export function isGciSupportedPlatform(
  platform: GamifyRuntimePlatform = detectRuntimePlatform()
): boolean {
  return isGciPlatformSupported(platform);
}

export function loadGciModules(): GciModuleStates {
  const defaults = getDefaultGciModules();
  if (typeof localStorage === "undefined") return defaults;
  try {
    const raw = localStorage.getItem(GCI_MODULES_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<Record<string, unknown>>;
    if (!parsed || typeof parsed !== "object") return defaults;
    const next: GciModuleStates = { ...defaults };
    for (const mod of GCI_MODULES) {
      if (typeof parsed[mod.id] === "boolean") {
        next[mod.id] = parsed[mod.id] as boolean;
      }
    }
    return next;
  } catch {
    return defaults;
  }
}

export function persistGciModules(patch: Partial<GciModuleStates>): GciModuleStates {
  const next: GciModuleStates = { ...loadGciModules(), ...patch };
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(GCI_MODULES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
  }
  return next;
}

export function isGciModuleEnabled(id: GciModuleId): boolean {
  return loadGciModules()[id];
}

export function setGciModuleEnabled(id: GciModuleId, enabled: boolean): GciModuleStates {
  return persistGciModules({ [id]: Boolean(enabled) });
}

export function loadGciToolsetEnabled(): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    return localStorage.getItem(GCI_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function persistGciToolsetEnabled(enabled: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(GCI_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // ignore storage errors
  }
}

export function loadGciMusicDir(): string {
  if (typeof localStorage === "undefined") return "";
  try {
    return (localStorage.getItem(GCI_MUSIC_DIR_STORAGE_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

export function persistGciMusicDir(dir: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    const trimmed = dir.trim();
    if (trimmed) {
      localStorage.setItem(GCI_MUSIC_DIR_STORAGE_KEY, trimmed);
    } else {
      localStorage.removeItem(GCI_MUSIC_DIR_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function loadGciUpdatesDir(): string {
  if (typeof localStorage === "undefined") return "";
  try {
    return (localStorage.getItem(GCI_UPDATES_DIR_STORAGE_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

export function persistGciUpdatesDir(dir: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    const trimmed = dir.trim();
    if (trimmed) {
      localStorage.setItem(GCI_UPDATES_DIR_STORAGE_KEY, trimmed);
    } else {
      localStorage.removeItem(GCI_UPDATES_DIR_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function saveRemoteCompanionBackup(url: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    const trimmed = url.trim();
    if (trimmed && !trimmed.startsWith("http://127.0.0.1:4534") && !trimmed.startsWith("http://localhost:4534")) {
      localStorage.setItem(GCI_REMOTE_BACKUP_KEY, trimmed);
    }
  } catch {
    // ignore
  }
}

export function loadRemoteCompanionBackup(): string {
  if (typeof localStorage === "undefined") return "";
  try {
    return localStorage.getItem(GCI_REMOTE_BACKUP_KEY) ?? "";
  } catch {
    return "";
  }
}

export interface GciHealthSnapshot {
  ok: boolean;
  latencyMs?: number;
  version?: string;
  statusText?: string;
}

export async function probeGciHealth(
  baseUrl = GCI_SIDECAR_DEFAULT_URL,
  timeoutMs = 1500
): Promise<GciHealthSnapshot> {
  const clean = baseUrl.replace(/\/+$/, "");
  const started = typeof performance !== "undefined" ? performance.now() : Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(`${clean}/health`, { signal: controller.signal });
    clearTimeout(timer);
    const elapsed = Math.max(
      0,
      Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - started)
    );
    if (!res.ok) {
      return { ok: false, latencyMs: elapsed, statusText: `HTTP ${res.status}` };
    }
    let version: string | undefined;
    try {
      const data = (await res.json()) as { version?: unknown; status?: unknown };
      if (typeof data?.version === "string") version = data.version;
    } catch {
      // plain text / empty 200 OK is still healthy
    }
    return { ok: true, latencyMs: elapsed, version, statusText: "Healthy" };
  } catch {
    return { ok: false, statusText: "Unreachable" };
  }
}

export async function waitForGciHealth(
  baseUrl = GCI_SIDECAR_DEFAULT_URL,
  attempts = 6,
  delayMs = 350
): Promise<boolean> {
  const clean = baseUrl.replace(/\/+$/, "");
  for (let i = 0; i < attempts; i++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1200);
      const res = await fetch(`${clean}/health`, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) return true;
    } catch {
      // retry while sidecar boots
    }
    if (i < attempts - 1) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return false;
}
