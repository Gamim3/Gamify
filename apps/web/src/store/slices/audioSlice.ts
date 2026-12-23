import { IS_GAMIFY_LITE } from "../../lib/appFlavor";
import { DEFAULT_PARAMETRIC_BANDS, type ParametricBand } from "../../lib/parametricEq";
import type { EqSettings } from "../../types/music";

export const OUTPUT_DSP_PROFILES_STORAGE_KEY = "emify_output_dsp_profiles_v1";
export const OUTPUT_DSP_BASELINE_STORAGE_KEY = "emify_output_dsp_baseline_v1";
export const OUTPUT_DSP_ACTIVE_BOUND_KEY = "emify_output_dsp_active_bound_v1";

export type OutputKind = "sink" | "dac" | "cast";

export interface OutputDspProfile {
  outputKey: string;
  outputLabel: string;
  eqEnabled: boolean;
  mode: "graphic" | "parametric";
  preset: string;
  bands: number[];
  parametricBands: ParametricBand[];
  preampDb: number;
  crossfeedLevel: number;
  autoeqPresetName: string | null;
  updatedAt: number;
}

export interface ActiveOutputDescriptor {
  key: string;
  label: string;
  kind: OutputKind;
}

const listeners = new Set<() => void>();
let snapshotVersion = 0;
let isAutoSwitchingOutputDsp = false;

function emitChange(): void {
  snapshotVersion += 1;
  listeners.forEach((cb) => {
    try {
      cb();
    } catch {
      // ignore listener errors
    }
  });
}

export function subscribeOutputDspProfiles(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getOutputDspProfilesVersion(): number {
  return snapshotVersion;
}

/**
 * Normalizes an output device identifier into a stable storage key:
 * `sink:<sinkId>`, `dac:<deviceName>`, or `cast:<targetId>`.
 */
export function normalizeOutputProfileKey(
  kind: OutputKind,
  rawId: string | null | undefined
): string {
  const cleaned = (rawId ?? "").trim();
  if (!cleaned) {
    return `${kind}:default`;
  }
  const normalized = cleaned
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_.:-]/g, "");
  return `${kind}:${normalized || "default"}`;
}

/**
 * Resolves the currently active audio output (Cast target > Native DAC > Web Audio sinkId).
 */
export function resolveActiveOutputDescriptor(params: {
  sinkId?: string | null;
  sinkLabel?: string | null;
  nativeOutputDeviceName?: string | null;
  activeCastTargetId?: string | null;
  activeCastTargetName?: string | null;
}): ActiveOutputDescriptor {
  if (params.activeCastTargetId) {
    return {
      kind: "cast",
      key: normalizeOutputProfileKey("cast", params.activeCastTargetId),
      label: params.activeCastTargetName?.trim() || params.activeCastTargetId,
    };
  }
  if (params.nativeOutputDeviceName) {
    return {
      kind: "dac",
      key: normalizeOutputProfileKey("dac", params.nativeOutputDeviceName),
      label: params.nativeOutputDeviceName.trim(),
    };
  }
  const sinkId = params.sinkId?.trim() || "default";
  return {
    kind: "sink",
    key: normalizeOutputProfileKey("sink", sinkId),
    label:
      params.sinkLabel?.trim() ||
      (sinkId === "default" ? "System Default Output" : sinkId),
  };
}

export function loadOutputDspProfiles(): Record<string, OutputDspProfile> {
  if (IS_GAMIFY_LITE) return {};
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(OUTPUT_DSP_PROFILES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, OutputDspProfile>;
  } catch {
    return {};
  }
}

function persistProfiles(profiles: Record<string, OutputDspProfile>): void {
  if (IS_GAMIFY_LITE) return;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(OUTPUT_DSP_PROFILES_STORAGE_KEY, JSON.stringify(profiles));
    }
  } catch {
    // ignore storage quota errors
  }
  emitChange();
}

export function getOutputDspProfile(outputKey: string): OutputDspProfile | null {
  if (IS_GAMIFY_LITE || !outputKey) return null;
  const profiles = loadOutputDspProfiles();
  return profiles[outputKey] ?? null;
}

export function saveOutputDspProfile(
  outputKey: string,
  profile: OutputDspProfile
): Record<string, OutputDspProfile> {
  if (IS_GAMIFY_LITE || !outputKey) return {};
  const profiles = loadOutputDspProfiles();
  profiles[outputKey] = {
    ...profile,
    outputKey,
    updatedAt: Date.now(),
  };
  persistProfiles(profiles);
  return profiles;
}

