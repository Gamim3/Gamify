import type { EqSettings, ParametricEqBand, Track, TransitionMode } from "../types/music";
import { getMemorySaverSnapshot } from "./memorySaver";
import {
  getNativeBridge,
  type GamifyNativeAudioApi,
  type NativeAudioDevice,
  type NativeAudioEvent,
  type NativeAudioLoadRequest,
  type NativeAudioStateSnapshot,
} from "./nativeBridge";

export interface NativeParametricBandPayload {
  id: string;
  enabled: boolean;
  type: "peaking" | "lowshelf" | "highshelf";
  frequency: number;
  gainDb: number;
  q: number;
}

export interface NativeEqPayload {
  enabled: boolean;
  preampDb: number;
  bands: number[];
  preset: string;
  mode: "graphic" | "parametric";
  parametricBands: NativeParametricBandPayload[];
  crossfeed: number;
  stereoBalance: number;
  monoDownmix: boolean;
}

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function normalizeParametricType(type: unknown): "peaking" | "lowshelf" | "highshelf" {
  if (type === "lowshelf" || type === "highshelf" || type === "peaking") {
    return type;
  }
  const upper = typeof type === "string" ? type.trim().toUpperCase() : "";
  if (upper === "LS" || upper === "LSC" || upper === "LSQ" || upper === "LOWSHELF") {
    return "lowshelf";
  }
  if (upper === "HS" || upper === "HSC" || upper === "HSQ" || upper === "HIGHSHELF") {
    return "highshelf";
  }
  return "peaking";
}

function sanitizeParametricBands(bands: ParametricEqBand[] | undefined): NativeParametricBandPayload[] {
  if (!Array.isArray(bands)) return [];
  return bands.slice(0, 16).map((b, idx) => ({
    id: typeof b?.id === "string" && b.id.length > 0 ? b.id : `p-${idx + 1}`,
    enabled: Boolean(b?.enabled),
    type: normalizeParametricType(b?.type),
    frequency: clampFinite(b?.frequency, 20, 20000, 1000),
    gainDb: clampFinite(b?.gainDb, -24, 24, 0),
    q: clampFinite(b?.q, 0.1, 18, 0.707),
  }));
}

export function buildNativeEqPayload(settings: EqSettings): NativeEqPayload {
  const bands: number[] = [];
  for (let i = 0; i < 10; i++) {
    bands.push(clampFinite(Array.isArray(settings.bands) ? settings.bands[i] : 0, -24, 24, 0));
  }
  return {
    enabled: Boolean(settings.enabled),
    preampDb: clampFinite(settings.preampDb, -24, 24, 0),
    bands,
    preset:
      typeof settings.preset === "string" && settings.preset.trim().length > 0
        ? settings.preset
        : "Flat",
    mode: settings.mode === "parametric" ? "parametric" : "graphic",
    parametricBands: sanitizeParametricBands(settings.parametricBands),
    crossfeed: clampFinite(settings.crossfeed, 0, 1, 0),
    stereoBalance: clampFinite(settings.stereoBalance, -1, 1, 0),
    monoDownmix: Boolean(settings.monoDownmix),
  };
}

const NATIVE_AUDIO_PREF_KEY = "gamify_native_audio_enabled";
const BIT_PERFECT_PREF_KEY = "gamify_bit_perfect_enabled";
const EXCLUSIVE_MODE_PREF_KEY = "gamify_exclusive_mode_enabled";

export interface NativeAudioCallbacks {
  onState: (state: NativeAudioStateSnapshot) => void;
  onTrackEnded: (trackId: string) => void;
  onTrackAdvanced: (fromTrackId: string, toTrackId: string) => void;
  onError: (message: string) => void;
}

function readBoolPref(key: string, fallback: boolean): boolean {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // ignore storage errors
  }
  return fallback;
}

function writeBoolPref(key: string, value: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value ? "true" : "false");
  } catch {
    // ignore storage errors
  }
}

export function trackToNativeLoadRequest(
  track: Track,
  autoplay: boolean,
  startPositionSecs?: number
): NativeAudioLoadRequest {
  return {
    trackId: track.id,
    uri: track.streamUrl || "",
    suffix: track.suffix || undefined,
    durationSecs: Number.isFinite(track.durationSecs) ? track.durationSecs : undefined,
    startPositionSecs,
    bpm: typeof track.bpm === "number" && Number.isFinite(track.bpm) ? track.bpm : undefined,
    replayGain: {
      trackDb: track.replayGainTrackDb ?? null,
      albumDb: track.replayGainAlbumDb ?? null,
      trackPeak: track.replayGainTrackPeak ?? null,
      albumPeak: track.replayGainAlbumPeak ?? null,
    },
    autoplay,
  };
}

