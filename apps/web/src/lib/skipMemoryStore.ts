/*
 * Gamify Queue & Flow Engine — Persistent Skip & Redemption Memory Store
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

import type { Track } from "../types/music";

export const SKIP_MEMORY_STORAGE_KEY = "gamify_skip_memory_v1";
export const SKIP_MEMORY_HALF_LIFE_DAYS = 15;
export const SKIP_MEMORY_PRUNE_THRESHOLD = 0.15;
export const MAX_RECENT_REDEMPTIONS = 12;

export interface SkipMemoryEntry {
  strikes: number;
  lastSkippedAt: number;
  lastRedeemedAt?: number;
  redemptionCount?: number;
  displayLabel?: string;
}

export interface SkipRedemptionEvent {
  kind: "artist" | "track" | "vibe";
  label: string;
  reason: "completed" | "manual_play" | "replay";
  previousPenalty: number;
  newPenalty: number;
  at: number;
}

export interface SkipMemoryState {
  artists: Record<string, SkipMemoryEntry>;
  tracks: Record<string, SkipMemoryEntry>;
  genres: Record<string, SkipMemoryEntry>;
  moods: Record<string, SkipMemoryEntry>;
  energyBands: Record<string, SkipMemoryEntry>;
  recentRedemptions: SkipRedemptionEvent[];
  updatedAt: number;
}

const skipMemoryListeners = new Set<() => void>();

function notifySkipMemoryListeners(): void {
  for (const listener of skipMemoryListeners) {
    try {
      listener();
    } catch {
      // ignore subscriber errors
    }
  }
}

export function subscribeSkipMemory(listener: () => void): () => void {
  skipMemoryListeners.add(listener);
  return () => {
    skipMemoryListeners.delete(listener);
  };
}

function emptySkipMemoryState(): SkipMemoryState {
  return {
    artists: {},
    tracks: {},
    genres: {},
    moods: {},
    energyBands: {},
    recentRedemptions: [],
    updatedAt: 0,
  };
}

function sanitizeEntryMap(raw: unknown): Record<string, SkipMemoryEntry> {
  const out: Record<string, SkipMemoryEntry> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || !v || typeof v !== "object") continue;
    const rec = v as Partial<SkipMemoryEntry>;
    const strikes = typeof rec.strikes === "number" && Number.isFinite(rec.strikes) ? rec.strikes : 0;
    const lastSkippedAt =
      typeof rec.lastSkippedAt === "number" && Number.isFinite(rec.lastSkippedAt)
        ? rec.lastSkippedAt
        : 0;
    if (strikes <= 0 && !rec.lastRedeemedAt) continue;
    out[k] = {
      strikes: Math.max(0, Math.min(20, strikes)),
      lastSkippedAt,
      ...(typeof rec.lastRedeemedAt === "number" ? { lastRedeemedAt: rec.lastRedeemedAt } : {}),
      ...(typeof rec.redemptionCount === "number" ? { redemptionCount: rec.redemptionCount } : {}),
      ...(typeof rec.displayLabel === "string" && rec.displayLabel.trim()
        ? { displayLabel: rec.displayLabel.trim() }
        : {}),
    };
  }
  return out;
}

function loadFromStorage(): SkipMemoryState {
  if (typeof localStorage === "undefined") return emptySkipMemoryState();
  try {
    const raw = localStorage.getItem(SKIP_MEMORY_STORAGE_KEY);
    if (!raw) return emptySkipMemoryState();
    const parsed = JSON.parse(raw) as Partial<SkipMemoryState>;
    return {
      artists: sanitizeEntryMap(parsed.artists),
      tracks: sanitizeEntryMap(parsed.tracks),
      genres: sanitizeEntryMap(parsed.genres),
      moods: sanitizeEntryMap(parsed.moods),
      energyBands: sanitizeEntryMap(parsed.energyBands),
      recentRedemptions: Array.isArray(parsed.recentRedemptions)
        ? parsed.recentRedemptions.slice(0, MAX_RECENT_REDEMPTIONS)
        : [],
      updatedAt:
        typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : 0,
    };
  } catch {
    return emptySkipMemoryState();
  }
}

let cachedState: SkipMemoryState | null = null;

function persistState(state: SkipMemoryState): void {
  cachedState = state;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(SKIP_MEMORY_STORAGE_KEY, JSON.stringify(state));
    } catch {
      // ignore storage errors
    }
  }
  notifySkipMemoryListeners();
}

export function getSkipMemoryState(): SkipMemoryState {
  if (!cachedState) {
    cachedState = loadFromStorage();
  }
  return cachedState;
}

export function resetSkipMemoryState(): void {
  persistState(emptySkipMemoryState());
}

/**
 * 30-day gentle exponential decay with 15-day half-life:
 * 0 days → 100%, 15 days → 50%, 30 days → 25%, pruned cleanly below 0.15.
 */
