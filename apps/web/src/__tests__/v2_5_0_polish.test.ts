import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OfflineStatusControl } from "../components/OfflineStatusControl";
import { ShareTrackModal } from "../components/ShareTrackModal";
import { SubpageToolbar } from "../components/SubpageToolbar";
import { audioEngine, computeSmartCueInPlan } from "../lib/audioEngine";
import {
  GCI_TOOLSET_FEATURES,
  GCI_TOOLSET_LABEL,
  GCI_TOOLSET_TOOLTIP,
  isGciSupportedPlatform,
  loadGciToolsetEnabled,
} from "../lib/gciToolset";
import { parseLyricsPlusResponse } from "../lib/lyricsPlusClient";
import {
  BUILTIN_AUTOEQ_PROFILES,
  generateTrackWaveformBars,
  parseAutoEqText,
} from "../lib/parametricEq";
import {
  clearPlayHistory,
  computeListeningStreakDays,
  getPlayHistory,
  recordPlayEvent,
} from "../lib/playHistory";
import {
  buildSmartQueueBatch,
  cacheSonicMatches,
  clearDontRecommend,
  clearSonicMatchCache,
  detectTrackLanguage,
  getCachedSonicMatches,
  getDontRecommendPenalty,
  isDontRecommendAlbum,
  isDontRecommendArtist,
  isDontRecommendTrack,
  optimizeQueueOrder,
  selectBalancedSequence,
  toggleDontRecommendAlbum,
  toggleDontRecommendArtist,
  toggleDontRecommendTrack,
} from "../lib/smartQueueEngine";
import {
  loadAccentColor,
  loadThemeMode,
  setAccentColor,
  setThemeMode,
} from "../lib/themeManager";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";

afterEach(() => {
  cleanup();
  clearPlayHistory();
  clearDontRecommend();
  clearSonicMatchCache();
  setThemeMode("dark");
  setAccentColor("violet");
});

