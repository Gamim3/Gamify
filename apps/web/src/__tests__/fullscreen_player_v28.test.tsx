import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FullscreenBackdropControls } from "../components/FullscreenBackdropControls";
import { FullscreenBackdropEngine } from "../components/FullscreenBackdropEngine";
import {
  getMemorySaverSnapshot,
  setMemorySaverMode,
} from "../lib/memorySaver";
import {
  applyExperiencePreset,
  resetFeatureConfigForTests,
  setSidebarNavOrder,
  sortItemsByNavOrder,
  updateFeatureConfig,
} from "../lib/featurePacks";
import { isPluginVisibleInExperience } from "../lib/pluginRegistry";
import {
  getFullscreenBackdropCapabilities,
  loadFullscreenBackdropPrefs,
  sanitizeBackdropMediaUrl,
  setFullscreenBackdropPrefs,
} from "../lib/themeManager";
import type { Track } from "../types/music";

const MOCK_TRACK_A: Track = {
  id: "trk-a",
  title: "Yellow",
  artist: "Coldplay",
  album: "Parachutes",
  durationSecs: 269,
  bpm: 172,
  coverArtUrl: "https://example.test/parachutes.jpg",
  palette: ["#f59e0b", "#78350f", "#090a10"],
  source: "navidrome",
};

const MOCK_TRACK_B: Track = {
  id: "trk-b",
  title: "Shiver",
  artist: "Coldplay",
  album: "Parachutes",
  durationSecs: 299,
  bpm: 156,
  coverArtUrl: "https://example.test/shiver.jpg",
  palette: ["#38bdf8", "#1e3a8a", "#090a10"],
  source: "navidrome",
};

