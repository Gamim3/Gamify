import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAutoSession,
  fetchAndroidAutoState,
  isAndroidTauriRuntime,
  isDirectAutoBridgeAvailable,
  qualityToMaxBitRate,
  saveAutoConfig,
  sendAutoFavorite,
  sendAutoMixConfig,
  sendAutoPlayQueue,
  sendAutoQueueJump,
  sendAutoRepeat,
  sendAutoSeek,
  sendAutoShuffle,
  sendAutoStartRadio,
  sendAutoSyncStarred,
  sendAutoTransport,
} from "../lib/androidAutoBridge";
import { audioEngine } from "../lib/audioEngine";
import { getNativeBridge } from "../lib/nativeBridge";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";

const originalUA = navigator.userAgent;

function setUserAgent(ua: string) {
  Object.defineProperty(navigator, "userAgent", {
    value: ua,
    configurable: true,
  });
}

function makeTrack(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id,
    title: `Track ${id}`,
    artist: "Daft Punk",
    album: "Discovery",
    durationSecs: 240,
    streamUrl: `https://music.example.com/rest/stream.view?id=${id}`,
    coverArtUrl: `https://music.example.com/rest/getCoverArt.view?id=${id}`,
    palette: ["#7c3aed", "#4c1d95", "#0b0c12"],
    source: "navidrome",
    starred: false,
    ...overrides,
  };
}

