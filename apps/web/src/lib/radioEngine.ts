/*
 * Gamify Queue & Flow Engine — Endless Queue & Bridge Path Engine
 * Copyright (C) 2025-2026 Gamime - Nodemi <https://github.com/Gamim3/Gamify>
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * This file is part of Gamify, a non-commercial open-source music client.
 * Any redistribution, modification, or network-hosted derivative work using
 * this Queue & Flow Engine MUST remain licensed under GNU AGPL-3.0-only,
 * preserve this copyright header and the root NOTICE attribution to
 * Gamime - Nodemi, and disclose its complete corresponding source code.
 * Brand names and logos are NOT licensed here (see TRADEMARK.md).
 */

import type { ArtistSummary, MoodFilter, Track } from "../types/music";
import { getActiveSubsonicClient } from "../store/clientContext";
import { inferCamelotKey } from "./deepMixEngine";
import {
  buildAntiRepeatPenaltyMap,
  cacheSonicMatches,
  estimateTrackEnergy,
  getCachedSonicMatches,
  getDontRecommendPenalty,
  mergeSonicMatches,
  scoreTransitionFlow,
  selectBalancedSequence,
  type EnergyCurveProfile,
  type SmartQueueMode,
} from "./smartQueueEngine";
import {
  buildFlowQueueBatch,
  loadQueueEngineMode,
  registerFlowGeneratedQueue,
  type FlowSeedContext,
} from "./smartQueueFlowEngine";

export type RadioTuning = "Familiar" | "Blend" | "Discover" | "Deep Cuts" | "Upbeat" | "Chill";

export interface GeneratedSmartPlaylist {
  id: string;
  title: string;
  subtitle: string;
  badge: string;
  category: "weekly" | "mood";
  tracks: Track[];
}

export interface RadioResult {
  source: "audiomuse_ai" | "hybrid_local";
  tracks: Track[];
}

export interface SongPathResult {
  source: "audiomuse_ai" | "bpm_bridge";
  tracks: Track[];
}

function finiteOr(val: number | undefined, fallback: number): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function resolveCompanionBase(companionUrl?: string): string | null {
  const trimmed = companionUrl?.trim();
  if (!trimmed) return null;
  if (trimmed === "same-origin") {
    return typeof window !== "undefined" ? window.location.origin : "";
  }
  return trimmed.replace(/\/+$/, "");
}

function scoreTrackForTuning(
  seed: Track,
  candidate: Track,
  tuning: RadioTuning,
  antiRepeatPenalties: Map<string, number>
): number {
  const flow = scoreTransitionFlow(seed, candidate);
  let score = 42 + flow.score;
  const candEnergy = estimateTrackEnergy(candidate);
  const plays = finiteOr(candidate.plays, 0);

  // Listeners who start Radio from a song generally enjoy that artist too;
  // give positive seed-artist affinity while selectBalancedSequence prevents clustering
  if (candidate.artist.toLowerCase() === seed.artist.toLowerCase()) {
    score += tuning === "Discover" ? 14 : 36;
  }

  // Anti-repeat penalty from timestamped play history + heavy Don't Recommend penalty
  score -= antiRepeatPenalties.get(candidate.id) ?? 0;
  score -= getDontRecommendPenalty(candidate);

  switch (tuning) {
    case "Familiar":
      score += Math.min(26, plays * 1.9) + (candidate.starred ? 10 : 0);
      break;
    case "Discover":
      score += plays === 0 ? 34 : Math.max(-16, 26 - plays * 3.5);
      if (candidate.artist.toLowerCase() !== seed.artist.toLowerCase()) score += 14;
      if (candidate.starred) score -= 6;
      break;
    case "Deep Cuts":
      score += plays <= 4 ? 32 : -Math.min(22, (plays - 4) * 1.8);
      if (candidate.starred) score -= 4;
      break;
    case "Upbeat":
      score += candEnergy >= 62 ? 30 : -14;
      if (candidate.mood === "Energize" || candidate.mood === "Workout") score += 24;
      break;
    case "Chill":
      score += candEnergy <= 48 ? 30 : -16;
      if (candidate.mood === "Relax" || candidate.mood === "Focus" || candidate.mood === "Late Night") score += 24;
      break;
    case "Blend":
    default:
      // Dynamic blend: favors energy/harmonic match + discovery freshness over heavy favorite repetition
      if (plays <= 4) score += 10;
      if (candidate.starred) score += 3;
      break;
  }

  return score;
}

const RADIO_TIMEOUT_MS = 2_500;

/**
 * Generate YouTube Music-style Tunable Radio:
 * Queries Companion -> AudioMuse-AI when connected, then ranks & blends with local/Navidrome catalog.
 */
