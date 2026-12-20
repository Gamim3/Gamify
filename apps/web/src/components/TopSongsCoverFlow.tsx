import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Heart, Play } from "lucide-react";
import { PlayingEqBars } from "./PlayingEqBars";
import type { Track } from "../types/music";

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export interface TopSongsCoverFlowProps {
  tracks: Track[];
  currentTrackId?: string;
  isPlaying: boolean;
  onPlayTrack: (track: Track, list: Track[]) => void;
  onToggleStar: (trackId: string) => void;
  onContextMenuTrack: (track: Track, x: number, y: number) => void;
}

export function TopSongsCoverFlow({
  tracks,
  currentTrackId,
  isPlaying,
  onPlayTrack,
  onToggleStar,
  onContextMenuTrack,
}: TopSongsCoverFlowProps) {
  const [pos, setPos] = useState(0);
  const [isDragging, setIsDragging] = useState(false);

  const posRef = useRef(0);
  const targetRef = useRef(0);
  const velRef = useRef(0);
  const draggingRef = useRef(false);
  const dragRef = useRef<{
    startX: number;
    startPos: number;
    lastX: number;
    lastT: number;
    moved: number;
  } | null>(null);

  // Reset to track #1 when artist/tracks change
  useEffect(() => {
    posRef.current = 0;
    targetRef.current = 0;
    velRef.current = 0;
    setPos(0);
  }, [tracks[0]?.id, tracks.length]);

  // Smooth 60fps critically-damped spring animation loop
  useEffect(() => {
    if (typeof window === "undefined" || tracks.length <= 1) return;
    let rafId = 0;
    let lastT = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastT) / 1000));
      lastT = now;

      if (!draggingRef.current) {
        const diff = targetRef.current - posRef.current;
        if (Math.abs(diff) > 0.001) {
          posRef.current += diff * (1 - Math.exp(-11 * dt));
          setPos(posRef.current);
        } else if (posRef.current !== targetRef.current) {
          posRef.current = targetRef.current;
          setPos(posRef.current);
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [tracks.length]);

  if (tracks.length === 0) return null;

  const len = tracks.length;
  const roundedPos = Math.round(pos);
  const activeIdx = ((roundedPos % len) + len) % len;
  const activeTrack = tracks[activeIdx];

  const step = (delta: number) => {
    if (len <= 1) return;
    targetRef.current = Math.round(targetRef.current) + delta;
  };

  // Determine unique visible offsets so small tracklists (1–4 songs) never duplicate cards
  const maxReach = Math.min(4, Math.floor((len - 1) / 2));
  const slotOffsets: number[] = [];
  for (let o = -maxReach; o <= maxReach; o++) slotOffsets.push(o);
  if (len === 2) slotOffsets.push(1);
  if (len === 4) slotOffsets.push(2);

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-bold tracking-tight text-zinc-100">Top Songs</h2>
          <span className="font-mono text-[11px] tabular-nums text-zinc-500">
            {activeIdx + 1} / {len}
          </span>
        </div>
        {len > 1 && (
          <div className="flex items-center gap-1 text-zinc-400">
            <button
              type="button"
              aria-label="Previous Top Song"
              onClick={() => step(-1)}
              className="rounded-md p-1 hover:bg-white/[0.07] hover:text-white"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              aria-label="Next Top Song"
              onClick={() => step(1)}
              className="rounded-md p-1 hover:bg-white/[0.07] hover:text-white"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>

      <div
        onWheel={(e) => {
          if (len <= 1) return;
          if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 4) {
            e.preventDefault();
            targetRef.current += e.deltaX / 150;
          }
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || len <= 1) return;
          if ((e.target as HTMLElement | null)?.closest("button")) return;
          draggingRef.current = true;
          velRef.current = 0;
          dragRef.current = {
            startX: e.clientX,
            startPos: posRef.current,
            lastX: e.clientX,
            lastT: performance.now(),
            moved: 0,
          };
        }}
        onPointerMove={(e) => {
          const drag = dragRef.current;
          if (!draggingRef.current || !drag) return;
          const totalDx = e.clientX - drag.startX;
          const prevMoved = drag.moved;
          drag.moved = Math.max(drag.moved, Math.abs(totalDx));
          if (drag.moved <= 5) return;
          if (prevMoved <= 5) {
            setIsDragging(true);
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // ignore
            }
          }

          const now = performance.now();
          const stepDt = Math.max(0.004, (now - drag.lastT) / 1000);
          const stepDx = e.clientX - drag.lastX;
          const instVel = -(stepDx / 135) / stepDt;
          velRef.current = velRef.current * 0.55 + Math.max(-14, Math.min(14, instVel)) * 0.45;
          drag.lastX = e.clientX;
          drag.lastT = now;

          const nextPos = drag.startPos - totalDx / 135;
          posRef.current = nextPos;
          targetRef.current = nextPos;
          setPos(nextPos);
        }}
        onPointerUp={(e) => {
          const drag = dragRef.current;
          if (!draggingRef.current) return;
          draggingRef.current = false;
          setIsDragging(false);
          if (drag && drag.moved > 5) {
            const paused = performance.now() - drag.lastT > 85;
            const momentumCards = paused ? 0 : Math.max(-2.4, Math.min(2.4, velRef.current * 0.22));
            targetRef.current = Math.round(posRef.current + momentumCards);
          }
          try {
            if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
          } catch {
            // ignore
          }
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
          setIsDragging(false);
          targetRef.current = Math.round(posRef.current);
        }}
        data-dark-overlay="true"
        className={`glass-card relative select-none overflow-hidden rounded-2xl border border-white/[0.08] touch-pan-y ${
          len > 1 ? (isDragging ? "cursor-grabbing" : "cursor-grab") : ""
        }`}
        style={
          activeTrack
            ? {
                background: `radial-gradient(ellipse at 50% 35%, ${activeTrack.palette[0]}2b 0%, rgba(16, 17, 26, 0.92) 70%)`,
              }
            : undefined
        }
      >
        <div
          className="relative flex h-44 w-full items-center justify-center overflow-hidden px-4 py-2 sm:h-48"
          style={{ perspective: "1100px" }}
        >
          {slotOffsets.map((slotOffset) => {
            const slotPos = roundedPos + slotOffset;
            const idx = ((slotPos % len) + len) % len;
            const track = tracks[idx];
            if (!track) return null;

            const d = slotPos - pos;
            const absD = Math.abs(d);
            if (absD > 4.6) return null;

            const isCenter = absD < 0.35;
            const isCurrent = track.id === currentTrackId;
            const sign = d < 0 ? -1 : 1;
            const translateX = absD <= 1 ? d * 148 : sign * (148 + (absD - 1) * 102);
            const rotateY = -Math.max(-1, Math.min(1, d)) * 38;
            const scale = Math.max(
              0.48,
              1 - Math.min(absD, 1) * 0.18 - Math.max(0, absD - 1) * 0.1
            );
            const opacity = Math.max(0.14, 1 - absD * 0.21);
            const zIndex = Math.round(40 - absD * 8);

            return (
              <div
                key={`top-song-3d-${idx}`}
                onClick={() => {
                  if ((dragRef.current?.moved ?? 0) > 8) return;
                  if (isCenter) {
                    onPlayTrack(track, tracks);
                  } else {
                    targetRef.current = slotPos;
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onContextMenuTrack(track, e.clientX, e.clientY);
                }}
                style={{
                  transform: `translate3d(${translateX}px, 0, 0) scale(${scale}) rotateY(${rotateY}deg)`,
                  opacity,
                  zIndex,
                }}
                className={`group absolute h-40 w-40 overflow-hidden rounded-xl shadow-2xl shadow-black/75 will-change-transform sm:h-44 sm:w-44 ${
                  isCenter
                    ? "ring-2 ring-violet-400/75"
                    : "ring-1 ring-white/10"
                } ${Math.abs(slotOffset) >= 3 ? "hidden md:block" : ""} ${Math.abs(slotOffset) === 4 ? "hidden xl:block" : ""}`}
              >
                <img
                  src={track.coverArtUrl}
                  alt={track.title}
                  loading="lazy"
                  decoding="async"
                  draggable={false}
                  className="h-full w-full object-cover transition duration-500 group-hover:scale-105"
                />

                {isCenter && (
                  <>
                    {/* Top-left rank pill */}
                    <span className="pointer-events-none absolute left-2 top-2 rounded-md bg-black/65 px-1.5 py-0.5 font-mono text-[10px] font-bold text-zinc-100 backdrop-blur-md">
                      #{idx + 1}
                    </span>

                    {/* Top-right favorite heart */}
                    <button
                      type="button"
                      data-touch-target="inline"
                      aria-label={track.starred ? "Remove favorite" : "Favorite"}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleStar(track.id);
                      }}
                      className="absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-full bg-black/60 text-zinc-200 backdrop-blur-md transition hover:bg-black/85 hover:text-white"
                    >
                      <Heart
                        key={track.starred ? "top3d-on" : "top3d-off"}
                        className={`h-3.5 w-3.5 ${
                          track.starred ? "animate-heart-pop fill-violet-400 text-violet-400" : ""
                        }`}
                      />
                    </button>

                    {/* Integrated bottom scrim with title, album · time & Play/EQ */}
                    <div className="absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 bg-gradient-to-t from-black/95 via-black/75 to-transparent px-2.5 pb-2.5 pt-8">
                      <div className="min-w-0 flex-1 text-left">
                        <div className="truncate text-xs font-bold leading-tight text-white">
                          {track.title}
                        </div>
                        <div className="truncate text-[10px] text-zinc-300">
                          {track.album} · {formatTime(track.durationSecs)}
                        </div>
                      </div>
                      <button
                        type="button"
                        aria-label={`Play ${track.title}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onPlayTrack(track, tracks);
                        }}
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-violet-500 text-white shadow-lg transition hover:scale-105 hover:bg-violet-400"
                      >
                        {isCurrent && isPlaying ? (
                          <PlayingEqBars playing />
                        ) : (
                          <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
                        )}
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
