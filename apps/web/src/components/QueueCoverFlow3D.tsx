import { useCallback, useEffect, useRef, useState } from "react";
import { Cast, Heart, Music, Pause, Play } from "lucide-react";
import type { Track } from "../types/music";

interface QueueCoverFlow3DProps {
  tracks: Track[];
  activeIndex: number;
  isPlaying: boolean;
  isTransitioning: boolean;
  autoMixLabel?: string | null;
  expanded?: boolean;
  onSelectIndex: (index: number) => void;
  onToggleStar: (trackId: string) => void;
  onTogglePlay?: () => void;
  onSwipeUp?: () => void;
}

export function QueueCoverFlow3D({
  tracks,
  activeIndex,
  isPlaying,
  isTransitioning,
  autoMixLabel,
  expanded = false,
  onSelectIndex,
  onToggleStar,
  onTogglePlay,
  onSwipeUp,
}: QueueCoverFlow3DProps) {
  const safeIndex = Math.max(0, Math.min(tracks.length - 1, activeIndex));
  const [pos, setPos] = useState(safeIndex);
  const [castLiftY, setCastLiftY] = useState(0);
  const [tapFeedback, setTapFeedback] = useState<"play" | "pause" | null>(null);
  const posRef = useRef(safeIndex);
  const targetRef = useRef(safeIndex);
  const velRef = useRef(0);
  const draggingRef = useRef(false);
  const suppressClickUntilRef = useRef(0);
  const tapFeedbackTimerRef = useRef<number | null>(null);
  const dragStartRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startPos: number;
    lastX: number;
    lastTime: number;
    velX: number;
    axis: "none" | "horizontal" | "vertical";
    captured: boolean;
    moved: boolean;
    liftY: number;
  } | null>(null);
  const rafRef = useRef<number | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [heartPopId, setHeartPopId] = useState<string | null>(null);

  // Smooth spring loop toward targetRef when not dragging
  const startSpring = useCallback(() => {
    if (rafRef.current !== null) return;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;

      if (draggingRef.current) {
        rafRef.current = null;
        return;
      }

      const disp = targetRef.current - posRef.current;
      // Critically damped spring for silky 60fps settling
      const stiffness = 175;
      const damping = 24;
      const accel = stiffness * disp - damping * velRef.current;
      velRef.current += accel * dt;
      posRef.current += velRef.current * dt;

      if (Math.abs(disp) < 0.002 && Math.abs(velRef.current) < 0.005) {
        posRef.current = targetRef.current;
        velRef.current = 0;
        setPos(posRef.current);
        rafRef.current = null;
        return;
      }

      setPos(posRef.current);
      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
  }, []);

  // Glide to new activeIndex whenever track changes externally (next/prev/auto-advance)
  useEffect(() => {
    targetRef.current = safeIndex;
    if (!draggingRef.current) {
      startSpring();
    }
  }, [safeIndex, startSpring]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  const dragPxPerTile = expanded ? 200 : 165;

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement | null)?.closest("button")) return;
    if (tracks.length <= 1 && !onSwipeUp) return;
    const now = performance.now();
    dragStartRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startPos: posRef.current,
      lastX: e.clientX,
      lastTime: now,
      velX: 0,
      axis: "none",
      captured: false,
      moved: false,
      liftY: 0,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStartRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;

    const dxTotal = e.clientX - drag.startX;
    const dyTotal = e.clientY - drag.startY;

    if (drag.axis === "none") {
      if (Math.abs(dxTotal) < 8 && Math.abs(dyTotal) < 8) return;
      if (onSwipeUp && dyTotal < -8 && Math.abs(dyTotal) > Math.abs(dxTotal) * 1.2) {
        drag.axis = "vertical";
        drag.captured = true;
        drag.moved = true;
        try {
          containerRef.current?.setPointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
      } else if (tracks.length > 1 && Math.abs(dxTotal) >= Math.abs(dyTotal)) {
        drag.axis = "horizontal";
        drag.captured = true;
        drag.moved = true;
        draggingRef.current = true;
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        try {
          containerRef.current?.setPointerCapture(e.pointerId);
        } catch {
          // Ignore in synthetic jsdom environments
        }
      } else {
        return;
      }
    }

    if (drag.axis === "vertical") {
      const lift = Math.max(-88, Math.min(0, dyTotal * 0.65));
      drag.liftY = lift;
      setCastLiftY(lift);
      return;
    }

    if (!drag.captured || drag.axis !== "horizontal") return;

    const now = performance.now();
    const dt = Math.max(1, now - drag.lastTime);
    const instantVel = ((e.clientX - drag.lastX) / dt) * 1000;
    drag.velX = drag.velX * 0.6 + instantVel * 0.4;
    drag.lastX = e.clientX;
    drag.lastTime = now;

    // Soft rubber-band resistance past ends of queue
    const rawPos = drag.startPos - dxTotal / dragPxPerTile;
    const minIdx = 0;
    const maxIdx = Math.max(0, tracks.length - 1);
    let clamped = rawPos;
    if (rawPos < minIdx) {
      clamped = minIdx + (rawPos - minIdx) * 0.25;
    } else if (rawPos > maxIdx) {
      clamped = maxIdx + (rawPos - maxIdx) * 0.25;
    }

    posRef.current = clamped;
    setPos(clamped);
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStartRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragStartRef.current = null;

    if (drag.captured) {
      suppressClickUntilRef.current = performance.now() + 200;
      try {
        containerRef.current?.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }

      if (drag.axis === "vertical") {
        const triggered = drag.liftY <= -38;
        setCastLiftY(0);
        if (triggered) {
          onSwipeUp?.();
        }
        return;
      }

      draggingRef.current = false;

      // Project slight flick momentum to snap cleanly to intended track
      const projected = posRef.current - (drag.velX / dragPxPerTile) * 0.14;
      const snapped = Math.max(0, Math.min(tracks.length - 1, Math.round(projected)));
      targetRef.current = snapped;
      velRef.current = -drag.velX / dragPxPerTile;
      startSpring();

      if (snapped !== safeIndex) {
        onSelectIndex(snapped);
      }
    }
  };

  if (tracks.length === 0) return null;

  const centerIdx = Math.round(pos);
  const maxOffset = expanded ? 3 : 2;
  const visibleIndices: number[] = [];
  for (let offset = -maxOffset; offset <= maxOffset; offset++) {
    const idx = centerIdx + offset;
    if (idx >= 0 && idx < tracks.length) {
      visibleIndices.push(idx);
    }
  }

  return (
    <div
      ref={containerRef}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      className={`landscape-phone-coverflow relative flex w-full select-none items-center justify-center overflow-visible touch-none ${
        tracks.length > 1 || onSwipeUp ? "cursor-grab active:cursor-grabbing" : ""
      } ${
        expanded
          ? "h-[clamp(170px,36dvh,260px)] sm:h-[310px] lg:h-[360px]"
          : "h-[clamp(148px,31dvh,225px)] sm:h-[265px] lg:h-[295px]"
      }`}
      style={{ perspective: "1100px" }}
      aria-label="Queue 3D CoverFlow"
    >
      {/* Subtle Cast indicator revealed when swiping up on the album cover */}
      {castLiftY < -10 && (
        <div
          className={`pointer-events-none absolute bottom-1 z-0 inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-semibold backdrop-blur-md transition-colors ${
            castLiftY <= -38
              ? "border-violet-400/60 bg-violet-500/25 text-violet-100"
              : "border-white/15 bg-white/[0.08] text-zinc-300"
          }`}
        >
          <Cast className="h-3.5 w-3.5" />
          <span>{castLiftY <= -38 ? "Release to Cast" : "Swipe up to Cast"}</span>
        </div>
      )}

      {visibleIndices.map((idx) => {
        const item = tracks[idx];
        const delta = idx - pos;
        const abs = Math.abs(delta);
        const isCenter = idx === safeIndex && abs < 0.45;
        const clampedAbs = Math.min(abs, 3.2);

        const spacingX = expanded ? 180 : 138;
        const translateX = delta * spacingX - Math.sign(delta) * Math.min(abs, 1) * 10;
        const translateY = isCenter ? castLiftY : 0;
        const translateZ = -clampedAbs * 95;
        const rotateY = Math.max(-52, Math.min(52, -delta * 34));
        const scale = Math.max(0.68, 1 - clampedAbs * 0.14) * (isCenter && !isPlaying ? 0.96 : 1);
        const opacity = Math.max(0, 1 - clampedAbs * 0.32);
        const zIndex = 30 - Math.round(abs * 10);

        return (
          <div
            key={`${item.id}-${idx}`}
            onClick={() => {
              if (performance.now() < suppressClickUntilRef.current) return;
              if (idx !== safeIndex) {
                targetRef.current = idx;
                startSpring();
                onSelectIndex(idx);
              } else if (onTogglePlay) {
                const nextState = isPlaying ? "pause" : "play";
                onTogglePlay();
                setTapFeedback(nextState);
                if (tapFeedbackTimerRef.current !== null) {
                  window.clearTimeout(tapFeedbackTimerRef.current);
                }
                tapFeedbackTimerRef.current = window.setTimeout(() => {
                  setTapFeedback(null);
                  tapFeedbackTimerRef.current = null;
                }, 550);
              }
            }}
            className={`landscape-phone-tile absolute aspect-square cursor-pointer rounded-2xl transition-shadow duration-300 ${
              expanded
                ? "w-[220px] sm:w-[270px] lg:w-[310px]"
                : "w-[195px] sm:w-[235px] lg:w-[260px]"
            }`}
            style={{
              transform: `translate3d(${translateX}px, ${translateY}px, ${translateZ}px) rotateY(${rotateY}deg) scale(${scale})`,
              opacity,
              zIndex,
              willChange: "transform, opacity",
            }}
          >
            {/* Soft cover glow on the active center tile */}
            {isCenter && item.coverArtUrl && (
              <img
                src={item.coverArtUrl}
                alt=""
                aria-hidden="true"
                className="pointer-events-none absolute inset-2 -z-10 h-full w-full scale-105 rounded-2xl object-cover opacity-55 blur-2xl"
              />
            )}

            <div
              className={`relative h-full w-full overflow-hidden rounded-2xl bg-zinc-900 shadow-2xl shadow-black/70 ring-1 transition-all duration-300 ${
                isCenter
                  ? "ring-white/25"
                  : "ring-white/10 brightness-[0.68] hover:brightness-90"
              }`}
            >
              {item.coverArtUrl ? (
                <img
                  src={item.coverArtUrl}
                  alt={item.title}
                  draggable={false}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-violet-950/80 to-zinc-900">
                  <Music className="h-14 w-14 text-violet-300/40" />
                </div>
              )}

              {/* Favorite heart tucked cleanly inside active cover art (matching Artist/Album pages) */}
              {isCenter && (
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    setHeartPopId(item.id);
                    onToggleStar(item.id);
                    window.setTimeout(() => setHeartPopId(null), 420);
                  }}
                  aria-label="Toggle favorite"
                  title={item.starred ? "Remove from Favorites" : "Add to Favorites"}
                  className={`absolute right-2.5 top-2.5 flex h-8 w-8 items-center justify-center rounded-full border backdrop-blur-md transition ${
                    item.starred
                      ? "border-violet-400/50 bg-black/55 text-violet-400 hover:bg-black/75"
                      : "border-white/15 bg-black/45 text-white/80 hover:bg-black/70 hover:text-white"
                  }`}
                >
                  <Heart
                    className={`h-4 w-4 transition-transform ${
                      item.starred ? "fill-violet-400 text-violet-400" : ""
                    } ${heartPopId === item.id ? "animate-heart-pop" : ""}`}
                  />
                </button>
              )}

              {/* Brief tactile Play/Pause pulse when tapping the active cover art */}
              {isCenter && tapFeedback && (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/25 transition-opacity">
                  <div className="flex h-14 w-14 items-center justify-center rounded-full border border-white/20 bg-black/60 text-white shadow-xl backdrop-blur-md">
                    {tapFeedback === "pause" ? (
                      <Pause className="h-6 w-6 fill-current" />
                    ) : (
                      <Play className="ml-0.5 h-6 w-6 fill-current" />
                    )}
                  </div>
                </div>
              )}

              {/* Song & Artist cleanly overlaid at bottom of active cover art */}
              {isCenter && (
                <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-3 pb-2.5 pt-8">
                  {isTransitioning && (
                    <div className="mb-1.5 inline-block max-w-full truncate rounded-full border border-violet-400/40 bg-violet-600/85 px-2.5 py-0.5 text-[10px] font-semibold text-white shadow-md backdrop-blur-md">
                      {autoMixLabel || "AutoMix Blending…"}
                    </div>
                  )}
                  <p className="truncate text-xs font-bold leading-tight text-white drop-shadow">
                    {item.title}
                  </p>
                  <p className="truncate text-[11px] font-medium text-zinc-300/90 drop-shadow">
                    {item.artist}
                  </p>
                </div>
              )}

              {/* Queue position chip on non-active side covers */}
              {!isCenter && abs <= 2.2 && (
                <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-2.5 pb-2 pt-6">
                  <p className="truncate text-[11px] font-semibold text-white/95">{item.title}</p>
                  <p className="truncate text-[10px] text-zinc-300/80">{item.artist}</p>
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
