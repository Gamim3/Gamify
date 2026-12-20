import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildNativeEqPayload,
  NativeAudioController,
  type NativeEqPayload,
} from "../lib/nativeAudioController";
import type {
  GamifyNativeAudioApi,
  GamifyNativeBridge,
  NativeAudioStateSnapshot,
} from "../lib/nativeBridge";
import type { EqSettings } from "../types/music";

function makeMockState(): NativeAudioStateSnapshot {
  return {
    available: true,
    isPlaying: false,
    isBuffering: false,
    trackId: null,
    positionSecs: 0,
    durationSecs: 0,
    activeDeck: "A",
    isTransitioning: false,
    transitionProgressPct: 0,
    volume: 1,
    muted: false,
    playbackSpeed: 1,
    bitPerfect: false,
    bitPerfectActive: false,
    codec: null,
    decoderBackend: null,
    sourceSampleRate: null,
    outputSampleRate: 48000,
    bitsPerSample: null,
    outputDeviceId: null,
    outputDeviceName: "Default DAC",
    eqEnabled: false,
    eqPreset: "Flat",
    preampDb: 0,
    replayGainMode: "off",
    replayGainAppliedDb: 0,
    replayGainLinear: 1,
    replayGainClippingPrevented: false,
    karaokeEnabled: false,
    vocalAttenuation: 0,
    transitionMode: "gapless",
    signalChain: ["Native PCM", "Soft Limiter -> cpal DAC"],
    error: null,
  };
}

