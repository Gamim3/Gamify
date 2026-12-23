import { IS_GAMIFY_LITE } from "./appFlavor";
import { companionAuthHeaders } from "../store/clientContext";
import type {
  GamifaiStatus,
  GamifaiTrackProfile,
  MyxerTrackAnalysis,
  ServerConfig,
  Track,
} from "../types/music";

export const GAMIFY_MIX_PLUS_STORAGE_KEY = "gamify_mix_plus_enabled_v1";

const GAMIFAI_DB_NAME = "emify_gamifai_profiles_v1";
const GAMIFAI_DB_VERSION = 1;
const GAMIFAI_STORE_NAME = "profiles";
const GAMIFAI_BATCH_CHUNK_SIZE = 500;

export const MIX_PLUS_SCORE_MIN = -10;
export const MIX_PLUS_SCORE_MAX = 12;

export interface MixPlusBoundaryScore {
  delta: number;
  vocalDelta: number;
  energyDelta: number;
  shapeDelta: number;
  runwayDelta: number;
}

export interface PrefetchGamifaiOptions {
  enqueueMissing?: boolean;
  forceRefresh?: boolean;
}

export interface PrefetchGamifaiResult {
  fetched: number;
  missingCount: number;
}

const memoryCache = new Map<string, GamifaiTrackProfile>();
let idbHydrated = false;
let idbHydratePromise: Promise<number> | null = null;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

/**
 * Returns whether Gamify Mix+ is enabled in localStorage.
 * Default is `false` and always forced `false` on Gamify Lite.
 */
export function isGamifyMixPlusEnabled(): boolean {
  if (IS_GAMIFY_LITE) return false;
  if (typeof localStorage === "undefined") return false;
  try {
    const raw = localStorage.getItem(GAMIFY_MIX_PLUS_STORAGE_KEY);
    return raw === "1" || raw === "true";
  } catch {
    return false;
  }
}

/**
 * Persists the Gamify Mix+ preference to localStorage (forced `false` on Gamify Lite).
 * Returns the resolved boolean value.
 */
export function setGamifyMixPlusEnabledStorage(enabled: boolean): boolean {
  const resolved = IS_GAMIFY_LITE ? false : Boolean(enabled);
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(GAMIFY_MIX_PLUS_STORAGE_KEY, resolved ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }
  return resolved;
}

function openGamifaiDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(GAMIFAI_DB_NAME, GAMIFAI_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(GAMIFAI_STORE_NAME)) {
        db.createObjectStore(GAMIFAI_STORE_NAME, { keyPath: "trackId" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function isValidGamifaiProfile(value: unknown): value is GamifaiTrackProfile {
  if (!value || typeof value !== "object") return false;
  const p = value as Partial<GamifaiTrackProfile>;
  return (
    typeof p.trackId === "string" &&
    p.trackId.length > 0 &&
    typeof p.durationSec === "number" &&
    Number.isFinite(p.durationSec) &&
    typeof p.bpm === "number" &&
    Number.isFinite(p.bpm)
  );
}

/**
 * Hydrates the fast synchronous in-memory Map from IndexedDB (`emify_gamifai_profiles_v1`).
 * Safe no-op in jsdom/SSR when `indexedDB` is unavailable.
 */
export async function hydrateGamifaiCacheFromIdb(): Promise<number> {
  if (idbHydrated) return memoryCache.size;
  if (idbHydratePromise) return idbHydratePromise;

  if (typeof indexedDB === "undefined") {
    idbHydrated = true;
    return memoryCache.size;
  }

  idbHydratePromise = (async () => {
    let loaded = 0;
    try {
      const db = await openGamifaiDb();
      const records = await new Promise<GamifaiTrackProfile[]>((resolve, reject) => {
        const tx = db.transaction(GAMIFAI_STORE_NAME, "readonly");
        const req = tx.objectStore(GAMIFAI_STORE_NAME).getAll();
        req.onsuccess = () => {
          db.close();
          resolve(Array.isArray(req.result) ? (req.result as GamifaiTrackProfile[]) : []);
        };
        req.onerror = () => {
          db.close();
          reject(req.error);
        };
      });
      for (const rec of records) {
        if (!isValidGamifaiProfile(rec)) continue;
        const existing = memoryCache.get(rec.trackId);
        if (!existing || (rec.analyzedAt ?? 0) >= (existing.analyzedAt ?? 0)) {
          memoryCache.set(rec.trackId, rec);
        }
        loaded += 1;
      }
    } catch {
      // non-fatal IDB error
    } finally {
      idbHydrated = true;
      idbHydratePromise = null;
    }
    return loaded;
  })();

  return idbHydratePromise;
}

/**
 * Fast synchronous O(1) lookup for a cached GamifAI track profile.
 */
export function getCachedGamifaiProfile(trackId: string): GamifaiTrackProfile | null {
  if (!trackId) return null;
  return memoryCache.get(trackId) ?? null;
}

/**
 * Synchronous count of currently cached GamifAI profiles in memory.
 */
export function getCachedGamifaiProfileCount(): number {
  return memoryCache.size;
}

/**
 * Saves GamifAI profiles into the in-memory Map immediately and mirrors them to IndexedDB.
 */
export async function saveGamifaiProfiles(profiles: GamifaiTrackProfile[]): Promise<void> {
  const valid = profiles.filter(isValidGamifaiProfile);
  if (valid.length === 0) return;

  for (const profile of valid) {
    memoryCache.set(profile.trackId, profile);
  }

  if (typeof indexedDB === "undefined") return;

  try {
    const db = await openGamifaiDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(GAMIFAI_STORE_NAME, "readwrite");
      const store = tx.objectStore(GAMIFAI_STORE_NAME);
      for (const profile of valid) {
        store.put(profile);
      }
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {
    // non-fatal IDB error
  }
}

/**
 * Resets in-memory cache state for unit tests.
 */
export function resetGamifaiCacheForTest(): void {
  memoryCache.clear();
  idbHydrated = false;
  idbHydratePromise = null;
}

function resolveCompanionBase(serverConfig: ServerConfig): string {
  if (!serverConfig || serverConfig.demoMode || serverConfig.localOnlyMode) return "";
  const raw = (serverConfig.companionUrl ?? "").trim().replace(/\/+$/, "");
  if (raw) {
    if (raw === "same-origin") {
      return typeof window !== "undefined" ? window.location.origin : "";
    }
    return raw;
  }
  const nav = (serverConfig.navidromeUrl ?? "").trim().replace(/\/+$/, "");
  if (nav && typeof window !== "undefined" && nav === window.location.origin) {
    return window.location.origin;
  }
  return "";
}

/**
 * Batch-fetches GamifAI profiles from the Companion server in chunks of 500
 * (`POST /api/v1/gamifai/profiles`) and stores them in memory + IndexedDB.
 */
export async function prefetchGamifaiProfiles(
  serverConfig: ServerConfig,
  tracks: Array<Track | string>,
  options: PrefetchGamifaiOptions = {}
): Promise<PrefetchGamifaiResult> {
  if (IS_GAMIFY_LITE || typeof fetch === "undefined") {
    return { fetched: 0, missingCount: 0 };
  }
  const base = resolveCompanionBase(serverConfig);
  if (!base) {
    return { fetched: 0, missingCount: 0 };
  }

  const enqueueMissing = options.enqueueMissing ?? true;
  const forceRefresh = options.forceRefresh ?? false;

  interface GamifaiTrackHintPayload {
    id: string;
    path?: string;
    bpm?: number;
    durationSecs?: number;
  }

  const uniqueIds: string[] = [];
  const hintsById = new Map<string, GamifaiTrackHintPayload>();
  const seen = new Set<string>();
  for (const item of tracks) {
    let id = "";
    let hint: GamifaiTrackHintPayload | null = null;
    if (typeof item === "string") {
      id = item.trim();
    } else if (item && typeof item.id === "string") {
      if (item.source === "local_private") continue;
      id = item.id.trim();
      if (id) {
        const path = typeof item.path === "string" && item.path.trim() ? item.path.trim() : undefined;
        const bpm =
          typeof item.bpm === "number" && Number.isFinite(item.bpm) && item.bpm > 0
            ? item.bpm
            : undefined;
        const durationSecs =
          typeof item.durationSecs === "number" &&
          Number.isFinite(item.durationSecs) &&
          item.durationSecs > 0
            ? item.durationSecs
            : undefined;
        if (path !== undefined || bpm !== undefined || durationSecs !== undefined) {
          hint = {
            id,
            ...(path !== undefined ? { path } : {}),
            ...(bpm !== undefined ? { bpm } : {}),
            ...(durationSecs !== undefined ? { durationSecs } : {}),
          };
        }
      }
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (!forceRefresh && memoryCache.has(id)) continue;
    uniqueIds.push(id);
    if (hint) {
      hintsById.set(id, hint);
    }
  }

  if (uniqueIds.length === 0) {
    return { fetched: 0, missingCount: 0 };
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...companionAuthHeaders(serverConfig),
  };

  let fetched = 0;
  let missingCount = 0;

  for (let i = 0; i < uniqueIds.length; i += GAMIFAI_BATCH_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + GAMIFAI_BATCH_CHUNK_SIZE);
    const chunkHints: GamifaiTrackHintPayload[] = [];
    for (const id of chunk) {
      const hint = hintsById.get(id);
      if (hint) chunkHints.push(hint);
    }
    try {
      const resp = await fetch(`${base}/api/v1/gamifai/profiles`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          trackIds: chunk,
          ...(chunkHints.length > 0 ? { tracks: chunkHints } : {}),
          enqueueMissing,
        }),
      });
      if (!resp.ok) continue;
      const payload = (await resp.json()) as {
        profiles?: Record<string, GamifaiTrackProfile>;
        missingCount?: number;
      };
      if (payload.profiles && typeof payload.profiles === "object") {
        const list = Object.values(payload.profiles).filter(isValidGamifaiProfile);
        if (list.length > 0) {
          await saveGamifaiProfiles(list);
          fetched += list.length;
        }
      }
      if (typeof payload.missingCount === "number" && Number.isFinite(payload.missingCount)) {
        missingCount += payload.missingCount;
      }
    } catch {
      // Companion offline or transient error — keep using cached profiles
      break;
    }
  }

  return { fetched, missingCount };
}

/**
 * Fetches GamifAI indexing status from the Companion server (`GET /api/v1/gamifai/status`).
 * Returns `null` when Companion is unavailable or offline.
 */
export async function fetchGamifaiStatus(
  serverConfig: ServerConfig
): Promise<GamifaiStatus | null> {
  if (IS_GAMIFY_LITE || typeof fetch === "undefined") return null;
  const base = resolveCompanionBase(serverConfig);
  if (!base) return null;

  try {
    const resp = await fetch(`${base}/api/v1/gamifai/status`, {
      method: "GET",
      headers: companionAuthHeaders(serverConfig),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as Partial<GamifaiStatus>;
    if (typeof data.analyzedCount !== "number" || !Number.isFinite(data.analyzedCount)) {
      return null;
    }
    return {
      analyzedCount: Math.max(0, Math.floor(data.analyzedCount)),
      queuedCount:
        typeof data.queuedCount === "number" && Number.isFinite(data.queuedCount)
          ? Math.max(0, Math.floor(data.queuedCount))
          : 0,
      scanning: Boolean(data.scanning),
      sidecarEnabled: Boolean(data.sidecarEnabled),
    };
  } catch {
    return null;
  }
}

function hasTightTempoMatch(bpmA: number, bpmB: number): boolean {
  if (!Number.isFinite(bpmA) || !Number.isFinite(bpmB) || bpmA <= 0 || bpmB <= 0) {
    return false;
  }
  const ratios = [bpmA / bpmB, (bpmA * 2) / bpmB, bpmA / (bpmB * 2)];
  return ratios.some((r) => Math.abs(r - 1) <= 0.04);
}

/**
 * Pure bounded boundary compatibility scorer for Gamify Flow + Mix+.
 * Strictly clamped to `[-10, +12]` and returns all zeros when either profile is missing.
 */
export function scoreMixPlusBoundaryCompatibility(
  prevProfile: GamifaiTrackProfile | null | undefined,
  candProfile: GamifaiTrackProfile | null | undefined,
  options?: { myxerActive?: boolean }
): MixPlusBoundaryScore {
  if (!prevProfile || !candProfile) {
    return {
      delta: 0,
      vocalDelta: 0,
      energyDelta: 0,
      shapeDelta: 0,
      runwayDelta: 0,
    };
  }

  // 1. Vocal-Overlap Guard (-8 to +4)
  let vocalDelta = 0;
  const prevTailVocalGap =
    prevProfile.lastVocalSec != null && Number.isFinite(prevProfile.lastVocalSec)
      ? Math.max(0, prevProfile.durationSec - prevProfile.lastVocalSec)
      : null;
  const candIntroVocalGap =
    candProfile.firstVocalSec != null && Number.isFinite(candProfile.firstVocalSec)
      ? Math.max(0, candProfile.firstVocalSec)
      : null;

  if (prevTailVocalGap !== null && candIntroVocalGap !== null) {
    if (prevTailVocalGap < 1.5 && candIntroVocalGap < 1.2) {
      vocalDelta = -8;
    } else if (prevTailVocalGap < 3.0 && candIntroVocalGap < 2.5) {
      vocalDelta = -6;
    } else if (
      (prevTailVocalGap < 2.5 && candIntroVocalGap < 4.5) ||
      (candIntroVocalGap < 2.0 && prevTailVocalGap < 5.0)
    ) {
      vocalDelta = -2.5;
    } else if (prevTailVocalGap >= 6.0 && candIntroVocalGap >= 5.0) {
      vocalDelta = 4;
    } else if (prevTailVocalGap >= 4.0 && candIntroVocalGap >= 3.5) {
      vocalDelta = 2.5;
    } else if (prevTailVocalGap + candIntroVocalGap >= 8.0) {
      vocalDelta = 1.5;
    }
  } else if (prevTailVocalGap === null && candIntroVocalGap === null) {
    vocalDelta = 2.5;
  } else if (prevTailVocalGap === null) {
    vocalDelta = candIntroVocalGap! >= 3.5 ? 3 : 1.5;
  } else {
    vocalDelta = prevTailVocalGap >= 4.0 ? 3 : 1.5;
  }
  vocalDelta = clamp(round2(vocalDelta), -8, 4);

  // 2. Outro -> Intro Energy & Brightness Continuity (-4 to +5)
  let energyDelta = 0;
  const energyGap = Math.abs((prevProfile.outroEnergy ?? 50) - (candProfile.introEnergy ?? 50));
  if (energyGap <= 10) {
    energyDelta += 3.5;
  } else if (energyGap <= 20) {
    energyDelta += 2.0;
  } else if (energyGap <= 32) {
    energyDelta += 0.5;
  } else if (energyGap >= 55) {
    energyDelta -= 3.0;
  } else if (energyGap >= 42) {
    energyDelta -= 1.5;
  }

  const brightnessGap = Math.abs(
    (prevProfile.outroBrightness ?? 0.5) - (candProfile.introBrightness ?? 0.5)
  );
  if (brightnessGap <= 0.15) {
    energyDelta += 1.5;
  } else if (brightnessGap <= 0.3) {
    energyDelta += 0.5;
  } else if (brightnessGap >= 0.6) {
    energyDelta -= 1.0;
  }
  energyDelta = clamp(round2(energyDelta), -4, 5);

  // 3. Cold-Open / Abrupt-Cut Guard (-4 to +3)
  let shapeDelta = 0;
  const tightTempo = hasTightTempoMatch(prevProfile.bpm, candProfile.bpm);
  if (prevProfile.abruptEnding && candProfile.coldOpen) {
    shapeDelta = tightTempo ? -1 : -4;
  } else if (prevProfile.abruptEnding && !candProfile.coldOpen) {
    const hasGradualSwell =
      candProfile.introOnsetSec >= 0.5 || candProfile.introPhraseEndSec >= 4.0;
    shapeDelta = hasGradualSwell ? 2.5 : 0.5;
  } else if (!prevProfile.abruptEnding && candProfile.coldOpen) {
    const tailDecayLen = Math.max(0, prevProfile.durationSec - prevProfile.outroDecaySec);
    const hasCleanDecay = tailDecayLen >= 2.0 || prevProfile.outroEnergy <= 35;
    shapeDelta = hasCleanDecay ? 2.0 : 0;
  } else {
    shapeDelta = 1.0;
  }
  shapeDelta = clamp(round2(shapeDelta), -4, 3);

  // 4. Phrase Runway Bonus (0 to +3 when Myxer is active)
  let runwayDelta = 0;
  if (options?.myxerActive) {
    const confidentGrid =
      prevProfile.beatConfidence >= 0.55 && candProfile.beatConfidence >= 0.55;
    if (confidentGrid) {
      const prev4Bars = prevProfile.bpm > 0 ? (60 / prevProfile.bpm) * 16 : 8;
      const cand4Bars = candProfile.bpm > 0 ? (60 / candProfile.bpm) * 16 : 8;
      const prevRunway = Math.max(0, prevProfile.durationSec - prevProfile.outroPhraseStartSec);
      const candRunway = Math.max(0, candProfile.introPhraseEndSec - candProfile.introOnsetSec);
      if (prevRunway >= prev4Bars && candRunway >= cand4Bars) {
        runwayDelta = 3;
      } else if (prevRunway >= prev4Bars * 0.5 && candRunway >= cand4Bars * 0.5) {
        runwayDelta = 1.5;
      }
    }
  }
  runwayDelta = clamp(round2(runwayDelta), 0, 3);

  const delta = clamp(
    round2(vocalDelta + energyDelta + shapeDelta + runwayDelta),
    MIX_PLUS_SCORE_MIN,
    MIX_PLUS_SCORE_MAX
  );

  return {
    delta,
    vocalDelta,
    energyDelta,
    shapeDelta,
    runwayDelta,
  };
}

/**
 * Pure converter from a server `GamifaiTrackProfile` to `MyxerTrackAnalysis`.
 */
export function gamifaiProfileToMyxerAnalysis(
  profile: GamifaiTrackProfile
): MyxerTrackAnalysis {
  return {
    trackId: profile.trackId,
    durationSec: profile.durationSec,
    bpm: profile.bpm,
    bpmSource: profile.bpmSource,
    beatConfidence: profile.beatConfidence,
    beatGridOffsetSec: profile.beatGridOffsetSec,
    introOnsetSec: profile.introOnsetSec,
    introPhraseEndSec: profile.introPhraseEndSec,
    outroPhraseStartSec: profile.outroPhraseStartSec,
    outroRampDownSec:
      typeof profile.outroRampDownSec === "number" && Number.isFinite(profile.outroRampDownSec)
        ? profile.outroRampDownSec
        : null,
    outroDecaySec: profile.outroDecaySec,
    firstVocalSec: profile.firstVocalSec,
    lastVocalSec: profile.lastVocalSec,
    introEnergy: profile.introEnergy,
    bodyEnergy: profile.bodyEnergy,
    outroEnergy: profile.outroEnergy,
    introBrightness: profile.introBrightness,
    outroBrightness: profile.outroBrightness,
    coldOpen: profile.coldOpen,
    abruptEnding: profile.abruptEnding,
    source: "gamifai",
    analyzedAt: profile.analyzedAt,
  };
}
