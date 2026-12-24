import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Ban,
  ChevronDown,
  ListPlus,
  Mic2,
  Play,
  Radio,
  Share2,
  Shuffle,
  Sparkles,
} from "lucide-react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { isDontRecommendArtist, toggleDontRecommendArtist } from "../lib/smartQueueEngine";
import { computeClampedMenuPosition, isTouchSheetViewport } from "../lib/viewportMenu";
import { PICARD_TAGGER_PLUGIN_ID } from "../plugins/picardTaggerPlugin";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import { usePluginEnabled } from "./PluginSlotRenderer";
import { QuickPicardModal } from "./QuickPicardModal";
import type { ArtistSummary, Track } from "../types/music";

export interface ArtistContextMenuState {
  x: number;
  y: number;
  artist: ArtistSummary;
}

export function ArtistContextMenu({
  state,
  onClose,
}: {
  state: ArtistContextMenuState | null;
  onClose: () => void;
}) {
  const tracks = useEmifyStore((s) => s.tracks);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const addToQueue = useEmifyStore((s) => s.addToQueue);
  const picardPluginEnabled = usePluginEnabled(PICARD_TAGGER_PLUGIN_ID);

  const [toolsExpanded, setToolsExpanded] = useState(false);
  const [quickPicardArtist, setQuickPicardArtist] = useState<{
    artist: ArtistSummary;
    tracks: Track[];
  } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setToolsExpanded(false);
  }, [state?.artist?.id]);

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
    return !IS_GAMIFY_LITE && picardPluginEnabled && quickPicardArtist ? (
      <QuickPicardModal
        open
        onClose={() => setQuickPicardArtist(null)}
        mode="artist"
        artist={quickPicardArtist.artist}
        tracks={quickPicardArtist.tracks}
      />
    ) : null;
  }

  const { artist } = state;
  const artistNameLower = artist.name.trim().toLowerCase();
  const resolveArtistTracks = (): Track[] =>
    tracks.filter(
      (t) =>
        (artist.id && t.artistId === artist.id) ||
        t.artist.trim().toLowerCase() === artistNameLower ||
        (t.albumArtist && t.albumArtist.trim().toLowerCase() === artistNameLower) ||
        Boolean(t.artists?.some((a) => a.name.trim().toLowerCase() === artistNameLower))
    );

  const isTouchSheet = isTouchSheetViewport();
  const clamped = computeClampedMenuPosition(state.x, state.y, 232, 340);

  const menuBody = (
    <div
      ref={menuRef}
      role="menu"
      aria-label={`Actions for ${artist.name}`}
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
        <div className="truncate font-semibold text-white">{artist.name}</div>
        <div className="truncate text-[11px] text-zinc-400">
          {artist.albumCount} {artist.albumCount === 1 ? "album" : "albums"}
        </div>
      </div>

      {/* 2×2 Quick-Action Tile Grid */}
      <div className="grid grid-cols-2 gap-1.5 p-1">
        <button
          type="button"
          role="menuitem"
          aria-label="Play Artist"
          onClick={() => {
            onClose();
            const list = resolveArtistTracks();
            if (list.length > 0) {
              playTrack(list[0], list);
              notify(`Playing ${artist.name}`);
            } else {
              void openArtist(artist.name, artist.id);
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
          aria-label="Shuffle Artist"
          onClick={() => {
            onClose();
            const list = resolveArtistTracks();
            if (list.length > 0) {
              const shuffled = [...list].sort(() => Math.random() - 0.5);
              playTrack(shuffled[0], shuffled);
              notify(`Shuffling ${artist.name} (${shuffled.length} tracks)`);
            } else {
              void openArtist(artist.name, artist.id);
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
            const list = resolveArtistTracks();
            list.forEach((t) => addToQueue(t));
            if (list.length > 0) {
              notify(`Added ${list.length} tracks by ${artist.name} to queue`);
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
          onClick={() => {
            onClose();
            const list = resolveArtistTracks();
            if (list.length > 0) {
              const st = useEmifyStore.getState();
              st.startRadio(list[0], "Blend", {
                seedContext: {
                  kind: "artist",
                  label: artist.name,
                  artistName: artist.name,
                  seedTrackId: list[0].id,
                },
                artists: st.artists,
                fallbackTracks: list,
                label: artist.name,
              });
            } else {
              void openArtist(artist.name, artist.id);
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
          onClose();
          void openArtist(artist.name, artist.id);
        }}
        className="ui-pressable flex min-h-[36px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-violet-500/15 hover:text-white xl:min-h-[30px]"
      >
        <Mic2 className="h-3.5 w-3.5 text-zinc-400" />
        <span>Open Artist</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          const list = resolveArtistTracks();
          useEmifyStore.getState().openShareModal({
            kind: "playlist",
            id: artist.id,
            title: artist.name,
            subtitle: `${artist.albumCount} albums`,
            coverArtUrl: artist.coverArtUrl,
            tracks: list,
          });
        }}
        className="ui-pressable flex min-h-[36px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-violet-500/15 hover:text-white xl:min-h-[30px]"
      >
        <Share2 className="h-3.5 w-3.5 text-violet-300" />
        <span>Share Artist</span>
      </button>

      <div className="my-1 border-t border-white/[0.07]" />

      {/* Collapsible Artist Tools */}
      <button
        type="button"
        aria-expanded={toolsExpanded}
        onClick={() => setToolsExpanded((v) => !v)}
        className="ui-pressable flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[11px] font-semibold uppercase tracking-wider text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
      >
        <span>Artist Tools</span>
        <ChevronDown
          className={`h-3.5 w-3.5 transition-transform ${toolsExpanded ? "rotate-180" : ""}`}
        />
      </button>

      {toolsExpanded && (
        <div className="space-y-0.5 pt-0.5">
          {!IS_GAMIFY_LITE && picardPluginEnabled && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose();
                setQuickPicardArtist({ artist, tracks: resolveArtistTracks() });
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
              const hidden = toggleDontRecommendArtist(artist.name);
              notify(
                hidden
                  ? `Won't recommend ${artist.name}`
                  : `Recommendations re-enabled for ${artist.name}`,
                { tone: hidden ? "warning" : "default" }
              );
              onClose();
            }}
            className={`ui-pressable flex min-h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left xl:min-h-[28px] ${
              isDontRecommendArtist(artist.name)
                ? "text-rose-300 hover:bg-rose-500/15"
                : "hover:bg-rose-500/15 hover:text-rose-200"
            }`}
          >
            <Ban className="h-3.5 w-3.5 text-rose-400" />
            <span>
              {isDontRecommendArtist(artist.name)
                ? "Allow Recommendations"
                : "Don't Recommend Artist"}
            </span>
          </button>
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
    !IS_GAMIFY_LITE && picardPluginEnabled && quickPicardArtist ? (
      <QuickPicardModal
        open
        onClose={() => setQuickPicardArtist(null)}
        mode="artist"
        artist={quickPicardArtist.artist}
        tracks={quickPicardArtist.tracks}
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
