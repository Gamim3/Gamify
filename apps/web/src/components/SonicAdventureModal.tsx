import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  Compass,
  Music2,
  Play,
  Plus,
  Search,
  Shuffle,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { inferCamelotKey } from "../lib/deepMixEngine";
import {
  generateMultiStopSonicAdventure,
  type SonicAdventureResult,
} from "../lib/radioEngine";
import { estimateTrackEnergy } from "../lib/smartQueueEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Track } from "../types/music";

export interface SonicAdventureModalProps {
  open: boolean;
  onClose: () => void;
  initialStartTrack?: Track | null;
}

function slotLabel(index: number, total: number): string {
  if (index === 0) return "Start";
  if (index === total - 1) return "Destination";
  return `Stop ${index}`;
}

function formatTotalDuration(tracks: Track[]): string {
  const totalSec = tracks.reduce(
    (sum, t) => sum + (Number.isFinite(t.durationSecs) && t.durationSecs > 0 ? t.durationSecs : 0),
    0
  );
  const mins = Math.round(totalSec / 60);
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

export function SonicAdventureModal({
  open,
  onClose,
  initialStartTrack,
}: SonicAdventureModalProps) {
  const tracks = useEmifyStore((s) => s.tracks);
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const playTrack = useEmifyStore((s) => s.playTrack);

  const [stops, setStops] = useState<Array<Track | null>>([null, null]);
  const [activeSlot, setActiveSlot] = useState<number | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [tracksPerLeg, setTracksPerLeg] = useState(3);

  // Initialize start slot when opened
  useEffect(() => {
    if (!open) return;
    const seed = initialStartTrack ?? currentTrack;
    const seedInLibrary = seed ? tracks.find((t) => t.id === seed.id) ?? null : null;
    setStops((prev) => {
      if (prev.some(Boolean)) return prev;
      return [seedInLibrary, null];
    });
    setActiveSlot(seedInLibrary ? 1 : 0);
    setSearchQuery("");
  }, [open, initialStartTrack, currentTrack, tracks]);

  // Escape key closes modal
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const selectedIds = useMemo(
    () => new Set(stops.filter((t): t is Track => Boolean(t)).map((t) => t.id)),
    [stops]
  );

  const filteredCandidates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const activeId = activeSlot !== null ? stops[activeSlot]?.id : undefined;
    const pool = tracks.filter((t) => {
      if (selectedIds.has(t.id) && t.id !== activeId) return false;
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        t.artist.toLowerCase().includes(q) ||
        t.album.toLowerCase().includes(q) ||
        (t.genre && t.genre.toLowerCase().includes(q))
      );
    });
    return pool.slice(0, 30);
  }, [tracks, searchQuery, selectedIds, activeSlot, stops]);

  const allSlotsFilled = stops.length >= 2 && stops.every((s): s is Track => Boolean(s));

  const preview: SonicAdventureResult | null = useMemo(() => {
    if (!allSlotsFilled) return null;
    const waypoints = stops as Track[];
    try {
      return generateMultiStopSonicAdventure(waypoints, tracks, {
        tracksPerLeg,
      });
    } catch {
      return null;
    }
  }, [allSlotsFilled, stops, tracks, tracksPerLeg]);

  const bpmStats = useMemo(() => {
    if (!preview || preview.tracks.length === 0) return null;
    const bpms = preview.tracks.map((t) =>
      typeof t.bpm === "number" && Number.isFinite(t.bpm) && t.bpm > 0 ? t.bpm : 115
    );
    const min = Math.min(...bpms);
    const max = Math.max(...bpms);
    return { bpms, min, max };
  }, [preview]);

  const waypointIdSet = useMemo(
    () => new Set(stops.filter((s): s is Track => Boolean(s)).map((s) => s.id)),
    [stops]
  );

  const handleSelectTrack = (track: Track) => {
    if (activeSlot === null) return;
    setStops((prev) => {
      const next = [...prev];
      next[activeSlot] = track;
      const nextEmpty = next.findIndex((s) => s === null);
      setActiveSlot(nextEmpty >= 0 ? nextEmpty : null);
      return next;
    });
    setSearchQuery("");
  };

  const handleAddStop = () => {
    if (stops.length >= 4) return;
    const insertIdx = stops.length - 1;
    setStops((prev) => {
      const next = [...prev];
      next.splice(insertIdx, 0, null);
      return next;
    });
    setActiveSlot(insertIdx);
    setSearchQuery("");
  };

  const handleRemoveStop = (index: number) => {
    if (stops.length <= 2) return;
    setStops((prev) => prev.filter((_, i) => i !== index));
    if (activeSlot === index) {
      setActiveSlot(null);
    } else if (activeSlot !== null && activeSlot > index) {
      setActiveSlot(activeSlot - 1);
    }
  };

  const handleAutoPick = () => {
    if (tracks.length < 2) {
      notify("Need at least 2 tracks in your library to chart an adventure.", {
        tone: "warning",
      });
      return;
    }
    const count = Math.min(stops.length, tracks.length);
    const sorted = [...tracks].sort((a, b) => (a.bpm ?? 115) - (b.bpm ?? 115));
    const picked: Track[] = [];
    const used = new Set<string>();
    for (let i = 0; i < count; i++) {
      const idx =
        count === 1
          ? 0
          : Math.min(sorted.length - 1, Math.round((i / (count - 1)) * (sorted.length - 1)));
      let cand = sorted[idx];
      if (used.has(cand.id)) {
        cand = sorted.find((t) => !used.has(t.id)) ?? cand;
      }
      used.add(cand.id);
      picked.push(cand);
    }
    setStops(picked);
    setActiveSlot(null);
  };

  const handleLaunch = () => {
    if (!preview || preview.tracks.length < 2) return;
    playTrack(preview.tracks[0], preview.tracks);
    notify(
      `Bridge Path launched · ${preview.tracks.length} tracks across ${preview.legs.length} leg${
        preview.legs.length === 1 ? "" : "s"
      }`,
      { tone: "success" }
    );
    onClose();
  };

  if (!open || typeof document === "undefined") return null;

  const modal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Multi-Stop Bridge Path"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[9990] flex items-center justify-center bg-black/75 p-3 backdrop-blur-md"
    >
      <div className="max-h-[90dvh] w-full max-w-2xl overflow-y-auto rounded-3xl border border-white/[0.12] bg-[#0f101a]/98 p-5 shadow-2xl shadow-black/90">
        {/* Header */}
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500/30 to-fuchsia-500/30 text-violet-300">
              <Compass className="h-4.5 w-4.5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white">Multi-Stop Bridge Path</h2>
              <p className="text-xs text-zinc-400">
                Chart 2–4 waypoints · smooth BPM, energy, genre &amp; Camelot transitions
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Bridge Path"
            className="flex h-9 w-9 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Waypoint Slots */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              Waypoints ({stops.length}/4)
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleAutoPick}
                disabled={tracks.length < 2}
                className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-zinc-300 transition hover:border-violet-400/40 hover:bg-violet-500/15 hover:text-white disabled:opacity-40"
              >
                <Shuffle className="h-3 w-3" />
                Auto-Pick
              </button>
              {stops.length < 4 && (
                <button
                  type="button"
                  onClick={handleAddStop}
                  className="inline-flex items-center gap-1 rounded-full border border-violet-400/30 bg-violet-500/15 px-2.5 py-1 text-[11px] font-semibold text-violet-200 transition hover:bg-violet-500/25"
                >
                  <Plus className="h-3 w-3" />
                  Add Stop
                </button>
              )}
            </div>
          </div>

          <div className="space-y-2">
            {stops.map((stop, idx) => {
              const label = slotLabel(idx, stops.length);
              const isActive = activeSlot === idx;
              const isRemovable = stops.length > 2 && idx > 0 && idx < stops.length - 1;
              return (
                <div
                  key={`${label}-${idx}`}
                  className={`flex items-center gap-2.5 rounded-2xl border p-2.5 transition ${
                    isActive
                      ? "border-violet-400/60 bg-violet-500/[0.12]"
                      : "border-white/[0.08] bg-white/[0.03] hover:border-white/15"
                  }`}
                >
                  <span
                    className={`w-20 shrink-0 rounded-full px-2 py-0.5 text-center text-[10px] font-bold uppercase tracking-wider ${
                      idx === 0
                        ? "bg-emerald-500/20 text-emerald-300"
                        : idx === stops.length - 1
                          ? "bg-fuchsia-500/20 text-fuchsia-300"
                          : "bg-sky-500/20 text-sky-300"
                    }`}
                  >
                    {label}
                  </span>

                  <button
                    type="button"
                    onClick={() => {
                      setActiveSlot(isActive ? null : idx);
                      setSearchQuery("");
                    }}
                    className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
                  >
                    {stop ? (
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-semibold text-white">
                          {stop.title}
                        </div>
                        <div className="truncate text-[11px] text-zinc-400">
                          {stop.artist}
                          {stop.genre ? ` · ${stop.genre}` : ""}
                        </div>
                      </div>
                    ) : (
                      <span className="text-xs text-zinc-500">
                        Click to pick {label.toLowerCase()} track…
                      </span>
                    )}

                    {stop && (
                      <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px]">
                        <span className="rounded bg-white/[0.08] px-1.5 py-0.5 text-zinc-200">
                          {stop.bpm ? `${Math.round(stop.bpm)} BPM` : "— BPM"}
                        </span>
                        <span className="rounded bg-violet-500/20 px-1.5 py-0.5 text-violet-200">
                          {inferCamelotKey(stop)}
                        </span>
                      </div>
                    )}
                  </button>

                  {isRemovable && (
                    <button
                      type="button"
                      onClick={() => handleRemoveStop(idx)}
                      aria-label={`Remove ${label}`}
                      className="rounded-lg p-1.5 text-zinc-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Inline Track Picker for Active Slot */}
        {activeSlot !== null && (
          <div className="mt-3 rounded-2xl border border-violet-400/30 bg-black/40 p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-violet-200">
                Choose track for {slotLabel(activeSlot, stops.length)}
              </span>
              <button
                type="button"
                onClick={() => setActiveSlot(null)}
                className="text-[11px] text-zinc-400 hover:text-white"
              >
                Done
              </button>
            </div>
            <div className="relative mb-2">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                type="search"
                autoFocus
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search library by title, artist, album, or genre…"
                aria-label="Search waypoint track"
                className="h-9 w-full rounded-xl border border-white/10 bg-white/[0.05] pl-8 pr-3 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400/60"
              />
            </div>

            <div className="max-h-44 space-y-1 overflow-y-auto pr-1">
              {filteredCandidates.length === 0 ? (
                <p className="py-4 text-center text-xs text-zinc-500">
                  {tracks.length === 0
                    ? "No tracks loaded in your library yet."
                    : "No matching tracks found."}
                </p>
              ) : (
                filteredCandidates.map((track) => (
                  <button
                    key={track.id}
                    type="button"
                    onClick={() => handleSelectTrack(track)}
                    className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition hover:bg-white/[0.08]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Music2 className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-zinc-100">
                          {track.title}
                        </div>
                        <div className="truncate text-[10px] text-zinc-400">
                          {track.artist}
                          {track.genre ? ` · ${track.genre}` : ""}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] text-zinc-400">
                      <span>{track.bpm ? `${Math.round(track.bpm)} BPM` : "—"}</span>
                      <span className="rounded bg-white/[0.06] px-1 py-0.5 text-violet-300">
                        {inferCamelotKey(track)}
                      </span>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {/* Tracks per leg slider */}
        <div className="mt-4 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3">
          <div className="mb-1.5 flex items-center justify-between">
            <label
              htmlFor="sonic-adventure-tracks-per-leg"
              className="text-xs font-medium text-zinc-200"
            >
              Bridge tracks per leg
            </label>
            <span className="rounded-full bg-violet-500/20 px-2 py-0.5 font-mono text-[11px] font-semibold text-violet-200">
              {tracksPerLeg} / leg
            </span>
          </div>
          <input
            id="sonic-adventure-tracks-per-leg"
            type="range"
            min={1}
            max={8}
            step={1}
            value={tracksPerLeg}
            onChange={(e) => setTracksPerLeg(Number(e.target.value))}
            className="h-1.5 w-full cursor-pointer accent-violet-500"
          />
          <div className="mt-1 flex justify-between text-[10px] text-zinc-500">
            <span>Quick hop (1)</span>
            <span>Balanced (3–4)</span>
            <span>Epic journey (8)</span>
          </div>
        </div>

        {/* Live BPM & Leg Preview */}
        {preview && bpmStats && (
          <div className="mt-4 space-y-3 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
                <Sparkles className="h-3.5 w-3.5 text-fuchsia-400" />
                Live Journey Preview
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-400">
                <span>{preview.tracks.length} tracks</span>
                <span>·</span>
                <span>{formatTotalDuration(preview.tracks)}</span>
                <span>·</span>
                <span className="font-mono text-violet-300">
                  {Math.round(bpmStats.min)}–{Math.round(bpmStats.max)} BPM
                </span>
              </div>
            </div>

            {/* BPM Progression Sparkline Bars */}
            <div
              className="flex h-12 items-end gap-1 rounded-xl bg-black/30 px-2.5 py-2"
              aria-label="BPM progression preview"
            >
              {preview.tracks.map((track, i) => {
                const bpm = bpmStats.bpms[i];
                const span = Math.max(10, bpmStats.max - bpmStats.min);
                const pct = Math.max(20, Math.min(100, ((bpm - bpmStats.min) / span) * 75 + 25));
                const isWaypoint = waypointIdSet.has(track.id);
                return (
                  <div
                    key={track.id}
                    title={`${track.title} — ${Math.round(bpm)} BPM (${inferCamelotKey(track)})`}
                    className={`flex-1 rounded-t-sm transition-all ${
                      isWaypoint
                        ? "bg-gradient-to-t from-violet-500 to-fuchsia-400"
                        : "bg-sky-400/55"
                    }`}
                    style={{ height: `${pct}%` }}
                  />
                );
              })}
            </div>

            {/* Per-Leg Breakdown */}
            <div className="max-h-48 space-y-2.5 overflow-y-auto pr-1">
              {preview.legs.map((leg) => (
                <div
                  key={leg.index}
                  className="rounded-xl border border-white/[0.06] bg-black/25 p-2.5"
                >
                  <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px]">
                    <span className="truncate font-semibold text-zinc-200">
                      Leg {leg.index + 1}: {leg.from.title} → {leg.to.title}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-zinc-400">
                      {Math.round(leg.startBpm)} → {Math.round(leg.endBpm)} BPM · {leg.startKey} →{" "}
                      {leg.endKey}
                    </span>
                  </div>
                  <div className="space-y-1">
                    {leg.tracks.map((t, tIdx) => {
                      const isEndpoint = tIdx === 0 || tIdx === leg.tracks.length - 1;
                      return (
                        <div
                          key={`${leg.index}-${t.id}`}
                          className="flex items-center justify-between gap-2 text-[11px]"
                        >
                          <span
                            className={`truncate ${
                              isEndpoint ? "font-semibold text-violet-200" : "text-zinc-400"
                            }`}
                          >
                            {isEndpoint ? "◆ " : "· "}
                            {t.title}{" "}
                            <span className="text-zinc-500">— {t.artist}</span>
                          </span>
                          <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                            {t.bpm ? `${Math.round(t.bpm)}` : "—"} BPM · E{estimateTrackEnergy(t)} ·{" "}
                            {inferCamelotKey(t)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Footer Actions */}
        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="h-9 rounded-full border border-white/10 bg-white/[0.04] px-4 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.08]"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!preview || preview.tracks.length < 2}
            onClick={handleLaunch}
            className="inline-flex h-9 items-center gap-1.5 rounded-full bg-gradient-to-r from-violet-500 to-fuchsia-500 px-5 text-xs font-semibold text-white shadow-lg shadow-violet-500/25 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            Launch Adventure
          </button>
        </div>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
