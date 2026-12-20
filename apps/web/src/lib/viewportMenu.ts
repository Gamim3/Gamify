/**
 * Shared viewport detection & menu clamping helpers so context menus and
 * popovers never render off-screen on Android, phones, foldables, or desktop.
 */

export function isTouchSheetViewport(): boolean {
  if (typeof window === "undefined") return false;
  const vw = window.visualViewport?.width ?? window.innerWidth;
  const vh = window.visualViewport?.height ?? window.innerHeight;
  const coarse = Boolean(window.matchMedia?.("(pointer: coarse)")?.matches);
  const isAndroidUa =
    typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent || "");

  // Always use bottom action sheets on phones, landscape phones, or Android coarse touch screens
  if (vw < 768) return true;
  if (coarse && (vh <= 600 || isAndroidUa)) return true;
  return false;
}

export interface ClampedMenuPosition {
  left: number;
  top: number;
  maxHeight: number;
  maxWidth: number;
}

export function computeClampedMenuPosition(
  anchorX: number,
  anchorY: number,
  measuredWidth: number,
  measuredHeight: number,
  margin = 10
): ClampedMenuPosition {
  if (typeof window === "undefined") {
    return { left: margin, top: margin, maxHeight: 520, maxWidth: 320 };
  }

  const vv = window.visualViewport;
  const offsetLeft = vv?.offsetLeft ?? 0;
  const offsetTop = vv?.offsetTop ?? 0;
  const vw = vv?.width ?? window.innerWidth;
  const vh = vv?.height ?? window.innerHeight;

  const maxWidth = Math.max(200, vw - margin * 2);
  const effectiveW = Math.min(measuredWidth, maxWidth);

  // Horizontal: prefer anchorX, flip left if overflowing right edge, clamp strictly
  let desiredLeft = anchorX;
  if (desiredLeft + effectiveW > offsetLeft + vw - margin) {
    desiredLeft = anchorX - effectiveW;
  }
  const minLeft = offsetLeft + margin;
  const maxLeft = Math.max(minLeft, offsetLeft + vw - effectiveW - margin);
  const left = Math.max(minLeft, Math.min(desiredLeft, maxLeft));

  // Vertical: prefer below anchorY, flip above if more room above, clamp strictly
  const availableBelow = offsetTop + vh - anchorY - margin;
  const availableAbove = anchorY - offsetTop - margin;
  let desiredTop = anchorY;
  if (measuredHeight > availableBelow && availableAbove > availableBelow) {
    desiredTop = anchorY - measuredHeight;
  }

  const minTop = offsetTop + margin;
  const cappedH = Math.min(measuredHeight, vh - margin * 2);
  const maxTop = Math.max(minTop, offsetTop + vh - cappedH - margin);
  const top = Math.max(minTop, Math.min(desiredTop, maxTop));
  const maxHeight = Math.max(160, offsetTop + vh - top - margin);

  return { left, top, maxHeight, maxWidth };
}
