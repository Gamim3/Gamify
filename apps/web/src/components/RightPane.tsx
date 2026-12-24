import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Dices,
  GripVertical,
  Heart,
  Languages,
  ListMusic,
  ListStart,
  Mic2,
  MoreHorizontal,
  Search,
  Shuffle,
  Sparkles,
  ThumbsDown,
  Trash2,
  X,
} from "lucide-react";
import { audioEngine } from "../lib/audioEngine";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { loadBackdropPrefs, subscribeBackdropPrefs } from "../lib/themeManager";
import {
  cycleLyricsSourceForTrack,
  LYRICS_SOURCE_LABELS,
  loadLyricOffsetSec,
  saveLyricOffsetSec,
  type LyricsSourceId,
} from "../lib/lyricsPlusClient";
import { hasNonLatinScript, romanizeLyricText } from "../lib/lyricsParser";
import {
  requestLyricsLocalization,
  type LocalizedLyricsPayload,
} from "../lib/localizationStore";
import type { LyricsOverlayMode } from "../types/music";
import { companionAuthHeaders, getActiveSubsonicClient } from "../store/clientContext";
import { cacheSonicMatches } from "../lib/smartQueueEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import { ContextMenu, type ContextMenuState } from "./ContextMenu";
import { PlayingEqBars } from "./PlayingEqBars";
import { AutoDjHeaderBar, RelatedTracksList } from "./UpNextQueueList";

export const QUEUE_ROW_HEIGHT = 48;
export const QUEUE_OVERSCAN_ROWS = 8;
export const QUEUE_DEFAULT_VIEWPORT_HEIGHT = 400;

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export interface RightPaneProps {
  /** Render as a slide-over glass drawer docked above PlayerBar on medium viewports (740px–1179px). */
  mobileSheet?: boolean;
}

/**
 * Fullscreen-matched Right Split Pane:
 * - Top half: Windowed/Virtualized borderless Up Next queue with drag-to-reorder, swipe & context menu
 * - Bottom half: Borderless Apple-Music-style Live Synced Lyrics viewer
 * Also supports slide-over drawer mode (mobileSheet) on medium viewports (foldables, tablets, narrow windows).
 */