export function computeDecayedStrikes(entry: SkipMemoryEntry | undefined, nowMs = Date.now()): number {
  if (!entry || entry.strikes <= 0) return 0;
  const ageMs = Math.max(0, nowMs - (entry.lastSkippedAt || nowMs));
  const ageDays = ageMs / (24 * 60 * 60 * 1000);
  const decayed = entry.strikes * Math.pow(0.5, ageDays / SKIP_MEMORY_HALF_LIFE_DAYS);
  return decayed < SKIP_MEMORY_PRUNE_THRESHOLD ? 0 : Math.round(decayed * 100) / 100;
}

export function artistPenaltyFromStrikes(effectiveStrikes: number): number {
  if (effectiveStrikes <= 0) return 0;
  if (effectiveStrikes <= 1) return -Math.round(14 * effectiveStrikes);
  if (effectiveStrikes <= 2) return -Math.round(14 + 12 * (effectiveStrikes - 1));
  if (effectiveStrikes <= 3) return -Math.round(26 + 14 * (effectiveStrikes - 2));
  return -Math.min(55, Math.round(40 + 12 * (effectiveStrikes - 3)));
}

export function trackPenaltyFromStrikes(effectiveStrikes: number): number {
  if (effectiveStrikes <= 0) return 0;
  if (effectiveStrikes <= 1) return -Math.round(20 * effectiveStrikes);
  return -Math.min(60, Math.round(20 + 25 * (effectiveStrikes - 1)));
}

export function vibePenaltyFromStrikes(effectiveStrikes: number): number {
  if (effectiveStrikes <= 0) return 0;
  return -Math.min(12, Math.round(5 * effectiveStrikes));
}

export interface PersistentSkipPenaltyBreakdown {
  total: number;
  artistPenalty: number;
  trackPenalty: number;
  vibePenalty: number;
  artistStrikes: number;
  trackStrikes: number;
}

function normalizeKey(raw?: string | number | null): string {
  if (raw === null || raw === undefined) return "";
  return String(raw).trim().toLowerCase();
}

export function computePersistentSkipPenalty(
  track: Track,
  options?: { genres?: string[]; moods?: string[]; energyBand?: string | number; nowMs?: number }
): PersistentSkipPenaltyBreakdown {
  const state = getSkipMemoryState();
  const nowMs = options?.nowMs ?? Date.now();
  const normArtist = normalizeKey(track.artist);
  const artistStrikes = normArtist ? computeDecayedStrikes(state.artists[normArtist], nowMs) : 0;
  const trackStrikes = computeDecayedStrikes(state.tracks[track.id], nowMs);

  const artistPenalty = artistPenaltyFromStrikes(artistStrikes);
  const trackPenalty = trackPenaltyFromStrikes(trackStrikes);

  let vibeRaw = 0;
  if (options?.genres) {
    for (const g of options.genres) {
      vibeRaw += vibePenaltyFromStrikes(computeDecayedStrikes(state.genres[normalizeKey(g)], nowMs));
    }
  }
  if (options?.moods) {
    for (const m of options.moods) {
      vibeRaw += vibePenaltyFromStrikes(computeDecayedStrikes(state.moods[normalizeKey(m)], nowMs));
    }
  }
  if (options?.energyBand) {
    vibeRaw += vibePenaltyFromStrikes(
      computeDecayedStrikes(state.energyBands[normalizeKey(options.energyBand)], nowMs)
    );
  }
  const vibePenalty = Math.max(-20, vibeRaw);
  const total = Math.max(-75, artistPenalty + trackPenalty + vibePenalty);

  return {
    total,
    artistPenalty,
    trackPenalty,
    vibePenalty,
    artistStrikes,
    trackStrikes,
  };
}

