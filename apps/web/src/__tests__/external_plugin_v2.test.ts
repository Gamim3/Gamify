import { createElement } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExternalPluginSettingsForm } from "../components/ExternalPluginSettingsForm";
import { SettingsModal } from "../components/SettingsModal";
import {
  GamifyPluginRegistry,
  gamifyPluginRegistry,
  interpolatePluginPayload,
  invokeExternalPluginAction,
  loadPluginSettings,
  parseLocalPluginManifest,
  PLUGIN_SETTINGS_STORAGE_KEY,
  resetPluginSettings,
  savePluginSettings,
  validateExternalPluginUrl,
  type GamifyPluginManifest,
} from "../lib/pluginRegistry";
import { useEmifyStore } from "../store/useEmifyStore";

const SAMPLE_EXTERNAL_PLUGIN: GamifyPluginManifest = {
  id: "listenbrainz-sidecar",
  name: "ListenBrainz Sidecar",
  version: "2.1.0",
  description: "Declarative external sidecar bridge",
  builtin: false,
  source: "local",
  installState: "installed",
  permissions: ["events", "companion-proxy"],
  externalService: {
    baseUrl: "http://127.0.0.1:8787",
    healthPath: "/api/health",
    authHeader: "X-Plugin-Key",
  },
  settingsSchema: [
    {
      key: "baseUrl",
      label: "Service URL",
      type: "url",
      placeholder: "http://127.0.0.1:8787",
      defaultValue: "http://127.0.0.1:8787",
    },
    {
      key: "apiKey",
      label: "Sidecar API Key",
      type: "secret",
      placeholder: "lb-secret",
    },
    {
      key: "username",
      label: "Profile Name",
      type: "text",
      defaultValue: "audiophile",
    },
    {
      key: "autoSubmit",
      label: "Auto-submit plays",
      type: "toggle",
      defaultValue: true,
    },
    {
      key: "mode",
      label: "Sync Mode",
      type: "select",
      options: ["realtime", "batch"],
      defaultValue: "realtime",
    },
  ],
  actions: [
    {
      id: "submit-now-playing",
      label: "Send Track to Sidecar",
      slot: "track-menu",
      method: "POST",
      path: "/v1/submit",
      payloadTemplate: {
        title: "{{track.title}}",
        artist: "{{track.artist}}",
        album: "{{album.name}}",
        artistDisplay: "{{artist.name}}",
      },
    },
    {
      id: "fetch-status",
      label: "Fetch Status",
      slot: "settings-panel",
      method: "GET",
      path: "/v1/status",
    },
  ],
};

