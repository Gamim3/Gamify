import { useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Disc3,
  ListPlus,
  Loader2,
  MoreHorizontal,
  Play,
  Share2,
} from "lucide-react";
import { getActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Album, Track } from "../types/music";

const INERTIA_FRICTION = 5.5;
const MAX_VELOCITY = 1600;
const SPINE_W = 38;
const ACTIVE_W = 168;
const SPINE_GAP = 4;
const SPINE_STEP = SPINE_W + SPINE_GAP;
const ACTIVE_EXTRA = ACTIVE_W - SPINE_W + 12;
const SHELF_PAD_X = 32;
const SHELF_OVERSCAN = 14;

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export interface AlbumCdShelfProps {
  albums: Album[];
  onContextMenuAlbum: (album: Album, x: number, y: number) => void;
  onReachEnd?: () => void;
}

export function AlbumCdShelf({ albums, onContextMenuAlbum, onReachEnd }: AlbumCdShelfProps) {
  const allTracks = useEmifyStore((s) => s.tracks);
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const currentTrackId = useEmifyStore((s) => s.currentTrack?.id);
  const loadAlbumAndPlay = useEmifyStore((s) => s.loadAlbumAndPlay);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const addToQueue = useEmifyStore((s) => s.addToQueue);
  const openAlbum = useEmifyStore((s) => s.openAlbum);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const openShareModal = useEmifyStore((s) => s.openShareModal);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [viewportWidth, setViewportWidth] = useState(1100);
  const [albumTracks, setAlbumTracks] = useState<Track[]>([]);
  const [loadingTracks, setLoadingTracks] = useState(false);

  const draggingRef = useRef(false);
  const velocityRef = useRef(0);
  const dragRef = useRef<{
    startX: number;
    startScrollLeft: number;
    lastX: number;
    lastT: number;
    moved: number;
  } | null>(null);

  const clampedActive = albums.length > 0 ? Math.min(activeIndex, albums.length - 1) : 0;
  const activeAlbum = albums[clampedActive] ?? null;

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      if (el.clientWidth > 0) setViewportWidth(el.clientWidth);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!activeAlbum) {
      setAlbumTracks([]);
      return;
    }
    const local = allTracks.filter(
      (t) => t.albumId === activeAlbum.id || t.album === activeAlbum.name
    );
    setAlbumTracks(local);

    const client = getActiveSubsonicClient();
    if (sessionStatus !== "authenticated" || !client) return;

    let cancelled = false;
    setLoadingTracks(true);
    void client
      .getAlbumTracks(activeAlbum.id)
      .then((fetched) => {
        if (!cancelled && fetched.length > 0) setAlbumTracks(fetched);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingTracks(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeAlbum?.id, activeAlbum?.name, sessionStatus, allTracks]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let rafId = 0;
    let lastFrame = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastFrame) / 1000));
      lastFrame = now;

      const el = scrollerRef.current;
      if (el && !draggingRef.current && Math.abs(velocityRef.current) > 8) {
        el.scrollLeft -= velocityRef.current * dt;
        velocityRef.current *= Math.exp(-INERTIA_FRICTION * dt);
      } else if (!draggingRef.current) {
        velocityRef.current = 0;
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  if (albums.length === 0) return null;

  const scrollByAmount = (dir: -1 | 1) => {
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(240, el.clientWidth * 0.65), behavior: "smooth" });
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !scrollerRef.current) return;
    velocityRef.current = 0;
    draggingRef.current = true;
    setIsDragging(true);
    dragRef.current = {
      startX: e.clientX,
      startScrollLeft: scrollerRef.current.scrollLeft,
      lastX: e.clientX,
      lastT: performance.now(),
      moved: 0,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const el = scrollerRef.current;
    if (!draggingRef.current || !drag || !el) return;
    const now = performance.now();
    const stepDt = Math.max(0.004, (now - drag.lastT) / 1000);
    const stepDx = e.clientX - drag.lastX;
    const instVx = Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, stepDx / stepDt));
    velocityRef.current = velocityRef.current * 0.55 + instVx * 0.45;

    drag.lastX = e.clientX;
    drag.lastT = now;
    const dx = e.clientX - drag.startX;
    drag.moved = Math.max(drag.moved, Math.abs(dx));
    el.scrollLeft = drag.startScrollLeft - dx;
  };

  const handlePointerUp = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setIsDragging(false);
    if (dragRef.current && performance.now() - dragRef.current.lastT > 90) {
      velocityRef.current = 0;
    }
  };

  return (
    <div className="space-y-4">
      <div
        data-testid="album-cd-shelf"
        className="glass-card group/rack relative overflow-hidden rounded-2xl border border-white/[0.08] py-3"
      >
        <button
          type="button"
          aria-label="Scroll album CD shelf left"
          onClick={() => scrollByAmount(-1)}
          className="absolute left-2 top-1/2 z-30 hidden h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full border border-white/15 bg-[#141522]/90 text-zinc-200 opacity-0 shadow-lg backdrop-blur-md transition hover:bg-violet-600 hover:text-white group-hover/rack:opacity-100 md:flex"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
        <button
          type="button"
          aria-label="Scroll album CD shelf right"
          onClick={() => scrollByAmount(1)}
          className="absolute right-2 top-1/2 z-30 hidden h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full border border-white/15 bg-[#141522]/90 text-zinc-200 opacity-0 shadow-lg backdrop-blur-md transition hover:bg-violet-600 hover:text-white group-hover/rack:opacity-100 md:flex"
        >
          <ChevronRight className="h-4 w-4" />
        </button>

        <div
          ref={scrollerRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            setScrollLeft(el.scrollLeft);
            if (onReachEnd && el.scrollLeft + el.clientWidth >= el.scrollWidth - 420) {
              onReachEnd();
            }
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={handlePointerUp}
          onPointerCancel={handlePointerUp}
          style={{
            perspective: "1100px",
            maskImage:
              "linear-gradient(to right, transparent 0%, black 52px, black calc(100% - 52px), transparent 100%)",
            WebkitMaskImage:
              "linear-gradient(to right, transparent 0%, black 52px, black calc(100% - 52px), transparent 100%)",
          }}
          className={`select-none overflow-x-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${
            isDragging ? "cursor-grabbing" : "cursor-grab"
          }`}
        >
          {(() => {
            const totalWidth = Math.max(
              viewportWidth,
              albums.length * SPINE_STEP + ACTIVE_EXTRA + SHELF_PAD_X * 2
            );
            const startIdx = Math.max(
              0,
              Math.floor((scrollLeft - SHELF_PAD_X - ACTIVE_EXTRA) / SPINE_STEP) - SHELF_OVERSCAN
            );
            const endIdx = Math.min(
              albums.length - 1,
              Math.ceil((scrollLeft + viewportWidth - SHELF_PAD_X) / SPINE_STEP) + SHELF_OVERSCAN
            );
            const indices: number[] = [];
            for (let i = startIdx; i <= endIdx; i++) indices.push(i);
            if (clampedActive < startIdx || clampedActive > endIdx) {
              indices.push(clampedActive);
            }

            return (
              <div style={{ width: totalWidth, height: 174, position: "relative" }}>
                {indices.map((idx) => {
                  const album = albums[idx];
                  if (!album) return null;
                  const isActive = idx === clampedActive;
                  const rel = idx - clampedActive;
                  const spineTilt = isActive ? 0 : rel < 0 ? 18 : -18;
                  const left =
                    idx < clampedActive
                      ? SHELF_PAD_X + idx * SPINE_STEP
                      : idx === clampedActive
                        ? SHELF_PAD_X + idx * SPINE_STEP + 6
                        : SHELF_PAD_X + idx * SPINE_STEP + ACTIVE_EXTRA;

                  return (
                    <div
                      key={`alb-spine-${album.id}`}
                      role="button"
                      tabIndex={0}
                      aria-label={`${album.name} by ${album.artist}`}
                      onClick={() => {
                        if ((dragRef.current?.moved ?? 0) > 6) return;
                        if (isActive) {
                          void loadAlbumAndPlay(album);
                        } else {
                          setActiveIndex(idx);
                          const el = scrollerRef.current;
                          if (el) {
                            const targetCenter =
                              SHELF_PAD_X + idx * SPINE_STEP + ACTIVE_W / 2 - el.clientWidth / 2;
                            el.scrollTo({
                              left: Math.max(0, targetCenter),
                              behavior: "smooth",
                            });
                          }
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          if (isActive) void loadAlbumAndPlay(album);
                          else setActiveIndex(idx);
                        }
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        onContextMenuAlbum(album, e.clientX, e.clientY);
                      }}
                      style={{
                        position: "absolute",
                        top: 3,
                        left,
                        transform: `rotateY(${spineTilt}deg)`,
                      }}
                      className={`group h-[168px] overflow-hidden rounded-lg transition-[left,width,transform,box-shadow] duration-300 ease-out ${
                        isActive
                          ? "z-20 w-[168px] shadow-2xl shadow-black/85 ring-2 ring-violet-400/75"
                          : "z-10 w-[38px] border-l border-white/20 border-r border-black/70 shadow-lg shadow-black/60 hover:z-20 hover:w-[46px] hover:border-violet-400/50"
                      }`}
                    >
                      <img
                        src={album.coverArtUrl}
                        alt={album.name}
                        loading="lazy"
                        decoding="async"
                        draggable={false}
                        className={`h-full w-full object-cover transition duration-300 ${
                          isActive
                            ? "scale-100 group-hover:scale-105"
                            : "scale-110 brightness-[0.55] saturate-125 group-hover:brightness-75"
                        }`}
                      />
                      {isActive ? (
                        <div
                          data-dark-overlay="true"
                          className="absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 bg-gradient-to-t from-black/95 via-black/75 to-transparent px-2.5 pb-2.5 pt-8"
                        >
                          <div className="min-w-0 flex-1 text-left">
                            <div className="truncate text-xs font-bold leading-tight text-white">
                              {album.name}
                            </div>
                            <div className="truncate text-[11px] text-zinc-200">
                              {album.artist}
                            </div>
                          </div>
                          <button
                            type="button"
                            aria-label={`Play ${album.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void loadAlbumAndPlay(album);
                            }}
                            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-violet-500 text-white shadow-lg transition hover:scale-105 hover:bg-violet-400"
                          >
                            <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-black/55 via-black/65 to-black/75" />
                          <div
                            data-dark-overlay="true"
                            className="pointer-events-none absolute inset-0 flex items-center justify-center px-1 py-2"
                          >
                            <div className="flex max-h-full items-center gap-1.5 overflow-hidden [writing-mode:vertical-rl] rotate-180">
                              <span className="truncate text-[11px] font-semibold tracking-wide text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
                                {album.name}
                              </span>
                              <span className="shrink-0 text-[9px] text-zinc-300">·</span>
                              <span className="truncate text-[10px] font-medium text-zinc-200 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
                                {album.artist}
                              </span>
                            </div>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })()}
        </div>
      </div>

      {/* Selected Album Showcase Panel (Scales cleanly without hard clipping at any zoom level) */}
      {activeAlbum && (
        <div
          data-dark-overlay="true"
          className="glass-panel grid grid-cols-1 gap-5 rounded-2xl border border-white/[0.08] p-4 sm:p-5 lg:grid-cols-12 lg:items-stretch"
          style={{
            background: `linear-gradient(135deg, ${activeAlbum.palette[0]}24 0%, rgba(16, 17, 25, 0.94) 58%)`,
          }}
        >
          <div className="flex min-w-0 flex-col items-center justify-center text-center lg:col-span-5">
            <div
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onContextMenuAlbum(activeAlbum, e.clientX, e.clientY);
              }}
              className="relative mb-3 cursor-context-menu"
            >
              {activeAlbum.coverArtUrl && (
                <img
                  src={activeAlbum.coverArtUrl}
                  alt=""
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-2 -z-10 h-full w-full scale-105 rounded-2xl object-cover opacity-45 blur-2xl"
                />
              )}
              <img
                src={activeAlbum.coverArtUrl}
                alt={activeAlbum.name}
                onClick={() => void openAlbum(activeAlbum)}
                className="h-36 w-36 cursor-pointer rounded-2xl object-cover shadow-2xl shadow-black/75 ring-1 ring-white/15 transition hover:scale-[1.02] sm:h-44 sm:w-44 xl:h-52 xl:w-52"
              />
            </div>

            <div className="w-full max-w-sm space-y-2">
              <div className="space-y-0.5">
                <button
                  type="button"
                  data-touch-target="inline"
                  onClick={() => void openAlbum(activeAlbum)}
                  className="mx-auto line-clamp-2 block text-xl font-bold tracking-tight text-white hover:text-violet-300"
                >
                  {activeAlbum.name}
                </button>
                <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs text-zinc-400">
                  <button
                    type="button"
                    data-touch-target="inline"
                    onClick={() => void openArtist(activeAlbum.artist, activeAlbum.artistId)}
                    className="max-w-full truncate font-semibold text-violet-300 hover:underline"
                  >
                    {activeAlbum.artist}
                  </button>
                  {activeAlbum.year && (
                    <>
                      <span className="text-zinc-600">·</span>
                      <span>{activeAlbum.year}</span>
                    </>
                  )}
                  {activeAlbum.genre && (
                    <>
                      <span className="text-zinc-600">·</span>
                      <span>{activeAlbum.genre}</span>
                    </>
                  )}
                  <span className="text-zinc-600">·</span>
                  <span className="tabular-nums">
                    {albumTracks.length || activeAlbum.songCount} tracks
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-1.5 pt-1">
                <button
                  type="button"
                  onClick={() => void loadAlbumAndPlay(activeAlbum)}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-violet-500/45 bg-violet-500/20 px-3 text-[11px] font-semibold text-violet-100 transition hover:bg-violet-500/35"
                >
                  <Play className="h-3 w-3 fill-current" />
                  Play
                </button>
                <button
                  type="button"
                  onClick={() => {
                    albumTracks.forEach((t) => addToQueue(t));
                    if (albumTracks.length > 0) {
                      notify(`Added ${albumTracks.length} tracks to queue`);
                    }
                  }}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2.5 text-[11px] font-medium text-zinc-300 transition hover:bg-white/[0.09] hover:text-white"
                >
                  <ListPlus className="h-3 w-3" />
                  Queue
                </button>
                <button
                  type="button"
                  onClick={() =>
                    openShareModal({
                      kind: "album",
                      id: activeAlbum.id,
                      title: activeAlbum.name,
                      subtitle: activeAlbum.artist,
                      coverArtUrl: activeAlbum.coverArtUrl,
                      tracks: albumTracks,
                    })
                  }
                  disabled={albumTracks.length === 0}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2.5 text-[11px] font-medium text-zinc-300 transition hover:bg-white/[0.09] hover:text-white disabled:opacity-40"
                >
                  <Share2 className="h-3 w-3 text-violet-300" />
                  Share
                </button>
                <button
                  type="button"
                  onClick={() => void openAlbum(activeAlbum)}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2.5 text-[11px] font-medium text-zinc-300 transition hover:bg-white/[0.09] hover:text-white"
                >
                  <Disc3 className="h-3 w-3" />
                  Open
                </button>
                <button
                  type="button"
                  aria-label={`More options for ${activeAlbum.name}`}
                  title="Shuffle, Offline, Artist…"
                  onClick={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    onContextMenuAlbum(activeAlbum, rect.left, rect.bottom + 6);
                  }}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-white/[0.08] bg-white/[0.04] text-zinc-300 transition hover:bg-white/[0.09] hover:text-white"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          {/* Right: Scrollable Full Album Tracklist */}
          <div className="flex min-h-[260px] min-w-0 flex-col border-t border-white/[0.07] pt-4 lg:col-span-7 lg:max-h-[min(540px,calc(100dvh-260px))] lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0">
            <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
              <h3 className="truncate text-xs font-semibold uppercase tracking-wider text-zinc-400">
                Tracklist
              </h3>
              <span className="shrink-0 text-[11px] tabular-nums text-zinc-500">
                {loadingTracks ? (
                  <Loader2 className="inline h-3 w-3 animate-spin text-violet-400" />
                ) : (
                  `${albumTracks.length} track${albumTracks.length === 1 ? "" : "s"}`
                )}
              </span>
            </div>
            <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-1 pb-2">
              {albumTracks.map((t, i) => {
                const isCurrent = t.id === currentTrackId;
                return (
                  <button
                    key={`alb-cd-trk-${t.id}`}
                    type="button"
                    onClick={() => playTrack(t, albumTracks)}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-xs transition hover:bg-white/[0.06] ${
                      isCurrent ? "bg-violet-500/15 text-violet-200" : "text-zinc-300"
                    }`}
                  >
                    <span className="w-5 shrink-0 text-right tabular-nums text-[11px] text-zinc-500">
                      {t.trackNumber ?? i + 1}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium">{t.title}</span>
                    <span className="shrink-0 tabular-nums text-[11px] text-zinc-500">
                      {formatTime(t.durationSecs)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