describe("v2.5.0 Major Polish Suite", () => {
  it("SubpageToolbar renders unified header, clears search, and switches A–Z letter filters", () => {
    const onSearch = vi.fn();
    const onLetter = vi.fn();
    render(
      createElement(SubpageToolbar, {
        title: "Albums",
        countLabel: "120",
        searchValue: "daft",
        onSearchChange: onSearch,
        searchPlaceholder: "Search albums…",
        letterValue: "All",
        onLetterChange: onLetter,
      })
    );

    expect(screen.getByText("Albums")).toBeTruthy();
    expect(screen.getByText("120")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(onSearch).toHaveBeenCalledWith("");

    fireEvent.click(screen.getByRole("button", { name: "M" }));
    expect(onLetter).toHaveBeenCalledWith("M");
  });

  it("Theme Manager switches Dark / OLED Pure-Black / Light and binds Accent colors to Tailwind tokens", () => {
    setThemeMode("oled");
    setAccentColor("emerald");
    expect(loadThemeMode()).toBe("oled");
    expect(loadAccentColor()).toBe("emerald");
    expect(document.documentElement.dataset.theme).toBe("oled");
    expect(document.documentElement.dataset.accent).toBe("emerald");
    expect(document.documentElement.style.getPropertyValue("--color-violet-500")).toBe("#10b981");

    setThemeMode("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.style.colorScheme).toBe("light");
    // Light mode uses deeper contrast-safe accent text shade
    expect(document.documentElement.style.getPropertyValue("--color-violet-300")).toBe("#047857");
  });

  it("Timestamped Play History logs plays, deduplicates rapid repeats, and computes multi-day streaks", () => {
    const DAY = 86_400_000;
    const now = Date.now();
    const t1 = {
      id: "tr-1",
      title: "Track One",
      artist: "Artist A",
      album: "Album A",
      durationSecs: 200,
    };

    recordPlayEvent(t1, now - 2 * DAY);
    recordPlayEvent(t1, now - 1 * DAY);
    recordPlayEvent(t1, now);
    // Rapid duplicate within 15s should be deduplicated
    recordPlayEvent(t1, now + 3_000);

    expect(getPlayHistory()).toHaveLength(3);
    expect(getPlayHistory(now - DAY - 1000)).toHaveLength(2);
    expect(computeListeningStreakDays(now)).toBe(3);
  });

  it("Queue mutations immediately re-sync audioEngine.preloadNext so the next track starts smoothly", () => {
    const mkTrack = (id: string, url?: string): Track => ({
      id,
      title: `Song ${id}`,
      artist: "Tester",
      album: "Test Album",
      durationSecs: 180,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
      streamUrl: url ?? `https://music.example/stream/${id}`,
    });

    const t1 = mkTrack("t1");
    const t2 = mkTrack("t2");
    const t3 = mkTrack("t3");
    const t4 = mkTrack("t4");

    useEmifyStore.setState({
      queue: [t1, t2, t3],
      queueIndex: 0,
      currentTrack: t1,
      shuffle: false,
      shuffleOrder: [],
      shuffleCursor: 0,
      repeatMode: "off",
      jamSession: null,
    });

    const preloadSpy = vi.spyOn(audioEngine, "preloadNext");
    preloadSpy.mockClear();

    // 1. playNext inserts t4 right after t1 -> must preload t4 immediately
    useEmifyStore.getState().playNext(t4);
    expect(preloadSpy).toHaveBeenLastCalledWith(expect.objectContaining({ id: "t4" }));

    // 2. reorderQueue moves t3 (index 3) to index 1 -> must preload t3 immediately
    useEmifyStore.getState().reorderQueue(3, 1);
    expect(preloadSpy).toHaveBeenLastCalledWith(expect.objectContaining({ id: "t3" }));

    // 3. removeFromQueue removes index 1 (t3) -> t4 shifts back to index 1 -> must preload t4
    useEmifyStore.getState().removeFromQueue(1);
    expect(preloadSpy).toHaveBeenLastCalledWith(expect.objectContaining({ id: "t4" }));

    // 4. Shuffle ON + playNext inserts right after shuffleCursor -> still preloads the newly inserted track
    useEmifyStore.setState({
      queue: [t1, t2, t3],
      queueIndex: 0,
      currentTrack: t1,
      shuffle: true,
      shuffleOrder: [0, 2, 1],
      shuffleCursor: 0,
    });
    preloadSpy.mockClear();
    useEmifyStore.getState().playNext(t4);
    expect(preloadSpy).toHaveBeenLastCalledWith(expect.objectContaining({ id: "t4" }));

    preloadSpy.mockRestore();
  });

  it("OfflineStatusControl visually distinguishes Downloaded vs Cached and supports 1-click remove", () => {
    const track: Track = {
      id: "tr-off-1",
      title: "Midnight Groove",
      artist: "Tester",
      album: "Test Album",
      durationSecs: 210,
      source: "downloaded",
      palette: ["#111", "#222", "#333"],
    };

    const removeMock = vi.fn().mockResolvedValue(undefined);
    const origRemove = useEmifyStore.getState().removeOfflineDownload;
    useEmifyStore.setState({ removeOfflineDownload: removeMock });

    // 1. Downloaded (Pinned / Manual)
    const { rerender } = render(
      createElement(OfflineStatusControl, {
        track,
        isOffline: true,
        isManual: true,
      })
    );
    const dlBtn = screen.getByRole("button", { name: /Remove Midnight Groove from Downloaded/i });
    expect(dlBtn.getAttribute("data-offline-state")).toBe("downloaded");
    fireEvent.click(dlBtn);
    expect(removeMock).toHaveBeenCalledWith("tr-off-1");

    // 2. Cached (Auto Pre-Cache)
    removeMock.mockClear();
    rerender(
      createElement(OfflineStatusControl, {
        track,
        isOffline: true,
        isManual: false,
      })
    );
    const cacheBtn = screen.getByRole("button", { name: /Remove Midnight Groove from Cache/i });
    expect(cacheBtn.getAttribute("data-offline-state")).toBe("cached");
    expect(screen.getByRole("button", { name: /Download and pin Midnight Groove/i })).toBeTruthy();
    fireEvent.click(cacheBtn);
    expect(removeMock).toHaveBeenCalledWith("tr-off-1");

    useEmifyStore.setState({ removeOfflineDownload: origRemove });
  });

  it("computeSmartCueInPlan matches BPM & loudness and cues past quiet intros on upbeat tracks", () => {
    const mk = (id: string, overrides: Partial<Track>): Track => ({
      id,
      title: `Track ${id}`,
      artist: `Artist ${id}`,
      album: `Album ${id}`,
      durationSecs: 210,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
      ...overrides,
    });

    const outTrack = mk("out", { bpm: 124, mood: "Energize", replayGainTrackDb: -8 });
    const inUpbeat = mk("in-up", { bpm: 120, mood: "Energize", replayGainTrackDb: -5 });
    const inChill = mk("in-chill", { bpm: 78, mood: "Relax", durationSecs: 190 });

    const planOn = computeSmartCueInPlan(outTrack, inUpbeat, true);
    expect(planOn.cueInSec).toBeGreaterThan(2);
    expect(planOn.cueInSec).toBeLessThanOrEqual(12);
    expect(planOn.stretchRatio).toBeGreaterThan(1.0);
    expect(planOn.loudnessMatchGain).toBeGreaterThan(1.0);

    const planOff = computeSmartCueInPlan(outTrack, inUpbeat, false);
    expect(planOff.cueInSec).toBe(0);

    const planChill = computeSmartCueInPlan(inChill, inChill, true);
    expect(planChill.cueInSec).toBe(0);
  });

  it("Smart Queue prioritizes energy/similar-artist discovery over stale favorites and respects anti-repeat", () => {
    const mk = (id: string, overrides: Partial<Track>): Track => ({
      id,
      title: `Track ${id}`,
      artist: `Artist ${id}`,
      album: `Album ${id}`,
      durationSecs: 200,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
      ...overrides,
    });

    const seed = mk("seed", { bpm: 126, genre: "Electronic", mood: "Energize" });
    const freshSimilar = mk("fresh", {
      bpm: 128,
      genre: "Electronic",
      mood: "Energize",
      plays: 0,
      starred: false,
    });
    const staleFav = mk("stale-fav", {
      bpm: 82,
      genre: "Acoustic",
      mood: "Relax",
      plays: 40,
      starred: true,
    });

    recordPlayEvent(staleFav, Date.now());
    const batch = buildSmartQueueBatch(seed, [seed, staleFav, freshSimilar], [seed], [freshSimilar], "discover", 2);
    expect(batch[0].id).toBe("fresh");

    const ordered = optimizeQueueOrder(seed, [staleFav, freshSimilar]);
    expect(ordered[0].id).toBe("fresh");
  });

  it("Smart Queue prioritizes same-language tracks and Smart Skip cues untagged tracks cleanly", () => {
    const mk = (id: string, overrides: Partial<Track>): Track => ({
      id,
      title: `Track ${id}`,
      artist: `Artist ${id}`,
      album: `Album ${id}`,
      durationSecs: 200,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
      ...overrides,
    });

    const jpSeed = mk("jp-seed", { title: "夜に駆ける", artist: "YOASOBI", genre: "J-Pop" });
    const jpNext = mk("jp-next", { title: "アイドル", artist: "Ado", genre: "J-Pop" });
    const enOther = mk("en-other", { title: "Midnight Drive", artist: "The Midnight", genre: "Pop" });
    const nlTrack = mk("nl-1", { title: "Alles is voor jou", artist: "Blof", genre: "Nederpop" });

    expect(detectTrackLanguage(jpSeed)).toBe("ja");
    expect(detectTrackLanguage(enOther)).toBe("en");
    expect(detectTrackLanguage(nlTrack)).toBe("nl");

    const batch = buildSmartQueueBatch(jpSeed, [jpSeed, enOther, jpNext], [jpSeed], [], "balanced", 2);
    expect(batch[0].id).toBe("jp-next");

    // Untagged full-length track still gets Smart Skip cue-in when enabled
    const untaggedPlan = computeSmartCueInPlan(jpSeed, jpNext, true);
    expect(untaggedPlan.cueInSec).toBeGreaterThanOrEqual(3);
  });

  it("preloadNext during an active Smart Skip crossfade defers loading instead of killing the outgoing track", async () => {
    const mk = (id: string): Track => ({
      id,
      title: `Track ${id}`,
      artist: `Artist ${id}`,
      album: `Album ${id}`,
      durationSecs: 200,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
      streamUrl: `https://music.example/stream/${id}`,
    });

    const t1 = mk("mix-1");
    const t2 = mk("mix-2");
    const t3 = mk("mix-3");

    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockImplementation(() => Promise.resolve());

    audioEngine.stop();
    audioEngine.setTransitionMode("auto_mix");
    audioEngine.setDynamicSkip(true, 2.5);
    audioEngine.setSmartSkipEnabled(true);

    await audioEngine.loadAndPlay(t1, true);
    const skipPromise = audioEngine.crossfadeToTrack(t2, true);
    // Simulate playTrack calling preloadNext(t3) synchronously right after crossfadeToTrack(t2)
    audioEngine.preloadNext(t3);
    await skipPromise;

    expect(audioEngine.getDspSnapshot().isTransitioning).toBe(true);

    audioEngine.stop();
    playSpy.mockRestore();
  });

  it("selectBalancedSequence penalizes repeated artists/albums, boosts related artists, and breaks favorite streaks", () => {
    const mk = (id: string, overrides: Partial<Track>): Track => ({
      id,
      title: `Track ${id}`,
      artist: `Artist ${id}`,
      album: `Album ${id}`,
      durationSecs: 200,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
      ...overrides,
    });

    const fav1 = mk("f1", { artist: "A1", album: "Alb1", starred: true, plays: 10 });
    const fav2 = mk("f2", { artist: "A2", album: "Alb2", starred: true, plays: 10 });
    const fav3 = mk("f3", { artist: "A3", album: "Alb3", starred: true, plays: 10 });
    const related = mk("rel", { artist: "RelatedArtist", album: "RelAlb", starred: false, plays: 4 });
    const repeatArtist = mk("rep", { artist: "A2", album: "Alb2", starred: false, plays: 5 });

    // After 2 starred tracks (fav1, fav2), next pick should favor the related non-starred track over a 3rd starred or repeated artist
    const picked = selectBalancedSequence(
      [
        { track: fav3, baseScore: 60 },
        { track: repeatArtist, baseScore: 65 },
        { track: related, baseScore: 55 },
      ],
      3,
      {
        seed: fav2,
        historyContext: [fav1, fav2],
        relatedArtistNames: new Set(["relatedartist"]),
      }
    );

    expect(picked[0].id).toBe("rel");
    expect(picked[picked.length - 1].id).toBe("rep");
  });

  it("Don't Recommend flags tracks, albums, and artists with a heavy penalty in Smart Queue", () => {
    const mk = (id: string, overrides: Partial<Track>): Track => ({
      id,
      title: `Track ${id}`,
      artist: `Artist ${id}`,
      album: `Album ${id}`,
      albumId: `alb-${id}`,
      durationSecs: 200,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
      genre: "Electronic",
      mood: "Energize",
      ...overrides,
    });

    const seed = mk("seed", { artist: "Seed Artist" });
    const blockedTrack = mk("blk-t", { artist: "Good Artist 1", starred: true });
    const blockedAlbum = mk("blk-alb", { artist: "Good Artist 2", albumId: "alb-blocked", starred: true });
    const blockedArtist = mk("blk-art", { artist: "Blocked Artist", starred: true });
    const cleanTrack = mk("clean", { artist: "Fresh Artist", genre: "Electronic" });

    expect(toggleDontRecommendTrack("blk-t")).toBe(true);
    expect(toggleDontRecommendAlbum("alb-blocked")).toBe(true);
    expect(toggleDontRecommendArtist("Blocked Artist")).toBe(true);

    expect(isDontRecommendTrack("blk-t")).toBe(true);
    expect(isDontRecommendAlbum("alb-blocked")).toBe(true);
    expect(isDontRecommendArtist("blocked artist")).toBe(true);

    expect(getDontRecommendPenalty(blockedTrack)).toBeGreaterThanOrEqual(150);
    expect(getDontRecommendPenalty(blockedAlbum)).toBeGreaterThanOrEqual(150);
    expect(getDontRecommendPenalty(blockedArtist)).toBeGreaterThanOrEqual(150);
    expect(getDontRecommendPenalty(cleanTrack)).toBe(0);

    const batch = buildSmartQueueBatch(
      seed,
      [seed, blockedTrack, blockedAlbum, blockedArtist, cleanTrack],
      [seed],
      [],
      "balanced",
      4
    );
    expect(batch[0].id).toBe("clean");

    // Toggling off clears the flag & penalty
    expect(toggleDontRecommendTrack("blk-t")).toBe(false);
    expect(isDontRecommendTrack("blk-t")).toBe(false);
    expect(getDontRecommendPenalty(blockedTrack)).toBe(0);
  });

  it("AudioMuse-AI Sonic Matches drive rank-weighted dynamic queue mixing and queue optimization", () => {
    const mk = (id: string, overrides: Partial<Track>): Track => ({
      id,
      title: `Track ${id}`,
      artist: `Artist ${id}`,
      album: `Album ${id}`,
      durationSecs: 200,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
      genre: "J-Pop",
      ...overrides,
    });

    const seed = mk("seed", { artist: "Seed Artist" });
    const sonicTop = mk("sonic-1", { artist: "Sonic Artist A", genre: "Rock" });
    const sonicLower = mk("sonic-2", { artist: "Sonic Artist B", genre: "Rock" });
    const catalogOnly = mk("cat-1", { artist: "Other Artist C", genre: "J-Pop", starred: true });

    cacheSonicMatches(seed.id, [sonicTop, sonicLower]);
    expect(getCachedSonicMatches(seed.id).map((t) => t.id)).toEqual(["sonic-1", "sonic-2"]);

    // Even without passing relatedTracks explicitly, cached AudioMuse-AI sonic matches outrank unrelated catalog tracks
    const batch = buildSmartQueueBatch(seed, [seed, catalogOnly, sonicLower, sonicTop], [seed], [], "balanced", 3);
    expect(["sonic-1", "sonic-2"]).toContain(batch[0].id);
    expect(batch[batch.length - 1].id).toBe("cat-1");

    // optimizeQueueOrder pulls AudioMuse-AI sonic matches immediately after anchor
    const optimized = optimizeQueueOrder(seed, [catalogOnly, sonicLower, sonicTop], [sonicTop, sonicLower]);
    expect(optimized[0].id).toBe("sonic-1");
  });

  it("gives positive seed-artist affinity and weaves AudioMuse-AI matches throughout while preventing back-to-back artist repeats", () => {
    const mk = (id: string, overrides: Partial<Track>): Track => ({
      id,
      title: `Track ${id}`,
      artist: `Artist ${id}`,
      album: `Album ${id}`,
      durationSecs: 200,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
      genre: "Electronic",
      ...overrides,
    });

    const seed = mk("seed", { artist: "FavArtist", album: "AlbA" });
    const seedFollowup = mk("seed-2", { artist: "FavArtist", album: "AlbB" });
    const sonic1 = mk("s1", { artist: "MuseArtist1", album: "M1" });
    const sonic2 = mk("s2", { artist: "MuseArtist2", album: "M2" });
    const sonic3 = mk("s3", { artist: "MuseArtist3", album: "M3" });
    const other1 = mk("o1", { artist: "Other1", album: "O1" });
    const other2 = mk("o2", { artist: "Other2", album: "O2" });

    const batch = buildSmartQueueBatch(
      seed,
      [seed, seedFollowup, sonic1, sonic2, sonic3, other1, other2],
      [seed],
      [sonic1, sonic2, sonic3],
      "balanced",
      5
    );

    // Seed artist should NOT immediately repeat at slot 0 (artist repeat penalty enforced)
    expect(batch[0].artist).not.toBe("FavArtist");
    // Seed artist should still appear later in the queue thanks to positive seed-artist affinity
    expect(batch.some((t) => t.id === "seed-2")).toBe(true);
    // AudioMuse-AI sonic matches should make up a strong portion of the queue
    const sonicCount = batch.filter((t) => ["s1", "s2", "s3"].includes(t.id)).length;
    expect(sonicCount).toBeGreaterThanOrEqual(3);
  });

  it("audioEngine reads real 32-band FFT frames from Android Visualizer bridge when present", () => {
    const win = window as unknown as { GamifyAndroidSystem?: { getFftBins?: () => string } };
    const prevBridge = win.GamifyAndroidSystem;
    const sampleBins = Array.from({ length: 32 }, (_, i) => (i === 5 ? 210 : i * 4));
    win.GamifyAndroidSystem = {
      getFftBins: () => sampleBins.join(","),
    };

    try {
      expect(audioEngine.getFftSource()).toBe("android_visualizer");
      const data = audioEngine.getFrequencyData();
      expect(data).not.toBeNull();
      expect(data?.length).toBe(32);
      expect(data?.[5]).toBe(210);
    } finally {
      win.GamifyAndroidSystem = prevBridge;
    }
  });

  it("mid-mix skip jumps further into a louder peak and rapid multi-skip debounces into a single smooth mix", () => {
    vi.useFakeTimers();
    try {
      const mk = (id: string, overrides?: Partial<Track>): Track => ({
        id,
        title: `Track ${id}`,
        artist: `Artist ${id}`,
        album: `Album ${id}`,
        durationSecs: 210,
        bpm: 124,
        mood: "Energize",
        source: "navidrome",
        palette: ["#111", "#222", "#333"],
        streamUrl: `https://music.example/stream/${id}`,
        ...overrides,
      });

      const t0 = mk("ms-0");
      const t1 = mk("ms-1");
      const t2 = mk("ms-2");
      const t3 = mk("ms-3");
      const t4 = mk("ms-4");

      // Mid-mix skip cues further into a louder peak (>= 14s) than normal smart skip
      const normalCue = computeSmartCueInPlan(t0, t1, true, false).cueInSec;
      const midMixCue = computeSmartCueInPlan(t0, t1, true, true).cueInSec;
      expect(midMixCue).toBeGreaterThan(normalCue);
      expect(midMixCue).toBeGreaterThanOrEqual(14);

      const crossfadeSpy = vi
        .spyOn(audioEngine, "crossfadeToTrack")
        .mockImplementation(() => Promise.resolve());

      useEmifyStore.setState({
        queue: [t0, t1, t2, t3, t4],
        queueIndex: 0,
        shuffle: false,
        shuffleOrder: [],
        shuffleCursor: 0,
        repeatMode: "off",
        currentTrack: t0,
        isPlaying: true,
        smartSkipEnabled: true,
        multiSkipMixEnabled: true,
        queueClickMixEnabled: true,
      });

      // Click Next 4 times rapidly — UI advances immediately to t4, audio never cuts off mid-click
      useEmifyStore.getState().nextTrack();
      useEmifyStore.getState().nextTrack();
      useEmifyStore.getState().nextTrack();
      useEmifyStore.getState().nextTrack();

      expect(useEmifyStore.getState().currentTrack?.id).toBe("ms-4");
      expect(crossfadeSpy).not.toHaveBeenCalled();

      // After debounce window settles (~260ms), exactly 1 smooth mix fires directly into t4
      vi.advanceTimersByTime(300);
      expect(crossfadeSpy).toHaveBeenCalledTimes(1);
      expect(crossfadeSpy.mock.calls[0][0].id).toBe("ms-4");

      // Queue-click mixing: clicking t2 while playing uses crossfadeToTrack instead of hard-cut
      crossfadeSpy.mockClear();
      useEmifyStore.getState().playTrack(t2, [t0, t1, t2, t3, t4], 2);
      expect(crossfadeSpy).toHaveBeenCalledTimes(1);
      expect(crossfadeSpy.mock.calls[0][0].id).toBe("ms-2");

      crossfadeSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ShareTrackModal opens from null without violating Rules of Hooks and closes on Escape", () => {
    useEmifyStore.setState({ shareTarget: null, shareTrack: null });
    const { rerender } = render(createElement(ShareTrackModal));
    expect(screen.queryByText("Share Track")).toBeNull();

    const track: Track = {
      id: "share-1",
      title: "Midnight Groove",
      artist: "Test Artist",
      album: "Test Album",
      albumId: "alb-1",
      durationSecs: 200,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
    };

    useEmifyStore.getState().openShareModal(track);
    rerender(createElement(ShareTrackModal));
    expect(screen.getByText("Share Track")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    rerender(createElement(ShareTrackModal));
    expect(useEmifyStore.getState().shareTarget).toBeNull();
  });

  it("Jamify track sync uses crossfadeToTrack with exact clock-synced start position", () => {
    const t1: Track = {
      id: "jam-1",
      title: "Jam One",
      artist: "Artist A",
      album: "Album A",
      durationSecs: 200,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
      streamUrl: "https://music.example/stream/jam-1",
    };
    const t2: Track = {
      id: "jam-2",
      title: "Jam Two",
      artist: "Artist B",
      album: "Album B",
      durationSecs: 210,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
      streamUrl: "https://music.example/stream/jam-2",
    };

    const crossfadeSpy = vi
      .spyOn(audioEngine, "crossfadeToTrack")
      .mockImplementation(() => Promise.resolve());

    useEmifyStore.setState({
      queue: [t1, t2],
      queueIndex: 0,
      currentTrack: t1,
      isPlaying: true,
      smartSkipEnabled: true,
    });

    // Simulate Jamify sync calling playTrack with fromJamSync=true, useDynamicMix=true, syncStartSec=2.5
    useEmifyStore.getState().playTrack(t2, [t2], 0, true, true, 2.5);
    expect(crossfadeSpy).toHaveBeenCalledTimes(1);
    expect(crossfadeSpy.mock.calls[0][0].id).toBe("jam-2");
    expect(crossfadeSpy.mock.calls[0][2]).toBe(2.5);

    crossfadeSpy.mockRestore();
  });

  it("auto-end AutoMix handoff advances synchronously via loadAndPlay without restarting from 0", () => {
    const t1: Track = {
      id: "am-1",
      title: "Track One",
      artist: "Artist A",
      album: "Album A",
      durationSecs: 200,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
      streamUrl: "https://music.example/stream/am-1",
    };
    const t2: Track = {
      id: "am-2",
      title: "Track Two",
      artist: "Artist B",
      album: "Album B",
      durationSecs: 210,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
      streamUrl: "https://music.example/stream/am-2",
    };

    const loadSpy = vi
      .spyOn(audioEngine, "loadAndPlay")
      .mockImplementation(() => Promise.resolve());
    const crossfadeSpy = vi
      .spyOn(audioEngine, "crossfadeToTrack")
      .mockImplementation(() => Promise.resolve());
    const handoffSpy = vi
      .spyOn(audioEngine, "isHandedOffTrack")
      .mockImplementation((id: string) => id === "am-2");

    useEmifyStore.setState({
      queue: [t1, t2],
      queueIndex: 0,
      shuffle: false,
      repeatMode: "off",
      currentTrack: t1,
      isPlaying: true,
      smartSkipEnabled: true,
      multiSkipMixEnabled: true,
      queueClickMixEnabled: true,
    });

    // Natural track end / AutoMix handoff calls nextTrack(true) — must execute synchronously via loadAndPlay
    useEmifyStore.getState().nextTrack(true);
    expect(useEmifyStore.getState().currentTrack?.id).toBe("am-2");
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy.mock.calls[0][0].id).toBe("am-2");
    expect(crossfadeSpy).not.toHaveBeenCalled();

    handoffSpy.mockRestore();
    crossfadeSpy.mockRestore();
    loadSpy.mockRestore();
  });

  it("parseAutoEqText parses EqualizerAPO/Squiglink filters and generateTrackWaveformBars is deterministic", () => {
    const sample = [
      "# Sennheiser HD 600 Harman",
      "Preamp: -6.4 dB",
      "Filter 1: ON LSC Fc 105 Hz Gain 5.5 dB Q 0.71",
      "Filter 2: ON PK Fc 1450 Hz Gain -1.8 dB Q 1.90",
      "Filter 3: OFF HSC Fc 10000 Hz Gain 2.0 dB Q 0.70",
    ].join("\n");

    const parsed = parseAutoEqText(sample);
    expect(parsed).not.toBeNull();
    expect(parsed?.name).toBe("Sennheiser HD 600 Harman");
    expect(parsed?.preampDb).toBe(-6.4);
    expect(parsed?.bands.length).toBe(3);
    expect(parsed?.bands[0]).toMatchObject({
      enabled: true,
      type: "lowshelf",
      frequency: 105,
      gainDb: 5.5,
      q: 0.71,
    });
    expect(parsed?.bands[1]).toMatchObject({
      enabled: true,
      type: "peaking",
      frequency: 1450,
      gainDb: -1.8,
      q: 1.9,
    });
    expect(parsed?.bands[2]).toMatchObject({
      enabled: false,
      type: "highshelf",
      frequency: 10000,
    });
    expect(BUILTIN_AUTOEQ_PROFILES.length).toBeGreaterThanOrEqual(5);

    const track: Track = {
      id: "wf-1",
      title: "Waveform Test",
      artist: "Artist",
      album: "Album",
      durationSecs: 215,
      bpm: 126,
      source: "navidrome",
      palette: ["#111", "#222", "#333"],
    };
    const barsA = generateTrackWaveformBars(track, 64);
    const barsB = generateTrackWaveformBars(track, 64);
    expect(barsA).toEqual(barsB);
    expect(barsA.length).toBe(64);
    expect(barsA.every((v) => v >= 0.14 && v <= 1.0)).toBe(true);
  });

  it("parseLyricsPlusResponse preserves real word/syllable timings and never fabricates words for line-only lyrics", () => {
    const wordSynced = parseLyricsPlusResponse({
      type: "Word",
      lyrics: [
        {
          time: 29841,
          duration: 3591,
          text: "The lights go out",
          syllabus: [
            { time: 29841, duration: 331, text: "The " },
            { time: 30172, duration: 448, text: "lights " },
            { time: 30620, duration: 469, text: "go " },
            { time: 31089, duration: 549, text: "out" },
          ],
        },
        {
          time: 180108,
          duration: 3441,
          text: "compares",
          syllabus: [
            { time: 180108, duration: 482, text: "comp" },
            { time: 180590, duration: 2959, text: "ares" },
          ],
        },
      ],
    });

    expect(wordSynced).toHaveLength(2);
    expect(wordSynced[0].timeSec).toBeCloseTo(29.841, 3);
    expect(wordSynced[0].words).toHaveLength(4);
    expect(wordSynced[0].words?.[0]).toMatchObject({
      text: "The ",
      timeSec: 29.841,
    });
    expect(wordSynced[1].words?.map((w) => w.text).join("")).toBe("compares");

    const lineOnly = parseLyricsPlusResponse({
      type: "Line",
      lyrics: [
        { time: 10000, duration: 3000, text: "Standard line only" },
        { time: 14000, duration: 2500, text: "Second line", syllabus: [] },
      ],
    });
    expect(lineOnly).toHaveLength(2);
    expect(lineOnly[0].words).toBeUndefined();
    expect(lineOnly[1].words).toBeUndefined();
  });

  it("GCI - Toolset is Desktop/Mobile exclusive, off by default, and lists all 4 local capabilities", () => {
    expect(isGciSupportedPlatform("web")).toBe(false);
    expect(isGciSupportedPlatform("electron")).toBe(true);
    expect(isGciSupportedPlatform("tauri_desktop")).toBe(true);
    expect(isGciSupportedPlatform("tauri_mobile")).toBe(false);

    localStorage.clear();
    expect(loadGciToolsetEnabled()).toBe(false);
    expect(GCI_TOOLSET_LABEL).toContain("GCI - Toolset");
    expect(GCI_TOOLSET_TOOLTIP).toContain("Casting");
    expect(GCI_TOOLSET_TOOLTIP).toContain("Music Ingest");
    expect(GCI_TOOLSET_TOOLTIP).toContain("On-Disk");
    expect(GCI_TOOLSET_TOOLTIP).toContain("Scrobbling");
    expect(GCI_TOOLSET_FEATURES.map((f) => f.id)).toEqual([
      "casting",
      "ingest",
      "disk_tools",
      "scrobble_metadata",
    ]);
  });
});
