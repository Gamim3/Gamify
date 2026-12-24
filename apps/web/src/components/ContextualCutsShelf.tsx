import { useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ListPlus,
  Play,
  Shuffle,
  Sparkles,
  X,
} from "lucide-react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import type { DailyMixCardData } from "../lib/dailyMixEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Track } from "../types/music";
import { anchorDailyCutFlow, MixCollageArt } from "./DiscoverMixesSection";
import { LocalizedText } from "./LocalizedText";

const INITIAL_VISIBLE_TRACKS = 25;

export interface ContextualCutsShelfProps {
  cuts: DailyMixCardData[];
  title?: string;
  subtitle?: string;
  allTracks?: Track[];
}

/**
 * Reusable 1-row Flow Cuts banner shelf for Artist & Album pages.
 * - Narrow / Mobile panes (< @2xl): horizontally swipeable banner cards (snap-x)
 *   with next-card peek and optional ‹ › arrows matching Top Songs above it.
 * - Wide panes (@2xl+): clean 1-row 3-column horizontal banner grid.
 * - Expanding any banner opens a full-width tracklist preview drawer directly below.
 */
export function ContextualCutsShelf({
  cuts,
  title = "Flow Cuts",
  subtitle,
  allTracks,
}: ContextualCutsShelfProps) {
  const storeTracks = useEmifyStore((s) => s.tracks);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const createServerPlaylist = useEmifyStore((s) => s.createServerPlaylist);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showAllById, setShowAllById] = useState<Record<string, boolean>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);

  const sourceTracks = allTracks ?? storeTracks;
  const tracksById = useMemo(
    () => new Map(sourceTracks.map((t) => [t.id, t])),
    [sourceTracks]
  );

  if (IS_GAMIFY_LITE || cuts.length === 0) {
    return null;
  }

  const visibleCuts = cuts.slice(0, 3);
  const expandedCut = visibleCuts.find((c) => c.id === expandedId) ?? null;

  const resolveCutTracks = (cut: DailyMixCardData): Track[] =>
    cut.trackIds
      .map((id) => tracksById.get(id))
      .filter((t): t is Track => Boolean(t));

  const expandedTracks = expandedCut ? resolveCutTracks(expandedCut) : [];
  const showAllExpanded = expandedCut ? Boolean(showAllById[expandedCut.id]) : false;
  const renderedExpandedTracks = showAllExpanded
    ? expandedTracks
    : expandedTracks.slice(0, INITIAL_VISIBLE_TRACKS);

  const scrollByCard = (dir: -1 | 1) => {
    const el = scrollerRef.current;
    if (!el) return;
    const step = Math.max(260, Math.round(el.clientWidth * 0.86));
    el.scrollBy({ left: dir * step, behavior: "smooth" });
  };

  const handlePlayCut = (cut: DailyMixCardData, shuffle = false) => {
    const list = resolveCutTracks(cut);
    if (list.length === 0) {
      notify("No playable tracks in this cut yet.", { tone: "warning" });
      return;
    }
    const queue = shuffle
      ? [...list].sort(() => Math.random() - 0.5)
      : list;
    playTrack(queue[0], queue);
    anchorDailyCutFlow(cut, queue);
    notify(`${shuffle ? "Shuffling" : "Playing"} ${cut.title} (${queue.length} tracks)`, {
      tone: "success",
    });
  };

  const handleSavePlaylist = async (cut: DailyMixCardData) => {
    if (savingId || cut.trackIds.length === 0) return;
    setSavingId(cut.id);
    try {
      const created = await createServerPlaylist(
        `${cut.title} (${cut.generatedDate})`,
        cut.trackIds
      );
      if (created) {
        notify(`Saved "${cut.title}" as a playlist`, { tone: "success" });
      } else {
        notify("Could not save cut playlist.", { tone: "warning" });
      }
    } finally {
      setSavingId(null);
    }
  };

  return (
    <section data-testid="contextual-cuts-shelf" className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-violet-400" />
          <div>
            <h2 className="text-base font-bold tracking-tight text-zinc-100">
              {title}
            </h2>
            {subtitle && (
              <p className="text-[11px] text-zinc-400">{subtitle}</p>
            )}
          </div>
        </div>
        {visibleCuts.length > 1 && (
          <div className="flex items-center gap-1 @2xl:hidden">
            <button
              type="button"
              aria-label="Previous flow cut"
              onClick={() => scrollByCard(-1)}
              className="flex h-7 w-7 items-center justify-center rounded-full border border-white/10 bg-white/[0.04] text-zinc-300 transition hover:bg-white/[0.12] hover:text-white"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              aria-label="Next flow cut"
              onClick={() => scrollByCard(1)}
              className="flex h-7 w-7 items-center justify-center rounded-full border border-white/10 bg-white/[0.04] text-zinc-300 transition hover:bg-white/[0.12] hover:text-white"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>

      <div className="@container space-y-3">
        {/* Horizontal swipeable banners on narrow panes; 1-row 3-column banner grid on wide panes */}
        <div
          ref={scrollerRef}
          data-testid="contextual-cuts-grid"
          className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden @xl:grid @xl:grid-cols-2 @xl:overflow-visible @xl:pb-0 @4xl:grid-cols-3"
        >
          {visibleCuts.map((cut) => {
            const expanded = expandedId === cut.id;
            const widthClass =
              visibleCuts.length === 1
                ? "w-full"
                : "w-[85%] min-w-[270px] max-w-[360px] @xl:w-auto @xl:min-w-0 @xl:max-w-none";

            return (
              <div
                key={cut.id}
                data-testid={`contextual-cut-card-${cut.id}`}
                className={`flex ${widthClass} shrink-0 snap-start flex-col overflow-hidden rounded-2xl border bg-gradient-to-br transition ${cut.accentGradient} ${
                  expanded
                    ? "border-violet-400/60 ring-1 ring-violet-400/35 shadow-[0_10px_24px_rgba(124,58,237,0.22)]"
                    : "border-white/[0.08] hover:border-violet-400/40"
                }`}
              >
                <div className="relative z-10 flex flex-1 items-center gap-3 p-3.5">
                  <MixCollageArt
                    coverUrls={cut.coverUrls}
                    gradient={cut.accentGradient}
                  />
                  <div className="min-w-0 flex-1 overflow-hidden">
                    {cut.contextBadge && (
                      <span
                        data-testid={`contextual-cut-badge-${cut.id}`}
                        className="mb-1 inline-flex max-w-full items-center truncate whitespace-nowrap rounded-full border border-violet-300/30 bg-violet-500/20 px-2 py-0.5 text-[10px] font-semibold tracking-wide text-violet-100"
                      >
                        {cut.contextBadge}
                      </span>
                    )}
                    <div className="truncate text-sm font-bold text-white">
                      {cut.title}
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-zinc-300/85">
                      {cut.subtitle}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-center gap-1.5">
                    <button
                      type="button"
                      data-testid={`play-contextual-cut-${cut.id}`}
                      aria-label={`Play ${cut.title}`}
                      onClick={() => handlePlayCut(cut, false)}
                      className="flex h-10 w-10 items-center justify-center rounded-full bg-violet-500 text-white shadow-lg shadow-violet-950/50 transition hover:bg-violet-400 active:scale-95"
                    >
                      <Play className="ml-0.5 h-4 w-4 fill-current" />
                    </button>
                    <button
                      type="button"
                      data-testid={`expand-contextual-cut-${cut.id}`}
                      aria-expanded={expanded}
                      aria-label={expanded ? `Collapse ${cut.title}` : `Preview ${cut.title}`}
                      onClick={() => setExpandedId(expanded ? null : cut.id)}
                      className={`flex h-6 w-10 items-center justify-center rounded-full transition ${
                        expanded
                          ? "bg-violet-500/30 text-violet-100"
                          : "bg-white/[0.07] text-zinc-300 hover:bg-white/[0.15] hover:text-white"
                      }`}
                    >
                      {expanded ? (
                        <ChevronUp className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                </div>

                <div className="relative z-10 flex items-center gap-1.5 border-t border-white/[0.08] bg-black/25 px-3.5 py-1.5 backdrop-blur-sm">
                  <span className="min-w-0 flex-1 truncate whitespace-nowrap text-[11px] font-medium text-zinc-200/90">
                    {cut.vibeTag}
                  </span>
                </div>
              </div>
            );
          })}
        </div>

        {/* Full-Width Expanded Tracklist Drawer beneath the banner carousel */}
        {expandedCut && (
          <div
            data-testid={`contextual-cut-drawer-${expandedCut.id}`}
            className={`cut-drawer-unfold space-y-3 rounded-2xl border border-violet-400/30 bg-gradient-to-br ${expandedCut.accentGradient} p-4 shadow-xl shadow-black/45`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2.5">
                <MixCollageArt
                  coverUrls={expandedCut.coverUrls}
                  gradient={expandedCut.accentGradient}
                  sizeClass="h-10 w-10"
                />
                <div className="min-w-0">
                  <div className="truncate text-sm font-bold text-white">
                    {expandedCut.title}
                  </div>
                  <div className="truncate text-[11px] text-zinc-300/85">
                    {expandedCut.vibeTag}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handlePlayCut(expandedCut, true)}
                  className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-black/25 px-2.5 py-1 text-[11px] font-semibold text-zinc-200 transition hover:bg-white/[0.12]"
                >
                  <Shuffle className="h-3 w-3" />
                  Shuffle
                </button>
                <button
                  type="button"
                  disabled={savingId === expandedCut.id}
                  onClick={() => void handleSavePlaylist(expandedCut)}
                  className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-black/25 px-2.5 py-1 text-[11px] font-semibold text-zinc-200 transition hover:bg-white/[0.12] disabled:opacity-50"
                >
                  <ListPlus className="h-3 w-3" />
                  {savingId === expandedCut.id ? "Saving…" : "Save Playlist"}
                </button>
                <button
                  type="button"
                  aria-label={`Close ${expandedCut.title} preview`}
                  onClick={() => setExpandedId(null)}
                  className="flex h-7 w-7 items-center justify-center rounded-lg border border-white/10 bg-black/25 text-zinc-300 transition hover:bg-white/[0.14] hover:text-white"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div className="max-h-60 overflow-y-auto rounded-xl border border-white/[0.07] bg-black/30 p-2">
              <div className="grid grid-cols-1 gap-1 @[760px]:grid-cols-2">
                {renderedExpandedTracks.map((tr, i) => (
                  <button
                    key={`${tr.id}-${i}`}
                    type="button"
                    onClick={() => {
                      playTrack(tr, expandedTracks);
                      anchorDailyCutFlow(expandedCut, expandedTracks);
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-white/[0.07]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="w-5 shrink-0 font-mono text-[10px] text-zinc-500">
                        {i + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-zinc-100">
                          <LocalizedText kind="track" text={tr.title} artist={tr.artist} />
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
                ))}
              </div>
            </div>

            {expandedTracks.length > INITIAL_VISIBLE_TRACKS && (
              <button
                type="button"
                data-testid={`toggle-show-all-contextual-tracks-${expandedCut.id}`}
                onClick={() =>
                  setShowAllById((prev) => ({
                    ...prev,
                    [expandedCut.id]: !prev[expandedCut.id],
                  }))
                }
                className="w-full rounded-xl border border-white/[0.08] bg-black/25 py-1.5 text-center text-[11px] font-semibold text-violet-200 transition hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white"
              >
                {showAllExpanded
                  ? `Show first ${INITIAL_VISIBLE_TRACKS} tracks`
                  : `Show all ${expandedTracks.length} tracks`}
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
