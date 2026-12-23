import { createElement } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudioOutputPickerButton } from "../components/AudioOutputPopover";
import { SettingsModal } from "../components/SettingsModal";
import {
  clearPluginBundleCache,
  computeSha256Hex,
  fetchCompanionPluginBundle,
  fetchCompanionPluginCatalog,
  GamifyPluginRegistry,
  gamifyPluginRegistry,
  installCompanionPlugin,
  uninstallCompanionPlugin,
  verifyBundleSha256,
} from "../lib/pluginRegistry";
import {
  fetchSendSpinDevices,
  pairSendSpinDevice,
  registerSendSpinPlugin,
  routeStreamToSendSpin,
  SENDSPIN_PLUGIN_ID,
} from "../plugins/sendspinPlugin";
import {
  PICARD_TAGGER_PLUGIN_ID,
  registerPicardTaggerPlugin,
} from "../plugins/picardTaggerPlugin";
import { useEmifyStore } from "../store/useEmifyStore";

const FAKE_SHA = "a".repeat(64);
const ALT_SHA = "b".repeat(64);

describe("Wave 2 Frontend: Companion Plugin Hub & Opt-In SendSpin", () => {
  beforeEach(() => {
    localStorage.clear();
    clearPluginBundleCache();
    useEmifyStore.setState({
      settingsModalOpen: false,
      companionConnected: false,
      serverConfig: {
        navidromeUrl: "https://navidrome.example.com",
        username: "demo",
        password: "secret",
        companionUrl: "",
        demoMode: false,
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    gamifyPluginRegistry.setPluginEnabled(SENDSPIN_PLUGIN_ID, false);
    const existing = gamifyPluginRegistry.listPlugins().find((p) => p.id === "custom-demo");
    if (existing) {
      gamifyPluginRegistry.unregisterPlugin("custom-demo");
    }
  });

  describe("pluginRegistry Companion Plugin Hub client", () => {
    it("syncs installed Companion plugins cleanly while keeping picard-tagger built-in and sendspin defaultEnabled: false", async () => {
      const registry = new GamifyPluginRegistry();
      registerPicardTaggerPlugin(registry);
      registerSendSpinPlugin(registry);

      expect(registry.isPluginEnabled(PICARD_TAGGER_PLUGIN_ID)).toBe(true);
      expect(registry.isPluginEnabled(SENDSPIN_PLUGIN_ID)).toBe(false);

      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe("https://companion.example.com/api/v1/plugins");
        expect((init?.headers as Record<string, string>)["X-Emify-User"]).toBe("demo");
        return new Response(
          JSON.stringify({
            plugins: [
              {
                id: "picard-tagger",
                name: "Tag Studio (Picard)",
                version: "2.7.0",
                enabled: true,
                installState: "builtin",
                origin: "official",
                sha256: FAKE_SHA,
                capabilities: ["musicbrainz-tagger"],
              },
              {
                id: "sendspin",
                name: "SendSpin Multi-Room Audio",
                version: "1.0.0",
                enabled: true,
                installState: "installed",
                origin: "official",
                sha256: ALT_SHA,
                capabilities: ["sendspin"],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as unknown as typeof fetch;

      await registry.discoverCompanionPlugins("https://companion.example.com/", {
        fetchImpl: mockFetch,
        headers: { "X-Emify-User": "demo" },
      });

      const picard = registry.listPlugins().find((p) => p.id === PICARD_TAGGER_PLUGIN_ID)!;
      expect(picard.builtin).toBe(true);
      expect(picard.source).toBe("builtin");
      expect(picard.installState).toBe("builtin");
      expect(picard.origin).toBe("official");
      expect(picard.sha256).toBe(FAKE_SHA);

      const sendspin = registry.listPlugins().find((p) => p.id === SENDSPIN_PLUGIN_ID)!;
      expect(sendspin.source).toBe("companion");
      expect(sendspin.installState).toBe("installed");
      expect(sendspin.origin).toBe("official");
      expect(sendspin.sha256).toBe(ALT_SHA);
      // Opt-in guarantee even when Companion lists it installed
      expect(registry.isPluginEnabled(SENDSPIN_PLUGIN_ID)).toBe(false);
    });

    it("fetches plugin catalog with auth headers via GET /api/v1/plugins/catalog", async () => {
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe("https://companion.example.com/api/v1/plugins/catalog");
        expect((init?.headers as Record<string, string>)["X-Emify-User"]).toBe("demo");
        return new Response(
          JSON.stringify({
            catalog: [
              {
                id: "sendspin",
                name: "SendSpin Multi-Room Audio",
                version: "1.0.0",
                description: "Pure-Rust SendSpin speakers",
                origin: "official",
                source: "companion",
                permissions: ["companion-proxy", "ui-slots"],
                capabilities: ["sendspin"],
                endpoints: ["/api/v1/sendspin/devices"],
                sha256: FAKE_SHA,
                installState: "available",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as unknown as typeof fetch;

      const items = await fetchCompanionPluginCatalog(
        "https://companion.example.com/",
        { "X-Emify-User": "demo" },
        { fetchImpl: mockFetch }
      );

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(items).toHaveLength(1);
      expect(items[0].id).toBe("sendspin");
      expect(items[0].origin).toBe("official");
      expect(items[0].permissions).toEqual(["companion-proxy", "ui-slots"]);
      expect(items[0].installState).toBe("available");
    });

    it("installs a plugin, enforces acceptPermissions, and uninstalls safely", async () => {
      const registry = new GamifyPluginRegistry();
      registerPicardTaggerPlugin(registry);

      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/v1/plugins/install") && init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          expect(body.acceptPermissions).toBe(true);
          expect(body.catalogId).toBe("custom-demo");
          return new Response(
            JSON.stringify({
              sha256: FAKE_SHA,
              plugin: {
                id: "custom-demo",
                name: "Custom Demo",
                version: "1.2.0",
                description: "Demo companion plugin",
                source: "companion",
                origin: "official",
                installState: "installed",
                permissions: ["companion-proxy"],
                sha256: FAKE_SHA,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.endsWith("/api/v1/plugins/custom-demo") && init?.method === "DELETE") {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.endsWith("/api/v1/plugins/picard-tagger") && init?.method === "DELETE") {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response("unexpected", { status: 500 });
      }) as unknown as typeof fetch;

      // Rejects when acceptPermissions is false with ZERO network requests
      const rejected = await installCompanionPlugin(
        "https://companion.example.com",
        {},
        { catalogId: "custom-demo", acceptPermissions: false },
        { fetchImpl: mockFetch, registry }
      );
      expect(rejected.ok).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();

      // Installs when accepted and registers into registry immediately
      const installed = await installCompanionPlugin(
        "https://companion.example.com",
        { "X-Emify-User": "demo" },
        { catalogId: "custom-demo", acceptPermissions: true },
        { fetchImpl: mockFetch, registry }
      );
      expect(installed.ok).toBe(true);
      expect(installed.sha256).toBe(FAKE_SHA);
      expect(registry.listPlugins().some((p) => p.id === "custom-demo")).toBe(true);

      // Path-traversal IDs are rejected before calling fetch
      const callsBefore = (mockFetch as ReturnType<typeof vi.fn>).mock.calls.length;
      const traversal = await uninstallCompanionPlugin(
        "https://companion.example.com",
        {},
        "../etc/passwd",
        { fetchImpl: mockFetch, registry }
      );
      expect(traversal.ok).toBe(false);
      expect((mockFetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBefore);

      // Uninstalls non-builtin plugin and removes from registry
      const uninstalled = await uninstallCompanionPlugin(
        "https://companion.example.com",
        {},
        "custom-demo",
        { fetchImpl: mockFetch, registry }
      );
      expect(uninstalled.ok).toBe(true);
      expect(registry.listPlugins().some((p) => p.id === "custom-demo")).toBe(false);

      // Never unregisters builtin picard-tagger
      await uninstallCompanionPlugin(
        "https://companion.example.com",
        {},
        PICARD_TAGGER_PLUGIN_ID,
        { fetchImpl: mockFetch, registry }
      );
      expect(registry.listPlugins().some((p) => p.id === PICARD_TAGGER_PLUGIN_ID)).toBe(true);
    });

    it("verifies bundle SHA-256 with WebCrypto, rejects mismatches, and caches ETag 304", async () => {
      const payloadText = JSON.stringify({
        manifest: { id: "sendspin", name: "SendSpin", version: "1.0.0" },
        uiSlots: [],
      });
      const expectedHex = await computeSha256Hex(payloadText);

      // Direct helper check
      if (expectedHex) {
        const okCheck = await verifyBundleSha256(payloadText, expectedHex);
        expect(okCheck.verified).toBe(true);
        expect(okCheck.skipped).toBe(false);

        const badCheck = await verifyBundleSha256(payloadText + " ", expectedHex);
        expect(badCheck.verified).toBe(false);
        expect(badCheck.skipped).toBe(false);
      }

      const etag = `"sha256-${expectedHex ?? FAKE_SHA}"`;
      let callCount = 0;
      const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        callCount += 1;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (callCount === 1) {
          return new Response(payloadText, {
            status: 200,
            headers: { "Content-Type": "application/json", ETag: etag },
          });
        }
        if (callCount === 2) {
          expect(headers["If-None-Match"]).toBe(etag);
          return new Response(null, { status: 304, headers: { ETag: etag } });
        }
        // 3rd call returns tampered content
        return new Response(payloadText + " ", {
          status: 200,
          headers: { "Content-Type": "application/json", ETag: `"sha256-${ALT_SHA}"` },
        });
      }) as unknown as typeof fetch;

      // 1st call: valid bundle + SHA-256 match
      const first = await fetchCompanionPluginBundle(
        "https://companion.example.com",
        {},
        "sendspin",
        undefined,
        { fetchImpl: mockFetch, expectedSha256: expectedHex ?? undefined }
      );
      expect(first.ok).toBe(true);
      expect(first.etag).toBe(etag);
      expect(first.bundle?.manifest.id).toBe("sendspin");

      // 2nd call: automatic ETag If-None-Match -> 304 returns cached bundle
      const second = await fetchCompanionPluginBundle(
        "https://companion.example.com",
        {},
        "sendspin",
        undefined,
        { fetchImpl: mockFetch }
      );
      expect(second.ok).toBe(true);
      expect(second.notModified).toBe(true);
      expect(second.status).toBe(304);
      expect(second.bundle?.manifest.id).toBe("sendspin");

      // 3rd call: tampered content MUST be rejected when WebCrypto is available
      if (expectedHex) {
        const third = await fetchCompanionPluginBundle(
          "https://companion.example.com",
          {},
          "sendspin",
          undefined,
          { fetchImpl: mockFetch, expectedSha256: expectedHex }
        );
        expect(third.ok).toBe(false);
        expect(third.sha256Verified).toBe(false);
        expect(third.error).toMatch(/SHA-256/i);
      }
    });
  });

  describe("sendspinPlugin opt-in zero-network guarantee", () => {
    it("is registered as defaultEnabled: false, source: companion", () => {
      const registry = new GamifyPluginRegistry();
      registerSendSpinPlugin(registry);
      const manifest = registry.listPlugins().find((p) => p.id === SENDSPIN_PLUGIN_ID)!;
      expect(manifest).toBeTruthy();
      expect(manifest.defaultEnabled).toBe(false);
      expect(manifest.source).toBe("companion");
      expect(registry.isPluginEnabled(SENDSPIN_PLUGIN_ID)).toBe(false);
    });

    it("verifies CanonicalPluginPack SHA-256 against an outer PluginBundle envelope and fails closed when tampered", async () => {
      const canonicalPack = {
        id: "sendspin",
        name: "SendSpin Multi-Room Audio",
        version: "1.0.0",
        description: "Opt-in SendSpin speakers",
        origin: "official",
        source: "companion",
        permissions: ["companion-proxy", "ui-slots"],
        capabilities: ["sendspin"],
        endpoints: ["/api/v1/sendspin/devices"],
        uiSlots: [],
      };
      const canonicalHex = await computeSha256Hex(JSON.stringify(canonicalPack));
      const envelope = JSON.stringify({
        manifest: {
          id: canonicalPack.id,
          name: canonicalPack.name,
          version: canonicalPack.version,
          description: canonicalPack.description,
          origin: canonicalPack.origin,
          source: canonicalPack.source,
          permissions: canonicalPack.permissions,
          capabilities: canonicalPack.capabilities,
          endpoints: canonicalPack.endpoints,
          installState: "installed",
        },
        uiSlots: canonicalPack.uiSlots,
        capabilities: canonicalPack.capabilities,
        endpoints: canonicalPack.endpoints,
        sha256: canonicalHex ?? FAKE_SHA,
      });

      const tamperedEnvelope = JSON.stringify({
        ...JSON.parse(envelope),
        capabilities: ["sendspin", "tampered"],
      });

      let call = 0;
      const mockFetch = vi.fn(async () => {
        call += 1;
        return new Response(call === 1 ? envelope : tamperedEnvelope, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const valid = await fetchCompanionPluginBundle(
        "https://companion.example.com",
        {},
        "sendspin",
        undefined,
        { fetchImpl: mockFetch, expectedSha256: canonicalHex ?? undefined }
      );
      expect(valid.ok).toBe(true);
      expect(valid.sha256Verified).toBe(true);

      if (canonicalHex) {
        const tampered = await fetchCompanionPluginBundle(
          "https://companion.example.com",
          {},
          "sendspin",
          undefined,
          { fetchImpl: mockFetch, expectedSha256: canonicalHex }
        );
        expect(tampered.ok).toBe(false);
        expect(tampered.sha256Verified).toBe(false);
      }
    });

    it("makes ZERO network calls when disabled and invokes Companion endpoints with canonical shapes when enabled", async () => {
      const registry = new GamifyPluginRegistry();
      registerSendSpinPlugin(registry);
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/v1/sendspin/devices")) {
          return new Response(
            JSON.stringify({
              enabled: true,
              devices: [{ id: "spk-1", name: "Living Room", paired: false, codecSupport: ["flac", "pcm"] }],
            }),
            { status: 200 }
          );
        }
        if (url.endsWith("/api/v1/sendspin/pair")) {
          const body = JSON.parse(String(init?.body));
          expect(body.deviceId).toBe("spk-1");
          expect(body.deviceName).toBe("Living Room");
          expect(body.name).toBeUndefined();
          return new Response(JSON.stringify({ paired: true }), { status: 200 });
        }
        if (url.endsWith("/api/v1/sendspin/stream")) {
          const body = JSON.parse(String(init?.body));
          expect(body.deviceId).toBe("spk-1");
          expect(body.title).toBe("Test Track");
          expect(body.trackUrl).toBe("https://music.example.com/t1.flac");
          expect(body.positionMs).toBe(12500);
          expect(body.state).toBe("paused");
          expect(body.positionSecs).toBeUndefined();
          expect(body.playing).toBeUndefined();
          return new Response(JSON.stringify({ routed: true }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      // Disabled -> zero network calls
      const devDisabled = await fetchSendSpinDevices(
        "https://companion.example.com",
        {},
        { fetchImpl: mockFetch, registry }
      );
      expect(devDisabled).toEqual({ enabled: false, devices: [] });

      const pairDisabled = await pairSendSpinDevice(
        "https://companion.example.com",
        {},
        { deviceId: "spk-1", name: "Living Room" },
        { fetchImpl: mockFetch, registry }
      );
      expect(pairDisabled.ok).toBe(false);
      expect(pairDisabled.enabled).toBe(false);

      const streamDisabled = await routeStreamToSendSpin(
        "https://companion.example.com",
        {},
        { deviceId: "spk-1", trackId: "t1" },
        { fetchImpl: mockFetch, registry }
      );
      expect(streamDisabled.ok).toBe(false);
      expect(streamDisabled.enabled).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();

      // Enable -> calls endpoints with normalized canonical backend payloads
      registry.setPluginEnabled(SENDSPIN_PLUGIN_ID, true);
      const devEnabled = await fetchSendSpinDevices(
        "https://companion.example.com",
        { "X-Emify-User": "demo" },
        { fetchImpl: mockFetch, registry }
      );
      expect(devEnabled.enabled).toBe(true);
      expect(devEnabled.devices).toHaveLength(1);

      const pairEnabled = await pairSendSpinDevice(
        "https://companion.example.com",
        {},
        { deviceId: "spk-1", name: "Living Room" },
        { fetchImpl: mockFetch, registry }
      );
      expect(pairEnabled.ok).toBe(true);

      const streamEnabled = await routeStreamToSendSpin(
        "https://companion.example.com",
        {},
        {
          deviceId: "spk-1",
          trackId: "t1",
          title: "Test Track",
          trackUrl: "https://music.example.com/t1.flac",
          positionSecs: 12.5,
          playing: false,
        },
        { fetchImpl: mockFetch, registry }
      );
      expect(streamEnabled.ok).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });
  });

  describe("SettingsModal Plugins & Extensions Hub UI", () => {
    it("renders Installed and Plugin Hub tabs, catalog cards, permission badges, and custom URL trust consent", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/api/v1/plugins")) {
          return new Response(
            JSON.stringify({
              plugins: [
                {
                  id: "custom-demo",
                  name: "Custom Demo Plugin",
                  version: "1.0.0",
                  description: "Synced Companion plugin",
                  enabled: true,
                  installState: "installed",
                  origin: "custom",
                  source: "companion",
                  sha256: FAKE_SHA,
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.endsWith("/api/v1/plugins/catalog")) {
          return new Response(
            JSON.stringify({
              catalog: [
                {
                  id: "sendspin",
                  name: "SendSpin Multi-Room Audio",
                  version: "1.0.0",
                  description: "Opt-in SendSpin speakers",
                  origin: "official",
                  source: "companion",
                  permissions: ["companion-proxy", "ui-slots"],
                  capabilities: ["sendspin"],
                  endpoints: ["/api/v1/sendspin/devices"],
                  sha256: ALT_SHA,
                  installState: "available",
                },
                {
                  id: "picard-tagger",
                  name: "Picard Tagger",
                  version: "2.0.0",
                  description: "Tag studio",
                  origin: "official",
                  source: "builtin",
                  permissions: ["companion-proxy"],
                  capabilities: ["tagger"],
                  endpoints: [],
                  installState: "builtin",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.endsWith("/api/v1/plugins/install") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              sha256: ALT_SHA,
              plugin: {
                id: "sendspin",
                name: "SendSpin Multi-Room Audio",
                version: "1.0.0",
                source: "companion",
                origin: "official",
                installState: "installed",
                sha256: ALT_SHA,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("{}", { status: 200 });
      });

      useEmifyStore.setState({
        settingsModalOpen: true,
        companionConnected: true,
        serverConfig: {
          navidromeUrl: "https://navidrome.example.com",
          username: "demo",
          password: "secret",
          companionUrl: "https://companion.example.com",
          demoMode: false,
        },
      });

      render(createElement(SettingsModal, { open: true, onClose: () => {} }));

      // Wait for Installed tab to render synced custom plugin with origin, SHA-256 badge & uninstall button
      expect(screen.getByRole("tab", { name: /Installed/i })).toBeTruthy();
      expect(screen.getByRole("tab", { name: /Plugin Hub \(Companion\/GCI\)/i })).toBeTruthy();
      await waitFor(() => {
        expect(screen.getByText("Custom Demo Plugin")).toBeTruthy();
      });
      expect(screen.getByRole("button", { name: "Uninstall Custom Demo Plugin" })).toBeTruthy();
      expect(screen.getByText(`${FAKE_SHA.slice(0, 12)}…`)).toBeTruthy();

      // Switch to Plugin Hub tab
      fireEvent.click(screen.getByRole("tab", { name: /Plugin Hub \(Companion\/GCI\)/i }));
      await waitFor(() => {
        expect(screen.getByTestId("catalog-card-sendspin")).toBeTruthy();
      });
      expect(screen.getByTestId("catalog-card-picard-tagger")).toBeTruthy();
      expect(screen.getByText("ui-slots")).toBeTruthy();

      // Expand Install from URL / .gpkg panel and verify consent gate
      fireEvent.click(screen.getByRole("button", { name: /Install from URL \/ \.gpkg/i }));
      expect(screen.getByTestId("custom-plugin-install-panel")).toBeTruthy();
      expect(screen.getByText("Third-Party Trust Warning")).toBeTruthy();

      const submitBtn = screen.getByRole("button", { name: /Install Custom Plugin/i }) as HTMLButtonElement;
      expect(submitBtn.disabled).toBe(true);

      fireEvent.change(screen.getByLabelText(/Manifest \/ \.gpkg URL/i), {
        target: { value: "https://plugins.example.com/demo.json" },
      });
      expect(submitBtn.disabled).toBe(true);

      fireEvent.click(screen.getByTestId("custom-plugin-consent"));
      expect(submitBtn.disabled).toBe(false);

      expect(fetchSpy).toHaveBeenCalled();
    });
  });

  describe("AudioOutputPopover SendSpin section gating", () => {
    it("renders nothing extra and makes zero SendSpin network calls when disabled", () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      useEmifyStore.setState({
        companionConnected: true,
        serverConfig: {
          navidromeUrl: "https://navidrome.example.com",
          username: "demo",
          password: "secret",
          companionUrl: "https://companion.example.com",
          demoMode: false,
        },
      });
      gamifyPluginRegistry.setPluginEnabled(SENDSPIN_PLUGIN_ID, false);

      render(createElement(AudioOutputPickerButton));
      fireEvent.click(screen.getByRole("button", { name: /Audio output and connected devices/i }));

      expect(screen.queryByTestId("sendspin-speakers-section")).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("renders SendSpin Speakers section with codecSupport and guards missing streamUrl when enabled", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(
          JSON.stringify({
            enabled: true,
            devices: [{ id: "spk-kitchen", name: "Kitchen Speaker", paired: false, codecSupport: ["flac", "pcm"] }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      useEmifyStore.setState({
        companionConnected: true,
        currentTrack: null,
        serverConfig: {
          navidromeUrl: "https://navidrome.example.com",
          username: "demo",
          password: "secret",
          companionUrl: "https://companion.example.com",
          demoMode: false,
        },
      });
      gamifyPluginRegistry.setPluginEnabled(SENDSPIN_PLUGIN_ID, true);

      render(createElement(AudioOutputPickerButton));
      fireEvent.click(screen.getByRole("button", { name: /Audio output and connected devices/i }));

      await waitFor(() => {
        expect(screen.getByTestId("sendspin-speakers-section")).toBeTruthy();
        expect(screen.getByText("Kitchen Speaker")).toBeTruthy();
        expect(screen.getByText(/FLAC/)).toBeTruthy();
      });
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://companion.example.com/api/v1/sendspin/devices",
        expect.any(Object)
      );

      // Clicking Select without a streamable track URL must NOT issue POST /api/v1/sendspin/stream
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });
});