export class NativeAudioController {
  private api: GamifyNativeAudioApi | null = null;
  private available = false;
  private enabled: boolean;
  private bitPerfect: boolean;
  private exclusiveMode: boolean;
  private lastState: NativeAudioStateSnapshot | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private fftPollTimer: ReturnType<typeof setInterval> | null = null;
  private fftInFlight = false;
  private fftSubscribers = 0;
  private fftBuffer: Uint8Array | null = null;
  private fftUpdatedAt = 0;
  private unsubscribeEvent: (() => void) | null = null;
  private callbacks: NativeAudioCallbacks;
  private lastTrackEndedId: string | null = null;
  private userPaused = false;
  private trayAttached = false;

  constructor(callbacks: NativeAudioCallbacks) {
    this.callbacks = callbacks;
    this.bitPerfect = readBoolPref(BIT_PERFECT_PREF_KEY, false);
    this.exclusiveMode = readBoolPref(EXCLUSIVE_MODE_PREF_KEY, false);
    // Keep Native Audio disabled by default so Myxer v3 runs on DualDeckAudioEngine
    // unless the user explicitly opted into Native Audio, Bit-Perfect, or Exclusive DAC mode.
    this.enabled =
      readBoolPref(NATIVE_AUDIO_PREF_KEY, false) || this.bitPerfect || this.exclusiveMode;
    this.init();
  }

  private init() {
    const bridge = getNativeBridge();
    const audioApi = bridge.audioEngine;
    if (!audioApi?.available || !audioApi.getState) {
      this.available = false;
      this.api = null;
      return;
    }

    this.api = audioApi;
    this.available = true;

    if (audioApi.onEvent) {
      this.unsubscribeEvent = audioApi.onEvent((ev: NativeAudioEvent) => {
        this.handleEvent(ev);
      });
    }

    // Probe initial state asynchronously to confirm daemon / Tauri engine is alive
    void audioApi
      .getState()
      .then((snap) => {
        if (!snap || snap.available === false) {
          this.available = false;
          return;
        }
        this.available = true;
        this.lastState = snap;
        if (this.bitPerfect && audioApi.setBitPerfect) {
          void audioApi.setBitPerfect(true).catch(() => {});
        }
        if (this.exclusiveMode && audioApi.setExclusiveMode) {
          void audioApi.setExclusiveMode(true).catch(() => {});
        }
        this.callbacks.onState(snap);
      })
      .catch(() => {
        this.available = false;
      });
  }

  private handleEvent(ev: NativeAudioEvent) {
    if (ev.event === "state") {
      this.lastState = ev.data;
      this.callbacks.onState(ev.data);
    } else if (ev.event === "track_ended") {
      const data = ev.data as { trackId?: string; track_id?: string };
      const trackId = data.trackId ?? data.track_id;
      if (trackId && this.lastTrackEndedId !== trackId) {
        this.lastTrackEndedId = trackId;
        this.stopPolling();
        this.callbacks.onTrackEnded(trackId);
      }
    } else if (ev.event === "track_advanced") {
      const data = ev.data as {
        fromTrackId?: string;
        from_track_id?: string;
        toTrackId?: string;
        to_track_id?: string;
      };
      const fromTrackId = data.fromTrackId ?? data.from_track_id;
      const toTrackId = data.toTrackId ?? data.to_track_id;
      if (fromTrackId && toTrackId) {
        this.lastTrackEndedId = null;
        this.callbacks.onTrackAdvanced(fromTrackId, toTrackId);
      }
    } else if (ev.event === "error") {
      this.callbacks.onError(ev.data.message);
    }
  }

