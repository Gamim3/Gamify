import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Ban, ChevronDown, Download, ListPlus, Mic2, Play, Plug, Radio, Share2, Shuffle, Sparkles, Tag, Users } from "lucide-react";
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
    initialTab?: "picard" | "bulk";
  } | null>(null);
  const [toolsExpanded, setToolsExpanded] = useState(false);

  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setToolsExpanded(false);
  }, [state?.album?.id]);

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
    return !IS_GAMIFY_LITE && quickPicardTarget ? (
      <QuickPicardModal
        open
        onClose={() => setQuickPicardTarget(null)}
        mode="album"
        initialAlbumTab={quickPicardTarget.initialTab ?? "picard"}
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

      {/* 2×2 Quick-Action Tile Grid (matching Track ContextMenu & Album ⋯ menu) */}
      <div className="grid grid-cols-2 gap-1.5 p-1">
        <button
          type="button"
          role="menuitem"
          aria-label="Play Album"
          onClick={() => {
            void loadAlbumAndPlay(album);
            onClose();
          }}
          className="ui-pressable flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl border border-violet-400/25 bg-violet-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-violet-100 hover:border-violet-400/45 hover:bg-violet-500/25 hover:text-white"
        >
          <Play className="h-3.5 w-3.5 shrink-0 fill-current text-violet-300" />
          <span className="truncate">Play</span>
        </button>

        <button
          type="button"
          role="menuitem"
          aria-label="Shuffle Album"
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
          className="ui-pressable flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white"
        >
          <Shuffle className="h-3.5 w-3.5 shrink-0 text-zinc-300" />
          <span className="truncate">Shuffle</span>
        </button>

        <button
          type="button"
          role="menuitem"
          aria-label="Add to Queue"
          onClick={async () => {
            onClose();
            const list = await resolveAlbumTracks();
            list.forEach((t) => addToQueue(t));
            if (list.length > 0) {
              notify(`Added ${list.length} tracks from ${album.name} to queue`);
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
          aria-label="Endless Queue"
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
          className="ui-pressable flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white"
        >
          <Radio className="h-3.5 w-3.5 shrink-0 text-violet-300" />
          <span className="truncate">Endless</span>
        </button>
      </div>

      <div className="my-1 border-t border-white/[0.07]" />

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          void openArtist(album.artist, album.artistId);
          onClose();
        }}
        className="ui-pressable flex min-h-[36px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-violet-500/15 hover:text-white xl:min-h-[30px]"
      >
        <Mic2 className="h-3.5 w-3.5 text-zinc-400" />
        <span>Go to Artist</span>
      </button>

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
            className="ui-pressable flex min-h-[36px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-violet-500/15 hover:text-white xl:min-h-[30px]"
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
        className="ui-pressable flex min-h-[36px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-violet-500/15 hover:text-white xl:min-h-[30px]"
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
        className="ui-pressable flex min-h-[36px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-emerald-500/15 hover:text-white xl:min-h-[30px]"
      >
        <Download className="h-3.5 w-3.5 text-emerald-300" />
        <span>Download Offline</span>
      </button>

      <div className="my-1 border-t border-white/[0.07]" />

      {/* Collapsible Album Tools Drawer */}
      <button
        type="button"
        aria-expanded={toolsExpanded}
        onClick={() => setToolsExpanded((v) => !v)}
        className="ui-pressable flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[11px] font-semibold uppercase tracking-wider text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
      >
        <span>Album Tools</span>
        <ChevronDown
          className={`h-3.5 w-3.5 transition-transform ${toolsExpanded ? "rotate-180" : ""}`}
        />
      </button>

      {toolsExpanded && (
        <div className="space-y-0.5 pt-0.5">
          {!IS_GAMIFY_LITE && (
            <button
              type="button"
              role="menuitem"
              onClick={async () => {
                onClose();
                const list = await resolveAlbumTracks();
                setQuickPicardTarget({ album, tracks: list, initialTab: "bulk" });
              }}
              className="ui-pressable flex min-h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-violet-500/15 hover:text-white xl:min-h-[28px]"
            >
              <Tag className="h-3.5 w-3.5 text-violet-300" />
              <span>Edit Tags</span>
            </button>
          )}

          {!IS_GAMIFY_LITE && picardPluginEnabled && (
            <button
              type="button"
              role="menuitem"
              data-testid="album-ctx-quick-picard"
              onClick={async () => {
                onClose();
                const list = await resolveAlbumTracks();
                setQuickPicardTarget({ album, tracks: list, initialTab: "picard" });
              }}
              className="ui-pressable flex min-h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-violet-500/15 hover:text-white xl:min-h-[28px]"
            >
              <Sparkles className="h-3.5 w-3.5 text-violet-300" />
              <span>Quick Picard Fix</span>
            </button>
          )}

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
            className={`ui-pressable flex min-h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left xl:min-h-[28px] ${
              isDontRecommendAlbum(album.id)
                ? "text-rose-300 hover:bg-rose-500/15"
                : "hover:bg-rose-500/15 hover:text-rose-200"
            }`}
          >
            <Ban className="h-3.5 w-3.5 text-rose-400" />
            <span>
              {isDontRecommendAlbum(album.id)
                ? "Allow Recommendations"
                : "Don't Recommend Album"}
            </span>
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
            className="ui-pressable flex min-h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-rose-500/15 hover:text-rose-200 xl:min-h-[28px]"
          >
            <Download className="h-3.5 w-3.5 text-rose-300" />
            <span>Remove Offline Cache</span>
          </button>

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
                className="ui-pressable flex min-h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-emerald-200 hover:bg-emerald-500/15 hover:text-white xl:min-h-[28px]"
              >
                <Plug className="h-3.5 w-3.5 text-emerald-300" />
                <span>{action.label}</span>
              </button>
            ))}
        </div>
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

  const quickModal =
    !IS_GAMIFY_LITE && quickPicardTarget ? (
      <QuickPicardModal
        open
        onClose={() => setQuickPicardTarget(null)}
        mode="album"
        initialAlbumTab={quickPicardTarget.initialTab ?? "picard"}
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
