import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeftRight,
  ChevronDown,
  ChevronUp,
  EyeOff,
  Flower2,
  Leaf,
  ListPlus,
  MoreHorizontal,
  Music,
  Pin,
  PinOff,
  Play,
  RefreshCw,
  RotateCcw,
  Shuffle,
  Snowflake,
  Sparkles,
  Sun,
} from "lucide-react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import {
  getDailyMixTune,
  getHiddenDailyMixIds,
  getPinnedDailyMixIds,
  hideDailyMix,
  loadOrGenerateDailyMixes,
  loadOrGenerateWeeklyMonthlyMixes,
  regenerateAllDailyMixes,
  regenerateSingleDailyMix,
  restoreHiddenDailyMixes,
  setDailyMixTune,
  subscribeDailyMixes,
  swapTrackInDailyMix,
  togglePinDailyMix,
  type DailyMixCardData,
  type DailyMixKind,
  type DailyMixTune,
} from "../lib/dailyMixEngine";
import {
  getOrFreezeLookbackMixesForYear,
  subscribeRecapDebugDate,
} from "../lib/seasonalRecap";
import { subscribeAutoQueueFeedback } from "../lib/smartQueueEngine";
import {
  samplePlaylistAnchors,
  setFlowSeedContext,
} from "../lib/smartQueueFlowEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Track } from "../types/music";
import { LocalizedText } from "./LocalizedText";
import { LookbackSceneLayer } from "./LookbackSceneLayer";

export type DailyCutsCategoryFilter =
  | "all"
  | "daily"
  | "weekly_monthly"
  | "artists_albums"
  | "wildcards";

const CATEGORY_FILTERS: ReadonlyArray<{
  id: DailyCutsCategoryFilter;
  label: string;
}> = [
  { id: "all", label: "All" },
  { id: "daily", label: "Daily" },
  { id: "weekly_monthly", label: "Weekly & Monthly" },
  { id: "artists_albums", label: "Artists & Albums" },
  { id: "wildcards", label: "Wildcards" },
];

const DAILY_KINDS = new Set<DailyMixKind>([
  "right_now",
  "daily_discovery",
  "familiar_comfort",
  "cluster",
  "lookback",
]);

const WEEKLY_MONTHLY_KINDS = new Set<DailyMixKind>([
  "weekly_discovery",
  "weekly_comfort",
  "monthly_discovery",
  "monthly_comfort",
]);

const ARTIST_ALBUM_KINDS = new Set<DailyMixKind>(["artist_cut", "album_cut"]);

const DISCOVERY_TUNE_OPTIONS: ReadonlyArray<{
  value: DailyMixTune["discovery"];
  label: string;
}> = [
  { value: "familiar", label: "Familiar" },
  { value: "balanced", label: "Balanced" },
  { value: "fresh", label: "Fresh" },
];

const ENERGY_TUNE_OPTIONS: ReadonlyArray<{
  value: DailyMixTune["energy"];
  label: string;
}> = [
  { value: "chill", label: "Chill" },
  { value: "auto", label: "Auto" },
  { value: "hype", label: "Hype" },
];

const INITIAL_VISIBLE_TRACKS = 25;

export function matchesDailyCutsCategory(
  kind: DailyMixKind,
  filter: DailyCutsCategoryFilter
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "daily":
      return DAILY_KINDS.has(kind);
    case "weekly_monthly":
      return WEEKLY_MONTHLY_KINDS.has(kind);
    case "artists_albums":
      return ARTIST_ALBUM_KINDS.has(kind);
    case "wildcards":
      return kind === "wildcard";
  }
}

/**
 * Anchors the active Gamify Flow session to a Daily/Contextual Cut's multi-track vibe
 * so Endless Queue continues seamlessly in that exact cut's mood once the cut finishes.
 */
export function anchorDailyCutFlow(
  mix: Pick<DailyMixCardData, "title">,
  queue: Track[]
): void {
  if (queue.length === 0) return;
  setFlowSeedContext({
    kind: "playlist",
    label: mix.title,
    playlistAnchors: samplePlaylistAnchors(queue),
    seedTrackId: queue[0]?.id,
  });
}

