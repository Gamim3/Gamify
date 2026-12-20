import { describe, expect, it, vi } from "vitest";
import { GamifyPluginRegistry, gamifyPluginRegistry } from "../lib/pluginRegistry";
import "../lib/lrclibClient";
import { useEmifyStore } from "../store/useEmifyStore";

describe("v2.4.2 Core Perfection & Extension Core", () => {
  it("supports plugin lifecycle, typed event bus, priority lyrics providers, and UI slots", () => {
    const registry = new GamifyPluginRegistry();
    const events: string[] = [];

    const registered = registry.registerPlugin({
      id: "djplus.preview",
      name: "Gamify DJ+ Preview",
      version: "3.0.0-alpha",
      onActivate: (api) => {
        api.on("track:changed", ({ track }) => {
          events.push(track?.id ?? "none");
        });
        api.registerLyricsProvider({
          id: "custom.elrc",
          label: "Custom ELRC",
          priority: 5,
          fetchLyrics: async () => [{ timeSec: 1, text: "Hello" }],
        });
        api.registerUiSlot({
          id: "dj-deck-toggle",
          slot: "player-bar-right",
          label: "DJ Deck",
          order: 10,
        });
      },
    });

    expect(registered).toBe(true);
    expect(registry.listPlugins()).toHaveLength(1);
    expect(registry.getLyricsProviders().map((p) => p.id)).toEqual(["custom.elrc"]);
    expect(registry.getUiSlots("player-bar-right").map((s) => s.id)).toEqual(["dj-deck-toggle"]);

    registry.emit("track:changed", {
      track: {
        id: "t-1",
        title: "Test",
        artist: "Artist",
        album: "Album",
        durationSecs: 180,
        plays: 0,
        source: "navidrome",
        palette: ["#000", "#111", "#222"],
      },
    });
    expect(events).toEqual(["t-1"]);

    // Unregistering cleans up all listeners, providers, and UI slots automatically
    expect(registry.unregisterPlugin("djplus.preview")).toBe(true);
    expect(registry.listPlugins()).toHaveLength(0);
    expect(registry.getLyricsProviders()).toHaveLength(0);
    expect(registry.getUiSlots("player-bar-right")).toHaveLength(0);

    registry.emit("track:changed", { track: null });
    expect(events).toEqual(["t-1"]);
  });

  it("registers built-in LRCLIB provider on the global gamifyPluginRegistry", () => {
    const providers = gamifyPluginRegistry.getLyricsProviders();
    expect(providers.some((p) => p.id === "lrclib")).toBe(true);
  });

  it("defaults preCacheCount to 3 and offlineWifiOnly to true with safe clamping", () => {
    const store = useEmifyStore.getState();
    expect(store.preCacheCount).toBe(3);
    expect(store.offlineWifiOnly).toBe(true);

    store.setPreCacheCount(25);
    expect(useEmifyStore.getState().preCacheCount).toBe(10);

    store.setPreCacheCount(-5);
    expect(useEmifyStore.getState().preCacheCount).toBe(0);

    store.setPreCacheCount(3);
    store.setOfflineWifiOnly(false);
    expect(useEmifyStore.getState().offlineWifiOnly).toBe(false);

    // Restore defaults
    store.setOfflineWifiOnly(true);
    expect(vi.isMockFunction(store.preCacheUpcomingQueue)).toBe(false);
  });
});