function bumpEntry(
  map: Record<string, SkipMemoryEntry>,
  key: string,
  nowMs: number,
  displayLabel?: string,
  amount = 1
): void {
  if (!key) return;
  const existing = map[key];
  const baseStrikes = existing ? computeDecayedStrikes(existing, nowMs) : 0;
  map[key] = {
    ...(existing ?? {}),
    strikes: Math.min(20, Math.round((baseStrikes + amount) * 100) / 100),
    lastSkippedAt: nowMs,
    ...(displayLabel ? { displayLabel } : {}),
  };
}

export function recordPersistentSkip(
  track: Track,
  meta?: {
    genres?: string[];
    moods?: string[];
    energyBand?: string | number;
    nowMs?: number;
    artistWeight?: number;
    trackWeight?: number;
    vibeWeight?: number;
  }
): void {
  const nowMs = meta?.nowMs ?? Date.now();
  const artistWeight =
    typeof meta?.artistWeight === "number" && Number.isFinite(meta.artistWeight)
      ? Math.max(0, meta.artistWeight)
      : 1;
  const trackWeight =
    typeof meta?.trackWeight === "number" && Number.isFinite(meta.trackWeight)
      ? Math.max(0, meta.trackWeight)
      : 1;
  const vibeWeight =
    typeof meta?.vibeWeight === "number" && Number.isFinite(meta.vibeWeight)
      ? Math.max(0, meta.vibeWeight)
      : 0.75;

  const cur = getSkipMemoryState();
  const next: SkipMemoryState = {
    artists: { ...cur.artists },
    tracks: { ...cur.tracks },
    genres: { ...cur.genres },
    moods: { ...cur.moods },
    energyBands: { ...cur.energyBands },
    recentRedemptions: [...cur.recentRedemptions],
    updatedAt: nowMs,
  };

  const normArtist = normalizeKey(track.artist);
  if (normArtist && artistWeight > 0) {
    bumpEntry(next.artists, normArtist, nowMs, track.artist, artistWeight);
  }
  if (track.id && trackWeight > 0) {
    bumpEntry(next.tracks, track.id, nowMs, `${track.title} — ${track.artist}`, trackWeight);
  }
  if (meta?.genres && vibeWeight > 0) {
    for (const g of meta.genres) {
      bumpEntry(next.genres, normalizeKey(g), nowMs, g, vibeWeight);
    }
  }
  if (meta?.moods && vibeWeight > 0) {
    for (const m of meta.moods) {
      bumpEntry(next.moods, normalizeKey(m), nowMs, m, vibeWeight);
    }
  }
  if (meta?.energyBand !== undefined && vibeWeight > 0) {
    bumpEntry(
      next.energyBands,
      normalizeKey(meta.energyBand),
      nowMs,
      String(meta.energyBand),
      vibeWeight
    );
  }

  persistState(next);
}

/**
 * Gradual Forgiveness / Redemption:
 * - `"completed"` (>= 80% listen): halves active strikes (`Math.max(0, eff * 0.5 - 0.5)`) on track, artist & matching vibes.
 * - `"manual_play"` / `"replay"`: immediately clears track & artist strikes to 0 (and halves matching vibes).
 */
