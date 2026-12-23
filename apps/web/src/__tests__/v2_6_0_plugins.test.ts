import { createElement } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PluginSlotRenderer } from "../components/PluginSlotRenderer";
import {
  ENABLED_PLUGINS_STORAGE_KEY,
  GamifyPluginRegistry,
  gamifyPluginRegistry,
} from "../lib/pluginRegistry";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "trk-plug-1",
    title: "Neon Pulse",
    artist: "Synth Runner",
    album: "Midnight Grid",
    durationSecs: 205,
    plays: 4,
    palette: ["#6366f1", "#4c1d95", "#0f1018"],
    source: "navidrome",
    ...overrides,
  };
}

describe("v2.6.0 Modular Plugin Architecture (plugin-core)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  describe("GamifyPluginRegistry toggle persistence & lifecycle", () => {
    it("respects defaultEnabled: false, persists toggles to localStorage, and notifies subscribers", () => {
      const registry = new GamifyPluginRegistry();
      let activations = 0;
      let deactivations = 0;
      let subscriberCalls = 0;

      const unsub = registry.subscribe(() => {
        subscriberCalls += 1;
      });

      const ok = registry.registerPlugin({
        id: "sample-tagger",
        name: "Sample Metadata Tagger",
        version: "2.6.0",
        description: "Tag local tracks with metadata",
        builtin: true,
        defaultEnabled: false,
        permissions: ["ui-slots", "companion-proxy"],
        navTabId: "tagger",
        iconName: "tag",
        onActivate: (api) => {
          activations += 1;
          api.registerUiSlot({
            id: "sample-tagger-nav",
            slot: "sidebar-nav",
            label: "Tag Studio",
            navTabId: "tagger",
            order: 50,
          });
        },
        onDeactivate: () => {
          deactivations += 1;
        },
      });

      expect(ok).toBe(true);
      expect(registry.listPlugins()).toHaveLength(1);
      expect(registry.isPluginEnabled("sample-tagger")).toBe(false);
      expect(activations).toBe(0);
      expect(registry.getUiSlots("sidebar-nav")).toHaveLength(0);

      // Enable plugin -> activates, exposes sidebar-nav slot, persists to localStorage
      registry.setPluginEnabled("sample-tagger", true);
      expect(registry.isPluginEnabled("sample-tagger")).toBe(true);
      expect(activations).toBe(1);
      expect(registry.getUiSlots("sidebar-nav").map((s) => s.navTabId)).toEqual(["tagger"]);
      expect(JSON.parse(localStorage.getItem(ENABLED_PLUGINS_STORAGE_KEY) || "{}")).toEqual({
        "sample-tagger": true,
      });

      // Reload a fresh registry instance -> persisted enabled state is restored
      const restored = new GamifyPluginRegistry();
      let restoredActivations = 0;
      restored.registerPlugin({
        id: "sample-tagger",
        name: "Sample Metadata Tagger",
        version: "2.6.0",
        builtin: true,
        defaultEnabled: false,
        onActivate: (api) => {
          restoredActivations += 1;
          api.registerUiSlot({
            id: "sample-tagger-nav",
            slot: "sidebar-nav",
            label: "Tag Studio",
            navTabId: "tagger",
          });
        },
      });
      expect(restored.isPluginEnabled("sample-tagger")).toBe(true);
      expect(restoredActivations).toBe(1);
      expect(restored.getUiSlots("sidebar-nav")).toHaveLength(1);

      // Disable plugin -> deactivates cleanly and removes UI slots
      registry.setPluginEnabled("sample-tagger", false);
      expect(registry.isPluginEnabled("sample-tagger")).toBe(false);
      expect(deactivations).toBe(1);
      expect(registry.getUiSlots("sidebar-nav")).toHaveLength(0);
      expect(subscriberCalls).toBeGreaterThanOrEqual(3);

      unsub();
    });
  });

  describe("PluginSlotRenderer reactive slot visibility", () => {
    it("reactively mounts and unmounts UI slots when a plugin is toggled", () => {
      const registry = new GamifyPluginRegistry();
      registry.registerPlugin({
        id: "demo-sidebar-plugin",
        name: "Demo Sidebar Plugin",
        version: "1.0.0",
        builtin: true,
        defaultEnabled: false,
        onActivate: (api) => {
          api.registerUiSlot({
            id: "demo-nav-item",
            slot: "sidebar-nav",
            label: "Demo Extension",
            navTabId: "demo",
            badge: "Beta",
          });
        },
      });

      render(
        createElement(PluginSlotRenderer, {
          slot: "sidebar-nav",
          registry,
          emptyFallback: createElement("div", { "data-testid": "empty-slot" }, "None"),
        })
      );

      expect(screen.getByTestId("empty-slot")).toBeTruthy();
      expect(screen.queryByText("Demo Extension")).toBeNull();

      act(() => {
        registry.setPluginEnabled("demo-sidebar-plugin", true);
      });

      expect(screen.queryByTestId("empty-slot")).toBeNull();
      expect(screen.getByText("Demo Extension")).toBeTruthy();
      expect(screen.getByText("Beta")).toBeTruthy();

      act(() => {
        registry.setPluginEnabled("demo-sidebar-plugin", false);
      });

      expect(screen.getByTestId("empty-slot")).toBeTruthy();
      expect(screen.queryByText("Demo Extension")).toBeNull();
    });
  });

  describe("GamifyPluginEvents emissions from store slices", () => {
    it("emits playback:state, queue:updated, and dsp:updated from playbackSlice", () => {
      const playbackStates: Array<{ isPlaying: boolean; currentTime: number; duration: number }> = [];
      const queueUpdates: Array<{ length: number; activeIndex: number }> = [];
      const dspUpdates: Array<{ enabled: boolean; preampDb: number; playbackSpeed: number }> = [];

      const unsubPlayback = gamifyPluginRegistry.on("playback:state", (p) => playbackStates.push(p));
      const unsubQueue = gamifyPluginRegistry.on("queue:updated", (q) => queueUpdates.push(q));
      const unsubDsp = gamifyPluginRegistry.on("dsp:updated", (d) => dspUpdates.push(d));

      try {
        const trackA = makeTrack({ id: "trk-evt-a", title: "Track A" });
        const trackB = makeTrack({ id: "trk-evt-b", title: "Track B" });

        const store = useEmifyStore.getState();
        store.playTrack(trackA, [trackA], 0);
        expect(playbackStates.length).toBeGreaterThanOrEqual(1);
        expect(queueUpdates.length).toBeGreaterThanOrEqual(1);
        expect(queueUpdates[queueUpdates.length - 1]).toEqual({ length: 1, activeIndex: 0 });

        store.addToQueue(trackB);
        expect(queueUpdates[queueUpdates.length - 1]).toEqual({ length: 2, activeIndex: 0 });

        store.togglePlay();
        expect(playbackStates.length).toBeGreaterThanOrEqual(2);

        store.updateEqSettings({ enabled: true, preampDb: 3, playbackSpeed: 1.15 });
        expect(dspUpdates[dspUpdates.length - 1]).toEqual({
          enabled: true,
          preampDb: 3,
          playbackSpeed: 1.15,
        });
      } finally {
        unsubPlayback();
        unsubQueue();
        unsubDsp();
      }
    });

    it("emits offline:cached from offlineSlice when a track is cached offline", async () => {
      const cachedEvents: Array<{ trackId: string; bytes: number }> = [];
      const unsub = gamifyPluginRegistry.on("offline:cached", (e) => cachedEvents.push(e));

      try {
        useEmifyStore.setState({ sessionStatus: "demo" });
        const track = makeTrack({ id: "trk-offline-evt", streamUrl: undefined });
        await useEmifyStore.getState().downloadTrackOffline(track);

        expect(cachedEvents).toHaveLength(1);
        expect(cachedEvents[0].trackId).toBe("trk-offline-evt");
        expect(cachedEvents[0].bytes).toBeGreaterThan(0);
      } finally {
        unsub();
      }
    });
  });

  describe("Companion plugin discovery", () => {
    it("discovers Companion plugins via GET /api/v1/plugins cleanly without untrusted eval", async () => {
      const registry = new GamifyPluginRegistry();
      let builtinSlotRegistered = false;

      // Register builtin picard-tagger first; Companion discovery should enrich it without wiping builtin hooks
      registry.registerPlugin({
        id: "picard-tagger",
        name: "Tag Studio (Picard)",
        version: "2.6.0",
        builtin: true,
        defaultEnabled: false,
        onActivate: (api) => {
          builtinSlotRegistered = true;
          api.registerUiSlot({
            id: "picard-nav",
            slot: "sidebar-nav",
            label: "Tag Studio",
            navTabId: "tagger",
          });
        },
      });

      const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
        expect(String(input)).toBe("https://companion.local/api/v1/plugins");
        return new Response(
          JSON.stringify({
            plugins: [
              {
                id: "picard-tagger",
                name: "Tag Studio",
                version: "2.6.0",
                description: "MusicBrainz metadata tagging",
                enabled: true,
                capabilities: ["musicbrainz", "metadata"],
                endpoints: ["/api/v1/library/tag"],
              },
              {
                id: "cast-dlna",
                name: "DLNA & Cast Bridge",
                version: "2.6.0",
                description: "Discover and cast audio to LAN DLNA / Chromecast devices",
                enabled: true,
                capabilities: ["ssdp", "dlna"],
                endpoints: ["/api/v1/cast/devices"],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as unknown as typeof fetch;

      const discovered = await registry.discoverCompanionPlugins("https://companion.local/", {
        fetchImpl: mockFetch,
      });

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(discovered).toHaveLength(2);

      const all = registry.listPlugins();
      expect(all.map((p) => p.id)).toEqual(["picard-tagger", "cast-dlna"]);

      const picard = all.find((p) => p.id === "picard-tagger")!;
      expect(picard.source).toBe("builtin");
      expect(picard.capabilities).toEqual(["musicbrainz", "metadata"]);
      expect(registry.isPluginEnabled("picard-tagger")).toBe(false);

      // Enabling builtin picard-tagger still runs its builtin onActivate
      registry.setPluginEnabled("picard-tagger", true);
      expect(builtinSlotRegistered).toBe(true);
      expect(registry.getUiSlots("sidebar-nav")).toHaveLength(1);

      const cast = all.find((p) => p.id === "cast-dlna")!;
      expect(cast.source).toBe("companion");
      expect(cast.builtin).toBe(false);
      expect(cast.permissions).toEqual(["companion-proxy"]);
      expect(registry.isPluginEnabled("cast-dlna")).toBe(true);
    });

    it("returns an empty array cleanly when Companion is unreachable or returns an error", async () => {
      const registry = new GamifyPluginRegistry();
      const failingFetch = vi.fn(async () => new Response("Internal error", { status: 500 })) as unknown as typeof fetch;

      const res = await registry.discoverCompanionPlugins("http://127.0.0.1:4534", {
        fetchImpl: failingFetch,
      });
      expect(res).toEqual([]);
      expect(registry.listPlugins()).toHaveLength(0);
    });
  });

  describe("Plugin toggle interaction smoke check", () => {
    it("toggles a plugin via button click and updates SlotRenderer immediately", () => {
      const registry = new GamifyPluginRegistry();
      registry.registerPlugin({
        id: "quick-toggle",
        name: "Quick Toggle",
        version: "1.0.0",
        defaultEnabled: false,
        onActivate: (api) => {
          api.registerUiSlot({
            id: "qt-slot",
            slot: "player-bar-right",
            label: "Quick Action",
          });
        },
      });

      const Wrapper = () =>
        createElement(
          "div",
          null,
          createElement(
            "button",
            {
              type: "button",
              onClick: () =>
                registry.setPluginEnabled("quick-toggle", !registry.isPluginEnabled("quick-toggle")),
            },
            "Toggle Plugin"
          ),
          createElement(PluginSlotRenderer, { slot: "player-bar-right", registry })
        );

      render(createElement(Wrapper));
      expect(screen.queryByText("Quick Action")).toBeNull();

      fireEvent.click(screen.getByText("Toggle Plugin"));
      expect(screen.getByText("Quick Action")).toBeTruthy();

      fireEvent.click(screen.getByText("Toggle Plugin"));
      expect(screen.queryByText("Quick Action")).toBeNull();
    });
  });
});
