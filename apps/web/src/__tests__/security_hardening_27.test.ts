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

  describe("3. P2 Local plugin manifest & file size hardening", () => {
    it("enforces 128 KiB file size cap constant", () => {
      expect(MAX_LOCAL_PLUGIN_FILE_BYTES).toBe(128 * 1024);
    });

    it("rejects all core built-in plugin IDs in parseLocalPluginManifest", () => {
      const builtins = ["picard-tagger", "sendspin", "gamify-flow"];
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
