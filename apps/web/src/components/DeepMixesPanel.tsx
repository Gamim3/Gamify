import { useMemo, useState } from "react";
import { ArrowRight, Loader2, Play, Route, Save, Sliders, Sparkles } from "lucide-react";
import {
  buildTransitionPath,
  generateMoodDeepMix,
  type DeepMixItem,
} from "../lib/deepMixEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";

export function DeepMixesPanel() {
  const tracks = useEmifyStore((s) => s.tracks);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const setTransitionMode = useEmifyStore((s) => s.setTransitionMode);
  const createServerPlaylist = useEmifyStore((s) => s.createServerPlaylist);

  const [mode, setMode] = useState<"mood" | "path">("mood");
  const [energy, setEnergy] = useState(72);
  const [valence, setValence] = useState(64);
  const [danceability, setDanceability] = useState(70);
  const [acousticness, setAcousticness] = useState(25);
  const [mixCount, setMixCount] = useState(18);
  const [harmonicOrder, setHarmonicOrder] = useState(true);

  const [startQuery, setStartQuery] = useState("");
  const [endQuery, setEndQuery] = useState("");
  const [startTrackId, setStartTrackId] = useState(tracks[0]?.id ?? "");
  const [endTrackId, setEndTrackId] = useState(tracks[Math.min(5, Math.max(0, tracks.length - 1))]?.id ?? "");
  const [pathSteps, setPathSteps] = useState(8);
  const [pathResult, setPathResult] = useState<DeepMixItem[]>([]);
  const [pathSource, setPathSource] = useState<"audiomuse" | "local" | null>(null);
  const [buildingPath, setBuildingPath] = useState(false);
  const [savingPlaylist, setSavingPlaylist] = useState(false);

  const moodItems = useMemo(
    () =>
      generateMoodDeepMix(tracks, {
        energy,
        valence,
        danceability,
        acousticness,
        count: mixCount,
        harmonicOrder,
      }),
    [tracks, energy, valence, danceability, acousticness, mixCount, harmonicOrder]
  );

  const startCandidates = useMemo(() => {
    const q = startQuery.trim().toLowerCase();
    if (!q) return tracks.slice(0, 40);
    return tracks
      .filter((t) => `${t.title} ${t.artist}`.toLowerCase().includes(q))
      .slice(0, 40);
  }, [tracks, startQuery]);

  const endCandidates = useMemo(() => {
    const q = endQuery.trim().toLowerCase();
    if (!q) return tracks.slice(0, 40);
    return tracks
      .filter((t) => `${t.title} ${t.artist}`.toLowerCase().includes(q))
      .slice(0, 40);
  }, [tracks, endQuery]);

  const activeItems = mode === "mood" ? moodItems : pathResult;

  const handleBuildPath = async () => {
    const start = tracks.find((t) => t.id === startTrackId) ?? tracks[0];
    const end = tracks.find((t) => t.id === endTrackId) ?? tracks[tracks.length - 1];
    if (!start || !end) return;
    setBuildingPath(true);
    try {
      const res = await buildTransitionPath(
        start,
        end,
        pathSteps,
        tracks,
        serverConfig,
        companionConnected
      );
      setPathResult(res.items);
      setPathSource(res.source);
    } finally {
      setBuildingPath(false);
    }
  };

  const handlePlayMix = () => {
    if (activeItems.length === 0) return;
    setTransitionMode("auto_mix");
    const list = activeItems.map((i) => i.track);
    playTrack(list[0], list, 0);
    notify(`Playing Deep Mix (${list.length} tracks · AutoMix enabled)`, { tone: "success" });
  };

  const handleSavePlaylist = async () => {
    if (activeItems.length === 0 || savingPlaylist) return;
    setSavingPlaylist(true);
    try {
      const name =
        mode === "mood"
          ? `Deep Mix · E${energy} V${valence}`
          : `Transition Path · ${activeItems[0].track.title} → ${activeItems[activeItems.length - 1].track.title}`;
      await createServerPlaylist(
        name.slice(0, 80),
        activeItems.map((i) => i.track.id)
      );
      notify(`Saved "${name}" to Navidrome`, { tone: "success" });
    } catch {
      notify("Could not save Deep Mix playlist", { tone: "warning" });
    } finally {
      setSavingPlaylist(false);
    }
  };

  const compatBadge = (compat?: string) => {
    if (compat === "exact") return "bg-emerald-500/20 text-emerald-300";
    if (compat === "adjacent") return "bg-violet-500/20 text-violet-200";
    if (compat === "relative") return "bg-sky-500/20 text-sky-300";
    return "bg-white/[0.06] text-zinc-400";
  };

  return (
    <section className="glass-card space-y-4 rounded-2xl border border-violet-500/20 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-violet-500/20 text-violet-300">
            <Sparkles className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-white">AudioMuse-AI Deep Mixes</h2>
            <p className="text-[11px] text-zinc-400">
              Mood sliders, transition-path journeys &amp; BPM / Camelot harmonic AutoMix ordering
            </p>
          </div>
        </div>

        <div className="flex rounded-xl border border-white/10 bg-white/[0.04] p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setMode("mood")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold transition ${
              mode === "mood" ? "bg-violet-600 text-white" : "text-zinc-400 hover:text-white"
            }`}
          >
            <Sliders className="h-3.5 w-3.5" /> Mood Sliders
          </button>
          <button
            type="button"
            onClick={() => setMode("path")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold transition ${
              mode === "path" ? "bg-violet-600 text-white" : "text-zinc-400 hover:text-white"
            }`}
          >
            <Route className="h-3.5 w-3.5" /> Transition Path
          </button>
        </div>
      </div>

      {mode === "mood" ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {[
            { label: "Energy", value: energy, set: setEnergy, accent: "accent-violet-500" },
            { label: "Valence (Happy)", value: valence, set: setValence, accent: "accent-emerald-500" },
            { label: "Danceability", value: danceability, set: setDanceability, accent: "accent-fuchsia-500" },
            { label: "Acousticness", value: acousticness, set: setAcousticness, accent: "accent-sky-500" },
          ].map((s) => (
            <div key={s.label} className="rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2">
              <div className="mb-1 flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-200">{s.label}</span>
                <span className="font-mono text-[11px] tabular-nums text-violet-300">{s.value}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={s.value}
                onChange={(e) => s.set(Number(e.target.value))}
                className={`w-full ${s.accent}`}
              />
            </div>
          ))}
          <div className="flex flex-wrap items-center justify-between gap-3 sm:col-span-2">
            <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
              <input
                type="checkbox"
                checked={harmonicOrder}
                onChange={(e) => setHarmonicOrder(e.target.checked)}
                className="h-4 w-4 rounded accent-violet-500"
              />
              <span>BPM &amp; Camelot Harmonic Key AutoMix ordering</span>
            </label>
            <div className="flex items-center gap-2 text-xs text-zinc-400">
              <span>Tracks:</span>
              <input
                type="number"
                min={5}
                max={50}
                value={mixCount}
                onChange={(e) => setMixCount(Math.max(5, Math.min(50, Number(e.target.value) || 18)))}
                className="w-16 rounded-lg border border-white/10 bg-[#141522] px-2 py-1 text-center text-xs text-white"
              />
            </div>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
          <div className="space-y-1.5 sm:col-span-5">
            <label className="block text-[11px] font-medium text-zinc-400">Start Track</label>
            <input
              type="text"
              value={startQuery}
              onChange={(e) => setStartQuery(e.target.value)}
              placeholder="Filter start track…"
              className="w-full rounded-lg border border-white/10 bg-[#141522] px-2.5 py-1.5 text-xs text-white"
            />
            <select
              value={startTrackId}
              onChange={(e) => setStartTrackId(e.target.value)}
              className="w-full rounded-lg border border-white/10 bg-[#141522] px-2.5 py-1.5 text-xs text-zinc-100"
            >
              {startCandidates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title} — {t.artist}
                </option>
              ))}
            </select>
          </div>
          <div className="flex items-center justify-center sm:col-span-1">
            <ArrowRight className="h-4 w-4 text-violet-400" />
          </div>
          <div className="space-y-1.5 sm:col-span-5">
            <label className="block text-[11px] font-medium text-zinc-400">End Track</label>
            <input
              type="text"
              value={endQuery}
              onChange={(e) => setEndQuery(e.target.value)}
              placeholder="Filter end track…"
              className="w-full rounded-lg border border-white/10 bg-[#141522] px-2.5 py-1.5 text-xs text-white"
            />
            <select
              value={endTrackId}
              onChange={(e) => setEndTrackId(e.target.value)}
              className="w-full rounded-lg border border-white/10 bg-[#141522] px-2.5 py-1.5 text-xs text-zinc-100"
            >
              {endCandidates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title} — {t.artist}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 sm:col-span-12">
            <div className="flex items-center gap-2 text-xs text-zinc-400">
              <span>Journey length:</span>
              <input
                type="range"
                min={4}
                max={20}
                value={pathSteps}
                onChange={(e) => setPathSteps(Number(e.target.value))}
                className="w-28 accent-violet-500"
              />
              <span className="font-mono text-violet-300">{pathSteps} tracks</span>
              {pathSource && (
                <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] text-zinc-300">
                  {pathSource === "audiomuse" ? "AudioMuse-AI" : "Local Harmonic Engine"}
                </span>
              )}
            </div>
            <button
              type="button"
              disabled={buildingPath || tracks.length < 2}
              onClick={() => void handleBuildPath()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-40"
            >
              {buildingPath ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Route className="h-3.5 w-3.5" />}
              Generate Transition Path
            </button>
          </div>
        </div>
      )}

      {/* Generated Mix Preview */}
      {activeItems.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Mix Preview ({activeItems.length} tracks)
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={savingPlaylist}
                onClick={() => void handleSavePlaylist()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.05] px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-white/10 disabled:opacity-40"
              >
                <Save className="h-3.5 w-3.5" /> Save Playlist
              </button>
              <button
                type="button"
                onClick={handlePlayMix}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                <Play className="h-3.5 w-3.5 fill-current" /> Play AutoMix
              </button>
            </div>
          </div>

          <div className="max-h-56 space-y-1 overflow-y-auto rounded-xl border border-white/[0.06] bg-black/25 p-2">
            {activeItems.map((item, idx) => (
              <div
                key={`${item.track.id}-${idx}`}
                onClick={() => {
                  const list = activeItems.map((x) => x.track);
                  playTrack(item.track, list, idx);
                }}
                className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs transition hover:bg-white/[0.06]"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="w-5 text-right font-mono text-[10px] text-zinc-500">{idx + 1}</span>
                  <div className="min-w-0">
                    <div className="truncate font-medium text-zinc-100">{item.track.title}</div>
                    <div className="truncate text-[10px] text-zinc-400">{item.track.artist}</div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px]">
                  {item.track.bpm ? (
                    <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-zinc-300">
                      {Math.round(item.track.bpm)} BPM
                    </span>
                  ) : null}
                  <span className={`rounded px-1.5 py-0.5 font-semibold ${compatBadge(item.transitionFromPrev?.harmonic)}`}>
                    {item.camelot}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
