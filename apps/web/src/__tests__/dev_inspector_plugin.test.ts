import { createElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GamifyPluginRegistry } from "../lib/pluginRegistry";
import {
  buildSanitizedDebugReport,
  clearDontRecommend,
  clearQueueRejectionLog,
  getLastQueueRejectionLog,
  recordEarlySkipFeedback,
  recordQueueRejection,
  resetEnergyCurveProfile,
  resetSessionFeedback,
  setEnergyCurveLoopMode,
  toggleDontRecommendArtist,
  toggleDontRecommendTrack,
} from "../lib/smartQueueEngine";
import { buildFlowQueueBatch } from "../lib/smartQueueFlowEngine";
import {
  DEV_DOCS_BASE_URL_STORAGE_KEY,
  DEV_INSPECTOR_NAV_TAB,
  DEV_INSPECTOR_PLUGIN_ID,
  registerDevInspectorPlugin,
} from "../plugins/devInspectorPlugin";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";
import { DevInspectorView } from "../views/DevInspectorView";

function makeTrack(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id,
    title: `Track ${id}`,
    artist: `Artist ${id}`,
    album: `Album ${id}`,
    durationSecs: 210,
    genre: "Indie",
    mood: "Focus",
    year: 2018,
    language: "en",
    bpm: 118,
    plays: 3,
    palette: ["#111", "#222", "#333"],
    source: "navidrome",
    streamUrl: `https://music.example/stream/${id}`,
    coverArtUrl: `https://music.example/cover/${id}.jpg`,
    ...overrides,
  };
}

