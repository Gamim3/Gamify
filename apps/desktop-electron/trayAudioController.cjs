"use strict";

const path = require("node:path");

let cachedHeadlessMyxerFlow = null;

function getHeadlessMyxerFlow() {
  if (cachedHeadlessMyxerFlow) return cachedHeadlessMyxerFlow;
  try {
    cachedHeadlessMyxerFlow = require(
      path.join(__dirname, "dist-headless", "headlessMyxerFlow.cjs")
    );
    return cachedHeadlessMyxerFlow;
  } catch (err) {
    console.warn(
      "[trayAudioController] Failed to load dist-headless/headlessMyxerFlow.cjs:",
      err && err.message ? err.message : err
    );
    return null;
  }
}

function toNativeTransitionMode(mode) {
  switch (mode) {
    case "myxer":
    case "auto_mix":
      return "auto_mix";
    case "crossfade":
    case "smart_crossfade":
    case "sweet_fade":
      return "smart_crossfade";
    case "off":
      return "off";
    case "gapless":
    default:
      return "gapless";
  }
}

function buildLoadRequest(track, { autoplay = true, startPositionSecs = 0 } = {}) {
  const req = {
    trackId: String(track.id),
    uri: String(track.streamUrl || ""),
    autoplay: Boolean(autoplay),
  };
  if (typeof track.suffix === "string" && track.suffix.trim()) {
    req.suffix = track.suffix.trim();
  }
  if (typeof track.durationSecs === "number" && Number.isFinite(track.durationSecs) && track.durationSecs > 0) {
    req.durationSecs = track.durationSecs;
  }
  if (typeof startPositionSecs === "number" && Number.isFinite(startPositionSecs) && startPositionSecs > 0) {
    req.startPositionSecs = startPositionSecs;
  }
  if (typeof track.bpm === "number" && Number.isFinite(track.bpm) && track.bpm > 0) {
    req.bpm = track.bpm;
  }
  if (
    track.replayGainTrackDb != null ||
    track.replayGainAlbumDb != null ||
    track.replayGainTrackPeak != null ||
    track.replayGainAlbumPeak != null
  ) {
    req.replayGain = {
      trackDb: track.replayGainTrackDb ?? null,
      albumDb: track.replayGainAlbumDb ?? null,
      trackPeak: track.replayGainTrackPeak ?? null,
      albumPeak: track.replayGainAlbumPeak ?? null,
    };
  }
  return req;
}

function clampUnit(value, fallback = 1) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(1, num));
}

// Match DualDeckAudioEngine.getPerceptualGain() (audioEngine.ts:2759) so closing to tray
// produces 0.0 dB volume difference instead of a +7.2 dB jump at 50% slider.
function toPerceptualGain(uiVolume) {
  const v = clampUnit(uiVolume, 1);
  if (v <= 0) return 0;
  return Math.pow(v, 2.2);
}

function fromPerceptualGain(linearGain) {
  const g = clampUnit(linearGain, 1);
  if (g <= 0) return 0;
  return Math.pow(g, 1 / 2.2);
}

function sanitizeEqPayload(raw) {
  if (!raw || typeof raw !== "object") return null;
  const clampNum = (v, min, max, fallback) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  };
  const bands = [];
  for (let i = 0; i < 10; i++) {
    bands.push(clampNum(Array.isArray(raw.bands) ? raw.bands[i] : 0, -24, 24, 0));
  }
  const parametricBands = Array.isArray(raw.parametricBands)
    ? raw.parametricBands.slice(0, 16).map((b, idx) => ({
        id: typeof b?.id === "string" && b.id.length > 0 ? b.id : `p-${idx + 1}`,
        enabled: Boolean(b?.enabled),
        type:
          b?.type === "lowshelf" || b?.type === "highshelf" || b?.type === "peaking"
            ? b.type
            : "peaking",
        frequency: clampNum(b?.frequency, 20, 20000, 1000),
        gainDb: clampNum(b?.gainDb, -24, 24, 0),
        q: clampNum(b?.q, 0.1, 18, 0.707),
      }))
    : [];
  return {
    enabled: Boolean(raw.enabled),
    preampDb: clampNum(raw.preampDb, -24, 24, 0),
    bands,
    preset: typeof raw.preset === "string" && raw.preset.trim() ? raw.preset : "Flat",
    mode: raw.mode === "parametric" ? "parametric" : "graphic",
    parametricBands,
    crossfeed: clampNum(raw.crossfeed, 0, 1, 0),
    stereoBalance: clampNum(raw.stereoBalance, -1, 1, 0),
    monoDownmix: Boolean(raw.monoDownmix),
  };
}

