import { useSyncExternalStore } from "react";

export type GamifyExperiencePreset = "simple" | "normal" | "custom";

export type GamifyFeatureFlagKey =
  | "djMixing"
  | "libraryTools"
  | "socialLive"
  | "audiophileDsp"
  | "insightsRadio";

export type GamifyMetadataFlagKey =
  | "showTechMetadata"
  | "showSonicPills"
  | "showExtendedArtistSections";

export type MoreNavPinId = "tracks" | "stats" | "radio" | "connect" | "tagger" | `plugin:${string}`;

export interface CustomFeatureSnapshot {
  pinnedMoreNavIds: MoreNavPinId[];
  showTechMetadata: boolean;
  showSonicPills: boolean;
  showExtendedArtistSections: boolean;
  djMixing: boolean;
  libraryTools: boolean;
  socialLive: boolean;
  audiophileDsp: boolean;
  insightsRadio: boolean;
  customEnabledPluginIds: string[];
}

export interface GamifyFeatureConfig {
  preset: GamifyExperiencePreset;
  hasCompletedOnboarding: boolean;
  /** Optional items from the collapsible "More" dropdown pinned to the main sidebar list. */
  pinnedMoreNavIds: MoreNavPinId[];
  /** Metadata visibility flags (trimmed in Simple, full in Normal, customizable in Custom). */
  showTechMetadata: boolean;
  showSonicPills: boolean;
  showExtendedArtistSections: boolean;
  /** Complex / niche feature visibility flags. */
  djMixing: boolean;
  libraryTools: boolean;
  socialLive: boolean;
  audiophileDsp: boolean;
  insightsRadio: boolean;
  /** Custom-only API v2 plugin IDs explicitly enabled by the user. */
  customEnabledPluginIds: string[];
  /** Persisted Custom preset snapshot so switching Simple ↔ Normal ↔ Custom never loses custom choices. */
  savedCustomSnapshot: CustomFeatureSnapshot | null;
  /** Personal sidebar ordering for Library items (tab IDs such as "favorites", "albums", "artists", "playlists", "tracks"). */
  libraryNavOrder: string[];
  /** Personal sidebar ordering for More items (tab IDs such as "stats", "radio", "connect", "tagger", "plugin:..."). */
  moreNavOrder: string[];
}

const STORAGE_KEY = "gamify_feature_config_v1";

export const NORMAL_TEMPLATE_FLAGS: CustomFeatureSnapshot = {
  pinnedMoreNavIds: [],
  showTechMetadata: true,
  showSonicPills: true,
  showExtendedArtistSections: true,
  djMixing: true,
  libraryTools: true,
  socialLive: true,
  audiophileDsp: true,
  insightsRadio: true,
  customEnabledPluginIds: [],
};

export const SIMPLE_TEMPLATE_FLAGS: CustomFeatureSnapshot = {
  pinnedMoreNavIds: [],
  showTechMetadata: false,
  showSonicPills: false,
  showExtendedArtistSections: false,
  djMixing: false,
  libraryTools: false,
  socialLive: false,
  audiophileDsp: false,
  insightsRadio: false,
  customEnabledPluginIds: [],
};

function hasExistingPre28State(): boolean {
  if (typeof localStorage === "undefined") return true;
  try {
    return Boolean(
      localStorage.getItem("emify_server_config") ||
        localStorage.getItem("gamify_theme_mode_v1") ||
        localStorage.getItem("emify_eq_settings") ||
        localStorage.getItem("gamify_transition_mode")
    );
  } catch {
    return true;
  }
}

function sanitizePinnedIds(raw: unknown): MoreNavPinId[] {
  if (!Array.isArray(raw)) return [];
  const allowedStatic = new Set<string>(["tracks", "stats", "radio", "connect", "tagger"]);
  const out: MoreNavPinId[] = [];
  for (const item of raw) {
    if (
      typeof item === "string" &&
      (allowedStatic.has(item) || (item.startsWith("plugin:") && item.length <= 80)) &&
      !out.includes(item as MoreNavPinId)
    ) {
      out.push(item as MoreNavPinId);
    }
  }
  return out;
}

function sanitizeStringList(raw: unknown, maxLen = 40): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim() && item.length <= 80 && !out.includes(item)) {
      out.push(item);
      if (out.length >= maxLen) break;
    }
  }
  return out;
}

function sanitizeSnapshot(
  raw: unknown,
  fallback: CustomFeatureSnapshot
): CustomFeatureSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Partial<CustomFeatureSnapshot>;
  return {
    pinnedMoreNavIds: sanitizePinnedIds(p.pinnedMoreNavIds),
    showTechMetadata:
      typeof p.showTechMetadata === "boolean" ? p.showTechMetadata : fallback.showTechMetadata,
    showSonicPills:
      typeof p.showSonicPills === "boolean" ? p.showSonicPills : fallback.showSonicPills,
    showExtendedArtistSections:
      typeof p.showExtendedArtistSections === "boolean"
        ? p.showExtendedArtistSections
        : fallback.showExtendedArtistSections,
    djMixing: typeof p.djMixing === "boolean" ? p.djMixing : fallback.djMixing,
    libraryTools: typeof p.libraryTools === "boolean" ? p.libraryTools : fallback.libraryTools,
    socialLive: typeof p.socialLive === "boolean" ? p.socialLive : fallback.socialLive,
    audiophileDsp: typeof p.audiophileDsp === "boolean" ? p.audiophileDsp : fallback.audiophileDsp,
    insightsRadio: typeof p.insightsRadio === "boolean" ? p.insightsRadio : fallback.insightsRadio,
    customEnabledPluginIds: sanitizeStringList(p.customEnabledPluginIds),
  };
}