  isAvailable(): boolean {
    return this.available && this.api !== null;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isActive(): boolean {
    return this.isAvailable() && this.enabled;
  }

  isSessionActive(): boolean {
    return this.isAvailable() && (this.enabled || this.trayAttached);
  }

  isTrayAttached(): boolean {
    return this.trayAttached;
  }

  attachToLiveTraySession(isPlaying: boolean): void {
    this.trayAttached = true;
    this.lastTrackEndedId = null;
    this.userPaused = !isPlaying;
    if (this.isAvailable()) {
      if (isPlaying) {
        this.startPolling();
      }
      void this.refreshState();
      if (this.fftSubscribers > 0 && this.api?.getFft) {
        this.startFftPolling();
      }
    }
  }

  detachLiveTraySession(): void {
    if (!this.trayAttached) return;
    this.trayAttached = false;
    if (!this.enabled) {
      this.stopPolling();
    }
  }

  isBitPerfect(): boolean {
    return this.bitPerfect;
  }

  isExclusiveMode(): boolean {
    return this.exclusiveMode;
  }

  getLastState(): NativeAudioStateSnapshot | null {
    return this.lastState;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    writeBoolPref(NATIVE_AUDIO_PREF_KEY, enabled);
    if (!enabled) {
      this.stopPolling();
      void this.api?.stop?.().catch(() => {});
    }
  }

  async setBitPerfect(enabled: boolean): Promise<void> {
    this.bitPerfect = enabled;
    writeBoolPref(BIT_PERFECT_PREF_KEY, enabled);
    if (this.isAvailable() && this.api?.setBitPerfect) {
      await this.api.setBitPerfect(enabled).catch(() => {});
      await this.refreshState();
    }
  }

  async setExclusiveMode(enabled: boolean): Promise<void> {
    this.exclusiveMode = enabled;
    writeBoolPref(EXCLUSIVE_MODE_PREF_KEY, enabled);
    if (this.isAvailable() && this.api?.setExclusiveMode) {
      await this.api.setExclusiveMode(enabled).catch(() => {});
      await this.refreshState();
    }
  }

  async loadAndPlay(track: Track, autoplay = true, startPositionSecs?: number): Promise<boolean> {
    if (!this.isActive() || !this.api?.loadAndPlay || !track.streamUrl) return false;
    this.lastTrackEndedId = null;
    this.userPaused = !autoplay;
    try {
      await this.api.loadAndPlay(trackToNativeLoadRequest(track, autoplay, startPositionSecs));
      if (autoplay) {
        this.startPolling();
        void this.refreshState();
      } else {
        await this.refreshState();
      }
      return true;
    } catch (err) {
      this.callbacks.onError(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  async preloadNext(track: Track | null): Promise<void> {
    if (!this.isActive() || !this.api?.preloadNext || !track?.streamUrl) return;
    await this.api.preloadNext(trackToNativeLoadRequest(track, false)).catch(() => {});
  }

  async play(): Promise<void> {
    if (!this.isSessionActive() || !this.api?.play) return;
    this.userPaused = false;
    await this.api.play().catch(() => {});
    this.startPolling();
    void this.refreshState();
  }

  async pause(): Promise<void> {
    if (!this.isSessionActive() || !this.api?.pause) return;
    this.userPaused = true;
    await this.api.pause().catch(() => {});
    this.stopPolling();
    await this.refreshState();
  }

  async stop(): Promise<void> {
    this.userPaused = true;
    this.trayAttached = false;
    this.stopPolling();
    if (!this.isAvailable() || !this.api?.stop) return;
    await this.api.stop().catch(() => {});
    await this.refreshState();
  }

  async seek(positionSecs: number): Promise<void> {
    if (!this.isSessionActive() || !this.api?.seek) return;
    await this.api.seek(Math.max(0, positionSecs)).catch(() => {});
    await this.refreshState();
  }

  setVolume(volume: number): void {
    if (!this.isAvailable() || !this.api?.setVolume) return;
    void this.api.setVolume(Math.max(0, Math.min(1, volume))).catch(() => {});
  }

  setMuted(muted: boolean): void {
    if (!this.isAvailable() || !this.api?.setMuted) return;
    void this.api.setMuted(muted).catch(() => {});
  }

  setSpeed(speed: number): void {
    if (!this.isAvailable() || !this.api?.setSpeed) return;
    void this.api.setSpeed(Math.max(0.5, Math.min(2, speed))).catch(() => {});
  }

  setEq(settings: EqSettings): void {
    if (!this.isAvailable() || !this.api) return;
    if (this.api.setEq) {
      const payload: NativeEqPayload = buildNativeEqPayload(settings);
      void this.api.setEq(payload).catch(() => {});
    }
    if (this.api.setReplayGainMode) {
      void this.api.setReplayGainMode(settings.replayGain).catch(() => {});
    }
  }

  setKaraoke(enabled: boolean, attenuation: number): void {
    if (!this.isAvailable() || !this.api?.setKaraoke) return;
    void this.api.setKaraoke({ enabled, attenuation }).catch(() => {});
  }

  setTransition(mode: TransitionMode, crossfadeSecs: number): void {
    if (!this.isAvailable() || !this.api?.setTransition) return;
    const nativeMode = mode === "myxer" ? "auto_mix" : mode;
    void this.api.setTransition({ mode: nativeMode, crossfadeSecs }).catch(() => {});
  }

  async listOutputDevices(): Promise<NativeAudioDevice[]> {
    if (!this.isAvailable() || !this.api?.listOutputDevices) return [];
    return this.api.listOutputDevices().catch(() => []);
  }

  async setOutputDevice(deviceId: string | null): Promise<{ ok: boolean; error?: string }> {
    if (!this.isAvailable() || !this.api?.setOutputDevice) {
      return { ok: false, error: "Native audio engine unavailable" };
    }
    try {
      await this.api.setOutputDevice(deviceId && deviceId !== "default" ? deviceId : null);
      await this.refreshState();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async refreshState(): Promise<NativeAudioStateSnapshot | null> {
    if (!this.isAvailable() || !this.api?.getState) return null;
    try {
      const snap = await this.api.getState();
      if (snap) {
        const prevState = this.lastState;
        this.lastState = snap;
        this.callbacks.onState(snap);
        if (
          prevState?.isPlaying &&
          (!prevState.trackId || prevState.trackId === snap.trackId) &&
          !snap.isPlaying &&
          !this.userPaused &&
          !snap.isBuffering &&
          snap.trackId &&
          snap.durationSecs > 0 &&
          snap.positionSecs >= Math.max(0, snap.durationSecs - 1.0) &&
          this.lastTrackEndedId !== snap.trackId
        ) {
          this.lastTrackEndedId = snap.trackId;
          this.stopPolling();
          this.callbacks.onTrackEnded(snap.trackId);
        }
      }
      return snap;
    } catch {
      return null;
    }
  }

  setVisualizerActive(active: boolean): void {
    this.fftSubscribers = Math.max(0, this.fftSubscribers + (active ? 1 : -1));
    if (this.fftSubscribers > 0 && this.isAvailable() && this.api?.getFft) {
      this.startFftPolling();
    } else if (this.fftSubscribers === 0) {
      this.stopFftPolling();
    }
  }

  getLatestFft(): Uint8Array | null {
    if (!this.fftBuffer) return null;
    if (Date.now() - this.fftUpdatedAt > 500) return null;
    return this.fftBuffer;
  }

  private startFftPolling() {
    if (this.fftPollTimer !== null) return;
    this.fftPollTimer = setInterval(() => {
      if (this.fftInFlight || !this.isSessionActive() || !this.api?.getFft) return;
      if (getMemorySaverSnapshot().shouldPauseEffects) return;
      if (this.lastState && !this.lastState.isPlaying) return;
      this.fftInFlight = true;
      void this.api
        .getFft()
        .then((bins: unknown) => {
          if (bins instanceof Uint8Array && bins.length > 0) {
            if (!this.fftBuffer || this.fftBuffer.length !== bins.length) {
              this.fftBuffer = new Uint8Array(bins.length);
            }
            this.fftBuffer.set(bins);
            this.fftUpdatedAt = Date.now();
          } else if (bins instanceof ArrayBuffer && bins.byteLength > 0) {
            const view = new Uint8Array(bins);
            if (!this.fftBuffer || this.fftBuffer.length !== view.length) {
              this.fftBuffer = new Uint8Array(view.length);
            }
            this.fftBuffer.set(view);
            this.fftUpdatedAt = Date.now();
          } else if (Array.isArray(bins) && bins.length > 0) {
            if (!this.fftBuffer || this.fftBuffer.length !== bins.length) {
              this.fftBuffer = new Uint8Array(bins.length);
            }
            for (let i = 0; i < bins.length; i++) {
              this.fftBuffer[i] = Math.max(0, Math.min(255, Math.round(Number(bins[i]) || 0)));
            }
            this.fftUpdatedAt = Date.now();
          }
        })
        .catch(() => {})
        .finally(() => {
          this.fftInFlight = false;
        });
    }, 33);
  }

  private stopFftPolling() {
    if (this.fftPollTimer !== null) {
      clearInterval(this.fftPollTimer);
      this.fftPollTimer = null;
    }
    this.fftInFlight = false;
  }

  private startPolling() {
    if (this.pollTimer !== null) return;
    // stopPolling() is called on pause/stop/track_ended, so pollTimer only runs while playing.
    const intervalMs = this.unsubscribeEvent ? 350 : 250;
    this.pollTimer = setInterval(() => {
      void this.refreshState();
    }, intervalMs);
  }

  private stopPolling() {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  dispose() {
    this.stopPolling();
    this.stopFftPolling();
    this.unsubscribeEvent?.();
    this.unsubscribeEvent = null;
  }
}