export function recordSkipMemoryRedemption(
  track: Track,
  reason: "completed" | "manual_play" | "replay",
  meta?: { genres?: string[]; moods?: string[]; energyBand?: string | number; nowMs?: number }
): boolean {
  const nowMs = meta?.nowMs ?? Date.now();
  const cur = getSkipMemoryState();
  const normArtist = normalizeKey(track.artist);
  const fullPardon = reason === "manual_play" || reason === "replay";

  const prevArtistStrikes = normArtist ? computeDecayedStrikes(cur.artists[normArtist], nowMs) : 0;
  const prevTrackStrikes = computeDecayedStrikes(cur.tracks[track.id], nowMs);

  let changed = false;
  const next: SkipMemoryState = {
    artists: { ...cur.artists },
    tracks: { ...cur.tracks },
    genres: { ...cur.genres },
    moods: { ...cur.moods },
    energyBands: { ...cur.energyBands },
    recentRedemptions: [...cur.recentRedemptions],
    updatedAt: nowMs,
  };

  if (normArtist && prevArtistStrikes > 0) {
    const prevPen = artistPenaltyFromStrikes(prevArtistStrikes);
    const nextStrikes = fullPardon ? 0 : Math.max(0, Math.round((prevArtistStrikes * 0.5 - 0.5) * 100) / 100);
    const nextPen = artistPenaltyFromStrikes(nextStrikes);
    const existing = next.artists[normArtist];
    next.artists[normArtist] = {
      ...(existing ?? { strikes: 0, lastSkippedAt: nowMs }),
      strikes: nextStrikes,
      lastSkippedAt: nextStrikes > 0 ? nowMs : existing?.lastSkippedAt ?? nowMs,
      lastRedeemedAt: nowMs,
      redemptionCount: (existing?.redemptionCount ?? 0) + 1,
      displayLabel: track.artist || existing?.displayLabel,
    };
    next.recentRedemptions = [
      {
        kind: "artist" as const,
        label: track.artist || normArtist,
        reason,
        previousPenalty: prevPen,
        newPenalty: nextPen,
        at: nowMs,
      },
      ...next.recentRedemptions,
    ].slice(0, MAX_RECENT_REDEMPTIONS);
    changed = true;
  }

  if (track.id && prevTrackStrikes > 0) {
    const prevPen = trackPenaltyFromStrikes(prevTrackStrikes);
    const nextStrikes = fullPardon ? 0 : Math.max(0, Math.round((prevTrackStrikes * 0.5 - 0.5) * 100) / 100);
    const nextPen = trackPenaltyFromStrikes(nextStrikes);
    const existing = next.tracks[track.id];
    next.tracks[track.id] = {
      ...(existing ?? { strikes: 0, lastSkippedAt: nowMs }),
      strikes: nextStrikes,
      lastSkippedAt: nextStrikes > 0 ? nowMs : existing?.lastSkippedAt ?? nowMs,
      lastRedeemedAt: nowMs,
      redemptionCount: (existing?.redemptionCount ?? 0) + 1,
      displayLabel: `${track.title} — ${track.artist}`,
    };
    next.recentRedemptions = [
      {
        kind: "track" as const,
        label: track.title,
        reason,
        previousPenalty: prevPen,
        newPenalty: nextPen,
        at: nowMs,
      },
      ...next.recentRedemptions,
    ].slice(0, MAX_RECENT_REDEMPTIONS);
    changed = true;
  }

  const softenMap = (map: Record<string, SkipMemoryEntry>, keys?: Array<string | number>) => {
    if (!keys) return;
    for (const rawKey of keys) {
      const k = normalizeKey(rawKey);
      const eff = computeDecayedStrikes(map[k], nowMs);
      if (eff <= 0) continue;
      const nextStrikes = Math.max(0, Math.round((eff * 0.5 - 0.25) * 100) / 100);
      map[k] = {
        ...map[k],
        strikes: nextStrikes,
        lastRedeemedAt: nowMs,
        redemptionCount: (map[k].redemptionCount ?? 0) + 1,
      };
      changed = true;
    }
  };

  softenMap(next.genres, meta?.genres);
  softenMap(next.moods, meta?.moods);
  if (meta?.energyBand !== undefined) softenMap(next.energyBands, [meta.energyBand]);

  if (changed) {
    persistState(next);
  }
  return changed;
}

