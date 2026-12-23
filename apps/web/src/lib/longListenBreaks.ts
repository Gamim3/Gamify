import type { Track } from "../types/music";

export const LONG_LISTEN_MIN_DURATION_SEC = 1200; // 20 minutes
export const LONG_LISTEN_STORAGE_KEY = "gamify_long_listen_skip_enabled_v1";

const trackBreaksCache = new Map<string, number[]>();

export function loadLongListenSkipEnabled(): boolean {
  if (typeof localStorage === "undefined") return true;
  try {
    const raw = localStorage.getItem(LONG_LISTEN_STORAGE_KEY);
    if (raw === null) return true;
    return raw !== "0" && raw !== "false";
  } catch {
    return true;
  }
}

export function saveLongListenSkipEnabled(enabled: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(LONG_LISTEN_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}

/**
 * Generates evenly spaced fallback chapter timestamps (default ~4 min)
 * for continuous mixes or offline playback when Companion break analysis is unavailable.
 */
export function computeFallbackIntervalBreaks(
  durationSecs: number,
  intervalSec = 240
): number[] {
  if (
    !Number.isFinite(durationSecs) ||
    durationSecs <= 0 ||
    !Number.isFinite(intervalSec) ||
    intervalSec <= 0
  ) {
    return [];
  }
  const tailGuard = Math.min(30, intervalSec * 0.25);
  const maxBreak = durationSecs - tailGuard;
  const out: number[] = [];
  for (let t = intervalSec; t < maxBreak; t += intervalSec) {
    out.push(Math.round(t * 100) / 100);
  }
  return out;
}

function normalizeBreaks(raw: unknown, durationSecs: number): number[] {
  if (!Array.isArray(raw)) return [];
  const valid = raw
    .map((v) => Number(v))
    .filter(
      (n) =>
        Number.isFinite(n) &&
        n > 1 &&
        (durationSecs <= 0 || n < durationSecs - 1)
    )
    .sort((a, b) => a - b);

  const deduped: number[] = [];
  for (const ts of valid) {
    if (deduped.length === 0 || ts - deduped[deduped.length - 1] >= 1.0) {
      deduped.push(Math.round(ts * 100) / 100);
    }
  }
  return deduped;
}

export function getCachedTrackBreaks(trackId: string): number[] | null {
  return trackBreaksCache.get(trackId) ?? null;
}

export function clearTrackBreaksCache(): void {
  trackBreaksCache.clear();
}

/**
 * Fetches silence/chapter break timestamps from Companion (`POST /api/v1/library/track-breaks`),
 * caching results in memory per `track.id` and falling back to evenly spaced interval breaks
 * when offline, Companion is unavailable, or `breaksSec` is empty.
 */
export async function fetchTrackBreaks(
  companionBase: string,
  headers: Record<string, string>,
  track: Track,
  durationOverrideSec?: number
): Promise<number[]> {
  const effectiveDuration = Math.max(track.durationSecs || 0, durationOverrideSec || 0);
  const embedded = normalizeBreaks(track.breaksSec, effectiveDuration);
  if (embedded.length > 0) {
    trackBreaksCache.set(track.id, embedded);
    return embedded;
  }

  const cached = trackBreaksCache.get(track.id);
  if (cached && cached.length > 0) {
    return cached;
  }

  const fallback = computeFallbackIntervalBreaks(effectiveDuration);
  const base = (companionBase || "").trim().replace(/\/+$/, "");

  // Local-only tracks live on the client disk (not Companion's server music_dir)
  if (!track.path || track.source === "local_private") {
    if (fallback.length > 0) trackBreaksCache.set(track.id, fallback);
    return fallback;
  }

  try {
    const res = await fetch(`${base}/api/v1/library/track-breaks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify({ path: track.path }),
    });
    if (!res.ok) {
      if (fallback.length > 0) trackBreaksCache.set(track.id, fallback);
      return fallback;
    }
    const data = (await res.json()) as { breaksSec?: unknown; breaks?: unknown };
    const parsed = normalizeBreaks(data.breaksSec ?? data.breaks, effectiveDuration);
    const resolved = parsed.length > 0 ? parsed : fallback;
    if (resolved.length > 0) trackBreaksCache.set(track.id, resolved);
    return resolved;
  } catch {
    if (fallback.length > 0) trackBreaksCache.set(track.id, fallback);
    return fallback;
  }
}

/**
 * Returns the first break strictly after `currentTimeSec + 3.0`, or `null` if past all breaks.
 */
export function findNextBreakSec(
  breaksSec: readonly number[],
  currentTimeSec: number
): number | null {
  if (!Array.isArray(breaksSec) || breaksSec.length === 0 || !Number.isFinite(currentTimeSec)) {
    return null;
  }
  const threshold = currentTimeSec + 3.0;
  let best: number | null = null;
  for (const ts of breaksSec) {
    if (Number.isFinite(ts) && ts > threshold && (best === null || ts < best)) {
      best = ts;
    }
  }
  return best;
}

/**
 * Returns the latest break strictly before `currentTimeSec - 5.0`, or `null` if none exists.
 */
export function findPrevBreakSec(
  breaksSec: readonly number[],
  currentTimeSec: number
): number | null {
  if (!Array.isArray(breaksSec) || breaksSec.length === 0 || !Number.isFinite(currentTimeSec)) {
    return null;
  }
  const threshold = currentTimeSec - 5.0;
  let best: number | null = null;
  for (const ts of breaksSec) {
    if (Number.isFinite(ts) && ts < threshold && (best === null || ts > best)) {
      best = ts;
    }
  }
  return best;
}

export function formatBreakTimestamp(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}