function extractSnapshot(cfg: GamifyFeatureConfig): CustomFeatureSnapshot {
  return {
    pinnedMoreNavIds: [...cfg.pinnedMoreNavIds],
    showTechMetadata: cfg.showTechMetadata,
    showSonicPills: cfg.showSonicPills,
    showExtendedArtistSections: cfg.showExtendedArtistSections,
    djMixing: cfg.djMixing,
    libraryTools: cfg.libraryTools,
    socialLive: cfg.socialLive,
    audiophileDsp: cfg.audiophileDsp,
    insightsRadio: cfg.insightsRadio,
    customEnabledPluginIds: [...cfg.customEnabledPluginIds],
  };
}

function loadInitialConfig(): GamifyFeatureConfig {
  if (typeof localStorage === "undefined") {
    return {
      preset: "normal",
      hasCompletedOnboarding: true,
      ...NORMAL_TEMPLATE_FLAGS,
      savedCustomSnapshot: null,
      libraryNavOrder: [],
      moreNavOrder: [],
    };
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<GamifyFeatureConfig>;
      const preset: GamifyExperiencePreset =
        parsed.preset === "simple" || parsed.preset === "normal" || parsed.preset === "custom"
          ? parsed.preset
          : "normal";
      const base = preset === "simple" ? SIMPLE_TEMPLATE_FLAGS : NORMAL_TEMPLATE_FLAGS;
      const loaded: GamifyFeatureConfig = {
        preset,
        hasCompletedOnboarding: parsed.hasCompletedOnboarding !== false,
        pinnedMoreNavIds: sanitizePinnedIds(parsed.pinnedMoreNavIds),
        showTechMetadata:
          typeof parsed.showTechMetadata === "boolean" ? parsed.showTechMetadata : base.showTechMetadata,
        showSonicPills:
          typeof parsed.showSonicPills === "boolean" ? parsed.showSonicPills : base.showSonicPills,
        showExtendedArtistSections:
          typeof parsed.showExtendedArtistSections === "boolean"
            ? parsed.showExtendedArtistSections
            : base.showExtendedArtistSections,
        djMixing: typeof parsed.djMixing === "boolean" ? parsed.djMixing : base.djMixing,
        libraryTools: typeof parsed.libraryTools === "boolean" ? parsed.libraryTools : base.libraryTools,
        socialLive: typeof parsed.socialLive === "boolean" ? parsed.socialLive : base.socialLive,
        audiophileDsp:
          typeof parsed.audiophileDsp === "boolean" ? parsed.audiophileDsp : base.audiophileDsp,
        insightsRadio:
          typeof parsed.insightsRadio === "boolean" ? parsed.insightsRadio : base.insightsRadio,
        customEnabledPluginIds: sanitizeStringList(parsed.customEnabledPluginIds),
        savedCustomSnapshot: sanitizeSnapshot(parsed.savedCustomSnapshot, NORMAL_TEMPLATE_FLAGS),
        libraryNavOrder: sanitizeStringList(parsed.libraryNavOrder),
        moreNavOrder: sanitizeStringList(parsed.moreNavOrder),
      };
      if (loaded.preset === "custom" && !loaded.savedCustomSnapshot) {
        loaded.savedCustomSnapshot = extractSnapshot(loaded);
      }
      return loaded;
    }
  } catch {
    // ignore storage errors
  }

  const upgraded = hasExistingPre28State();
  return {
    preset: "normal",
    hasCompletedOnboarding: upgraded,
    ...NORMAL_TEMPLATE_FLAGS,
    savedCustomSnapshot: null,
    libraryNavOrder: [],
    moreNavOrder: [],
  };
}

let currentConfig: GamifyFeatureConfig = loadInitialConfig();
const listeners = new Set<() => void>();

function persistAndNotify(next: GamifyFeatureConfig) {
  currentConfig = next;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore storage quota errors
    }
  }
  for (const listener of listeners) {
    listener();
  }
}

export function getFeatureConfig(): GamifyFeatureConfig {
  return currentConfig;
}