function mergeEntryMaps(
  local: Record<string, SkipMemoryEntry>,
  remote: Record<string, SkipMemoryEntry>
): Record<string, SkipMemoryEntry> {
  const keys = new Set([...Object.keys(local), ...Object.keys(remote)]);
  const merged: Record<string, SkipMemoryEntry> = {};
  for (const k of keys) {
    const l = local[k];
    const r = remote[k];
    if (!l) {
      merged[k] = r;
      continue;
    }
    if (!r) {
      merged[k] = l;
      continue;
    }
    const lTs = Math.max(l.lastSkippedAt || 0, l.lastRedeemedAt || 0);
    const rTs = Math.max(r.lastSkippedAt || 0, r.lastRedeemedAt || 0);
    merged[k] = rTs > lTs ? r : l;
  }
  return merged;
}

export function mergeSkipMemoryStates(
  local: SkipMemoryState,
  remote: Partial<SkipMemoryState>
): SkipMemoryState {
  const mergedRedemptions = [
    ...(Array.isArray(local.recentRedemptions) ? local.recentRedemptions : []),
    ...(Array.isArray(remote.recentRedemptions) ? remote.recentRedemptions : []),
  ]
    .sort((a, b) => b.at - a.at)
    .filter(
      (ev, idx, arr) =>
        arr.findIndex((o) => o.kind === ev.kind && o.label === ev.label && o.at === ev.at) === idx
    )
    .slice(0, MAX_RECENT_REDEMPTIONS);

  return {
    artists: mergeEntryMaps(local.artists, sanitizeEntryMap(remote.artists)),
    tracks: mergeEntryMaps(local.tracks, sanitizeEntryMap(remote.tracks)),
    genres: mergeEntryMaps(local.genres, sanitizeEntryMap(remote.genres)),
    moods: mergeEntryMaps(local.moods, sanitizeEntryMap(remote.moods)),
    energyBands: mergeEntryMaps(local.energyBands, sanitizeEntryMap(remote.energyBands)),
    recentRedemptions: mergedRedemptions,
    updatedAt: Math.max(local.updatedAt || 0, remote.updatedAt || 0),
  };
}

export function applyRemoteSkipMemory(remote: Partial<SkipMemoryState>): SkipMemoryState {
  const merged = mergeSkipMemoryStates(getSkipMemoryState(), remote);
  persistState(merged);
  return merged;
}

export interface SkipMemoryDiagnosticsSummary {
  penalizedArtists: Array<{
    key: string;
    label: string;
    strikes: number;
    penalty: number;
    ageDays: number;
  }>;
  penalizedTracks: Array<{
    key: string;
    label: string;
    strikes: number;
    penalty: number;
    ageDays: number;
  }>;
  recentRedemptions: SkipRedemptionEvent[];
}

export function getSkipMemoryDiagnostics(nowMs = Date.now()): SkipMemoryDiagnosticsSummary {
  const state = getSkipMemoryState();
  const penalizedArtists = Object.entries(state.artists)
    .map(([key, entry]) => {
      const strikes = computeDecayedStrikes(entry, nowMs);
      return {
        key,
        label: entry.displayLabel || key,
        strikes,
        penalty: artistPenaltyFromStrikes(strikes),
        ageDays: Math.max(0, Math.round(((nowMs - entry.lastSkippedAt) / 86_400_000) * 10) / 10),
      };
    })
    .filter((x) => x.strikes > 0)
    .sort((a, b) => a.penalty - b.penalty || b.strikes - a.strikes)
    .slice(0, 10);

  const penalizedTracks = Object.entries(state.tracks)
    .map(([key, entry]) => {
      const strikes = computeDecayedStrikes(entry, nowMs);
      return {
        key,
        label: entry.displayLabel || key,
        strikes,
        penalty: trackPenaltyFromStrikes(strikes),
        ageDays: Math.max(0, Math.round(((nowMs - entry.lastSkippedAt) / 86_400_000) * 10) / 10),
      };
    })
    .filter((x) => x.strikes > 0)
    .sort((a, b) => a.penalty - b.penalty || b.strikes - a.strikes)
    .slice(0, 8);

  return {
    penalizedArtists,
    penalizedTracks,
    recentRedemptions: state.recentRedemptions.slice(0, MAX_RECENT_REDEMPTIONS),
  };
}
