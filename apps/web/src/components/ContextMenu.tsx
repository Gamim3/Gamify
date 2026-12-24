import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Ban,
  Check,
  ChevronRight,
  Compass,
  Disc3,
  Download,
  Fingerprint,
  Heart,
  Info,
  ListEnd,
  ListPlus,
  ListStart,
  Mic2,
  Play,
  Plus,
  Radio,
  Share2,
  Star,
  Tag,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  Users,
  Wrench,
} from "lucide-react";
import { TagEditorModal } from "./TagEditorModal";
import { QuickPicardModal } from "./QuickPicardModal";
import { usePluginEnabled } from "./PluginSlotRenderer";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { PICARD_TAGGER_PLUGIN_ID } from "../plugins/picardTaggerPlugin";
import {
  createLocalPlaylist,
  getLocalPlaylistsAccountKey,
  loadLocalPlaylists,
  subscribeLocalPlaylists,
  syncPlaylistsWithCompanion,
  updateLocalPlaylist,
  type LocalPlaylist,
} from "../lib/localPlaylists";
import {
  isDontRecommendArtist,
  isDontRecommendTrack,
  toggleDontRecommendArtist,
  toggleDontRecommendTrack,
} from "../lib/smartQueueEngine";
import { computeClampedMenuPosition, isTouchSheetViewport } from "../lib/viewportMenu";
import { companionAuthHeaders } from "../store/clientContext";
import { isAbortError } from "../store/slices/offlineSlice";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Track } from "../types/music";

export interface ContextMenuState {
  x: number;
  y: number;
  tracks: Track[];
  contextList?: Track[];
  playlistId?: string;
  queueIndex?: number;
  fromQueue?: boolean;
  onNavigate?: () => void;
  onSelectMultiple?: () => void;
}

export interface ContextMenuProps {
  state: ContextMenuState | null;
  onClose: () => void;
  onInspectTrack?: (track: Track) => void;
}

type OpenSubmenu = "playlist" | "tools" | "recommendations" | null;

function appendTracksToLocalPlaylist(
  accountKey: string,
  playlist: LocalPlaylist,
  tracksToAdd: Track[]
): { updated: LocalPlaylist | null; addedCount: number } {
  const existingIds = new Set(playlist.trackIds);
  const newTracks = tracksToAdd.filter((t) => !existingIds.has(t.id));
  if (newTracks.length === 0) {
    return { updated: playlist, addedCount: 0 };
  }
  const nextTrackIds = [...playlist.trackIds, ...newTracks.map((t) => t.id)];
  const snapById = new Map(playlist.tracksSnapshot.map((t) => [t.id, t]));
  for (const t of newTracks) {
    snapById.set(t.id, t);
  }
  const updated = updateLocalPlaylist(accountKey, playlist.id, {
    trackIds: nextTrackIds,
    tracksSnapshot: Array.from(snapById.values()),
  });
  return { updated, addedCount: newTracks.length };
}

