import { IS_GAMIFY_LITE } from "./appFlavor";
import type { ShaderPresetId } from "./webglShaders";

export type GamifyThemeMode =
  | "dark"
  | "oled"
  | "light"
  | "frosted-grey"
  | "nord-frost"
  | "sunset-synth"
  | "forest-matcha"
  | "mocha-warm"
  | "cyberpunk-neon"
  | "custom";

export type GamifyAccentColor = "violet" | "sky" | "emerald" | "rose" | "amber" | "custom";

export interface CustomThemeConfig {
  base: "dark" | "light";
  accent: string;
  highlight: string;
}

export interface CustomAccentConfig {
  primary: string;
  highlight: string;
}

export type AnimatedBackdropMode =
  | "off"
  | "static-song"
  | "album-mesh"
  | "aurora"
  | "album-aurora"
  | "starfield"
  | "starfield-mesh"
  | "wave-grid"
  | "custom-media";

export interface BackdropPrefs {
  mode: AnimatedBackdropMode;
  /** 0.15 to 1.0 visual opacity multiplier (inverse of Transparency) */
  intensity: number;
  /** 0.3 to 1.8 CSS brightness multiplier (default 1.0) */
  brightness: number;
  /** 0 to 40 CSS blur radius in px (default 0) */
  blur: number;
  /** Optional custom image/GIF/video URL or data URL when mode === "custom-media" */
  customMediaUrl: string;
  customMediaKind: "image" | "video";
}

export interface ThemePresetMeta {
  id: GamifyThemeMode;
  label: string;
  description: string;
  /** [canvasBg, cardSurface, accentColor] preview swatch hexes */
  swatches: [string, string, string];
  defaultAccent: GamifyAccentColor;
  isLight?: boolean;
}

export const THEME_PRESET_LIST: ThemePresetMeta[] = [
  {
    id: "dark",
    label: "Dark Glass",
    description: "Gamify signature midnight violet glass",
    swatches: ["#0a0b10", "#151621", "#8b5cf6"],
    defaultAccent: "violet",
  },
  {
    id: "oled",
    label: "OLED Black",
    description: "True #000000 AMOLED canvas",
    swatches: ["#000000", "#08080c", "#8b5cf6"],
    defaultAccent: "violet",
  },
  {
    id: "light",
    label: "Clean Light",
    description: "Crisp daylight slate surfaces",
    swatches: ["#f8fafc", "#ffffff", "#7c3aed"],
    defaultAccent: "violet",
    isLight: true,
  },
  {
    id: "frosted-grey",
    label: "Frosted Glass",
    description: "Soft light-grey frosted glassmorphism",
    swatches: ["#37404c", "#6c7686", "#a78bfa"],
    defaultAccent: "violet",
  },
  {
    id: "nord-frost",
    label: "Nord Frost",
    description: "Arctic slate with icy sky tones",
    swatches: ["#242933", "#2e3440", "#38bdf8"],
    defaultAccent: "sky",
  },
  {
    id: "sunset-synth",
    label: "Sunset Synth",
    description: "Deep plum with warm rose glow",
    swatches: ["#140a1a", "#20112b", "#f43f5e"],
    defaultAccent: "rose",
  },
  {
    id: "forest-matcha",
    label: "Forest Matcha",
    description: "Deep pine & calm sage emerald",
    swatches: ["#09120e", "#111f18", "#10b981"],
    defaultAccent: "emerald",
  },
  {
    id: "mocha-warm",
    label: "Mocha Warm",
    description: "Cozy espresso with warm amber",
    swatches: ["#18151d", "#241f2b", "#f59e0b"],
    defaultAccent: "amber",
  },
  {
    id: "cyberpunk-neon",
    label: "Cyberpunk Neon",
    description: "Abyssal indigo & electric neon",
    swatches: ["#070512", "#120d26", "#0ea5e9"],
    defaultAccent: "sky",
  },
  {
    id: "custom",
    label: "Custom Theme",
    description: "Pick light or dark + accent & highlight colors",
    swatches: ["#111322", "#1c2036", "#8b5cf6"],
    defaultAccent: "custom",
  },
];

export interface BackdropCapabilities {
  brightness: boolean;
  transparency: boolean;
  blur: boolean;
}

export function getBackdropCapabilities(mode: AnimatedBackdropMode): BackdropCapabilities {
  if (mode === "off") {
    return { brightness: false, transparency: false, blur: false };
  }
  if (mode === "static-song" || mode === "album-mesh" || mode === "aurora" || mode === "album-aurora") {
    return { brightness: true, transparency: true, blur: false };
  }
  return { brightness: true, transparency: true, blur: true };
}

const VALID_THEME_MODES = new Set<string>(THEME_PRESET_LIST.map((t) => t.id));
const VALID_BACKDROP_MODES = new Set<string>([
  "off",
  "static-song",
  "album-mesh",
  "aurora",
  "album-aurora",
  "starfield",
  "starfield-mesh",
  "wave-grid",
  "custom-media",
]);