export function RightPane({ mobileSheet = false }: RightPaneProps) {
  const open = useEmifyStore((s) => s.rightPaneOpen);
  const mobileQueueOpen = useEmifyStore((s) => s.mobileQueueOpen);
  const setMobileQueueOpen = useEmifyStore((s) => s.setMobileQueueOpen);
  const queue = useEmifyStore((s) => s.queue);
  const tracks = useEmifyStore((s) => s.tracks);
  const relatedTracks = useEmifyStore((s) => s.relatedTracks);
  const currentQueueIndex = useEmifyStore((s) => s.queueIndex);
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const activeLyrics = useEmifyStore((s) => s.activeLyrics);
  const activeLyricsSource = useEmifyStore((s) => s.activeLyricsSource);
  const currentTime = useEmifyStore((s) => s.currentTime);
  const activeDeck = useEmifyStore((s) => s.activeDeck);
  const isTransitioning = useEmifyStore((s) => s.isTransitioning);
  const rawLyricsOffsetSec = useEmifyStore((s) => s.lyricsOffsetSec);
  const lyricsOffsetSec = Number.isFinite(rawLyricsOffsetSec) ? rawLyricsOffsetSec : 0;
  const lyricsOverlayMode = useEmifyStore((s) => s.lyricsOverlayMode);
  const setLyricsOverlayMode = useEmifyStore((s) => s.setLyricsOverlayMode);
  const localizationTargetLang = useEmifyStore((s) => s.localizationTargetLang);
  const localizationProvider = useEmifyStore((s) => s.localizationProvider);
  const localizationCustomEndpoint = useEmifyStore((s) => s.localizationCustomEndpoint);
  const localizationCustomApiKey = useEmifyStore((s) => s.localizationCustomApiKey);
  const companionUrl = useEmifyStore((s) => s.serverConfig.companionUrl ?? "");
  const [remoteLyricsLoc, setRemoteLyricsLoc] = useState<LocalizedLyricsPayload | null>(null);
  const [offsetBarOpen, setOffsetBarOpen] = useState(false);
  const [queueActionsOpen, setQueueActionsOpen] = useState(false);
  const queueActionsRef = useRef<HTMLDivElement>(null);
  const setLyricsOffsetSec = useEmifyStore((s) => s.setLyricsOffsetSec);
  const backdropMode = useSyncExternalStore(
    subscribeBackdropPrefs,
    loadBackdropPrefs,
    loadBackdropPrefs
  ).mode;
  const isFullBleedBackdrop =
    !IS_GAMIFY_LITE && backdropMode !== "off" && backdropMode !== "album-mesh";

  useEffect(() => {
    if (!queueActionsOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (queueActionsRef.current && !queueActionsRef.current.contains(e.target as Node)) {
        setQueueActionsOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [queueActionsOpen]);

  const playTrack = useEmifyStore((s) => s.playTrack);
  const playNext = useEmifyStore((s) => s.playNext);
  const addToQueue = useEmifyStore((s) => s.addToQueue);
  const togglePlay = useEmifyStore((s) => s.togglePlay);
  const toggleStar = useEmifyStore((s) => s.toggleStar);
  const shuffleUpcomingOnce = useEmifyStore((s) => s.shuffleUpcomingOnce);
  const optimizeUpcomingQueue = useEmifyStore((s) => s.optimizeUpcomingQueue);
  const removeFromQueue = useEmifyStore((s) => s.removeFromQueue);
  const reorderQueue = useEmifyStore((s) => s.reorderQueue);
  const clearQueue = useEmifyStore((s) => s.clearQueue);
  const seek = useEmifyStore((s) => s.seek);

  const [paneTab, setPaneTab] = useState<"queue" | "museai">("queue");
  const [queueFilter, setQueueFilter] = useState("");
  const [showFilter, setShowFilter] = useState(false);
  const [switchingSource, setSwitchingSource] = useState(false);
  const [activeDeckTime, setActiveDeckTime] = useState<number>(() =>
    Number.isFinite(currentTime) ? currentTime : 0
  );

  // Keep RightPane lyrics clock tightly synced across active-deck crossfades and play-state changes
  useEffect(() => {
    const maybeGetCurrentTime = (audioEngine as unknown as { getCurrentTime?: () => number })
      .getCurrentTime;
    if (typeof maybeGetCurrentTime === "function") {
      try {
        const live = maybeGetCurrentTime.call(audioEngine);
        if (typeof live === "number" && Number.isFinite(live) && live >= 0) {
          setActiveDeckTime(live);
          return;
        }
      } catch {
        // fall through to store time
      }
    }
    setActiveDeckTime(Number.isFinite(currentTime) ? currentTime : 0);
  }, [currentTime, currentTrack?.id, activeDeck, isTransitioning, isPlaying]);

  useEffect(() => {
    return audioEngine.subscribe((snap) => {
      if (typeof snap.currentTime === "number" && Number.isFinite(snap.currentTime)) {
        setActiveDeckTime(snap.currentTime);
      }
    });
  }, []);

  // Load saved per-track lyric timing offset whenever track changes
  useEffect(() => {
    const saved = loadLyricOffsetSec(currentTrack?.id);
    setLyricsOffsetSec(saved);
  }, [currentTrack?.id, setLyricsOffsetSec]);

  useEffect(() => {
    if (!currentTrack?.id || activeLyrics.length === 0 || lyricsOverlayMode === "off" || !companionUrl) {
      setRemoteLyricsLoc(null);
      return;
    }
    const rawLines = activeLyrics.map((l) => l.text);
    const anyNonLatin = rawLines.some((l) => hasNonLatinScript(l));
    if (lyricsOverlayMode === "romanized" && !anyNonLatin) {
      setRemoteLyricsLoc(null);
      return;
    }
    let cancelled = false;
    void requestLyricsLocalization(currentTrack.id, rawLines, {
      companionUrl,
      targetLang: localizationTargetLang,
      provider: localizationProvider,
      customEndpoint: localizationCustomEndpoint,
      customApiKey: localizationCustomApiKey,
      authHeaders: companionAuthHeaders(useEmifyStore.getState().serverConfig),
    }).then((payload) => {
      if (!cancelled) setRemoteLyricsLoc(payload);
    });
    return () => {
      cancelled = true;
    };
  }, [
    currentTrack?.id,
    activeLyrics,
    lyricsOverlayMode,
    companionUrl,
    localizationTargetLang,
    localizationProvider,
    localizationCustomEndpoint,
    localizationCustomApiKey,
  ]);

  const nudgeLyricOffset = useCallback(
    (deltaSec: number) => {
      const next = saveLyricOffsetSec(currentTrack?.id, lyricsOffsetSec + deltaSec);
      setLyricsOffsetSec(next);
    },
    [currentTrack?.id, lyricsOffsetSec, setLyricsOffsetSec]
  );

  const resetLyricOffset = useCallback(() => {
    const next = saveLyricOffsetSec(currentTrack?.id, 0);
    setLyricsOffsetSec(next);
  }, [currentTrack?.id, setLyricsOffsetSec]);

  const handleCycleLyricsSource = useCallback(async () => {
    if (!currentTrack || switchingSource) return;
    setSwitchingSource(true);
    try {
      const client = getActiveSubsonicClient();
      const result = await cycleLyricsSourceForTrack(
        currentTrack,
        (activeLyricsSource as LyricsSourceId | null) ?? null,
        client ? (id) => client.getLyrics(id) : undefined
      );
      if (useEmifyStore.getState().currentTrack?.id !== currentTrack.id) return;
      if (result && result.lines.length > 0) {
        useEmifyStore.setState({
          activeLyrics: result.lines,
          activeLyricsSource: result.source,
        });
        notify(`Switched lyrics source to ${LYRICS_SOURCE_LABELS[result.source]}`, {
          tone: "success",
        });
      } else {
        notify("No alternate lyrics source available for this track");
      }
    } finally {
      setSwitchingSource(false);
    }
  }, [currentTrack, activeLyricsSource, switchingSource]);

  // If a song is already loaded in the player (e.g. after reload) and relatedTracks is empty,
  // fetch similar songs when opening the MuseAI tab
  useEffect(() => {
    if (paneTab !== "museai" || !currentTrack || relatedTracks.length > 0) return;
    if (currentTrack.source !== "navidrome") return;
    const client = getActiveSubsonicClient();
    if (!client) return;
    let cancelled = false;
    client
      .getSimilarSongs(currentTrack.id, 30)
      .then((similar) => {
        if (cancelled) return;
        const seen = new Set<string>([currentTrack.id]);
        const cleaned = similar.filter((t) => {
          if (seen.has(t.id)) return false;
          seen.add(t.id);
          return true;
        });
        if (cleaned.length > 0) {
          cacheSonicMatches(currentTrack.id, cleaned);
          useEmifyStore.setState({ relatedTracks: cleaned });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [paneTab, currentTrack?.id, currentTrack?.source, relatedTracks.length]);

  const museAiTracks = useMemo(() => {
    // Exclude currently playing track AND tracks already upcoming in the queue
    const excludedIds = new Set<string>();
    if (currentTrack) excludedIds.add(currentTrack.id);
    for (const qTrack of queue.slice(Math.max(0, currentQueueIndex))) {
      excludedIds.add(qTrack.id);
    }

    const dedup = (list: typeof tracks) => {
      const seen = new Set<string>(excludedIds);
      const out: typeof tracks = [];
      const artistCounts = new Map<string, number>();
      let lastArtist = "";
      for (const t of list) {
        if (seen.has(t.id)) continue;
        const aKey = t.artist.toLowerCase();
        if (aKey === lastArtist || (artistCounts.get(aKey) ?? 0) >= 2) continue;
        seen.add(t.id);
        out.push(t);
        artistCounts.set(aKey, (artistCounts.get(aKey) ?? 0) + 1);
        lastArtist = aKey;
        if (out.length >= 16) break;
      }
      return out;
    };

    const fromRelated = dedup(relatedTracks);
    if (fromRelated.length >= 6) return fromRelated;

    // Fill / fallback with genre+mood-matched artist-diverse library tracks not already in queue
    const genre = (currentTrack?.genre || "").toLowerCase();
    const mood = (currentTrack?.mood || "").toLowerCase();
    const scored = tracks
      .filter((t) => !excludedIds.has(t.id))
      .map((t) => ({
        track: t,
        score:
          (genre && (t.genre || "").toLowerCase() === genre ? 20 : 0) +
          (mood && (t.mood || "").toLowerCase() === mood ? 12 : 0) +
          (t.starred ? 6 : 0),
      }))
      .sort((a, b) => b.score - a.score)
      .map((x) => x.track);

    return dedup([...fromRelated, ...scored]);
  }, [relatedTracks, currentTrack, tracks, queue, currentQueueIndex]);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [dragFromIdx, setDragFromIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  const [swipingRowIdx, setSwipingRowIdx] = useState<number | null>(null);
  const [rowSwipeDx, setRowSwipeDx] = useState(0);
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const lyricsScrollerRef = useRef<HTMLDivElement>(null);
  const activeLyricRef = useRef<HTMLButtonElement>(null);
  const ptrReorderRef = useRef<{ pointerId: number; fromIdx: number; overIdx: number } | null>(null);
  const ptrSwipeRef = useRef<{
    pointerId: number;
    idx: number;
    startX: number;
    startY: number;
    axis: "none" | "horizontal" | "vertical";
    dx: number;
  } | null>(null);
  const suppressRowClickUntilRef = useRef(0);
  const longPressTimerRef = useRef<number | null>(null);

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const isVisible = mobileSheet ? mobileQueueOpen : open;

  useEffect(() => {
    if (!mobileSheet || !mobileQueueOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setMobileQueueOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileSheet, mobileQueueOpen, setMobileQueueOpen]);

  useEffect(() => {
    if (!isVisible) return;
    const el = scrollerRef.current;
    if (!el) return;

    const measure = () => {
      setViewportHeight(el.clientHeight || QUEUE_DEFAULT_VIEWPORT_HEIGHT);
    };
    measure();

    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [isVisible]);

  const filteredEntries = useMemo(() => {
    const q = queueFilter.trim().toLowerCase();
    const result: { item: (typeof queue)[number]; queueIndex: number }[] = [];
    for (let idx = 0; idx < queue.length; idx++) {
      const item = queue[idx];
      if (
        !q ||
        item.title.toLowerCase().includes(q) ||
        item.artist.toLowerCase().includes(q) ||
        item.album.toLowerCase().includes(q)
      ) {
        result.push({ item, queueIndex: idx });
      }
    }
    return result;
  }, [queue, queueFilter]);

  const effectiveLyricTime = Math.max(0, activeDeckTime + lyricsOffsetSec);
  let activeLyricIdx = -1;
  for (let i = 0; i < activeLyrics.length; i++) {
    if (effectiveLyricTime >= activeLyrics[i].timeSec) activeLyricIdx = i;
  }

  useEffect(() => {
    if (!isVisible) return;
    const el = activeLyricRef.current;
    const container = lyricsScrollerRef.current;
    if (!el || !container) return;
    // Scroll ONLY the lyrics container itself — never scrollIntoView(), which hijacks ancestor/page scroll on foldables
    const containerRect = container.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const targetTop =
      container.scrollTop +
      (elRect.top - containerRect.top) -
      container.clientHeight / 2 +
      elRect.height / 2;
    if (typeof container.scrollTo === "function") {
      container.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
    } else {
      container.scrollTop = Math.max(0, targetTop);
    }
  }, [activeLyricIdx, isVisible]);

  if (!isVisible) return null;

  const effectiveHeight =
    viewportHeight > 0 ? viewportHeight : QUEUE_DEFAULT_VIEWPORT_HEIGHT;
  const maxScroll = Math.max(
    0,
    filteredEntries.length * QUEUE_ROW_HEIGHT - effectiveHeight
  );
  const clampedScrollTop = Math.min(scrollTop, maxScroll);
  const startIndex = Math.max(
    0,
    Math.floor(clampedScrollTop / QUEUE_ROW_HEIGHT) - QUEUE_OVERSCAN_ROWS
  );
  const visibleCount =
    Math.ceil(effectiveHeight / QUEUE_ROW_HEIGHT) + QUEUE_OVERSCAN_ROWS * 2;
  const endIndex = Math.min(filteredEntries.length, startIndex + visibleCount);
  const virtualRows = filteredEntries.slice(startIndex, endIndex);
  const topSpacerHeight = startIndex * QUEUE_ROW_HEIGHT;
  const bottomSpacerHeight = Math.max(
    0,
    (filteredEntries.length - endIndex) * QUEUE_ROW_HEIGHT
  );

  const paneContent = (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden">
      {/* Subtle atmospheric cover-art glow matching the Fullscreen Player */}
      {currentTrack?.coverArtUrl && (
        <div
          aria-hidden="true"
          className="emify-panel-album-tint pointer-events-none absolute inset-0 -z-10 overflow-hidden"
          style={{
            maskImage: "linear-gradient(to bottom, black 0%, black 45%, transparent 100%)",
            WebkitMaskImage: "linear-gradient(to bottom, black 0%, black 45%, transparent 100%)",
          }}
        >
          <img
            src={currentTrack.coverArtUrl}
            alt=""
            loading="lazy"
            className="h-full w-full scale-150 object-cover opacity-[0.13] blur-3xl saturate-150"
          />
        </div>
      )}

      {/* Sleek 1-Row Queue & MuseAI Header */}
      <div className="flex shrink-0 flex-nowrap items-center justify-between gap-1.5 border-b border-white/[0.06] px-2.5 py-2">
        <div className="flex min-w-0 shrink-0 items-center gap-0.5 rounded-full border border-white/[0.08] bg-white/[0.04] p-0.5">
          <button
            type="button"
            onClick={() => setPaneTab("queue")}
            className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold transition ${
              paneTab === "queue"
                ? "bg-white text-black shadow-sm"
                : "text-zinc-400 hover:text-zinc-100"
            }`}
          >
            <ListMusic className="h-3 w-3 shrink-0" />
            <span>Up Next</span>
            <span
              className={`text-[10px] tabular-nums ${
                paneTab === "queue" ? "text-black/65" : "text-zinc-500"
              }`}
            >
              {queue.length}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setPaneTab("museai")}
            className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold transition ${
              paneTab === "museai"
                ? "bg-violet-500 text-white shadow-sm"
                : "text-zinc-400 hover:text-zinc-100"
            }`}
          >
            <Sparkles className="h-3 w-3 shrink-0" />
            <span>MuseAI</span>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setShowFilter((v) => !v)}
            title="Filter Queue"
            aria-label="Filter Queue"
            className={`flex h-6 w-6 items-center justify-center rounded-full border transition ${
              showFilter || queueFilter
                ? "border-violet-400/40 bg-violet-500/20 text-violet-200"
                : "border-white/[0.08] bg-white/[0.04] text-zinc-400 hover:bg-white/[0.1] hover:text-white"
            }`}
          >
            <Search className="h-3 w-3" />
          </button>

          {/* Compact Queue Actions Dropdown (Re-roll, Smart Optimize, Shuffle, Clear) */}
          <div ref={queueActionsRef} className="relative">
            <button
              type="button"
              onClick={() => setQueueActionsOpen((v) => !v)}
              aria-expanded={queueActionsOpen}
              aria-haspopup="menu"
              aria-label="Queue Actions"
              title="Queue Actions (Re-roll, Optimize, Shuffle, Clear)"
              data-testid="queue-actions-menu-toggle"
              className={`flex h-6 w-6 items-center justify-center rounded-full border transition ${
                queueActionsOpen
                  ? "border-violet-400/50 bg-violet-500/20 text-violet-200"
                  : "border-white/[0.08] bg-white/[0.04] text-zinc-300 hover:border-violet-400/40 hover:bg-white/[0.1] hover:text-white"
              }`}
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>

            {queueActionsOpen && (
              <div
                role="menu"
                aria-label="Queue actions"
                className="absolute right-0 top-full z-50 mt-1.5 w-48 overflow-hidden rounded-xl border border-white/[0.12] bg-[#141522]/95 p-1 shadow-2xl backdrop-blur-xl"
              >
                <button
                  type="button"
                  role="menuitem"
                  data-testid="reroll-flow-button"
                  onClick={() => {
                    setQueueActionsOpen(false);
                    const { count, seedHex } = useEmifyStore.getState().rerollFlowQueue();
                    if (count > 0) {
                      notify(`Re-rolled Flow queue (${seedHex}) · ${count} fresh tracks`, {
                        tone: "success",
                      });
                    } else {
                      notify("Start playing a track to re-roll the Flow queue");
                    }
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-zinc-200 transition hover:bg-violet-500/20 hover:text-violet-100"
                >
                  <Dices className="h-3.5 w-3.5 shrink-0 text-violet-300" />
                  <span>Re-roll Flow Queue</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setQueueActionsOpen(false);
                    const count = optimizeUpcomingQueue();
                    if (count > 0) {
                      notify(`Smart-optimized ${count} upcoming tracks by BPM, key & energy`, {
                        tone: "success",
                      });
                    }
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-zinc-200 transition hover:bg-violet-500/20 hover:text-violet-100"
                >
                  <Sparkles className="h-3.5 w-3.5 shrink-0 text-violet-300" />
                  <span>Smart Optimize</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setQueueActionsOpen(false);
                    shuffleUpcomingOnce();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] hover:text-white"
                >
                  <Shuffle className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                  <span>Shuffle Upcoming</span>
                </button>
                <div className="my-1 h-px bg-white/[0.08]" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setQueueActionsOpen(false);
                    clearQueue();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-rose-300 transition hover:bg-rose-500/15 hover:text-rose-200"
                >
                  <Trash2 className="h-3.5 w-3.5 shrink-0" />
                  <span>Clear Upcoming Queue</span>
                </button>
              </div>
            )}
          </div>
          {mobileSheet && (
            <button
              type="button"
              onClick={() => setMobileQueueOpen(false)}
              aria-label="Close queue"
              title="Close Queue & Lyrics"
              className="flex h-7 w-7 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.04] text-zinc-300 transition hover:bg-white/[0.12] hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Ultra-Clean 1-Row Auto-DJ Header: ∞ Autoplay · Balanced ▾ · Tune Auto-DJ ▾ */}
      {paneTab === "queue" && <AutoDjHeaderBar className="px-2.5 pt-1.5" />}

      {/* Collapsible Slim Queue Filter */}
      {paneTab === "queue" && showFilter && (
        <div className="shrink-0 border-b border-white/[0.06] px-3.5 py-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-zinc-500" />
            <input
              type="text"
              value={queueFilter}
              onChange={(e) => {
                setQueueFilter(e.target.value);
                setScrollTop(0);
              }}
              placeholder="Filter queue…"
              autoFocus
              className="h-7 w-full rounded-lg border border-white/[0.08] bg-white/[0.05] pl-7 pr-7 text-xs text-zinc-100 placeholder-zinc-500 outline-none focus:border-violet-400/50"
            />
            {queueFilter && (
              <button
                type="button"
                onClick={() => setQueueFilter("")}
                aria-label="Clear filter"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-white"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Top Half: Windowed Borderless Up Next List OR AudioMuse-AI Related Tracks */}
      {paneTab === "museai" ? (
        <div
          className="flex-1 overflow-y-auto overflow-x-hidden px-2.5 py-2.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          style={{
            maskImage:
              "linear-gradient(to bottom, transparent 0%, black 3%, black 93%, transparent 100%)",
            WebkitMaskImage:
              "linear-gradient(to bottom, transparent 0%, black 3%, black 93%, transparent 100%)",
          }}
        >
          <div className="mb-2 flex items-center justify-between px-1.5 text-[10px] font-semibold uppercase tracking-widest text-violet-300/80">
            <span>AudioMuse-AI Sonic Matches</span>
            <span className="text-zinc-500">{museAiTracks.length} tracks</span>
          </div>
          <RelatedTracksList
            tracks={museAiTracks}
            onPlayTrack={(t) => playTrack(t, museAiTracks)}
            onPlayNext={(t) => {
              playNext(t);
              notify(`Playing "${t.title}" next`, { tone: "success" });
            }}
            onAddToQueue={(t) => {
              addToQueue(t);
              notify(`Added "${t.title}" to queue`, { tone: "default" });
            }}
            onOpenContextMenu={(pos, t) =>
              setCtxMenu({
                x: pos.x,
                y: pos.y,
                tracks: [t],
                contextList: museAiTracks,
              })
            }
          />
        </div>
      ) : (
      <div
        ref={scrollerRef}
        data-testid="rightpane-queue-scroller"
        onScroll={(e) => {
          setScrollTop((e.currentTarget as HTMLDivElement).scrollTop);
        }}
        className="flex-1 overflow-y-auto overflow-x-hidden px-2 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        style={{
          maskImage:
            "linear-gradient(to bottom, transparent 0%, black 3%, black 93%, transparent 100%)",
          WebkitMaskImage:
            "linear-gradient(to bottom, transparent 0%, black 3%, black 93%, transparent 100%)",
        }}
      >
        {filteredEntries.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 py-10 text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl border border-white/[0.08] bg-white/[0.04] text-zinc-500">
              <ListMusic className="h-4 w-4" />
            </div>
            <p className="text-xs font-medium text-zinc-400">
              {queueFilter ? "No tracks match your filter" : "Your queue is empty"}
            </p>
            {!queueFilter && (
              <p className="text-[11px] text-zinc-500">
                Play a song or album to fill Up Next
              </p>
            )}
          </div>
        ) : (
          <div>
            {topSpacerHeight > 0 && (
              <div aria-hidden="true" style={{ height: topSpacerHeight }} />
            )}
            {virtualRows.map(({ item, queueIndex }) => {
              const isCurrent =
                queueIndex === currentQueueIndex && item.id === currentTrack?.id;
              const isSwiping = swipingRowIdx === queueIndex;
              const dx = isSwiping ? rowSwipeDx : 0;
              const swipeRightReady = dx >= 68;
              const swipeLeftReady = dx <= -68;
              return (
                <div
                  key={`${item.id}-${queueIndex}`}
                  data-testid="rightpane-queue-row"
                  data-rp-row-idx={queueIndex}
                  style={{ height: QUEUE_ROW_HEIGHT }}
                  className={`relative overflow-hidden rounded-xl ${
                    dragOverIdx === queueIndex ? "border-t-2 border-violet-400" : ""
                  }`}
                >
                  {/* Swipe Right -> Play Next Reveal */}
                  {isSwiping && dx > 0 && (
                    <div
                      className={`pointer-events-none absolute inset-0 flex items-center justify-start gap-2 rounded-xl px-3.5 text-xs font-semibold transition-colors ${
                        swipeRightReady
                          ? "bg-violet-500/35 text-violet-100"
                          : "bg-violet-500/15 text-violet-300/80"
                      }`}
                    >
                      <ListStart className="h-3.5 w-3.5 shrink-0" />
                      <span>Play Next</span>
                    </div>
                  )}

                  {/* Swipe Left -> Remove Reveal */}
                  {isSwiping && dx < 0 && (
                    <div
                      className={`pointer-events-none absolute inset-0 flex items-center justify-end gap-2 rounded-xl px-3.5 text-xs font-semibold transition-colors ${
                        swipeLeftReady
                          ? "bg-rose-500/35 text-rose-100"
                          : "bg-rose-500/15 text-rose-300/80"
                      }`}
                    >
                      <span>Remove</span>
                      <Trash2 className="h-3.5 w-3.5 shrink-0" />
                    </div>
                  )}

                  {/* Foreground Interactive Row */}
                  <div
                    onPointerDown={(e) => {
                      if (ptrReorderRef.current) return;
                      if ((e.target as HTMLElement | null)?.closest("[data-row-steer='true']")) return;
                      if ((e.target as HTMLElement | null)?.closest("button")) return;
                      if (e.button !== 0 && e.pointerType === "mouse") return;
                      const startX = e.clientX;
                      const startY = e.clientY;
                      ptrSwipeRef.current = {
                        pointerId: e.pointerId,
                        idx: queueIndex,
                        startX,
                        startY,
                        axis: "none",
                        dx: 0,
                      };
                      clearLongPress();
                      longPressTimerRef.current = window.setTimeout(() => {
                        longPressTimerRef.current = null;
                        ptrSwipeRef.current = null;
                        suppressRowClickUntilRef.current = performance.now() + 350;
                        setCtxMenu({
                          x: startX,
                          y: startY,
                          tracks: [item],
                          contextList: queue,
                          queueIndex,
                          fromQueue: true,
                          onNavigate: mobileSheet ? () => setMobileQueueOpen(false) : undefined,
                        });
                      }, 450);
                    }}
                    onPointerMove={(e) => {
                      const sw = ptrSwipeRef.current;
                      if (!sw || sw.pointerId !== e.pointerId) return;
                      const deltaX = e.clientX - sw.startX;
                      const deltaY = e.clientY - sw.startY;
                      if (Math.abs(deltaX) > 8 || Math.abs(deltaY) > 8) {
                        clearLongPress();
                      }
                      if (sw.axis === "none") {
                        if (Math.abs(deltaX) < 8 && Math.abs(deltaY) < 8) return;
                        if (Math.abs(deltaX) > Math.abs(deltaY) * 1.2) {
                          sw.axis = "horizontal";
                          setSwipingRowIdx(sw.idx);
                          try {
                            e.currentTarget.setPointerCapture(e.pointerId);
                          } catch {
                            // ignore
                          }
                        } else {
                          sw.axis = "vertical";
                          return;
                        }
                      }
                      if (sw.axis !== "horizontal") return;
                      const clamped = Math.max(-120, Math.min(120, deltaX));
                      sw.dx = clamped;
                      setRowSwipeDx(clamped);
                    }}
                    onPointerUp={(e) => {
                      clearLongPress();
                      const sw = ptrSwipeRef.current;
                      if (!sw || sw.pointerId !== e.pointerId) return;
                      ptrSwipeRef.current = null;
                      try {
                        if (sw.axis === "horizontal") {
                          e.currentTarget.releasePointerCapture(e.pointerId);
                        }
                      } catch {
                        // ignore
                      }
                      if (sw.axis === "horizontal") {
                        suppressRowClickUntilRef.current = performance.now() + 220;
                        if (sw.dx >= 68) {
                          const targetIdx =
                            sw.idx < currentQueueIndex
                              ? currentQueueIndex
                              : Math.min(queue.length - 1, currentQueueIndex + 1);
                          if (sw.idx !== targetIdx) reorderQueue(sw.idx, targetIdx);
                          notify(`Playing "${item.title}" next`);
                        } else if (sw.dx <= -68) {
                          removeFromQueue(sw.idx);
                          notify(`Removed "${item.title}" from queue`);
                        }
                      }
                      setSwipingRowIdx(null);
                      setRowSwipeDx(0);
                    }}
                    onPointerCancel={() => {
                      clearLongPress();
                      ptrSwipeRef.current = null;
                      setSwipingRowIdx(null);
                      setRowSwipeDx(0);
                    }}
                    onClick={(e) => {
                      if ((e.target as HTMLElement | null)?.closest("[data-row-steer='true']")) return;
                      if (performance.now() < suppressRowClickUntilRef.current) return;
                      if (isCurrent) {
                        togglePlay();
                      } else {
                        playTrack(item, queue, queueIndex);
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setCtxMenu({
                        x: e.clientX,
                        y: e.clientY,
                        tracks: [item],
                        contextList: queue,
                        queueIndex,
                        fromQueue: true,
                        onNavigate: mobileSheet ? () => setMobileQueueOpen(false) : undefined,
                      });
                    }}
                    style={{
                      transform: dx !== 0 ? `translate3d(${dx}px, 0, 0)` : undefined,
                    }}
                    className={`group relative flex h-full cursor-pointer touch-pan-y select-none items-center gap-2 rounded-xl px-1.5 ${
                      isSwiping
                        ? "bg-[#0d0e17]/95 transition-none"
                        : "transition-[transform,background-color] duration-200 ease-out"
                    } ${
                      dragFromIdx === queueIndex
                        ? "bg-white/[0.12] ring-1 ring-violet-400/45"
                        : isCurrent
                          ? "bg-white/[0.08] ring-1 ring-white/[0.12] backdrop-blur-md"
                          : !isSwiping
                            ? "bg-transparent hover:bg-white/[0.06]"
                            : ""
                    }`}
                  >
                  {/* Pointer-based Drag Handle */}
                  <button
                    type="button"
                    aria-label="Drag to reorder"
                    title="Drag to reorder"
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      ptrReorderRef.current = {
                        pointerId: e.pointerId,
                        fromIdx: queueIndex,
                        overIdx: queueIndex,
                      };
                      setDragFromIdx(queueIndex);
                      setDragOverIdx(queueIndex);
                      try {
                        e.currentTarget.setPointerCapture(e.pointerId);
                      } catch {
                        // ignore
                      }
                    }}
                    onPointerMove={(e) => {
                      const st = ptrReorderRef.current;
                      if (!st || st.pointerId !== e.pointerId) return;
                      const container = scrollerRef.current;
                      if (!container) return;
                      const rows = container.querySelectorAll<HTMLElement>("[data-rp-row-idx]");
                      for (const el of rows) {
                        const r = el.getBoundingClientRect();
                        if (e.clientY >= r.top && e.clientY <= r.bottom) {
                          const parsed = Number(el.dataset.rpRowIdx);
                          if (Number.isInteger(parsed) && parsed !== st.overIdx) {
                            st.overIdx = parsed;
                            setDragOverIdx(parsed);
                          }
                          break;
                        }
                      }
                    }}
                    onPointerUp={(e) => {
                      const st = ptrReorderRef.current;
                      if (!st || st.pointerId !== e.pointerId) return;
                      ptrReorderRef.current = null;
                      try {
                        e.currentTarget.releasePointerCapture(e.pointerId);
                      } catch {
                        // ignore
                      }
                      if (st.fromIdx !== st.overIdx) {
                        reorderQueue(st.fromIdx, st.overIdx);
                      }
                      setDragFromIdx(null);
                      setDragOverIdx(null);
                    }}
                    onPointerCancel={() => {
                      ptrReorderRef.current = null;
                      setDragFromIdx(null);
                      setDragOverIdx(null);
                    }}
                    className="flex h-8 w-4 shrink-0 touch-none cursor-grab items-center justify-center text-zinc-600 transition hover:text-zinc-300 active:cursor-grabbing group-hover:text-zinc-400"
                  >
                    <GripVertical className="h-3.5 w-3.5" />
                  </button>

                  {/* Cover Art + Playing EQ */}
                  <div className="relative h-9 w-9 shrink-0 overflow-hidden rounded-lg bg-zinc-900 ring-1 ring-white/10">
                    <img
                      src={item.coverArtUrl}
                      alt={item.title}
                      loading="lazy"
                      decoding="async"
                      draggable={false}
                      className="h-full w-full object-cover"
                    />
                    {isCurrent && (
                      <div className="absolute inset-0 flex items-center justify-center bg-black/50">
                        <PlayingEqBars playing={isPlaying} />
                      </div>
                    )}
                  </div>

                  {/* Title & Artist */}
                  <div className="min-w-0 flex-1">
                    <div
                      className={`truncate text-xs font-semibold ${
                        isCurrent ? "text-violet-200" : "text-zinc-100"
                      }`}
                    >
                      {item.title}
                    </div>
                    <div className="truncate text-[11px] text-zinc-400">{item.artist}</div>
                  </div>

                  {/* Subtle Quick Steer 'Less like this' ThumbsDown on Upcoming Rows (before Heart & Duration for flush alignment) */}
                  {!IS_GAMIFY_LITE && queueIndex > currentQueueIndex && (
                    <button
                      type="button"
                      data-row-steer="true"
                      data-testid={`queue-row-steer-less-${queueIndex}`}
                      aria-label="Less like this"
                      title="Less like this"
                      data-touch-target="inline"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        useEmifyStore.getState().quickSteerQueueTrack(item, "less");
                        notify(`Less like "${item.title}" — softly steered upcoming queue`);
                      }}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-500 opacity-55 transition hover:bg-amber-500/15 hover:text-amber-300 hover:opacity-100 group-hover:opacity-85"
                    >
                      <ThumbsDown className="h-3.5 w-3.5" />
                    </button>
                  )}

                  {/* Favorite Heart (visible when starred or on hover) */}
                  <button
                    type="button"
                    aria-label={`Favorite ${item.title}`}
                    data-touch-target="inline"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleStar(item.id);
                    }}
                    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/10 hover:text-violet-300 ${
                      item.starred ? "opacity-100" : "opacity-60 sm:opacity-0 sm:group-hover:opacity-100"
                    }`}
                  >
                    <Heart
                      className={`h-3.5 w-3.5 ${
                        item.starred ? "fill-violet-400 text-violet-400" : ""
                      }`}
                    />
                  </button>

                  {/* Duration */}
                  <span className="w-9 shrink-0 text-right text-[11px] tabular-nums text-zinc-500">
                    {formatTime(item.durationSecs)}
                  </span>

                  {/* Quick Actions Menu Button */}
                  <button
                    type="button"
                    aria-label={`Actions for ${item.title}`}
                    data-touch-target="inline"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      const r = e.currentTarget.getBoundingClientRect();
                      setCtxMenu({
                        x: r.left,
                        y: r.bottom + 4,
                        tracks: [item],
                        contextList: queue,
                        queueIndex,
                        fromQueue: true,
                        onNavigate: mobileSheet ? () => setMobileQueueOpen(false) : undefined,
                      });
                    }}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-zinc-400 opacity-80 transition hover:bg-white/10 hover:text-white sm:text-zinc-500 sm:opacity-0 sm:group-hover:opacity-100"
                  >
                    <MoreHorizontal className="h-3.5 w-3.5" />
                  </button>
                  </div>
                </div>
              );
            })}
            {bottomSpacerHeight > 0 && (
              <div aria-hidden="true" style={{ height: bottomSpacerHeight }} />
            )}
          </div>
        )}
      </div>
      )}

      {/* Bottom Half: Fullscreen-Matched Borderless Synced Lyrics */}
      <div className="flex h-[38%] shrink-0 flex-col border-t border-white/[0.06]">
        <div className="flex shrink-0 items-center justify-between gap-2 px-3.5 pt-2.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
          <div className="flex min-w-0 items-center gap-1.5">
            <Mic2 className="h-3 w-3 shrink-0 text-violet-400/80" />
            <span className="truncate">Lyrics</span>
          </div>
          {activeLyrics.length > 0 && (
            <div className="flex shrink-0 items-center gap-1 normal-case tracking-normal">
              <button
                type="button"
                data-testid="rightpane-lyrics-offset-toggle"
                onClick={() => setOffsetBarOpen((v) => !v)}
                aria-expanded={offsetBarOpen}
                title="Adjust lyrics sync timing offset"
                className={`inline-flex items-center rounded-full px-1.5 py-0.5 font-mono text-[10px] transition outline-none focus-visible:ring-1 focus-visible:ring-violet-400/60 ${
                  offsetBarOpen || lyricsOffsetSec !== 0
                    ? "bg-violet-500/20 text-violet-200"
                    : "text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200"
                }`}
              >
                {lyricsOffsetSec !== 0
                  ? `${lyricsOffsetSec > 0 ? "+" : ""}${lyricsOffsetSec.toFixed(1)}s`
                  : "±0s"}
              </button>
              <button
                type="button"
                data-testid="rightpane-lyrics-overlay-cycle"
                onClick={() => {
                  const order: LyricsOverlayMode[] = ["off", "romanized", "translated", "both"];
                  const next = order[(order.indexOf(lyricsOverlayMode) + 1) % order.length];
                  setLyricsOverlayMode(next);
                }}
                title="Cycle lyrics overlay (Off · Romaji · Translate · Both)"
                className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium transition outline-none focus-visible:ring-1 focus-visible:ring-violet-400/60 ${
                  lyricsOverlayMode !== "off"
                    ? "bg-violet-500/15 text-violet-200 hover:bg-violet-500/25"
                    : "text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200"
                }`}
              >
                <Languages className="h-3 w-3" />
                <span>
                  {lyricsOverlayMode === "off"
                    ? "Off"
                    : lyricsOverlayMode === "romanized"
                      ? "Romaji"
                      : lyricsOverlayMode === "translated"
                        ? "Trans"
                        : "Both"}
                </span>
              </button>
              {activeLyricsSource && (
                <button
                  type="button"
                  data-testid="rightpane-lyrics-source-switcher"
                  disabled={switchingSource}
                  onClick={() => void handleCycleLyricsSource()}
                  aria-label={`Switch lyrics source (current: ${LYRICS_SOURCE_LABELS[activeLyricsSource as LyricsSourceId] ?? activeLyricsSource})`}
                  title="Click to cycle lyrics source (LyricsPlus · LRCLIB · Navidrome · Embedded)"
                  className={`cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] font-medium transition outline-none focus-visible:ring-1 focus-visible:ring-violet-400/60 disabled:opacity-60 ${
                    activeLyricsSource === "lyricsplus"
                      ? "bg-amber-400/15 text-amber-200 hover:bg-amber-400/25"
                      : "bg-white/[0.06] text-zinc-300 hover:bg-white/[0.12] hover:text-white"
                  }`}
                >
                  {switchingSource
                    ? "…"
                    : activeLyricsSource === "lyricsplus"
                      ? "LyricsPlus"
                      : activeLyricsSource === "lrclib"
                        ? "LRCLIB"
                        : activeLyricsSource === "navidrome"
                          ? "Navidrome"
                          : "Embedded"}
                </button>
              )}
            </div>
          )}
        </div>
        {offsetBarOpen && activeLyrics.length > 0 && (
          <div
            className="mt-1.5 flex shrink-0 items-center justify-center px-3.5"
            role="group"
            aria-label="Lyrics timing nudge"
          >
            <div className="inline-flex items-center gap-0.5 rounded-full border border-white/[0.08] bg-black/30 p-0.5 font-mono text-[10px]">
              <button
                type="button"
                onClick={() => nudgeLyricOffset(-0.5)}
                aria-label="Delay lyrics -0.5s"
                className="rounded-full px-2 py-0.5 text-zinc-400 transition hover:bg-white/10 hover:text-white"
              >
                -0.5s
              </button>
              <button
                type="button"
                onClick={resetLyricOffset}
                aria-label="Reset lyrics offset 0.0s"
                title="Reset lyric timing offset to 0.0s"
                className={`rounded-full px-2 py-0.5 tabular-nums transition ${
                  lyricsOffsetSec !== 0
                    ? "bg-violet-500/25 text-violet-200 hover:bg-violet-500/35"
                    : "text-zinc-300 hover:bg-white/10 hover:text-white"
                }`}
              >
                {lyricsOffsetSec >= 0 ? "+" : ""}
                {lyricsOffsetSec.toFixed(1)}s
              </button>
              <button
                type="button"
                onClick={() => nudgeLyricOffset(0.5)}
                aria-label="Advance lyrics +0.5s"
                className="rounded-full px-2 py-0.5 text-zinc-400 transition hover:bg-white/10 hover:text-white"
              >
                +0.5s
              </button>
            </div>
          </div>
        )}
        <div
          ref={lyricsScrollerRef}
          className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          style={{
            maskImage:
              "linear-gradient(to bottom, transparent 0%, black 12%, black 86%, transparent 100%)",
            WebkitMaskImage:
              "linear-gradient(to bottom, transparent 0%, black 12%, black 86%, transparent 100%)",
          }}
        >
          {activeLyrics.length === 0 ? (
            <div className="my-auto text-center text-xs text-zinc-500">
              No synced lyrics available for this track.
            </div>
          ) : (
            <div className="my-auto space-y-3 py-4 text-center">
              {activeLyrics.map((line, i) => {
                const isCurrent = i === activeLyricIdx;
                const isPast = activeLyricIdx >= 0 && i < activeLyricIdx;
                const isNext = i === activeLyricIdx + 1;
                return (
                  <button
                    key={`${line.timeSec}-${i}`}
                    ref={isCurrent ? activeLyricRef : undefined}
                    type="button"
                    data-touch-target="inline"
                    onClick={() => seek(Math.max(0, line.timeSec - lyricsOffsetSec))}
                    className={`block w-full text-center font-semibold leading-snug transition-all duration-300 ${
                      isCurrent
                        ? "text-base font-bold text-white drop-shadow-[0_0_20px_rgba(167,139,250,0.4)]"
                        : isPast
                          ? "text-xs text-white/25 hover:text-white/55"
                          : isNext
                            ? "text-sm text-white/60 hover:text-white/90"
                            : "text-xs text-white/40 hover:text-white/75"
                    }`}
                  >
                    {isCurrent && line.words && line.words.length > 0 ? (
                      <span className="inline-flex flex-wrap justify-center gap-x-0">
                        {line.words.map((word, wIdx) => {
                          const nextWord = line.words?.[wIdx + 1];
                          const fallbackLineEnd =
                            line.endSec ??
                            activeLyrics[i + 1]?.timeSec ??
                            line.timeSec + 4;
                          const wordEnd = word.endSec ?? nextWord?.timeSec ?? fallbackLineEnd;
                          const wordSpan = Math.max(0.08, wordEnd - word.timeSec);
                          const wordPct = Math.round(
                            Math.min(1, Math.max(0, (effectiveLyricTime - word.timeSec) / wordSpan)) * 100
                          );
                          return (
                            <span
                              key={`${word.timeSec}-${wIdx}`}
                              className="whitespace-pre-wrap"
                              style={{
                                backgroundImage: `linear-gradient(90deg, #ffffff ${wordPct}%, rgba(196, 181, 253, 0.42) ${wordPct}%)`,
                                WebkitBackgroundClip: "text",
                                backgroundClip: "text",
                                color: "transparent",
                              }}
                            >
                              {word.text}
                            </span>
                          );
                        })}
                      </span>
                    ) : (
                      <span>{line.text}</span>
                    )}
                    {(lyricsOverlayMode === "romanized" || lyricsOverlayMode === "both") && (() => {
                      const rom =
                        line.romanization ??
                        remoteLyricsLoc?.romanizedLines[i] ??
                        romanizeLyricText(line.text);
                      if (!rom || rom.trim().toLowerCase() === line.text.trim().toLowerCase()) {
                        return null;
                      }
                      return (
                        <span className="mt-0.5 block text-[11px] font-medium text-violet-200/75">
                          {rom}
                        </span>
                      );
                    })()}
                    {(lyricsOverlayMode === "translated" || lyricsOverlayMode === "both") && (() => {
                      const trans =
                        line.translation ?? remoteLyricsLoc?.translatedLines[i] ?? null;
                      if (!trans || trans.trim().toLowerCase() === line.text.trim().toLowerCase()) {
                        return null;
                      }
                      return (
                        <span className="mt-0.5 block text-[11px] font-normal text-zinc-300/80">
                          {trans}
                        </span>
                      );
                    })()}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );

  if (mobileSheet) {
    return (
      <div className="fixed inset-x-0 top-0 bottom-[76px] z-40 flex justify-end">
        <div
          aria-hidden="true"
          onClick={() => setMobileQueueOpen(false)}
          className="fixed inset-x-0 top-0 bottom-[76px] bg-black/55 backdrop-blur-sm"
        />
        <aside
          role="dialog"
          aria-modal="true"
          aria-label="Queue and Lyrics"
          className="relative z-10 flex h-full w-[min(92vw,390px)] max-w-full flex-col overflow-hidden border-l border-white/[0.1] bg-[#0b0c14]/96 shadow-2xl shadow-black/80 backdrop-blur-2xl pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)]"
        >
          {paneContent}
          <ContextMenu state={ctxMenu} onClose={() => setCtxMenu(null)} />
        </aside>
      </div>
    );
  }

  return (
    <aside
      className={`emify-shell-chrome emify-shell-right flex h-full min-h-0 w-[308px] shrink-0 flex-col overflow-hidden xl:w-[320px] 2xl:w-[360px] ${
        isFullBleedBackdrop
          ? ""
          : "border-l border-white/[0.06] bg-[#0c0d15]/88 backdrop-blur-2xl"
      }`}
    >
      {paneContent}
      <ContextMenu state={ctxMenu} onClose={() => setCtxMenu(null)} />
    </aside>
  );
}
