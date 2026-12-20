import { useCallback, useEffect, useState } from "react";
import {
  ChevronUp,
  FastForward,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  SkipForward,
  Trash2,
} from "lucide-react";
import {
  addJamidromeLibraryTrack,
  addJamidromeTrack,
  getJamidromeQueue,
  jamidromeAdvance,
  jamidromeCoverUrl,
  jamidromePause,
  jamidromeRemove,
  jamidromeResume,
  requeueJamidromeHistory,
  searchJamidrome,
  upvoteJamidromeItem,
  voteSkipJamidromeItem,
  type JamidromeQueueResponse,
  type JamidromeSearchItem,
} from "../lib/jamidromeClient";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";

export function JamidromePanel() {
  const jamidromeConfig = useEmifyStore((s) => s.jamidromeConfig);
  const username = useEmifyStore((s) => s.serverConfig.username);
  const currentTrack = useEmifyStore((s) => s.currentTrack);

  const [state, setState] = useState<JamidromeQueueResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<JamidromeSearchItem[]>([]);

  const enabled = jamidromeConfig.enabled && Boolean(jamidromeConfig.url.trim());

  const refresh = useCallback(async () => {
    if (!enabled) return;
    try {
      const data = await getJamidromeQueue(jamidromeConfig);
      setState(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to reach Jamidrome");
    }
  }, [enabled, jamidromeConfig]);

  useEffect(() => {
    if (!enabled) return;
    setLoading(true);
    void refresh().finally(() => setLoading(false));
    const timer = window.setInterval(() => {
      void refresh();
    }, 4000);
    return () => window.clearInterval(timer);
  }, [enabled, refresh]);

  if (!enabled) return null;

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (!q) {
      setResults([]);
      return;
    }
    setSearching(true);
    try {
      const items = await searchJamidrome(jamidromeConfig, q);
      setResults(items);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Jamidrome search failed");
    } finally {
      setSearching(false);
    }
  };

  const nowPlaying = state?.now_playing ?? null;
  const queue = state?.queue ?? [];
  const history = state?.history ?? [];

  return (
    <section className="glass-panel relative overflow-hidden rounded-3xl border border-white/[0.08] p-4 sm:p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="h-2 w-2 rounded-full bg-emerald-400" />
          <h2 className="text-sm font-bold text-white">Jamidrome Room</h2>
          <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] font-medium text-zinc-400">
            External
          </span>
          {typeof state?.guest_count === "number" && (
            <span className="text-[11px] text-zinc-400">
              {state.guest_count} listening
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {currentTrack && currentTrack.source !== "local_private" && (
            <button
              type="button"
              onClick={async () => {
                try {
                  await addJamidromeLibraryTrack(
                    jamidromeConfig,
                    currentTrack.id,
                    username || undefined
                  );
                  notify(`Queued "${currentTrack.title}" to Jamidrome`);
                  void refresh();
                } catch (err) {
                  setError(err instanceof Error ? err.message : "Failed to queue track");
                }
              }}
              className="inline-flex min-h-[34px] items-center gap-1 rounded-full border border-white/10 bg-white/[0.06] px-3 py-1 text-[11px] font-semibold text-zinc-200 transition hover:bg-white/[0.12]"
            >
              <Plus className="h-3 w-3 text-violet-300" />
              Queue Current Track
            </button>
          )}
          <button
            type="button"
            onClick={() => void refresh()}
            aria-label="Refresh Jamidrome"
            className="flex h-8 w-8 items-center justify-center rounded-full border border-white/10 bg-white/[0.05] text-zinc-300 transition hover:bg-white/[0.12] hover:text-white"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-3 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Now Playing */}
      {nowPlaying ? (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {jamidromeCoverUrl(jamidromeConfig, nowPlaying) && (
              <img
                src={jamidromeCoverUrl(jamidromeConfig, nowPlaying)}
                alt={nowPlaying.title}
                className="h-12 w-12 shrink-0 rounded-xl object-cover ring-1 ring-white/15"
              />
            )}
            <div className="min-w-0">
              <div className="truncate text-sm font-bold text-white">{nowPlaying.title}</div>
              <div className="truncate text-xs text-zinc-400">
                {nowPlaying.artist || "Unknown Artist"}
                {nowPlaying.requested_by ? ` · req by ${nowPlaying.requested_by}` : ""}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={async () => {
                try {
                  await voteSkipJamidromeItem(jamidromeConfig, nowPlaying.id);
                  void refresh();
                } catch (err) {
                  setError(err instanceof Error ? err.message : "Vote skip failed");
                }
              }}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition ${
                nowPlaying.voted_skip
                  ? "border-amber-400/50 bg-amber-500/20 text-amber-200"
                  : "border-white/10 bg-white/[0.06] text-zinc-200 hover:bg-white/[0.12]"
              }`}
            >
              <FastForward className="h-3.5 w-3.5" />
              Vote Skip
              {typeof nowPlaying.skip_votes === "number" &&
                typeof nowPlaying.skip_votes_needed === "number" && (
                  <span className="tabular-nums opacity-80">
                    ({nowPlaying.skip_votes}/{nowPlaying.skip_votes_needed})
                  </span>
                )}
            </button>

            {state?.is_host && (
              <>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      if (state.paused) await jamidromeResume(jamidromeConfig);
                      else await jamidromePause(jamidromeConfig);
                      void refresh();
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Playback control failed");
                    }
                  }}
                  aria-label={state.paused ? "Resume Jamidrome" : "Pause Jamidrome"}
                  className="flex h-9 w-9 items-center justify-center rounded-full bg-white text-black transition hover:scale-105"
                >
                  {state.paused ? (
                    <Play className="ml-0.5 h-4 w-4 fill-current" />
                  ) : (
                    <Pause className="h-4 w-4 fill-current" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await jamidromeAdvance(jamidromeConfig);
                      void refresh();
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Skip failed");
                    }
                  }}
                  aria-label="Skip Jamidrome track"
                  className="flex h-9 w-9 items-center justify-center rounded-full border border-white/10 bg-white/[0.06] text-zinc-200 transition hover:bg-white/[0.14]"
                >
                  <SkipForward className="h-4 w-4" />
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="mb-4 rounded-2xl border border-white/[0.06] bg-white/[0.02] px-4 py-3 text-xs text-zinc-400">
          Nothing playing on Jamidrome right now. Search below to request a song!
        </div>
      )}

      {/* Search & Request */}
      <form onSubmit={handleSearch} className="mb-3 flex items-center gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search Jamidrome (YouTube Music / YouTube)…"
            className="min-h-[40px] w-full rounded-xl border border-white/10 bg-white/[0.05] pl-9 pr-3 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400/70"
          />
        </div>
        <button
          type="submit"
          disabled={searching}
          className="min-h-[40px] shrink-0 rounded-xl bg-violet-600 px-3.5 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:opacity-50"
        >
          {searching ? "Searching…" : "Search"}
        </button>
      </form>

      {results.length > 0 && (
        <div className="mb-4 max-h-56 space-y-1 overflow-y-auto rounded-2xl border border-white/[0.07] bg-black/25 p-2">
          {results.map((r) => (
            <div
              key={r.video_id}
              className="flex items-center justify-between gap-2 rounded-xl px-2 py-1.5 hover:bg-white/[0.06]"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                {r.thumbnail && (
                  <img
                    src={r.thumbnail}
                    alt={r.title}
                    loading="lazy"
                    className="h-8 w-8 shrink-0 rounded-lg object-cover"
                  />
                )}
                <div className="min-w-0">
                  <div className="truncate text-xs font-semibold text-white">{r.title}</div>
                  <div className="truncate text-[11px] text-zinc-400">
                    {r.artist || "YouTube"}
                    {r.album ? ` · ${r.album}` : ""}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await addJamidromeTrack(jamidromeConfig, r, username || undefined);
                    notify(`Requested "${r.title}" on Jamidrome`);
                    setResults([]);
                    setQuery("");
                    void refresh();
                  } catch (err) {
                    setError(err instanceof Error ? err.message : "Failed to add track");
                  }
                }}
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full bg-violet-600/80 px-2.5 text-[11px] font-semibold text-white transition hover:bg-violet-500"
              >
                <Plus className="h-3 w-3" />
                Add
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Up Next Queue */}
      {queue.length > 0 && (
        <div className="space-y-1">
          <div className="px-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Up Next ({queue.length})
          </div>
          {queue.map((item) => (
            <div
              key={item.id}
              className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.05] bg-white/[0.02] px-2.5 py-2"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-medium text-white">{item.title}</div>
                <div className="truncate text-[11px] text-zinc-400">
                  {item.artist || "Unknown"}
                  {item.status && item.status !== "ready" ? ` · ${item.status}` : ""}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await upvoteJamidromeItem(jamidromeConfig, item.id);
                      void refresh();
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Upvote failed");
                    }
                  }}
                  className={`inline-flex h-7 items-center gap-1 rounded-full border px-2 text-[11px] font-semibold transition ${
                    item.upvoted
                      ? "border-violet-400/50 bg-violet-500/20 text-violet-200"
                      : "border-white/10 bg-white/[0.04] text-zinc-300 hover:bg-white/[0.1]"
                  }`}
                >
                  <ChevronUp className="h-3 w-3" />
                  <span className="tabular-nums">{item.votes ?? 0}</span>
                </button>
                {state?.is_host && (
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await jamidromeRemove(jamidromeConfig, item.id);
                        void refresh();
                      } catch (err) {
                        setError(err instanceof Error ? err.message : "Remove failed");
                      }
                    }}
                    aria-label={`Remove ${item.title}`}
                    className="flex h-7 w-7 items-center justify-center rounded-full text-zinc-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Recently Played */}
      {history.length > 0 && (
        <div className="mt-3 space-y-1 border-t border-white/[0.06] pt-2.5">
          <div className="px-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Recently Played
          </div>
          {history.slice(0, 5).map((item) => (
            <div
              key={item.id}
              className="flex items-center justify-between gap-2 rounded-xl px-2 py-1 text-xs text-zinc-400"
            >
              <span className="min-w-0 flex-1 truncate">
                {item.title} — {item.artist || "Unknown"}
              </span>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await requeueJamidromeHistory(jamidromeConfig, item.id);
                    notify(`Re-queued "${item.title}"`);
                    void refresh();
                  } catch (err) {
                    setError(err instanceof Error ? err.message : "Requeue failed");
                  }
                }}
                aria-label={`Requeue ${item.title}`}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/10 hover:text-white"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
