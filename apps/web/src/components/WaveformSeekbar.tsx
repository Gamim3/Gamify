import { useMemo, useRef, useState } from "react";
import { generateTrackWaveformBars } from "../lib/parametricEq";
import type { Track } from "../types/music";

function formatShortTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem.toString().padStart(2, "0")}`;
}

export function WaveformSeekbar({
  track,
  currentTime,
  duration,
  onSeek,
  barCount = 68,
  heightClass = "h-10",
}: {
  track: Track | null | undefined;
  currentTime: number;
  duration: number;
  onSeek: (sec: number) => void;
  barCount?: number;
  heightClass?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const [hoverPct, setHoverPct] = useState<number | null>(null);

  const bars = useMemo(
    () => generateTrackWaveformBars(track, barCount),
    [track?.id, track?.title, track?.durationSecs, track?.bpm, barCount]
  );

  const safeDuration = Math.max(1, Number.isFinite(duration) ? duration : 1);
  const progressPct = Math.max(0, Math.min(1, currentTime / safeDuration));

  const pctFromClientX = (clientX: number): number => {
    const el = containerRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    draggingRef.current = true;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore in jsdom
    }
    const pct = pctFromClientX(e.clientX);
    setHoverPct(pct);
    onSeek(pct * safeDuration);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pct = pctFromClientX(e.clientX);
    setHoverPct(pct);
    if (draggingRef.current) {
      onSeek(pct * safeDuration);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  return (
    <div
      ref={containerRef}
      role="slider"
      tabIndex={0}
      aria-label="Waveform seekbar"
      aria-valuemin={0}
      aria-valuemax={Math.round(safeDuration)}
      aria-valuenow={Math.round(currentTime)}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onPointerLeave={() => {
        if (!draggingRef.current) setHoverPct(null);
      }}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight") {
          e.preventDefault();
          onSeek(Math.min(safeDuration, currentTime + 5));
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          onSeek(Math.max(0, currentTime - 5));
        }
      }}
      className={`group relative flex ${heightClass} w-full cursor-pointer select-none items-center gap-[1.5px] py-1 touch-none`}
    >
      {bars.map((amp, idx) => {
        const barPct = (idx + 0.5) / bars.length;
        const isPlayed = barPct <= progressPct;
        const isHoverRange = hoverPct !== null && barPct <= hoverPct && !isPlayed;
        return (
          <div
            key={idx}
            className="flex h-full flex-1 items-center"
            aria-hidden="true"
          >
            <div
              style={{ height: `${Math.max(20, Math.round(amp * 100))}%` }}
              className={`w-full rounded-full transition-colors duration-100 ${
                isPlayed
                  ? "bg-violet-400 group-hover:bg-violet-300"
                  : isHoverRange
                    ? "bg-violet-400/45"
                    : "bg-white/20 group-hover:bg-white/30"
              }`}
            />
          </div>
        );
      })}

      {hoverPct !== null && (
        <div
          style={{ left: `${Math.max(6, Math.min(94, hoverPct * 100))}%` }}
          className="pointer-events-none absolute -top-6 -translate-x-1/2 rounded-md border border-white/15 bg-black/85 px-1.5 py-0.5 font-mono text-[10px] text-white shadow-lg"
        >
          {formatShortTime(hoverPct * safeDuration)}
        </div>
      )}
    </div>
  );
}