export function ContextMenu({ state, onClose, onInspectTrack }: ContextMenuProps) {
  const albums = useEmifyStore((s) => s.albums);
  const jamSession = useEmifyStore((s) => s.jamSession);
  const jamRole = useEmifyStore((s) => s.jamRole);
  const jamAddToQueue = useEmifyStore((s) => s.jamAddToQueue);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const playNext = useEmifyStore((s) => s.playNext);
  const addToQueue = useEmifyStore((s) => s.addToQueue);
  const queueAdventureToTrack = useEmifyStore((s) => s.queueAdventureToTrack);
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const queue = useEmifyStore((s) => s.queue);
  const currentQueueIndex = useEmifyStore((s) => s.queueIndex);
  const reorderQueue = useEmifyStore((s) => s.reorderQueue);
  const removeFromQueue = useEmifyStore((s) => s.removeFromQueue);
  const pruneQueueByDontRecommend = useEmifyStore((s) => s.pruneQueueByDontRecommend);
  const toggleStar = useEmifyStore((s) => s.toggleStar);
  const setTrackRating = useEmifyStore((s) => s.setTrackRating);
  const removeTrackFromPlaylist = useEmifyStore((s) => s.removeTrackFromPlaylist);
  const downloadTrackOffline = useEmifyStore((s) => s.downloadTrackOffline);
  const downloadTracksBatch = useEmifyStore((s) => s.downloadTracksBatch);
  const removeOfflineDownload = useEmifyStore((s) => s.removeOfflineDownload);
  const removeOfflineTracksBatch = useEmifyStore((s) => s.removeOfflineTracksBatch);
  const offlineTrackIds = useEmifyStore((s) => s.offlineTrackIds);
  const manualOfflineTrackIds = useEmifyStore((s) => s.manualOfflineTrackIds);
  const openAlbum = useEmifyStore((s) => s.openAlbum);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const openTrackInspector = useEmifyStore((s) => s.openTrackInspector);
  const openShareModal = useEmifyStore((s) => s.openShareModal);
  const setActiveTab = useEmifyStore((s) => s.setActiveTab);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const companionUrl = serverConfig.companionUrl;
  const createJamSession = useEmifyStore((s) => s.createJamSession);

  const accountKey = getLocalPlaylistsAccountKey(serverConfig);

  const menuRef = useRef<HTMLDivElement>(null);
  const [openSubmenu, setOpenSubmenu] = useState<OpenSubmenu>(null);
  const [localPlaylists, setLocalPlaylists] = useState<LocalPlaylist[]>(() =>
    loadLocalPlaylists(accountKey)
  );
  const [newPlaylistName, setNewPlaylistName] = useState("");
  const [tagEditorTracks, setTagEditorTracks] = useState<Track[] | null>(null);
  const [quickPicardTrack, setQuickPicardTrack] = useState<Track | null>(null);
  const picardPluginEnabled = usePluginEnabled(PICARD_TAGGER_PLUGIN_ID);
  const [isMobile, setIsMobile] = useState(isTouchSheetViewport);
  const [sheetDragY, setSheetDragY] = useState(0);
  const [sheetDragging, setSheetDragging] = useState(false);
  const sheetDragStartRef = useRef<number | null>(null);
  const [desktopPos, setDesktopPos] = useState<{
    left: number;
    top: number;
    maxHeight: number;
  }>({ left: 10, top: 10, maxHeight: 560 });

  useEffect(() => {
    setLocalPlaylists(loadLocalPlaylists(accountKey));
    return subscribeLocalPlaylists(() => {
      setLocalPlaylists(loadLocalPlaylists(accountKey));
    });
  }, [accountKey, state]);

  useEffect(() => {
    setOpenSubmenu(null);
    setNewPlaylistName("");
    setSheetDragY(0);
    setSheetDragging(false);
    sheetDragStartRef.current = null;
  }, [state]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setIsMobile(isTouchSheetViewport());
    window.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
    };
  }, []);

  useLayoutEffect(() => {
    if (!state || isMobile || typeof window === "undefined") return;
    const computePosition = () => {
      const vw = window.visualViewport?.width ?? window.innerWidth;
      const el = menuRef.current;
      const measuredW = el ? el.offsetWidth : vw < 1280 ? 296 : 304;
      const measuredH = el ? el.scrollHeight : 420;
      const clamped = computeClampedMenuPosition(state.x, state.y, measuredW, measuredH);
      setDesktopPos({
        left: clamped.left,
        top: clamped.top,
        maxHeight: clamped.maxHeight,
      });
    };
    computePosition();
    window.addEventListener("resize", computePosition);
    window.visualViewport?.addEventListener("resize", computePosition);
    return () => {
      window.removeEventListener("resize", computePosition);
      window.visualViewport?.removeEventListener("resize", computePosition);
    };
  }, [state, isMobile, openSubmenu, localPlaylists.length]);

  useEffect(() => {
    if (!state) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = Array.from(
          menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []
        );
        if (items.length === 0) return;
        e.preventDefault();
        const activeIdx = items.findIndex((el) => el === document.activeElement);
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx =
          activeIdx < 0
            ? delta > 0
              ? 0
              : items.length - 1
            : (activeIdx + delta + items.length) % items.length;
        items[nextIdx]?.focus();
      }
    };

    const onPointerDown = (e: PointerEvent | MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [state, onClose]);

  if (!state || state.tracks.length === 0) {
    return (
      <>
        {tagEditorTracks ? (
          <TagEditorModal tracks={tagEditorTracks} onClose={() => setTagEditorTracks(null)} />
        ) : null}
        {!IS_GAMIFY_LITE && picardPluginEnabled && quickPicardTrack ? (
          <QuickPicardModal
            open
            onClose={() => setQuickPicardTrack(null)}
            mode="track"
            track={quickPicardTrack}
            tracks={[quickPicardTrack]}
          />
        ) : null}
      </>
    );
  }

  const tracks = state.tracks;
  const isBatch = tracks.length > 1;
  const primary = tracks[0];
  const trackIds = tracks.map((t) => t.id);
  const allStarred = tracks.every((t) => t.starred);
  const hasNavidrome = tracks.some((t) => t.source === "navidrome");
  const canAddToJam =
    Boolean(jamSession) &&
    (jamRole === "host" ||
      (!jamSession!.queueLocked && jamSession!.permissions.guestCanAdd));

  const isInQueue = typeof state.queueIndex === "number" && state.queueIndex >= 0;
  const canStartAdventure =
    !isBatch && Boolean(currentTrack) && currentTrack?.id !== primary.id;
  const adventureTooltip = !currentTrack
    ? "Start playing a track first to build a Bridge Path"
    : currentTrack.id === primary.id
      ? "Already playing this track"
      : isBatch
        ? "Select a single track for Bridge Path"
        : `Queue 5-track Bridge Path to "${primary.title}"`;

  const toggleSubmenu = (which: Exclude<OpenSubmenu, null>) => {
    setOpenSubmenu((prev) => (prev === which ? null : which));
  };

  const handlePlayNow = () => {
    if (isInQueue) {
      playTrack(primary, queue, state.queueIndex);
    } else {
      playTrack(primary, isBatch ? tracks : (state.contextList ?? tracks));
    }
    onClose();
  };

  const handleStartRadio = () => {
    if (isBatch) return;
    onClose();
    useEmifyStore.getState().startRadio(primary, "Blend");
  };

  const handleQueueAdventure = () => {
    if (!canStartAdventure) return;
    queueAdventureToTrack(primary, 5);
    onClose();
  };

  const handlePlayNext = () => {
    if (isInQueue && !isBatch && state.queueIndex !== undefined) {
      const targetIdx =
        state.queueIndex < currentQueueIndex
          ? currentQueueIndex
          : Math.min(queue.length - 1, currentQueueIndex + 1);
      if (state.queueIndex !== targetIdx) {
        reorderQueue(state.queueIndex, targetIdx);
      }
      notify(`Moved "${primary.title}" to Play Next`);
    } else {
      for (let i = tracks.length - 1; i >= 0; i--) {
        playNext(tracks[i]);
      }
    }
    onClose();
  };

  const handlePlayLast = () => {
    if (isInQueue && !isBatch && state.queueIndex !== undefined) {
      const lastIdx = Math.max(0, queue.length - 1);
      if (state.queueIndex !== lastIdx) {
        reorderQueue(state.queueIndex, lastIdx);
      }
      notify(`Moved "${primary.title}" to end of queue`);
    } else {
      for (const t of tracks) {
        addToQueue(t);
      }
    }
    onClose();
  };

  const handleQuickSteer = (direction: "more" | "less") => {
    if (IS_GAMIFY_LITE || isBatch) return;
    useEmifyStore.getState().quickSteerQueueTrack(primary, direction);
    notify(
      direction === "more"
        ? `More like "${primary.title}" — steered upcoming queue`
        : `Less like "${primary.title}" — softly steered upcoming queue`,
      { tone: direction === "more" ? "success" : "default" }
    );
    onClose();
  };

  const handleRemoveFromQueue = () => {
    if (isInQueue && state.queueIndex !== undefined) {
      removeFromQueue(state.queueIndex);
    }
    onClose();
  };

  const handleAddToJamQueue = () => {
    for (const t of tracks) {
      jamAddToQueue(t);
    }
    onClose();
  };

  const handleToggleStar = () => {
    if (!isBatch) {
      toggleStar(primary.id);
    } else if (allStarred) {
      tracks.forEach((t) => toggleStar(t.id));
    } else {
      tracks.filter((t) => !t.starred).forEach((t) => toggleStar(t.id));
    }
    onClose();
  };

  const handleAddToLocalPlaylist = async (pl: LocalPlaylist) => {
    const { addedCount } = appendTracksToLocalPlaylist(accountKey, pl, tracks);
    notify(
      addedCount > 0
        ? `Added ${addedCount === 1 ? `"${primary.title}"` : `${addedCount} tracks`} to "${pl.name}"`
        : `Already in "${pl.name}"`,
      { tone: addedCount > 0 ? "success" : "default" }
    );
    void syncPlaylistsWithCompanion(companionUrl, companionAuthHeaders(serverConfig), accountKey);
    onClose();
  };

  const handleCreateLocalPlaylist = async (name: string) => {
    const created = createLocalPlaylist(accountKey, name, { tracks });
    notify(`Created "${created.name}" (${tracks.length} track${tracks.length === 1 ? "" : "s"})`, {
      tone: "success",
    });
    void syncPlaylistsWithCompanion(companionUrl, companionAuthHeaders(serverConfig), accountKey);
    onClose();
  };

  const handleOfflineAction = () => {
    if (!isBatch) {
      if (primary.source === "downloaded") {
        void removeOfflineDownload(primary.id).catch(() => {});
      } else if (primary.source === "navidrome") {
        void downloadTrackOffline(primary).catch((err) => {
          if (!isAbortError(err)) {
            // Non-abort failures are cleaned up via store finally without leaking unhandled rejections
          }
        });
      }
    } else if (hasNavidrome) {
      void downloadTracksBatch(tracks).catch(() => {});
    }
    onClose();
  };

  const handleInspect = () => {
    if (onInspectTrack) {
      onInspectTrack(primary);
    } else {
      openTrackInspector(primary);
    }
    onClose();
  };

  const handleGoToAlbum = () => {
    state.onNavigate?.();
    const matched = albums.find(
      (a) => a.id === primary.albumId || a.name === primary.album
    );
    if (matched) {
      void openAlbum(matched);
    } else if (primary.albumId) {
      void openAlbum({
        id: primary.albumId,
        name: primary.album,
        artist: primary.artist,
        artistId: primary.artistId,
        year: primary.year,
        genre: primary.genre,
        songCount: 1,
        coverArtUrl: primary.coverArtUrl,
        coverArtId: primary.coverArtId,
        palette: primary.palette,
      });
    }
    onClose();
  };

  const handleGoToArtist = () => {
    state.onNavigate?.();
    void openArtist(primary.artist, primary.artistId);
    onClose();
  };

  const handleRemoveFromPlaylist = () => {
    if (!state.playlistId) return;
    tracks.forEach((t) => removeTrackFromPlaylist(state.playlistId!, t.id));
    onClose();
  };

  const itemClass =
    "flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-violet-500/15 hover:text-white xl:min-h-[34px] xl:py-1.5";
  const subItemClass =
    "flex min-h-[44px] w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] text-zinc-200 transition hover:bg-violet-500/15 hover:text-white xl:min-h-[34px] xl:py-1";

  const menuContent = (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Track actions"
      onContextMenu={(e) => e.preventDefault()}
      onClick={(e) => e.stopPropagation()}
      style={
        isMobile
          ? undefined
          : {
              left: desktopPos.left,
              top: desktopPos.top,
              maxHeight: desktopPos.maxHeight,
            }
      }
      className={
        isMobile
          ? "fixed inset-x-2 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-[9999] max-h-[75dvh] overflow-y-auto rounded-2xl border border-white/15 bg-[#151621] p-2 text-xs text-zinc-100 shadow-2xl shadow-black/85 ring-1 ring-black/60"
          : "fixed z-[9999] w-[296px] overflow-y-auto rounded-xl border border-white/15 bg-[#151621] p-1.5 text-xs text-zinc-100 shadow-2xl shadow-black/85 ring-1 ring-black/60 xl:w-[304px]"
      }
    >
      {/* Header summary */}
      <div className="mb-1 border-b border-white/[0.07] px-2.5 py-1.5">
        <div className="truncate font-semibold text-white">
          {isBatch ? `${tracks.length} tracks selected` : primary.title}
        </div>
        {!isBatch && (
          <div className="truncate text-[11px] text-zinc-400">{primary.artist}</div>
        )}
      </div>

      {/* Group 1: Full-width Play Hero + Roomy 2x2 Secondary Tile Grid */}
      <div className="space-y-2 px-2 py-2" data-testid="context-menu-action-tiles">
        <button
          type="button"
          role="menuitem"
          aria-label="Play Now"
          title="Play Now"
          onClick={handlePlayNow}
          className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-violet-400/35 bg-violet-500/20 px-3 py-2 text-xs font-semibold text-violet-100 transition hover:bg-violet-500/30 hover:text-white xl:min-h-[34px]"
        >
          <Play className="h-4 w-4 fill-current text-violet-200" />
          <span>Play Now</span>
        </button>

        <div className="grid grid-cols-2 gap-2" data-testid="context-menu-action-grid">
          <button
            type="button"
            role="menuitem"
            aria-label="Play Next"
            title="Play Next"
            onClick={handlePlayNext}
            className="flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 py-2 text-xs font-medium text-zinc-200 transition hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white xl:min-h-[34px]"
          >
            <ListStart className="h-4 w-4 shrink-0 text-zinc-300" />
            <span className="truncate">Play Next</span>
          </button>

          <button
            type="button"
            role="menuitem"
            aria-label={isInQueue ? "Play Last" : "Add to Queue"}
            title={isInQueue ? "Play Last" : "Add to Queue"}
            onClick={handlePlayLast}
            className="flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 py-2 text-xs font-medium text-zinc-200 transition hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white xl:min-h-[34px]"
          >
            {isInQueue ? (
              <ListEnd className="h-4 w-4 shrink-0 text-zinc-300" />
            ) : (
              <ListPlus className="h-4 w-4 shrink-0 text-zinc-300" />
            )}
            <span className="truncate">{isInQueue ? "Play Last" : "Play Last"}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            aria-label="Endless Queue"
            title={isBatch ? "Select a single track to start Endless Queue" : `Start Endless Queue from ${primary.title}`}
            disabled={isBatch}
            onClick={() => void handleStartRadio()}
            className="flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 py-2 text-xs font-medium text-zinc-200 transition hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white disabled:cursor-not-allowed disabled:opacity-40 xl:min-h-[34px]"
          >
            <Radio className="h-4 w-4 shrink-0 text-violet-300" />
            <span className="truncate">Endless Queue</span>
          </button>

          <button
            type="button"
            role="menuitem"
            aria-label="Bridge Path"
            title={adventureTooltip}
            disabled={!canStartAdventure}
            onClick={handleQueueAdventure}
            className="flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-indigo-400/30 bg-indigo-500/15 px-3 py-2 text-xs font-medium text-indigo-200 transition hover:bg-indigo-500/25 hover:text-white disabled:cursor-not-allowed disabled:opacity-40 xl:min-h-[34px]"
          >
            <Compass className="h-4 w-4 shrink-0 text-indigo-300" />
            <span className="truncate">Bridge Path</span>
          </button>
        </div>
      </div>

      {!IS_GAMIFY_LITE && !isBatch && Boolean(state.fromQueue) && (
        <div
          data-testid="context-menu-flow-steer"
          className="grid grid-cols-2 gap-1.5 px-2 pb-1.5"
        >
          <button
            type="button"
            role="menuitem"
            data-testid="context-menu-steer-more"
            onClick={() => handleQuickSteer("more")}
            className="flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-emerald-400/25 bg-emerald-500/10 px-2.5 py-1.5 text-xs font-medium text-emerald-200 transition hover:border-emerald-400/45 hover:bg-emerald-500/20 hover:text-white xl:min-h-[34px]"
          >
            <ThumbsUp className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">More like this</span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="context-menu-steer-less"
            onClick={() => handleQuickSteer("less")}
            className="flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-amber-400/25 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-200 transition hover:border-amber-400/45 hover:bg-amber-500/20 hover:text-white xl:min-h-[34px]"
          >
            <ThumbsDown className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">Less like this</span>
          </button>
        </div>
      )}

      {isInQueue && (
        <button
          type="button"
          role="menuitem"
          onClick={handleRemoveFromQueue}
          className="flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-rose-300 transition hover:bg-rose-500/15 hover:text-rose-200 xl:min-h-[34px] xl:py-1.5"
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span>Remove from Queue</span>
        </button>
      )}

      {canAddToJam && (
        <button type="button" role="menuitem" onClick={handleAddToJamQueue} className={itemClass}>
          <Users className="h-3.5 w-3.5 text-violet-300" />
          <span>Add to Jam Queue</span>
        </button>
      )}

      <div className="my-1 border-t border-white/[0.07]" />

      {/* Group 2: Distinct Favorite & Rating Card */}
      <div
        data-testid="context-menu-favorite-card"
        className="mx-1.5 my-2 flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-2 py-1.5"
      >
        <button
          type="button"
          role="menuitem"
          onClick={handleToggleStar}
          className={`flex min-h-[44px] items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-medium transition xl:min-h-[34px] ${
            allStarred
              ? "bg-violet-500/20 text-violet-100 hover:bg-violet-500/30"
              : "text-zinc-200 hover:bg-white/[0.08] hover:text-white"
          }`}
        >
          <Heart
            className={`h-3.5 w-3.5 shrink-0 ${allStarred ? "fill-violet-400 text-violet-400" : "text-zinc-400"}`}
          />
          <span className="truncate">{allStarred ? "Unfavorite" : "Favorite"}</span>
        </button>
        {!isBatch && (
          <div className="flex shrink-0 items-center gap-0.5" aria-label="Track rating">
            {[1, 2, 3, 4, 5].map((star) => (
              <button
                key={star}
                type="button"
                onClick={() => {
                  setTrackRating(primary.id, star);
                  onClose();
                }}
                aria-label={`Rate ${star} stars`}
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-zinc-500 transition hover:bg-white/10 hover:text-violet-300 xl:min-h-[28px] xl:min-w-[28px]"
              >
                <Star
                  className={`h-3.5 w-3.5 ${
                    (primary.rating ?? 0) >= star ? "fill-violet-400 text-violet-400" : ""
                  }`}
                />
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Add to Playlist submenu (local-first account-synced playlists) */}
      <div>
        <button
          type="button"
          role="menuitem"
          aria-expanded={openSubmenu === "playlist"}
          onClick={() => toggleSubmenu("playlist")}
          className="flex min-h-[44px] w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition hover:bg-violet-500/15 hover:text-white xl:min-h-[34px] xl:py-1.5"
        >
          <span className="flex items-center gap-2.5">
            <Plus className="h-3.5 w-3.5 text-zinc-400" />
            Add to Playlist
          </span>
          <ChevronRight
            className={`h-3.5 w-3.5 text-zinc-500 transition ${openSubmenu === "playlist" ? "rotate-90" : ""}`}
          />
        </button>

        {openSubmenu === "playlist" && (
          <div className="mt-1 space-y-1 pl-3 pr-1 pb-1">
            {localPlaylists.length === 0 ? (
              <div className="px-2 py-1 text-[11px] text-zinc-500">
                No local playlists yet — create one below
              </div>
            ) : (
              <div className="max-h-40 space-y-0.5 overflow-y-auto">
                {localPlaylists.map((pl) => (
                  <button
                    key={pl.id}
                    type="button"
                    onClick={() => void handleAddToLocalPlaylist(pl)}
                    className="flex min-h-[44px] w-full items-center justify-between rounded-md px-2 py-1 text-left text-[11px] text-zinc-200 hover:bg-violet-500/15 hover:text-white xl:min-h-[32px]"
                  >
                    <span className="truncate">{pl.name}</span>
                    {trackIds.every((id) => pl.trackIds.includes(id)) && (
                      <Check className="h-3 w-3 shrink-0 text-emerald-400" />
                    )}
                  </button>
                ))}
              </div>
            )}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const name = newPlaylistName.trim();
                if (!name) return;
                void handleCreateLocalPlaylist(name);
              }}
              className="flex items-center gap-1 pt-1"
            >
              <input
                type="text"
                value={newPlaylistName}
                onChange={(e) => setNewPlaylistName(e.target.value)}
                placeholder="New playlist…"
                className="min-h-[44px] min-w-0 flex-1 rounded-md border border-white/10 bg-white/[0.05] px-2 py-1 text-[11px] text-white placeholder-zinc-500 outline-none focus:border-violet-400 xl:min-h-[30px]"
              />
              <button
                type="submit"
                className="min-h-[44px] min-w-[44px] shrink-0 rounded-md bg-violet-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-violet-500 xl:min-h-[30px] xl:min-w-[30px]"
              >
                Add
              </button>
            </form>
          </div>
        )}
      </div>

      {!isBatch && (primary.albumId || albums.some((a) => a.name === primary.album)) && (
        <button type="button" role="menuitem" onClick={handleGoToAlbum} className={itemClass}>
          <Disc3 className="h-3.5 w-3.5 text-zinc-400" />
          <span>Go to Album</span>
        </button>
      )}

      {!isBatch && (
        <button type="button" role="menuitem" onClick={handleGoToArtist} className={itemClass}>
          <Mic2 className="h-3.5 w-3.5 text-zinc-400" />
          <span>Go to Artist</span>
        </button>
      )}

      {!isBatch && (
        <>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              openShareModal(primary);
              onClose();
            }}
            className={itemClass}
          >
            <Share2 className="h-3.5 w-3.5 text-zinc-400" />
            <span>Share Track…</span>
          </button>

          <button type="button" role="menuitem" onClick={handleInspect} className={itemClass}>
            <Info className="h-3.5 w-3.5 text-violet-300" />
            <span>Track Info &amp; DSP…</span>
          </button>
        </>
      )}

      <div className="my-1.5 border-t border-white/[0.07]" />

      {/* Group 3: More Tools submenu */}
      <div>
        <button
          type="button"
          role="menuitem"
          aria-expanded={openSubmenu === "tools"}
          onClick={() => toggleSubmenu("tools")}
          className="flex min-h-[44px] w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition hover:bg-violet-500/15 hover:text-white xl:min-h-[34px] xl:py-1.5"
        >
          <span className="flex items-center gap-2.5">
            <Wrench className="h-3.5 w-3.5 text-zinc-400" />
            More Tools
          </span>
          <ChevronRight
            className={`h-3.5 w-3.5 text-zinc-500 transition ${openSubmenu === "tools" ? "rotate-90" : ""}`}
          />
        </button>

        {openSubmenu === "tools" && (
          <div className="mt-1 space-y-0.5 pl-3 pr-1 pb-1">
            {!isBatch && !IS_GAMIFY_LITE && picardPluginEnabled && (
              <button
                type="button"
                role="menuitem"
                data-testid="track-ctx-quick-picard"
                onClick={() => {
                  setQuickPicardTrack(primary);
                  onClose();
                }}
                className={subItemClass}
              >
                <Fingerprint className="h-3.5 w-3.5 text-emerald-300" />
                <span>Quick Picard / Fingerprint Fix</span>
              </button>
            )}
            {!isBatch && primary.source !== "local_private" && (
              <>
                {(!offlineTrackIds.includes(primary.id) ||
                  !manualOfflineTrackIds.includes(primary.id)) && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      void downloadTrackOffline(primary, undefined, { origin: "manual" }).catch(
                        (err) => {
                          if (!isAbortError(err)) {
                            // handled via store
                          }
                        }
                      );
                      onClose();
                    }}
                    className={subItemClass}
                  >
                    <Download className="h-3.5 w-3.5 text-emerald-300" />
                    <span>
                      {offlineTrackIds.includes(primary.id)
                        ? "Pin Offline (Keep Permanently)"
                        : "Download Offline"}
                    </span>
                  </button>
                )}
                {offlineTrackIds.includes(primary.id) && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      void removeOfflineDownload(primary.id).catch(() => {});
                      onClose();
                    }}
                    className="flex min-h-[44px] w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] text-rose-300 transition hover:bg-rose-500/15 hover:text-rose-200 xl:min-h-[34px] xl:py-1"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>
                      {manualOfflineTrackIds.includes(primary.id)
                        ? "Remove from Downloaded"
                        : "Remove from Cache"}
                    </span>
                  </button>
                )}
              </>
            )}

            {isBatch && (
              <>
                {hasNavidrome && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={handleOfflineAction}
                    className={subItemClass}
                  >
                    <Download className="h-3.5 w-3.5 text-emerald-300" />
                    <span>Download Offline ({tracks.length})</span>
                  </button>
                )}
                {tracks.some((t) => offlineTrackIds.includes(t.id)) && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      void removeOfflineTracksBatch(tracks.map((t) => t.id)).catch(() => {});
                      onClose();
                    }}
                    className="flex min-h-[44px] w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] text-rose-300 transition hover:bg-rose-500/15 hover:text-rose-200 xl:min-h-[34px] xl:py-1"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Remove Selected from Offline Cache</span>
                  </button>
                )}
              </>
            )}

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setTagEditorTracks(tracks);
                onClose();
              }}
              className={subItemClass}
            >
              <Tag className="h-3.5 w-3.5 text-fuchsia-300" />
              <span>
                {isBatch ? `Edit Tags (${tracks.length} tracks)…` : "Edit Tags & Metadata…"}
              </span>
            </button>

            {!isBatch && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onClose();
                  if (!jamSession) {
                    void createJamSession(false);
                  }
                  setActiveTab("connect");
                }}
                className={subItemClass}
              >
                <Users className="h-3.5 w-3.5 text-violet-300" />
                <span>{jamSession ? "Open Jamify Session" : "Start Jamify Session"}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Group 4: Recommendations submenu */}
      {!isBatch && (
        <div>
          <button
            type="button"
            role="menuitem"
            aria-expanded={openSubmenu === "recommendations"}
            onClick={() => toggleSubmenu("recommendations")}
            className="flex min-h-[44px] w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition hover:bg-violet-500/15 hover:text-white xl:min-h-[34px] xl:py-1.5"
          >
            <span className="flex items-center gap-2.5">
              <Ban className="h-3.5 w-3.5 text-rose-400" />
              Recommendations
            </span>
            <ChevronRight
              className={`h-3.5 w-3.5 text-zinc-500 transition ${openSubmenu === "recommendations" ? "rotate-90" : ""}`}
            />
          </button>

          {openSubmenu === "recommendations" && (
            <div className="mt-1 space-y-0.5 pl-3 pr-1 pb-1">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const hidden = toggleDontRecommendTrack(primary.id);
                  if (hidden) {
                    pruneQueueByDontRecommend({ trackId: primary.id });
                  }
                  notify(
                    hidden
                      ? `Won't recommend "${primary.title}" (removed from queue)`
                      : `Recommendations re-enabled for "${primary.title}"`,
                    { tone: hidden ? "warning" : "default" }
                  );
                  onClose();
                }}
                className={`flex min-h-[44px] w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] transition xl:min-h-[34px] xl:py-1 ${
                  isDontRecommendTrack(primary.id)
                    ? "text-rose-300 hover:bg-rose-500/15"
                    : "text-zinc-200 hover:bg-rose-500/15 hover:text-rose-200"
                }`}
              >
                <Ban className="h-3.5 w-3.5 text-rose-400" />
                <span>
                  {isDontRecommendTrack(primary.id)
                    ? "Allow Track Recommendations"
                    : "Don't Recommend Track"}
                </span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const hidden = toggleDontRecommendArtist(primary.artist);
                  if (hidden) {
                    pruneQueueByDontRecommend({ artistName: primary.artist });
                  }
                  notify(
                    hidden
                      ? `Won't recommend "${primary.artist}" (removed from queue)`
                      : `Recommendations re-enabled for "${primary.artist}"`,
                    { tone: hidden ? "warning" : "default" }
                  );
                  onClose();
                }}
                className={`flex min-h-[44px] w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] transition xl:min-h-[34px] xl:py-1 ${
                  isDontRecommendArtist(primary.artist)
                    ? "text-rose-300 hover:bg-rose-500/15"
                    : "text-zinc-200 hover:bg-rose-500/15 hover:text-rose-200"
                }`}
              >
                <Ban className="h-3.5 w-3.5 text-rose-400" />
                <span>
                  {isDontRecommendArtist(primary.artist)
                    ? "Allow Artist Recommendations"
                    : "Don't Recommend Artist"}
                </span>
              </button>
            </div>
          )}
        </div>
      )}

      {state.onSelectMultiple && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            state.onSelectMultiple?.();
            onClose();
          }}
          className={itemClass}
        >
          <Check className="h-3.5 w-3.5 text-violet-400" />
          <span>Select multiple tracks</span>
        </button>
      )}

      {state.playlistId && (
        <button
          type="button"
          role="menuitem"
          onClick={handleRemoveFromPlaylist}
          className="mt-1 flex min-h-[44px] w-full items-center gap-2.5 rounded-lg border-t border-white/[0.07] px-2.5 py-2 text-left text-amber-300 transition hover:bg-amber-500/15 xl:min-h-[34px] xl:py-1.5"
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span>Remove from Playlist</span>
        </button>
      )}
    </div>
  );

  const rendered = isMobile ? (
    <div
      onClick={onClose}
      style={{
        backgroundColor:
          sheetDragY > 0
            ? `rgba(0, 0, 0, ${Math.max(0.1, 0.65 * (1 - sheetDragY / 360))})`
            : undefined,
        transition: sheetDragging ? "none" : "background-color 220ms ease-out",
      }}
      className="animate-backdrop-fade fixed inset-0 z-[9998] flex items-end justify-center bg-black/65 backdrop-blur-xs"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        onTouchStart={(e) => {
          const t = e.touches[0];
          const el = menuRef.current;
          if (!t || (el && el.scrollTop > 2)) return;
          sheetDragStartRef.current = t.clientY;
        }}
        onTouchMove={(e) => {
          const startY = sheetDragStartRef.current;
          const t = e.touches[0];
          if (startY === null || !t) return;
          const dy = t.clientY - startY;
          if (dy > 4) {
            setSheetDragging(true);
            setSheetDragY(dy);
          } else if (sheetDragging) {
            setSheetDragY(0);
          }
        }}
        onTouchEnd={() => {
          const dy = sheetDragY;
          sheetDragStartRef.current = null;
          setSheetDragging(false);
          if (dy > 80) {
            setSheetDragY(window.innerHeight || 700);
            window.setTimeout(() => {
              setSheetDragY(0);
              onClose();
            }, 180);
          } else {
            setSheetDragY(0);
          }
        }}
        style={{
          transform: sheetDragY > 0 ? `translate3d(0, ${sheetDragY}px, 0)` : undefined,
          transition: sheetDragging ? "none" : "transform 220ms cubic-bezier(0.22, 1, 0.36, 1)",
        }}
        className="animate-sheet-enter-up w-full max-w-md will-change-transform"
      >
        {menuContent}
      </div>
    </div>
  ) : (
    menuContent
  );

  const modal = (
    <>
      {tagEditorTracks ? (
        <TagEditorModal tracks={tagEditorTracks} onClose={() => setTagEditorTracks(null)} />
      ) : null}
      {!IS_GAMIFY_LITE && picardPluginEnabled && quickPicardTrack ? (
        <QuickPicardModal
          open
          onClose={() => setQuickPicardTrack(null)}
          mode="track"
          track={quickPicardTrack}
          tracks={[quickPicardTrack]}
        />
      ) : null}
    </>
  );

  if (typeof document !== "undefined") {
    return (
      <>
        {createPortal(rendered, document.body)}
        {modal}
      </>
    );
  }
  return (
    <>
      {rendered}
      {modal}
    </>
  );
}
