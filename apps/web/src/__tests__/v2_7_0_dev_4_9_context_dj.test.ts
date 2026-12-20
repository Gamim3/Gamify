import { beforeEach, describe, expect, it } from "vitest";
import {
  computeDecayedStrikes,
  computePersistentSkipPenalty,
  getSkipMemoryDiagnostics,
  recordPersistentSkip,
  recordSkipMemoryRedemption,
  resetSkipMemoryState,
} from "../lib/skipMemoryStore";
import {
  buildSmartShuffleOrder,
  computeTrackFamiliarityScore,
  detectContextOutlier,
} from "../lib/smartQueueFlowEngine";
import type { Track } from "../types/music";

function makeTrack(overrides: Partial<Track> & { id: string }): Track {
  return {
    title: overrides.id,
    artist: "Indie Band",
    album: "Indie Album",
    genre: "Indie Pop",
    bpm: 112,
    year: 2022,
    durationSecs: 210,
    palette: ["#8b5cf6", "#4c1d95", "#09090b"],
    source: "navidrome",
    ...overrides,
  };
}

describe("v2.7.0-dev-4.9 — ±2 Context Outlier, Persistent Skip Memory, Redemption & Discovery Smart Shuffle", () => {
  beforeEach(() => {
    resetSkipMemoryState();
  });

  it("escalates persistent skip penalties on repeat skips and decays gently over 15–30 days", () => {
    const now = 1_750_000_000_000;
    const t1 = makeTrack({ id: "s1", artist: "Skipped Artist" });
    const t2 = makeTrack({ id: "s2", artist: "Skipped Artist" });
    const t3 = makeTrack({ id: "s3", artist: "Skipped Artist" });

    recordPersistentSkip(t1, { nowMs: now });
    const pen1 = computePersistentSkipPenalty(t2, { nowMs: now });
    expect(pen1.artistPenalty).toBe(-14);

    recordPersistentSkip(t2, { nowMs: now + 1000 });
    const pen2 = computePersistentSkipPenalty(t3, { nowMs: now + 2000 });
    expect(pen2.artistPenalty).toBe(-26);

    recordPersistentSkip(t3, { nowMs: now + 3000 });
    const pen3 = computePersistentSkipPenalty(t3, { nowMs: now + 4000 });
    expect(pen3.artistPenalty).toBe(-40);

    // 15 days later -> ~50% decay (3 strikes -> 1.5 strikes)
    const after15Days = now + 15 * 86_400_000;
    const decayed15 = computeDecayedStrikes({ strikes: 3, lastSkippedAt: now }, after15Days);
    expect(decayed15).toBeCloseTo(1.5, 1);

    // 30 days later -> ~25% decay (3 strikes -> 0.75 strikes)
    const after30Days = now + 30 * 86_400_000;
    const decayed30 = computeDecayedStrikes({ strikes: 3, lastSkippedAt: now }, after30Days);
    expect(decayed30).toBeCloseTo(0.75, 1);
  });

  it("gradually forgives penalties on >=80% completion and fully pardons on manual play", () => {
    const now = 1_750_000_000_000;
    const t1 = makeTrack({ id: "r1", artist: "Redeemed Artist" });
    const t2 = makeTrack({ id: "r2", artist: "Redeemed Artist" });

    recordPersistentSkip(t1, { nowMs: now });
    recordPersistentSkip(t2, { nowMs: now + 1000 });
    expect(computePersistentSkipPenalty(t1, { nowMs: now + 2000 }).artistPenalty).toBe(-26);

    // >=80% completion halves the penalty (2 strikes -> 0.5 strikes -> -7 pts)
    const changed = recordSkipMemoryRedemption(t1, "completed", { nowMs: now + 5000 });
    expect(changed).toBe(true);
    const afterComplete = computePersistentSkipPenalty(t1, { nowMs: now + 6000 });
    expect(afterComplete.artistPenalty).toBeGreaterThan(-26);
    expect(afterComplete.artistPenalty).toBeLessThanOrEqual(0);

    // Manual play immediately clears the artist & track penalty to 0
    recordSkipMemoryRedemption(t1, "manual_play", { nowMs: now + 10_000 });
    const afterManual = computePersistentSkipPenalty(t1, { nowMs: now + 11_000 });
    expect(afterManual.artistPenalty).toBe(0);
    expect(afterManual.trackPenalty).toBe(0);

    const diag = getSkipMemoryDiagnostics(now + 11_000);
    expect(diag.recentRedemptions.length).toBeGreaterThanOrEqual(2);
    expect(diag.recentRedemptions[0].reason).toBe("manual_play");
  });

  it("detects an odd-one-out outlier in a ±2 track context window", () => {
    const chill1 = makeTrack({ id: "c1", artist: "Chill A", genre: "Indie Pop", bpm: 100, year: 2021 });
    const chill2 = makeTrack({ id: "c2", artist: "Chill B", genre: "Indie Pop", bpm: 104, year: 2022 });
    const metalOutlier = makeTrack({
      id: "m1",
      artist: "Deathcore X",
      genre: "Death Metal",
      bpm: 185,
      year: 1994,
    });
    const chill3 = makeTrack({ id: "c3", artist: "Chill C", genre: "Indie Pop", bpm: 102, year: 2023 });

    const analysis = detectContextOutlier([chill1, chill2, metalOutlier, chill3], 2);
    expect(analysis.isOutlier).toBe(true);
    expect(analysis.cohesiveAnchor?.id).toBe("c2");

    // Cohesive queue should NOT flag outlier
    const cohesive = detectContextOutlier([chill1, chill2, chill3], 1);
    expect(cohesive.isOutlier).toBe(false);
  });

  it("Smart Shuffle ties into Familiar vs Discover modes (leading with familiar vs fresh tracks)", () => {
    const playlist: Track[] = [
      makeTrack({ id: "fam-1", artist: "A1", plays: 40, starred: true, rating: 5, bpm: 115 }),
      makeTrack({ id: "fam-2", artist: "A2", plays: 35, starred: true, rating: 5, bpm: 116 }),
      makeTrack({ id: "fam-3", artist: "A3", plays: 30, starred: true, rating: 4, bpm: 114 }),
      makeTrack({ id: "new-1", artist: "B1", plays: 0, starred: false, bpm: 115 }),
      makeTrack({ id: "new-2", artist: "B2", plays: 0, starred: false, bpm: 116 }),
      makeTrack({ id: "new-3", artist: "B3", plays: 0, starred: false, bpm: 114 }),
    ];

    expect(computeTrackFamiliarityScore(playlist[0])).toBeGreaterThan(0.8);
    expect(computeTrackFamiliarityScore(playlist[3])).toBe(0);

    // Familiar mode starting from anchor 0 keeps high-familiarity tracks prominent early
    const famOrder = buildSmartShuffleOrder(playlist, -1, {
      mode: "familiar",
      jitter: 0,
      rng: () => 0.1,
    });
    expect(playlist[famOrder[0]].id.startsWith("fam-")).toBe(true);

    // Discover mode reverses it: opens with a fresh/unplayed track
    const discOrder = buildSmartShuffleOrder(playlist, -1, {
      mode: "discover",
      jitter: 0,
      rng: () => 0.85,
    });
    expect(playlist[discOrder[0]].id.startsWith("new-")).toBe(true);
  });

  it("v2.7.0-dev-4.10 — linear queue-first shuffle strictly locks already-played history (0..queueIndex) and never shuffles played songs back in", async () => {
    const { useEmifyStore } = await import("../store/useEmifyStore");
    const tracks: Track[] = Array.from({ length: 10 }, (_, i) =>
      makeTrack({ id: `lin-${i}`, artist: `Artist ${i}`, bpm: 100 + i * 3 })
    );
    useEmifyStore.getState().enterDemoMode();
    useEmifyStore.setState({
      tracks,
      queue: tracks,
      queueIndex: 3, // lin-0, lin-1, lin-2 already played; lin-3 currently playing
      currentTrack: tracks[3],
      shuffle: false,
      shuffleMode: "off",
      unshuffledQueue: null,
    });

    // Shuffle randomly -> 0..3 MUST stay strictly untouched; only 4..9 are shuffled
    useEmifyStore.getState().setShuffleMode("random");
    const afterRandom = useEmifyStore.getState();
    expect(afterRandom.queueIndex).toBe(3);
    expect(afterRandom.queue.slice(0, 4).map((t) => t.id)).toEqual([
      "lin-0",
      "lin-1",
      "lin-2",
      "lin-3",
    ]);
    expect(afterRandom.queue.slice(4).map((t) => t.id).sort()).toEqual([
      "lin-4",
      "lin-5",
      "lin-6",
      "lin-7",
      "lin-8",
      "lin-9",
    ]);

    // Hold -> Smart Shuffle -> 0..3 STILL strictly untouched; only 4..9 smart-shuffled
    useEmifyStore.getState().setShuffleMode("smart");
    const afterSmart = useEmifyStore.getState();
    expect(afterSmart.queueIndex).toBe(3);
    expect(afterSmart.queue.slice(0, 4).map((t) => t.id)).toEqual([
      "lin-0",
      "lin-1",
      "lin-2",
      "lin-3",
    ]);
    expect(afterSmart.queue.slice(4).map((t) => t.id).sort()).toEqual([
      "lin-4",
      "lin-5",
      "lin-6",
      "lin-7",
      "lin-8",
      "lin-9",
    ]);

    // Turn Smart Shuffle OFF -> keeps linear queue & history intact without jumping tracks
    const beforeOffIds = afterSmart.queue.map((t) => t.id);
    useEmifyStore.getState().setShuffleMode("off");
    const afterOff = useEmifyStore.getState();
    expect(afterOff.queueIndex).toBe(3);
    expect(afterOff.shuffleMode).toBe("off");
    expect(afterOff.shuffle).toBe(false);
    expect(afterOff.queue.map((t) => t.id)).toEqual(beforeOffIds);

    // One-shot shuffleUpcomingOnce() shuffles ONLY 4..9 and stays non-toggle (shuffle: false)
    useEmifyStore.getState().shuffleUpcomingOnce();
    const afterOneShot = useEmifyStore.getState();
    expect(afterOneShot.shuffle).toBe(false);
    expect(afterOneShot.shuffleMode).toBe("off");
    expect(afterOneShot.queue.slice(0, 4).map((t) => t.id)).toEqual([
      "lin-0",
      "lin-1",
      "lin-2",
      "lin-3",
    ]);
    expect(afterOneShot.queue.slice(4).map((t) => t.id).sort()).toEqual([
      "lin-4",
      "lin-5",
      "lin-6",
      "lin-7",
      "lin-8",
      "lin-9",
    ]);
  });
});