export function MixCollageArt({
  coverUrls,
  gradient,
  sizeClass = "h-16 w-16",
  roundedClass = "rounded-xl",
}: {
  coverUrls: string[];
  gradient: string;
  sizeClass?: string;
  roundedClass?: string;
}) {
  if (coverUrls.length >= 4) {
    return (
      <div
        className={`grid ${sizeClass} shrink-0 grid-cols-2 grid-rows-2 overflow-hidden ${roundedClass} border border-white/10 shadow-md`}
      >
        {coverUrls.slice(0, 4).map((url, idx) => (
          <img
            key={`${url}-${idx}`}
            src={url}
            alt=""
            loading="lazy"
            className="h-full w-full object-cover"
          />
        ))}
      </div>
    );
  }
  if (coverUrls.length >= 1) {
    return (
      <img
        src={coverUrls[0]}
        alt=""
        loading="lazy"
        className={`${sizeClass} shrink-0 ${roundedClass} border border-white/10 object-cover shadow-md`}
      />
    );
  }
  return (
    <div
      className={`flex ${sizeClass} shrink-0 items-center justify-center ${roundedClass} border border-white/10 bg-gradient-to-br ${gradient} text-violet-200 shadow-md`}
    >
      <Music className="h-6 w-6 opacity-80" />
    </div>
  );
}

const KIND_SORT_ORDER: Record<DailyMixKind, number> = {
  lookback: 0,
  right_now: 1,
  daily_discovery: 2,
  familiar_comfort: 3,
  artist_cut: 4,
  album_cut: 5,
  cluster: 6,
  wildcard: 7,
  weekly_discovery: 8,
  weekly_comfort: 9,
  monthly_discovery: 10,
  monthly_comfort: 11,
};

function getCutCadenceBadge(mix: DailyMixCardData): string {
  switch (mix.kind) {
    case "lookback":
      return "Lookback";
    case "right_now":
      return "Right Now";
    case "daily_discovery":
    case "familiar_comfort":
      return "Daily";
    case "artist_cut":
      return "Artist Cut";
    case "album_cut":
      return "Album Cut";
    case "cluster":
      return "Genre Mix";
    case "wildcard":
      return "Wildcard";
    case "weekly_discovery":
    case "weekly_comfort":
      return "Weekly";
    case "monthly_discovery":
    case "monthly_comfort":
      return "Monthly";
  }
}

interface DailyCutGroup {
  id: string;
  label?: string;
  mixes: DailyMixCardData[];
}

