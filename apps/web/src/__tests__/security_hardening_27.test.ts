import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  enqueueMetadataLocalization,
  hydrateLocalizationCacheFromCompanion,
  requestLyricsLocalization,
  resetLocalizationCachesForTest,
} from "../lib/localizationStore";
import {
  createLocalPlaylist,
  loadAllLocalPlaylists,
  MAX_PLAYLIST_COVER_DATA_URL_BYTES,
  MAX_PLAYLIST_COVER_URL_LEN,
  sanitizePlaylistCoverArt,
  setLocalPlaylistCoverArt,
  storageKeyForAccount,
} from "../lib/localPlaylists";
import {
  buildDevDocUrl,
  DEV_DOCS_BASE_URL_STORAGE_KEY,
  loadDevDocsBaseUrl,
  saveDevDocsBaseUrl,
} from "../plugins/devInspectorPlugin";
import {
  getJamidromeSessionId,
  jamidromeCoverUrl,
  testJamidromeConnection,
} from "../lib/jamidromeClient";
import {
  EXTERNAL_FETCH_TIMEOUT_MS,
  testSpotiDromeConnection,
} from "../lib/spotidromeClient";
import {
  ALLOWED_PLUGIN_PERMISSIONS,
  MAX_LOCAL_PLUGIN_FILE_BYTES,
  parseLocalPluginManifest,
  RESERVED_BUILTIN_PLUGIN_IDS,
} from "../lib/pluginRegistry";
import { companionAuthHeaders } from "../store/clientContext";
import type { ServerConfig } from "../types/music";

