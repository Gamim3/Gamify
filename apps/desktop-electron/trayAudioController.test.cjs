"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  TrayAudioController,
  toPerceptualGain,
  fromPerceptualGain,
  sanitizeEqPayload,
} = require("./trayAudioController.cjs");

function createMockNativeAudio() {
  const calls = [];
  return {
    calls,
    ensureStarted() {
      return true;
    },
    async call(method, params) {
      calls.push({ method, params });
      if (method === "get_state") {
        // Simulate daemon reporting linear gain (vol^2.2)
        const lastVol = [...calls].reverse().find((c) => c.method === "set_volume");
        return {
          positionSecs: 12.5,
          isPlaying: true,
          volume: lastVol ? lastVol.params.volume : 1,
          muted: false,
        };
      }
      return { ok: true };
    },
  };
}

function makeQueue() {
  return [
    { id: "trk-0", title: "Zero", artist: "A", streamUrl: "http://127.0.0.1/0.flac", durationSecs: 200 },
    { id: "trk-1", title: "One", artist: "B", streamUrl: "http://127.0.0.1/1.flac", durationSecs: 210 },
    { id: "trk-2", title: "Two", artist: "C", streamUrl: "http://127.0.0.1/2.flac", durationSecs: 220 },
    // Duplicate trk-1 later in the queue to verify track_advanced never jumps to duplicates
    { id: "trk-1", title: "One (Reprise)", artist: "B", streamUrl: "http://127.0.0.1/1.flac", durationSecs: 210 },
  ];
}

test("next skip advances queueIndex by exactly +1 and defers preload_next until track_advanced", async () => {
  const nativeAudio = createMockNativeAudio();
  const ctrl = new TrayAudioController();
  const queue = makeQueue();

  await ctrl.enterTrayMode(
    {
      queue,
      queueIndex: 0,
      currentTrack: queue[0],
      isPlaying: true,
      volume: 0.5,
      transitionMode: "myxer",
      crossfadeSecs: 6,
    },
    { nativeAudio }
  );

  nativeAudio.calls.length = 0;

  // Press Next once (trk-0 -> trk-1)
  await ctrl.handleMediaCommand("next");
  assert.equal(ctrl.queueIndex, 1, "queueIndex must advance from 0 to 1");
  assert.equal(ctrl.getCurrentTrack().id, "trk-1");

  // During the 1.6s crossfade, preload_next MUST NOT be called yet (prevents overwriting next_deck!)
  const preloadsDuringFade = nativeAudio.calls.filter((c) => c.method === "preload_next");
  assert.equal(preloadsDuringFade.length, 0, "preload_next must be deferred while crossfade is in flight");

  // Daemon finishes 1.6s crossfade and emits track_advanced { fromTrackId: trk-0, toTrackId: trk-1 }
  await ctrl.handleAudioEvent({
    event: "track_advanced",
    data: { fromTrackId: "trk-0", toTrackId: "trk-1" },
  });

  assert.equal(ctrl.queueIndex, 1, "track_advanced for current skip target must NOT advance queueIndex again");
  assert.equal(ctrl.getCurrentTrack().id, "trk-1");

  // Now preload_next SHOULD be called for trk-2
  const preloadsAfterFade = nativeAudio.calls.filter((c) => c.method === "preload_next");
  assert.equal(preloadsAfterFade.length, 1);
  assert.equal(preloadsAfterFade[0].params.trackId, "trk-2");
});

test("perceptual volume curve matches WebAudio Math.pow(vol, 2.2) and does not compound on reopen", async () => {
  const nativeAudio = createMockNativeAudio();
  const ctrl = new TrayAudioController();
  const queue = makeQueue();

  assert.ok(Math.abs(toPerceptualGain(0.5) - Math.pow(0.5, 2.2)) < 1e-6);
  assert.ok(Math.abs(fromPerceptualGain(toPerceptualGain(0.5)) - 0.5) < 1e-6);

  await ctrl.enterTrayMode(
    {
      queue,
      queueIndex: 0,
      currentTrack: queue[0],
      isPlaying: true,
      volume: 0.5,
      transitionMode: "myxer",
    },
    { nativeAudio }
  );

  const setVolCall = nativeAudio.calls.find((c) => c.method === "set_volume");
  assert.ok(setVolCall, "enterTrayMode must call set_volume");
  assert.ok(
    Math.abs(setVolCall.params.volume - Math.pow(0.5, 2.2)) < 1e-4,
    `expected linear perceptual gain ~0.2176, got ${setVolCall.params.volume}`
  );

  // Reopen window: consumeSessionForWindow MUST return UI slider volume 0.5 (not 0.2176!)
  const session = await ctrl.consumeSessionForWindow();
  assert.equal(session.active, true);
  assert.ok(Math.abs(session.volume - 0.5) < 1e-6, `expected UI volume 0.5, got ${session.volume}`);
});

test("sanitizeEqPayload normalizes bands and preampDb cleanly", () => {
  const out = sanitizeEqPayload({ enabled: true, preampDb: -3, bands: [1, 2], mode: "graphic" });
  assert.equal(out.enabled, true);
  assert.equal(out.preampDb, -3);
  assert.equal(out.bands.length, 10);
  assert.equal(out.bands[0], 1);
  assert.equal(out.bands[9], 0);
});

test("packaged tray icon PNG candidates exist and have valid PNG headers", () => {
  const candidates = [
    path.join(__dirname, "icon.png"),
    path.resolve(__dirname, "../web/public/icons/iconlogo.png"),
  ];
  for (const file of candidates) {
    assert.ok(fs.existsSync(file), `expected tray icon candidate at ${file}`);
    const buf = fs.readFileSync(file);
    assert.ok(buf.length > 128, `expected non-empty PNG at ${file}`);
    assert.equal(buf[0], 0x89);
    assert.equal(buf[1], 0x50);
    assert.equal(buf[2], 0x4e);
    assert.equal(buf[3], 0x47);
  }
});