function mapRadioTuningToFlowOptions(tuning: RadioTuning): {
  mode: SmartQueueMode;
  energyCurve?: EnergyCurveProfile;
} {
  switch (tuning) {
    case "Familiar":
      return { mode: "familiar" };
    case "Discover":
      return { mode: "discover" };
    case "Deep Cuts":
      return { mode: "deep_cuts" };
    case "Upbeat":
      return {
        mode: "balanced",
        energyCurve: {
          presetId: "custom",
          points: [78, 86, 82, 76],
          cycleLength: 16,
          loopMode: "wave",
        },
      };
    case "Chill":
      return {
        mode: "balanced",
        energyCurve: {
          presetId: "custom",
          points: [34, 38, 34, 28],
          cycleLength: 16,
          loopMode: "wave",
        },
      };
    case "Blend":
    default:
      return { mode: "balanced" };
  }
}

export interface TunableRadioFlowOptions {
  seedContext?: FlowSeedContext | null;
  artists?: ArtistSummary[];
  rolloutSeed?: number;
}

/**
 * Synchronous zero-latency Flow v2 radio builder using cached sonic matches + local catalog.
 * Starts playback immediately (<15ms) while `generateTunableRadio` enriches the queue tail in the background.
 */
export function buildInstantRadioQueue(
  seed: Track,
  tuning: RadioTuning,
  catalog: Track[],
  flowOptions?: TunableRadioFlowOptions,
  count = 25
): Track[] {
  const cachedSonic = getCachedSonicMatches(seed.id).filter((t) => t.id !== seed.id);
  const seenIds = new Set<string>([seed.id]);
  const candidatePool: Track[] = [];
  for (const t of [...cachedSonic, ...catalog]) {
    if (!seenIds.has(t.id)) {
      seenIds.add(t.id);
      candidatePool.push(t);
    }
  }

  const resolvedSeedContext: FlowSeedContext =
    flowOptions?.seedContext ?? {
      kind: "song",
      label: seed.title,
      artistName: seed.artist,
      seedTrackId: seed.id,
    };

  const targetCount = Math.min(count, candidatePool.length);
  let picked: Track[];

  if (loadQueueEngineMode() === "gamify_flow") {
    const mapped = mapRadioTuningToFlowOptions(tuning);
    picked = buildFlowQueueBatch(
      seed,
      candidatePool,
      [seed],
      cachedSonic,
      mapped.mode,
      targetCount,
      {
        originalSeed: seed,
        seedContext: resolvedSeedContext,
        energyCurve: mapped.energyCurve,
        artists: flowOptions?.artists,
        sessionDepth: 0,
        rolloutSeed: flowOptions?.rolloutSeed,
      }
    );
  } else {
    const antiRepeat = buildAntiRepeatPenaltyMap();
    const scored = candidatePool.map((t) => ({
      track: t,
      baseScore: scoreTrackForTuning(seed, t, tuning, antiRepeat) + Math.random() * 12,
    }));
    picked = selectBalancedSequence(scored, targetCount, {
      seed,
      historyContext: [seed],
      relaxDiscoveryStreak: tuning === "Discover" || tuning === "Deep Cuts",
    });
  }

  const diversified = [seed, ...picked];
  registerFlowGeneratedQueue(diversified, resolvedSeedContext);
  return diversified;
}

