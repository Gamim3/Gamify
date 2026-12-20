import { APP_FLAVOR, APP_VERSION } from "./appFlavor";
import { detectRuntimePlatform, type GamifyRuntimePlatform } from "./nativeBridge";

export type LocalUpdatePlatform =
  | "windows"
  | "linux-deb"
  | "linux-appimage"
  | "linux-arch"
  | "macos"
  | "android"
  | "web";

export interface LocalUpdateArtifact {
  filename: string;
  platform: string;
  sha256: string;
  sizeBytes: number;
  downloadUrl: string;
}

export interface LocalUpdateManifest {
  version: string;
  notes?: string;
  publishedAt?: string;
  artifacts: LocalUpdateArtifact[];
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
  devNumber: number | null;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const DEV_PRERELEASE_RE = /^dev[.-]?(\d+)$/i;

export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = (raw || "").trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;

  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  const prerelease = match[4] ? match[4].trim() : null;

  let devNumber: number | null = null;
  if (prerelease) {
    const devMatch = DEV_PRERELEASE_RE.exec(prerelease);
    if (devMatch) {
      devNumber = Number.parseInt(devMatch[1], 10);
    }
  }

  return { major, minor, patch, prerelease, devNumber };
}

/**
 * Compares two SemVer strings with full `-dev-N` pre-release support.
 * Returns `1` if `a > b`, `-1` if `a < b`, or `0` if equal/unparseable.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  // Same major.minor.patch: release (no prerelease) is newer than any prerelease
  if (!pa.prerelease && !pb.prerelease) return 0;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;

  // Both have `-dev-N`
  if (pa.devNumber !== null && pb.devNumber !== null) {
    if (pa.devNumber !== pb.devNumber) {
      return pa.devNumber > pb.devNumber ? 1 : -1;
    }
    return 0;
  }

  // Fallback: dot-separated prerelease identifier comparison per SemVer 2.0.0
  const aParts = (pa.prerelease ?? "").split(".");
  const bParts = (pb.prerelease ?? "").split(".");
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const ap = aParts[i];
    const bp = bParts[i];
    if (ap === undefined) return -1;
    if (bp === undefined) return 1;
    const aNum = /^\d+$/.test(ap) ? Number.parseInt(ap, 10) : null;
    const bNum = /^\d+$/.test(bp) ? Number.parseInt(bp, 10) : null;
    if (aNum !== null && bNum !== null) {
      if (aNum !== bNum) return aNum > bNum ? 1 : -1;
    } else if (aNum !== null) {
      return -1;
    } else if (bNum !== null) {
      return 1;
    } else if (ap !== bp) {
      return ap > bp ? 1 : -1;
    }
  }
  return 0;
}

/**
 * Returns `true` strictly when `remote` is a valid SemVer newer than `local`.
 */
export function isVersionNewer(remote: string, local: string = APP_VERSION): boolean {
  const pr = parseSemver(remote);
  const pl = parseSemver(local);
  if (!pr || !pl) return false;
  return compareSemver(remote, local) > 0;
}

export function resolveLocalCompanionUrl(companionUrl?: string | null): string {
  const raw = (companionUrl || "").trim();
  if (!raw) return "";
  if (raw === "same-origin") {
    return typeof window !== "undefined" ? window.location.origin.replace(/\/+$/, "") : "";
  }
  return raw.replace(/\/+$/, "");
}

interface RawManifestArtifact {
  filename?: string;
  platform?: string;
  sha256?: string;
  sizeBytes?: number;
  size_bytes?: number;
  downloadUrl?: string;
  download_url?: string;
  url?: string;
}

interface RawManifestPayload {
  version?: string;
  notes?: string;
  releaseNotes?: string;
  publishedAt?: string;
  published_at?: string;
  artifacts?: RawManifestArtifact[];
}

