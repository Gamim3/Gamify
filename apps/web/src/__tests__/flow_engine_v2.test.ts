import { beforeEach, describe, expect, it } from "vitest";
import type { Track } from "../types/music";
import {
  classifyPlayOutcome,
  clearExcludedFlowPlaylists,
  clearPlayHistory,
  computeEntityAffinity,
  computeListenerBehaviorProfile,
  getFlowBehaviorPrior,
  isPlaylistExcludedFromFlow,
  loadExcludedFlowPlaylists,
  recordPlayEvent,
  togglePlaylistExcludedFromFlow,
  type PlayHistoryEvent,
} from "../lib/playHistory";
import { getSkipMemoryState, resetSkipMemoryState } from "../lib/skipMemoryStore";
import {
  AFK_LEARNING_WEIGHT,
  MID_SKIP_TRACK_PENALTY,
  PASSIVE_COMPLETION_BOOST_CAP,
  SESSION_PENALTY_CEILING,
  computeSessionFeedbackAdjustment,
  getSessionFeedbackState,
  recordTrackPlayOutcome,
  resetSessionFeedback,
  scoreModeScaledAffinity,
} from "../lib/smartQueueEngine";
import {
  FLOW_ALBUM_RADIO_SEED_BOOST,
  FLOW_ALBUM_RADIO_SEED_COOLDOWN,
  FLOW_ARTIST_RADIO_SEED_BOOST,
  FLOW_MAX_COMBINED_BOOST,
  FLOW_PLAYLIST_RADIO_MAX_ANCHORS,
  applyPerDimensionBoostCap,
  artistsShareIdentity,
  buildFlowQueueBatch,
  clearRecentRadioHistory,
  computeAlbumCentroid,
  consumeFlowGeneratedQueue,
  createMulberry32,
  getFlowEngineDiagnostics,
  getFlowSeedContext,
  getFlowSessionRolloutSeedHex,
  getLastFlowRolloutSummary,
  mergeTranslatedArtistSummaries,
  normalizeBaseSongKey,
  recordRecentRadioBatch,
  resolveCanonicalArtistKeys,
  rotateFlowSessionRolloutSeed,
  samplePlaylistAnchors,
  scoreFlowSequence,
  setFlowSeedContext,
  setFlowSessionSeed,
} from "../lib/smartQueueFlowEngine";
import { seedLocalizedMetadataEntry } from "../lib/localizationStore";
import { detectDuplicateArtists } from "../lib/libraryTools";
import { detectCombinedMultiArtists, splitArtistString } from "../lib/artistSplitter";
import { generateTunableRadio } from "../lib/radioEngine";
import { buildLookbackBehaviorInsights } from "../lib/seasonalRecap";

function makeTrack(overrides: Partial<Track> & { id: string }): Track {
  return {
    title: `Track ${overrides.id}`,
    artist: `Artist ${overrides.id}`,
    album: `Album ${overrides.id}`,
    albumId: `alb-${overrides.id}`,
    durationSecs: 210,
    genre: "Synthwave",
    moods: ["dreamy"],
    bpm: 118,
    year: 2022,
    language: "en",
    plays: 1,
    starred: false,
    palette: ["#1e1b4b", "#312e81", "#4f46e5"],
    source: "navidrome",
    ...overrides,
  };
}

function makeHistoryEvent(overrides: Partial<PlayHistoryEvent> = {}): PlayHistoryEvent {
  return {
    trackId: "h-1",
    title: "History Track",
    artist: "Default Artist",
    album: "Default Album",
    genre: "Synthwave",
    durationSecs: 200,
    playedAt: Date.UTC(2026, 4, 15, 14, 0, 0),
    bpm: 120,
    ...overrides,
  };
}