function parseAnalysisJson(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

class TrayAudioController {
  constructor() {
    this.active = false;
    this.queue = [];
    this.queueIndex = -1;
    this.infiniteQueue = false;
    this.smartQueueMode = "balanced";
    this.repeatMode = "off";
    this.shuffle = false;
    this.transitionMode = "gapless";
    this.crossfadeSecs = 6;
    this.myxerPreset = "dynamic";
    this.myxerTuning = null;
    this.serverKey = "";
    this.volume = 1;
    this.muted = false;
    this.playbackSpeed = 1;
    this.eqSettings = null;
    this.replayGainMode = "off";
    this.karaokeSettings = null;
    this.isPlaying = false;
    this.positionSecs = 0;

    this.nativeAudio = null;
    this.onStateChanged = null;
    this.updateMpris = null;
    this.extendingQueue = false;
    this.lastHandledTrackEndId = null;
    this.pendingSkipTargetId = null;
  }

  isActive() {
    return Boolean(this.active);
  }

  getCurrentTrack() {
    if (this.queueIndex >= 0 && this.queueIndex < this.queue.length) {
      return this.queue[this.queueIndex] || null;
    }
    return null;
  }

  getSummary() {
    const currentTrack = this.getCurrentTrack();
    return {
      active: this.active,
      isPlaying: this.isPlaying,
      queueIndex: this.queueIndex,
      queueLength: this.queue.length,
      currentTrack: currentTrack
        ? {
            id: currentTrack.id,
            title: currentTrack.title,
            artist: currentTrack.artist,
            album: currentTrack.album,
          }
        : null,
    };
  }

  getNextIndex(step = 1, { manual = false } = {}) {
    const len = this.queue.length;
    if (len === 0) return -1;
    if (step > 0) {
      if (!manual && this.repeatMode === "one") {
        return this.queueIndex >= 0 && this.queueIndex < len ? this.queueIndex : 0;
      }
      if (this.queueIndex + 1 < len) {
        return this.queueIndex + 1;
      }
      if (this.repeatMode === "all") {
        return 0;
      }
      return -1;
    }
    if (step < 0) {
      if (this.queueIndex - 1 >= 0) {
        return this.queueIndex - 1;
      }
      if (this.repeatMode === "all") {
        return len - 1;
      }
      return 0;
    }
    return this.queueIndex;
  }

  pushMprisState() {
    if (!this.nativeAudio) return;
    const track = this.getCurrentTrack();
    const payload = {
      trackId: track?.id || "",
      title: track?.title || "",
      artist: track?.artist || "",
      album: track?.album || "",
      coverArtUrl: track?.coverArtUrl || "",
      durationSec: Number.isFinite(track?.durationSecs) ? track.durationSecs : 0,
      positionSec: Number.isFinite(this.positionSecs) ? this.positionSecs : 0,
      isPlaying: Boolean(this.isPlaying && track),
      playbackStatus: !track ? "Stopped" : this.isPlaying ? "Playing" : "Paused",
      volume: Number.isFinite(this.volume) ? this.volume : 1,
      canGoNext: this.getNextIndex(1, { manual: true }) >= 0,
      canGoPrevious: this.queue.length > 0,
      canPlay: Boolean(track),
      canPause: Boolean(track),
      canSeek: Boolean(track),
    };
    if (typeof this.updateMpris === "function") {
      try {
        this.updateMpris(payload);
        return;
      } catch {
        // fall back to direct daemon RPC
      }
    }
    this.nativeAudio.call("set_mpris_state", payload).catch(() => {});
  }

  async enterTrayMode(snapshot, opts = {}) {
    const snap = snapshot && typeof snapshot === "object" ? snapshot : {};
    this.nativeAudio = opts.nativeAudio || this.nativeAudio;
    this.onStateChanged = typeof opts.onStateChanged === "function" ? opts.onStateChanged : null;
    this.updateMpris = typeof opts.updateMpris === "function" ? opts.updateMpris : null;

    // Lazily require headlessMyxerFlow.cjs ONLY when entering tray destroy mode
    getHeadlessMyxerFlow();

    const incomingQueue = Array.isArray(snap.queue) ? snap.queue.slice() : [];
    let idx =
      typeof snap.queueIndex === "number" && Number.isInteger(snap.queueIndex)
        ? snap.queueIndex
        : -1;

    if (snap.currentTrack && snap.currentTrack.id) {
      if (idx < 0 || idx >= incomingQueue.length || incomingQueue[idx]?.id !== snap.currentTrack.id) {
        const found = incomingQueue.findIndex((t) => t && t.id === snap.currentTrack.id);
        if (found >= 0) {
          idx = found;
          incomingQueue[found] = { ...incomingQueue[found], ...snap.currentTrack };
        } else {
          incomingQueue.unshift(snap.currentTrack);
          idx = 0;
        }
      } else {
        incomingQueue[idx] = { ...incomingQueue[idx], ...snap.currentTrack };
      }
    }

    this.active = true;
    this.queue = incomingQueue;
    this.queueIndex = idx;
    this.infiniteQueue = Boolean(snap.infiniteQueue);
    this.smartQueueMode = typeof snap.smartQueueMode === "string" ? snap.smartQueueMode : "balanced";
    this.repeatMode =
      snap.repeatMode === "one" || snap.repeatMode === "all" ? snap.repeatMode : "off";
    this.shuffle = Boolean(snap.shuffle);
    this.transitionMode = typeof snap.transitionMode === "string" ? snap.transitionMode : "gapless";
    this.crossfadeSecs =
      typeof snap.crossfadeSecs === "number" && Number.isFinite(snap.crossfadeSecs)
        ? Math.max(0, Math.min(20, snap.crossfadeSecs))
        : 6;
    this.myxerPreset = typeof snap.myxerPreset === "string" ? snap.myxerPreset : "dynamic";
    this.myxerTuning = snap.myxerTuning && typeof snap.myxerTuning === "object" ? snap.myxerTuning : null;
    this.serverKey = typeof snap.serverKey === "string" ? snap.serverKey : "";
    this.volume =
      typeof snap.volume === "number" && Number.isFinite(snap.volume)
        ? Math.max(0, Math.min(1, snap.volume))
        : 1;
    this.muted = Boolean(snap.muted);
    this.playbackSpeed =
      typeof snap.playbackSpeed === "number" && Number.isFinite(snap.playbackSpeed)
        ? Math.max(0.5, Math.min(2.0, snap.playbackSpeed))
        : 1;
    this.eqSettings = sanitizeEqPayload(snap.eqSettings);
    this.replayGainMode = typeof snap.replayGainMode === "string" ? snap.replayGainMode : "off";
    this.karaokeSettings =
      snap.karaokeSettings && typeof snap.karaokeSettings === "object" ? snap.karaokeSettings : null;
    this.isPlaying = Boolean(snap.isPlaying);
    this.positionSecs =
      typeof snap.positionSecs === "number" && Number.isFinite(snap.positionSecs)
        ? Math.max(0, snap.positionSecs)
        : 0;
    this.lastHandledTrackEndId = null;
    this.pendingSkipTargetId = null;

    const currentTrack = this.getCurrentTrack();
    if (currentTrack?.streamUrl && this.nativeAudio) {
      this.nativeAudio.ensureStarted();

      const applyOps = [
        this.nativeAudio.call("set_volume", { volume: toPerceptualGain(this.volume) }).catch(() => {}),
        this.nativeAudio.call("set_muted", { muted: this.muted }).catch(() => {}),
        this.nativeAudio.call("set_playback_speed", { speed: this.playbackSpeed }).catch(() => {}),
        this.nativeAudio
          .call("set_replay_gain_mode", { mode: this.replayGainMode || "off" })
          .catch(() => {}),
        this.nativeAudio
          .call("set_transition", {
            mode: toNativeTransitionMode(this.transitionMode),
            crossfadeSecs: this.crossfadeSecs,
          })
          .catch(() => {}),
      ];
      if (this.eqSettings) {
        applyOps.push(this.nativeAudio.call("set_eq", this.eqSettings).catch(() => {}));
      }
      if (this.karaokeSettings) {
        applyOps.push(this.nativeAudio.call("set_karaoke", this.karaokeSettings).catch(() => {}));
      }
      await Promise.all(applyOps);

      // If the renderer wasn't already playing through the native daemon, hand off via load_and_play
      if (!snap.nativeAudioAlreadyActive) {
        const loadReq = buildLoadRequest(currentTrack, {
          autoplay: this.isPlaying,
          startPositionSecs: this.positionSecs,
        });
        await this.nativeAudio.call("load_and_play", loadReq).catch(() => {});
      }

      if (this.infiniteQueue && this.queue.length - 1 - this.queueIndex <= 2) {
        await this.maybeExtendFlowQueue().catch(() => {});
      }
      await this.prepareNextMyxerPlan().catch(() => {});
      this.pushMprisState();
    }

    if (this.onStateChanged) {
      try {
        this.onStateChanged(this.getSummary());
      } catch {
        // ignore listener errors
      }
    }

    return { ok: true, active: this.active };
  }

  async lookupMyxerAnalysis(trackId) {
    if (!this.nativeAudio || !this.serverKey || !trackId) return null;
    try {
      const raw = await this.nativeAudio.call("catalog_get_myxer_analysis", {
        serverKey: this.serverKey,
        trackId: String(trackId),
      });
      return parseAnalysisJson(raw);
    } catch {
      return null;
    }
  }

  async prepareNextMyxerPlan() {
    if (!this.active || !this.nativeAudio) return null;
    const outgoing = this.getCurrentTrack();
    const nextIdx = this.getNextIndex(1, { manual: false });
    const incoming = nextIdx >= 0 ? this.queue[nextIdx] : null;
    if (!outgoing || !incoming || !incoming.streamUrl) {
      return null;
    }

    const headless = getHeadlessMyxerFlow();
    let plan = null;
    if (headless && typeof headless.computeMyxerPlan === "function") {
      try {
        const [outgoingAnalysis, incomingAnalysis] = await Promise.all([
          this.lookupMyxerAnalysis(outgoing.id),
          this.lookupMyxerAnalysis(incoming.id),
        ]);
        const tuning =
          typeof headless.sanitizeMyxerTuning === "function"
            ? headless.sanitizeMyxerTuning(this.myxerTuning)
            : this.myxerTuning;
        plan = headless.computeMyxerPlan({
          outgoing,
          incoming,
          outgoingAnalysis,
          incomingAnalysis,
          preset: this.myxerPreset || "dynamic",
          shuffleEnabled: Boolean(this.shuffle),
          baseDurationSec: this.crossfadeSecs || 8,
          tuning,
        });
      } catch {
        plan = null;
      }
    }

    if (plan) {
      await this.nativeAudio.call("set_myxer_plan", plan).catch(() => {});
    }

    const preloadReq = buildLoadRequest(incoming, {
      autoplay: false,
      startPositionSecs: plan && Number.isFinite(plan.cueInSec) ? plan.cueInSec : 0,
    });
    await this.nativeAudio.call("preload_next", preloadReq).catch(() => {});
    return plan;
  }

  async maybeExtendFlowQueue() {
    if (!this.active || !this.infiniteQueue || !this.nativeAudio || this.extendingQueue) {
      return 0;
    }
    const remaining = this.queue.length - 1 - this.queueIndex;
    if (remaining > 2 || !this.serverKey) {
      return 0;
    }
    const headless = getHeadlessMyxerFlow();
    if (!headless || typeof headless.buildFlowQueueBatch !== "function") {
      return 0;
    }

    this.extendingQueue = true;
    try {
      let corpus = await this.nativeAudio
        .call("catalog_export_flow_corpus", { serverKey: this.serverKey })
        .catch(() => null);
      if (!Array.isArray(corpus) || corpus.length === 0) {
        corpus = null;
        return 0;
      }
      const seed = this.getCurrentTrack();
      const batch = headless.buildFlowQueueBatch(
        seed,
        corpus,
        this.queue,
        [],
        this.smartQueueMode || "balanced",
        12
      );
      // Drop the full corpus immediately after scoring so V8 can reclaim it
      corpus = null;

      if (Array.isArray(batch) && batch.length > 0) {
        const playable = batch.filter((t) => t && t.id && t.streamUrl);
        if (playable.length > 0) {
          this.queue.push(...playable);
          return playable.length;
        }
      }
      return 0;
    } finally {
      this.extendingQueue = false;
    }
  }

  async handleAudioEvent(ev) {
    if (!this.active || !ev || typeof ev !== "object") return false;

    if (ev.event === "track_advanced") {
      const fromTrackId = ev.data?.fromTrackId || null;
      const toTrackId = ev.data?.toTrackId || null;
      this.lastHandledTrackEndId = fromTrackId;

      const currentTrack = this.getCurrentTrack();
      const alreadyAtTarget = Boolean(toTrackId && currentTrack?.id === toTrackId);
      if (alreadyAtTarget) {
        // Manual skip crossfade just completed for the track we already advanced queueIndex to;
        // do NOT advance queueIndex a second time!
        this.pendingSkipTargetId = null;
      } else {
        let targetIdx = -1;
        if (toTrackId) {
          for (let i = Math.max(0, this.queueIndex + 1); i < this.queue.length; i++) {
            if (this.queue[i]?.id === toTrackId) {
              targetIdx = i;
              break;
            }
          }
          if (targetIdx < 0) {
            targetIdx = this.queue.findIndex((t) => t && t.id === toTrackId);
          }
        }
        if (targetIdx < 0) {
          targetIdx = this.getNextIndex(1, { manual: false });
        }
        if (targetIdx >= 0 && targetIdx < this.queue.length) {
          this.queueIndex = targetIdx;
        }
        if (this.pendingSkipTargetId === toTrackId) {
          this.pendingSkipTargetId = null;
        }
      }
      this.positionSecs = 0;
      this.isPlaying = true;
      this.pushMprisState();

      await this.maybeExtendFlowQueue().catch(() => {});
      await this.prepareNextMyxerPlan().catch(() => {});

      if (this.onStateChanged) {
        try {
          this.onStateChanged(this.getSummary());
        } catch {
          // ignore
        }
      }
      return true;
    }

    if (ev.event === "track_ended") {
      const endedId = ev.data?.trackId || null;
      if (endedId && this.lastHandledTrackEndId === endedId) {
        return true;
      }
      this.lastHandledTrackEndId = endedId;

      const nextIdx = this.getNextIndex(1, { manual: false });
      if (nextIdx >= 0 && this.queue[nextIdx]?.streamUrl && this.nativeAudio) {
        this.queueIndex = nextIdx;
        this.positionSecs = 0;
        this.isPlaying = true;
        const loadReq = buildLoadRequest(this.queue[nextIdx], {
          autoplay: true,
          startPositionSecs: 0,
        });
        await this.nativeAudio.call("load_and_play", loadReq).catch(() => {});
        this.pushMprisState();
        await this.maybeExtendFlowQueue().catch(() => {});
        await this.prepareNextMyxerPlan().catch(() => {});
      } else {
        this.isPlaying = false;
        this.pushMprisState();
      }

      if (this.onStateChanged) {
        try {
          this.onStateChanged(this.getSummary());
        } catch {
          // ignore
        }
      }
      return true;
    }

    return false;
  }

  async handleMediaCommand(action, extra = {}) {
    if (!this.active || !this.nativeAudio) return false;
    const cmd = String(action || "").trim().toLowerCase();
    if (!cmd) return false;

    if (cmd === "play") {
      await this.nativeAudio.call("play").catch(() => {});
      this.isPlaying = true;
      this.pushMprisState();
      return true;
    }

    if (cmd === "pause") {
      await this.nativeAudio.call("pause").catch(() => {});
      this.isPlaying = false;
      this.pushMprisState();
      return true;
    }

    if (cmd === "toggle_play") {
      if (this.isPlaying) {
        await this.nativeAudio.call("pause").catch(() => {});
        this.isPlaying = false;
      } else {
        await this.nativeAudio.call("play").catch(() => {});
        this.isPlaying = true;
      }
      this.pushMprisState();
      return true;
    }

    if (cmd === "stop") {
      await this.nativeAudio.call("stop").catch(() => {});
      this.isPlaying = false;
      this.positionSecs = 0;
      this.pushMprisState();
      return true;
    }

    if (cmd === "seek") {
      const targetPos = Math.max(
        0,
        Number(extra?.positionSec ?? extra?.positionSecs ?? 0) || 0
      );
      await this.nativeAudio.call("seek", { positionSecs: targetPos }).catch(() => {});
      this.positionSecs = targetPos;
      this.pushMprisState();
      return true;
    }

    if (cmd === "seek_offset") {
      const offset = Number(extra?.offsetSec ?? extra?.offsetSecs ?? 0) || 0;
      let curPos = this.positionSecs;
      try {
        const st = await this.nativeAudio.call("get_state");
        if (typeof st?.positionSecs === "number" && Number.isFinite(st.positionSecs)) {
          curPos = st.positionSecs;
        }
      } catch {
        // use cached position
      }
      const nextPos = Math.max(0, curPos + offset);
      await this.nativeAudio.call("seek", { positionSecs: nextPos }).catch(() => {});
      this.positionSecs = nextPos;
      this.pushMprisState();
      return true;
    }

    if (cmd === "set_volume") {
      const vol = clampUnit(extra?.volume ?? this.volume, this.volume);
      if (Number.isFinite(vol)) {
        await this.nativeAudio
          .call("set_volume", { volume: toPerceptualGain(vol) })
          .catch(() => {});
        this.volume = vol;
        this.muted = vol <= 0;
        this.pushMprisState();
      }
      return true;
    }

    if (cmd === "next" || cmd === "prev") {
      const step = cmd === "next" ? 1 : -1;
      const targetIdx = this.getNextIndex(step, { manual: true });
      const target = targetIdx >= 0 ? this.queue[targetIdx] : null;
      if (!target || !target.streamUrl) {
        return true;
      }

      const loadReq = buildLoadRequest(target, {
        autoplay: true,
        startPositionSecs: 0,
      });
      const eqSweep = this.transitionMode === "myxer" || this.transitionMode === "auto_mix";

      let usedCrossfade = false;
      try {
        await this.nativeAudio.call("crossfade_to_track", {
          track: loadReq,
          crossfadeSecs: 1.6,
          eqSweep,
        });
        usedCrossfade = true;
      } catch {
        // Fallback if daemon does not support crossfade_to_track
        await this.nativeAudio.call("load_and_play", loadReq).catch(() => {});
      }

      this.queueIndex = targetIdx;
      this.positionSecs = 0;
      this.isPlaying = true;
      this.lastHandledTrackEndId = null;
      this.pendingSkipTargetId = usedCrossfade ? target.id : null;
      this.pushMprisState();

      // When crossfade_to_track is in flight, defer maybeExtendFlowQueue + prepareNextMyxerPlan
      // until `track_advanced` fires so `preload_next` never races the active crossfade!
      if (!usedCrossfade) {
        await this.maybeExtendFlowQueue().catch(() => {});
        await this.prepareNextMyxerPlan().catch(() => {});
      }

      if (this.onStateChanged) {
        try {
          this.onStateChanged(this.getSummary());
        } catch {
          // ignore
        }
      }
      return true;
    }

    return false;
  }

  async consumeSessionForWindow() {
    if (!this.active) {
      return { active: false };
    }

    let daemonState = null;
    if (this.nativeAudio) {
      try {
        daemonState = await this.nativeAudio.call("get_state");
      } catch {
        daemonState = null;
      }
    }

    const currentTrack = this.getCurrentTrack();
    const positionSecs =
      typeof daemonState?.positionSecs === "number" && Number.isFinite(daemonState.positionSecs)
        ? daemonState.positionSecs
        : this.positionSecs;
    const isPlaying =
      typeof daemonState?.isPlaying === "boolean" ? daemonState.isPlaying : this.isPlaying;
    // Always return UI slider volume (0..1), NOT raw linear daemon gain (which is vol^2.2)
    const volume = Number.isFinite(this.volume)
      ? clampUnit(this.volume, 1)
      : typeof daemonState?.volume === "number" && Number.isFinite(daemonState.volume)
        ? fromPerceptualGain(daemonState.volume)
        : 1;
    const muted =
      typeof daemonState?.muted === "boolean" ? daemonState.muted : this.muted;

    const session = {
      active: true,
      queue: this.queue,
      queueIndex: this.queueIndex,
      currentTrack,
      positionSecs,
      isPlaying,
      volume,
      muted,
      infiniteQueue: this.infiniteQueue,
      smartQueueMode: this.smartQueueMode,
      repeatMode: this.repeatMode,
      shuffle: this.shuffle,
      transitionMode: this.transitionMode,
      crossfadeSecs: this.crossfadeSecs,
      myxerPreset: this.myxerPreset,
      myxerTuning: this.myxerTuning,
      serverKey: this.serverKey,
      playbackSpeed: this.playbackSpeed,
      eqSettings: this.eqSettings,
      replayGainMode: this.replayGainMode,
      karaokeSettings: this.karaokeSettings,
    };

    // Mark inactive WITHOUT stopping emify-audio-daemon so audio continues with 0ms glitch
    this.active = false;
    this.queue = [];
    this.queueIndex = -1;
    this.lastHandledTrackEndId = null;
    this.pendingSkipTargetId = null;

    return session;
  }
}

module.exports = {
  TrayAudioController,
  toPerceptualGain,
  fromPerceptualGain,
  sanitizeEqPayload,
};