export function DiscoverMixesSection() {
  const tracks = useEmifyStore((s) => s.tracks);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const createServerPlaylist = useEmifyStore((s) => s.createServerPlaylist);

  const [tick, setTick] = useState(0);
  const [activeCategory, setActiveCategory] = useState<DailyCutsCategoryFilter>("all");
  const [expandedMixId, setExpandedMixId] = useState<string | null>(null);
  const [openMenuMixId, setOpenMenuMixId] = useState<string | null>(null);
  const [showAllByMixId, setShowAllByMixId] = useState<Record<string, boolean>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const openMenuRef = useRef<HTMLDivElement>(null);
  const cardNodesRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const prevRectsRef = useRef<Map<string, DOMRect>>(new Map());

  const setCardRef = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) {
      cardNodesRef.current.set(id, el);
    } else {
      cardNodesRef.current.delete(id);
    }
  }, []);

  const handleToggleExpand = useCallback((nextId: string | null) => {
    const rects = new Map<string, DOMRect>();
    for (const [id, el] of cardNodesRef.current.entries()) {
      rects.set(id, el.getBoundingClientRect());
    }
    prevRectsRef.current = rects;
    setExpandedMixId(nextId);
  }, []);

  useLayoutEffect(() => {
    const prevRects = prevRectsRef.current;
    if (prevRects.size === 0) return;
    prevRectsRef.current = new Map();

    if (
      typeof window === "undefined" ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
    ) {
      return;
    }

    const animatedNodes: HTMLDivElement[] = [];

    for (const [id, el] of cardNodesRef.current.entries()) {
      const prev = prevRects.get(id);
      if (!prev) continue;
      const next = el.getBoundingClientRect();
      if (next.width === 0 && next.height === 0) continue;

      const dx = prev.left - next.left;
      const dy = prev.top - next.top;
      const widthDiff = Math.abs(prev.width - next.width);

      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && widthDiff < 2) continue;

      el.style.transition = "none";

      if (id === expandedMixId && next.width > prev.width + 4) {
        // Sweep horizontally from the original square column bounds out to full width
        const leftInset = Math.max(0, prev.left - next.left);
        const rightInset = Math.max(0, next.right - prev.right);
        el.style.transform = `translate3d(0, ${dy}px, 0)`;
        el.style.clipPath = `inset(0px ${rightInset}px 0px ${leftInset}px round 16px)`;
      } else {
        // Sibling cards glide smoothly into the row below (or back up on collapse)
        el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
        el.style.clipPath = "";
      }

      animatedNodes.push(el);
    }

    if (animatedNodes.length === 0) return;

    // Force single layout reflow before playing transitions
    void animatedNodes[0].offsetWidth;

    const rafId = window.requestAnimationFrame(() => {
      for (const el of animatedNodes) {
        el.style.transition =
          "transform 320ms cubic-bezier(0.22, 1, 0.36, 1), clip-path 280ms cubic-bezier(0.22, 1, 0.36, 1)";
        el.style.transform = "translate3d(0, 0, 0)";
        if (el.style.clipPath) {
          el.style.clipPath = "inset(0px 0px 0px 0px round 16px)";
        }
      }
    });

    const cleanupTimer = window.setTimeout(() => {
      for (const el of animatedNodes) {
        el.style.transition = "";
        el.style.transform = "";
        el.style.clipPath = "";
      }
    }, 360);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(cleanupTimer);
    };
  }, [expandedMixId]);

  useEffect(() => {
    const u1 = subscribeDailyMixes(() => setTick((t) => t + 1));
    const u2 = subscribeAutoQueueFeedback(() => setTick((t) => t + 1));
    const u3 = subscribeRecapDebugDate(() => setTick((t) => t + 1));
    return () => {
      u1();
      u2();
      u3();
    };
  }, []);

  useEffect(() => {
    if (!openMenuMixId) return;
    const onPointerDown = (e: PointerEvent) => {
      if (openMenuRef.current && !openMenuRef.current.contains(e.target as Node)) {
        setOpenMenuMixId(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenuMixId(null);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenuMixId]);

  const { visibleMixes, hiddenIds, pinnedSet } = useMemo(() => {
    const daily = loadOrGenerateDailyMixes(tracks);
    const weeklyMonthly = IS_GAMIFY_LITE ? [] : loadOrGenerateWeeklyMonthlyMixes(tracks);
    const lookbacks = getOrFreezeLookbackMixesForYear(tracks);
    const hidden = getHiddenDailyMixIds();
    const hiddenSet = new Set(hidden);
    const pinned = new Set(getPinnedDailyMixIds());

    const combined: DailyMixCardData[] = [];
    const seenIds = new Set<string>();
    for (const m of [...lookbacks, ...daily, ...weeklyMonthly]) {
      if (seenIds.has(m.id)) continue;
      seenIds.add(m.id);
      if (hiddenSet.has(m.id)) continue;
      combined.push({
        ...m,
        pinned: pinned.has(m.id),
      });
    }

    const sorted = [...combined].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      const rankDiff = (KIND_SORT_ORDER[a.kind] ?? 99) - (KIND_SORT_ORDER[b.kind] ?? 99);
      if (rankDiff !== 0) return rankDiff;
      return 0;
    });

    return {
      visibleMixes: sorted,
      hiddenIds: hidden,
      pinnedSet: pinned,
    };
  }, [tracks, tick]);

  const filteredMixes = useMemo(
    () => visibleMixes.filter((mix) => matchesDailyCutsCategory(mix.kind, activeCategory)),
    [visibleMixes, activeCategory]
  );

  const mixGroups = useMemo<DailyCutGroup[]>(() => {
    if (activeCategory !== "all") {
      return filteredMixes.length > 0 ? [{ id: activeCategory, mixes: filteredMixes }] : [];
    }

    const pinned = filteredMixes.filter((m) => m.pinned);
    const unpinned = filteredMixes.filter((m) => !m.pinned);

    const todaysCuts = unpinned.filter(
      (m) =>
        m.kind === "lookback" ||
        m.kind === "right_now" ||
        m.kind === "daily_discovery" ||
        m.kind === "familiar_comfort"
    );
    const personalCuts = unpinned.filter(
      (m) =>
        m.kind === "artist_cut" ||
        m.kind === "album_cut" ||
        m.kind === "cluster" ||
        m.kind === "wildcard"
    );
    const periodicCuts = unpinned.filter((m) => WEEKLY_MONTHLY_KINDS.has(m.kind));

    const groups: DailyCutGroup[] = [];
    if (pinned.length > 0) {
      groups.push({ id: "pinned", label: "Pinned", mixes: pinned });
    }
    if (todaysCuts.length > 0) {
      groups.push({ id: "today", label: "For You Today", mixes: todaysCuts });
    }
    if (personalCuts.length > 0) {
      groups.push({
        id: "personal",
        label: "Artists, Albums & Vibes",
        mixes: personalCuts,
      });
    }
    if (periodicCuts.length > 0) {
      groups.push({ id: "periodic", label: "Weekly & Monthly", mixes: periodicCuts });
    }
    return groups;
  }, [activeCategory, filteredMixes]);

  const tracksById = useMemo(() => new Map(tracks.map((t) => [t.id, t])), [tracks]);

  const resolveMixTracks = (mix: DailyMixCardData): Track[] =>
    mix.trackIds.map((id) => tracksById.get(id)).filter((t): t is Track => Boolean(t));

  const handlePlayMix = (mix: DailyMixCardData, shuffle = false) => {
    const list = resolveMixTracks(mix);
    if (list.length === 0) {
      notify("No playable tracks in this mix yet.", { tone: "warning" });
      return;
    }
    const queue = shuffle
      ? [...list].sort(() => Math.random() - 0.5)
      : list;
    playTrack(queue[0], queue);
    anchorDailyCutFlow(mix, queue);
    notify(`${shuffle ? "Shuffling" : "Playing"} ${mix.title} (${queue.length} tracks)`, {
      tone: "success",
    });
  };

  const handleSaveMixPlaylist = async (mix: DailyMixCardData) => {
    if (savingId || mix.trackIds.length === 0) return;
    setSavingId(mix.id);
    try {
      const created = await createServerPlaylist(
        `${mix.title} (${mix.generatedDate})`,
        mix.trackIds
      );
      if (created) {
        notify(`Saved "${mix.title}" as a playlist`, { tone: "success" });
      } else {
        notify("Could not save mix playlist.", { tone: "warning" });
      }
    } finally {
      setSavingId(null);
    }
  };

  const handleRefreshAll = () => {
    regenerateAllDailyMixes(tracks);
    notify("Refreshed Flow-Powered Daily Cuts", { tone: "success" });
  };

  const handleRestoreHidden = () => {
    restoreHiddenDailyMixes();
    notify("Restored hidden cuts", { tone: "success" });
  };

  const handleTuneChange = (mix: DailyMixCardData, patch: Partial<DailyMixTune>) => {
    const current = mix.tune ?? getDailyMixTune(mix.id);
    const nextTune: DailyMixTune = { ...current, ...patch };
    setDailyMixTune(mix.id, nextTune, tracks);
  };

  const handleSwapTrack = (mix: DailyMixCardData, track: Track) => {
    const replacement = swapTrackInDailyMix(mix.id, track.id, tracks);
    if (replacement) {
      notify(`Swapped "${track.title}" → "${replacement.title}"`, { tone: "success" });
    } else {
      notify("No unused harmonic replacement available right now.", { tone: "warning" });
    }
  };

  return (
    <section data-testid="discover-daily-mixes" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-violet-400" />
          <div>
            <h2 className="text-sm font-bold tracking-tight text-white">
              Flow-Powered Daily Cuts
            </h2>
            <p className="text-[11px] text-zinc-400">
              Harmonic BPM &amp; Camelot flow tuned to your perceived energy, skip memory &amp; favorites
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {!IS_GAMIFY_LITE && hiddenIds.length > 0 && (
            <button
              type="button"
              data-testid="restore-hidden-mixes-btn"
              onClick={handleRestoreHidden}
              className="inline-flex items-center gap-1.5 rounded-xl border border-amber-400/25 bg-amber-500/10 px-3 py-1.5 text-xs font-semibold text-amber-200 transition hover:border-amber-400/45 hover:bg-amber-500/20 hover:text-white"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {hiddenIds.length} hidden · Restore
            </button>
          )}
          <button
            type="button"
            data-testid="refresh-all-daily-mixes-btn"
            onClick={handleRefreshAll}
            disabled={tracks.length === 0}
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.05] px-3 py-1.5 text-xs font-semibold text-zinc-200 transition hover:border-violet-400/40 hover:bg-violet-500/15 hover:text-white disabled:opacity-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh Mixes
          </button>
        </div>
      </div>

      {/* Compact single-line category filter pill bar */}
      {!IS_GAMIFY_LITE && visibleMixes.length > 0 && (
        <div
          data-testid="daily-cuts-filter-bar"
          role="group"
          aria-label="Filter Daily Cuts by category"
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {CATEGORY_FILTERS.map((cat) => {
            const active = activeCategory === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                data-testid={`daily-cuts-filter-${cat.id}`}
                aria-pressed={active}
                onClick={() => setActiveCategory(cat.id)}
                className={`shrink-0 rounded-full border px-3 py-1 text-[11px] font-semibold transition ${
                  active
                    ? "border-violet-400/45 bg-violet-500/20 text-violet-100"
                    : "border-white/[0.08] bg-white/[0.03] text-zinc-400 hover:border-white/15 hover:bg-white/[0.07] hover:text-zinc-200"
                }`}
              >
                {cat.label}
              </button>
            );
          })}
        </div>
      )}

      {visibleMixes.length === 0 ? (
        <div className="glass-card rounded-2xl p-6 text-center text-xs text-zinc-400">
          {hiddenIds.length > 0
            ? "All Daily Cuts are currently hidden. Click Restore above to bring them back."
            : "Load tracks from your library to generate Flow-Powered Daily Cuts."}
        </div>
      ) : filteredMixes.length === 0 ? (
        <div className="glass-card flex flex-col items-center justify-center gap-2 rounded-2xl p-6 text-center text-xs text-zinc-400">
          <span>No cuts in this category right now.</span>
          <button
            type="button"
            onClick={() => setActiveCategory("all")}
            className="rounded-lg border border-violet-400/35 bg-violet-500/15 px-3 py-1 text-[11px] font-semibold text-violet-200 transition hover:bg-violet-500/25"
          >
            Show All Cuts
          </button>
        </div>
      ) : (
        <div className="@container space-y-6">
          {mixGroups.map((group) => (
            <div
              key={group.id}
              data-testid={`daily-cuts-group-${group.id}`}
              className="space-y-3"
            >
              {group.label && (
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[11px] font-bold uppercase tracking-[0.14em] text-zinc-400">
                    {group.label}
                  </h3>
                  <span className="text-[10px] font-medium text-zinc-500">
                    {group.mixes.length} {group.mixes.length === 1 ? "cut" : "cuts"}
                  </span>
                </div>
              )}

              <div className="grid grid-cols-2 grid-flow-row-dense items-start gap-3 @[540px]:grid-cols-3 @[800px]:grid-cols-4 @[1080px]:grid-cols-5">
                {group.mixes.map((mix) => {
                  const expanded = expandedMixId === mix.id;
                  const menuOpen = openMenuMixId === mix.id;
                  const isPinned = Boolean(mix.pinned || pinnedSet.has(mix.id));
                  const isLookback = mix.kind === "lookback";
                  const cadenceBadge = getCutCadenceBadge(mix);
                  const mixTracks = expanded ? resolveMixTracks(mix) : [];
                  const showAll = Boolean(showAllByMixId[mix.id]);
                  const visibleTracks = showAll
                    ? mixTracks
                    : mixTracks.slice(0, INITIAL_VISIBLE_TRACKS);
                  const tune = mix.tune ?? getDailyMixTune(mix.id);
                  const LookbackIcon =
                    mix.lookbackTier === "q1"
                      ? Snowflake
                      : mix.lookbackTier === "q2"
                        ? Flower2
                        : mix.lookbackTier === "q3"
                          ? Sun
                          : mix.lookbackTier === "q4"
                            ? Leaf
                            : Sparkles;

                  const actionMenu = !IS_GAMIFY_LITE ? (
                    <div
                      ref={menuOpen ? openMenuRef : undefined}
                      className={expanded ? "relative shrink-0" : "absolute right-2 top-2 z-20"}
                    >
                      <button
                        type="button"
                        data-testid={`mix-menu-${mix.id}`}
                        aria-label={`Mix actions for ${mix.title}`}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenMenuMixId(menuOpen ? null : mix.id);
                        }}
                        className={
                          expanded
                            ? "flex h-8 w-8 items-center justify-center rounded-full border border-white/15 bg-black/30 text-zinc-200 transition hover:bg-white/[0.14] hover:text-white"
                            : `flex h-7 w-7 items-center justify-center rounded-full border border-white/15 bg-black/55 text-zinc-200 backdrop-blur-md transition hover:bg-black/75 hover:text-white ${
                                menuOpen
                                  ? "opacity-100"
                                  : "opacity-90 sm:opacity-0 sm:group-hover/card:opacity-100 focus-visible:opacity-100"
                              }`
                        }
                      >
                        <MoreHorizontal className="h-3.5 w-3.5" />
                      </button>

                      {menuOpen && (
                        <div
                          role="menu"
                          aria-label={`Actions for ${mix.title}`}
                          className="absolute right-0 top-full z-50 mt-1.5 w-48 rounded-xl border border-white/15 bg-[#151621] p-1 text-left text-xs text-zinc-100 shadow-2xl shadow-black/85"
                        >
                          {!isLookback && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                regenerateSingleDailyMix(mix.id, tracks);
                                notify(`Refreshed ${mix.title}`, { tone: "success" });
                                setOpenMenuMixId(null);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-violet-500/15 hover:text-white"
                            >
                              <RefreshCw className="h-3.5 w-3.5 text-zinc-400" />
                              Refresh this cut
                            </button>
                          )}
                          <button
                            type="button"
                            role="menuitem"
                            disabled={savingId === mix.id}
                            onClick={() => {
                              setOpenMenuMixId(null);
                              void handleSaveMixPlaylist(mix);
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-violet-500/15 hover:text-white disabled:opacity-50"
                          >
                            <ListPlus className="h-3.5 w-3.5 text-zinc-400" />
                            Save as Playlist
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              togglePinDailyMix(mix.id);
                              notify(
                                isPinned ? `Unpinned ${mix.title}` : `Pinned ${mix.title}`,
                                { tone: "success" }
                              );
                              setOpenMenuMixId(null);
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-violet-500/15 hover:text-white"
                          >
                            {isPinned ? (
                              <PinOff className="h-3.5 w-3.5 text-violet-300" />
                            ) : (
                              <Pin className="h-3.5 w-3.5 text-violet-300" />
                            )}
                            {isPinned ? "Unpin" : "Pin"}
                          </button>
                          <div className="my-1 border-t border-white/[0.07]" />
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              hideDailyMix(mix.id);
                              if (expandedMixId === mix.id) handleToggleExpand(null);
                              notify(`Hidden ${mix.title}`);
                              setOpenMenuMixId(null);
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-rose-200 transition hover:bg-rose-500/15 hover:text-rose-100"
                          >
                            <EyeOff className="h-3.5 w-3.5 text-rose-400" />
                            Hide this cut
                          </button>
                        </div>
                      )}
                    </div>
                  ) : null;

                  return (
                    <div
                      key={mix.id}
                      ref={(el) => setCardRef(mix.id, el)}
                      data-testid={`daily-mix-card-${mix.id}`}
                      data-lookback-tier={isLookback ? mix.lookbackTier : undefined}
                      data-pinned={isPinned ? "true" : undefined}
                      data-expanded={expanded ? "true" : undefined}
                      className={`group/card relative flex flex-col rounded-2xl border bg-gradient-to-br transition-[border-color,box-shadow] ${mix.accentGradient} ${
                        expanded
                          ? "col-span-full border-violet-400/55 p-3.5 shadow-[0_18px_40px_rgba(0,0,0,0.48)] ring-1 ring-violet-400/30"
                          : isLookback
                            ? "lookback-banner-shell border-white/[0.22] p-2.5 shadow-[0_12px_32px_rgba(0,0,0,0.4)] hover:border-violet-400/40"
                            : "border-white/[0.08] p-2.5 hover:border-violet-400/40"
                      } ${menuOpen ? "z-30" : ""}`}
                    >
                      {isLookback && (
                        <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-2xl">
                          {mix.lookbackTier && (
                            <LookbackSceneLayer tier={mix.lookbackTier} compact />
                          )}
                          <div
                            aria-hidden="true"
                            className="lookback-prism-sheen pointer-events-none absolute -inset-y-8 left-0 w-1/2"
                          />
                          <div
                            aria-hidden="true"
                            className="lookback-rim-highlight pointer-events-none absolute inset-x-0 top-0 h-[1.5px]"
                          />
                        </div>
                      )}

                      {expanded ? (
                        /* Expanded Full-Width Card Header + Inline Unfolding Drawer */
                        <div className="relative z-10 flex flex-col gap-3">
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="flex min-w-0 flex-1 items-center gap-3">
                              <MixCollageArt
                                coverUrls={mix.coverUrls}
                                gradient={mix.accentGradient}
                                sizeClass="h-16 w-16"
                                roundedClass="rounded-xl"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="mb-1 flex items-center gap-1.5">
                                  <span className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-black/40 px-2 py-0.5 text-[10px] font-semibold tracking-wide text-zinc-100">
                                    {isLookback && (
                                      <LookbackIcon className="h-2.5 w-2.5 text-amber-300" />
                                    )}
                                    {cadenceBadge}
                                  </span>
                                  {isPinned && (
                                    <span
                                      data-testid={`pinned-indicator-${mix.id}`}
                                      aria-label="Pinned cut"
                                      className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-violet-300/35 bg-violet-500/35 text-violet-100"
                                    >
                                      <Pin className="h-2.5 w-2.5 fill-current" />
                                    </span>
                                  )}
                                </div>
                                <div className="truncate text-base font-bold leading-tight text-white">
                                  {mix.title}
                                </div>
                                <p className="mt-0.5 line-clamp-1 text-xs text-zinc-300/85">
                                  {mix.subtitle}
                                </p>
                                <div className="mt-0.5 truncate text-[11px] font-medium text-zinc-300/75">
                                  {mix.vibeTag}
                                </div>
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-2">
                              <button
                                type="button"
                                data-testid={`play-mix-${mix.id}`}
                                aria-label={`Play ${mix.title}`}
                                onClick={() => handlePlayMix(mix, false)}
                                className="flex h-10 w-10 items-center justify-center rounded-full bg-violet-500 text-white shadow-lg shadow-black/50 transition hover:scale-105 hover:bg-violet-400 active:scale-95"
                              >
                                <Play className="ml-0.5 h-4 w-4 fill-current" />
                              </button>
                              {actionMenu}
                              <button
                                type="button"
                                data-testid={`expand-mix-${mix.id}`}
                                aria-expanded={true}
                                aria-label={`Collapse ${mix.title}`}
                                onClick={() => handleToggleExpand(null)}
                                className="flex h-8 w-8 items-center justify-center rounded-full border border-violet-400/50 bg-violet-500/25 text-violet-100 transition hover:bg-violet-500/35 hover:text-white"
                              >
                                <ChevronUp className="h-4 w-4" />
                              </button>
                            </div>
                          </div>

                          {/* Staged downward reveal directly inside the full-width card */}
                          <div
                            data-testid={`mix-drawer-${mix.id}`}
                            className="cut-drawer-unfold space-y-3 border-t border-white/[0.1] pt-3"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => handlePlayMix(mix, true)}
                                className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-200 transition hover:bg-white/[0.12]"
                              >
                                <Shuffle className="h-3 w-3" />
                                Shuffle
                              </button>
                              <button
                                type="button"
                                data-testid={`save-mix-${mix.id}`}
                                disabled={savingId === mix.id}
                                onClick={() => void handleSaveMixPlaylist(mix)}
                                className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-200 transition hover:bg-white/[0.12] disabled:opacity-50"
                              >
                                <ListPlus className="h-3 w-3" />
                                {savingId === mix.id ? "Saving…" : "Save Playlist"}
                              </button>
                              {!isLookback ? (
                                <button
                                  type="button"
                                  data-testid={`regen-mix-${mix.id}`}
                                  onClick={() => {
                                    regenerateSingleDailyMix(mix.id, tracks);
                                    notify(`Regenerated ${mix.title}`);
                                  }}
                                  className="ml-auto inline-flex items-center gap-1 rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 transition hover:text-white"
                                >
                                  <RefreshCw className="h-3 w-3" />
                                  Regenerate
                                </button>
                              ) : (
                                <span className="ml-auto inline-flex items-center gap-1 rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 text-[10px] font-semibold text-zinc-300">
                                  Frozen Snapshot
                                </span>
                              )}
                            </div>

                            {!IS_GAMIFY_LITE && !isLookback && (
                              <div
                                data-testid={`mix-tune-bar-${mix.id}`}
                                className="flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.08] bg-black/25 px-2.5 py-1.5"
                              >
                                <div
                                  role="group"
                                  aria-label="Discovery tune"
                                  className="inline-flex items-center rounded-lg bg-black/35 p-0.5"
                                >
                                  {DISCOVERY_TUNE_OPTIONS.map((opt) => {
                                    const active = tune.discovery === opt.value;
                                    return (
                                      <button
                                        key={opt.value}
                                        type="button"
                                        data-testid={`tune-discovery-${mix.id}-${opt.value}`}
                                        aria-pressed={active}
                                        onClick={() =>
                                          handleTuneChange(mix, { discovery: opt.value })
                                        }
                                        className={`rounded-md px-2.5 py-0.5 text-[10px] font-semibold transition ${
                                          active
                                            ? "bg-violet-500/35 text-violet-100"
                                            : "text-zinc-400 hover:text-zinc-200"
                                        }`}
                                      >
                                        {opt.label}
                                      </button>
                                    );
                                  })}
                                </div>

                                <div
                                  role="group"
                                  aria-label="Energy tune"
                                  className="inline-flex items-center rounded-lg bg-black/35 p-0.5"
                                >
                                  {ENERGY_TUNE_OPTIONS.map((opt) => {
                                    const active = tune.energy === opt.value;
                                    return (
                                      <button
                                        key={opt.value}
                                        type="button"
                                        data-testid={`tune-energy-${mix.id}-${opt.value}`}
                                        aria-pressed={active}
                                        onClick={() =>
                                          handleTuneChange(mix, { energy: opt.value })
                                        }
                                        className={`rounded-md px-2.5 py-0.5 text-[10px] font-semibold transition ${
                                          active
                                            ? "bg-violet-500/35 text-violet-100"
                                            : "text-zinc-400 hover:text-zinc-200"
                                        }`}
                                      >
                                        {opt.label}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            )}

                            <div className="max-h-72 overflow-y-auto rounded-xl border border-white/[0.07] bg-black/30 p-2">
                              <div className="grid grid-cols-1 gap-1 @[760px]:grid-cols-2">
                                {visibleTracks.map((tr, i) => (
                                  <div
                                    key={`${tr.id}-${i}`}
                                    className="group/row flex items-center gap-1 rounded-lg transition hover:bg-white/[0.07]"
                                  >
                                    <button
                                      type="button"
                                      onClick={() => {
                                        playTrack(tr, mixTracks);
                                        anchorDailyCutFlow(mix, mixTracks);
                                      }}
                                      className="flex min-w-0 flex-1 items-center justify-between gap-2 px-2 py-1.5 text-left"
                                    >
                                      <div className="flex min-w-0 items-center gap-2">
                                        <span className="w-5 shrink-0 font-mono text-[10px] text-zinc-500">
                                          {i + 1}
                                        </span>
                                        <div className="min-w-0">
                                          <div className="truncate text-xs font-medium text-zinc-100">
                                            <LocalizedText
                                              kind="track"
                                              text={tr.title}
                                              artist={tr.artist}
                                            />
                                          </div>
                                          <div className="truncate text-[10px] text-zinc-400">
                                            <LocalizedText kind="artist" text={tr.artist} />
                                          </div>
                                        </div>
                                      </div>
                                      {tr.bpm ? (
                                        <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                                          {Math.round(tr.bpm)}
                                        </span>
                                      ) : null}
                                    </button>

                                    {!IS_GAMIFY_LITE && !isLookback && (
                                      <button
                                        type="button"
                                        data-testid={`swap-mix-track-${mix.id}-${tr.id}`}
                                        aria-label={`Swap ${tr.title}`}
                                        title="Swap for a fresh harmonic match"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleSwapTrack(mix, tr);
                                        }}
                                        className="mr-1 inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-white/10 bg-white/[0.05] px-1.5 text-[10px] font-medium text-zinc-300 opacity-100 transition hover:border-violet-400/40 hover:bg-violet-500/20 hover:text-white sm:opacity-0 sm:group-hover/row:opacity-100 focus-visible:opacity-100"
                                      >
                                        <ArrowLeftRight className="h-2.5 w-2.5" />
                                        <span>Swap</span>
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>

                            {mixTracks.length > INITIAL_VISIBLE_TRACKS && (
                              <button
                                type="button"
                                data-testid={`toggle-show-all-mix-tracks-${mix.id}`}
                                onClick={() =>
                                  setShowAllByMixId((prev) => ({
                                    ...prev,
                                    [mix.id]: !prev[mix.id],
                                  }))
                                }
                                className="w-full rounded-xl border border-white/[0.08] bg-black/25 py-1.5 text-center text-[11px] font-semibold text-violet-200 transition hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white"
                              >
                                {showAll
                                  ? `Show first ${INITIAL_VISIBLE_TRACKS} tracks`
                                  : `Show all ${mixTracks.length} tracks`}
                              </button>
                            )}
                          </div>
                        </div>
                      ) : (
                        /* Collapsed Square Playlist-Style Card */
                        <>
                          <div className="relative z-10 aspect-square w-full">
                            <div className="relative h-full w-full overflow-hidden rounded-xl">
                              <MixCollageArt
                                coverUrls={mix.coverUrls}
                                gradient={mix.accentGradient}
                                sizeClass="h-full w-full"
                                roundedClass="rounded-xl"
                              />
                              <div
                                aria-hidden="true"
                                className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/65 via-black/10 to-black/25"
                              />

                              <div className="absolute left-2 top-2 flex items-center gap-1">
                                <span className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-black/55 px-2 py-0.5 text-[10px] font-semibold tracking-wide text-zinc-100 backdrop-blur-md">
                                  {isLookback && (
                                    <LookbackIcon className="h-2.5 w-2.5 text-amber-300" />
                                  )}
                                  {cadenceBadge}
                                </span>
                                {isPinned && (
                                  <span
                                    data-testid={`pinned-indicator-${mix.id}`}
                                    aria-label="Pinned cut"
                                    className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-violet-300/35 bg-violet-500/35 text-violet-100 backdrop-blur-md"
                                  >
                                    <Pin className="h-2.5 w-2.5 fill-current" />
                                  </span>
                                )}
                              </div>

                              <button
                                type="button"
                                data-testid={`play-mix-${mix.id}`}
                                aria-label={`Play ${mix.title}`}
                                onClick={() => handlePlayMix(mix, false)}
                                className="absolute bottom-2 right-2 flex h-10 w-10 items-center justify-center rounded-full bg-violet-500 text-white shadow-lg shadow-black/60 transition hover:scale-105 hover:bg-violet-400 active:scale-95"
                              >
                                <Play className="ml-0.5 h-4 w-4 fill-current" />
                              </button>
                            </div>

                            {actionMenu}
                          </div>

                          <div className="relative z-10 mt-2.5 flex flex-1 flex-col justify-between gap-2 px-0.5">
                            <div className="min-w-0">
                              <div className="truncate text-[13px] font-bold leading-tight text-white">
                                {mix.title}
                              </div>
                              <p className="mt-0.5 line-clamp-1 text-[11px] text-zinc-300/80">
                                {mix.subtitle}
                              </p>
                            </div>

                            <div className="flex items-center justify-between gap-1.5 border-t border-white/[0.08] pt-2">
                              <span className="min-w-0 flex-1 truncate text-[10px] font-medium text-zinc-300/85">
                                {mix.vibeTag}
                              </span>
                              <button
                                type="button"
                                data-testid={`expand-mix-${mix.id}`}
                                aria-expanded={false}
                                aria-label={`Preview ${mix.title}`}
                                onClick={() => handleToggleExpand(mix.id)}
                                className="flex h-6 w-7 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/[0.07] text-zinc-300 transition hover:bg-white/[0.16] hover:text-white"
                              >
                                <ChevronDown className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
