import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  Download,
  Heart,
  ListMusic,
  ListPlus,
  Play,
  Share2,
  Shuffle,
  Trash2,
} from "lucide-react";
import { computeClampedMenuPosition, isTouchSheetViewport } from "../lib/viewportMenu";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import {
  getLocalPlaylistsAccountKey,
  removeLocalPlaylist,
  type LocalPlaylist,
} from "../lib/localPlaylists";
import type { PlaylistSummary, Track } from "../types/music";

export interface PlaylistContextMenuState {
  x: number;
  y: number;
  playlist: PlaylistSummary;
  local?: LocalPlaylist;
  onOpen?: () => void;
  onDelete?: () => void;
}

export function PlaylistContextMenu({
  state,
  onClose,
}: {
  state: PlaylistContextMenuState | null;
  onClose: () => void;
}) {
  const tracks = useEmifyStore((s) => s.tracks);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const addToQueue = useEmifyStore((s) => s.addToQueue);
  const favoritePlaylistIds = useEmifyStore((s) => s.favoritePlaylistIds);
  const toggleFavoritePlaylist = useEmifyStore((s) => s.toggleFavoritePlaylist);
  const downloadTracksBatch = useEmifyStore((s) => s.downloadTracksBatch);
  const serverConfig = useEmifyStore((s) => s.serverConfig);

  const [toolsExpanded, setToolsExpanded] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setToolsExpanded(false);
  }, [state?.playlist?.id]);

  useEffect(() => {
    if (!state) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [state, onClose]);

  if (!state) return null;

  const { playlist, local, onOpen, onDelete } = state;
  const isFav = favoritePlaylistIds.includes(playlist.id);

  const resolvePlaylistTracks = (): Track[] => {
    if (!local) return [];
    const byId = new Map(tracks.map((t) => [t.id, t]));
    return local.trackIds
      .map((id) => byId.get(id))
      .filter((t): t is Track => Boolean(t));
  };

  const isTouchSheet = isTouchSheetViewport();
  const clamped = computeClampedMenuPosition(state.x, state.y, 232, 340);

  const menuBody = (
    <div
      ref={menuRef}
      role="menu"
      aria-label={`Actions for ${playlist.name}`}
      onContextMenu={(e) => e.preventDefault()}
      onClick={(e) => e.stopPropagation()}
      style={isTouchSheet ? undefined : { left: clamped.left, top: clamped.top, maxHeight: clamped.maxHeight }}
      className={
        isTouchSheet
          ? "animate-sheet-enter-up max-h-[82dvh] w-full max-w-md overflow-y-auto rounded-t-3xl border border-white/15 bg-[#151621] p-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] text-sm text-zinc-100 shadow-2xl shadow-black/90"
          : "fixed z-[9999] w-56 overflow-y-auto rounded-xl border border-white/15 bg-[#151621] p-1.5 text-xs text-zinc-100 shadow-2xl shadow-black/85 ring-1 ring-black/60"
      }
    >
      {isTouchSheet && (
        <div className="mx-auto mb-1.5 h-1 w-10 rounded-full bg-white/20" aria-hidden="true" />
      )}
      <div className="mb-1 border-b border-white/[0.07] px-2.5 py-1.5">
        <div className="truncate font-semibold text-white">{playlist.name}</div>
        <div className="truncate text-[11px] text-zinc-400">
          {playlist.songCount} {playlist.songCount === 1 ? "track" : "tracks"}
          {playlist.durationLabel ? ` · ${playlist.durationLabel}` : ""}
        </div>
      </div>

      {/* 2×2 Quick-Action Tile Grid */}
      <div className="grid grid-cols-2 gap-1.5 p-1">
        <button
          type="button"
          role="menuitem"
          aria-label="Play Playlist"
          onClick={() => {
            onClose();
            const list = resolvePlaylistTracks();
            if (list.length > 0) {
              playTrack(list[0], list);
              notify(`Playing "${playlist.name}"`);
            } else {
              onOpen?.();
            }
          }}
          className="ui-pressable flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl border border-violet-400/25 bg-violet-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-violet-100 hover:border-violet-400/45 hover:bg-violet-500/25 hover:text-white"
        >
          <Play className="h-3.5 w-3.5 shrink-0 fill-current text-violet-300" />
          <span className="truncate">Play</span>
        </button>

        <button
          type="button"
          role="menuitem"
          aria-label="Shuffle Playlist"
          onClick={() => {
            onClose();
            const list = resolvePlaylistTracks();
            if (list.length > 0) {
              const shuffled = [...list].sort(() => Math.random() - 0.5);
              playTrack(shuffled[0], shuffled);
              notify(`Shuffling "${playlist.name}" (${shuffled.length} tracks)`);
            } else {
              onOpen?.();
            }
          }}
          className="ui-pressable flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white"
        >
          <Shuffle className="h-3.5 w-3.5 shrink-0 text-zinc-300" />
          <span className="truncate">Shuffle</span>
        </button>

        <button
          type="button"
          role="menuitem"
          aria-label="Add to Queue"
          onClick={() => {
            onClose();
            const list = resolvePlaylistTracks();
            list.forEach((t) => addToQueue(t));
            if (list.length > 0) {
              notify(`Added ${list.length} tracks from "${playlist.name}" to queue`);
            }
          }}
          className="ui-pressable flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white"
        >
          <ListPlus className="h-3.5 w-3.5 shrink-0 text-zinc-300" />
          <span className="truncate">Queue</span>
        </button>

        <button
          type="button"
          role="menuitem"
          aria-label="Share Playlist"
          onClick={() => {
            onClose();
            const list = resolvePlaylistTracks();
            useEmifyStore.getState().openShareModal({
              kind: "playlist",
              id: playlist.id,
              title: playlist.name,
              subtitle: `${playlist.songCount} tracks`,
              coverArtUrl: playlist.coverArtUrl,
              tracks: list,
            });
          }}
          className="ui-pressable flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white"
        >
          <Share2 className="h-3.5 w-3.5 shrink-0 text-violet-300" />
          <span className="truncate">Share</span>
        </button>
      </div>

      <div className="my-1 border-t border-white/[0.07]" />

      {onOpen && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            onOpen();
          }}
          className="ui-pressable flex min-h-[36px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-violet-500/15 hover:text-white xl:min-h-[30px]"
        >
          <ListMusic className="h-3.5 w-3.5 text-zinc-400" />
          <span>Open Playlist</span>
        </button>
      )}

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          toggleFavoritePlaylist(playlist.id);
          notify(isFav ? `Unpinned "${playlist.name}"` : `Pinned "${playlist.name}" to favorites`);
          onClose();
        }}
        className="ui-pressable flex min-h-[36px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-violet-500/15 hover:text-white xl:min-h-[30px]"
      >
        <Heart className={`h-3.5 w-3.5 ${isFav ? "fill-violet-400 text-violet-400" : "text-zinc-400"}`} />
        <span>{isFav ? "Unpin Favorite" : "Pin to Favorites"}</span>
      </button>

      {local && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            const list = resolvePlaylistTracks();
            if (list.length > 0) {
              void downloadTracksBatch(list).catch(() => {});
              notify(`Downloading "${playlist.name}" offline…`);
            }
          }}
          className="ui-pressable flex min-h-[36px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-emerald-500/15 hover:text-white xl:min-h-[30px]"
        >
          <Download className="h-3.5 w-3.5 text-emerald-300" />
          <span>Download Offline</span>
        </button>
      )}

      {(local || onDelete) && (
        <>
          <div className="my-1 border-t border-white/[0.07]" />
          <button
            type="button"
            aria-expanded={toolsExpanded}
            onClick={() => setToolsExpanded((v) => !v)}
            className="ui-pressable flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[11px] font-semibold uppercase tracking-wider text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
          >
            <span>Playlist Tools</span>
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform ${toolsExpanded ? "rotate-180" : ""}`}
            />
          </button>

          {toolsExpanded && (
            <div className="space-y-0.5 pt-0.5">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onClose();
                  if (onDelete) {
                    onDelete();
                  } else if (local) {
                    removeLocalPlaylist(getLocalPlaylistsAccountKey(serverConfig), local.id);
                    notify(`Deleted playlist "${playlist.name}"`);
                  }
                }}
                className="ui-pressable flex min-h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-rose-300 hover:bg-rose-500/15 hover:text-rose-200 xl:min-h-[28px]"
              >
                <Trash2 className="h-3.5 w-3.5 text-rose-400" />
                <span>Delete Playlist</span>
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );

  const content = isTouchSheet ? (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[9999] flex items-end justify-center bg-black/60 backdrop-blur-xs"
    >
      {menuBody}
    </div>
  ) : (
    menuBody
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
