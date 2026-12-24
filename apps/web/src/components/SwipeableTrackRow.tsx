import { useEffect, useRef, useState, type ReactNode } from "react";
import { ListPlus, ListStart } from "lucide-react";
import { notify } from "../store/useToastStore";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";

const HOLD_ARM_MS = 220;
const LONG_PRESS_MENU_MS = 550;
const SWIPE_COMMIT_PX = 68;
const SWIPE_MAX_PX = 124;
const MOVE_CANCEL_BEFORE_ARM_PX = 10;

export interface SwipeableTrackRowProps {
  track: Track;
  children?: ReactNode;
  className?: string;
  disabled?: boolean;
  onLongPressContextMenu?: (x: number, y: number) => void;
}

function vibrateLight(ms = 12): void {
  if (typeof navigator !== "undefined" && "vibrate" in navigator) {
    try {
      navigator.vibrate(ms);
    } catch {
      // ignore unsupported vibration
    }
  }
}

/**
 * Hold-then-swipe track row wrapper:
 * - Hold ~220ms -> subtle haptic + lift/glow arms horizontal swipe mode.
 *   - Swipe right (>= 68px) -> Play Next
 *   - Swipe left  (<= -68px) -> Add to Queue
 * - Hold ~550ms without swiping -> opens track context menu.
 * - Normal quick scrolls pass straight through with zero scroll interference.
 */