describe("GamifyAPI v2: Extended External Plugin & Sidecar Bridge", () => {
  beforeEach(() => {
    localStorage.clear();
    useEmifyStore.setState({
      settingsModalOpen: false,
      companionConnected: false,
      serverConfig: {
        navidromeUrl: "https://navidrome.example.com",
        username: "demo",
        password: "super-secret-password",
        companionUrl: "",
        demoMode: false,
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (gamifyPluginRegistry.listPlugins().some((p) => p.id === SAMPLE_EXTERNAL_PLUGIN.id)) {
      gamifyPluginRegistry.unregisterPlugin(SAMPLE_EXTERNAL_PLUGIN.id);
    }
  });

  describe("Manifest parsing (declarative v2 fields)", () => {
    it("parses valid externalService, settingsSchema, and actions with zero JS execution", () => {
      const parsed = parseLocalPluginManifest({
        id: "sidecar-bridge",
        name: "Sidecar Bridge",
        version: "2.0.0",
        permissions: ["events", "ui-slots", "unsafe-eval"],
        externalService: {
          baseUrl: "https://sidecar.example.com",
          healthPath: "/healthz",
          authHeader: "X-Sidecar-Token",
        },
        settingsSchema: [
          { key: "baseUrl", label: "Base URL", type: "url", defaultValue: "https://sidecar.example.com" },
          { key: "token", label: "Token", type: "secret" },
          { key: "invalidField", label: "Bad", type: "script" },
        ],
        actions: [
          {
            id: "ping-track",
            label: "Ping Track",
            slot: "track-menu",
            method: "POST",
            path: "/track",
            payloadTemplate: { title: "{{track.title}}" },
          },
          {
            id: "bad-action",
            label: "Bad Slot",
            slot: "eval-slot",
            method: "DELETE",
            path: "/danger",
          },
        ],
      });

      expect(parsed.ok).toBe(true);
      expect(parsed.input?.permissions).toEqual(["events", "ui-slots"]);
      expect(parsed.input?.externalService).toEqual({
        baseUrl: "https://sidecar.example.com",
        healthPath: "/healthz",
        authHeader: "X-Sidecar-Token",
      });
      expect(parsed.input?.settingsSchema).toHaveLength(2);
      expect(parsed.input?.actions).toHaveLength(1);
      expect(parsed.input?.actions?.[0].id).toBe("ping-track");
    });

    it("rejects manifests whose externalService.baseUrl targets blocked SSRF/metadata/scheme URLs", () => {
      const metadataAttempt = parseLocalPluginManifest({
        id: "bad-meta",
        name: "Bad Meta",
        version: "1.0.0",
        externalService: { baseUrl: "http://169.254.169.254/latest/meta-data/" },
      });
      expect(metadataAttempt.ok).toBe(false);
      expect(metadataAttempt.error).toMatch(/externalService\.baseUrl/i);

      const fileAttempt = parseLocalPluginManifest({
        id: "bad-file",
        name: "Bad File",
        version: "1.0.0",
        externalService: { baseUrl: "file:///etc/passwd" },
      });
      expect(fileAttempt.ok).toBe(false);
    });

    it("preserves externalService, settingsSchema, and actions during discoverCompanionPlugins", async () => {
      const registry = new GamifyPluginRegistry();
      const mockFetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            plugins: [
              {
                id: "companion-ext",
                name: "Companion External",
                version: "2.1.0",
                externalService: { baseUrl: "https://api.partner.example.com", healthPath: "/ok" },
                settingsSchema: [{ key: "enabled", label: "Enable", type: "toggle", defaultValue: false }],
                actions: [
                  {
                    id: "sync",
                    label: "Sync Album",
                    slot: "album-menu",
                    method: "POST",
                    path: "/sync",
                    payloadTemplate: { album: "{{album.name}}" },
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as unknown as typeof fetch;

      const discovered = await registry.discoverCompanionPlugins("https://companion.example.com", {
        fetchImpl: mockFetch,
      });
      expect(discovered).toHaveLength(1);
      expect(discovered[0].externalService?.baseUrl).toBe("https://api.partner.example.com");
      expect(discovered[0].settingsSchema).toHaveLength(1);
      expect(discovered[0].actions?.[0].slot).toBe("album-menu");
    });
  });

  describe("validateExternalPluginUrl SSRF, scheme & metadata protection", () => {
    it("allows explicit HTTPS public URLs and loopback/LAN HTTP URLs", () => {
      expect(validateExternalPluginUrl("https://api.example.com/v1/").valid).toBe(true);
      expect(validateExternalPluginUrl("https://api.example.com/v1/").normalizedUrl).toBe(
        "https://api.example.com/v1"
      );
      expect(validateExternalPluginUrl("http://localhost:8080").valid).toBe(true);
      expect(validateExternalPluginUrl("http://127.0.0.1:9000").valid).toBe(true);
      expect(validateExternalPluginUrl("http://[::1]:8080").valid).toBe(true);
      expect(validateExternalPluginUrl("http://192.168.1.50:8000").valid).toBe(true);
      expect(validateExternalPluginUrl("http://10.0.0.12:3000").valid).toBe(true);
      expect(validateExternalPluginUrl("http://172.16.0.4:4000").valid).toBe(true);
      expect(validateExternalPluginUrl("http://172.31.255.1:4000").valid).toBe(true);
      expect(validateExternalPluginUrl("http://music-sidecar.local:8080").valid).toBe(true);
    });

    it("blocks cloud metadata, link-local, non-http(s) schemes, credentials-in-URL, and public plain HTTP", () => {
      const blockedCases = [
        "http://169.254.169.254/latest/meta-data/",
        "https://169.254.169.254/",
        "http://169.254.10.20:8080",
        "http://metadata.google.internal/computeMetadata/v1/",
        "https://metadata.google.internal/",
        "http://[fe80::1]:8080",
        "http://[::ffff:169.254.169.254]/",
        "http://[fd00:ec2::254]/",
        "http://0.0.0.0:8080",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "ftp://files.example.com/plugin",
        "https://user:pass@api.example.com",
        "http://admin@localhost:8080",
        "http://public.example.com/api",
        "http://172.32.0.1:8080",
        "",
        "not-a-url",
      ];

      for (const candidate of blockedCases) {
        const res = validateExternalPluginUrl(candidate);
        expect(res.valid, `Expected URL to be blocked: ${candidate}`).toBe(false);
        expect(res.reason).toBeTruthy();
      }
    });
  });

  describe("Per-plugin settings persistence (gamify_plugin_settings_v1)", () => {
    it("merges schema defaults, persists per-plugin values, and resets cleanly", () => {
      const schema = SAMPLE_EXTERNAL_PLUGIN.settingsSchema;
      const initial = loadPluginSettings("plugin-a", schema);
      expect(initial).toEqual({
        baseUrl: "http://127.0.0.1:8787",
        apiKey: "",
        username: "audiophile",
        autoSubmit: true,
        mode: "realtime",
      });

      expect(
        savePluginSettings("plugin-a", {
          baseUrl: "http://192.168.1.9:8787",
          apiKey: "tok-123",
          username: "gami",
          autoSubmit: false,
          mode: "batch",
        })
      ).toBe(true);
      expect(savePluginSettings("plugin-b", { username: "other" })).toBe(true);

      const raw = JSON.parse(localStorage.getItem(PLUGIN_SETTINGS_STORAGE_KEY) || "{}");
      expect(raw["plugin-a"].apiKey).toBe("tok-123");
      expect(raw["plugin-b"].username).toBe("other");

      const reloaded = loadPluginSettings("plugin-a", schema);
      expect(reloaded.username).toBe("gami");
      expect(reloaded.autoSubmit).toBe(false);
      expect(reloaded.mode).toBe("batch");

      const afterReset = resetPluginSettings("plugin-a", schema);
      expect(afterReset.username).toBe("audiophile");
      expect(afterReset.autoSubmit).toBe(true);
      // plugin-b remains untouched
      expect(loadPluginSettings("plugin-b").username).toBe("other");
    });
  });

  describe("Safe payload template interpolation", () => {
    it("replaces allowlisted track, album, and artist tokens and neutralizes unknown tokens", () => {
      const output = interpolatePluginPayload(
        {
          summary: "{{track.title}} by {{track.artist}}",
          album: "{{album.name}}",
          artist: "{{artist.name}}",
          unsafe: "{{constructor.name}}|{{__proto__.polluted}}|{{unknown.key}}",
        },
        {
          track: { title: "Midnight City", artist: "M83" },
          album: { name: "Hurry Up, We're Dreaming" },
          artist: { name: "M83" },
        }
      );

      expect(output).toEqual({
        summary: "Midnight City by M83",
        album: "Hurry Up, We're Dreaming",
        artist: "M83",
        unsafe: "||",
      });
    });
  });

  describe("invokeExternalPluginAction security & credential isolation", () => {
    it("invokes direct external service with redirect:'error', credentials:'omit', AbortSignal, and ZERO Navidrome/Companion auth header leaks", async () => {
      const registry = new GamifyPluginRegistry();
      registry.registerPlugin(SAMPLE_EXTERNAL_PLUGIN);
      savePluginSettings(SAMPLE_EXTERNAL_PLUGIN.id, {
        baseUrl: "http://127.0.0.1:8787",
        apiKey: "plugin-only-secret",
      });

      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe("http://127.0.0.1:8787/v1/submit");
        expect(init?.method).toBe("POST");
        expect(init?.redirect).toBe("error");
        expect(init?.credentials).toBe("omit");
        expect(init?.signal).toBeInstanceOf(AbortSignal);

        const headers = (init?.headers ?? {}) as Record<string, string>;
        // Plugin's own declared header with plugin's own secret IS allowed
        expect(headers["X-Plugin-Key"]).toBe("plugin-only-secret");
        // ZERO Navidrome / Companion credentials may ever leak
        expect(headers["X-Emify-User"]).toBeUndefined();
        expect(headers["X-Emify-Token"]).toBeUndefined();
        expect(headers["X-Emify-Password"]).toBeUndefined();
        expect(headers["X-Navidrome-Auth"]).toBeUndefined();
        expect(headers["Authorization"]).toBeUndefined();
        expect(headers["Cookie"]).toBeUndefined();

        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({
          title: "Starboy",
          artist: "The Weeknd",
          album: "Starboy",
          artistDisplay: "The Weeknd",
        });

        return new Response(JSON.stringify({ accepted: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const result = await invokeExternalPluginAction(
        SAMPLE_EXTERNAL_PLUGIN.id,
        "submit-now-playing",
        {
          track: { title: "Starboy", artist: "The Weeknd" },
          album: { name: "Starboy" },
          artist: { name: "The Weeknd" },
        },
        {
          // Even if caller mistakenly passes companionHeaders without companionBase, they MUST NEVER be forwarded
          companionHeaders: {
            "X-Emify-User": "demo",
            "X-Emify-Token": "navidrome-token-123",
            Authorization: "Bearer super-secret-companion-jwt",
          },
          fetchImpl: mockFetch,
          registry,
        }
      );

      expect(result.ok).toBe(true);
      expect(result.viaCompanion).toBe(false);
      expect(result.data).toEqual({ accepted: true });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("blocks SSRF override URLs and disabled plugins before making any fetch call", async () => {
      const registry = new GamifyPluginRegistry();
      registry.registerPlugin(SAMPLE_EXTERNAL_PLUGIN);
      const mockFetch = vi.fn() as unknown as typeof fetch;

      // Saved override targeting cloud metadata -> blocked with 0 fetch calls
      savePluginSettings(SAMPLE_EXTERNAL_PLUGIN.id, {
        baseUrl: "http://169.254.169.254",
      });
      const ssrfRes = await invokeExternalPluginAction(
        SAMPLE_EXTERNAL_PLUGIN.id,
        "fetch-status",
        {},
        { fetchImpl: mockFetch, registry }
      );
      expect(ssrfRes.ok).toBe(false);
      expect(ssrfRes.error).toMatch(/blocked/i);
      expect(mockFetch).not.toHaveBeenCalled();

      // Disabled plugin -> blocked with 0 fetch calls
      savePluginSettings(SAMPLE_EXTERNAL_PLUGIN.id, {
        baseUrl: "http://127.0.0.1:8787",
      });
      registry.setPluginEnabled(SAMPLE_EXTERNAL_PLUGIN.id, false);
      const disabledRes = await invokeExternalPluginAction(
        SAMPLE_EXTERNAL_PLUGIN.id,
        "fetch-status",
        {},
        { fetchImpl: mockFetch, registry }
      );
      expect(disabledRes.ok).toBe(false);
      expect(disabledRes.error).toMatch(/disabled/i);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("routes through Companion POST /api/v1/plugins/:id/invoke when companionBase is provided", async () => {
      const registry = new GamifyPluginRegistry();
      registry.registerPlugin(SAMPLE_EXTERNAL_PLUGIN);

      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe(
          "https://companion.example.com/api/v1/plugins/listenbrainz-sidecar/invoke"
        );
        expect(init?.method).toBe("POST");
        expect(init?.redirect).toBe("error");
        const headers = (init?.headers ?? {}) as Record<string, string>;
        expect(headers["X-Emify-User"]).toBe("demo");
        const body = JSON.parse(String(init?.body));
        expect(body.actionId).toBe("submit-now-playing");
        expect(body.path).toBe("/v1/submit");
        expect(body.payload.title).toBe("Get Lucky");
        return new Response(JSON.stringify({ proxied: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const res = await invokeExternalPluginAction(
        SAMPLE_EXTERNAL_PLUGIN.id,
        "submit-now-playing",
        { track: { title: "Get Lucky", artist: "Daft Punk" } },
        {
          companionBase: "https://companion.example.com/",
          companionHeaders: { "X-Emify-User": "demo" },
          fetchImpl: mockFetch,
          registry,
        }
      );

      expect(res.ok).toBe(true);
      expect(res.viaCompanion).toBe(true);
      expect(res.data).toEqual({ proxied: true });
    });
  });

  describe("ExternalPluginSettingsForm & SettingsModal wiring", () => {
    it("renders settingsSchema fields, permission badges, saves/resets settings, and tests health endpoint", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

      render(createElement(ExternalPluginSettingsForm, { plugin: SAMPLE_EXTERNAL_PLUGIN }));

      expect(screen.getByTestId(`external-plugin-settings-${SAMPLE_EXTERNAL_PLUGIN.id}`)).toBeTruthy();
      expect(screen.getByText("events")).toBeTruthy();
      expect(screen.getByText("companion-proxy")).toBeTruthy();

      const profileInput = screen.getByLabelText("Profile Name") as HTMLInputElement;
      expect(profileInput.value).toBe("audiophile");
      fireEvent.change(profileInput, { target: { value: "dj-pro" } });

      fireEvent.click(screen.getByTestId(`external-plugin-save-btn-${SAMPLE_EXTERNAL_PLUGIN.id}`));
      expect(loadPluginSettings(SAMPLE_EXTERNAL_PLUGIN.id, SAMPLE_EXTERNAL_PLUGIN.settingsSchema).username).toBe(
        "dj-pro"
      );

      fireEvent.click(screen.getByTestId(`external-plugin-test-btn-${SAMPLE_EXTERNAL_PLUGIN.id}`));
      await waitFor(() => {
        expect(
          screen.getByTestId(`external-plugin-test-result-${SAMPLE_EXTERNAL_PLUGIN.id}`).textContent
        ).toMatch(/Connected/i);
      });

      expect(fetchSpy).toHaveBeenCalledWith(
        "http://127.0.0.1:8787/api/health",
        expect.objectContaining({
          method: "GET",
          credentials: "omit",
          redirect: "error",
        })
      );

      fireEvent.click(screen.getByTestId(`external-plugin-reset-btn-${SAMPLE_EXTERNAL_PLUGIN.id}`));
      expect((screen.getByLabelText("Profile Name") as HTMLInputElement).value).toBe("audiophile");
    });

    it("renders ExternalPluginSettingsForm inside SettingsModal for installed external plugins", () => {
      gamifyPluginRegistry.registerPlugin(SAMPLE_EXTERNAL_PLUGIN);
      render(createElement(SettingsModal, { open: true, onClose: () => {} }));

      expect(
        screen.getByTestId(`external-plugin-settings-${SAMPLE_EXTERNAL_PLUGIN.id}`)
      ).toBeTruthy();
    });
  });
});
