export type GamifyAppFlavor = "full" | "lite";

const rawFlavor = (
  import.meta as unknown as { env?: { VITE_GAMIFY_FLAVOR?: string } }
).env?.VITE_GAMIFY_FLAVOR;

export const APP_FLAVOR: GamifyAppFlavor = rawFlavor === "lite" ? "lite" : "full";
export const IS_GAMIFY_LITE = APP_FLAVOR === "lite";
export const APP_DISPLAY_NAME = IS_GAMIFY_LITE ? "Gamify Lite" : "Gamify Dev";
export const APP_VERSION = IS_GAMIFY_LITE ? "1.0.0" : "2.8.2-dev";