export function subscribeFeatureConfig(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useFeatureConfig(): GamifyFeatureConfig {
  return useSyncExternalStore(subscribeFeatureConfig, getFeatureConfig, getFeatureConfig);
}

export function applyExperiencePreset(
  preset: GamifyExperiencePreset,
  completeOnboarding = true
): GamifyFeatureConfig {
  // Always preserve savedCustomSnapshot if the user has configured Custom at least once
  const preservedCustom =
    currentConfig.preset === "custom"
      ? extractSnapshot(currentConfig)
      : currentConfig.savedCustomSnapshot;

  if (preset === "simple") {
    const next: GamifyFeatureConfig = {
      ...currentConfig,
      preset: "simple",
      hasCompletedOnboarding: completeOnboarding,
      ...SIMPLE_TEMPLATE_FLAGS,
      pinnedMoreNavIds: [],
      savedCustomSnapshot: preservedCustom,
    };
    persistAndNotify(next);
    return next;
  }
  if (preset === "normal") {
    const next: GamifyFeatureConfig = {
      ...currentConfig,
      preset: "normal",
      hasCompletedOnboarding: completeOnboarding,
      ...NORMAL_TEMPLATE_FLAGS,
      pinnedMoreNavIds: currentConfig.pinnedMoreNavIds,
      savedCustomSnapshot: preservedCustom,
    };
    persistAndNotify(next);
    return next;
  }

  // Switching to Custom:
  // 1) If user has already configured Custom once, ALWAYS restore their savedCustomSnapshot.
  // 2) Otherwise, seed Custom from whichever preset they came from (Simple → Simple flags, Normal → Normal flags).
  const seed: CustomFeatureSnapshot =
    preservedCustom ??
    (currentConfig.preset === "simple" ? SIMPLE_TEMPLATE_FLAGS : NORMAL_TEMPLATE_FLAGS);

  const next: GamifyFeatureConfig = {
    ...currentConfig,
    preset: "custom",
    hasCompletedOnboarding: completeOnboarding,
    ...seed,
    pinnedMoreNavIds: sanitizePinnedIds(seed.pinnedMoreNavIds),
    customEnabledPluginIds: sanitizeStringList(seed.customEnabledPluginIds),
    savedCustomSnapshot: { ...seed },
  };
  persistAndNotify(next);
  return next;
}

export function updateFeatureConfig(
  patch: Partial<Omit<GamifyFeatureConfig, "preset">> & { preset?: GamifyExperiencePreset }
): GamifyFeatureConfig {
  const nextPreset = patch.preset ?? "custom";
  const next: GamifyFeatureConfig = {
    ...currentConfig,
    ...patch,
    preset: nextPreset,
    pinnedMoreNavIds:
      patch.pinnedMoreNavIds !== undefined
        ? sanitizePinnedIds(patch.pinnedMoreNavIds)
        : currentConfig.pinnedMoreNavIds,
    customEnabledPluginIds:
      patch.customEnabledPluginIds !== undefined
        ? sanitizeStringList(patch.customEnabledPluginIds)
        : currentConfig.customEnabledPluginIds,
    libraryNavOrder:
      patch.libraryNavOrder !== undefined
        ? sanitizeStringList(patch.libraryNavOrder)
        : currentConfig.libraryNavOrder,
    moreNavOrder:
      patch.moreNavOrder !== undefined
        ? sanitizeStringList(patch.moreNavOrder)
        : currentConfig.moreNavOrder,
  };
  if (next.preset === "custom") {
    next.savedCustomSnapshot = extractSnapshot(next);
  }
  persistAndNotify(next);
  return next;
}

export function setSidebarNavOrder(
  section: "library" | "more",
  order: string[]
): GamifyFeatureConfig {
  const cleaned = sanitizeStringList(order);
  const next: GamifyFeatureConfig =
    section === "library"
      ? { ...currentConfig, libraryNavOrder: cleaned }
      : { ...currentConfig, moreNavOrder: cleaned };
  persistAndNotify(next);
  return next;
}

export function sortItemsByNavOrder<T extends { id: string }>(
  items: T[],
  order: string[]
): T[] {
  if (!order || order.length === 0) return items;
  const rank = new Map<string, number>();
  order.forEach((id, idx) => rank.set(id, idx));
  return [...items].sort((a, b) => {
    const ra = rank.has(a.id) ? rank.get(a.id)! : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b.id) ? rank.get(b.id)! : Number.MAX_SAFE_INTEGER;
    return ra - rb;
  });
}

export function togglePinnedMoreNav(id: MoreNavPinId): GamifyFeatureConfig {
  const exists = currentConfig.pinnedMoreNavIds.includes(id);
  const pinnedMoreNavIds = exists
    ? currentConfig.pinnedMoreNavIds.filter((x) => x !== id)
    : [...currentConfig.pinnedMoreNavIds, id];
  return updateFeatureConfig({
    pinnedMoreNavIds,
    preset: currentConfig.preset,
  });
}

export function markOnboardingCompleted(): GamifyFeatureConfig {
  if (currentConfig.hasCompletedOnboarding) return currentConfig;
  const next: GamifyFeatureConfig = {
    ...currentConfig,
    hasCompletedOnboarding: true,
  };
  persistAndNotify(next);
  return next;
}

export function resetFeatureConfigForTests(): void {
  currentConfig = {
    preset: "normal",
    hasCompletedOnboarding: true,
    ...NORMAL_TEMPLATE_FLAGS,
    savedCustomSnapshot: null,
    libraryNavOrder: [],
    moreNavOrder: [],
  };
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  for (const listener of listeners) {
    listener();
  }
}
