export type GamifyThemeMode = "dark" | "oled" | "light";
export type GamifyAccentColor = "violet" | "sky" | "emerald" | "rose" | "amber";

const THEME_MODE_KEY = "gamify_theme_mode_v1";
const ACCENT_COLOR_KEY = "gamify_accent_color_v1";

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

export const ACCENT_PALETTES: Record<GamifyAccentColor, AccentPalette> = {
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
    if (raw === "dark" || raw === "oled" || raw === "light") return raw;
  } catch {
    // ignore
  }
  return "dark";
}

export function loadAccentColor(): GamifyAccentColor {
  if (typeof localStorage === "undefined") return "violet";
  try {
    const raw = localStorage.getItem(ACCENT_COLOR_KEY);
    if (raw && raw in ACCENT_PALETTES) return raw as GamifyAccentColor;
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
  root.dataset.theme = mode;
  root.dataset.accent = accent;
  root.style.colorScheme = mode === "light" ? "light" : "dark";

  const palette = ACCENT_PALETTES[accent] ?? ACCENT_PALETTES.violet;
  root.style.setProperty("--gamify-accent", palette.hex);
  root.style.setProperty("--gamify-accent-soft", palette.soft);
  root.style.setProperty("--gamify-accent-glow", palette.glow);

  // Bind Tailwind v4 --color-violet-* tokens directly so every violet-* utility
  // (buttons, hearts, focus rings, active tabs, sliders, selection bars) re-themes natively!
  const steps = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950] as const;
  for (const step of steps) {
    const value =
      mode === "light" && (step === 200 || step === 300 || step === 400)
        ? palette.lightText[step]
        : palette.scale[step];
    root.style.setProperty(`--color-violet-${step}`, value);
  }
  // Keep purple-* accent companions aligned too
  root.style.setProperty("--color-purple-300", mode === "light" ? palette.lightText[300] : palette.scale[300]);
  root.style.setProperty("--color-purple-400", mode === "light" ? palette.lightText[400] : palette.scale[400]);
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