describe("Android Auto Bridge & Two-Way Store Sync", () => {
  let invokeMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    invokeMock = vi.fn().mockResolvedValue(null);
    (window as unknown as { __TAURI_INTERNALS__?: { invoke: typeof invokeMock } }).__TAURI_INTERNALS__ = {
      invoke: invokeMock,
    };
    setUserAgent("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36");
  });

  afterEach(() => {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    delete (window as unknown as { GamifyAutoBridge?: unknown }).GamifyAutoBridge;
    delete (window as unknown as { __GAMIFY_AUTO_BRIDGE__?: unknown }).__GAMIFY_AUTO_BRIDGE__;
    setUserAgent(originalUA);
    vi.restoreAllMocks();
  });

  it("detects Android Tauri runtime accurately", () => {
    expect(isAndroidTauriRuntime()).toBe(true);

    setUserAgent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36");
    expect(isAndroidTauriRuntime()).toBe(false);

    setUserAgent("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36");
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    expect(isAndroidTauriRuntime()).toBe(false);
  });

  it("maps streaming quality presets to Subsonic maxBitRate", () => {
    expect(qualityToMaxBitRate("original")).toBe(0);
    expect(qualityToMaxBitRate("320")).toBe(320);
    expect(qualityToMaxBitRate("192")).toBe(192);
    expect(qualityToMaxBitRate("128")).toBe(128);
    expect(qualityToMaxBitRate(undefined)).toBe(0);
  });

  it("saves auto credentials with transcoding, infiniteQueue, and scrobble preferences", async () => {
    await saveAutoConfig({
      navidromeUrl: "https://music.example.com",
      username: "driver",
      password: "pw",
      streamingQuality: "192",
      streamFormat: "opus",
      infiniteQueue: false,
      scrobbleEnabled: true,
    });

    expect(invokeMock).toHaveBeenCalledWith("save_auto_credentials", {
      navidromeUrl: "https://music.example.com",
      username: "driver",
      password: "pw",
      maxBitRate: 192,
      streamFormat: "opus",
      infiniteQueue: false,
      scrobbleEnabled: true,
    });
  });

  it("clears native session and credentials securely on logout", async () => {
    await clearAutoSession();

    expect(invokeMock).toHaveBeenCalledWith(
      "auto_player_command",
      expect.objectContaining({
        commandJson: expect.stringContaining('"action":"clear_session"'),
      })
    );
    expect(invokeMock).toHaveBeenCalledWith("clear_auto_credentials");
  });

  it("sends windowed play_queue with shuffle, repeatMode, starred, and durationSecs", () => {
    const queue = Array.from({ length: 60 }, (_, i) =>
      makeTrack(`t${i}`, { starred: i === 20, durationSecs: 180 + i })
    );
    sendAutoPlayQueue(queue, 20, { shuffle: true, repeatMode: "all" });

    expect(invokeMock).toHaveBeenCalledTimes(1);
    const [cmd, args] = invokeMock.mock.calls[0];
    expect(cmd).toBe("auto_player_command");
    const parsed = JSON.parse((args as { commandJson: string }).commandJson);
    expect(parsed.action).toBe("play_queue");
    expect(parsed.shuffle).toBe(true);
    expect(parsed.repeatMode).toBe("all");
    // Window is [start-5, start+35) = [15, 55) => 40 tracks, adjustedStart = 5
    expect(parsed.tracks).toHaveLength(40);
    expect(parsed.startIndex).toBe(5);
    expect(parsed.tracks[5].id).toBe("t20");
    expect(parsed.tracks[5].starred).toBe(true);
    expect(parsed.tracks[5].durationSecs).toBe(200);
  });

  it("sends transport, seek, shuffle, repeat, favorite, sync_starred, queue_jump, and start_radio commands", () => {
    sendAutoTransport("play");
    sendAutoTransport("pause");
    sendAutoTransport("next");
    sendAutoTransport("prev");
    sendAutoSeek(42.6);
    sendAutoShuffle(true);
    sendAutoRepeat("one");
    sendAutoFavorite("t1", true);
    sendAutoSyncStarred(["t1", "t2"]);
    sendAutoQueueJump(3);
    sendAutoStartRadio();

    const actions = invokeMock.mock.calls.map(([, args]) =>
      JSON.parse((args as { commandJson: string }).commandJson)
    );
    expect(actions.map((a) => a.action)).toEqual([
      "play",
      "pause",
      "next",
      "prev",
      "seek",
      "shuffle",
      "repeat",
      "toggle_favorite",
      "sync_starred",
      "queue_jump",
      "start_radio",
    ]);
    expect(actions[4].positionMs).toBe(42600);
    expect(actions[5].enabled).toBe(true);
    expect(actions[6].mode).toBe("one");
    expect(actions[7]).toMatchObject({ trackId: "t1", starred: true });
    expect(actions[8].trackIds).toEqual(["t1", "t2"]);
    expect(actions[9].index).toBe(3);

    // Verify strictly monotonic sequence numbers
    for (let i = 1; i < actions.length; i++) {
      expect(actions[i].seq).toBeGreaterThan(actions[i - 1].seq);
    }
  });

  it("parses extended AndroidAutoPlayerState including shuffle, repeatMode, isStarred, and queueTrackIds", async () => {
    invokeMock.mockResolvedValueOnce(
      JSON.stringify({
        trackId: "s1",
        title: "One More Time",
        artist: "Daft Punk",
        album: "Discovery",
        coverUrl: "https://music.example.com/cover/s1",
        isPlaying: true,
        positionSec: 65.5,
        durationSec: 320,
        queueIndex: 0,
        queueSize: 12,
        shuffle: true,
        repeatMode: "all",
        isStarred: true,
        queueTrackIds: ["s1", "s2", "s3"],
        updatedAtMs: 1700000000000,
      })
    );

    const state = await fetchAndroidAutoState();
    expect(state).toEqual({
      trackId: "s1",
      title: "One More Time",
      artist: "Daft Punk",
      album: "Discovery",
      coverUrl: "https://music.example.com/cover/s1",
      isPlaying: true,
      positionSec: 65.5,
      durationSec: 320,
      queueIndex: 0,
      queueSize: 12,
      shuffle: true,
      repeatMode: "all",
      isStarred: true,
      queueTrackIds: ["s1", "s2", "s3"],
      errorMessage: undefined,
      updatedAtMs: 1700000000000,
    });
  });

  it("returns null gracefully on malformed or empty Android Auto state JSON", async () => {
    invokeMock.mockResolvedValueOnce("{bad json");
    expect(await fetchAndroidAutoState()).toBeNull();

    invokeMock.mockResolvedValueOnce(JSON.stringify({ isPlaying: true }));
    expect(await fetchAndroidAutoState()).toBeNull();
  });

  it("forwards store toggleShuffle, cycleRepeatMode, and toggleStar to Android Auto when on Android Tauri", () => {
    const t1 = makeTrack("t1", { starred: false });
    useEmifyStore.setState({
      tracks: [t1],
      queue: [t1],
      queueIndex: 0,
      currentTrack: t1,
      shuffle: false,
      repeatMode: "off",
    });

    useEmifyStore.getState().toggleShuffle();
    useEmifyStore.getState().cycleRepeatMode();
    useEmifyStore.getState().toggleStar("t1");

    const payloads = invokeMock.mock.calls
      .filter(([cmd]) => cmd === "auto_player_command")
      .map(([, args]) => JSON.parse((args as { commandJson: string }).commandJson));

    expect(payloads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "shuffle", enabled: true }),
        expect.objectContaining({ action: "repeat", mode: "all" }),
        expect.objectContaining({ action: "toggle_favorite", trackId: "t1", starred: true }),
      ])
    );
  });

  it("never initializes WebView AudioContext or steals audio focus when opening app on Android Tauri", async () => {
    const audioCtxCtor = vi.fn();
    vi.stubGlobal("AudioContext", audioCtxCtor);
    try {
      const t1 = makeTrack("t1");
      await audioEngine.loadAndPlay(t1, true);
      await audioEngine.crossfadeToTrack(makeTrack("t2"), true);
      audioEngine.preloadNext(makeTrack("t3"));
      await audioEngine.togglePlay();

      expect(audioCtxCtor).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("exposes native disk offlineFs on tauri_mobile and saves track metadata for offline Android Auto", async () => {
    invokeMock.mockResolvedValueOnce("file:///data/user/0/dev.emify.client/offline_tracks/t1.mp3");
    const bridge = getNativeBridge();
    expect(bridge.platform).toBe("tauri_mobile");
    expect(bridge.offlineFs.available).toBe(true);

    const url = await bridge.offlineFs.saveTrack!(
      "t1",
      new Uint8Array([1, 2, 3]),
      "audio/mpeg",
      {
        title: "One More Time",
        artist: "Daft Punk",
        album: "Discovery",
        durationSecs: 320,
      }
    );

    expect(url).toBe("file:///data/user/0/dev.emify.client/offline_tracks/t1.mp3");
    expect(invokeMock).toHaveBeenCalledWith("offline_fs_save_track", {
      trackId: "t1",
      bytes: [1, 2, 3],
      mimeType: "audio/mpeg",
      title: "One More Time",
      artist: "Daft Punk",
      album: "Discovery",
      durationSecs: 320,
    });
  });

  it("sends crossfade/AutoMix config with clamping and optional infiniteQueue", async () => {
    await saveAutoConfig({
      navidromeUrl: "https://music.example.com",
      username: "driver",
      password: "pw",
      crossfadeSec: 6.5,
      infiniteQueue: true,
    });

    expect(invokeMock).toHaveBeenCalledWith("save_auto_credentials", {
      navidromeUrl: "https://music.example.com",
      username: "driver",
      password: "pw",
      maxBitRate: 0,
      streamFormat: "",
      infiniteQueue: true,
      scrobbleEnabled: true,
      crossfadeSec: 6.5,
    });

    sendAutoMixConfig({ crossfadeSec: 8, infiniteQueue: false });
    sendAutoMixConfig({ crossfadeSec: 99 });
    sendAutoMixConfig({ crossfadeSec: -5 });

    const mixCmds = invokeMock.mock.calls
      .filter(([cmd]) => cmd === "auto_player_command")
      .map(([, args]) => JSON.parse((args as { commandJson: string }).commandJson));

    expect(mixCmds).toHaveLength(3);
    expect(mixCmds[0]).toMatchObject({ action: "set_automix", crossfadeSec: 8, infiniteQueue: false });
    expect(mixCmds[1]).toMatchObject({ action: "set_automix", crossfadeSec: 30 });
    expect(mixCmds[1].infiniteQueue).toBeUndefined();
    expect(mixCmds[2]).toMatchObject({ action: "set_automix", crossfadeSec: 0 });
  });

  it("uses direct GamifyAutoBridge in-memory dispatch when bound and falls back to FIFO queue when unbound or throwing", async () => {
    const dispatchMock = vi.fn().mockReturnValue(true);
    const getStateMock = vi.fn().mockReturnValue(
      JSON.stringify({
        trackId: "direct-1",
        title: "Direct Track",
        artist: "Direct Artist",
        album: "Direct Album",
        coverUrl: "",
        isPlaying: true,
        positionSec: 12,
        durationSec: 200,
        queueIndex: 0,
        queueSize: 1,
        shuffle: false,
        repeatMode: "off",
        isStarred: false,
        queueTrackIds: ["direct-1"],
        updatedAtMs: 1700000001000,
      })
    );
    (window as unknown as { GamifyAutoBridge?: unknown }).GamifyAutoBridge = {
      dispatchCommand: dispatchMock,
      getLatestState: getStateMock,
    };

    expect(isDirectAutoBridgeAvailable()).toBe(true);

    // 1. Direct dispatch succeeds -> no Tauri file-queue invoke needed
    sendAutoTransport("next");
    await Promise.resolve();
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(dispatchMock.mock.calls[0][0])).toMatchObject({ action: "next" });
    expect(invokeMock).not.toHaveBeenCalled();

    // 2. Direct state read succeeds -> no Tauri state invoke needed
    const directState = await fetchAndroidAutoState();
    expect(directState?.trackId).toBe("direct-1");
    expect(invokeMock).not.toHaveBeenCalled();

    // 3. Direct dispatch returns false (service unbound) -> clean fallback to auto_player_command
    dispatchMock.mockReturnValueOnce(false);
    sendAutoTransport("prev");
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledWith(
      "auto_player_command",
      expect.objectContaining({
        commandJson: expect.stringContaining('"action":"prev"'),
      })
    );

    // 4. Direct dispatch throws -> clean fallback to auto_player_command
    dispatchMock.mockImplementationOnce(() => {
      throw new Error("bridge detached");
    });
    sendAutoTransport("play");
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledWith(
      "auto_player_command",
      expect.objectContaining({
        commandJson: expect.stringContaining('"action":"play"'),
      })
    );

    // 5. Direct state returns empty string -> clean fallback to auto_player_state
    getStateMock.mockReturnValueOnce("");
    invokeMock.mockResolvedValueOnce(
      JSON.stringify({
        trackId: "disk-1",
        title: "Disk Track",
        artist: "Disk Artist",
        isPlaying: false,
      })
    );
    const fallbackState = await fetchAndroidAutoState();
    expect(fallbackState?.trackId).toBe("disk-1");
    expect(invokeMock).toHaveBeenCalledWith("auto_player_state");
  });
});
