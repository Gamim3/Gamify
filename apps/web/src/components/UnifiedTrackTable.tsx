import { Fragment, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Cloud,
  Database,
  Download,
  FolderLock,
  Heart,
  ListPlus,
  ListStart,
  MoreVertical,
  Play,
  Trash2,
} from "lucide-react";
import { useViewportProfile } from "../hooks/useViewportProfile";
import { generateTunableRadio } from "../lib/radioEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Track } from "../types/music";
import { ArtistLinks } from "./ArtistLinks";
import { LocalizedText } from "./LocalizedText";
import { OfflineStatusControl } from "./OfflineStatusControl";
import { PlayingEqBars } from "./PlayingEqBars";

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem.toString().padStart(2, "0")}`;
}

export interface UnifiedTrackTableProps {
  tracks: Track[];
  /** Full playback context queue when a track is played (defaults to `tracks`). */
  contextList?: Track[];
  showCover?: boolean;
  showAlbum?: boolean;
  showDiscHeaders?: boolean;
  useTrackNumber?: boolean;
  /** Optional playlist context for reorder / remove buttons & context menu. */
  playlistId?: string;
  canReorder?: boolean;
  onMoveTrack?: (index: number, delta: -1 | 1) => void;
  onRemoveFromPlaylist?: (trackId: string) => void;
  onOpenContextMenu: (args: {
    x: number;
    y: number;
    tracks: Track[];
    contextList: Track[];
    playlistId?: string;
  }) => void;
  emptyMessage?: string;
  /** Custom download tooltip for backwards-compatible queries (default "Download Offline"). */
  downloadTitle?: string;
}

/**
 * Shared responsive track table matching LibraryView ("Tracks") design:
 * - Slim left selection bar + purple row outline when selected + batch action strip
 * - Track # / Play button with 500ms Long-Press-for-Radio
 * - Responsive columns: Album (>=960px), Source (hover-to-act Download/Cache/Remove), Codec (>=1180px), Plays (>=720px), Time (>=660px)
 * - Clean fixed-width Actions column (Play Next, Add to Queue, Heart, 3-Dots Menu)
 */
export function UnifiedTrackTable({
  tracks,
  contextList,
  showCover = true,
  showAlbum = false,
  showDiscHeaders = false,
  useTrackNumber = false,
  playlistId,
  canReorder = false,
  onMoveTrack,
  onRemoveFromPlaylist,
  onOpenContextMenu,
  emptyMessage = "No tracks available.",
  downloadTitle = "Download Offline",
}: UnifiedTrackTableProps) {
  const viewport = useViewportProfile();
  const w = viewport.width || 1280;

  const currentTrackId = useEmifyStore((s) => s.currentTrack?.id);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const allTracks = useEmifyStore((s) => s.tracks);
  const allAlbums = useEmifyStore((s) => s.albums);
  const offlineTrackIds = useEmifyStore((s) => s.offlineTrackIds);
  const manualOfflineTrackIds = useEmifyStore((s) => s.manualOfflineTrackIds);
  const downloadingIds = useEmifyStore((s) => s.downloadingIds);
  const companionUrl = useEmifyStore((s) => s.serverConfig.companionUrl);
  const companionConnected = useEmifyStore((s) => s.companionConnected);

  const playTrack = useEmifyStore((s) => s.playTrack);
  const playNext = useEmifyStore((s) => s.playNext);
  const addToQueue = useEmifyStore((s) => s.addToQueue);
  const toggleStar = useEmifyStore((s) => s.toggleStar);
  const openAlbum = useEmifyStore((s) => s.openAlbum);
  const downloadTracksBatch = useEmifyStore((s) => s.downloadTracksBatch);
  const removeOfflineTracksBatch = useEmifyStore((s) => s.removeOfflineTracksBatch);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const lastSelectedIdxRef = useRef<number | null>(null);
  const playLongPressTimerRef = useRef<number | null>(null);
  const playLongPressFiredRef = useRef(false);

  const offlineSet = useMemo(() => new Set(offlineTrackIds), [offlineTrackIds]);
  const manualSet = useMemo(() => new Set(manualOfflineTrackIds), [manualOfflineTrackIds]);
  const queueContext = contextList ?? tracks;

  const showAlbumCol = showAlbum && w >= 960;
  const showSourceCol = w >= 600;
  const showCodecCol = w >= 1180;
  const showPlaysCol = w >= 720;
  const showTimeCol = w >= 660;
  const actionsWidth = canReorder ? "168px" : onRemoveFromPlaylist ? "140px" : "116px";

  const gridTemplateColumns = useMemo(() => {
    const cols: string[] = ["22px", "42px", "minmax(170px, 2.2fr)"];
    if (showAlbumCol) cols.push("minmax(130px, 1.2fr)");
    if (showSourceCol) cols.push("106px");
    if (showCodecCol) cols.push("112px");
    if (showPlaysCol) cols.push("56px");
    if (showTimeCol) cols.push("60px");
    cols.push(actionsWidth);
    return cols.join(" ");
  }, [showAlbumCol, showSourceCol, showCodecCol, showPlaysCol, showTimeCol, actionsWidth]);

  const clearPlayLongPress = () => {
    if (playLongPressTimerRef.current !== null) {
      window.clearTimeout(playLongPressTimerRef.current);
      playLongPressTimerRef.current = null;
    }
  };

  const startTrackRadio = async (seed: Track) => {
    notify(`Starting Radio from "${seed.title}"…`);
    try {
      const res = await generateTunableRadio(
        seed,
        "Blend",
        allTracks.length > 0 ? allTracks : tracks,
        companionUrl,
        companionConnected
      );
      if (res.tracks.length > 0) {
        playTrack(res.tracks[0], res.tracks, 0);
        notify(`Radio started · ${res.tracks.length} tracks`, { tone: "success" });
      }
    } catch {
      notify("Could not start radio for this track", { tone: "warning" });
    }
  };

  const toggleSelectRow = (trackId: string, rowIndex: number, shiftKey: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (shiftKey && lastSelectedIdxRef.current !== null) {
        const start = Math.min(lastSelectedIdxRef.current, rowIndex);
        const end = Math.max(lastSelectedIdxRef.current, rowIndex);
        for (let i = start; i <= end; i++) {
          if (tracks[i]) next.add(tracks[i].id);
        }
      } else if (next.has(trackId)) {
        next.delete(trackId);
      } else {
        next.add(trackId);
      }
      lastSelectedIdxRef.current = rowIndex;
      return next;
    });
  };

  const selectedTracks = useMemo(
    () => tracks.filter((t) => selectedIds.has(t.id)),
    [tracks, selectedIds]
  );

  const allSelected = tracks.length > 0 && selectedIds.size === tracks.length;

  return (
    <div className="space-y-2">
      {/* Inline Batch Selection Strip (appears when >= 1 track selected) */}
      {selectedTracks.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-violet-500/35 bg-violet-500/[0.11] px-3 py-1.5 text-xs">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-violet-200">
              {selectedTracks.length} selected
            </span>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="text-[11px] text-zinc-400 hover:text-white"
            >
              Clear
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                if (selectedTracks[0]) playTrack(selectedTracks[0], selectedTracks);
                setSelectedIds(new Set());
              }}
              className="inline-flex h-7 items-center gap-1 rounded-md bg-violet-500 px-2.5 text-[11px] font-semibold text-white hover:bg-violet-400"
            >
              <Play className="h-3 w-3 fill-current" />
              Play
            </button>
            <button
              type="button"
              onClick={() => {
                selectedTracks.forEach((t) => addToQueue(t));
                notify(`Added ${selectedTracks.length} tracks to queue`);
                setSelectedIds(new Set());
              }}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-white/10 bg-white/[0.06] px-2.5 text-[11px] font-medium text-zinc-200 hover:bg-white/[0.12]"
            >
              <ListPlus className="h-3 w-3" />
              Queue
            </button>
            <button
              type="button"
              onClick={() => {
                void downloadTracksBatch(selectedTracks);
                setSelectedIds(new Set());
              }}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-emerald-400/25 bg-emerald-500/10 px-2.5 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/20"
            >
              <Download className="h-3 w-3" />
              Download
            </button>
            {selectedTracks.some((t) => offlineSet.has(t.id)) && (
              <button
                type="button"
                onClick={() => {
                  void removeOfflineTracksBatch(selectedTracks.map((t) => t.id));
                  setSelectedIds(new Set());
                }}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-rose-400/25 bg-rose-500/10 px-2.5 text-[11px] font-medium text-rose-200 hover:bg-rose-500/20"
              >
                <Trash2 className="h-3 w-3" />
                Remove Offline
              </button>
            )}
          </div>
        </div>
      )}

      {/* Unified Track Table */}
      <div className="glass-card overflow-hidden rounded-xl">
        {/* Header Row */}
        <div
          style={{ gridTemplateColumns }}
          className="grid items-center border-b border-white/[0.06] bg-white/[0.02] px-2 py-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-500"
        >
          <div className="flex items-center justify-center">
            <button
              type="button"
              role="checkbox"
              aria-checked={allSelected}
              aria-label="Select all tracks"
              title="Select all tracks"
              onClick={() => {
                if (allSelected) {
                  setSelectedIds(new Set());
                } else {
                  setSelectedIds(new Set(tracks.map((t) => t.id)));
                }
              }}
              className="flex h-6 w-4 items-center justify-center rounded transition hover:bg-white/10"
            >
              <span
                className={`h-4 w-1 rounded-full transition ${
                  allSelected
                    ? "bg-violet-400 shadow-[0_0_8px_rgba(167,139,250,0.8)]"
                    : "bg-white/20 hover:bg-white/40"
                }`}
              />
            </button>
          </div>
          <div className="px-2">#</div>
          <div className="px-2">Title</div>
          {showAlbumCol && <div className="px-2">Album</div>}
          {showSourceCol && <div className="px-2">Source</div>}
          {showCodecCol && <div className="px-2">Codec</div>}
          {showPlaysCol && <div className="px-2 text-right">Plays</div>}
          {showTimeCol && <div className="px-2 text-right">Time</div>}
          <div className="px-1.5 text-right">Actions</div>
        </div>

        {/* Rows */}
        <div className="divide-y divide-white/[0.04]">
          {tracks.map((track, idx) => {
            const active = track.id === currentTrackId;
            const isSelected = selectedIds.has(track.id);
            const isOffline = offlineSet.has(track.id) || track.source === "downloaded";
            const isManual = manualSet.has(track.id) || track.offlineOrigin === "manual";
            const isDownloading = Boolean(downloadingIds[track.id]);
            const discNum = track.discNumber ?? 1;
            const prevDiscNum = idx > 0 ? (tracks[idx - 1].discNumber ?? 1) : null;
            const showDisc = showDiscHeaders && discNum !== prevDiscNum;

            return (
              <Fragment key={`${track.id}-${idx}`}>
                {showDisc && (
                  <div className="bg-white/[0.03] px-4 py-1.5 text-[11px] font-bold uppercase tracking-wider text-violet-300">
                    Disc {discNum}
                  </div>
                )}
                <div
                  style={{ gridTemplateColumns }}
                  onClick={(e) => {
                    if (
                      typeof window !== "undefined" &&
                      (window.innerWidth < 768 ||
                        window.matchMedia?.("(pointer: coarse)")?.matches) &&
                      !(e.target as HTMLElement)?.closest("button,a")
                    ) {
                      playTrack(track, queueContext);
                    }
                  }}
                  onDoubleClick={() => playTrack(track, queueContext)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    onOpenContextMenu({
                      x: e.clientX,
                      y: e.clientY,
                      tracks: isSelected && selectedTracks.length > 1 ? selectedTracks : [track],
                      contextList: queueContext,
                      playlistId,
                    });
                  }}
                  className={`group grid items-center px-2 py-2 text-xs transition hover:bg-white/[0.045] ${
                    isSelected
                      ? "rounded-lg bg-violet-500/[0.13] ring-1 ring-inset ring-violet-500/80"
                      : active
                        ? "bg-violet-500/[0.09]"
                        : ""
                  }`}
                >
                  {/* Slim Left Selection Bar */}
                  <div className="flex items-center justify-center">
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={isSelected}
                      aria-label={`Select ${track.title}`}
                      title={isSelected ? "Deselect track" : "Select track"}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleSelectRow(track.id, idx, e.shiftKey);
                      }}
                      className="flex h-7 w-4 items-center justify-center rounded transition hover:bg-white/10"
                    >
                      <span
                        className={`w-1 rounded-full transition-all ${
                          isSelected
                            ? "h-5 bg-violet-400 shadow-[0_0_8px_rgba(167,139,250,0.85)]"
                            : "h-3.5 bg-white/15 opacity-50 group-hover:bg-white/35 group-hover:opacity-100"
                        }`}
                      />
                    </button>
                  </div>

                  {/* # + Play (Hold for Radio) */}
                  <div className="px-2">
                    <button
                      type="button"
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        playLongPressFiredRef.current = false;
                        clearPlayLongPress();
                        playLongPressTimerRef.current = window.setTimeout(() => {
                          playLongPressTimerRef.current = null;
                          playLongPressFiredRef.current = true;
                          void startTrackRadio(track);
                        }, 500);
                      }}
                      onPointerUp={clearPlayLongPress}
                      onPointerLeave={clearPlayLongPress}
                      onPointerCancel={clearPlayLongPress}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (playLongPressFiredRef.current) {
                          playLongPressFiredRef.current = false;
                          return;
                        }
                        playTrack(track, queueContext);
                      }}
                      title="Play (Hold for Radio)"
                      aria-label={`Play ${track.title}`}
                      className="flex h-6 w-6 items-center justify-center rounded text-zinc-400 hover:bg-white/10 hover:text-white"
                    >
                      {active ? (
                        <span className="group-hover:hidden">
                          <PlayingEqBars playing={isPlaying} />
                        </span>
                      ) : (
                        <span className="tabular-nums group-hover:hidden">
                          {useTrackNumber ? (track.trackNumber ?? idx + 1) : idx + 1}
                        </span>
                      )}
                      <Play className="hidden h-3.5 w-3.5 fill-current group-hover:block" />
                    </button>
                  </div>

                  {/* Title + Cover + Artist */}
                  <div className="min-w-0 px-2">
                    <div className="flex items-center gap-2.5">
                      {showCover && (
                        <img
                          src={track.coverArtUrl}
                          alt={track.title}
                          className="h-8 w-8 shrink-0 rounded object-cover"
                        />
                      )}
                      <div className="min-w-0">
                        <div
                          className={`truncate font-medium ${
                            active ? "text-violet-300" : "text-zinc-100"
                          }`}
                        >
                          <LocalizedText kind="track" text={track.title} artist={track.artist} />
                        </div>
                        <ArtistLinks
                          track={track}
                          className="block truncate text-[11px] text-zinc-500"
                          linkClassName="hover:text-zinc-300 hover:underline"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Album (when space allows) */}
                  {showAlbumCol && (
                    <div className="min-w-0 truncate px-2 text-zinc-400">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          const alb = allAlbums.find(
                            (a) => a.id === track.albumId || a.name === track.album
                          );
                          if (alb) openAlbum(alb);
                        }}
                        className="truncate hover:text-violet-300 hover:underline"
                      >
                        <LocalizedText kind="album" text={track.album} artist={track.artist} />
                      </button>
                    </div>
                  )}

                  {/* Source (hover-to-act Download / Cached / Downloaded buttons) */}
                  {showSourceCol && (
                    <div className="group/src relative flex h-7 items-center px-2">
                      <div
                        className={`transition-opacity ${
                          isDownloading
                            ? "opacity-0 pointer-events-none"
                            : "group-hover/src:opacity-0 group-hover/src:pointer-events-none group-focus-within/src:opacity-0"
                        }`}
                      >
                        {track.source === "local_private" ? (
                          <span className="inline-flex items-center gap-1 rounded bg-amber-500/12 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                            <FolderLock className="h-3 w-3" /> Local
                          </span>
                        ) : isOffline ? (
                          isManual ? (
                            <span className="inline-flex items-center gap-1 rounded bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                              <CheckCircle2 className="h-3 w-3" /> Downloaded
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded bg-sky-500/12 px-2 py-0.5 text-[10px] font-medium text-sky-300">
                              <Database className="h-3 w-3" /> Cached
                            </span>
                          )
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded bg-sky-500/12 px-2 py-0.5 text-[10px] font-medium text-sky-300">
                            <Cloud className="h-3 w-3" /> Navidrome
                          </span>
                        )}
                      </div>
                      <div
                        className={`absolute inset-y-0 left-2 flex items-center gap-1 transition-opacity ${
                          isDownloading
                            ? "opacity-100"
                            : "opacity-0 group-hover/src:opacity-100 group-focus-within/src:opacity-100"
                        }`}
                      >
                        <OfflineStatusControl
                          track={track}
                          isOffline={isOffline}
                          isManual={isManual}
                          isDownloading={isDownloading}
                          stopPropagation
                          downloadTitle={downloadTitle}
                        />
                      </div>
                    </div>
                  )}

                  {/* Codec (when space allows) */}
                  {showCodecCol && (
                    <div className="truncate px-2 font-mono text-[11px] text-zinc-400">
                      {(track.suffix || "flac").toUpperCase()}{" "}
                      {track.sampleRateHz ? `· ${track.sampleRateHz}` : ""}
                    </div>
                  )}

                  {/* Plays */}
                  {showPlaysCol && (
                    <div className="px-2 text-right tabular-nums text-zinc-500">
                      {track.plays ?? 0}
                    </div>
                  )}

                  {/* Time */}
                  {showTimeCol && (
                    <div className="px-2 text-right tabular-nums text-zinc-400">
                      {formatTime(track.durationSecs)}
                    </div>
                  )}

                  {/* Clean Actions */}
                  <div className="px-1.5">
                    <div className="flex items-center justify-end gap-0.5">
                      {!showSourceCol && (
                        <OfflineStatusControl
                          track={track}
                          isOffline={isOffline}
                          isManual={isManual}
                          isDownloading={isDownloading}
                          stopPropagation
                          showPinButtonWhenCached={false}
                          downloadTitle={downloadTitle}
                        />
                      )}
                      {canReorder && onMoveTrack && (
                        <>
                          <button
                            type="button"
                            disabled={idx === 0}
                            aria-label={`Move ${track.title} up`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onMoveTrack(idx, -1);
                            }}
                            className="rounded p-1 text-zinc-500 hover:bg-white/10 hover:text-zinc-200 disabled:opacity-30"
                          >
                            <ArrowUp className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === tracks.length - 1}
                            aria-label={`Move ${track.title} down`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onMoveTrack(idx, 1);
                            }}
                            className="rounded p-1 text-zinc-500 hover:bg-white/10 hover:text-zinc-200 disabled:opacity-30"
                          >
                            <ArrowDown className="h-3.5 w-3.5" />
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          playNext(track);
                        }}
                        title="Play Next"
                        aria-label={`Play ${track.title} next`}
                        className="rounded p-1 text-zinc-400 transition hover:bg-white/10 hover:text-emerald-300"
                      >
                        <ListStart className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          addToQueue(track);
                        }}
                        title="Add to Queue"
                        aria-label={`Add ${track.title} to queue`}
                        className="rounded p-1 text-zinc-400 transition hover:bg-white/10 hover:text-violet-300"
                      >
                        <ListPlus className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleStar(track.id);
                        }}
                        aria-label={track.starred ? "Remove favorite" : "Favorite"}
                        title={track.starred ? "Remove Favorite" : "Favorite"}
                        className="rounded p-1 text-zinc-400 transition hover:bg-white/10 hover:text-white"
                      >
                        <Heart
                          className={`h-3.5 w-3.5 ${
                            track.starred ? "fill-violet-400 text-violet-400" : ""
                          }`}
                        />
                      </button>
                      {onRemoveFromPlaylist && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onRemoveFromPlaylist(track.id);
                          }}
                          title="Remove from playlist"
                          className="rounded p-1 text-zinc-500 transition hover:bg-white/10 hover:text-rose-300"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={`More actions for ${track.title}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          const rect = e.currentTarget.getBoundingClientRect();
                          onOpenContextMenu({
                            x: rect.right - 220,
                            y: rect.bottom + 4,
                            tracks: [track],
                            contextList: queueContext,
                            playlistId,
                          });
                        }}
                        className="rounded p-1 text-zinc-400 transition hover:bg-white/10 hover:text-white"
                      >
                        <MoreVertical className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              </Fragment>
            );
          })}
          {tracks.length === 0 && (
            <div className="py-12 text-center text-xs text-zinc-500">{emptyMessage}</div>
          )}
        </div>
      </div>
    </div>
  );
}
