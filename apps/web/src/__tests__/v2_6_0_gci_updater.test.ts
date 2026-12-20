import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GCI_TOOLSET_FEATURES,
  GCI_TOOLSET_TOOLTIP,
  isGciPlatformSupported,
  isGciSupportedPlatform,
  waitForGciHealth,
} from "../lib/gciToolset";
import {
  compareSemver,
  computeSha256Hex,
  fetchLocalUpdateManifest,
  isVersionNewer,
  pickArtifactForPlatform,
  syncLocalUpdatesFromGithub,
  verifySha256Hex,
  type LocalUpdateManifest,
} from "../lib/localUpdater";

const SAMPLE_MANIFEST: LocalUpdateManifest = {
  version: "2.6.0-dev-12",
  notes: "Local LAN updater and GCI revamp",
  publishedAt: "2026-12-13T21:00:00Z",
  artifacts: [
    {
      filename: "Gamify-2.6.0-dev-12-Setup.exe",
      platform: "windows",
      sha256: "a".repeat(64),
      sizeBytes: 50_000_000,
      downloadUrl: "http://127.0.0.1:4534/api/v1/updates/download/Gamify-2.6.0-dev-12-Setup.exe",
    },
    {
      filename: "Gamify-2.6.0-dev-12.deb",
      platform: "linux-deb",
      sha256: "b".repeat(64),
      sizeBytes: 42_000_000,
      downloadUrl: "http://127.0.0.1:4534/api/v1/updates/download/Gamify-2.6.0-dev-12.deb",
    },
    {
      filename: "Gamify-2.6.0-dev-12.AppImage",
      platform: "linux-appimage",
      sha256: "c".repeat(64),
      sizeBytes: 48_000_000,
      downloadUrl: "http://127.0.0.1:4534/api/v1/updates/download/Gamify-2.6.0-dev-12.AppImage",
    },
    {
      filename: "Gamify-2.6.0-dev-12.dmg",
      platform: "macos",
      sha256: "d".repeat(64),
      sizeBytes: 52_000_000,
      downloadUrl: "http://127.0.0.1:4534/api/v1/updates/download/Gamify-2.6.0-dev-12.dmg",
    },
    {
      filename: "Gamify-2.6.0-dev-12.apk",
      platform: "android",
      sha256: "e".repeat(64),
      sizeBytes: 24_000_000,
      downloadUrl: "http://127.0.0.1:4534/api/v1/updates/download/Gamify-2.6.0-dev-12.apk",
    },
  ],
};