describe("v2.7.0-dev-4.3: Opt-In Gamify Dev Inspector Plugin", () => {
  beforeEach(() => {
    localStorage.clear();
    resetSessionFeedback();
    resetEnergyCurveProfile();
    useEmifyStore.setState(useEmifyStore.getInitialState(), true);
  });

  afterEach(() => {
    resetSessionFeedback();
    resetEnergyCurveProfile();
    vi.restoreAllMocks();
  });

  it("registers dev-inspector as builtin with defaultEnabled: false and only exposes sidebar-nav slot when enabled", () => {
    const registry = new GamifyPluginRegistry();
    expect(registerDevInspectorPlugin(registry)).toBe(true);

    const manifest = registry.listPlugins().find((p) => p.id === DEV_INSPECTOR_PLUGIN_ID);
    expect(manifest).toBeDefined();
    expect(manifest?.defaultEnabled).toBe(false);
    expect(manifest?.source).toBe("builtin");
    expect(manifest?.navTabId).toBe(DEV_INSPECTOR_NAV_TAB);
    expect(registry.isPluginEnabled(DEV_INSPECTOR_PLUGIN_ID)).toBe(false);

    // Disabled by default -> no sidebar-nav slot is exposed to regular users
    expect(
      registry.getUiSlots("sidebar-nav").some((slot) => slot.pluginId === DEV_INSPECTOR_PLUGIN_ID)
    ).toBe(false);

    // Toggling ON activates the plugin and registers its sidebar-nav slot
    registry.setPluginEnabled(DEV_INSPECTOR_PLUGIN_ID, true);
    expect(registry.isPluginEnabled(DEV_INSPECTOR_PLUGIN_ID)).toBe(true);
    const navSlot = registry
      .getUiSlots("sidebar-nav")
      .find((slot) => slot.pluginId === DEV_INSPECTOR_PLUGIN_ID);
    expect(navSlot).toBeDefined();
    expect(navSlot?.navTabId).toBe("dev-inspector");
  });

  it("renders Live Auto-Queue Pipeline Stepper, Per-Track Score Breakdown Table, Runtime Telemetry, and dev.html/roadmap.html/wiki.html links", () => {
    const queue = [
      makeTrack("now", { title: "Now Playing", artist: "Anchor Artist", bpm: 120 }),
      makeTrack("f1", { title: "Frozen One", artist: "Artist One", bpm: 122 }),
      makeTrack("f2", { title: "Frozen Two", artist: "Artist Two", bpm: 124 }),
      makeTrack("f3", { title: "Frozen Three", artist: "Artist Three", bpm: 126 }),
      makeTrack("s4", {
        title: "Steerable Four",
        artist: "Skipped Artist",
        genre: "Dubstep",
        mood: "Workout",
        year: 2015,
        language: "es",
        bpm: 140,
      }),
    ];

    recordEarlySkipFeedback(queue[4], 7, 210);

    useEmifyStore.setState({
      queue,
      queueIndex: 0,
      currentTrack: queue[0],
      smartQueueMode: "balanced",
      relatedTracks: [queue[1]],
      isTransitioning: false,
      clockOffsetMs: 14,
    });

    render(createElement(DevInspectorView));

    // Pipeline stepper & avoidance tags
    const stepper = screen.getByTestId("dev-inspector-pipeline-stepper");
    expect(stepper).toHaveTextContent("Seed & History");
    expect(stepper).toHaveTextContent("Candidate Pool");
    expect(stepper).toHaveTextContent("Energy Curve");
    expect(stepper).toHaveTextContent("Metadata Skip-Steering");
    expect(stepper).toHaveTextContent("Frozen Next-3 Buffer");
    expect(stepper).toHaveTextContent("Tail Re-Rank");
    expect(stepper).toHaveTextContent("skipped artist");
    expect(stepper).toHaveTextContent("dubstep");
    expect(stepper).toHaveTextContent("2010s");

    // Per-Track Score Breakdown Table: Frozen (Next 3) vs Steerable (#4+)
    const scoreTable = screen.getByTestId("dev-inspector-score-table");
    expect(scoreTable).toHaveTextContent("Frozen One");
    expect(scoreTable).toHaveTextContent("Steerable Four");
    expect(scoreTable).toHaveTextContent("Frozen (Next 3)");
    expect(scoreTable).toHaveTextContent("Steerable (#4)");

    // Runtime telemetry
    const telemetry = screen.getByTestId("dev-inspector-telemetry");
    expect(telemetry).toHaveTextContent("Clock Offset: 14 ms");
    expect(telemetry).toHaveTextContent("isTransitioning: false");

    // Dev Pages quick-links (dev.html, roadmap.html, wiki.html) + base URL persistence
    const devLink = screen.getByRole("link", { name: /dev\.html/i });
    const roadmapLink = screen.getByRole("link", { name: /roadmap\.html/i });
    const wikiLink = screen.getByRole("link", { name: /wiki\.html/i });
    expect(devLink).toHaveAttribute("href", "dev.html");
    expect(roadmapLink).toHaveAttribute("href", "roadmap.html");
    expect(wikiLink).toHaveAttribute("href", "wiki.html");

    const baseUrlInput = screen.getByLabelText(/Dev Docs Base URL/i);
    fireEvent.change(baseUrlInput, { target: { value: "https://docs.gamify.dev/" } });
    expect(localStorage.getItem(DEV_DOCS_BASE_URL_STORAGE_KEY)).toBe("https://docs.gamify.dev");
    expect(devLink).toHaveAttribute("href", "https://docs.gamify.dev/dev.html");
    expect(roadmapLink).toHaveAttribute("href", "https://docs.gamify.dev/roadmap.html");
    expect(wikiLink).toHaveAttribute("href", "https://docs.gamify.dev/wiki.html");

    // Copy Live Auto-Queue JSON Snapshot button
    expect(screen.getByTestId("copy-autoqueue-snapshot-btn")).toBeInTheDocument();
  });

  it("captures cooldown, Don't Recommend, and below-cutoff rejections in getLastQueueRejectionLog() and redacts secrets in buildSanitizedDebugReport()", () => {
    clearDontRecommend();
    clearQueueRejectionLog();

    const seed = makeTrack("rej-seed", { artist: "RepeatArtist", bpm: 120 });
    const bannedArtistTrack = makeTrack("rej-ban-art", { artist: "BlockedBand", bpm: 120 });
    const bannedTrack = makeTrack("rej-ban-trk", { artist: "FineArtist", bpm: 120 });
    const cooldownTrack = makeTrack("rej-cool", { artist: "RepeatArtist", bpm: 120 });
    const goodTrack = makeTrack("rej-good", { artist: "FreshArtist", bpm: 122 });
    const belowCutoff = makeTrack("rej-low", { artist: "OtherArtist", bpm: 90 });

    toggleDontRecommendArtist("BlockedBand");
    toggleDontRecommendTrack("rej-ban-trk");

    const picked = buildFlowQueueBatch(
      seed,
      [seed, bannedArtistTrack, bannedTrack, cooldownTrack, goodTrack, belowCutoff],
      [seed],
      [],
      "balanced",
      1,
      { jitter: 0 }
    );
    expect(picked).toHaveLength(1);
    expect(picked[0].id).toBe("rej-good");

    const log = getLastQueueRejectionLog();
    expect(log.some((e) => e.trackId === "rej-ban-art" && e.reasonCode === "DONT_RECOMMEND_ARTIST")).toBe(true);
    expect(log.some((e) => e.trackId === "rej-ban-trk" && e.reasonCode === "DONT_RECOMMEND_TRACK")).toBe(true);
    expect(log.some((e) => e.trackId === "rej-cool" && e.reasonCode === "ARTIST_COOLDOWN")).toBe(true);
    expect(log.some((e) => e.trackId === "rej-low" && (e.reasonCode === "BELOW_CUTOFF" || e.reasonCode === "BPM_WHIPLASH"))).toBe(true);

    // Sanitized Debug Report redacts tokens, passwords, and private server URLs
    const report = buildSanitizedDebugReport({
      shuffleMode: "smart",
      authToken: "super-secret-jwt-12345",
      password: "my-private-password",
      navidromeUrl: "https://192.168.1.42:4533",
      companionUrl: "http://localhost:8787",
      notes: "Authorization Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig from https://music.local:4533/rest/stream?u=admin&t=deadbeef&s=salt123",
      rejections: log,
    });

    const serializedJson = JSON.stringify(report.json);
    expect(serializedJson).not.toContain("super-secret-jwt-12345");
    expect(serializedJson).not.toContain("my-private-password");
    expect(serializedJson).not.toContain("192.168.1.42");
    expect(serializedJson).not.toContain("localhost:8787");
    expect(serializedJson).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(serializedJson).not.toContain("deadbeef");
    expect(serializedJson).not.toContain("music.local");

    expect(report.markdown).toContain("# Gamify Auto-Queue Debug Report");
    expect(report.markdown).toContain("Shuffle Mode");
    expect(report.markdown).toContain("smart");
    expect(report.markdown).toContain("DONT_RECOMMEND_ARTIST");
    expect(report.markdown).not.toContain("super-secret-jwt-12345");
    expect(report.markdown).not.toContain("192.168.1.42");

    clearDontRecommend();
    clearQueueRejectionLog();
  });

  it("renders Dev Inspector v2 Rejected & Filtered Candidates panel with working filter pills, Copy Markdown & Download JSON buttons, and active shuffleMode/loopMode", () => {
    clearQueueRejectionLog();
    setEnergyCurveLoopMode("hold");

    recordQueueRejection({
      trackId: "r-cool",
      title: "Cooldown Song",
      artist: "Artist C",
      bpm: 120,
      key: "8A",
      score: -45,
      reasonCode: "ARTIST_COOLDOWN",
      detail: "Artist played 1 track ago",
    });
    recordQueueRejection({
      trackId: "r-ban",
      title: "Banned Song",
      artist: "Artist B",
      bpm: 128,
      key: "9A",
      score: -1000,
      reasonCode: "DONT_RECOMMEND_ARTIST",
      detail: "Artist in Don't Recommend list",
    });
    recordQueueRejection({
      trackId: "r-72h",
      title: "Recent Play Song",
      artist: "Artist R",
      bpm: 118,
      key: "7A",
      score: 12,
      reasonCode: "RECENT_72H_DECAY",
      detail: "Played 2h ago (-52 pts)",
    });

    const queue = [makeTrack("now-v2", { title: "Active Track", artist: "Anchor" })];
    useEmifyStore.setState({
      queue,
      queueIndex: 0,
      currentTrack: queue[0],
      shuffle: true,
      shuffleMode: "smart",
    });

    render(createElement(DevInspectorView));

    // Active shuffleMode and Energy Curve loopMode shown
    expect(screen.getByTestId("dev-inspector-shuffle-mode")).toHaveTextContent("smart");
    expect(screen.getByTestId("dev-inspector-curve-loop-mode")).toHaveTextContent("hold");

    // 1-Click Copy Markdown & Download JSON report buttons
    expect(screen.getByTestId("copy-debug-report-md-btn")).toBeInTheDocument();
    expect(screen.getByTestId("download-debug-report-json-btn")).toBeInTheDocument();

    // Rejected panel shows all 3 entries initially
    const rejectedPanel = screen.getByTestId("dev-inspector-rejected-panel");
    expect(rejectedPanel).toHaveTextContent("Cooldown Song");
    expect(rejectedPanel).toHaveTextContent("Banned Song");
    expect(rejectedPanel).toHaveTextContent("Recent Play Song");

    // Filter by Cooldown
    fireEvent.click(screen.getByTestId("rejected-filter-cooldown"));
    expect(rejectedPanel).toHaveTextContent("Cooldown Song");
    expect(rejectedPanel).not.toHaveTextContent("Banned Song");
    expect(rejectedPanel).not.toHaveTextContent("Recent Play Song");

    // Filter by Don't Recommend
    fireEvent.click(screen.getByTestId("rejected-filter-dont_recommend"));
    expect(rejectedPanel).toHaveTextContent("Banned Song");
    expect(rejectedPanel).not.toHaveTextContent("Cooldown Song");

    // Filter by 72h Decay
    fireEvent.click(screen.getByTestId("rejected-filter-decay_72h"));
    expect(rejectedPanel).toHaveTextContent("Recent Play Song");
    expect(rejectedPanel).not.toHaveTextContent("Banned Song");

    clearQueueRejectionLog();
  });
});
