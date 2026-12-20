import { useCallback, useEffect, useRef, useState } from "react";
import { Minus, Plus } from "lucide-react";

export const MAX_SLEEP_MINUTES = 720; // 12 hours — effectively infinite for sleep sessions

/**
 * Velocity-to-step curve for the infinite Sleep Timer slider:
 * - Slow/normal drag (< 420 px/s) → 1 min precision
 * - Medium swipe (420–1250 px/s) → 5 min steps
 * - Fast flick (>= 1250 px/s) → 15 min steps
 */
export function computeSleepVelocityStep(speedPxPerSec: number): 1 | 5 | 15 {
  const abs = Math.abs(speedPxPerSec);
  if (abs >= 1250) return 15;
  if (abs >= 420) return 5;
  return 1;
}

export function computeWheelVelocityStep(absDelta: number, elapsedMs: number): 1 | 5 | 15 {
  const safeDt = Math.max(12, elapsedMs);
  const velocity = (absDelta / safeDt) * 1000;
  if (absDelta >= 240 || velocity >= 2600 || safeDt < 28) return 15;
  if (absDelta >= 110 || velocity >= 1000 || safeDt < 85) return 5;
  return 1;
}

export function applySteppedSleepMinutes(
  currentMinutes: number,
  direction: 1 | -1,
  step: 1 | 5 | 15
): number {
  const cur = Math.max(0, Math.min(MAX_SLEEP_MINUTES, Math.round(currentMinutes)));
  if (step === 1) {
    return Math.max(0, Math.min(MAX_SLEEP_MINUTES, cur + direction));
  }
  if (direction > 0) {
    const next = Math.floor(cur / step) * step + step;
    return Math.min(MAX_SLEEP_MINUTES, next);
  }
  const prev = Math.ceil(cur / step) * step - step;
  return Math.max(0, prev);
}

export function formatSleepMinutes(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return "Off";
  const m = Math.round(minutes);
  if (m < 60) return `${m}m`;
  const hrs = Math.floor(m / 60);
  const rem = m % 60;
  return rem === 0 ? `${hrs}h` : `${hrs}h ${rem.toString().padStart(2, "0")}m`;
}

interface InfiniteSleepSliderProps {
  minutes: number;
  sleepAfterTrack: boolean;
  onChangeMinutes: (minutes: number | null) => void;
  onSelectEndOfTrack: () => void;
}