describe("Fullscreen Player v2.8 Backdrops & Memory Saver", () => {
  beforeEach(() => {
    localStorage.clear();
    setFullscreenBackdropPrefs({
      mode: "default",
      albumStyle: "album-aurora",
      reactiveStyle: "beat-pulse",
      intensity: 0.85,
      brightness: 1.0,
      blur: 0,
      songtextIncludeLyrics: true,
    });
    setMemorySaverMode("normal");
  });

  it("clamps FullscreenBackdropPrefs values and reports accurate capabilities per mode", () => {
    const updated = setFullscreenBackdropPrefs({
      mode: "myxer",
      brightness: 3.5,
      intensity: 0.01,
      blur: 99,
    });
    expect(updated.brightness).toBe(1.8);
    expect(updated.intensity).toBe(0.15);
    expect(updated.blur).toBe(40);
    expect(loadFullscreenBackdropPrefs().mode).toBe("myxer");

    expect(
      getFullscreenBackdropCapabilities({
        mode: "default",
        albumStyle: "album-aurora",
        customShareMain: true,
        customMediaKind: "image",
      }).blur
    ).toBe(false);
    expect(
      getFullscreenBackdropCapabilities({
        mode: "color",
        albumStyle: "album-aurora",
        customShareMain: true,
        customMediaKind: "image",
      }).blur
    ).toBe(false);
    expect(
      getFullscreenBackdropCapabilities({
        mode: "myxer",
        albumStyle: "album-aurora",
        customShareMain: true,
        customMediaKind: "image",
      })
    ).toEqual({ brightness: true, transparency: true, blur: true, animated: true });
    expect(
      getFullscreenBackdropCapabilities({
        mode: "songtext",
        albumStyle: "album-aurora",
        customShareMain: true,
        customMediaKind: "image",
      }).blur
    ).toBe(true);
  });

  it("renders Myxer dual-cassette Deck A & Deck B with album covers and active mix progress", () => {
    setFullscreenBackdropPrefs({ mode: "myxer", blur: 6, brightness: 1.1 });
    render(
      <FullscreenBackdropEngine
        track={MOCK_TRACK_A}
        nextTrack={MOCK_TRACK_B}
        activeDeck="A"
        isPlaying={true}
        isTransitioning={true}
        autoMixStatus={{
          outgoingBpm: 172,
          incomingBpm: 156,
          progressPct: 48,
          myxerLabel: "Beatmatch Blend",
        }}
        ultraBlurColors={["#f59e0b", "#38bdf8"]}
      />
    );

    expect(screen.getByTestId("fullscreen-myxer-backdrop")).toBeInTheDocument();
    expect(screen.getByTestId("myxer-cassette-a")).toHaveTextContent("Yellow");
    expect(screen.getByTestId("myxer-cassette-b")).toHaveTextContent("Shiver");
    expect(screen.getByTestId("fullscreen-myxer-backdrop")).toHaveTextContent("MIX 48%");
  });

  it("renders Songtext diagonal kinetic bands with optional live synced lyric line", () => {
    setFullscreenBackdropPrefs({ mode: "songtext", songtextIncludeLyrics: true });
    render(
      <FullscreenBackdropEngine
        track={MOCK_TRACK_A}
        nextTrack={MOCK_TRACK_B}
        activeDeck="A"
        isPlaying={true}
        isTransitioning={false}
        autoMixStatus={null}
        ultraBlurColors={["#f59e0b", "#38bdf8"]}
        activeLyricText="Look at the stars"
      />
    );

    const songtext = screen.getByTestId("fullscreen-songtext-backdrop");
    expect(songtext).toHaveTextContent("YELLOW");
    expect(songtext).toHaveTextContent("LOOK AT THE STARS");
  });

  it("greys out and disables Glass Blur slider on modes that do not support blur", () => {
    setFullscreenBackdropPrefs({ mode: "default" });
    render(<FullscreenBackdropControls compact />);

    const blurSlider = screen.getByLabelText("Fullscreen background glass blur");
    expect(blurSlider).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /Myxer Decks/i }));
    expect(screen.getByLabelText("Fullscreen background glass blur")).not.toBeDisabled();
  });

  it("3-stage Memory Saver (Off / Normal / Heavy) handles on-screen blur vs hidden vs fallback", () => {
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);

    // Normal mode: stays playing while document is visible on screen (even when clicked off)
    setMemorySaverMode("normal");
    window.dispatchEvent(new Event("blur"));
    expect(getMemorySaverSnapshot().shouldPauseEffects).toBe(false);
    expect(getMemorySaverSnapshot().shouldFallbackToDefault).toBe(false);

    // Heavy mode: smoothly falls back to Default & pauses effects when clicked off
    setMemorySaverMode("heavy");
    expect(getMemorySaverSnapshot().shouldPauseEffects).toBe(true);
    expect(getMemorySaverSnapshot().shouldFallbackToDefault).toBe(true);
    expect(document.documentElement.dataset.effectsPaused).toBe("true");

    // Off mode: never pauses or falls back
    setMemorySaverMode("off");
    expect(getMemorySaverSnapshot().shouldPauseEffects).toBe(false);
    expect(getMemorySaverSnapshot().shouldFallbackToDefault).toBe(false);
    expect(document.documentElement.dataset.effectsPaused).toBeUndefined();

    hasFocusSpy.mockRestore();
  });

  it("Custom preset copies Simple/Normal on first switch and preserves saved custom settings thereafter", () => {
    resetFeatureConfigForTests();
    applyExperiencePreset("simple");
    // First switch from Simple -> Custom copies Simple flags (all false)
    const fromSimple = applyExperiencePreset("custom");
    expect(fromSimple.djMixing).toBe(false);
    expect(fromSimple.showTechMetadata).toBe(false);

    // Customize a flag, switch to Normal, then back to Custom -> preserves custom choice!
    updateFeatureConfig({ preset: "custom", djMixing: true, audiophileDsp: false });
    const normal = applyExperiencePreset("normal");
    expect(normal.audiophileDsp).toBe(true);
    const restoredCustom = applyExperiencePreset("custom");
    expect(restoredCustom.djMixing).toBe(true);
    expect(restoredCustom.audiophileDsp).toBe(false);
  });

  it("Gamify API v2 uiTiers gates plugins across Simple, Normal, and Custom-only opt-in", () => {
    const simplePlugin = { id: "plug-all", uiTiers: ["simple", "normal", "custom"] as ("simple" | "normal" | "custom")[] };
    const normalPlugin = { id: "plug-norm", uiTiers: ["normal", "custom"] as ("simple" | "normal" | "custom")[] };
    const customOnly = { id: "plug-cust", uiTiers: ["custom"] as ("simple" | "normal" | "custom")[] };

    expect(isPluginVisibleInExperience(simplePlugin, { preset: "simple" })).toBe(true);
    expect(isPluginVisibleInExperience(normalPlugin, { preset: "simple" })).toBe(false);
    expect(isPluginVisibleInExperience(normalPlugin, { preset: "normal" })).toBe(true);
    expect(isPluginVisibleInExperience(customOnly, { preset: "normal" })).toBe(false);
    expect(isPluginVisibleInExperience(customOnly, { preset: "custom", customEnabledPluginIds: [] })).toBe(false);
    expect(isPluginVisibleInExperience(customOnly, { preset: "custom", customEnabledPluginIds: ["plug-cust"] })).toBe(true);

    // Sidebar reorder helper
    const cfg = setSidebarNavOrder("library", ["playlists", "albums", "favorites"]);
    const sorted = sortItemsByNavOrder(
      [{ id: "favorites" }, { id: "albums" }, { id: "playlists" }],
      cfg.libraryNavOrder
    );
    expect(sorted.map((x) => x.id)).toEqual(["playlists", "albums", "favorites"]);
  });

  it("sanitizeBackdropMediaUrl blocks unsafe schemes and SVG data URLs", () => {
    expect(sanitizeBackdropMediaUrl("javascript:alert(1)")).toBe("");
    expect(sanitizeBackdropMediaUrl("data:text/html,<script>alert(1)</script>")).toBe("");
    expect(sanitizeBackdropMediaUrl("data:image/svg+xml;base64,PHN2Zz4=")).toBe("");
    expect(sanitizeBackdropMediaUrl("file:///etc/passwd")).toBe("");
    expect(sanitizeBackdropMediaUrl("/api/v1/preferences/backdrop-media/abc123.webp?v=1")).toBe(
      "/api/v1/preferences/backdrop-media/abc123.webp?v=1"
    );
    expect(sanitizeBackdropMediaUrl("https://cdn.example.com/bg.mp4")).toBe(
      "https://cdn.example.com/bg.mp4"
    );
    expect(sanitizeBackdropMediaUrl("data:image/webp;base64,UklGR")).toBe(
      "data:image/webp;base64,UklGR"
    );
  });
});