describe("v2.6.0 Local Updater & GCI Toolset", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("compares SemVer strings accurately including -dev-N pre-releases", () => {
    expect(isVersionNewer("2.6.0-dev-12", "2.6.0-dev-11")).toBe(true);
    expect(isVersionNewer("2.6.0-dev-10", "2.6.0-dev-2")).toBe(true);
    expect(isVersionNewer("2.6.0", "2.6.0-dev-12")).toBe(true);
    expect(isVersionNewer("2.6.0-dev-1", "2.5.9")).toBe(true);
    expect(isVersionNewer("v2.7.0", "2.6.0")).toBe(true);

    expect(isVersionNewer("2.6.0-dev-11", "2.6.0-dev-12")).toBe(false);
    expect(isVersionNewer("2.6.0-dev-12", "2.6.0-dev-12")).toBe(false);
    expect(isVersionNewer("2.6.0-dev-12", "2.6.0")).toBe(false);
    expect(isVersionNewer("", "2.6.0")).toBe(false);
    expect(compareSemver("2.6.0", "2.6.0")).toBe(0);
  });

  it("picks the right platform installer artifact and returns null for web", () => {
    expect(pickArtifactForPlatform(SAMPLE_MANIFEST, "windows")?.filename).toBe(
      "Gamify-2.6.0-dev-12-Setup.exe"
    );
    expect(pickArtifactForPlatform(SAMPLE_MANIFEST, "linux-deb")?.filename).toBe(
      "Gamify-2.6.0-dev-12.deb"
    );
    expect(pickArtifactForPlatform(SAMPLE_MANIFEST, "linux-appimage")?.filename).toBe(
      "Gamify-2.6.0-dev-12.AppImage"
    );
    expect(pickArtifactForPlatform(SAMPLE_MANIFEST, "macos")?.filename).toBe(
      "Gamify-2.6.0-dev-12.dmg"
    );
    expect(pickArtifactForPlatform(SAMPLE_MANIFEST, "android")?.filename).toBe(
      "Gamify-2.6.0-dev-12.apk"
    );
    expect(pickArtifactForPlatform(SAMPLE_MANIFEST, "web")).toBeNull();
  });

  it("fetches and normalizes local update manifests and supports GitHub sync trigger", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            version: "v2.6.0-dev-12",
            notes: "LAN release",
            artifacts: [
              {
                filename: "Gamify-2.6.0-dev-12.apk",
                platform: "android",
                sha256: "F".repeat(64),
                size_bytes: 12345,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            version: "2.6.0-dev-12",
            artifacts: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    const manifest = await fetchLocalUpdateManifest("http://192.168.1.50:4534/");
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "http://192.168.1.50:4534/api/v1/updates/manifest",
      expect.objectContaining({ method: "GET" })
    );
    expect(manifest).not.toBeNull();
    expect(manifest?.version).toBe("2.6.0-dev-12");
    expect(manifest?.artifacts[0].sha256).toBe("f".repeat(64));
    expect(manifest?.artifacts[0].sizeBytes).toBe(12345);
    expect(manifest?.artifacts[0].downloadUrl).toBe(
      "http://192.168.1.50:4534/api/v1/updates/download/Gamify-2.6.0-dev-12.apk"
    );

    const syncRes = await syncLocalUpdatesFromGithub("http://192.168.1.50:4534/");
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://192.168.1.50:4534/api/v1/updates/sync-github",
      expect.objectContaining({ method: "POST" })
    );
    expect(syncRes.ok).toBe(true);
    expect(syncRes.manifest?.version).toBe("2.6.0-dev-12");
  });

  it("verifies SHA-256 digests with Web Crypto and rejects mismatches", async () => {
    // Standard FIPS 180-4 test vector for "abc"
    const abcBytes = new TextEncoder().encode("abc");
    const abcExpected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    expect(await computeSha256Hex(abcBytes)).toBe(abcExpected);
    expect(await verifySha256Hex(abcBytes, abcExpected)).toBe(true);
    expect(await verifySha256Hex(abcBytes, abcExpected.toUpperCase())).toBe(true);

    const tampered = new TextEncoder().encode("abd");
    expect(await verifySha256Hex(tampered, abcExpected)).toBe(false);
    expect(await verifySha256Hex(abcBytes, "0".repeat(64))).toBe(false);
    expect(await verifySha256Hex(abcBytes, "not-a-valid-hex")).toBe(false);
  });

  it("gciToolset polls /health (not /api/health) and enforces strict Desktop-only gating", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    const healthy = await waitForGciHealth("http://127.0.0.1:4534/", 1, 10);
    expect(healthy).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("http://127.0.0.1:4534/health");

    expect(isGciPlatformSupported("electron")).toBe(true);
    expect(isGciPlatformSupported("tauri_desktop")).toBe(true);
    expect(isGciPlatformSupported("tauri_mobile")).toBe(false);
    expect(isGciPlatformSupported("web")).toBe(false);

    expect(isGciSupportedPlatform("electron")).toBe(true);
    expect(isGciSupportedPlatform("tauri_desktop")).toBe(true);
    expect(isGciSupportedPlatform("tauri_mobile")).toBe(false);
    expect(isGciSupportedPlatform("web")).toBe(false);

    expect(GCI_TOOLSET_TOOLTIP).not.toMatch(/AirPlay/i);
    expect(GCI_TOOLSET_FEATURES.map((f) => f.summary).join(" ")).not.toMatch(/AirPlay/i);
  });
});
