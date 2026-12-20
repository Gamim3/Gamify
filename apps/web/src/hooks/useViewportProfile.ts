import { useEffect, useState } from "react";

export type ViewportPosture =
  | "cover"
  | "phone"
  | "foldable_unfolded"
  | "tablet"
  | "desktop";

export interface ViewportProfile {
  width: number;
  height: number;
  posture: ViewportPosture;
  isTouch: boolean;
  isFoldable: boolean;
  segmentsCount: number;
  isDualPane: boolean;
  isCompact: boolean;
}

interface ViewportSegmentRect {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

interface WindowViewportApi {
  segments?: readonly ViewportSegmentRect[];
  addEventListener?: (type: string, listener: EventListener) => void;
  removeEventListener?: (type: string, listener: EventListener) => void;
}

interface DevicePostureApi {
  type?: string;
  addEventListener?: (type: string, listener: EventListener) => void;
  removeEventListener?: (type: string, listener: EventListener) => void;
}

type WindowWithFoldableApis = Window & {
  viewport?: WindowViewportApi;
};

type NavigatorWithPosture = Navigator & {
  devicePosture?: DevicePostureApi;
};

function safeMatchMedia(win: Window, query: string): boolean {
  if (typeof win.matchMedia !== "function") return false;
  try {
    return Boolean(win.matchMedia(query)?.matches);
  } catch {
    return false;
  }
}

export function resolveViewportPosture(
  width: number,
  segmentsCount: number,
  height?: number
): ViewportPosture {
  if (width <= 360) return "cover";
  // Landscape phones (e.g. 844x390, 915x412, 932x430) have width 740-960px
  // but short landscape height <= 540px; never misclassify them as unfolded foldables/tablets.
  if (
    typeof height === "number" &&
    Number.isFinite(height) &&
    height > 0 &&
    height <= 540 &&
    width > height &&
    segmentsCount < 2
  ) {
    return "phone";
  }
  if (width < 740) return "phone";
  if (segmentsCount >= 2 && width < 1280) return "foldable_unfolded";
  if (width >= 740 && width <= 960) return "foldable_unfolded";
  if (width < 1280) return "tablet";
  return "desktop";
}

export function readViewportProfile(win?: Window): ViewportProfile {
  const targetWin = win ?? (typeof window !== "undefined" ? window : undefined);
  if (!targetWin) {
    return {
      width: 1280,
      height: 800,
      posture: "desktop",
      isTouch: false,
      isFoldable: false,
      segmentsCount: 1,
      isDualPane: true,
      isCompact: false,
    };
  }

  const width = Number.isFinite(targetWin.innerWidth) && targetWin.innerWidth > 0
    ? targetWin.innerWidth
    : 1280;
  const height = Number.isFinite(targetWin.innerHeight) && targetWin.innerHeight > 0
    ? targetWin.innerHeight
    : 800;

  const foldableWin = targetWin as WindowWithFoldableApis;
  const segments = foldableWin.viewport?.segments;
  const hasTwoSegmentsMedia = safeMatchMedia(
    targetWin,
    "(horizontal-viewport-segments: 2)"
  );
  const segmentsCount =
    Array.isArray(segments) && segments.length >= 2
      ? segments.length
      : hasTwoSegmentsMedia
        ? 2
        : 1;

  const posture = resolveViewportPosture(width, segmentsCount, height);

  const nav = (typeof navigator !== "undefined" ? navigator : undefined) as
    | NavigatorWithPosture
    | undefined;
  const devicePostureType = nav?.devicePosture?.type;
  const isFoldable =
    segmentsCount >= 2 ||
    posture === "cover" ||
    posture === "foldable_unfolded" ||
    devicePostureType === "folded";

  const isDualPane =
    segmentsCount >= 2 ||
    posture === "foldable_unfolded" ||
    posture === "tablet" ||
    posture === "desktop";

  const isCompact = !isDualPane;

  const coarsePointer = safeMatchMedia(targetWin, "(pointer: coarse)");
  const touchPoints = typeof nav?.maxTouchPoints === "number" ? nav.maxTouchPoints : 0;
  const isTouch = coarsePointer || touchPoints > 0 || width < 1280;

  return {
    width,
    height,
    posture,
    isTouch,
    isFoldable,
    segmentsCount,
    isDualPane,
    isCompact,
  };
}

function profilesEqual(a: ViewportProfile, b: ViewportProfile): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.posture === b.posture &&
    a.isTouch === b.isTouch &&
    a.isFoldable === b.isFoldable &&
    a.segmentsCount === b.segmentsCount &&
    a.isDualPane === b.isDualPane &&
    a.isCompact === b.isCompact
  );
}

export function useViewportProfile(): ViewportProfile {
  const [profile, setProfile] = useState<ViewportProfile>(() => readViewportProfile());

  useEffect(() => {
    if (typeof window === "undefined") return;

    const update = () => {
      const next = readViewportProfile(window);
      setProfile((prev) => (profilesEqual(prev, next) ? prev : next));
    };

    update();
    window.addEventListener("resize", update);

    const segMql =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(horizontal-viewport-segments: 2)")
        : null;
    const ptrMql =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(pointer: coarse)")
        : null;

    segMql?.addEventListener?.("change", update);
    ptrMql?.addEventListener?.("change", update);

    const foldableWin = window as WindowWithFoldableApis;
    foldableWin.viewport?.addEventListener?.("geometrychange", update);

    const nav = (typeof navigator !== "undefined" ? navigator : undefined) as
      | NavigatorWithPosture
      | undefined;
    nav?.devicePosture?.addEventListener?.("change", update);

    return () => {
      window.removeEventListener("resize", update);
      segMql?.removeEventListener?.("change", update);
      ptrMql?.removeEventListener?.("change", update);
      foldableWin.viewport?.removeEventListener?.("geometrychange", update);
      nav?.devicePosture?.removeEventListener?.("change", update);
    };
  }, []);

  return profile;
}