const THEME_MODE_KEY = "gamify_theme_mode_v1";
const ACCENT_COLOR_KEY = "gamify_accent_color_v1";
const BACKDROP_PREFS_KEY = "gamify_backdrop_prefs_v1";
const LITE_GLASS_KEY = "gamify_lite_glass_v1";
const CUSTOM_THEME_KEY = "gamify_custom_theme_v1";
const CUSTOM_ACCENT_KEY = "gamify_custom_accent_v1";

const DEFAULT_CUSTOM_THEME: CustomThemeConfig = {
  base: "dark",
  accent: "#8b5cf6",
  highlight: "#38bdf8",
};

const DEFAULT_CUSTOM_ACCENT: CustomAccentConfig = {
  primary: "#ec4899",
  highlight: "#a855f7",
};

/**
 * Strict URL sanitizer for custom backdrop media (images/videos).
 * Blocks javascript:, data:text/html, data:image/svg+xml, file:, etc.
 */
export function sanitizeBackdropMediaUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/api/v1/preferences/backdrop-media/")) {
    return trimmed;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("https://") || lower.startsWith("http://")) {
    return trimmed;
  }
  if (
    (lower.startsWith("data:image/") && !lower.startsWith("data:image/svg")) ||
    lower.startsWith("data:video/")
  ) {
    return trimmed;
  }
  return "";
}