export async function generateTunableRadio(
  seed: Track,
  tuning: RadioTuning,
  catalog: Track[],
  companionUrl?: string,
  companionConnected?: boolean,
  authHeaders?: Record<string, string>,
  extraSonicMatches: Track[] = [],
  flowOptions?: TunableRadioFlowOptions
): Promise<RadioResult> {
  const base = resolveCompanionBase(companionUrl);

  const companionPromise = (async (): Promise<Track[]> => {
    if (base === null || !companionConnected) return [];
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), RADIO_TIMEOUT_MS) : null;
    try {
      const res = await fetch(`${base}/api/v1/radio/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(authHeaders ?? {}) },
        signal: controller?.signal,
        body: JSON.stringify({
          seedTrackId: seed.id,
          tuning: tuning.toLowerCase().replace(" ", "_"),
          count: 25,
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as { source?: string; tracks?: Array<{ id: string }> };
        if (data.source === "audiomuse_ai" && Array.isArray(data.tracks) && data.tracks.length > 0) {
          const byId = new Map(catalog.map((t) => [t.id, t]));
          return data.tracks
            .map((m) => byId.get(m.id))
            .filter((t): t is Track => t !== undefined && t.id !== seed.id);
        }
      }
    } catch {
      // fall through to OpenSubsonic AudioMuse-AI + hybrid local scoring
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    return [];
  })();

  const openSubsonicPromise = (async (): Promise<Track[]> => {
    const cached = getCachedSonicMatches(seed.id);
    if (cached.length > 0) return cached;
    if (seed.source === "local_private") return [];
    const client = getActiveSubsonicClient();
    if (!client) return [];
    try {
      const fetched = await Promise.race([
        client.getSimilarSongs(seed.id, 30),
        new Promise<Track[]>((resolve) => setTimeout(() => resolve([]), 2_200)),
      ]);
      if (fetched.length > 0) {
        const filtered = fetched.filter((t) => t.id !== seed.id);
        cacheSonicMatches(seed.id, filtered);
        return filtered;
      }
    } catch {
      // ignore network errors
    }
    return [];
  })();

  const [companionSonicTracks, openSubsonicMatches] = await Promise.all([
    companionPromise,
    openSubsonicPromise,
  ]);

  const allSonicMatches = mergeSonicMatches(
    companionSonicTracks,
    extraSonicMatches,
    openSubsonicMatches
  ).filter((t) => t.id !== seed.id);

  const sonicMatchRanks = new Map<string, number>();
  allSonicMatches.forEach((t, idx) => {
    if (!sonicMatchRanks.has(t.id)) sonicMatchRanks.set(t.id, idx);
  });
  const sonicMatchIds = new Set(sonicMatchRanks.keys());
  const sonicArtistNames = new Set(allSonicMatches.map((t) => t.artist.toLowerCase()));

  const seenCandidateIds = new Set<string>([seed.id]);
  const candidatePool: Track[] = [];
  for (const t of [...allSonicMatches, ...catalog]) {
    if (!seenCandidateIds.has(t.id)) {
      seenCandidateIds.add(t.id);
      candidatePool.push(t);
    }
  }

  const resolvedSeedContext: FlowSeedContext =
    flowOptions?.seedContext ?? {
      kind: "song",
      label: seed.title,
      artistName: seed.artist,
      seedTrackId: seed.id,
    };

  const targetCount = Math.min(49, candidatePool.length);
  let picked: Track[];

  if (loadQueueEngineMode() === "gamify_flow") {
    const mapped = mapRadioTuningToFlowOptions(tuning);
    picked = buildFlowQueueBatch(
      seed,
      candidatePool,
      [seed],
      allSonicMatches,
      mapped.mode,
      targetCount,
      {
        originalSeed: seed,
        seedContext: resolvedSeedContext,
        energyCurve: mapped.energyCurve,
        artists: flowOptions?.artists,
        sessionDepth: 0,
        rolloutSeed: flowOptions?.rolloutSeed,
      }
    );
  } else {
    const antiRepeat = buildAntiRepeatPenaltyMap();
    const scored = candidatePool.map((t) => {
      let baseScore = scoreTrackForTuning(seed, t, tuning, antiRepeat) + Math.random() * 12;
      const rank = sonicMatchRanks.get(t.id);
      if (rank !== undefined) {
        // Strong rank-weighted boost for AudioMuse-AI Sonic Matches (both seed artist & similar artists)
        const isSameArtist = t.artist.toLowerCase() === seed.artist.toLowerCase();
        baseScore += isSameArtist
          ? Math.max(30, Math.round(48 - rank * 1.1))
          : Math.max(46, Math.round(74 - rank * 1.4));
      } else if (sonicArtistNames.has(t.artist.toLowerCase())) {
        baseScore += 22;
      }
      return { track: t, baseScore };
    });

    // Infer related artists from AudioMuse-AI sonic matches + top-scoring non-seed artists
    const relatedArtistNames = new Set<string>([
      ...sonicArtistNames,
      ...[...scored]
        .sort((a, b) => b.baseScore - a.baseScore)
        .slice(0, 12)
        .map((s) => s.track.artist.toLowerCase()),
    ]);

    picked = selectBalancedSequence(scored, targetCount, {
      seed,
      historyContext: [seed],
      relatedArtistNames,
      sonicMatchIds,
      relaxDiscoveryStreak: tuning === "Discover" || tuning === "Deep Cuts",
    });
  }

  const diversified = [seed, ...picked];
  registerFlowGeneratedQueue(diversified, resolvedSeedContext);

  return {
    source: allSonicMatches.length > 0 ? "audiomuse_ai" : "hybrid_local",
    tracks: diversified,
  };
}

/**
 * Compute an AudioMuse-AI "Song Path" bridging smoothly from `start` to `end`.
 * Falls back to monotonic BPM interpolation across the library when AudioMuse-AI isn't reachable.
 */
export async function generateSongPath(
  start: Track,
  end: Track,
  catalog: Track[],
  steps = 5,
  companionUrl?: string,
  companionConnected?: boolean,
  authHeaders?: Record<string, string>
): Promise<SongPathResult> {
  if (start.id === end.id) {
    return { source: "bpm_bridge", tracks: [start] };
  }

  const base = resolveCompanionBase(companionUrl);
  if (base !== null && companionConnected) {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), RADIO_TIMEOUT_MS) : null;
    try {
      const res = await fetch(`${base}/api/v1/radio/song-path`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(authHeaders ?? {}) },
        signal: controller?.signal,
        body: JSON.stringify({
          startTrackId: start.id,
          endTrackId: end.id,
          steps,
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as { source?: string; path?: Array<{ id: string }> };
        if (data.source === "audiomuse_ai" && Array.isArray(data.path) && data.path.length > 0) {
          const byId = new Map(catalog.map((t) => [t.id, t]));
          const resolved = data.path.map((m) => byId.get(m.id)).filter((t): t is Track => Boolean(t));
          if (resolved.length >= 2) {
            return { source: "audiomuse_ai", tracks: resolved };
          }
        }
      }
    } catch {
      // fall through to BPM bridge
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  const hasRealBpm = Boolean(start.bpm && end.bpm && start.bpm !== end.bpm);
  const startBpm = finiteOr(start.bpm, 110);
  const endBpm = finiteOr(end.bpm, 124);
  const startGenre = (start.genre || "").toLowerCase();
  const endGenre = (end.genre || "").toLowerCase();
  const middleCount = Math.max(1, Math.min(steps - 2, catalog.length - 2));
  const pool = catalog.filter((t) => t.id !== start.id && t.id !== end.id);
  const chosen: Track[] = [];
  const used = new Set<string>([start.id, end.id]);
  const artistCounts = new Map<string, number>();
  artistCounts.set(start.artist.toLowerCase(), 1);
  artistCounts.set(end.artist.toLowerCase(), (artistCounts.get(end.artist.toLowerCase()) ?? 0) + 1);
  const recentArtists: string[] = [start.artist.toLowerCase()];

  for (let i = 1; i <= middleCount; i++) {
    const progress = i / (middleCount + 1);
    const targetBpm = startBpm + (endBpm - startBpm) * progress;
    let best: Track | null = null;
    let bestCost = Infinity;
    for (const cand of pool) {
      if (used.has(cand.id)) continue;
      const aKey = cand.artist.toLowerCase();
      const count = artistCounts.get(aKey) ?? 0;
      const candGenre = (cand.genre || "").toLowerCase();
      // Use real BPM when present; otherwise lean on genre/mood transition + jitter
      const bpmDist = hasRealBpm && cand.bpm ? Math.abs(cand.bpm - targetBpm) : 0;
      const genreBonus =
        (progress < 0.5 && startGenre && candGenre === startGenre) ||
        (progress >= 0.5 && endGenre && candGenre === endGenre)
          ? -12
          : 0;
      const cooldownPenalty = recentArtists.slice(-3).includes(aKey) ? 80 : 0;
      const repeatPenalty = count >= 2 ? 150 + count * 50 : count * 28;
      const endAvoidPenalty = i === middleCount && aKey === end.artist.toLowerCase() ? 60 : 0;
      const cost =
        bpmDist + genreBonus + cooldownPenalty + repeatPenalty + endAvoidPenalty + Math.random() * 14;
      if (cost < bestCost) {
        bestCost = cost;
        best = cand;
      }
    }
    if (best) {
      used.add(best.id);
      chosen.push(best);
      const aKey = best.artist.toLowerCase();
      artistCounts.set(aKey, (artistCounts.get(aKey) ?? 0) + 1);
      recentArtists.push(aKey);
    }
  }

  return {
    source: "bpm_bridge",
    tracks: [start, ...chosen, end],
  };
}

export interface MoodPathMixResult {
  start: Track;
  end: Track;
  source: "audiomuse_ai" | "bpm_bridge";
  tracks: Track[];
}

function trackMatchesMood(track: Track, mood: string): boolean {
  const m = mood.toLowerCase();
  if (track.mood && track.mood.toLowerCase() === m) return true;
  const g = [track.genre ?? "", ...(track.genres ?? [])].join(" ").toLowerCase();
  const energy = estimateTrackEnergy(track);
  if (m === "energize") return energy >= 64 || /pop|rock|electronic|dance|j-?pop|anime|electro/.test(g);
  if (m === "relax") return energy <= 42 || /ambient|chill|lo-?fi|acoustic|classical|folk|ballad/.test(g);
  if (m === "focus") return (energy >= 28 && energy <= 58) || /soundtrack|vgm|instrumental|orchestral|score|classical|ambient|post-rock/.test(g);
  if (m === "workout") return energy >= 72 || /metal|punk|electronic|dnb|techno|hip-?hop|rock|hardstyle|dubstep/.test(g);
  if (m === "late night") return energy <= 48 || /jazz|downtempo|synthwave|r&b|soul|lofi|lo-?fi|vaporwave/.test(g);
  return true;
}

/**
 * YouTube-Music-style Mood Radio Mix:
 * Picks 2 random anchor tracks (A and Z) matching the mood and computes a smooth
 * sonic path from A -> Z with a guaranteed minimum of `minTracks` (default 30) songs
 * whenever the library has enough tracks.
 */
export async function generateMoodPathMix(
  mood: string,
  catalog: Track[],
  minTracks = 30,
  companionUrl?: string,
  companionConnected?: boolean,
  authHeaders?: Record<string, string>
): Promise<MoodPathMixResult | null> {
  if (catalog.length === 0) return null;
  if (catalog.length === 1) {
    return { start: catalog[0], end: catalog[0], source: "bpm_bridge", tracks: [catalog[0]] };
  }

  const moodPool = catalog.filter((t) => trackMatchesMood(t, mood));
  const anchorPool = moodPool.length >= 2 ? moodPool : catalog;

  // Pick 2 random anchor tracks A and Z (preferring distinct artists)
  const idxA = Math.floor(Math.random() * anchorPool.length);
  const start = anchorPool[idxA];
  const otherArtistCandidates = anchorPool.filter(
    (t) => t.id !== start.id && t.artist.toLowerCase() !== start.artist.toLowerCase()
  );
  const zPool =
    otherArtistCandidates.length > 0
      ? otherArtistCandidates
      : anchorPool.filter((t) => t.id !== start.id);
  const end = zPool[Math.floor(Math.random() * zPool.length)] ?? anchorPool[(idxA + 1) % anchorPool.length];

  const targetCount = Math.min(Math.max(minTracks, 30), catalog.length);
  const searchPool = moodPool.length >= targetCount ? moodPool : catalog;

  const base = await generateSongPath(
    start,
    end,
    searchPool,
    targetCount,
    companionUrl,
    companionConnected,
    authHeaders
  );

  // Ensure at least `targetCount` unique tracks from A -> ... -> Z
  const middle = base.tracks.filter((t) => t.id !== start.id && t.id !== end.id);
  const used = new Set<string>([start.id, end.id, ...middle.map((t) => t.id)]);
  const needed = targetCount - (middle.length + 2);

  if (needed > 0) {
    const startBpm = finiteOr(start.bpm, 110);
    const endBpm = finiteOr(end.bpm, 124);
    const artistCounts = new Map<string, number>();
    for (const t of [start, ...middle, end]) {
      const k = t.artist.toLowerCase();
      artistCounts.set(k, (artistCounts.get(k) ?? 0) + 1);
    }
    const recentArtists = [start, ...middle].slice(-3).map((t) => t.artist.toLowerCase());
    const remaining = [
      ...moodPool.filter((t) => !used.has(t.id)),
      ...catalog.filter((t) => !used.has(t.id) && !trackMatchesMood(t, mood)),
    ];
    for (let i = 0; i < needed && remaining.length > 0; i++) {
      const targetBpm = startBpm + ((endBpm - startBpm) * (i + 1)) / (needed + 1);
      let bestIdx = 0;
      let bestCost = Infinity;
      for (let j = 0; j < remaining.length; j++) {
        const cand = remaining[j];
        const aKey = cand.artist.toLowerCase();
        const count = artistCounts.get(aKey) ?? 0;
        const bpmDist = cand.bpm ? Math.abs(cand.bpm - targetBpm) : 0;
        const cooldownPenalty = recentArtists.slice(-3).includes(aKey) ? 80 : 0;
        const repeatPenalty = count >= 2 ? 150 + count * 50 : count * 28;
        const cost = bpmDist + cooldownPenalty + repeatPenalty + Math.random() * 14;
        if (cost < bestCost) {
          bestCost = cost;
          bestIdx = j;
        }
      }
      const [picked] = remaining.splice(bestIdx, 1);
      if (picked && !used.has(picked.id)) {
        used.add(picked.id);
        middle.push(picked);
        const aKey = picked.artist.toLowerCase();
        artistCounts.set(aKey, (artistCounts.get(aKey) ?? 0) + 1);
        recentArtists.push(aKey);
      }
    }
  }

  return {
    start,
    end,
    source: base.source,
    tracks: [start, ...middle, end],
  };
}

/**
 * Dynamically build Weekly Mixes & Mood Playlists from the user's unified library & play history.
 */
export function buildSmartPlaylists(catalog: Track[]): GeneratedSmartPlaylist[] {
  if (catalog.length === 0) return [];

  const byLowPlays = [...catalog].sort((a, b) => finiteOr(a.plays, 0) - finiteOr(b.plays, 0));
  const byHighPlays = [...catalog].sort((a, b) => finiteOr(b.plays, 0) - finiteOr(a.plays, 0));
  const forgotten = [...catalog]
    .filter((t) => t.starred || finiteOr(t.rating, 0) >= 4 || finiteOr(t.plays, 0) <= 10)
    .sort((a, b) => finiteOr(a.plays, 0) - finiteOr(b.plays, 0));
  const autoMixSorted = [...catalog].sort((a, b) => finiteOr(a.bpm, 118) - finiteOr(b.bpm, 118));

  const weekly: GeneratedSmartPlaylist[] = [
    {
      id: "smart-discover-weekly",
      title: "Discover Weekly",
      subtitle: "Fresh & low-play sonic neighbors curated from your library",
      badge: "WEEKLY MIX",
      category: "weekly",
      tracks: byLowPlays.slice(0, 15),
    },
    {
      id: "smart-replay-mix",
      title: "Weekly Replay Mix",
      subtitle: "Your most-played tracks & favorites in heavy rotation",
      badge: "REPLAY MIX",
      category: "weekly",
      tracks: byHighPlays.slice(0, 15),
    },
    {
      id: "smart-forgotten-gems",
      title: "Forgotten Gems",
      subtitle: "High-rated favorites & deep cuts waiting for another spin",
      badge: "DEEP CUTS",
      category: "weekly",
      tracks: (forgotten.length > 0 ? forgotten : byLowPlays).slice(0, 15),
    },
    {
      id: "smart-automix-flow",
      title: "Seamless AutoMix Flow",
      subtitle: "Ordered progressively by BPM for zero-clash beat-matched transitions",
      badge: "AUTOMIX",
      category: "weekly",
      tracks: autoMixSorted.slice(0, 15),
    },
  ];

  const moods: Array<{ mood: Exclude<MoodFilter, "All">; subtitle: string }> = [
    { mood: "Energize", subtitle: "Upbeat tempo & bright energy to kickstart momentum" },
    { mood: "Focus", subtitle: "Steady rhythmic & ambient textures for deep concentration" },
    { mood: "Relax", subtitle: "Warm low-tempo tracks to unwind" },
    { mood: "Workout", subtitle: "High-BPM driving cuts built for movement" },
    { mood: "Late Night", subtitle: "Atmospheric midnight synth & downtempo grooves" },
  ];

  const moodLists: GeneratedSmartPlaylist[] = moods.map(({ mood, subtitle }) => {
    const exact = catalog.filter((t) => t.mood === mood);
    const list =
      exact.length > 0
        ? exact
        : mood === "Workout" || mood === "Energize"
          ? [...catalog].sort((a, b) => estimateTrackEnergy(b) - estimateTrackEnergy(a)).slice(0, 8)
          : [...catalog].sort((a, b) => estimateTrackEnergy(a) - estimateTrackEnergy(b)).slice(0, 8);
    return {
      id: `mood-${mood.toLowerCase().replace(" ", "-")}`,
      title: `${mood} Mix`,
      subtitle,
      badge: "MOOD PLAYLIST",
      category: "mood",
      tracks: list,
    };
  });

  return [...weekly, ...moodLists];
}

export interface SonicAdventureOptions {
  tracksPerLeg?: number;
  maxTotal?: number;
}

export interface SonicAdventureLeg {
  index: number;
  from: Track;
  to: Track;
  /** Tracks belonging to this leg from `from` through bridge tracks to `to` (inclusive). */
  tracks: Track[];
  /** Intermediate interpolated tracks strictly between `from` and `to`. */
  bridgeTracks: Track[];
  startBpm: number;
  endBpm: number;
  startEnergy: number;
  endEnergy: number;
  startKey: string;
  endKey: string;
}

export interface SonicAdventureResult {
  tracks: Track[];
  legs: SonicAdventureLeg[];
  waypoints: Track[];
}

function parseCamelot(key: string): { num: number; letter: "A" | "B" } | null {
  const match = /^(1[0-2]|[1-9])([AB])$/.exec(key.trim().toUpperCase());
  if (!match) return null;
  return {
    num: parseInt(match[1], 10),
    letter: match[2] as "A" | "B",
  };
}

/**
 * Circular Camelot wheel harmonic distance (0 = exact, 1 = adjacent/relative, up to 7 = opposite).
 */
export function camelotHarmonicDistance(keyA: string, keyB: string): number {
  const a = parseCamelot(keyA);
  const b = parseCamelot(keyB);
  if (!a || !b) return 3;
  const rawDiff = Math.abs(a.num - b.num);
  const wheelDist = Math.min(rawDiff, 12 - rawDiff);
  const modeCost = a.letter === b.letter ? 0 : 1;
  return wheelDist + modeCost;
}

function interpolateCamelotKey(startKey: string, endKey: string, progress: number): string {
  const a = parseCamelot(startKey);
  const b = parseCamelot(endKey);
  if (!a || !b) return progress < 0.5 ? startKey : endKey;

  let signedDelta = b.num - a.num;
  if (signedDelta > 6) signedDelta -= 12;
  if (signedDelta < -6) signedDelta += 12;

  const targetNum = ((((Math.round(a.num - 1 + signedDelta * progress) % 12) + 12) % 12) + 1);
  const targetLetter = progress < 0.5 ? a.letter : b.letter;
  return `${targetNum}${targetLetter}`;
}

function normalizedGenres(track: Track): Set<string> {
  const out = new Set<string>();
  const add = (raw?: string) => {
    if (!raw) return;
    for (const part of raw.split(/[;,/|]+/)) {
      const clean = part.trim().toLowerCase();
      if (clean.length >= 2) out.add(clean);
    }
  };
  add(track.genre);
  if (Array.isArray(track.genres)) {
    for (const g of track.genres) add(g);
  }
  return out;
}

function setsOverlap(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}

/**
 * Generates a Multi-Stop Sonic Adventure bridging 2–4 waypoint tracks across the user's library.
 * Smoothly interpolates BPM, perceived energy, genre, and Camelot harmonic distance across each leg
 * (`waypoints[i] -> waypoints[i + 1]`) without repeating any track across legs.
 */
export function generateMultiStopSonicAdventure(
  waypoints: Track[],
  library: Track[],
  options?: SonicAdventureOptions
): SonicAdventureResult {
  if (!Array.isArray(waypoints) || waypoints.length < 2 || waypoints.length > 4) {
    throw new Error("Sonic Adventure requires between 2 and 4 waypoint tracks.");
  }

  const waypointIds = new Set<string>();
  for (const wp of waypoints) {
    if (!wp || !wp.id) {
      throw new Error("All Sonic Adventure waypoints must be valid tracks.");
    }
    if (waypointIds.has(wp.id)) {
      throw new Error("Sonic Adventure waypoints must be distinct tracks.");
    }
    waypointIds.add(wp.id);
  }

  const legCount = waypoints.length - 1;
  const requestedPerLeg = Math.max(0, Math.min(20, Math.round(options?.tracksPerLeg ?? 3)));
  const maxTotal =
    typeof options?.maxTotal === "number" && Number.isFinite(options.maxTotal)
      ? Math.max(waypoints.length, Math.floor(options.maxTotal))
      : Infinity;

  // Distribute bridge budget across legs while preserving every waypoint
  const totalBridgeBudget = Number.isFinite(maxTotal)
    ? Math.max(0, maxTotal - waypoints.length)
    : requestedPerLeg * legCount;
  const perLegCounts: number[] = Array.from({ length: legCount }, () => 0);
  let remainingBudget = Math.min(totalBridgeBudget, requestedPerLeg * legCount);
  let cursor = 0;
  while (remainingBudget > 0) {
    if (perLegCounts[cursor] < requestedPerLeg) {
      perLegCounts[cursor] += 1;
      remainingBudget -= 1;
    }
    cursor = (cursor + 1) % legCount;
    if (perLegCounts.every((c) => c >= requestedPerLeg)) break;
  }

  // Reserve all waypoint IDs upfront so no leg can pick a later waypoint as a bridge track
  const usedIds = new Set<string>(waypointIds);
  const candidatePool: Track[] = [];
  const seenPool = new Set<string>(waypointIds);
  for (const track of library) {
    if (track && track.id && !seenPool.has(track.id)) {
      seenPool.add(track.id);
      candidatePool.push(track);
    }
  }

  // Precompute metadata for fast, deterministic scoring
  const metaCache = new Map<
    string,
    { bpm: number | null; energy: number; key: string; genres: Set<string>; artistKey: string }
  >();
  const getMeta = (track: Track) => {
    let cached = metaCache.get(track.id);
    if (!cached) {
      cached = {
        bpm: typeof track.bpm === "number" && Number.isFinite(track.bpm) && track.bpm > 0 ? track.bpm : null,
        energy: estimateTrackEnergy(track),
        key: inferCamelotKey(track),
        genres: normalizedGenres(track),
        artistKey: (track.artist || "").trim().toLowerCase(),
      };
      metaCache.set(track.id, cached);
    }
    return cached;
  };

  const artistCounts = new Map<string, number>();
  for (const wp of waypoints) {
    const aKey = getMeta(wp).artistKey;
    if (aKey) artistCounts.set(aKey, (artistCounts.get(aKey) ?? 0) + 1);
  }
  const recentArtists: string[] = [getMeta(waypoints[0]).artistKey];

  const legs: SonicAdventureLeg[] = [];
  const allTracks: Track[] = [waypoints[0]];

  for (let legIdx = 0; legIdx < legCount; legIdx++) {
    const from = waypoints[legIdx];
    const to = waypoints[legIdx + 1];
    const fromMeta = getMeta(from);
    const toMeta = getMeta(to);

    const startBpm = fromMeta.bpm ?? 110;
    const endBpm = toMeta.bpm ?? 120;
    const hasRealBpmRange = fromMeta.bpm !== null && toMeta.bpm !== null;

    const bridgeTargetCount = perLegCounts[legIdx];
    const bridgeTracks: Track[] = [];

    let prevTrack = from;
    let prevMeta = fromMeta;
    let prevBpm = startBpm;

    for (let step = 1; step <= bridgeTargetCount; step++) {
      const progress = step / (bridgeTargetCount + 1);
      const targetBpm = startBpm + (endBpm - startBpm) * progress;
      const targetEnergy = fromMeta.energy + (toMeta.energy - fromMeta.energy) * progress;
      const targetKey = interpolateCamelotKey(fromMeta.key, toMeta.key, progress);

      let best: Track | null = null;
      let bestCost = Infinity;

      for (const cand of candidatePool) {
        if (usedIds.has(cand.id)) continue;
        const candMeta = getMeta(cand);

        // 1. BPM interpolation cost (primary driver for smooth tempo arc)
        let bpmCost: number;
        if (candMeta.bpm !== null) {
          const distToTarget = Math.abs(candMeta.bpm - targetBpm);
          const stepJump = Math.abs(candMeta.bpm - prevBpm);
          bpmCost = distToTarget * 1.8 + stepJump * 0.25;
          if (hasRealBpmRange && startBpm !== endBpm) {
            const lo = Math.min(startBpm, endBpm);
            const hi = Math.max(startBpm, endBpm);
            if (candMeta.bpm < lo || candMeta.bpm > hi) {
              const overshoot = candMeta.bpm < lo ? lo - candMeta.bpm : candMeta.bpm - hi;
              bpmCost += 25 + overshoot * 1.5;
            }
            const wrongDirection =
              (endBpm > startBpm && candMeta.bpm < prevBpm) ||
              (endBpm < startBpm && candMeta.bpm > prevBpm);
            if (wrongDirection) {
              bpmCost += 20 + stepJump;
            }
          }
        } else {
          bpmCost = hasRealBpmRange ? 18 : 4;
        }

        // 2. Energy interpolation cost
        const energyCost = Math.abs(candMeta.energy - targetEnergy) * 0.55;

        // 3. Camelot harmonic interpolation & step-to-step smoothness
        const harmonicTargetCost = camelotHarmonicDistance(candMeta.key, targetKey) * 3.0;
        const harmonicStepCost = camelotHarmonicDistance(prevMeta.key, candMeta.key) * 2.0;

        // 4. Genre continuity & crossfade from `from` genre -> `to` genre
        const matchesFrom = setsOverlap(candMeta.genres, fromMeta.genres);
        const matchesTo = setsOverlap(candMeta.genres, toMeta.genres);
        const matchesPrev = setsOverlap(candMeta.genres, prevMeta.genres);
        let genreBonus = 0;
        if (matchesFrom && matchesTo) {
          genreBonus = -16;
        } else if (progress < 0.5) {
          if (matchesFrom) genreBonus = -12;
          else if (matchesTo) genreBonus = -7;
        } else {
          if (matchesTo) genreBonus = -12;
          else if (matchesFrom) genreBonus = -7;
        }
        if (matchesPrev) genreBonus -= 3;

        // 5. Artist variety & Don't Recommend guard
        const aKey = candMeta.artistKey;
        const count = aKey ? (artistCounts.get(aKey) ?? 0) : 0;
        const cooldownPenalty = aKey && recentArtists.slice(-2).includes(aKey) ? 16 : 0;
        const repeatPenalty = count >= 2 ? 20 + count * 6 : count * 5;
        const endAvoidPenalty =
          step === bridgeTargetCount && aKey && aKey === toMeta.artistKey ? 12 : 0;
        const dontRecommend = getDontRecommendPenalty(cand);

        const cost =
          bpmCost +
          energyCost +
          harmonicTargetCost +
          harmonicStepCost +
          genreBonus +
          cooldownPenalty +
          repeatPenalty +
          endAvoidPenalty +
          dontRecommend;

        if (cost < bestCost) {
          bestCost = cost;
          best = cand;
        }
      }

      if (!best) break;

      usedIds.add(best.id);
      bridgeTracks.push(best);
      allTracks.push(best);

      const bestMeta = getMeta(best);
      prevTrack = best;
      prevMeta = bestMeta;
      prevBpm = bestMeta.bpm ?? targetBpm;
      if (bestMeta.artistKey) {
        artistCounts.set(bestMeta.artistKey, (artistCounts.get(bestMeta.artistKey) ?? 0) + 1);
        recentArtists.push(bestMeta.artistKey);
      }
    }

    // Silence unused-variable check if any
    void prevTrack;

    allTracks.push(to);
    if (toMeta.artistKey) {
      recentArtists.push(toMeta.artistKey);
    }

    legs.push({
      index: legIdx,
      from,
      to,
      tracks: [from, ...bridgeTracks, to],
      bridgeTracks,
      startBpm,
      endBpm,
      startEnergy: fromMeta.energy,
      endEnergy: toMeta.energy,
      startKey: fromMeta.key,
      endKey: toMeta.key,
    });
  }

  return {
    tracks: allTracks,
    legs,
    waypoints: [...waypoints],
  };
}
