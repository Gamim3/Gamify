import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Ban, Download, ListPlus, Mic2, Play, Share2, Shuffle, Sparkles, Users } from "lucide-react";
import {
  analyzeAlbumCompletionLocal,
  checkAlbumCompletionRemote,
  completeAlbumViaYubal,
} from "../lib/libraryTools";
import {
  isDontRecommendAlbum,
  toggleDontRecommendAlbum,
} from "../lib/smartQueueEngine";
import { computeClampedMenuPosition, isTouchSheetViewport } from "../lib/viewportMenu";
import { getActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Album, Track } from "../types/music";

export interface AlbumContextMenuState {
  x: number;
  y: number;
  album: Album;
}

export function AlbumContextMenu({
  state,
  onClose,
}: {
  state: AlbumContextMenuState | null;
  onClose: () => void;
}) {
  const tracks = useEmifyStore((s) => s.tracks);
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const loadAlbumAndPlay = useEmifyStore((s) => s.loadAlbumAndPlay);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const addToQueue = useEmifyStore((s) => s.addToQueue);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const downloadTracksBatch = useEmifyStore((s) => s.downloadTracksBatch);
  const jamSession = useEmifyStore((s) => s.jamSession);
  const jamRole = useEmifyStore((s) => s.jamRole);
  const jamAddTracksBatch = useEmifyStore((s) => s.jamAddTracksBatch);

  const menuRef = useRef<HTMLDivElement>(null);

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

  const { album } = state;

  const resolveAlbumTracks = async (): Promise<Track[]> => {
    const local = tracks.filter((t) => t.albumId === album.id || t.album === album.name);
    if (local.length >= Math.max(1, album.songCount)) return local;
    const client = getActiveSubsonicClient();
    if (sessionStatus === "authenticated" && client) {
      try {
        const fetched = await client.getAlbumTracks(album.id);
        if (fetched.length > 0) return fetched;
      } catch {
        // fall back to local
      }
    }
    return local;
  };

  const isTouchSheet = isTouchSheetViewport();
  const clamped = computeClampedMenuPosition(state.x, state.y, 224, 360);
  const left = clamped.left;
  const top = clamped.top;

  const menuBody = (
    <div
      ref={menuRef}
      role="menu"
      aria-label={`Actions for ${album.name}`}
      onContextMenu={(e) => e.preventDefault()}
      onClick={(e) => e.stopPropagation()}
      style={isTouchSheet ? undefined : { left, top, maxHeight: clamped.maxHeight }}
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
        <div className="truncate font-semibold text-white">{album.name}</div>
        <div className="truncate text-[11px] text-zinc-400">{album.artist}</div>
      </div>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          void loadAlbumAndPlay(album);
          onClose();
        }}
        className="flex min-h-[38px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-violet-500/15 hover:text-white xl:min-h-[32px]"
      >
        <Play className="h-3.5 w-3.5 text-violet-300" />
        <span>Play Album</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={async () => {
          onClose();
          const list = await resolveAlbumTracks();
          if (list.length > 0) {
            const shuffled = [...list].sort(() => Math.random() - 0.5);
            playTrack(shuffled[0], shuffled);
            notify(`Shuffling ${album.name} (${shuffled.length} tracks)`);
          } else {
            void loadAlbumAndPlay(album);
          }
        }}
        className="flex min-h-[38px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-violet-500/15 hover:text-white xl:min-h-[32px]"
      >
        <Shuffle className="h-3.5 w-3.5 text-zinc-400" />
        <span>Shuffle Album</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={async () => {
          onClose();
          const list = await resolveAlbumTracks();
          list.forEach((t) => addToQueue(t));
          if (list.length > 0) {
            notify(`Added ${list.length} tracks from ${album.name} to queue`);
          }
        }}
        className="flex min-h-[38px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-violet-500/15 hover:text-white xl:min-h-[32px]"
      >
        <ListPlus className="h-3.5 w-3.5 text-zinc-400" />
        <span>Add to Queue</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          void openArtist(album.artist, album.artistId);
          onClose();
        }}
        className="flex min-h-[38px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-violet-500/15 hover:text-white xl:min-h-[32px]"
      >
        <Mic2 className="h-3.5 w-3.5 text-zinc-400" />
        <span>Go to Artist</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          const hidden = toggleDontRecommendAlbum(album.id);
          notify(
            hidden
              ? `Won't recommend "${album.name}" (heavy queue/radio penalty)`
              : `Recommendations re-enabled for "${album.name}"`,
            { tone: hidden ? "warning" : "default" }
          );
          onClose();
        }}
        className={`flex min-h-[38px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition xl:min-h-[32px] ${
          isDontRecommendAlbum(album.id)
            ? "text-rose-300 hover:bg-rose-500/15"
            : "hover:bg-rose-500/15 hover:text-rose-200"
        }`}
      >
        <Ban className="h-3.5 w-3.5 text-rose-400" />
        <span>
          {isDontRecommendAlbum(album.id)
            ? "Allow Album Recommendations"
            : "Don't Recommend Album"}
        </span>
      </button>

      <div className="my-1 border-t border-white/[0.07]" />

      {jamSession &&
        (jamRole === "host" ||
          (!jamSession.queueLocked && jamSession.permissions.guestCanAdd)) && (
          <button
            type="button"
            role="menuitem"
            onClick={async () => {
              onClose();
              const list = await resolveAlbumTracks();
              const count = jamAddTracksBatch(list);
              if (count > 0) {
                notify(`Added ${count} tracks from "${album.name}" to Jam`, { tone: "success" });
              }
            }}
            className="flex min-h-[38px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-violet-500/15 hover:text-white xl:min-h-[32px]"
          >
            <Users className="h-3.5 w-3.5 text-violet-300" />
            <span>Add Album to Jamify</span>
          </button>
        )}

      <button
        type="button"
        role="menuitem"
        onClick={async () => {
          onClose();
          const list = await resolveAlbumTracks();
          useEmifyStore.getState().openShareModal({
            kind: "album",
            id: album.id,
            title: album.name,
            subtitle: album.artist,
            coverArtUrl: album.coverArtUrl,
            tracks: list,
          });
        }}
        className="flex min-h-[38px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-violet-500/15 hover:text-white xl:min-h-[32px]"
      >
        <Share2 className="h-3.5 w-3.5 text-violet-300" />
        <span>Share Album</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={async () => {
          onClose();
          const list = await resolveAlbumTracks();
          if (list.length > 0) {
            void downloadTracksBatch(list).catch(() => {});
            notify(`Downloading ${album.name} offline (pinned)…`);
          }
        }}
        className="flex min-h-[38px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-violet-500/15 hover:text-white xl:min-h-[32px]"
      >
        <Download className="h-3.5 w-3.5 text-zinc-400" />
        <span>Download Offline (Pinned)</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={async () => {
          onClose();
          const list = await resolveAlbumTracks();
          const removed = await useEmifyStore
            .getState()
            .removeOfflineTracksBatch(list.map((t) => t.id));
          if (removed > 0) {
            notify(`Removed ${removed} cached track${removed === 1 ? "" : "s"} from ${album.name}`);
          } else {
            notify(`No cached tracks found for ${album.name}`);
          }
        }}
        className="flex min-h-[38px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-rose-500/15 hover:text-rose-200 xl:min-h-[32px]"
      >
        <Download className="h-3.5 w-3.5 text-rose-300" />
        <span>Remove from Offline Cache</span>
      </button>

      {sessionStatus === "authenticated" && (
        <button
          type="button"
          role="menuitem"
          onClick={async () => {
            onClose();
            const cfg = useEmifyStore.getState().serverConfig;
            try {
              notify(`Checking "${album.name}" completion…`);
              const list = await resolveAlbumTracks();
              let report = analyzeAlbumCompletionLocal(album, list);
              try {
                report = await checkAlbumCompletionRemote(cfg, album, list);
              } catch {
                // fall back to local heuristic if remote check fails
              }
              if (report.missingTracks.length === 0) {
                notify(`"${album.name}" looks complete (${report.actualCount}/${report.expectedCount} tracks)`, {
                  tone: "success",
                });
                return;
              }
              const res = await completeAlbumViaYubal(
                cfg,
                album.name,
                album.artist,
                report.missingTracks
              );
              notify(
                `Queued ${res.queued} missing track${res.queued === 1 ? "" : "s"} for "${album.name}" via Yubal`,
                { tone: res.queued > 0 ? "success" : "warning" }
              );
            } catch (err) {
              notify(
                err instanceof Error ? err.message : "Could not complete album via Yubal",
                { tone: "warning" }
              );
            }
          }}
          className="flex min-h-[38px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-violet-500/15 hover:text-white xl:min-h-[32px]"
        >
          <Sparkles className="h-3.5 w-3.5 text-amber-300" />
          <span>Complete Album (Yubal)</span>
        </button>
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

  if (typeof document !== "undefined") {
    return createPortal(content, document.body);
  }
  return content;
}