function normalizeManifest(raw: RawManifestPayload, baseUrl: string): LocalUpdateManifest | null {
  const version = (raw.version || "").trim().replace(/^v/i, "");
  if (!version) return null;

  const artifacts: LocalUpdateArtifact[] = Array.isArray(raw.artifacts)
    ? raw.artifacts
        .filter((a): a is RawManifestArtifact & { filename: string } =>
          Boolean(a && typeof a.filename === "string" && a.filename.trim().length > 0)
        )
        .map((a) => {
          const filename = a.filename.trim();
          const rawUrl = (a.downloadUrl || a.download_url || a.url || "").trim();
          const downloadUrl = rawUrl
            ? rawUrl.startsWith("http://") || rawUrl.startsWith("https://")
              ? rawUrl
              : `${baseUrl}${rawUrl.startsWith("/") ? "" : "/"}${rawUrl}`
            : `${baseUrl}/api/v1/updates/download/${encodeURIComponent(filename)}`;
          return {
            filename,
            platform: (a.platform || "").trim().toLowerCase(),
            sha256: (a.sha256 || "").trim().toLowerCase(),
            sizeBytes: Number(a.sizeBytes ?? a.size_bytes ?? 0) || 0,
            downloadUrl,
          };
        })
    : [];

  return {
    version,
    notes: (raw.notes ?? raw.releaseNotes ?? "").trim() || undefined,
    publishedAt: (raw.publishedAt ?? raw.published_at ?? "").trim() || undefined,
    artifacts,
  };
}

/**
 * Fetches the local LAN update manifest from Gamify Connect / GCI
 * (`GET /api/v1/updates/manifest`).
 */
export async function fetchLocalUpdateManifest(
  companionUrl: string,
  headers?: Record<string, string>
): Promise<LocalUpdateManifest | null> {
  const base = resolveLocalCompanionUrl(companionUrl);
  if (!base) return null;

  try {
    const res = await fetch(`${base}/api/v1/updates/manifest`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(headers ?? {}),
      },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as RawManifestPayload;
    return normalizeManifest(data, base);
  } catch {
    return null;
  }
}

/**
 * Triggers optional one-click sync of the latest GitHub Release into the connected
 * Gamify Connect / GCI local `UPDATES_DIR` (`POST /api/v1/updates/sync-github`).
 */
export async function syncLocalUpdatesFromGithub(
  companionUrl: string,
  headers?: Record<string, string>
): Promise<{ ok: boolean; manifest?: LocalUpdateManifest | null; error?: string }> {
  const base = resolveLocalCompanionUrl(companionUrl);
  if (!base) return { ok: false, error: "Gamify Connect URL not configured" };

  try {
    const res = await fetch(`${base}/api/v1/updates/sync-github`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        ...(headers ?? {}),
      },
    });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { error?: string; message?: string };
        if (body.error || body.message) detail = body.error || body.message || detail;
      } catch {
        // ignore JSON parse errors
      }
      return { ok: false, error: detail };
    }
    const data = (await res.json()) as RawManifestPayload & { manifest?: RawManifestPayload };
    const manifest = normalizeManifest(data.manifest ?? data, base);
    return { ok: true, manifest };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to sync updates from GitHub",
    };
  }
}

export function detectLocalUpdatePlatform(
  runtime: GamifyRuntimePlatform = detectRuntimePlatform()
): LocalUpdatePlatform {
  if (runtime === "web") return "web";
  if (runtime === "tauri_mobile") return "android";

  const win = typeof window !== "undefined"
    ? (window as Window & {
        __GAMIFY_NATIVE__?: { deviceInfo?: { osPlatform?: string } };
      })
    : undefined;
  const osPlatform = (win?.__GAMIFY_NATIVE__?.deviceInfo?.osPlatform || "").toLowerCase();
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";

  if (/Android/i.test(ua)) return "android";
  if (osPlatform === "win32" || /Windows/i.test(ua)) return "windows";
  if (osPlatform === "darwin" || /Macintosh|Mac OS X/i.test(ua)) return "macos";
  return "linux-appimage";
}

function matchesExt(filename: string, exts: string[]): boolean {
  const lower = filename.toLowerCase();
  return exts.some((ext) => lower.endsWith(ext));
}