export function InfiniteSleepSlider({
  minutes,
  sleepAfterTrack,
  onChangeMinutes,
  onSelectEndOfTrack,
}: InfiniteSleepSliderProps) {
  const [activeStep, setActiveStep] = useState<1 | 5 | 15 | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [rulerOffsetPx, setRulerOffsetPx] = useState(0);

  const minutesRef = useRef(minutes);
  minutesRef.current = minutes;

  const dragRef = useRef<{
    pointerId: number;
    lastX: number;
    lastTime: number;
    accumPx: number;
    smoothSpeed: number;
  } | null>(null);
  const lastWheelAtRef = useRef(0);
  const badgeTimerRef = useRef<number | null>(null);

  const flashStepBadge = useCallback((step: 1 | 5 | 15) => {
    setActiveStep(step);
    if (badgeTimerRef.current !== null) {
      window.clearTimeout(badgeTimerRef.current);
    }
    badgeTimerRef.current = window.setTimeout(() => {
      setActiveStep(null);
      badgeTimerRef.current = null;
    }, 900);
  }, []);

  useEffect(() => {
    return () => {
      if (badgeTimerRef.current !== null) {
        window.clearTimeout(badgeTimerRef.current);
      }
    };
  }, []);

  const commitMinutes = useCallback(
    (next: number) => {
      const clamped = Math.max(0, Math.min(MAX_SLEEP_MINUTES, Math.round(next)));
      minutesRef.current = clamped;
      onChangeMinutes(clamped > 0 ? clamped : null);
    },
    [onChangeMinutes]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    dragRef.current = {
      pointerId: e.pointerId,
      lastX: e.clientX,
      lastTime: performance.now(),
      accumPx: 0,
      smoothSpeed: 0,
    };
    setIsDragging(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore in jsdom
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const now = performance.now();
    const dx = e.clientX - d.lastX;
    const dt = Math.max(8, now - d.lastTime);
    const instantSpeed = (Math.abs(dx) / dt) * 1000;
    d.smoothSpeed = d.smoothSpeed === 0 ? instantSpeed : d.smoothSpeed * 0.55 + instantSpeed * 0.45;
    d.lastX = e.clientX;
    d.lastTime = now;
    d.accumPx += dx;

    setRulerOffsetPx((prev) => prev + dx);

    const PX_PER_TICK = 22;
    if (Math.abs(d.accumPx) >= PX_PER_TICK) {
      const ticks = Math.trunc(d.accumPx / PX_PER_TICK);
      d.accumPx -= ticks * PX_PER_TICK;
      const step = computeSleepVelocityStep(d.smoothSpeed);
      flashStepBadge(step);
      const dir: 1 | -1 = ticks < 0 ? 1 : -1;
      let nextVal = minutesRef.current;
      const count = Math.min(3, Math.abs(ticks));
      for (let i = 0; i < count; i++) {
        nextVal = applySteppedSleepMinutes(nextVal, dir, step);
      }
      commitMinutes(nextVal);
    }
  };

  const handlePointerUpOrCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setIsDragging(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const now = performance.now();
    const dt = lastWheelAtRef.current > 0 ? now - lastWheelAtRef.current : 250;
    lastWheelAtRef.current = now;

    const rawDelta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : -e.deltaY;
    if (rawDelta === 0) return;
    const dir: 1 | -1 = rawDelta > 0 ? 1 : -1;
    const step = computeWheelVelocityStep(Math.abs(rawDelta), dt);
    flashStepBadge(step);
    setRulerOffsetPx((prev) => prev + dir * 14);
    const nextVal = applySteppedSleepMinutes(minutesRef.current, dir, step);
    commitMinutes(nextVal);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step: 1 | 5 | 15 = e.shiftKey ? 15 : 1;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      flashStepBadge(step);
      commitMinutes(applySteppedSleepMinutes(minutesRef.current, 1, step));
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      flashStepBadge(step);
      commitMinutes(applySteppedSleepMinutes(minutesRef.current, -1, step));
    } else if (e.key === "Home" || e.key === "Backspace" || e.key === "Delete") {
      e.preventDefault();
      commitMinutes(0);
    }
  };

  const isOff = !sleepAfterTrack && minutes <= 0;
  const readoutLabel =
    minutes > 0 && sleepAfterTrack
      ? `${formatSleepMinutes(minutes)} + End`
      : sleepAfterTrack
        ? "End of Track"
        : formatSleepMinutes(minutes);

  return (
    <div className="space-y-2.5" data-testid="infinite-sleep-slider">
      {/* Quick Mode Pills: Off · Finish Track Modifier */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          aria-pressed={isOff}
          onClick={() => commitMinutes(0)}
          className={`min-h-[44px] min-w-[44px] rounded-lg px-3 py-1 text-[11px] font-semibold outline-none transition focus-visible:ring-1 focus-visible:ring-violet-400/60 xl:min-h-[32px] ${
            isOff
              ? "bg-violet-500/25 text-violet-100 ring-1 ring-violet-400/45"
              : "bg-white/[0.05] text-zinc-400 hover:bg-white/[0.1] hover:text-zinc-200"
          }`}
        >
          Off
        </button>
        <button
          type="button"
          aria-pressed={sleepAfterTrack}
          onClick={onSelectEndOfTrack}
          title="Finish the current track with a smooth fade-out even after the timer expires"
          className={`min-h-[44px] min-w-[44px] rounded-lg px-3 py-1 text-[11px] font-semibold outline-none transition focus-visible:ring-1 focus-visible:ring-violet-400/60 xl:min-h-[32px] ${
            sleepAfterTrack
              ? "bg-violet-500/25 text-violet-100 ring-1 ring-violet-400/45"
              : "bg-white/[0.05] text-zinc-400 hover:bg-white/[0.1] hover:text-zinc-200"
          }`}
        >
          End of Track
        </button>
        {activeStep && (
          <span
            data-testid="sleep-velocity-badge"
            className="ml-auto rounded-md border border-violet-400/35 bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-violet-200"
          >
            ±{activeStep}m
          </span>
        )}
      </div>

      {/* Infinite Velocity-Sensitive Tactile Ruler Dial */}
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-label="Decrease sleep timer"
          onClick={() => {
            flashStepBadge(1);
            commitMinutes(applySteppedSleepMinutes(minutesRef.current, -1, 1));
          }}
          className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.04] text-zinc-300 transition hover:border-violet-400/40 hover:bg-white/[0.09] hover:text-white xl:min-h-[36px] xl:min-w-[36px]"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>

        <div
          role="slider"
          tabIndex={0}
          aria-label="Sleep Timer infinite slider"
          aria-valuemin={0}
          aria-valuemax={MAX_SLEEP_MINUTES}
          aria-valuenow={minutes}
          aria-valuetext={readoutLabel}
          data-testid="sleep-ruler-dial"
          title="Drag or scroll slowly (±1m), medium (±5m), or fast (±15m) · Double-click to reset"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUpOrCancel}
          onPointerCancel={handlePointerUpOrCancel}
          onWheel={handleWheel}
          onDoubleClick={() => commitMinutes(0)}
          onKeyDown={handleKeyDown}
          className={`relative flex h-11 flex-1 touch-none select-none items-center justify-center overflow-hidden rounded-xl border outline-none transition focus-visible:ring-2 focus-visible:ring-violet-400/50 ${
            isDragging
              ? "cursor-grabbing border-violet-400/60 bg-violet-500/15"
              : minutes > 0
                ? "cursor-grab border-violet-400/35 bg-black/35 hover:border-violet-400/50"
                : "cursor-grab border-white/[0.09] bg-black/30 hover:border-white/20"
          }`}
        >
          {/* Infinite scrolling tick-mark ruler */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 opacity-45"
            style={{
              backgroundImage:
                "repeating-linear-gradient(to right, rgba(167,139,250,0.65) 0 1px, transparent 1px 10px, rgba(255,255,255,0.22) 10px 11px, transparent 11px 20px, rgba(255,255,255,0.22) 20px 21px, transparent 21px 30px, rgba(255,255,255,0.22) 30px 31px, transparent 31px 40px, rgba(255,255,255,0.22) 40px 41px, transparent 41px 50px)",
              backgroundPositionX: `${Math.round(rulerOffsetPx - minutes * 10)}px`,
              maskImage:
                "linear-gradient(to right, transparent 0%, black 18%, black 82%, transparent 100%)",
              WebkitMaskImage:
                "linear-gradient(to right, transparent 0%, black 18%, black 82%, transparent 100%)",
            }}
          />

          {/* Center needle */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-1 left-1/2 w-[2px] -translate-x-1/2 rounded-full bg-violet-400/80 shadow-[0_0_8px_rgba(167,139,250,0.85)]"
          />

          {/* Live Readout Pill */}
          <span
            data-testid="sleep-ruler-readout"
            className="relative z-10 rounded-lg border border-white/10 bg-[#151621]/90 px-2.5 py-0.5 font-mono text-xs font-bold text-white shadow-sm"
          >
            {readoutLabel}
          </span>
        </div>

        <button
          type="button"
          aria-label="Increase sleep timer"
          onClick={() => {
            flashStepBadge(1);
            commitMinutes(applySteppedSleepMinutes(minutesRef.current, 1, 1));
          }}
          className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.04] text-zinc-300 transition hover:border-violet-400/40 hover:bg-white/[0.09] hover:text-white xl:min-h-[36px] xl:min-w-[36px]"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      <p className="text-[10px] text-zinc-500">
        Drag or scroll slowly (<span className="text-zinc-300">1m</span>) · medium (
        <span className="text-zinc-300">5m</span>) · fast (<span className="text-zinc-300">15m</span>
        ) · Double-click to reset
      </p>
    </div>
  );
}