describe("v2.6.1 Rust DSP Parity & set_eq JSON-RPC IPC", () => {
  const originalWindowNative = (window as unknown as { __GAMIFY_NATIVE__?: GamifyNativeBridge })
    .__GAMIFY_NATIVE__;

  let setEqSpy: ReturnType<typeof vi.fn>;
  let setReplayGainSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    window.localStorage.clear();
    setEqSpy = vi.fn().mockResolvedValue(undefined);
    setReplayGainSpy = vi.fn().mockResolvedValue(undefined);

    const mockAudioApi: GamifyNativeAudioApi = {
      available: true,
      getState: vi.fn().mockResolvedValue(makeMockState()),
      setEq: setEqSpy as unknown as GamifyNativeAudioApi["setEq"],
      setReplayGainMode: setReplayGainSpy as unknown as GamifyNativeAudioApi["setReplayGainMode"],
      stop: vi.fn().mockResolvedValue(undefined),
    };

    (window as unknown as { __GAMIFY_NATIVE__?: GamifyNativeBridge }).__GAMIFY_NATIVE__ = {
      platform: "tauri_desktop",
      isDesktop: true,
      window: {
        minimize: vi.fn().mockResolvedValue(undefined),
        toggleMaximize: vi.fn().mockResolvedValue(false),
        close: vi.fn().mockResolvedValue(undefined),
        startDragging: vi.fn().mockResolvedValue(undefined),
        setTitle: vi.fn().mockResolvedValue(undefined),
      },
      discordRpc: {
        update: vi.fn().mockResolvedValue({ mode: "tauri_ipc", connected: false }),
        clear: vi.fn().mockResolvedValue(undefined),
        status: vi.fn().mockResolvedValue({ mode: "tauri_ipc", connected: false }),
      },
      offlineFs: { available: false },
      companionSidecar: { available: false },
      audioEngine: mockAudioApi,
    };
  });

  afterEach(() => {
    if (originalWindowNative === undefined) {
      delete (window as unknown as { __GAMIFY_NATIVE__?: GamifyNativeBridge }).__GAMIFY_NATIVE__;
    } else {
      (window as unknown as { __GAMIFY_NATIVE__?: GamifyNativeBridge }).__GAMIFY_NATIVE__ =
        originalWindowNative;
    }
  });

  it("builds full parametric EQ, crossfeed, stereo balance, and mono downmix payload", () => {
    const settings: EqSettings = {
      enabled: true,
      preset: "HD 650 Harman",
      preampDb: -6.1,
      bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      replayGain: "track",
      playbackSpeed: 1,
      mode: "parametric",
      parametricBands: [
        { id: "b1", enabled: true, type: "lowshelf", frequency: 105, gainDb: 5.5, q: 0.71 },
        { id: "b2", enabled: true, type: "peaking", frequency: 3500, gainDb: -1.6, q: 2.5 },
        { id: "b3", enabled: false, type: "highshelf", frequency: 10000, gainDb: 2.2, q: 0.71 },
      ],
      crossfeed: 0.65,
      stereoBalance: -0.35,
      monoDownmix: true,
    };

    const payload = buildNativeEqPayload(settings);
    expect(payload).toEqual<NativeEqPayload>({
      enabled: true,
      preampDb: -6.1,
      bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      preset: "HD 650 Harman",
      mode: "parametric",
      parametricBands: [
        { id: "b1", enabled: true, type: "lowshelf", frequency: 105, gainDb: 5.5, q: 0.71 },
        { id: "b2", enabled: true, type: "peaking", frequency: 3500, gainDb: -1.6, q: 2.5 },
        { id: "b3", enabled: false, type: "highshelf", frequency: 10000, gainDb: 2.2, q: 0.71 },
      ],
      crossfeed: 0.65,
      stereoBalance: -0.35,
      monoDownmix: true,
    });
  });

  it("preserves backwards compatibility for legacy 10-band graphic EQ settings", () => {
    const legacy: EqSettings = {
      enabled: true,
      preset: "Bass Boost",
      preampDb: -2,
      bands: [5, 4, 2, 0, 0, 0, 1, 2, 3, 2],
      replayGain: "off",
      playbackSpeed: 1,
    };

    const payload = buildNativeEqPayload(legacy);
    expect(payload.mode).toBe("graphic");
    expect(payload.bands).toEqual([5, 4, 2, 0, 0, 0, 1, 2, 3, 2]);
    expect(payload.parametricBands).toEqual([]);
    expect(payload.crossfeed).toBe(0);
    expect(payload.stereoBalance).toBe(0);
    expect(payload.monoDownmix).toBe(false);
  });

  it("clamps extreme and non-finite DSP values for zero-NaN IPC safety", () => {
    const bad: EqSettings = {
      enabled: true,
      preset: "",
      preampDb: Number.NaN,
      bands: [Number.POSITIVE_INFINITY, -999, 50],
      replayGain: "album",
      playbackSpeed: 1,
      mode: "parametric",
      parametricBands: [
        {
          id: "",
          enabled: true,
          type: "peaking",
          frequency: Number.NaN,
          gainDb: Number.POSITIVE_INFINITY,
          q: -5,
        },
        {
          id: "hi",
          enabled: true,
          type: "highshelf",
          frequency: 99999,
          gainDb: -999,
          q: 999,
        },
      ],
      crossfeed: 3.5,
      stereoBalance: Number.NEGATIVE_INFINITY,
      monoDownmix: false,
    };

    const payload = buildNativeEqPayload(bad);
    expect(payload.preset).toBe("Flat");
    expect(payload.preampDb).toBe(0);
    expect(payload.bands).toHaveLength(10);
    expect(payload.bands[0]).toBe(0);
    expect(payload.bands[1]).toBe(-24);
    expect(payload.bands[2]).toBe(24);
    expect(payload.bands.every((v) => Number.isFinite(v))).toBe(true);
    expect(payload.parametricBands[0]).toEqual({
      id: "p-1",
      enabled: true,
      type: "peaking",
      frequency: 1000,
      gainDb: 0,
      q: 0.1,
    });
    expect(payload.parametricBands[1]).toEqual({
      id: "hi",
      enabled: true,
      type: "highshelf",
      frequency: 20000,
      gainDb: -24,
      q: 18,
    });
    expect(payload.crossfeed).toBe(1);
    expect(payload.stereoBalance).toBe(0);
  });

  it("forwards all extended EQ/DSP settings from NativeAudioController.setEq over IPC", () => {
    const controller = new NativeAudioController({
      onState: vi.fn(),
      onTrackEnded: vi.fn(),
      onTrackAdvanced: vi.fn(),
      onError: vi.fn(),
    });

    controller.setEq({
      enabled: true,
      preset: "AutoEQ Custom",
      preampDb: -3.5,
      bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      replayGain: "album",
      playbackSpeed: 1,
      mode: "parametric",
      parametricBands: [
        { id: "p1", enabled: true, type: "lowshelf", frequency: 80, gainDb: 3.2, q: 0.71 },
        { id: "p2", enabled: true, type: "peaking", frequency: 1200, gainDb: -2.0, q: 1.8 },
      ],
      crossfeed: 0.4,
      stereoBalance: 0.2,
      monoDownmix: false,
    });

    expect(setEqSpy).toHaveBeenCalledTimes(1);
    const sent = setEqSpy.mock.calls[0][0] as NativeEqPayload;
    expect(sent.mode).toBe("parametric");
    expect(sent.parametricBands).toHaveLength(2);
    expect(sent.parametricBands[0].type).toBe("lowshelf");
    expect(sent.crossfeed).toBe(0.4);
    expect(sent.stereoBalance).toBe(0.2);
    expect(sent.monoDownmix).toBe(false);
    expect(setReplayGainSpy).toHaveBeenCalledWith("album");

    controller.dispose();
  });
});