/**
 * Selects the best matching installer artifact from a `LocalUpdateManifest`
 * for the requested target platform. Returns `null` on `web` (web reloads in place).
 */
export function pickArtifactForPlatform(
  manifest: LocalUpdateManifest | null | undefined,
  platform: string = detectLocalUpdatePlatform()
): LocalUpdateArtifact | null {
  if (!manifest || !Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) {
    return null;
  }

  const normalized = platform.trim().toLowerCase();
  if (!normalized || normalized === "web") {
    return null;
  }

  const artifacts = manifest.artifacts;
  const findPlatform = (tags: string[]) =>
    artifacts.find((a) => tags.includes(a.platform.toLowerCase())) ?? null;

  if (normalized === "windows" || normalized === "win32" || normalized === "win") {
    return (
      findPlatform(["windows", "win", "win32", "windows-x64"]) ??
      artifacts.find((a) => matchesExt(a.filename, [".exe", ".msi"])) ??
      null
    );
  }

  if (normalized === "android" || normalized === "tauri_mobile") {
    return (
      findPlatform(["android", "android-apk"]) ??
      artifacts.find((a) => matchesExt(a.filename, [".apk"])) ??
      null
    );
  }

  if (normalized === "macos" || normalized === "darwin" || normalized === "mac") {
    return (
      findPlatform(["macos", "darwin", "mac"]) ??
      artifacts.find((a) => matchesExt(a.filename, [".dmg"])) ??
      null
    );
  }

  if (normalized === "linux-deb" || normalized === "linux_deb" || normalized === "deb") {
    return (
      findPlatform(
        APP_FLAVOR === "lite"
          ? ["linux_lite_deb", "linux-deb", "linux_deb"]
          : ["linux-deb", "linux_deb"]
      ) ??
      artifacts.find((a) => matchesExt(a.filename, [".deb"])) ??
      findPlatform(["linux-appimage", "linux_appimage"]) ??
      artifacts.find((a) => matchesExt(a.filename, [".appimage"])) ??
      null
    );
  }

  if (normalized === "linux-arch" || normalized === "linux_arch" || normalized === "arch") {
    return (
      findPlatform(["linux-arch", "linux_arch"]) ??
      artifacts.find((a) => matchesExt(a.filename, [".pkg.tar.zst"])) ??
      findPlatform(["linux-appimage", "linux_appimage"]) ??
      artifacts.find((a) => matchesExt(a.filename, [".appimage"])) ??
      null
    );
  }

  if (
    normalized === "linux" ||
    normalized === "linux-appimage" ||
    normalized === "linux_appimage" ||
    normalized === "appimage"
  ) {
    return (
      findPlatform(
        APP_FLAVOR === "lite"
          ? ["linux_lite_appimage", "linux-appimage", "linux_appimage"]
          : ["linux-appimage", "linux_appimage"]
      ) ??
      artifacts.find((a) => matchesExt(a.filename, [".appimage"])) ??
      findPlatform(["linux-deb", "linux_deb"]) ??
      artifacts.find((a) => matchesExt(a.filename, [".deb"])) ??
      null
    );
  }

  return findPlatform([normalized]);
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

/**
 * Computes a lowercase hex-encoded SHA-256 digest using Web Crypto (`crypto.subtle`).
 */
export async function computeSha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto subtle.digest is unavailable in this environment");
  }
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Verifies that `data`'s SHA-256 digest matches `expectedHex` (case-insensitive 64-char hex).
 */
export async function verifySha256Hex(
  data: ArrayBuffer | Uint8Array,
  expectedHex: string
): Promise<boolean> {
  const normalizedExpected = (expectedHex || "").trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalizedExpected)) {
    return false;
  }
  const computed = await computeSha256Hex(data);
  if (computed.length !== normalizedExpected.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < computed.length; i++) {
    diff |= computed.charCodeAt(i) ^ normalizedExpected.charCodeAt(i);
  }
  return diff === 0;
}
