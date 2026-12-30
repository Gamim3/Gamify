import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DualDeckAudioEngine } from "../lib/audioEngine";
import {
  NativeAudioController,
  trackToNativeLoadRequest,
} from "../lib/nativeAudioController";
import webPkg from "../../package.json";
import { APP_FLAVOR, APP_VERSION, IS_GAMIFY_LITE } from "../lib/appFlavor";
import type {
  GamifyNativeAudioApi,
  GamifyNativeBridge,
  NativeAudioEvent,
  NativeAudioStateSnapshot,
} from "../lib/nativeBridge";
import type { Track } from "../types/music";

function makeMockTrack(id = "trk-flac-1"): Track {
  return {
    id,
    title: "Hi-Res FLAC Test",
    artist: "Audiophile Artist",
    album: "Master Tape",
    durationSecs: 240,
    starred: false,
    source: "navidrome",
    suffix: "flac",
    bpm: 124,
    replayGainTrackDb: -3.5,
    replayGainTrackPeak: 0.92,
    palette: ["#1e1b4b", "#312e81", "#0f172a"],
    streamUrl: "https://demo.navidrome.local/rest/stream?id=" + id,
  };
}

function makeMockState(overrides: Partial<NativeAudioStateSnapshot> = {}): NativeAudioStateSnapshot {
  return {
    available: true,
    isPlaying: true,
    isBuffering: false,
    trackId: "trk-flac-1",
    positionSecs: 12.5,
    durationSecs: 240,
    activeDeck: "A",
    isTransitioning: false,
    transitionProgressPct: 0,
    volume: 0.8,
    muted: false,
    playbackSpeed: 1,
    bitPerfect: false,
    bitPerfectActive: false,
    codec: "CODEC_TYPE_FLAC",
    decoderBackend: "symphonia",
    sourceSampleRate: 96000,
    outputSampleRate: 48000,
    bitsPerSample: 24,
    outputDeviceId: null,
    outputDeviceName: "USB DAC",
    eqEnabled: false,
    eqPreset: "Flat",
    preampDb: 0,
    replayGainMode: "track",
    replayGainAppliedDb: -3.5,
    replayGainLinear: 0.668,
    replayGainClippingPrevented: false,
    karaokeEnabled: false,
    vocalAttenuation: 0,
    transitionMode: "gapless",
    signalChain: ["Native PCM", "ReplayGain (-3.5 dB)", "Soft Limiter -> cpal DAC"],
    error: null,
    ...overrides,
  };
}