export function getActiveBoundOutputKey(): string | null {
  if (IS_GAMIFY_LITE) return null;
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(OUTPUT_DSP_ACTIVE_BOUND_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function setActiveBoundOutputKey(outputKey: string | null): void {
  if (IS_GAMIFY_LITE) return;
  try {
    if (typeof localStorage === "undefined") return;
    if (outputKey && outputKey.trim()) {
      localStorage.setItem(OUTPUT_DSP_ACTIVE_BOUND_KEY, outputKey.trim());
    } else {
      localStorage.removeItem(OUTPUT_DSP_ACTIVE_BOUND_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function getBaselineOutputDspProfile(): OutputDspProfile | null {
  if (IS_GAMIFY_LITE) return null;
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(OUTPUT_DSP_BASELINE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as OutputDspProfile;
  } catch {
    return null;
  }
}

export function saveBaselineOutputDspProfile(
  eq: EqSettings,
  outputLabel = "Default Baseline"
): OutputDspProfile | null {
  if (IS_GAMIFY_LITE) return null;
  const baseline = buildOutputDspProfileFromEq("default", outputLabel, eq);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(OUTPUT_DSP_BASELINE_STORAGE_KEY, JSON.stringify(baseline));
    }
  } catch {
    // ignore storage errors
  }
  return baseline;
}

export function removeOutputDspProfile(outputKey: string): Record<string, OutputDspProfile> {
  if (IS_GAMIFY_LITE || !outputKey) return {};
  const profiles = loadOutputDspProfiles();
  if (getActiveBoundOutputKey() === outputKey) {
    setActiveBoundOutputKey(null);
  }
  if (outputKey in profiles) {
    delete profiles[outputKey];
    persistProfiles(profiles);
  }
  return profiles;
}

export function clearOutputDspProfiles(): void {
  if (IS_GAMIFY_LITE) return;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(OUTPUT_DSP_PROFILES_STORAGE_KEY);
      localStorage.removeItem(OUTPUT_DSP_BASELINE_STORAGE_KEY);
      localStorage.removeItem(OUTPUT_DSP_ACTIVE_BOUND_KEY);
    }
  } catch {
    // ignore
  }
  emitChange();
}

export function buildOutputDspProfileFromEq(
  outputKey: string,
  outputLabel: string,
  eq: EqSettings
): OutputDspProfile {
  const mode: "graphic" | "parametric" = eq.mode === "parametric" ? "parametric" : "graphic";
  const parametricBands =
    Array.isArray(eq.parametricBands) && eq.parametricBands.length > 0
      ? eq.parametricBands.map((b) => ({ ...b }))
      : DEFAULT_PARAMETRIC_BANDS.map((b) => ({ ...b }));
  const autoeqPresetName =
    mode === "parametric" && eq.preset && eq.preset !== "Flat" && eq.preset !== "Parametric"
      ? eq.preset
      : null;

  return {
    outputKey,
    outputLabel,
    eqEnabled: Boolean(eq.enabled),
    mode,
    preset: eq.preset || "Flat",
    bands: Array.isArray(eq.bands) ? [...eq.bands] : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    parametricBands,
    preampDb: Number.isFinite(eq.preampDb) ? eq.preampDb : 0,
    crossfeedLevel: Number.isFinite(eq.crossfeed) ? Math.max(0, Math.min(1, eq.crossfeed ?? 0)) : 0,
    autoeqPresetName,
    updatedAt: Date.now(),
  };
}

export function applyOutputDspProfileToEq(
  currentEq: EqSettings,
  profile: OutputDspProfile
): Partial<EqSettings> {
  return {
    enabled: profile.eqEnabled,
    mode: profile.mode ?? (profile.autoeqPresetName ? "parametric" : currentEq.mode ?? "graphic"),
    preset: profile.autoeqPresetName ?? profile.preset ?? currentEq.preset,
    bands: Array.isArray(profile.bands) ? [...profile.bands] : currentEq.bands,
    parametricBands: (Array.isArray(profile.parametricBands)
      ? profile.parametricBands.map((b) => ({ ...b }))
      : currentEq.parametricBands) as EqSettings["parametricBands"],
    preampDb: Number.isFinite(profile.preampDb) ? profile.preampDb : currentEq.preampDb,
    crossfeed: Number.isFinite(profile.crossfeedLevel)
      ? Math.max(0, Math.min(1, profile.crossfeedLevel))
      : (currentEq.crossfeed ?? 0),
  };
}

function buildNeutralFallbackProfile(currentEq: EqSettings): OutputDspProfile {
  return buildOutputDspProfileFromEq("default", "Default Baseline", {
    ...currentEq,
    enabled: false,
    mode: "graphic",
    preset: "Flat",
    preampDb: 0,
    bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    parametricBands: DEFAULT_PARAMETRIC_BANDS.map((b) => ({ ...b })) as EqSettings["parametricBands"],
    crossfeed: 0,
  });
}

/**
 * Synchronizes live EQ/Parametric/Preamp/Crossfeed edits back into the currently active
 * bound output profile so switching away and back never overwrites user tweaks.
 */
export function syncBoundOutputDspForEq(
  eq: EqSettings,
  explicitOutput?: { key: string; label?: string }
): OutputDspProfile | null {
  if (IS_GAMIFY_LITE || isAutoSwitchingOutputDsp) return null;
  const targetKey = explicitOutput?.key || getActiveBoundOutputKey();
  if (!targetKey) return null;
  const existing = getOutputDspProfile(targetKey);
  if (!existing) return null;
  const updated = buildOutputDspProfileFromEq(
    targetKey,
    explicitOutput?.label || existing.outputLabel || targetKey,
    eq
  );
  saveOutputDspProfile(targetKey, updated);
  return updated;
}

/**
 * Automatically swaps DSP settings when switching outputs:
 * - Saves any user edits made while a bound output was active before leaving it.
 * - Snapshots the user's unbound baseline DSP profile when entering a bound output.
 * - Restores the saved `"default"` / baseline (or neutral Flat) DSP profile when switching
 *   from a bound output to an unbound output so headphone EQ never stays stuck on speakers!
 * Strictly no-op in Gamify Lite (`!IS_GAMIFY_LITE`).
 */
export function autoSwitchDspForOutput(
  outputKey: string,
  currentEq: EqSettings,
  updateEq: (patch: Partial<EqSettings>) => void
): OutputDspProfile | null {
  if (IS_GAMIFY_LITE || !outputKey) return null;

  const prevBoundKey = getActiveBoundOutputKey();

  // Flush any live user EQ/Parametric/Preamp/Crossfeed tweaks on the outgoing bound device
  if (prevBoundKey && prevBoundKey !== outputKey) {
    const prevSaved = getOutputDspProfile(prevBoundKey);
    if (prevSaved) {
      saveOutputDspProfile(
        prevBoundKey,
        buildOutputDspProfileFromEq(prevBoundKey, prevSaved.outputLabel, currentEq)
      );
    }
  }

  const bound = getOutputDspProfile(outputKey);
  if (bound) {
    // Snapshot the unbound baseline profile before overwriting EQ with a bound device profile
    if (!prevBoundKey) {
      saveBaselineOutputDspProfile(currentEq);
    }
    setActiveBoundOutputKey(outputKey);
    const patch = applyOutputDspProfileToEq(currentEq, bound);
    isAutoSwitchingOutputDsp = true;
    try {
      updateEq(patch);
    } finally {
      isAutoSwitchingOutputDsp = false;
    }
    return bound;
  }

  // Target output has NO bound profile: check explicit "default" profile or saved unbound baseline
  const explicitDefault = outputKey !== "default" ? getOutputDspProfile("default") : null;
  const profiles = loadOutputDspProfiles();
  const wearingSavedBoundProfile =
    !prevBoundKey &&
    (Boolean(currentEq.enabled) ||
      Math.abs(currentEq.preampDb || 0) > 1e-3 ||
      (currentEq.crossfeed ?? 0) > 1e-3) &&
    Object.values(profiles).some(
      (p) =>
        p.outputKey !== outputKey &&
        p.eqEnabled === Boolean(currentEq.enabled) &&
        (p.autoeqPresetName ?? p.preset) === currentEq.preset
    );

  if (prevBoundKey || explicitDefault || wearingSavedBoundProfile) {
    const fallbackProfile =
      explicitDefault ?? getBaselineOutputDspProfile() ?? buildNeutralFallbackProfile(currentEq);
    setActiveBoundOutputKey(null);
    const patch = applyOutputDspProfileToEq(currentEq, fallbackProfile);
    isAutoSwitchingOutputDsp = true;
    try {
      updateEq(patch);
    } finally {
      isAutoSwitchingOutputDsp = false;
    }
    return fallbackProfile;
  }

  return null;
}