describe("v2.7.0 Security Hardening (Web Frontend)", () => {
  beforeEach(() => {
    localStorage.clear();
    resetLocalizationCachesForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("1. P0 Localization auth headers (remote LXC auth + local GCI zero-cred compatibility)", () => {
    const remoteConfig: ServerConfig = {
      navidromeUrl: "https://music.example.com",
      companionUrl: "https://companion.example.com",
      username: "alice",
      password: "secret-password",
      demoMode: false,
    };

    const localOnlyConfig: ServerConfig = {
      navidromeUrl: "",
      companionUrl: "http://127.0.0.1:4534",
      username: "",
      password: "",
      demoMode: false,
      localOnlyMode: true,
    };

    it("attaches companionAuthHeaders to GET /api/v1/localize/cache and works with empty headers for local GCI", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ entries: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

      await hydrateLocalizationCacheFromCompanion(
        "https://companion.example.com",
        "en",
        companionAuthHeaders(remoteConfig)
      );

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe("https://companion.example.com/api/v1/localize/cache?targetLang=en");
      expect((init?.headers as Record<string, string>)["X-Emify-User"]).toBe("alice");
      expect((init?.headers as Record<string, string>)["X-Emify-Pass"]).toBe("secret-password");

      resetLocalizationCachesForTest();
      fetchSpy.mockClear();

      await hydrateLocalizationCacheFromCompanion(
        "http://127.0.0.1:4534",
        "en",
        companionAuthHeaders(localOnlyConfig)
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [localUrl, localInit] = fetchSpy.mock.calls[0];
      expect(localUrl).toBe("http://127.0.0.1:4534/api/v1/localize/cache?targetLang=en");
      expect(localInit).toBeUndefined();
    });

    it("attaches companionAuthHeaders to POST /api/v1/localize/metadata", async () => {
      vi.useFakeTimers();
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ results: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

      enqueueMetadataLocalization("artist", "米津玄師", {
        companionUrl: "https://companion.example.com",
        targetLang: "en",
        authHeaders: companionAuthHeaders(remoteConfig),
      });

      await vi.advanceTimersByTimeAsync(120);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe("https://companion.example.com/api/v1/localize/metadata");
      expect(init?.method).toBe("POST");
      const headers = init?.headers as Record<string, string>;
      expect(headers["Content-Type"]).toBe("application/json");
      expect(headers["X-Emify-User"]).toBe("alice");
      expect(headers["X-Emify-Pass"]).toBe("secret-password");
    });

    it("attaches companionAuthHeaders to POST /api/v1/localize/lyrics", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(
          JSON.stringify({
            trackId: "trk-1",
            targetLang: "en",
            detectedLang: "ja",
            romanizedLines: ["arigatou"],
            translatedLines: ["thank you"],
            provider: "google",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        )
      );

      const res = await requestLyricsLocalization("trk-1", ["ありがとう"], {
        companionUrl: "https://companion.example.com",
        targetLang: "en",
        authHeaders: companionAuthHeaders(remoteConfig),
      });

      expect(res?.romanizedLines).toEqual(["arigatou"]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe("https://companion.example.com/api/v1/localize/lyrics");
      const headers = init?.headers as Record<string, string>;
      expect(headers["Content-Type"]).toBe("application/json");
      expect(headers["X-Emify-User"]).toBe("alice");
      expect(headers["X-Emify-Pass"]).toBe("secret-password");
    });
  });

  describe("2. P1 Local playlist customCoverArt strict sanitization", () => {
    it("allows valid jpeg/png/webp base64 data URLs and http(s) URLs", () => {
      const validJpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/";
      const validPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
      const validWebp = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAv";
      const validHttps = "https://cdn.example.com/covers/playlist-1.jpg";
      const validHttp = "http://127.0.0.1:4534/cover/123";

      expect(sanitizePlaylistCoverArt(validJpeg)).toBe(validJpeg);
      expect(sanitizePlaylistCoverArt(validPng)).toBe(validPng);
      expect(sanitizePlaylistCoverArt(validWebp)).toBe(validWebp);
      expect(sanitizePlaylistCoverArt(validHttps)).toBe(validHttps);
      expect(sanitizePlaylistCoverArt(validHttp)).toBe(validHttp);
    });

    it("strips SVG data URLs, javascript:, file:, control chars, and oversized payloads", () => {
      expect(sanitizePlaylistCoverArt("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBeUndefined();
      expect(sanitizePlaylistCoverArt("data:image/svg+xml,<svg onload=alert(1)>")).toBeUndefined();
      expect(sanitizePlaylistCoverArt("data:text/html;base64,PHNjcmlwdD4=")).toBeUndefined();
      expect(sanitizePlaylistCoverArt("javascript:alert(1)")).toBeUndefined();
      expect(sanitizePlaylistCoverArt("file:///etc/passwd")).toBeUndefined();
      expect(sanitizePlaylistCoverArt("https://example.com/a\nb.jpg")).toBeUndefined();

      const oversizedDataUrl =
        "data:image/png;base64," + "A".repeat(MAX_PLAYLIST_COVER_DATA_URL_BYTES);
      expect(sanitizePlaylistCoverArt(oversizedDataUrl)).toBeUndefined();

      const oversizedHttpUrl =
        "https://cdn.example.com/" + "a".repeat(MAX_PLAYLIST_COVER_URL_LEN);
      expect(sanitizePlaylistCoverArt(oversizedHttpUrl)).toBeUndefined();
    });

    it("strips unsafe customCoverArt in normalizeLocalPlaylist (loadAllLocalPlaylists) and setLocalPlaylistCoverArt", () => {
      const accountKey = "local_only";
      localStorage.setItem(
        storageKeyForAccount(accountKey),
        JSON.stringify([
          {
            id: "pl-bad",
            name: "Untrusted Synced Playlist",
            customCoverArt: "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+",
            trackIds: [],
            tracksSnapshot: [],
            origin: "local",
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: "pl-js",
            name: "JS URL Playlist",
            customCoverArt: "javascript:alert(1)",
            trackIds: [],
            tracksSnapshot: [],
            origin: "local",
            createdAt: 1,
            updatedAt: 1,
          },
        ])
      );

      const loaded = loadAllLocalPlaylists(accountKey);
      expect(loaded).toHaveLength(2);
      expect(loaded[0].customCoverArt).toBeUndefined();
      expect(loaded[1].customCoverArt).toBeUndefined();

      const created = createLocalPlaylist(accountKey, "Safe Local Playlist");
      const validPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
      const updatedGood = setLocalPlaylistCoverArt(accountKey, created.id, validPng);
      expect(updatedGood?.customCoverArt).toBe(validPng);

      const updatedBad = setLocalPlaylistCoverArt(
        accountKey,
        created.id,
        "data:image/svg+xml;base64,PHN2Zz4="
      );
      expect(updatedBad?.customCoverArt).toBeUndefined();
    });
  });

  describe("3. P1 Dev Inspector URL scheme validation", () => {
    it("allows strictly http: and https: URLs and blocks javascript:/data:/file: links", () => {
      expect(buildDevDocUrl("https://docs.gamify.dev/", "dev.html")).toBe(
        "https://docs.gamify.dev/dev.html"
      );
      expect(buildDevDocUrl("http://localhost:8080/docs/", "roadmap.html")).toBe(
        "http://localhost:8080/docs/roadmap.html"
      );

      expect(buildDevDocUrl("javascript:alert(1)//", "dev.html")).toBe("dev.html");
      expect(buildDevDocUrl("data:text/html,<script>alert(1)</script>", "wiki.html")).toBe(
        "wiki.html"
      );
      expect(buildDevDocUrl("file:///etc/passwd", "roadmap.html")).toBe("roadmap.html");
      expect(buildDevDocUrl("not a url", "dev.html")).toBe("dev.html");
    });

    it("refuses to persist unsafe schemes in saveDevDocsBaseUrl and sanitizes tampered localStorage on load", () => {
      expect(saveDevDocsBaseUrl("https://docs.gamify.dev/")).toBe("https://docs.gamify.dev");
      expect(localStorage.getItem(DEV_DOCS_BASE_URL_STORAGE_KEY)).toBe("https://docs.gamify.dev");

      expect(saveDevDocsBaseUrl("javascript:alert(1)")).toBe("");
      expect(localStorage.getItem(DEV_DOCS_BASE_URL_STORAGE_KEY)).toBeNull();

      // Simulate tampered localStorage
      localStorage.setItem(DEV_DOCS_BASE_URL_STORAGE_KEY, "data:text/html,evil");
      expect(loadDevDocsBaseUrl()).toBe("");
    });
  });

  describe("4. P1/P2 JamiDrome & SpotiDrome client hardening", () => {
    it("never leaks apiKey in jamidromeCoverUrl query string", () => {
      const cfg = {
        enabled: true,
        url: "https://jami.example.com/",
        apiKey: "super-secret-api-key-999",
      };
      const url = jamidromeCoverUrl(cfg, { id: "track-42", title: "Test" });
      expect(url).toBe("https://jami.example.com/cover/track-42");
      expect(url).not.toContain("key=");
      expect(url).not.toContain("super-secret-api-key-999");
    });

    it("uses crypto.randomUUID() (with crypto.getRandomValues fallback) for getJamidromeSessionId", () => {
      const uuidSpy = vi
        .spyOn(globalThis.crypto, "randomUUID")
        .mockReturnValue("11111111-2222-4333-8444-555555555555");

      const sessionId = getJamidromeSessionId();
      expect(uuidSpy).toHaveBeenCalledTimes(1);
      expect(sessionId).toBe("gamify-11111111-2222-4333-8444-555555555555");
      // Second call returns persisted session ID without regenerating
      expect(getJamidromeSessionId()).toBe(sessionId);
    });

    it("passes a 15s AbortSignal.timeout to spotiFetch and jamiFetch", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ ok: true, user: "alice" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

      await testSpotiDromeConnection({
        enabled: true,
        url: "https://spoti.example.com",
        apiKey: "k1",
      });
      await testJamidromeConnection({
        enabled: true,
        url: "https://jami.example.com",
        apiKey: "k2",
      });

      expect(timeoutSpy).toHaveBeenCalledWith(EXTERNAL_FETCH_TIMEOUT_MS);
      expect(EXTERNAL_FETCH_TIMEOUT_MS).toBe(15_000);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
      expect(fetchSpy.mock.calls[1][1]?.signal).toBeInstanceOf(AbortSignal);
    });
  });

  describe("5. P2 Local plugin manifest & file size hardening", () => {
    it("enforces 128 KiB file size cap constant", () => {
      expect(MAX_LOCAL_PLUGIN_FILE_BYTES).toBe(128 * 1024);
    });

    it("rejects all core built-in plugin IDs in parseLocalPluginManifest", () => {
      const builtins = ["yubal-ingest", "picard-tagger", "sendspin", "dev-inspector", "gamify-flow"];
      for (const id of builtins) {
        expect(RESERVED_BUILTIN_PLUGIN_IDS.has(id)).toBe(true);
        const res = parseLocalPluginManifest({
          id,
          name: "Spoofed Builtin",
          version: "9.9.9",
        });
        expect(res.ok).toBe(false);
        expect(res.error).toMatch(/reserved/i);
      }
    });

    it("filters permissions strictly against the GamifyPluginPermission allowlist", () => {
      const res = parseLocalPluginManifest({
        id: "my-custom-plugin",
        name: "My Custom Plugin",
        version: "1.0.0",
        permissions: [
          "events",
          "ui-slots",
          "companion-proxy",
          "shell-exec",
          "fs-write",
          "admin",
          "",
        ],
      });

      expect(res.ok).toBe(true);
      expect(res.input?.permissions).toEqual(["events", "ui-slots", "companion-proxy"]);
      for (const perm of res.input?.permissions ?? []) {
        expect(ALLOWED_PLUGIN_PERMISSIONS.has(perm as "events" | "ui-slots" | "companion-proxy")).toBe(
          true
        );
      }
    });
  });
});