describe("Native Rust Audio Engine & Gamify v2.0.0 / Lite v1.0.0", () => {
  const originalWindowNative = (window as unknown as { __GAMIFY_NATIVE__?: GamifyNativeBridge })
    .__GAMIFY_NATIVE__;

  let eventHandler: ((ev: NativeAudioEvent) => void) | null = null;
  let mockAudioApi: GamifyNativeAudioApi;

  beforeEach(() => {
    window.localStorage.clear();
    eventHandler = null;
    mockAudioApi = {
      available: true,
      getState: vi.fn(async () => makeMockState()),
      listOutputDevices: vi.fn(async () => [
        { id: "default-dac", name: "USB DAC", isDefault: true },
        { id: "headphones", name: "Studio Headphones", isDefault: false },
      ]),
      loadAndPlay: vi.fn(async () => {}),
      preloadNext: vi.fn(async () => {}),
      play: vi.fn(async () => {}),
      pause: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      seek: vi.fn(async () => {}),
      setVolume: vi.fn(async () => {}),
      setMuted: vi.fn(async () => {}),
      setSpeed: vi.fn(async () => {}),
      setEq: vi.fn(async () => {}),
      setReplayGainMode: vi.fn(async () => {}),
      setKaraoke: vi.fn(async () => {}),
      setTransition: vi.fn(async () => {}),
      setBitPerfect: vi.fn(async () => {}),
      setOutputDevice: vi.fn(async () => {}),
      onEvent: vi.fn((cb) => {
        eventHandler = cb;
        return () => {
          eventHandler = null;
        };
      }),
    };

    (window as unknown as { __GAMIFY_NATIVE__?: GamifyNativeBridge }).__GAMIFY_NATIVE__ = {
      platform: "electron",
      isDesktop: true,
      window: {
        minimize: vi.fn(async () => {}),
        toggleMaximize: vi.fn(async () => false),
        close: vi.fn(async () => {}),
        startDragging: vi.fn(async () => {}),
        setTitle: vi.fn(async () => {}),
      },
      discordRpc: {
        update: vi.fn(async () => ({ mode: "tauri_ipc" as const, connected: false })),
        clear: vi.fn(async () => {}),
        status: vi.fn(async () => ({ mode: "tauri_ipc" as const, connected: false })),
      },
      offlineFs: { available: false },
      companionSidecar: { available: false },
      audioEngine: mockAudioApi,
    };
  });

  afterEach(() => {
    (window as unknown as { __GAMIFY_NATIVE__?: GamifyNativeBridge }).__GAMIFY_NATIVE__ =
      originalWindowNative;
  });

  it("maps Track metadata, BPM, and ReplayGain accurately into NativeAudioLoadRequest", () => {
    const req = trackToNativeLoadRequest(makeMockTrack("t-alac"), true, 15);
    expect(req.trackId).toBe("t-alac");
    expect(req.suffix).toBe("flac");
    expect(req.bpm).toBe(124);
    expect(req.startPositionSecs).toBe(15);
    expect(req.autoplay).toBe(true);
    expect(req.replayGain?.trackDb).toBe(-3.5);
    expect(req.replayGain?.trackPeak).toBe(0.92);
  });

  it("delegates DualDeckAudioEngine playback, DSP, Bit-Perfect, and cpal devices to Native Rust Engine", async () => {
    const engine = new DualDeckAudioEngine();
    expect(engine.isNativeAudioAvailable()).toBe(true);
    // Native Rust Audio is opt-in by default so Myxer v3 runs on DualDeckAudioEngine
    expect(engine.isNativeAudioEnabled()).toBe(false);
    engine.setNativeAudioEnabled(true);
    engine.setTransitionMode("gapless");
    expect(engine.isNativeAudioEnabled()).toBe(true);
    expect(DualDeckAudioEngine.isOutputDeviceSelectionSupported()).toBe(true);

    const devices = await DualDeckAudioEngine.listAudioOutputDevices();
    expect(devices).toHaveLength(2);
    expect(devices[0].label).toContain("USB DAC");

    const track = makeMockTrack("trk-flac-1");
    await engine.loadAndPlay(track, true);
    expect(mockAudioApi.loadAndPlay).toHaveBeenCalledTimes(1);

    let snap = engine.getDspSnapshot();
    expect(snap.activePath).toBe("native_rust_dsp");
    expect(snap.nativeAudioAvailable).toBe(true);

    await engine.setBitPerfectEnabled(true);
    expect(mockAudioApi.setBitPerfect).toHaveBeenCalledWith(true);
    snap = engine.getDspSnapshot();
    expect(snap.activePath).toBe("native_rust_bit_perfect");
    expect(snap.bitPerfectEnabled).toBe(true);

    engine.seek(42);
    expect(mockAudioApi.seek).toHaveBeenCalledWith(42);

    const endedSpy = vi.fn();
    engine.setOnTrackEnded(endedSpy);
    eventHandler?.({ event: "track_ended", data: { trackId: "trk-flac-1" } });
    expect(endedSpy).toHaveBeenCalledTimes(1);

    engine.stop();
    expect(mockAudioApi.stop).toHaveBeenCalled();
  });

  it("controller defaults to opt-in disabled, enables on demand, and cleanly disables with persisted preference", () => {
    const ctrl = new NativeAudioController({
      onState: () => {},
      onTrackEnded: () => {},
      onTrackAdvanced: () => {},
      onError: () => {},
    });
    expect(ctrl.isActive()).toBe(false);
    ctrl.setEnabled(true);
    expect(ctrl.isActive()).toBe(true);
    expect(window.localStorage.getItem("gamify_native_audio_enabled")).toBe("true");
    ctrl.setEnabled(false);
    expect(ctrl.isActive()).toBe(false);
    expect(window.localStorage.getItem("gamify_native_audio_enabled")).toBe("false");
    ctrl.dispose();
  });

  it("defaults to Gamify Full with APP_VERSION synced to package.json when VITE_GAMIFY_FLAVOR is unset", () => {
    expect(APP_FLAVOR).toBe("full");
    expect(IS_GAMIFY_LITE).toBe(false);
    expect(APP_VERSION).toBe(webPkg.version);
  });
});