export function SwipeableTrackRow({
  track,
  children,
  className = "",
  disabled = false,
  onLongPressContextMenu,
}: SwipeableTrackRowProps) {
  const playNext = useEmifyStore((s) => s.playNext);
  const addToQueue = useEmifyStore((s) => s.addToQueue);

  const [armed, setArmed] = useState(false);
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);

  const stateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    armed: boolean;
    swiping: boolean;
    dx: number;
    hapticCommitted: boolean;
    menuOpened: boolean;
  } | null>(null);

  const armTimerRef = useRef<number | null>(null);
  const menuTimerRef = useRef<number | null>(null);
  const suppressClickUntilRef = useRef(0);

  const clearTimers = () => {
    if (armTimerRef.current !== null) {
      window.clearTimeout(armTimerRef.current);
      armTimerRef.current = null;
    }
    if (menuTimerRef.current !== null) {
      window.clearTimeout(menuTimerRef.current);
      menuTimerRef.current = null;
    }
  };

  useEffect(() => clearTimers, []);

  const resetGesture = () => {
    clearTimers();
    stateRef.current = null;
    setArmed(false);
    setDragging(false);
    setDx(0);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    // Ignore non-primary mouse buttons and interactive child controls
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, input, a, [data-no-swipe='true']")) return;

    clearTimers();
    const startX = e.clientX;
    const startY = e.clientY;
    stateRef.current = {
      pointerId: e.pointerId,
      startX,
      startY,
      armed: false,
      swiping: false,
      dx: 0,
      hapticCommitted: false,
      menuOpened: false,
    };

    const el = e.currentTarget;
    armTimerRef.current = window.setTimeout(() => {
      armTimerRef.current = null;
      const st = stateRef.current;
      if (!st || st.pointerId !== e.pointerId) return;
      st.armed = true;
      setArmed(true);
      vibrateLight(10);
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // ignore in synthetic environments
      }
    }, HOLD_ARM_MS);

    if (onLongPressContextMenu) {
      menuTimerRef.current = window.setTimeout(() => {
        menuTimerRef.current = null;
        const st = stateRef.current;
        if (!st || st.pointerId !== e.pointerId || st.swiping || Math.abs(st.dx) > 10) return;
        st.menuOpened = true;
        suppressClickUntilRef.current = Date.now() + 450;
        vibrateLight(18);
        try {
          el.releasePointerCapture(e.pointerId);
        } catch {
          // ignore
        }
        resetGesture();
        onLongPressContextMenu(startX, startY);
      }, LONG_PRESS_MENU_MS);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = stateRef.current;
    if (!st || st.pointerId !== e.pointerId) return;

    const rawDx = e.clientX - st.startX;
    const rawDy = e.clientY - st.startY;

    if (!st.armed) {
      // Natural immediate horizontal swipe (no hold required) when clearly horizontal
      if (Math.abs(rawDx) > 14 && Math.abs(rawDx) > Math.abs(rawDy) * 1.35) {
        clearTimers();
        st.armed = true;
        st.swiping = true;
        setArmed(true);
        setDragging(true);
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore in synthetic environments
        }
      } else if (Math.abs(rawDy) > MOVE_CANCEL_BEFORE_ARM_PX) {
        // Vertical scroll -> immediately cancel timers and let native scrolling take over
        clearTimers();
        stateRef.current = null;
        return;
      } else {
        return;
      }
    }

    if (!st.swiping) {
      if (Math.abs(rawDx) > 8 && Math.abs(rawDx) >= Math.abs(rawDy)) {
        st.swiping = true;
        setDragging(true);
        if (menuTimerRef.current !== null) {
          window.clearTimeout(menuTimerRef.current);
          menuTimerRef.current = null;
        }
      } else if (Math.abs(rawDy) > 18) {
        // Vertical drag cancels armed swipe
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          // ignore
        }
        resetGesture();
        return;
      } else {
        return;
      }
    }

    // Rubber-band beyond threshold
    const clamped = Math.max(-SWIPE_MAX_PX, Math.min(SWIPE_MAX_PX, rawDx * 0.86));
    st.dx = clamped;
    setDx(clamped);

    if (!st.hapticCommitted && Math.abs(clamped) >= SWIPE_COMMIT_PX) {
      st.hapticCommitted = true;
      vibrateLight(14);
    } else if (st.hapticCommitted && Math.abs(clamped) < SWIPE_COMMIT_PX - 12) {
      st.hapticCommitted = false;
    }
  };

  const handlePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = stateRef.current;
    if (!st || st.pointerId !== e.pointerId) return;

    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    const finalDx = st.dx;
    const wasSwiping = st.swiping;
    const wasArmed = st.armed;
    resetGesture();

    if (wasSwiping) {
      suppressClickUntilRef.current = Date.now() + 380;
      if (finalDx >= SWIPE_COMMIT_PX) {
        playNext(track);
        notify(`Playing "${track.title}" next`);
      } else if (finalDx <= -SWIPE_COMMIT_PX) {
        addToQueue(track);
        notify(`Added "${track.title}" to queue`);
      }
    } else if (wasArmed) {
      // Brief hold released without swiping — suppress accidental playback tap
      suppressClickUntilRef.current = Date.now() + 260;
    }
  };

  const handleClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (Date.now() < suppressClickUntilRef.current) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const rightActive = dx > 12;
  const leftActive = dx < -12;
  const rightCommitted = dx >= SWIPE_COMMIT_PX;
  const leftCommitted = dx <= -SWIPE_COMMIT_PX;

  return (
    <div
      className={`relative overflow-hidden rounded-xl ${className}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onClickCapture={handleClickCapture}
    >
      {/* Underlying swipe action rail */}
      {(armed || dragging || dx !== 0) && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 flex items-center justify-between px-4 text-xs font-semibold"
        >
          <div
            className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 transition-all duration-150 ${
              rightCommitted
                ? "scale-105 bg-emerald-500/30 text-emerald-200 shadow-sm shadow-emerald-500/20"
                : rightActive
                  ? "bg-emerald-500/15 text-emerald-300/90"
                  : "opacity-35 text-emerald-300/60"
            }`}
          >
            <ListStart className="h-4 w-4" />
            <span>Play Next</span>
          </div>
          <div
            className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 transition-all duration-150 ${
              leftCommitted
                ? "scale-105 bg-indigo-500/30 text-indigo-100 shadow-sm shadow-indigo-500/20"
                : leftActive
                  ? "bg-indigo-500/15 text-indigo-200/90"
                  : "opacity-35 text-indigo-300/60"
            }`}
          >
            <span>Last in Queue</span>
            <ListPlus className="h-4 w-4" />
          </div>
        </div>
      )}

      {/* Foreground track content */}
      <div
        style={{
          transform: `translate3d(${dx}px, 0, 0)${armed && !dragging ? " scale(1.012)" : ""}`,
          transition: dragging
            ? "none"
            : "transform 240ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 180ms ease, background-color 180ms ease",
          touchAction: armed ? "none" : "pan-y",
        }}
        className={`relative will-change-transform ${
          armed
            ? "rounded-xl bg-[#161826]/95 shadow-lg shadow-indigo-950/50 ring-1 ring-indigo-400/45"
            : ""
        }`}
      >
        {children}
      </div>
    </div>
  );
}
