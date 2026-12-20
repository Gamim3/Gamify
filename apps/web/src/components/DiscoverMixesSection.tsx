import { useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Flower2,
  Leaf,
  ListPlus,
  Music,
  Play,
  RefreshCw,
  Shuffle,
  Snowflake,
  Sparkles,
  Sun,
} from "lucide-react";
import {
  loadOrGenerateDailyMixes,
  regenerateAllDailyMixes,
  regenerateSingleDailyMix,
  subscribeDailyMixes,
  type DailyMixCardData,
} from "../lib/dailyMixEngine";
import {
  getOrFreezeLookbackMixesForYear,
  subscribeRecapDebugDate,
} from "../lib/seasonalRecap";
import { subscribeAutoQueueFeedback } from "../lib/smartQueueEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Track } from "../types/music";
import { LocalizedText } from "./LocalizedText";
import { LookbackSceneLayer } from "./LookbackSceneLayer";

export function MixCollageArt({
  coverUrls,
  gradient,
  sizeClass = "h-16 w-16",
}: {
  coverUrls: string[];
  gradient: string;
  sizeClass?: string;
}) {
  if (coverUrls.length >= 4) {
    return (
      <div
        className={`grid ${sizeClass} shrink-0 grid-cols-2 grid-rows-2 overflow-hidden rounded-xl border border-white/10 shadow-md`}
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
        className={`${sizeClass} shrink-0 rounded-xl border border-white/10 object-cover shadow-md`}
      />
    );
  }
  return (
    <div
      className={`flex ${sizeClass} shrink-0 items-center justify-center rounded-xl border border-white/10 bg-gradient-to-br ${gradient} text-violet-200 shadow-md`}
    >
      <Music className="h-6 w-6 opacity-80" />
    </div>
  );
}

export function DiscoverMixesSection() {
  const tracks = useEmifyStore((s) => s.tracks);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const createServerPlaylist = useEmifyStore((s) => s.createServerPlaylist);

  const [tick, setTick] = useState(0);
  const [expandedMixId, setExpandedMixId] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);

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

  const mixes = useMemo(() => {
    const daily = loadOrGenerateDailyMixes(tracks);
    const lookbacks = getOrFreezeLookbackMixesForYear(tracks);
    return lookbacks.length > 0 ? [...lookbacks, ...daily] : daily;
  }, [tracks, tick]);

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
    notify("Refreshed all 6 Flow-Powered Daily Cuts", { tone: "success" });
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

      {mixes.length === 0 ? (
        <div className="glass-card rounded-2xl p-6 text-center text-xs text-zinc-400">
          Load tracks from your library to generate Flow-Powered Daily Cuts.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-3">
          {mixes.map((mix) => {
            const expanded = expandedMixId === mix.id;
            const mixTracks = expanded ? resolveMixTracks(mix) : [];
            const isLookback = mix.kind === "lookback";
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
            return (
              <div
                key={mix.id}
                data-testid={`daily-mix-card-${mix.id}`}
                data-lookback-tier={isLookback ? mix.lookbackTier : undefined}
                className={`${
                  isLookback
                    ? "lookback-banner-shell relative border-white/[0.22] shadow-[0_12px_32px_rgba(0,0,0,0.4)]"
                    : "border-white/[0.08]"
                } overflow-hidden rounded-2xl border bg-gradient-to-br ${mix.accentGradient} transition hover:border-violet-400/40`}
              >
                {isLookback && (
                  <>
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
                  </>
                )}
                <div className="relative z-10 flex items-center gap-3.5 p-3.5">
                  <MixCollageArt coverUrls={mix.coverUrls} gradient={mix.accentGradient} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {isLookback && (
                        <LookbackIcon className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                      )}
                      <div className="truncate text-sm font-bold text-white">{mix.title}</div>
                    </div>
                    <p className="mt-0.5 line-clamp-1 text-[11px] text-zinc-300/85">
                      {mix.subtitle}
                    </p>
                    <div className="mt-1.5 inline-flex items-center gap-1 rounded-full border border-white/15 bg-black/25 px-2 py-0.5 text-[10px] font-medium text-zinc-200">
                      {isLookback && (
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-300" />
                      )}
                      {mix.vibeTag}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-col items-center gap-1.5">
                    <button
                      type="button"
                      data-testid={`play-mix-${mix.id}`}
                      aria-label={`Play ${mix.title}`}
                      onClick={() => handlePlayMix(mix, false)}
                      className="flex h-10 w-10 items-center justify-center rounded-full bg-violet-500 text-white shadow-lg shadow-violet-950/50 transition hover:bg-violet-400 active:scale-95"
                    >
                      <Play className="ml-0.5 h-4 w-4 fill-current" />
                    </button>
                    <button
                      type="button"
                      data-testid={`expand-mix-${mix.id}`}
                      aria-expanded={expanded}
                      aria-label={expanded ? `Collapse ${mix.title}` : `Preview ${mix.title}`}
                      onClick={() => setExpandedMixId(expanded ? null : mix.id)}
                      className="flex h-6 w-10 items-center justify-center rounded-full bg-white/[0.07] text-zinc-300 transition hover:bg-white/[0.15] hover:text-white"
                    >
                      {expanded ? (
                        <ChevronUp className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                </div>

                {/* Expandable Tracklist Preview Drawer */}
                {expanded && (
                  <div
                    data-testid={`mix-drawer-${mix.id}`}
                    className="border-t border-white/[0.08] bg-black/35 p-3 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => handlePlayMix(mix, true)}
                        className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.06] px-2.5 py-1 text-[11px] font-semibold text-zinc-200 transition hover:bg-white/[0.12]"
                      >
                        <Shuffle className="h-3 w-3" />
                        Shuffle
                      </button>
                      <button
                        type="button"
                        data-testid={`save-mix-${mix.id}`}
                        disabled={savingId === mix.id}
                        onClick={() => void handleSaveMixPlaylist(mix)}
                        className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.06] px-2.5 py-1 text-[11px] font-semibold text-zinc-200 transition hover:bg-white/[0.12] disabled:opacity-50"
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
                          className="ml-auto inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.05] px-2 py-1 text-[11px] font-medium text-zinc-300 transition hover:text-white"
                        >
                          <RefreshCw className="h-3 w-3" />
                          Regenerate
                        </button>
                      ) : (
                        <span className="ml-auto inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.06] px-2 py-1 text-[10px] font-semibold text-zinc-300">
                          Frozen Snapshot
                        </span>
                      )}
                    </div>

                    <div className="max-h-52 space-y-1 overflow-y-auto pr-1">
                      {mixTracks.map((tr, i) => (
                        <button
                          key={`${tr.id}-${i}`}
                          type="button"
                          onClick={() => playTrack(tr, mixTracks)}
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left transition hover:bg-white/[0.07]"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="w-4 font-mono text-[10px] text-zinc-500">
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
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