function normalizeHex(hex: string, fallback: string): string {
  const cleaned = (hex || "").trim();
  if (/^#[0-9a-fA-F]{6}$/.test(cleaned)) return cleaned.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(cleaned)) {
    const r = cleaned[1];
    const g = cleaned[2];
    const b = cleaned[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return fallback;
}

function hexToRgb(hex: string): [number, number, number] {
  const h = normalizeHex(hex, "#8b5cf6").slice(1);
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return (
    "#" +
    [clamp(r), clamp(g), clamp(b)]
      .map((v) => v.toString(16).padStart(2, "0"))
      .join("")
  );
}

export function mixHex(a: string, b: string, t: number): string {
  const clamped = Math.max(0, Math.min(1, t));
  const [ar, ag, ab] = hexToRgb(a);
  const [br, bg, bb] = hexToRgb(b);
  return rgbToHex(
    ar + (br - ar) * clamped,
    ag + (bg - ag) * clamped,
    ab + (bb - ab) * clamped
  );
}

function hexToRgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function buildInterpolatedAccentPalette(
  primaryHex: string,
  highlightHex: string
): AccentPalette {
  const p = normalizeHex(primaryHex, DEFAULT_CUSTOM_ACCENT.primary);
  const h = normalizeHex(highlightHex, DEFAULT_CUSTOM_ACCENT.highlight);
  const midHigh = mixHex(p, h, 0.55);
  return {
    label: "Custom",
    hex: p,
    soft: hexToRgba(p, 0.18),
    glow: hexToRgba(midHigh, 0.36),
    scale: {
      50: mixHex(h, "#ffffff", 0.90),
      100: mixHex(h, "#ffffff", 0.78),
      200: mixHex(midHigh, "#ffffff", 0.58),
      300: mixHex(midHigh, "#ffffff", 0.36),
      400: mixHex(p, h, 0.35),
      500: p,
      600: mixHex(p, "#000000", 0.14),
      700: mixHex(p, "#000000", 0.28),
      800: mixHex(p, "#000000", 0.44),
      900: mixHex(p, "#000000", 0.60),
      950: mixHex(p, "#000000", 0.76),
    },
    lightText: {
      200: mixHex(p, "#000000", 0.34),
      300: mixHex(p, "#000000", 0.22),
      400: mixHex(p, "#000000", 0.10),
    },
  };
}

export function getCustomThemeSwatches(cfg: CustomThemeConfig): [string, string, string] {
  const accent = normalizeHex(cfg.accent, DEFAULT_CUSTOM_THEME.accent);
  const highlight = normalizeHex(cfg.highlight, DEFAULT_CUSTOM_THEME.highlight);
  if (cfg.base === "light") {
    return [mixHex("#f8fafc", accent, 0.08), mixHex("#ffffff", highlight, 0.08), accent];
  }
  return [mixHex("#090a10", accent, 0.14), mixHex("#141624", highlight, 0.18), accent];
}

export function loadCustomTheme(): CustomThemeConfig {
  if (typeof localStorage === "undefined") return DEFAULT_CUSTOM_THEME;
  try {
    const raw = localStorage.getItem(CUSTOM_THEME_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CustomThemeConfig>;
      return {
        base: parsed.base === "light" ? "light" : "dark",
        accent: normalizeHex(parsed.accent ?? "", DEFAULT_CUSTOM_THEME.accent),
        highlight: normalizeHex(parsed.highlight ?? "", DEFAULT_CUSTOM_THEME.highlight),
      };
    }
  } catch {
    // ignore
  }
  return DEFAULT_CUSTOM_THEME;
}

export function setCustomTheme(patch: Partial<CustomThemeConfig>): CustomThemeConfig {
  const prev = loadCustomTheme();
  const next: CustomThemeConfig = {
    base: patch.base === "light" || patch.base === "dark" ? patch.base : prev.base,
    accent: patch.accent ? normalizeHex(patch.accent, prev.accent) : prev.accent,
    highlight: patch.highlight ? normalizeHex(patch.highlight, prev.highlight) : prev.highlight,
  };
  try {
    localStorage.setItem(CUSTOM_THEME_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  if (loadThemeMode() === "custom") {
    applyThemePreferences("custom", loadAccentColor());
  }
  return next;
}

export function loadCustomAccent(): CustomAccentConfig {
  if (typeof localStorage === "undefined") return DEFAULT_CUSTOM_ACCENT;
  try {
    const raw = localStorage.getItem(CUSTOM_ACCENT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CustomAccentConfig>;
      return {
        primary: normalizeHex(parsed.primary ?? "", DEFAULT_CUSTOM_ACCENT.primary),
        highlight: normalizeHex(parsed.highlight ?? "", DEFAULT_CUSTOM_ACCENT.highlight),
      };
    }
  } catch {
    // ignore
  }
  return DEFAULT_CUSTOM_ACCENT;
}

export function setCustomAccent(patch: Partial<CustomAccentConfig>): CustomAccentConfig {
  const prev = loadCustomAccent();
  const next: CustomAccentConfig = {
    primary: patch.primary ? normalizeHex(patch.primary, prev.primary) : prev.primary,
    highlight: patch.highlight ? normalizeHex(patch.highlight, prev.highlight) : prev.highlight,
  };
  try {
    localStorage.setItem(CUSTOM_ACCENT_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  if (loadAccentColor() === "custom") {
    applyThemePreferences(loadThemeMode(), "custom");
  }
  return next;
}

export interface AccentPalette {
  label: string;
  hex: string;
  soft: string;
  glow: string;
  /** Full Tailwind v4 scale (50..950) applied to --color-violet-* so every accent utility updates natively. */
  scale: {
    50: string;
    100: string;
    200: string;
    300: string;
    400: string;
    500: string;
    600: string;
    700: string;
    800: string;
    900: string;
    950: string;
  };
  /** High-contrast light-mode overrides for text-violet-200/300/400 on white backgrounds. */
  lightText: {
    200: string;
    300: string;
    400: string;
  };
}

export const ACCENT_PALETTES: Record<Exclude<GamifyAccentColor, "custom">, AccentPalette> = {
  violet: {
    label: "Violet",
    hex: "#8b5cf6",
    soft: "rgba(139, 92, 246, 0.18)",
    glow: "rgba(139, 92, 246, 0.35)",
    scale: {
      50: "#f5f3ff",
      100: "#ede9fe",
      200: "#ddd6fe",
      300: "#c4b5fd",
      400: "#a78bfa",
      500: "#8b5cf6",
      600: "#7c3aed",
      700: "#6d28d9",
      800: "#5b21b6",
      900: "#4c1d95",
      950: "#2e1065",
    },
    lightText: {
      200: "#5b21b6",
      300: "#6d28d9",
      400: "#7c3aed",
    },
  },
  sky: {
    label: "Sky Blue",
    hex: "#0ea5e9",
    soft: "rgba(14, 165, 233, 0.18)",
    glow: "rgba(14, 165, 233, 0.35)",
    scale: {
      50: "#f0f9ff",
      100: "#e0f2fe",
      200: "#bae6fd",
      300: "#7dd3fc",
      400: "#38bdf8",
      500: "#0ea5e9",
      600: "#0284c7",
      700: "#0369a1",
      800: "#075985",
      900: "#0c4a6e",
      950: "#082f49",
    },
    lightText: {
      200: "#075985",
      300: "#0369a1",
      400: "#0284c7",
    },
  },
  emerald: {
    label: "Emerald",
    hex: "#10b981",
    soft: "rgba(16, 185, 129, 0.18)",
    glow: "rgba(16, 185, 129, 0.35)",
    scale: {
      50: "#ecfdf5",
      100: "#d1fae5",
      200: "#a7f3d0",
      300: "#6ee7b7",
      400: "#34d399",
      500: "#10b981",
      600: "#059669",
      700: "#047857",
      800: "#065f46",
      900: "#064e3b",
      950: "#022c22",
    },
    lightText: {
      200: "#065f46",
      300: "#047857",
      400: "#059669",
    },
  },
  rose: {
    label: "Rose",
    hex: "#f43f5e",
    soft: "rgba(244, 63, 94, 0.18)",
    glow: "rgba(244, 63, 94, 0.35)",
    scale: {
      50: "#fff1f2",
      100: "#ffe4e6",
      200: "#fecdd3",
      300: "#fda4af",
      400: "#fb7185",
      500: "#f43f5e",
      600: "#e11d48",
      700: "#be123c",
      800: "#9f1239",
      900: "#881337",
      950: "#4c0519",
    },
    lightText: {
      200: "#9f1239",
      300: "#be123c",
      400: "#e11d48",
    },
  },
  amber: {
    label: "Amber",
    hex: "#f59e0b",
    soft: "rgba(245, 158, 11, 0.18)",
    glow: "rgba(245, 158, 11, 0.35)",
    scale: {
      50: "#fffbeb",
      100: "#fef3c7",
      200: "#fde68a",
      300: "#fcd34d",
      400: "#fbbf24",
      500: "#f59e0b",
      600: "#d97706",
      700: "#b45309",
      800: "#92400e",
      900: "#78350f",
      950: "#451a03",
    },
    lightText: {
      200: "#92400e",
      300: "#b45309",
      400: "#d97706",
    },
  },
};

export function loadThemeMode(): GamifyThemeMode {
  if (typeof localStorage === "undefined") return "dark";
  try {
    const raw = localStorage.getItem(THEME_MODE_KEY);
    if (raw && VALID_THEME_MODES.has(raw)) return raw as GamifyThemeMode;
  } catch {
    // ignore
  }
  return "dark";
}

export function loadAccentColor(): GamifyAccentColor {
  if (typeof localStorage === "undefined") return "violet";
  try {
    const raw = localStorage.getItem(ACCENT_COLOR_KEY);
    if (raw === "custom" || (raw && raw in ACCENT_PALETTES)) return raw as GamifyAccentColor;
  } catch {
    // ignore
  }
  return "violet";
}

export function applyThemePreferences(
  mode: GamifyThemeMode = loadThemeMode(),
  accent: GamifyAccentColor = loadAccentColor()
): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const customTheme = loadCustomTheme();
  const isLightEffective = mode === "light" || (mode === "custom" && customTheme.base === "light");
  root.dataset.theme = mode;
  root.dataset.accent = accent;
  root.dataset.backdrop = loadBackdropPrefs().mode;
  if (loadLiteGlassEnabled()) {
    root.dataset.liteGlass = "true";
  } else {
    delete root.dataset.liteGlass;
  }
  if (mode === "custom") {
    root.dataset.customBase = customTheme.base;
    const accentHex = customTheme.accent;
    const highlightHex = customTheme.highlight;
    const blendedBorder = mixHex(accentHex, highlightHex, 0.5);
    if (customTheme.base === "light") {
      const bg = mixHex("#f8fafc", accentHex, 0.08);
      const surface1 = mixHex("#ffffff", highlightHex, 0.07);
      const surface2 = mixHex("#f1f5f9", accentHex, 0.11);
      root.style.setProperty("--custom-bg", bg);
      root.style.setProperty("--custom-surface-1", hexToRgba(surface1, 0.94));
      root.style.setProperty("--custom-surface-2", surface2);
      root.style.setProperty("--custom-border", hexToRgba(blendedBorder, 0.24));
      root.style.setProperty("--custom-edge", hexToRgba(bg, 0.74));
      root.style.setProperty("--custom-mid", hexToRgba(bg, 0.30));
      root.style.setProperty("--custom-dock", hexToRgba(surface1, 0.80));
      root.style.setProperty("--custom-dock-border", hexToRgba(blendedBorder, 0.22));
    } else {
      const bg = mixHex("#090a10", accentHex, 0.14);
      const surface1 = mixHex("#121420", accentHex, 0.18);
      const surface2 = mixHex("#171928", highlightHex, 0.16);
      root.style.setProperty("--custom-bg", bg);
      root.style.setProperty("--custom-surface-1", hexToRgba(surface1, 0.92));
      root.style.setProperty("--custom-surface-2", surface2);
      root.style.setProperty("--custom-border", hexToRgba(blendedBorder, 0.22));
      root.style.setProperty("--custom-edge", hexToRgba(bg, 0.56));
      root.style.setProperty("--custom-mid", hexToRgba(bg, 0.18));
      root.style.setProperty("--custom-dock", hexToRgba(surface1, 0.72));
      root.style.setProperty("--custom-dock-border", hexToRgba(blendedBorder, 0.22));
    }
  } else {
    delete root.dataset.customBase;
  }
  root.style.colorScheme = isLightEffective ? "light" : "dark";

  const palette =
    accent === "custom"
      ? (() => {
          const ca = loadCustomAccent();
          return buildInterpolatedAccentPalette(ca.primary, ca.highlight);
        })()
      : ACCENT_PALETTES[accent] ?? ACCENT_PALETTES.violet;
  root.style.setProperty("--gamify-accent", palette.hex);
  root.style.setProperty("--gamify-accent-soft", palette.soft);
  root.style.setProperty("--gamify-accent-glow", palette.glow);

  // Bind Tailwind v4 --color-violet-* tokens directly so every violet-* utility
  // (buttons, hearts, focus rings, active tabs, sliders, selection bars) re-themes natively!
  const steps = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950] as const;
  for (const step of steps) {
    const value =
      isLightEffective && (step === 200 || step === 300 || step === 400)
        ? palette.lightText[step]
        : palette.scale[step];
    root.style.setProperty(`--color-violet-${step}`, value);
  }
  // Keep purple-* accent companions aligned too
  root.style.setProperty(
    "--color-purple-300",
    isLightEffective ? palette.lightText[300] : palette.scale[300]
  );
  root.style.setProperty(
    "--color-purple-400",
    isLightEffective ? palette.lightText[400] : palette.scale[400]
  );
  root.style.setProperty("--color-purple-500", palette.scale[500]);
  root.style.setProperty("--color-purple-600", palette.scale[600]);
}

export function setThemeMode(mode: GamifyThemeMode): void {
  try {
    localStorage.setItem(THEME_MODE_KEY, mode);
  } catch {
    // ignore
  }
  applyThemePreferences(mode, loadAccentColor());
}

export function setAccentColor(accent: GamifyAccentColor): void {
  try {
    localStorage.setItem(ACCENT_COLOR_KEY, accent);
  } catch {
    // ignore
  }
  applyThemePreferences(loadThemeMode(), accent);
}

const DEFAULT_BACKDROP_PREFS: BackdropPrefs = {
  mode: "static-song",
  intensity: 0.75,
  brightness: 1.0,
  blur: 0,
  customMediaUrl: "",
  customMediaKind: "image",
};

let cachedLiteGlassEnabled: boolean | null = null;
const liteGlassListeners = new Set<() => void>();

export function loadLiteGlassEnabled(): boolean {
  if (IS_GAMIFY_LITE) return false;
  if (cachedLiteGlassEnabled !== null) return cachedLiteGlassEnabled;
  if (typeof localStorage === "undefined") return true;
  try {
    const raw = localStorage.getItem(LITE_GLASS_KEY);
    if (raw === "false" || raw === "0") {
      cachedLiteGlassEnabled = false;
      return false;
    }
    if (raw === "true" || raw === "1") {
      cachedLiteGlassEnabled = true;
      return true;
    }
  } catch {
    // ignore
  }
  cachedLiteGlassEnabled = true;
  return true;
}

export function saveLiteGlassEnabled(enabled: boolean): boolean {
  const next = IS_GAMIFY_LITE ? false : Boolean(enabled);
  cachedLiteGlassEnabled = next;
  try {
    localStorage.setItem(LITE_GLASS_KEY, next ? "true" : "false");
  } catch {
    // ignore
  }
  if (typeof document !== "undefined") {
    if (next) {
      document.documentElement.dataset.liteGlass = "true";
    } else {
      delete document.documentElement.dataset.liteGlass;
    }
  }
  liteGlassListeners.forEach((fn) => fn());
  return next;
}

export function subscribeLiteGlassEnabled(listener: () => void): () => void {
  liteGlassListeners.add(listener);
  return () => liteGlassListeners.delete(listener);
}

export function resetLiteGlassCacheForTests(): void {
  cachedLiteGlassEnabled = null;
  cachedBackdropPrefs = null;
}

let cachedBackdropPrefs: BackdropPrefs | null = null;
const backdropListeners = new Set<() => void>();

export function loadBackdropPrefs(): BackdropPrefs {
  if (cachedBackdropPrefs) return cachedBackdropPrefs;
  if (typeof localStorage === "undefined") return DEFAULT_BACKDROP_PREFS;
  try {
    const raw = localStorage.getItem(BACKDROP_PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<BackdropPrefs>;
      const mode =
        parsed.mode && VALID_BACKDROP_MODES.has(parsed.mode)
          ? (parsed.mode as AnimatedBackdropMode)
          : DEFAULT_BACKDROP_PREFS.mode;
      const intensity =
        typeof parsed.intensity === "number" && Number.isFinite(parsed.intensity)
          ? Math.min(1, Math.max(0.15, parsed.intensity))
          : DEFAULT_BACKDROP_PREFS.intensity;
      const brightness =
        typeof parsed.brightness === "number" && Number.isFinite(parsed.brightness)
          ? Math.min(1.8, Math.max(0.3, parsed.brightness))
          : DEFAULT_BACKDROP_PREFS.brightness;
      const blur =
        typeof parsed.blur === "number" && Number.isFinite(parsed.blur)
          ? Math.min(40, Math.max(0, parsed.blur))
          : DEFAULT_BACKDROP_PREFS.blur;
      const customMediaUrl = sanitizeBackdropMediaUrl(parsed.customMediaUrl);
      const customMediaKind = parsed.customMediaKind === "video" ? "video" : "image";
      cachedBackdropPrefs = { mode, intensity, brightness, blur, customMediaUrl, customMediaKind };
      return cachedBackdropPrefs;
    }
  } catch {
    // ignore
  }
  cachedBackdropPrefs = DEFAULT_BACKDROP_PREFS;
  return cachedBackdropPrefs;
}

export function setBackdropPrefs(patch: Partial<BackdropPrefs>): BackdropPrefs {
  const prev = loadBackdropPrefs();
  const next: BackdropPrefs = {
    mode:
      patch.mode && VALID_BACKDROP_MODES.has(patch.mode)
        ? patch.mode
        : prev.mode,
    intensity:
      typeof patch.intensity === "number" && Number.isFinite(patch.intensity)
        ? Math.min(1, Math.max(0.15, patch.intensity))
        : prev.intensity,
    brightness:
      typeof patch.brightness === "number" && Number.isFinite(patch.brightness)
        ? Math.min(1.8, Math.max(0.3, patch.brightness))
        : prev.brightness,
    blur:
      typeof patch.blur === "number" && Number.isFinite(patch.blur)
        ? Math.min(40, Math.max(0, patch.blur))
        : prev.blur,
    customMediaUrl:
      typeof patch.customMediaUrl === "string"
        ? sanitizeBackdropMediaUrl(patch.customMediaUrl)
        : prev.customMediaUrl,
    customMediaKind:
      patch.customMediaKind === "video" || patch.customMediaKind === "image"
        ? patch.customMediaKind
        : prev.customMediaKind,
  };
  cachedBackdropPrefs = next;
  if (typeof document !== "undefined") {
    document.documentElement.dataset.backdrop = next.mode;
  }
  try {
    localStorage.setItem(BACKDROP_PREFS_KEY, JSON.stringify(next));
  } catch {
    // ignore quota errors on very large data URLs
  }
  backdropListeners.forEach((fn) => fn());
  return next;
}

export function subscribeBackdropPrefs(listener: () => void): () => void {
  backdropListeners.add(listener);
  return () => backdropListeners.delete(listener);
}

// ---------------------------------------------------------------------------
// Fullscreen Player (NowPlayingOverlay) Backdrop Preferences
// ---------------------------------------------------------------------------

export type FullscreenBackdropMode =
  | "default"
  | "album"
  | "reactive"
  | "songtext"
  | "myxer"
  | "color"
  | "custom";

export type FullscreenAlbumStyle = "album-aurora" | "album-mesh" | "cover-art";

export type FullscreenReactiveStyle =
  | "eq-bars"
  | "eq-mirror"
  | "beat-pulse"
  | "milkdrop"
  | "radial-halo"
  | "reactive-aurora"
  | "synthwave-grid";

export interface FullscreenBackdropPrefs {
  mode: FullscreenBackdropMode;
  albumStyle: FullscreenAlbumStyle;
  reactiveStyle: FullscreenReactiveStyle;
  shaderPreset: ShaderPresetId;
  /** 0.15 to 1.0 visual opacity multiplier (inverse of Transparency slider) */
  intensity: number;
  /** 0.3 to 1.8 CSS brightness multiplier */
  brightness: number;
  /** 0 to 40 CSS blur radius in px */
  blur: number;
  /** Weave live active synced lyric line into Songtext diagonal bands */
  songtextIncludeLyrics: boolean;
  /** Color mode primary & secondary hex colors */
  colorPrimary: string;
  colorSecondary: string;
  colorUseGradient: boolean;
  /** Custom media: share main app's 40 MB optimized background or use a fullscreen-only override */
  customShareMain: boolean;
  customMediaUrl: string;
  customMediaKind: "image" | "video";
  /** Optional opt-in quick-access buttons in the Fullscreen Player top bar (default off to keep top bar clean) */
  showTopBarBackdropButton: boolean;
  showTopBarVisualizerButton: boolean;
}

export interface FullscreenBackdropCapabilities extends BackdropCapabilities {
  animated: boolean;
}

const FULLSCREEN_BACKDROP_KEY = "gamify_fullscreen_backdrop_v1";

const VALID_FULLSCREEN_MODES = new Set<string>([
  "default",
  "album",
  "reactive",
  "songtext",
  "myxer",
  "color",
  "custom",
]);
const VALID_ALBUM_STYLES = new Set<string>(["album-aurora", "album-mesh", "cover-art"]);
const VALID_REACTIVE_STYLES = new Set<string>([
  "eq-bars",
  "eq-mirror",
  "beat-pulse",
  "milkdrop",
  "radial-halo",
  "reactive-aurora",
  "synthwave-grid",
]);
const VALID_SHADER_PRESETS = new Set<string>([
  "plasma-vortex",
  "neon-tunnel",
  "solar-mandala",
  "cyber-grid",
  "liquid-aurora",
  "fractal-pulse",
]);

const DEFAULT_FULLSCREEN_BACKDROP_PREFS: FullscreenBackdropPrefs = {
  mode: "default",
  albumStyle: "album-aurora",
  reactiveStyle: "beat-pulse",
  shaderPreset: "plasma-vortex",
  intensity: 0.85,
  brightness: 1.0,
  blur: 0,
  songtextIncludeLyrics: true,
  colorPrimary: "#1e1b4b",
  colorSecondary: "#581c87",
  colorUseGradient: true,
  customShareMain: true,
  customMediaUrl: "",
  customMediaKind: "image",
  showTopBarBackdropButton: false,
  showTopBarVisualizerButton: false,
};

export function getFullscreenBackdropCapabilities(
  prefs: Pick<FullscreenBackdropPrefs, "mode" | "albumStyle" | "customShareMain" | "customMediaKind">
): FullscreenBackdropCapabilities {
  switch (prefs.mode) {
    case "default":
      return { brightness: true, transparency: true, blur: false, animated: false };
    case "album":
      if (prefs.albumStyle === "cover-art") {
        return { brightness: true, transparency: true, blur: true, animated: false };
      }
      return {
        brightness: true,
        transparency: true,
        blur: false,
        animated: prefs.albumStyle === "album-aurora",
      };
    case "reactive":
      return { brightness: true, transparency: true, blur: true, animated: true };
    case "songtext":
      return { brightness: true, transparency: true, blur: true, animated: true };
    case "myxer":
      return { brightness: true, transparency: true, blur: true, animated: true };
    case "color":
      return { brightness: true, transparency: true, blur: false, animated: false };
    case "custom": {
      const effectiveKind = prefs.customShareMain
        ? loadBackdropPrefs().customMediaKind
        : prefs.customMediaKind;
      return {
        brightness: true,
        transparency: true,
        blur: true,
        animated: effectiveKind === "video",
      };
    }
  }
}

let cachedFullscreenBackdropPrefs: FullscreenBackdropPrefs | null = null;
const fullscreenBackdropListeners = new Set<() => void>();

export function loadFullscreenBackdropPrefs(): FullscreenBackdropPrefs {
  if (cachedFullscreenBackdropPrefs) return cachedFullscreenBackdropPrefs;
  if (typeof localStorage === "undefined") return DEFAULT_FULLSCREEN_BACKDROP_PREFS;
  try {
    const raw = localStorage.getItem(FULLSCREEN_BACKDROP_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<FullscreenBackdropPrefs>;
      cachedFullscreenBackdropPrefs = {
        mode:
          parsed.mode && VALID_FULLSCREEN_MODES.has(parsed.mode)
            ? (parsed.mode as FullscreenBackdropMode)
            : DEFAULT_FULLSCREEN_BACKDROP_PREFS.mode,
        albumStyle:
          parsed.albumStyle && VALID_ALBUM_STYLES.has(parsed.albumStyle)
            ? (parsed.albumStyle as FullscreenAlbumStyle)
            : DEFAULT_FULLSCREEN_BACKDROP_PREFS.albumStyle,
        reactiveStyle:
          parsed.reactiveStyle && VALID_REACTIVE_STYLES.has(parsed.reactiveStyle)
            ? (parsed.reactiveStyle as FullscreenReactiveStyle)
            : DEFAULT_FULLSCREEN_BACKDROP_PREFS.reactiveStyle,
        shaderPreset:
          parsed.shaderPreset && VALID_SHADER_PRESETS.has(parsed.shaderPreset)
            ? (parsed.shaderPreset as ShaderPresetId)
            : DEFAULT_FULLSCREEN_BACKDROP_PREFS.shaderPreset,
        intensity:
          typeof parsed.intensity === "number" && Number.isFinite(parsed.intensity)
            ? Math.min(1, Math.max(0.15, parsed.intensity))
            : DEFAULT_FULLSCREEN_BACKDROP_PREFS.intensity,
        brightness:
          typeof parsed.brightness === "number" && Number.isFinite(parsed.brightness)
            ? Math.min(1.8, Math.max(0.3, parsed.brightness))
            : DEFAULT_FULLSCREEN_BACKDROP_PREFS.brightness,
        blur:
          typeof parsed.blur === "number" && Number.isFinite(parsed.blur)
            ? Math.min(40, Math.max(0, parsed.blur))
            : DEFAULT_FULLSCREEN_BACKDROP_PREFS.blur,
        songtextIncludeLyrics:
          typeof parsed.songtextIncludeLyrics === "boolean"
            ? parsed.songtextIncludeLyrics
            : DEFAULT_FULLSCREEN_BACKDROP_PREFS.songtextIncludeLyrics,
        colorPrimary: normalizeHex(
          parsed.colorPrimary ?? "",
          DEFAULT_FULLSCREEN_BACKDROP_PREFS.colorPrimary
        ),
        colorSecondary: normalizeHex(
          parsed.colorSecondary ?? "",
          DEFAULT_FULLSCREEN_BACKDROP_PREFS.colorSecondary
        ),
        colorUseGradient:
          typeof parsed.colorUseGradient === "boolean"
            ? parsed.colorUseGradient
            : DEFAULT_FULLSCREEN_BACKDROP_PREFS.colorUseGradient,
        customShareMain:
          typeof parsed.customShareMain === "boolean"
            ? parsed.customShareMain
            : DEFAULT_FULLSCREEN_BACKDROP_PREFS.customShareMain,
        customMediaUrl: sanitizeBackdropMediaUrl(parsed.customMediaUrl),
        customMediaKind: parsed.customMediaKind === "video" ? "video" : "image",
        showTopBarBackdropButton:
          typeof parsed.showTopBarBackdropButton === "boolean"
            ? parsed.showTopBarBackdropButton
            : DEFAULT_FULLSCREEN_BACKDROP_PREFS.showTopBarBackdropButton,
        showTopBarVisualizerButton:
          typeof parsed.showTopBarVisualizerButton === "boolean"
            ? parsed.showTopBarVisualizerButton
            : DEFAULT_FULLSCREEN_BACKDROP_PREFS.showTopBarVisualizerButton,
      };
      return cachedFullscreenBackdropPrefs;
    }
  } catch {
    // ignore
  }
  cachedFullscreenBackdropPrefs = DEFAULT_FULLSCREEN_BACKDROP_PREFS;
  return cachedFullscreenBackdropPrefs;
}

export function setFullscreenBackdropPrefs(
  patch: Partial<FullscreenBackdropPrefs>
): FullscreenBackdropPrefs {
  const prev = loadFullscreenBackdropPrefs();
  const next: FullscreenBackdropPrefs = {
    mode:
      patch.mode && VALID_FULLSCREEN_MODES.has(patch.mode) ? patch.mode : prev.mode,
    albumStyle:
      patch.albumStyle && VALID_ALBUM_STYLES.has(patch.albumStyle)
        ? patch.albumStyle
        : prev.albumStyle,
    reactiveStyle:
      patch.reactiveStyle && VALID_REACTIVE_STYLES.has(patch.reactiveStyle)
        ? patch.reactiveStyle
        : prev.reactiveStyle,
    shaderPreset:
      patch.shaderPreset && VALID_SHADER_PRESETS.has(patch.shaderPreset)
        ? patch.shaderPreset
        : prev.shaderPreset,
    intensity:
      typeof patch.intensity === "number" && Number.isFinite(patch.intensity)
        ? Math.min(1, Math.max(0.15, patch.intensity))
        : prev.intensity,
    brightness:
      typeof patch.brightness === "number" && Number.isFinite(patch.brightness)
        ? Math.min(1.8, Math.max(0.3, patch.brightness))
        : prev.brightness,
    blur:
      typeof patch.blur === "number" && Number.isFinite(patch.blur)
        ? Math.min(40, Math.max(0, patch.blur))
        : prev.blur,
    songtextIncludeLyrics:
      typeof patch.songtextIncludeLyrics === "boolean"
        ? patch.songtextIncludeLyrics
        : prev.songtextIncludeLyrics,
    colorPrimary: patch.colorPrimary
      ? normalizeHex(patch.colorPrimary, prev.colorPrimary)
      : prev.colorPrimary,
    colorSecondary: patch.colorSecondary
      ? normalizeHex(patch.colorSecondary, prev.colorSecondary)
      : prev.colorSecondary,
    colorUseGradient:
      typeof patch.colorUseGradient === "boolean"
        ? patch.colorUseGradient
        : prev.colorUseGradient,
    customShareMain:
      typeof patch.customShareMain === "boolean"
        ? patch.customShareMain
        : prev.customShareMain,
    customMediaUrl:
      typeof patch.customMediaUrl === "string"
        ? sanitizeBackdropMediaUrl(patch.customMediaUrl)
        : prev.customMediaUrl,
    customMediaKind:
      patch.customMediaKind === "video" || patch.customMediaKind === "image"
        ? patch.customMediaKind
        : prev.customMediaKind,
    showTopBarBackdropButton:
      typeof patch.showTopBarBackdropButton === "boolean"
        ? patch.showTopBarBackdropButton
        : prev.showTopBarBackdropButton,
    showTopBarVisualizerButton:
      typeof patch.showTopBarVisualizerButton === "boolean"
        ? patch.showTopBarVisualizerButton
        : prev.showTopBarVisualizerButton,
  };
  cachedFullscreenBackdropPrefs = next;
  try {
    localStorage.setItem(FULLSCREEN_BACKDROP_KEY, JSON.stringify(next));
  } catch {
    // ignore quota errors
  }
  fullscreenBackdropListeners.forEach((fn) => fn());
  return next;
}

export function subscribeFullscreenBackdropPrefs(listener: () => void): () => void {
  fullscreenBackdropListeners.add(listener);
  return () => fullscreenBackdropListeners.delete(listener);
}
