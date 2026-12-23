import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Ban, Download, ListPlus, Mic2, Play, Plug, Radio, Share2, Shuffle, Tag, Users } from "lucide-react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { gamifyPluginRegistry } from "../lib/pluginRegistry";
import { runDeclarativePluginAction } from "../lib/pluginSidecarClient";
import { PICARD_TAGGER_PLUGIN_ID } from "../plugins/picardTaggerPlugin";
import { usePluginEnabled } from "./PluginSlotRenderer";
import { QuickPicardModal } from "./QuickPicardModal";
import {
  isDontRecommendAlbum,
  toggleDontRecommendAlbum,
} from "../lib/smartQueueEngine";
import { computeAlbumCentroid } from "../lib/smartQueueFlowEngine";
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
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const gciToolsetEnabled = useEmifyStore((s) => s.gciToolsetEnabled);
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const pluginSnapshot = useSyncExternalStore(
    (cb) => gamifyPluginRegistry.subscribe(cb),
    () => gamifyPluginRegistry.getSnapshotVersion()
  );
  const albumPluginActions = useMemo(
    () => gamifyPluginRegistry.getEnabledActionsForSlot("album-menu"),
    [pluginSnapshot]
  );
  const loadAlbumAndPlay = useEmifyStore((s) => s.loadAlbumAndPlay);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const addToQueue = useEmifyStore((s) => s.addToQueue);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const downloadTracksBatch = useEmifyStore((s) => s.downloadTracksBatch);
  const jamSession = useEmifyStore((s) => s.jamSession);
  const jamRole = useEmifyStore((s) => s.jamRole);
  const jamAddTracksBatch = useEmifyStore((s) => s.jamAddTracksBatch);
  const picardPluginEnabled = usePluginEnabled(PICARD_TAGGER_PLUGIN_ID);
  const [quickPicardTarget, setQuickPicardTarget] = useState<{
    album: Album;
    tracks: Track[];
  } | null>(null);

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

  if (!state) {
    return !IS_GAMIFY_LITE && picardPluginEnabled && quickPicardTarget ? (
      <QuickPicardModal
        open
        onClose={() => setQuickPicardTarget(null)}
        mode="album"
        album={quickPicardTarget.album}
        tracks={quickPicardTarget.tracks}
      />
    ) : null;
  }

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
          if (list.length > 0) {
            const st = useEmifyStore.getState();
            st.startRadio(list[0], "Blend", {
              seedContext: {
                kind: "album",
                label: album.name,
                artistName: album.artist,
                albumId: album.id,
                albumName: album.name,
                albumCentroid: computeAlbumCentroid(list),
                seedTrackId: list[0].id,
              },
              artists: st.artists,
              fallbackTracks: list,
              label: album.name,
            });
          } else {
            void loadAlbumAndPlay(album);
          }
        }}
        className="flex min-h-[38px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-violet-500/15 hover:text-white xl:min-h-[32px]"
      >
        <Radio className="h-3.5 w-3.5 text-violet-300" />
        <span>Endless Queue</span>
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
              ? `Won't recommend "${album.name}" (heavy Endless Queue & Flow penalty)`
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

      {!IS_GAMIFY_LITE && picardPluginEnabled && (
        <button
          type="button"
          role="menuitem"
          data-testid="album-ctx-quick-picard"
          onClick={async () => {
            onClose();
            const list = await resolveAlbumTracks();
            setQuickPicardTarget({ album, tracks: list });
          }}
          className="flex min-h-[38px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-violet-500/15 hover:text-white xl:min-h-[32px]"
        >
          <Tag className="h-3.5 w-3.5 text-violet-300" />
          <span>Quick Picard Fix</span>
        </button>
      )}

      {!IS_GAMIFY_LITE &&
        albumPluginActions.map(({ plugin, action }) => (
          <button
            key={`${plugin.id}:${action.id}`}
            type="button"
            role="menuitem"
            onClick={async () => {
              onClose();
              const query = `${album.artist} ${album.name}`.trim();
              notify(`${action.label}: "${album.name}" via ${plugin.name}…`, { tone: "default" });
              const res = await runDeclarativePluginAction(
                plugin,
                action,
                serverConfig,
                gciToolsetEnabled,
                {
                  query,
                  "album.artist": album.artist,
                  "album.name": album.name,
                  "album.query": query,
                }
              );
              if (res.ok) {
                notify(`${action.label}: "${album.name}" queued via ${plugin.name}`, {
                  tone: "success",
                });
              } else {
                notify(res.error ?? `${plugin.name} action failed.`, { tone: "warning" });
              }
            }}
            className="flex min-h-[38px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-emerald-200 transition hover:bg-emerald-500/15 hover:text-white xl:min-h-[32px]"
          >
            <Plug className="h-3.5 w-3.5 text-emerald-300" />
            <span>{action.label}</span>
          </button>
        ))}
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

  const quickModal =
    !IS_GAMIFY_LITE && picardPluginEnabled && quickPicardTarget ? (
      <QuickPicardModal
        open
        onClose={() => setQuickPicardTarget(null)}
        mode="album"
        album={quickPicardTarget.album}
        tracks={quickPicardTarget.tracks}
      />
    ) : null;

  if (typeof document !== "undefined") {
    return (
      <>
        {createPortal(content, document.body)}
        {quickModal}
      </>
    );
  }
  return (
    <>
      {content}
      {quickModal}
    </>
  );
}