describe("Gamify Flow Engine v2 & Dynamic Listener Behavior", () => {
  beforeEach(() => {
    clearPlayHistory();
    clearExcludedFlowPlaylists();
    resetSkipMemoryState();
    resetSessionFeedback();
    setFlowSeedContext(null);
    setFlowSessionSeed(null);
  });

  // -------------------------------------------------------------------------
  // 1. FlowSeedContext: Artist / Album / Playlist boosts, cooldowns, 5-anchor & +42 cap
  // -------------------------------------------------------------------------
  describe("FlowSeedContext boosts, relaxed cooldowns, 5-anchor multi-vibe & +42 cap", () => {
    it("persists active FlowSeedContext via setFlowSeedContext / getFlowSeedContext", () => {
      expect(getFlowSeedContext()).toBeNull();
      setFlowSeedContext({
        kind: "artist",
        label: "The Midnight",
        artistName: "The Midnight",
      });
      expect(getFlowSeedContext()).toEqual({
        kind: "artist",
        label: "The Midnight",
        artistName: "The Midnight",
      });
    });

    it("applies Artist Radio +35 boost and relaxes seed artist cooldown (2-3t vs 6t for others)", () => {
      expect(FLOW_ARTIST_RADIO_SEED_BOOST).toBe(35);

      const seed = makeTrack({
        id: "seed-art",
        artist: "Hero Artist",
        album: "Hero Album 1",
        albumId: "hero-alb-1",
        bpm: 120,
      });

      const catalog: Track[] = [
        // Multiple tracks by the seed artist across different albums
        ...Array.from({ length: 4 }, (_, i) =>
          makeTrack({
            id: `hero-${i + 1}`,
            artist: "Hero Artist",
            album: `Hero Album ${i + 2}`,
            albumId: `hero-alb-${i + 2}`,
            bpm: 120,
            starred: true,
          })
        ),
        // Other artists with matching vibe
        ...Array.from({ length: 8 }, (_, i) =>
          makeTrack({
            id: `other-${i + 1}`,
            artist: `Other Artist ${i + 1}`,
            album: `Other Album ${i + 1}`,
            albumId: `other-alb-${i + 1}`,
            bpm: 120,
          })
        ),
      ];

      const artistRadioBatch = buildFlowQueueBatch(seed, catalog, [], [], "balanced", 10, {
        seedContext: { kind: "artist", artistName: "Hero Artist", label: "Hero Artist" },
        rolloutSeed: "artist-radio-test",
        jitter: 0,
        playHistory: [],
      });

      const songRadioBatch = buildFlowQueueBatch(seed, catalog, [], [], "balanced", 10, {
        seedContext: { kind: "song", seedTrackId: seed.id },
        rolloutSeed: "artist-radio-test",
        jitter: 0,
        playHistory: [],
      });

      const artistRadioHeroIndices = artistRadioBatch
        .map((t, idx) => (t.artist === "Hero Artist" ? idx : -1))
        .filter((idx) => idx >= 0);
      const songRadioHeroIndices = songRadioBatch
        .map((t, idx) => (t.artist === "Hero Artist" ? idx : -1))
        .filter((idx) => idx >= 0);

      // Artist Radio should surface Hero Artist earlier and more frequently than generic Song Radio
      expect(artistRadioHeroIndices.length).toBeGreaterThanOrEqual(2);
      expect(artistRadioHeroIndices[0]).toBeLessThanOrEqual(3);
      // Never back-to-back (distance >= 2)
      for (let i = 1; i < artistRadioHeroIndices.length; i++) {
        expect(artistRadioHeroIndices[i] - artistRadioHeroIndices[i - 1]).toBeGreaterThanOrEqual(2);
      }
      // Hero artist appears more often or earlier in Artist Radio than Song Radio
      expect(artistRadioHeroIndices.length).toBeGreaterThanOrEqual(songRadioHeroIndices.length);
    });

    it("computes Album Centroid accurately and relaxes seed album cooldown in Album Radio", () => {
      expect(FLOW_ALBUM_RADIO_SEED_BOOST).toBe(24);
      expect(FLOW_ALBUM_RADIO_SEED_COOLDOWN).toBe(4);

      const albumTracks: Track[] = [
        makeTrack({ id: "a1", artist: "Band A", album: "Neon Dusk", albumId: "alb-neon", bpm: 100, genre: "Dream Pop", moods: ["chill"], year: 2020 }),
        makeTrack({ id: "a2", artist: "Band B", album: "Neon Dusk", albumId: "alb-neon", bpm: 110, genre: "Dream Pop", moods: ["chill", "dreamy"], year: 2020 }),
        makeTrack({ id: "a3", artist: "Band C", album: "Neon Dusk", albumId: "alb-neon", bpm: 120, genre: "Synthwave", moods: ["dreamy"], year: 2022 }),
      ];
      const centroid = computeAlbumCentroid(albumTracks);
      expect(centroid.trackCount).toBe(3);
      expect(centroid.avgBpm).toBe(110);
      expect(centroid.avgYear).toBe(2021);
      expect(centroid.genres[0]).toBe("dream pop");
      expect(centroid.moods).toContain("chill");

      const seed = albumTracks[0];
      const catalog: Track[] = [
        albumTracks[1],
        albumTracks[2],
        makeTrack({ id: "a4", artist: "Band D", album: "Neon Dusk", albumId: "alb-neon", bpm: 112, genre: "Dream Pop", moods: ["chill"], year: 2021 }),
        ...Array.from({ length: 10 }, (_, i) =>
          makeTrack({
            id: `ext-${i}`,
            artist: `Ext Artist ${i}`,
            album: `Ext Album ${i}`,
            albumId: `ext-alb-${i}`,
            bpm: 110,
            genre: "Dream Pop",
            moods: ["chill"],
            year: 2021,
          })
        ),
      ];

      const albumRadioBatch = buildFlowQueueBatch(seed, catalog, [], [], "balanced", 10, {
        seedContext: {
          kind: "album",
          albumId: "alb-neon",
          albumName: "Neon Dusk",
          albumCentroid: centroid,
        },
        rolloutSeed: "album-radio-test",
        jitter: 0,
        playHistory: [],
      });

      const songRadioBatch = buildFlowQueueBatch(seed, catalog, [], [], "balanced", 10, {
        seedContext: { kind: "song", seedTrackId: seed.id },
        rolloutSeed: "album-radio-test",
        jitter: 0,
        playHistory: [],
      });

      const albumRadioCount = albumRadioBatch.filter((t) => t.albumId === "alb-neon").length;
      const songRadioCount = songRadioBatch.filter((t) => t.albumId === "alb-neon").length;
      expect(albumRadioCount).toBeGreaterThanOrEqual(2);
      expect(albumRadioCount).toBeGreaterThan(songRadioCount);
    });

    it("preserves multi-vibe playlists via 5-anchor farthest-point sampling", () => {
      expect(FLOW_PLAYLIST_RADIO_MAX_ANCHORS).toBe(5);

      const multiVibePlaylist: Track[] = [
        makeTrack({ id: "p-chill-1", genre: "Ambient", moods: ["calm"], bpm: 72, year: 2018 }),
        makeTrack({ id: "p-chill-2", genre: "Ambient", moods: ["calm"], bpm: 74, year: 2018 }),
        makeTrack({ id: "p-metal-1", genre: "Heavy Metal", moods: ["aggressive"], bpm: 165, year: 1995 }),
        makeTrack({ id: "p-metal-2", genre: "Heavy Metal", moods: ["aggressive"], bpm: 168, year: 1996 }),
        makeTrack({ id: "p-jazz-1", genre: "Jazz", moods: ["warm"], bpm: 96, year: 1965 }),
        makeTrack({ id: "p-house-1", genre: "House", moods: ["euphoric"], bpm: 126, year: 2023 }),
        makeTrack({ id: "p-hiphop-1", genre: "Hip-Hop", moods: ["dark"], bpm: 88, year: 2012 }),
      ];

      const anchors = samplePlaylistAnchors(multiVibePlaylist, 5);
      expect(anchors).toHaveLength(5);
      const anchorGenres = new Set(anchors.map((a) => a.genre));
      // Farthest-point sampling must cover all 5 distinct genres instead of duplicating Ambient/Metal
      expect(anchorGenres.size).toBe(5);

      // Playlist Radio should score candidates matching any of the 5 distinct anchors over unrelated genres at similar tempos
      const seed = multiVibePlaylist[4]; // Jazz 96 BPM (central tempo)
      const catalog: Track[] = [
        makeTrack({ id: "cand-hiphop", artist: "HH1", genre: "Hip-Hop", moods: ["dark"], bpm: 88, year: 2012 }),
        makeTrack({ id: "cand-jazz", artist: "J1", genre: "Jazz", moods: ["warm"], bpm: 95, year: 1966 }),
        makeTrack({ id: "cand-house", artist: "H1", genre: "House", moods: ["euphoric"], bpm: 108, year: 2023 }),
        makeTrack({ id: "cand-unrel-1", artist: "U1", genre: "Polka", moods: ["silly"], bpm: 108, year: 1950 }),
        makeTrack({ id: "cand-unrel-2", artist: "U2", genre: "Opera", moods: ["operatic"], bpm: 108, year: 1930 }),
      ];

      const batch = buildFlowQueueBatch(seed, catalog, [], [], "balanced", 3, {
        seedContext: {
          kind: "playlist",
          playlistId: "pl-multi",
          label: "Mixed Bag",
          playlistAnchors: anchors,
        },
        rolloutSeed: "playlist-multi-vibe",
        jitter: 0,
        playHistory: [],
      });

      const pickedIds = new Set(batch.map((t) => t.id));
      expect(pickedIds.has("cand-unrel-1")).toBe(false);
      expect(pickedIds.has("cand-unrel-2")).toBe(false);
    });

    it("enforces the +42 per-dimension boost cap while keeping negative penalties unclipped", () => {
      expect(FLOW_MAX_COMBINED_BOOST).toBe(42);
      // 35 (Artist Radio) + 28 (Familiar affinity) + 20 (Session boost) = 83 -> capped to 42
      expect(applyPerDimensionBoostCap(35, 28, 20)).toBe(42);
      // Under cap stays exact
      expect(applyPerDimensionBoostCap(15, 10, 8)).toBe(33);
      // Negative penalties are preserved unclipped alongside capped positive boosts
      expect(applyPerDimensionBoostCap(35, 28, -25)).toBe(42 - 25);
      expect(applyPerDimensionBoostCap(0, -8, -32)).toBe(-40);
    });
  });

  // -------------------------------------------------------------------------
  // 2. 3-Pass Stochastic Sequence Rollouts (deterministic with rolloutSeed)
  // -------------------------------------------------------------------------
  describe("3-Pass Stochastic Sequence Rollouts", () => {
    it("produces 100% deterministic sequences for the same rolloutSeed", () => {
      const prngA = createMulberry32(12345);
      const prngB = createMulberry32(12345);
      expect([prngA(), prngA(), prngA()]).toEqual([prngB(), prngB(), prngB()]);

      const seed = makeTrack({ id: "s0", bpm: 118 });
      const catalog = Array.from({ length: 12 }, (_, i) =>
        makeTrack({
          id: `c-${i}`,
          artist: `Art ${i}`,
          album: `Alb ${i}`,
          albumId: `alb-${i}`,
          bpm: 108 + i * 3,
        })
      );

      const run1 = buildFlowQueueBatch(seed, catalog, [], [], "balanced", 8, {
        rolloutSeed: "deterministic-seed-42",
        playHistory: [],
      });
      const summary1 = getLastFlowRolloutSummary();

      const run2 = buildFlowQueueBatch(seed, catalog, [], [], "balanced", 8, {
        rolloutSeed: "deterministic-seed-42",
        playHistory: [],
      });
      const summary2 = getLastFlowRolloutSummary();

      expect(run1.map((t) => t.id)).toEqual(run2.map((t) => t.id));
      expect(summary1).toEqual(summary2);
      expect(summary1?.passCount).toBe(3);
      expect(summary1?.passScores).toHaveLength(3);
    });

    it("judges smoother staircase sequences higher than harsh greedy jumps via -1.5x worst-jump penalty", () => {
      const prev = makeTrack({ id: "start", artist: "A0", bpm: 100, genre: "Indie" });
      const tMid1 = makeTrack({ id: "mid1", artist: "A1", bpm: 108, genre: "Indie" });
      const tMid2 = makeTrack({ id: "mid2", artist: "A2", bpm: 116, genre: "Indie" });
      const tHigh = makeTrack({ id: "high", artist: "A3", bpm: 124, genre: "Indie" });

      const smoothEval = scoreFlowSequence([tMid1, tMid2, tHigh], { initialPrev: prev });
      const harshEval = scoreFlowSequence([tHigh, tMid1, tMid2], { initialPrev: prev });

      expect(smoothEval.worstJumpDelta).toBe(8);
      expect(harshEval.worstJumpDelta).toBe(24);
      expect(smoothEval.totalScore).toBeGreaterThan(harshEval.totalScore);
    });

    it("allows 3-pass rollout to beat Pass 1 greedy when a local trap causes a harsh jump", () => {
      // Seed at 100 BPM. "trap" is a sonic match (+68) at 142 BPM (harsh 42 BPM jump),
      // while "bridge1" (110 BPM) -> "bridge2" (122 BPM) -> "bridge3" (132 BPM) -> "trap" (142 BPM)
      // climbs smoothly with max jump 12 BPM instead of 42 BPM.
      const seed = makeTrack({ id: "r-seed", artist: "SeedArt", bpm: 100, genre: "Electronic" });
      const trap = makeTrack({ id: "r-trap", artist: "TrapArt", bpm: 142, genre: "Electronic" });
      const bridge1 = makeTrack({ id: "r-b1", artist: "BridgeArt1", bpm: 110, genre: "Electronic" });
      const bridge2 = makeTrack({ id: "r-b2", artist: "BridgeArt2", bpm: 121, genre: "Electronic" });
      const bridge3 = makeTrack({ id: "r-b3", artist: "BridgeArt3", bpm: 132, genre: "Electronic" });

      const catalog = [trap, bridge1, bridge2, bridge3];

      // Compare 1-pass greedy vs 3-pass rollout
      const greedyOnly = buildFlowQueueBatch(seed, catalog, [], [trap], "balanced", 4, {
        rolloutPasses: 1,
        rolloutSeed: "staircase-climb-seed",
        jitter: 0,
        playHistory: [],
      });
      const greedySummary = getLastFlowRolloutSummary()!;

      const threePass = buildFlowQueueBatch(seed, catalog, [], [trap], "balanced", 4, {
        rolloutPasses: 3,
        rolloutSeed: "staircase-climb-seed",
        jitter: 0,
        playHistory: [],
      });
      const rolloutSummary = getLastFlowRolloutSummary()!;

      expect(rolloutSummary.passCount).toBe(3);
      expect(rolloutSummary.passScores).toHaveLength(3);
      // Winning pass score is always >= greedy Pass 1 score
      const winningScore = rolloutSummary.passScores[rolloutSummary.winnerPass - 1];
      expect(winningScore).toBeGreaterThanOrEqual(greedySummary.passScores[0]);
      // Verify worst jump of winning 3-pass sequence is <= greedy-only sequence
      expect(rolloutSummary.worstJumpDelta ?? 0).toBeLessThanOrEqual(
        greedySummary.worstJumpDelta ?? Infinity
      );
      expect(threePass).toHaveLength(4);
      expect(greedyOnly).toHaveLength(4);
    });
  });

  // -------------------------------------------------------------------------
  // 3. 4-Zone Play Outcomes (Early Skip, Mid Skip, Neutral, Passive vs Active Full Play)
  // -------------------------------------------------------------------------
  describe("4-Zone Play Outcomes & Passive vs Active Split", () => {
    it("classifies Early Skip, Mid Skip, Neutral, Full Play, Replay, and <60s Interlude", () => {
      // Interlude guard (<60s always neutral)
      expect(classifyPlayOutcome(5, 45)).toBe("neutral");
      expect(classifyPlayOutcome(44, 45)).toBe("neutral");
      expect(classifyPlayOutcome(10, 59, true)).toBe("neutral");

      // Accidental tap (<2s -> neutral)
      expect(classifyPlayOutcome(1.5, 200)).toBe("neutral");

      // Early Skip (<20% or <30s, >=2s)
      expect(classifyPlayOutcome(5, 200)).toBe("early_skip");
      expect(classifyPlayOutcome(28, 200)).toBe("early_skip");
      expect(classifyPlayOutcome(35, 300)).toBe("early_skip"); // 11.7% < 20%

      // Mid Skip (20%..55%)
      expect(classifyPlayOutcome(60, 200)).toBe("mid_skip"); // 30%
      expect(classifyPlayOutcome(108, 200)).toBe("mid_skip"); // 54%

      // Neutral (55%..84%)
      expect(classifyPlayOutcome(110, 200)).toBe("neutral"); // 55%
      expect(classifyPlayOutcome(160, 200)).toBe("neutral"); // 80%

      // Full Play (>=85%) & Replay
      expect(classifyPlayOutcome(170, 200)).toBe("full"); // 85%
      expect(classifyPlayOutcome(200, 200)).toBe("full");
      expect(classifyPlayOutcome(120, 200, true)).toBe("replay");
    });

    it("applies Mid Skip as -8 track-only penalty with zero artist/genre/mood/energy punishment", () => {
      const track = makeTrack({
        id: "mid-1",
        artist: "Mid Artist",
        genre: "Shoegaze",
        moods: ["hazy"],
        durationSecs: 200,
      });

      const res = recordTrackPlayOutcome(track, 70, 200, { history: [] });
      expect(res.outcome).toBe("mid_skip");
      expect(res.skipIntent).toBe("mid_skip");

      const state = getSessionFeedbackState();
      expect(state.skippedTracks?.["mid-1"]).toBe(MID_SKIP_TRACK_PENALTY);
      expect(state.skippedTracks?.["mid-1"]).toBe(8);
      expect(Object.keys(state.skippedArtists)).toHaveLength(0);
      expect(Object.keys(state.skippedGenres)).toHaveLength(0);
      expect(Object.keys(state.skippedMoods)).toHaveLength(0);
      expect(Object.keys(state.skippedEnergyBands)).toHaveLength(0);
    });

    it("records Neutral plays (55%-84%) with zero skip penalty", () => {
      const track = makeTrack({ id: "neu-1", artist: "Neutral Artist", durationSecs: 200 });
      const res = recordTrackPlayOutcome(track, 130, 200, { history: [] });
      expect(res.outcome).toBe("neutral");
      expect(res.ignored).toBe(false);

      const state = getSessionFeedbackState();
      expect(state.skippedTracks?.["neu-1"]).toBeUndefined();
      expect(state.earlySkipCount).toBe(0);
    });

    it("splits Passive Autoplay (+3 track, cap +10, 3+ fall-off) vs Active Signals (+10..+15 & skip redemption)", () => {
      // 4 consecutive passive plays of the same artist/genre: 4th play falls off to weight 0
      for (let i = 1; i <= 4; i++) {
        const t = makeTrack({
          id: `pas-${i}`,
          artist: "Autoplay Band",
          genre: "Lo-Fi",
          moods: ["chill"],
          durationSecs: 200,
        });
        recordTrackPlayOutcome(t, 190, 200, { isPassiveAutoplay: true, history: [] });
      }
      const afterPassive = getSessionFeedbackState();
      expect(afterPassive.boostedTracks?.["pas-1"]).toBe(3);
      expect(afterPassive.boostedTracks?.["pas-3"]).toBe(3);
      // 4th consecutive passive play triggers fall-off -> no new track boost & not appended to recentCompletions
      expect(afterPassive.boostedTracks?.["pas-4"]).toBeUndefined();
      expect(afterPassive.recentCompletions).toHaveLength(3);
      expect(PASSIVE_COMPLETION_BOOST_CAP).toBe(10);

      // Active signal (Replay / Star / Manual Pick) gives full boost, resets consecutiveEarlySkips, and redeems skip memory
      const activeTrack = makeTrack({
        id: "act-1",
        artist: "Fav Band",
        album: "Fav Album",
        genre: "Synthpop",
        moods: ["uplifting"],
        durationSecs: 200,
      });

      // Seed an early skip first so consecutiveEarlySkips > 0 and skip memory has an entry
      recordTrackPlayOutcome(activeTrack, 5, 200, { history: [], nowMs: 1_000 });
      expect(getSessionFeedbackState().consecutiveEarlySkips).toBe(1);
      expect(getSkipMemoryState().artists["fav band"]?.strikes).toBeGreaterThan(0);

      // Now actively replay the track
      const replayRes = recordTrackPlayOutcome(activeTrack, 195, 200, {
        isReplay: true,
        isManualPick: true,
        history: [],
        nowMs: 30_000,
      });
      expect(replayRes.outcome).toBe("replay");
      expect(replayRes.consecutiveEarlySkips).toBe(0);

      const afterActive = getSessionFeedbackState();
      expect(afterActive.boostedTracks?.["act-1"]).toBeGreaterThanOrEqual(10);
      expect(afterActive.boostedArtists?.["fav band"]).toBeGreaterThanOrEqual(6);
      expect(afterActive.boostedAlbums?.["fav album"]).toBeGreaterThanOrEqual(5);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Listen-Time Affinity Scaling, Timing Intent & Anti-Loophole Guardrails
  // -------------------------------------------------------------------------
  describe("Listen-time affinity scaling, timing intent & anti-loophole guardrails", () => {
    it("scales skipPenaltyMultiplier from 1.0x (<15m) down to 0.30x (>2h or >=85% completion with >=8 plays)", () => {
      const track = makeTrack({ id: "aff-1", artist: "Beloved Artist", album: "Classic LP", starred: true });

      // <15m listen time (2 plays x 200s = 400s)
      const shortHistory: PlayHistoryEvent[] = [
        makeHistoryEvent({ artist: "Beloved Artist", album: "Classic LP", listenedSecs: 200, outcome: "full" }),
        makeHistoryEvent({ artist: "Beloved Artist", album: "Classic LP", listenedSecs: 200, outcome: "full" }),
      ];
      const shortAff = computeEntityAffinity(track, shortHistory);
      expect(shortAff.skipPenaltyMultiplier).toBe(1.0);

      // >2h listen time (40 plays x 200s = 8000s) -> 0.30x protection
      const deepHistory: PlayHistoryEvent[] = Array.from({ length: 40 }, (_, i) =>
        makeHistoryEvent({
          trackId: `d-${i}`,
          artist: "Beloved Artist",
          album: "Classic LP",
          listenedSecs: 200,
          outcome: "full",
          playedAt: Date.UTC(2026, 4, 1) + i * 60_000,
        })
      );
      const deepAff = computeEntityAffinity(track, deepHistory);
      expect(deepAff.skipPenaltyMultiplier).toBe(0.3);
      expect(deepAff.affinityScore).toBeGreaterThan(shortAff.affinityScore);

      // Early skip on Beloved Artist with deepHistory protects artist penalty and shifts delta onto track/vibe
      const skipRes = recordTrackPlayOutcome(track, 10, 200, { history: deepHistory, nowMs: 100_000 });
      expect(skipRes.artistAffinityMultiplier).toBe(0.3);
      const st = getSessionFeedbackState();
      // Artist penalty scaled by 0.30 (~8) vs unscaled 28
      expect(st.skippedArtistPenalties?.["beloved artist"]).toBeLessThanOrEqual(10);
      // Track penalty received shifted dampened delta (> 16 base)
      expect(st.skippedTracks?.["aff-1"]).toBeGreaterThan(16);
    });

    it("distinguishes timing intent: 2-8s instant_vibe, 15-30s song_reject, and 2+ consecutive streak", () => {
      const t1 = makeTrack({ id: "ti-1", artist: "Art One", genre: "Techno", moods: ["intense"], bpm: 135 });
      const r1 = recordTrackPlayOutcome(t1, 4, 200, { history: [], nowMs: 10_000 });
      expect(r1.skipIntent).toBe("instant_vibe");
      expect(r1.consecutiveEarlySkips).toBe(1);
      const st1 = getSessionFeedbackState();
      // 2-8s scales artist by 0.75 (28 * 0.75 = 21) and mood/energy by 1.3
      expect(st1.skippedArtistPenalties?.["art one"]).toBe(21);
      expect(st1.skippedMoodPenalties?.["intense"]).toBeGreaterThan(16);

      // 2nd consecutive skip at 20s -> song_reject + 2+ streak (1.5x vibe pivot)
      const t2 = makeTrack({ id: "ti-2", artist: "Art Two", genre: "Rock", moods: ["gritty"], bpm: 120 });
      const r2 = recordTrackPlayOutcome(t2, 20, 200, { history: [], nowMs: 45_000 });
      expect(r2.skipIntent).toBe("song_reject");
      expect(r2.consecutiveEarlySkips).toBe(2);
      const st2 = getSessionFeedbackState();
      // 15-30s scales track by 1.3 (16 * 1.3 = 21)
      expect(st2.skippedTracks?.["ti-2"]).toBe(21);
    });

    it("enforces -32 Session Penalty Ceiling per genre/mood/energy band", () => {
      expect(SESSION_PENALTY_CEILING).toBe(32);
      for (let i = 0; i < 3; i++) {
        const t = makeTrack({
          id: `ceil-${i}`,
          artist: `Ceil Artist ${i}`,
          genre: "Dubstep",
          moods: ["chaotic"],
          bpm: 140,
        });
        // Space skips >20s apart so rapid-browse guard does not trigger
        recordTrackPlayOutcome(t, 5, 200, { history: [], nowMs: 100_000 + i * 30_000 });
      }
      const st = getSessionFeedbackState();
      expect(st.skippedGenrePenalties?.["dubstep"]).toBe(32);
      expect(st.skippedMoodPenalties?.["chaotic"]).toBe(32);
      const energyVals = Object.values(st.skippedEnergyBandPenalties ?? {});
      expect(Math.max(...energyVals)).toBeLessThanOrEqual(32);
    });

    it("activates Rapid-Browse Guard (>=4 skips in 20s) and pauses persistent skip-memory writes", () => {
      const baseNow = 500_000;
      for (let i = 0; i < 3; i++) {
        const t = makeTrack({ id: `rb-${i}`, artist: `RB Artist ${i}`, genre: "Pop", moods: ["bright"] });
        const res = recordTrackPlayOutcome(t, 4, 200, { history: [], nowMs: baseNow + i * 3_000 });
        expect(res.rapidBrowseActive).toBe(false);
      }

      const memBefore4th = getSkipMemoryState();
      const artistCountBefore = Object.keys(memBefore4th.artists).length;

      // 4th skip within 9 seconds (<20s window)
      const t4 = makeTrack({ id: "rb-4", artist: "Innocent Fourth Artist", genre: "Pop", moods: ["bright"] });
      const res4 = recordTrackPlayOutcome(t4, 4, 200, { history: [], nowMs: baseNow + 9_000 });
      expect(res4.rapidBrowseActive).toBe(true);
      expect(res4.skipIntent).toBe("rapid_browse");

      const memAfter4th = getSkipMemoryState();
      // Persistent skip memory did NOT write the 4th artist during rapid browse
      expect(Object.keys(memAfter4th.artists).length).toBe(artistCountBefore);
      expect(memAfter4th.artists["innocent fourth artist"]).toBeUndefined();
    });

    it("applies <60s interlude guard, AFK/sleep-timer 0.25x dampener, and per-playlist exclude", () => {
      // Interlude <60s
      const interlude = makeTrack({ id: "int-1", artist: "Skit Artist", durationSecs: 42 });
      const intRes = recordTrackPlayOutcome(interlude, 5, 42, { history: [] });
      expect(intRes.ignored).toBe(true);
      expect(intRes.ignoreReason).toBe("interlude");
      expect(intRes.learningWeight).toBe(0);

      // AFK (>45m) & Sleep Timer -> 0.25x dampener
      const afkTrack = makeTrack({ id: "afk-1", artist: "Sleepy Artist", durationSecs: 200 });
      const sleepRes = recordTrackPlayOutcome(afkTrack, 5, 200, { sleepTimerActive: true, history: [] });
      expect(sleepRes.learningWeight).toBe(AFK_LEARNING_WEIGHT);
      expect(sleepRes.learningWeight).toBe(0.25);
      // Dampened artist penalty is much smaller than normal 21..28
      expect(getSessionFeedbackState().skippedArtistPenalties?.["sleepy artist"]).toBeLessThanOrEqual(8);

      resetSessionFeedback();
      const afkRes = recordTrackPlayOutcome(afkTrack, 5, 200, { afkMinutes: 60, history: [] });
      expect(afkRes.learningWeight).toBe(0.25);

      // Per-playlist exclude helpers + 0x learning
      expect(isPlaylistExcludedFromFlow("pl-sleep")).toBe(false);
      expect(togglePlaylistExcludedFromFlow("pl-sleep")).toBe(true);
      expect(isPlaylistExcludedFromFlow("pl-sleep")).toBe(true);
      expect(loadExcludedFlowPlaylists()).toEqual(["pl-sleep"]);

      const exRes = recordTrackPlayOutcome(afkTrack, 5, 200, {
        excludedPlaylist: isPlaylistExcludedFromFlow("pl-sleep"),
        history: [],
      });
      expect(exRes.ignored).toBe(true);
      expect(exRes.ignoreReason).toBe("excluded_playlist");
      expect(exRes.learningWeight).toBe(0);

      expect(togglePlaylistExcludedFromFlow("pl-sleep")).toBe(false);
      expect(isPlaylistExcludedFromFlow("pl-sleep")).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // 5. Mode-Scaled Logarithmic Affinity
  // -------------------------------------------------------------------------
  describe("Mode-scaled logarithmic affinity", () => {
    it("maps 0..1 affinity to Balanced (0..+18), Familiar (0..+28), Discover (-8..+4), Deep Cuts (-4..+6)", () => {
      expect(scoreModeScaledAffinity(0, "balanced")).toBe(0);
      expect(scoreModeScaledAffinity(1, "balanced")).toBe(18);

      expect(scoreModeScaledAffinity(0, "familiar")).toBe(0);
      expect(scoreModeScaledAffinity(1, "familiar")).toBe(28);

      expect(scoreModeScaledAffinity(0, "discover")).toBe(4);
      expect(scoreModeScaledAffinity(1, "discover")).toBe(-8);

      expect(scoreModeScaledAffinity(0, "deep_cuts")).toBe(6);
      expect(scoreModeScaledAffinity(1, "deep_cuts")).toBe(-4);

      // Clamping out-of-range inputs safely
      expect(scoreModeScaledAffinity(1.5, "familiar")).toBe(28);
      expect(scoreModeScaledAffinity(-0.5, "balanced")).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // 6. computeListenerBehaviorProfile (Daily/Weekly/Monthly), Lookback & FlowDiagnosticsSnapshot
  // -------------------------------------------------------------------------
  describe("Listener Behavior Profile, Lookback Insights & FlowDiagnosticsSnapshot", () => {
    it("computes Daily hourBuckets, Weekly weekdayVsWeekend, Monthly snapshots, and Flow behavior priors", () => {
      // Construct deterministic local-time timestamps
      const makeLocalTs = (year: number, monthIdx: number, day: number, hour: number) =>
        new Date(year, monthIdx, day, hour, 15, 0, 0).getTime();

      // May 2026: May 4 = Monday (weekday), May 9 = Saturday (weekend)
      // Apr 2026: Apr 6 = Monday
      const history: PlayHistoryEvent[] = [
        // April (chill ambient weekdays)
        ...Array.from({ length: 4 }, (_, i) =>
          makeHistoryEvent({
            trackId: "apr-chill",
            title: "Soft Rain",
            artist: "Ambient Co",
            album: "Stillness",
            genre: "Ambient",
            bpm: 75,
            outcome: "full",
            playedAt: makeLocalTs(2026, 3, 6 + i, 9), // Morning (8-12)
          })
        ),
        // May weekdays (morning lo-fi / indie)
        ...Array.from({ length: 5 }, (_, i) =>
          makeHistoryEvent({
            trackId: "may-work",
            title: "Focus Flow",
            artist: "Indie Pulse",
            album: "Desk Sessions",
            genre: "Indie",
            bpm: 95,
            outcome: "full",
            playedAt: makeLocalTs(2026, 4, 4 + i, 10), // Mon-Fri Morning (8-12)
          })
        ),
        // May weekends (high-energy Techno at night)
        ...Array.from({ length: 6 }, (_, i) =>
          makeHistoryEvent({
            trackId: "may-rave",
            title: "Warehouse 4AM",
            artist: "Techno Titan",
            album: "Peak Hour",
            genre: "Techno",
            bpm: 138,
            outcome: "replay",
            playedAt: makeLocalTs(2026, 4, 9, 21) + i * 300_000, // Saturday Night (20-24)
          })
        ),
        // Skipped track in May
        ...Array.from({ length: 3 }, (_, i) =>
          makeHistoryEvent({
            trackId: "may-skip",
            title: "Skip Me",
            artist: "Skip Artist",
            album: "Skip Album",
            genre: "Pop",
            bpm: 118,
            outcome: "early_skip",
            playedAt: makeLocalTs(2026, 4, 11, 14) + i * 60_000,
          })
        ),
      ];

      const now = new Date(2026, 4, 20, 21, 30, 0); // Wednesday 21:30 (Night window 20-24)
      const profile = computeListenerBehaviorProfile(history, now);

      expect(profile.totalEvents).toBe(history.length);
      expect(profile.hourBuckets).toHaveLength(6);

      // Night bucket (20-24, index 5) has Techno plays
      const nightBucket = profile.hourBuckets[5];
      expect(nightBucket.plays).toBe(6);
      expect(nightBucket.topGenres[0]).toBe("Techno");

      // Weekend runs higher energy & BPM than weekdays
      expect(profile.weekdayVsWeekend.weekend.avgEnergy).toBeGreaterThan(
        profile.weekdayVsWeekend.weekday.avgEnergy
      );
      expect(profile.weekdayVsWeekend.energyDelta).toBeGreaterThan(0);
      expect(profile.weekdayVsWeekend.bpmDelta).not.toBeNull();
      expect(profile.weekdayVsWeekend.bpmDelta!).toBeGreaterThan(0);
      expect(profile.peakDayOfWeek?.dayName).toBe("Saturday");

      // Monthly snapshots (Apr 2026 -> May 2026)
      expect(profile.monthlySnapshots).toHaveLength(2);
      expect(profile.monthlySnapshots[0].monthKey).toBe("2026-04");
      expect(profile.monthlySnapshots[0].topGenre).toBe("Ambient");
      expect(profile.monthlySnapshots[0].obsessionArtist?.name).toBe("Ambient Co");
      expect(profile.monthlySnapshots[1].monthKey).toBe("2026-05");
      expect(profile.monthlySnapshots[1].obsessionArtist?.name).toBe("Techno Titan");
      expect(profile.monthlySnapshots[1].obsessionAlbum?.name).toBe("Peak Hour");

      // Global Most Finished vs Most Skipped
      expect(profile.mostFinished[0]?.trackId).toBe("may-rave");
      expect(profile.mostSkipped[0]?.trackId).toBe("may-skip");

      // Subtle +6..+10 Flow behavior prior at Saturday Night
      const satNight = new Date(2026, 4, 16, 21, 0, 0);
      const prior = getFlowBehaviorPrior(profile, satNight);
      expect(prior.dayContext).toBe("weekend");
      expect(prior.windowLabel).toBe("Night");
      expect(prior.preferredGenres["techno"]).toBeGreaterThanOrEqual(6);
      expect(prior.preferredGenres["techno"]).toBeLessThanOrEqual(10);
      expect(prior.energyBonus).toBeGreaterThanOrEqual(6);
      expect(prior.energyBonus).toBeLessThanOrEqual(10);

      // Lookback behavior insights integration
      const lookback = buildLookbackBehaviorInsights("year", now, history);
      expect(lookback.hasBehaviorData).toBe(true);
      expect(lookback.weekdayVsWeekend.peakDayName).toBe("Saturday");
      expect(lookback.weekdayVsWeekend.summary).toContain("Weekends run");
      expect(lookback.monthlyDrift).toHaveLength(2);
      expect(lookback.driftSummary).toContain("Drifted from Ambient");
      expect(lookback.mostFinished[0]?.trackId).toBe("may-rave");
      expect(lookback.mostSkipped[0]?.trackId).toBe("may-skip");
    });

    it("populates FlowDiagnosticsSnapshot with seedContext, rollout, dynamicSkip, and behaviorPrior", () => {
      const seed = makeTrack({
        id: "diag-seed",
        artist: "Diag Artist",
        album: "Diag Album",
        albumId: "diag-alb",
        genre: "Synthwave",
        bpm: 120,
      });
      const catalog = Array.from({ length: 6 }, (_, i) =>
        makeTrack({
          id: `diag-${i}`,
          artist: `Diag Peer ${i}`,
          album: `Peer Album ${i}`,
          albumId: `peer-alb-${i}`,
          genre: "Synthwave",
          bpm: 118 + i * 2,
        })
      );

      // Seed play history for current hour so behaviorPrior activates
      const now = Date.now();
      for (let i = 0; i < 4; i++) {
        recordPlayEvent(
          makeTrack({
            id: `hist-diag-${i}`,
            artist: "Diag Artist",
            genre: "Synthwave",
            bpm: 120,
          }),
          now - (i + 1) * 60_000,
          { listenedSecs: 200, outcome: "full" }
        );
      }

      const centroid = computeAlbumCentroid([seed, catalog[0]]);
      setFlowSessionSeed(seed);
      setFlowSeedContext({
        kind: "album",
        label: "Diag Album",
        albumId: "diag-alb",
        albumName: "Diag Album",
        albumCentroid: centroid,
      });

      const batch = buildFlowQueueBatch(seed, catalog, [], [], "balanced", 5, {
        rolloutSeed: "diag-rollout-seed",
      });
      recordTrackPlayOutcome(catalog[0], 5, 210, { nowMs: now });

      const diag = getFlowEngineDiagnostics([seed, ...batch], 0, [seed, ...catalog], [], "balanced");

      expect(diag.seedContext.kind).toBe("album");
      expect(diag.seedContext.albumName).toBe("Diag Album");
      expect(diag.seedContext.centroidBpm).toBe(centroid.avgBpm);

      expect(diag.rollout).not.toBeNull();
      expect(diag.rollout?.passCount).toBe(3);
      expect(diag.rollout?.passScores).toHaveLength(3);
      expect(diag.rollout?.winnerPass).toBeGreaterThanOrEqual(1);
      expect(diag.rollout?.winnerPass).toBeLessThanOrEqual(3);

      expect(diag.dynamicSkip.consecutiveEarlySkips).toBe(1);
      expect(diag.dynamicSkip.lastSkipIntent).toBe("instant_vibe");
      expect(diag.dynamicSkip.lastArtistAffinityMultiplier).toBe(1);
      expect(diag.dynamicSkip.rapidBrowseActive).toBe(false);

      expect(diag.behaviorPrior).not.toBeNull();
      expect(diag.behaviorPrior?.confidence).toBeGreaterThan(0);
      expect(diag.behaviorPrior?.topGenres.some((g) => g.genre === "synthwave")).toBe(true);

      // Session feedback adjustment reflects the early skip penalty cleanly
      const adj = computeSessionFeedbackAdjustment(catalog[0], getSessionFeedbackState());
      expect(adj).toBeLessThan(0);
    });

    it("routes generateTunableRadio through Flow Engine v2 and registers live auto-queued metadata", async () => {
      const seed = makeTrack({
        id: "rad-seed",
        artist: "Radio Headliner",
        album: "Headliner LP",
        genre: "Synthwave",
        bpm: 120,
      });
      const catalog: Track[] = [
        seed,
        ...Array.from({ length: 6 }, (_, i) =>
          makeTrack({
            id: `rad-same-${i}`,
            artist: "Radio Headliner",
            album: `Headliner Album ${i}`,
            genre: "Synthwave",
            bpm: 118 + i,
          })
        ),
        ...Array.from({ length: 12 }, (_, i) =>
          makeTrack({
            id: `rad-other-${i}`,
            artist: `Peer Artist ${i}`,
            album: `Peer LP ${i}`,
            genre: "Synthwave",
            bpm: 116 + (i % 6),
          })
        ),
      ];

      const res = await generateTunableRadio(
        seed,
        "Blend",
        catalog,
        undefined,
        false,
        undefined,
        [],
        {
          seedContext: {
            kind: "artist",
            label: "Radio Headliner",
            artistName: "Radio Headliner",
            seedTrackId: seed.id,
          },
        }
      );

      expect(res.tracks.length).toBeGreaterThan(8);
      expect(res.tracks[0].id).toBe(seed.id);

      // Flow v2 3-pass rollout should have executed
      const rollout = getLastFlowRolloutSummary();
      expect(rollout).not.toBeNull();
      expect(rollout?.passCount).toBe(3);

      // Artist Radio seed boost should include additional seed-artist tracks in the queue
      const seedArtistTailCount = res.tracks
        .slice(1)
        .filter((t) => t.artist === "Radio Headliner").length;
      expect(seedArtistTailCount).toBeGreaterThanOrEqual(2);

      // Generated queue is registered as auto-queued with preserved artist seedContext
      const meta = consumeFlowGeneratedQueue(res.tracks);
      expect(meta?.isAutoGenerated).toBe(true);
      expect(meta?.seedContext?.kind).toBe("artist");
      expect(meta?.seedContext?.artistName).toBe("Radio Headliner");
      // Second consume returns null (one-shot handoff)
      expect(consumeFlowGeneratedQueue(res.tracks)).toBeNull();
    });

    it("enforces strict non-seed artist spacing (>=5) and max 2 per 25-track Song Radio batch", () => {
      clearRecentRadioHistory();
      const seed = makeTrack({ id: "div-seed", artist: "Seed Artist", genre: "J-Pop", bpm: 120 });
      const catalog: Track[] = [
        // 6 high-affinity tracks from a single non-seed artist ("9Lana")
        ...Array.from({ length: 6 }, (_, i) =>
          makeTrack({
            id: `9lana-${i}`,
            title: `9Lana Hit ${i}`,
            artist: "9Lana",
            album: `9Lana Album ${i}`,
            genre: "J-Pop",
            bpm: 120,
            starred: true,
            plays: 30,
          })
        ),
        // 25 distinct other artists
        ...Array.from({ length: 25 }, (_, i) =>
          makeTrack({
            id: `other-${i}`,
            title: `Other Track ${i}`,
            artist: `Unique Artist ${i}`,
            album: `Unique Album ${i}`,
            genre: "J-Pop",
            bpm: 118 + (i % 5),
          })
        ),
      ];

      setFlowSeedContext({ kind: "song", label: seed.title, artistName: seed.artist, seedTrackId: seed.id });
      const batch = buildFlowQueueBatch(seed, catalog, [seed], catalog.slice(0, 6), "balanced", 24, {
        rolloutSeed: "strict-diversity-seed",
        jitter: 0,
      });

      const lanaIndices = batch
        .map((t, idx) => (t.artist === "9Lana" ? idx : -1))
        .filter((idx) => idx >= 0);
      expect(lanaIndices.length).toBeLessThanOrEqual(2);
      if (lanaIndices.length === 2) {
        expect(lanaIndices[1] - lanaIndices[0]).toBeGreaterThanOrEqual(5);
      }
    });

    it("deduplicates same-song alternate versions and penalizes <60s interludes & instrumentals", () => {
      clearRecentRadioHistory();
      expect(normalizeBaseSongKey("Mori Calliope", "いじめっ子Bully (Lofi Ver.)")).toBe(
        normalizeBaseSongKey("Mori Calliope", "いじめっ子Bully (Lofi Ver. Instrumental)")
      );
      expect(normalizeBaseSongKey("9Lana", "RASEN Anime Size")).toBe(
        normalizeBaseSongKey("9Lana", "RASEN Acoustic Ver.")
      );

      const seed = makeTrack({
        id: "ver-seed",
        artist: "Seed Artist",
        title: "Main Track",
        durationSecs: 220,
        genre: "J-Pop",
        bpm: 120,
      });
      const catalog: Track[] = [
        makeTrack({
          id: "bully-lofi",
          artist: "Mori Calliope",
          title: "いじめっ子Bully (Lofi Ver.)",
          durationSecs: 334,
          genre: "J-Pop",
          bpm: 120,
          starred: true,
        }),
        makeTrack({
          id: "bully-inst",
          artist: "Mori Calliope",
          title: "いじめっ子Bully (Lofi Ver. Instrumental)",
          durationSecs: 333,
          genre: "J-Pop",
          bpm: 120,
          starred: true,
        }),
        makeTrack({
          id: "short-ost",
          artist: "ATLUS GAME MUSIC",
          title: "回復の泉 - Fountain of Healing",
          durationSecs: 38,
          genre: "J-Pop",
          bpm: 120,
        }),
        ...Array.from({ length: 12 }, (_, i) =>
          makeTrack({
            id: `full-song-${i}`,
            artist: `Full Artist ${i}`,
            title: `Full Song ${i}`,
            durationSecs: 215,
            genre: "J-Pop",
            bpm: 120,
          })
        ),
      ];

      setFlowSeedContext({ kind: "song", label: seed.title, artistName: seed.artist, seedTrackId: seed.id });
      const batch = buildFlowQueueBatch(seed, catalog, [seed], [], "balanced", 10, {
        rolloutSeed: "dedup-interlude-seed",
        jitter: 0,
      });

      const ids = batch.map((t) => t.id);
      // Should never include both Lofi and Lofi Instrumental versions of the same song
      expect(ids.includes("bully-lofi") && ids.includes("bully-inst")).toBe(false);
      // 38s OST interlude should be pushed below the 10 full-length songs
      expect(ids.includes("short-ost")).toBe(false);
    });

    it("produces distinct queues across rotated random session seeds + recent-radio penalty", () => {
      clearRecentRadioHistory();
      const seed = makeTrack({ id: "rng-seed", artist: "Seed Artist", genre: "Synthwave", bpm: 120 });
      const catalog: Track[] = Array.from({ length: 30 }, (_, i) =>
        makeTrack({
          id: `rng-t-${i}`,
          artist: `Synth Artist ${i}`,
          album: `Synth Album ${i}`,
          genre: "Synthwave",
          bpm: 118 + (i % 5),
        })
      );

      rotateFlowSessionRolloutSeed(0x1111);
      expect(getFlowSessionRolloutSeedHex()).toBe("#1111");
      const batch1 = buildFlowQueueBatch(seed, catalog, [seed], [], "balanced", 12, {
        nowMs: 1_000_000,
      });

      recordRecentRadioBatch(batch1, 1_000_000);
      rotateFlowSessionRolloutSeed(0x9999);
      expect(getFlowSessionRolloutSeedHex()).toBe("#9999");
      const batch2 = buildFlowQueueBatch(seed, catalog, [seed], [], "balanced", 12, {
        nowMs: 1_000_500,
      });

      const ids1 = new Set(batch1.map((t) => t.id));
      const overlap = batch2.filter((t) => ids1.has(t.id)).length;
      // With fresh seed + ±14 jitter + -14 recent-radio penalty, second roll must surface fresh tracks
      expect(overlap).toBeLessThan(batch1.length);
      clearRecentRadioHistory();
    });

    it("unifies translated, reversed-order, multi-artist, and localization-cached artists for spacing & batch caps", () => {
      clearRecentRadioHistory();

      // Built-in CJK <-> Romaji & reversed 2-word names
      expect(
        artistsShareIdentity(
          resolveCanonicalArtistKeys("初音ミク"),
          resolveCanonicalArtistKeys("Hatsune Miku")
        )
      ).toBe(true);
      const mergedMiku = mergeTranslatedArtistSummaries([
        { id: "miku-jp", name: "初音ミク", albumCount: 4 },
        { id: "miku-en", name: "Hatsune Miku", albumCount: 6 },
        { id: "other-1", name: "9Lana", albumCount: 3 },
      ]);
      expect(mergedMiku).toHaveLength(2);
      const mikuCard = mergedMiku.find((a) => a.name === "Hatsune Miku");
      expect(mikuCard).toBeDefined();
      expect(mikuCard?.albumCount).toBe(10);
      expect(mikuCard?.aliases).toContain("初音ミク");

      // Tag Studio detectDuplicateArtists must detect 初音ミク + Hatsune Miku for permanent disk unification
      const dupGroups = detectDuplicateArtists(
        [
          makeTrack({ id: "m-1", artist: "初音ミク", title: "World is Mine", path: "/music/m1.flac" }),
          makeTrack({ id: "m-2", artist: "Hatsune Miku", title: "Tell Your World", path: "/music/m2.flac" }),
          makeTrack({ id: "o-1", artist: "9Lana", title: "Propose", path: "/music/o1.flac" }),
        ],
        [
          { id: "miku-jp", name: "初音ミク", albumCount: 2 },
          { id: "miku-en", name: "Hatsune Miku", albumCount: 3 },
          { id: "9lana", name: "9Lana", albumCount: 1 },
        ]
      );
      expect(dupGroups).toHaveLength(1);
      expect(dupGroups[0].suggestedName).toBe("Hatsune Miku");
      expect(dupGroups[0].variants.map((v) => v.name)).toEqual(
        expect.arrayContaining(["Hatsune Miku", "初音ミク"])
      );
      expect(dupGroups[0].tracks).toHaveLength(2);

      // Multi-Artist Split infinite-loop regression: tracks ALREADY split in Navidrome (`artists.length > 1`)
      // with non-combined `albumArtist` must NOT be re-flagged as broken!
      const alreadySplitTrack = {
        ...makeTrack({
          id: "ms-ok",
          artist: "東京真中; 初音ミク",
          albumArtist: "東京真中",
          title: "メモリ",
        }),
        artists: [
          { id: "a1", name: "東京真中" },
          { id: "a2", name: "初音ミク" },
        ],
      } as Track;
      const unsplitAmpersandTrack = {
        ...makeTrack({
          id: "ms-bad",
          artist: "初音ミク & Cutie Pie",
          albumArtist: "初音ミク & Cutie Pie",
          title: "Yume Deam",
        }),
        artists: [{ id: "a3", name: "初音ミク & Cutie Pie" }],
      } as Track;
      const compoundBandTrack = makeTrack({
        id: "ms-band",
        artist: "Earth, Wind & Fire",
        albumArtist: "Earth, Wind & Fire",
        title: "September",
      });

      const multiGroups = detectCombinedMultiArtists([
        alreadySplitTrack,
        unsplitAmpersandTrack,
        compoundBandTrack,
      ]);
      expect(multiGroups).toHaveLength(1);
      expect(multiGroups[0].rawArtist).toBe("初音ミク & Cutie Pie");
      expect(multiGroups[0].proposedArtists).toEqual(["初音ミク", "Cutie Pie"]);
      expect(splitArtistString("Earth, Wind & Fire")).toEqual(["Earth, Wind & Fire"]);

      expect(
        artistsShareIdentity(
          resolveCanonicalArtistKeys("星野源"),
          resolveCanonicalArtistKeys("Gen Hoshino")
        )
      ).toBe(true);
      expect(
        artistsShareIdentity(
          resolveCanonicalArtistKeys("横山克"),
          resolveCanonicalArtistKeys("Masaru Yokoyama")
        )
      ).toBe(true);
      expect(
        artistsShareIdentity(
          resolveCanonicalArtistKeys("Ohmama Takashi"),
          resolveCanonicalArtistKeys("Takashi Ohmama")
        )
      ).toBe(true);
      expect(
        artistsShareIdentity(
          resolveCanonicalArtistKeys("シートベルツ"),
          resolveCanonicalArtistKeys("The Seatbelts")
        )
      ).toBe(true);
      expect(
        artistsShareIdentity(
          resolveCanonicalArtistKeys("9Lana"),
          resolveCanonicalArtistKeys("9Lana; Takuya")
        )
      ).toBe(true);

      // Dynamic localizationStore cache entry (arbitrary artist not in built-in table)
      seedLocalizedMetadataEntry({
        kind: "artist",
        sourceText: "架空アーティスト",
        sourceLang: "ja",
        targetLang: "en",
        romanized: "Kakuu Artist",
        translated: "Fictional Artist",
        provider: "test",
      });
      expect(
        artistsShareIdentity(
          resolveCanonicalArtistKeys("架空アーティスト"),
          resolveCanonicalArtistKeys("Fictional Artist")
        )
      ).toBe(true);

      // End-to-end batch cap: 3 "星野源" + 3 "Gen Hoshino" tracks -> treated as ONE artist (max 2 total, >=5 apart)
      const seed = makeTrack({ id: "tr-seed", artist: "Seed Artist", genre: "J-Pop", bpm: 120 });
      const hoshinoTracks: Track[] = [
        ...Array.from({ length: 3 }, (_, i) =>
          makeTrack({
            id: `hoshino-jp-${i}`,
            title: `JP Song ${i}`,
            artist: "星野源",
            album: `JP Alb ${i}`,
            genre: "J-Pop",
            bpm: 120,
            starred: true,
            plays: 25,
          })
        ),
        ...Array.from({ length: 3 }, (_, i) =>
          makeTrack({
            id: `hoshino-en-${i}`,
            title: `EN Song ${i}`,
            artist: "Gen Hoshino",
            album: `EN Alb ${i}`,
            genre: "J-Pop",
            bpm: 120,
            starred: true,
            plays: 25,
          })
        ),
      ];
      const others: Track[] = Array.from({ length: 24 }, (_, i) =>
        makeTrack({
          id: `tr-other-${i}`,
          title: `Other ${i}`,
          artist: `Other Artist ${i}`,
          album: `Other Alb ${i}`,
          genre: "J-Pop",
          bpm: 119 + (i % 3),
        })
      );

      setFlowSeedContext({ kind: "song", label: seed.title, artistName: seed.artist, seedTrackId: seed.id });
      const batch = buildFlowQueueBatch(
        seed,
        [...hoshinoTracks, ...others],
        [seed],
        hoshinoTracks,
        "balanced",
        24,
        { rolloutSeed: "translated-artist-cap-seed", jitter: 0 }
      );

      const hoshinoIndices = batch
        .map((t, idx) => (t.artist === "星野源" || t.artist === "Gen Hoshino" ? idx : -1))
        .filter((idx) => idx >= 0);
      expect(hoshinoIndices.length).toBeLessThanOrEqual(2);
      if (hoshinoIndices.length === 2) {
        expect(hoshinoIndices[1] - hoshinoIndices[0]).toBeGreaterThanOrEqual(5);
      }
    });
  });
});
