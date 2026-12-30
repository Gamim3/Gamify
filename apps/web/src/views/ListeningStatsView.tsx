import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Ban,
  BarChart3,
  Brain,
  CheckCircle2,
  Clock,
  Disc3,
  Dna,
  Download,
  Flame,
  Heart,
  History,
  ListPlus,
  Music,
  Play,
  RotateCcw,
  ShieldCheck,
  Sliders,
  Sparkles,
  Tag,
  TrendingUp,
  Upload,
  User,
  Wrench,
} from "lucide-react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import {
  getLocalPlaylistsAccountKey,
  loadLocalPlaylists,
  toPlaylistSummary,
} from "../lib/localPlaylists";
import { LocalizedText } from "../components/LocalizedText";
import { WrappedStoryModal, type WrappedPeriod } from "../components/WrappedStoryModal";
import { camelotCompatibility, inferCamelotKey } from "../lib/deepMixEngine";
import {
  getEnergyMemorySnapshot,
  getTimeOfDayBucket,
  getTimeOfDayBucketLabel,
  resetSessionEnergyAdaptation,
  subscribeEnergyMemory,
  type TimeOfDayBucketId,
} from "../lib/energyMemoryStore";
import {
  buildForgottenFavorites,
  buildOnRepeatTracks,
  buildUnplayedGems,
  computeListeningDna,
  computeListeningStreakDays,
  computePeriodRecapSummary,
  deriveEnergyCurveFromDna,
  filterPlayHistoryByRange,
  getPlayHistory,
  getTimeRangeStartMs,
  importExternalListeningHistory,
  STATS_TIME_RANGE_LABELS,
  type ImportedHistorySummary,
  type PlayHistoryEvent,
  type PlayServerType,
  type StatsTimeRange,
} from "../lib/playHistory";
import { exportRecapCardPng } from "../lib/recapCardExporter";
import {
  getSkipMemoryDiagnostics,
  recordSkipMemoryRedemption,
  subscribeSkipMemory,
} from "../lib/skipMemoryStore";
import {
  applyEnergyCurvePreset,
  setEnergyCurveProfile,
  toggleDontRecommendArtist,
  toggleDontRecommendTrack,
} from "../lib/smartQueueEngine";
import { isThinViewEnabled, thinGetLookbackStats, type ThinLookbackStats } from "../lib/thinViewBridge";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Track } from "../types/music";

type StatsHubTab = "overview" | "taste" | "health";

const TIME_RANGES: StatsTimeRange[] = ["7d", "30d", "season", "year", "all"];

const SERVER_LABELS: Record<PlayServerType, string> = {
  navidrome: "Navidrome",
  jellyfin: "Jellyfin",
  plex: "Plex",
  local: "Local",
};

const SERVER_BAR_COLORS: Record<PlayServerType, string> = {
  navidrome: "bg-violet-500",
  jellyfin: "bg-sky-400",
  plex: "bg-amber-400",
  local: "bg-emerald-400",
};

const ENERGY_BUCKET_ORDER: { id: TimeOfDayBucketId; short: string; defaultEnergy: number }[] = [
  { id: "late_night", short: "00–04", defaultEnergy: 34 },
  { id: "early_morning", short: "04–08", defaultEnergy: 42 },
  { id: "morning", short: "08–12", defaultEnergy: 56 },
  { id: "afternoon", short: "12–16", defaultEnergy: 64 },
  { id: "evening", short: "16–20", defaultEnergy: 72 },
  { id: "night", short: "20–24", defaultEnergy: 50 },
];

const LOSSY_SUFFIXES = new Set(["mp3", "aac", "m4a", "ogg", "opus", "wma", "mp2", "vorbis"]);
const LOSSLESS_SUFFIXES = new Set(["flac", "alac", "wav", "aiff", "aif", "ape", "wv", "dsd", "dsf", "dff"]);

function formatListeningTime(totalSecs: number): string {
  const hours = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    return `${days}d ${remH}h`;
  }
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function formatHourRange(hour: number): string {
  const fmt = (h: number) => `${String(h % 24).padStart(2, "0")}:00`;
  return `${fmt(hour)}–${fmt(hour + 1)}`;
}

function isTrackLossy(t: Track): boolean {
  const suffix = (t.suffix ?? "").trim().toLowerCase();
  if (LOSSLESS_SUFFIXES.has(suffix)) return false;
  if (LOSSY_SUFFIXES.has(suffix)) return true;
  return false;
}

function resolveTracksForEvents(events: PlayHistoryEvent[], allTracks: Track[]): Track[] {
  const byId = new Map(allTracks.map((t) => [t.id, t]));
  const counts = new Map<string, number>();
  for (const ev of events) {
    if (byId.has(ev.trackId)) {
      counts.set(ev.trackId, (counts.get(ev.trackId) ?? 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => byId.get(id)!)
    .filter(Boolean);
}

export function ListeningStatsView() {
  const tracks = useEmifyStore((s) => s.tracks);
  const albums = useEmifyStore((s) => s.albums);
  const totalTrackCount = useEmifyStore((s) => s.totalTrackCount);
  const thinViewActive = useEmifyStore((s) => s.thinViewActive);
  const getCatalogServerKey = useEmifyStore((s) => s.getCatalogServerKey);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const openAlbum = useEmifyStore((s) => s.openAlbum);
  const openPlaylist = useEmifyStore((s) => s.openPlaylist);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const setNavTab = useEmifyStore((s) => s.setActiveTab);
  const createServerPlaylist = useEmifyStore((s) => s.createServerPlaylist);

  const [activeTab, setActiveTab] = useState<StatsHubTab>("overview");
  const [timeRange, setTimeRange] = useState<StatsTimeRange>(() =>
    filterPlayHistoryByRange(getPlayHistory(), "30d").length > 0 ? "30d" : "all"
  );
  const [wrappedOpen, setWrappedOpen] = useState(false);
  const [lossyDrawerOpen, setLossyDrawerOpen] = useState(false);
  const [savingRecapPlaylist, setSavingRecapPlaylist] = useState(false);
  const [skipTick, setSkipTick] = useState(0);
  const [energyTick, setEnergyTick] = useState(0);
  const [historyTick, setHistoryTick] = useState(0);
  const [importingHistory, setImportingHistory] = useState(false);
  const [lastImportSummary, setLastImportSummary] = useState<ImportedHistorySummary | null>(null);
  const [thinLookback, setThinLookback] = useState<ThinLookbackStats | null>(null);
  const historyFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!thinViewActive || serverConfig.demoMode || !isThinViewEnabled()) {
      setThinLookback(null);
      return;
    }
    let cancelled = false;
    const now = Date.now();
    const sinceMs = getTimeRangeStartMs(timeRange, now);
    void thinGetLookbackStats(getCatalogServerKey(), sinceMs, now, 20)
      .then((res) => {
        if (!cancelled) setThinLookback(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [thinViewActive, serverConfig.demoMode, timeRange, historyTick, getCatalogServerKey]);

  useEffect(() => {
    const u1 = subscribeSkipMemory(() => setSkipTick((n) => n + 1));
    const u2 = subscribeEnergyMemory(() => setEnergyTick((n) => n + 1));
    return () => {
      u1();
      u2();
    };
  }, []);

  const allHistory = useMemo(() => getPlayHistory(), [tracks.length, historyTick]);
  const rangeHistory = useMemo(
    () => filterPlayHistoryByRange(allHistory, timeRange),
    [allHistory, timeRange]
  );

  const recap = useMemo(() => {
    const base = computePeriodRecapSummary(tracks, allHistory, timeRange);
    if (thinViewActive && thinLookback && thinLookback.totalPlays > base.totalPlays) {
      return {
        ...base,
        totalPlays: thinLookback.totalPlays,
        totalSecs:
          typeof thinLookback.totalDurationSecs === "number" && thinLookback.totalDurationSecs > base.totalSecs
            ? thinLookback.totalDurationSecs
            : base.totalSecs,
      };
    }
    return base;
  }, [tracks, allHistory, timeRange, thinViewActive, thinLookback]);

  const effectiveTotalTrackCount =
    thinViewActive && totalTrackCount > 0 ? Math.max(totalTrackCount, tracks.length) : tracks.length;
  void effectiveTotalTrackCount;

  const dna = useMemo(() => computeListeningDna(rangeHistory), [rangeHistory]);

  const lovedCount = useMemo(() => tracks.filter((t) => t.starred).length, [tracks]);
  const streakDays = useMemo(() => computeListeningStreakDays(), [allHistory.length]);

  const onRepeatTracks = useMemo(
    () => buildOnRepeatTracks(tracks, allHistory, 25),
    [tracks, allHistory]
  );
  const forgottenFavorites = useMemo(
    () => buildForgottenFavorites(tracks, allHistory, 45, 25),
    [tracks, allHistory]
  );
  const unplayedGems = useMemo(() => buildUnplayedGems(tracks, 25), [tracks]);

  const topLossyFavorites = useMemo(() => {
    const byId = new Map<string, Track>();
    for (const t of tracks) {
      if (isTrackLossy(t)) byId.set(t.id, t);
    }
    for (const ev of rangeHistory) {
      const fmt = (ev.format ?? "").trim().toLowerCase();
      const evIsLossy = ev.lossless === false || LOSSY_SUFFIXES.has(fmt);
      if (!evIsLossy) continue;
      const existing = byId.get(ev.trackId);
      if (existing) {
        byId.set(ev.trackId, { ...existing, plays: (existing.plays ?? 0) + 1 });
      } else {
        byId.set(ev.trackId, {
          id: ev.trackId,
          title: ev.title,
          artist: ev.artist,
          album: ev.album,
          durationSecs: ev.durationSecs || 0,
          suffix: fmt || "mp3",
          plays: 1,
          palette: ["#1e1b4b", "#312e81", "#0f172a"],
          source: "navidrome",
        });
      }
    }
    return Array.from(byId.values())
      .sort((a, b) => (b.plays ?? 0) + (b.starred ? 5 : 0) - ((a.plays ?? 0) + (a.starred ? 5 : 0)))
      .slice(0, 12);
  }, [tracks, rangeHistory]);

  const metadataAudit = useMemo(() => {
    const missingBpm: Track[] = [];
    const missingGenre: Track[] = [];
    const missingYear: Track[] = [];
    const missingArt: Track[] = [];
    for (const t of tracks) {
      if (!t.bpm || t.bpm <= 0) missingBpm.push(t);
      if (!t.genre?.trim()) missingGenre.push(t);
      if (!t.year || t.year <= 0) missingYear.push(t);
      if (!t.coverArtUrl?.trim()) missingArt.push(t);
    }
    const sortByImportance = (list: Track[]) =>
      [...list].sort(
        (a, b) => (b.plays ?? 0) + (b.starred ? 8 : 0) - ((a.plays ?? 0) + (a.starred ? 8 : 0))
      );
    const priorityFixes = sortByImportance(
      tracks.filter(
        (t) =>
          (!t.bpm || t.bpm <= 0 || !t.genre?.trim() || !t.coverArtUrl?.trim()) &&
          ((t.plays ?? 0) > 0 || t.starred)
      )
    ).slice(0, 10);
    return {
      missingBpmCount: missingBpm.length,
      missingGenreCount: missingGenre.length,
      missingYearCount: missingYear.length,
      missingArtCount: missingArt.length,
      priorityFixes,
    };
  }, [tracks]);

  const skipDiag = useMemo(() => getSkipMemoryDiagnostics(), [skipTick]);
  const energyMem = useMemo(() => getEnergyMemorySnapshot(), [energyTick]);
  const currentTimeBucket = getTimeOfDayBucket();

  const tracksById = useMemo(() => new Map(tracks.map((t) => [t.id, t])), [tracks]);

  const topPlaylists = useMemo(() => {
    const accountKey = getLocalPlaylistsAccountKey(serverConfig);
    const localLists = loadLocalPlaylists(accountKey);
    if (localLists.length === 0) return [];
    const playCountByTrack = new Map<string, number>();
    for (const [id, count] of Object.entries(recap.trackPlayCounts)) {
      if (count > 0) playCountByTrack.set(id, count);
    }
    return localLists
      .map((pl) => {
        let plays = 0;
        let secs = 0;
        let heardCount = 0;
        const ids = pl.trackIds.length > 0 ? pl.trackIds : pl.tracksSnapshot.map((t) => t.id);
        for (const id of ids) {
          const p = playCountByTrack.get(id) ?? 0;
          if (p > 0) {
            plays += p;
            heardCount += 1;
            const tr = tracksById.get(id);
            secs += p * (tr?.durationSecs ?? 200);
          }
        }
        return {
          playlist: pl,
          summary: toPlaylistSummary(pl, tracks),
          plays,
          secs,
          heardCount,
          totalTracks: ids.length,
        };
      })
      .sort((a, b) => b.plays - a.plays || b.totalTracks - a.totalTracks)
      .slice(0, 8);
  }, [serverConfig, rangeHistory, recap.usedTimestampedHistory, tracks, tracksById]);

  const playMix = (label: string, list: Track[]) => {
    if (list.length === 0) {
      notify(`No tracks available for ${label} yet.`, { tone: "warning" });
      return;
    }
    playTrack(list[0], list);
    notify(`Playing ${label} (${list.length} tracks)`, { tone: "success" });
  };

  const handlePlayRecap = () => {
    const recapTracks = recap.topTrackIds
      .map((id) => tracksById.get(id))
      .filter((t): t is Track => Boolean(t));
    playMix(recap.title, recapTracks);
  };

  const handleSaveRecapPlaylist = async () => {
    if (recap.topTrackIds.length === 0 || savingRecapPlaylist) return;
    setSavingRecapPlaylist(true);
    try {
      const dateTag = new Date().toISOString().slice(0, 10);
      const name = `Gamify ${recap.title} (${dateTag})`;
      const created = await createServerPlaylist(name, recap.topTrackIds);
      if (created) {
        notify(`Saved "${name}" (${recap.topTrackIds.length} tracks)`, { tone: "success" });
      } else {
        notify("Could not save recap playlist.", { tone: "warning" });
      }
    } finally {
      setSavingRecapPlaylist(false);
    }
  };

  const handleExportRecapPng = () => {
    const ok = exportRecapCardPng(recap);
    if (ok) {
      notify(`Exported ${recap.title} PNG card`, { tone: "success" });
    } else {
      notify("PNG export is unavailable in this browser environment.", { tone: "warning" });
    }
  };

  const handleImportExternalHistory = async (files: File[]) => {
    if (IS_GAMIFY_LITE || files.length === 0 || importingHistory) return;
    setImportingHistory(true);
    try {
      const prevRangeCount = rangeHistory.length;
      const summary = await importExternalListeningHistory(files, tracks);
      setLastImportSummary(summary);
      setHistoryTick((n) => n + 1);
      if (summary.importedCount > 0) {
        if (
          timeRange !== "all" &&
          filterPlayHistoryByRange(getPlayHistory(), timeRange).length <= prevRangeCount
        ) {
          setTimeRange("all");
        }
        notify(
          `Imported ${summary.importedCount.toLocaleString()} plays (${summary.matchedCatalogCount.toLocaleString()} matched catalog)`,
          { tone: "success" }
        );
      } else {
        notify(
          summary.dedupedSkippedCount > 0
            ? `All ${summary.dedupedSkippedCount} plays were already imported (deduplicated).`
            : "No valid Spotify GDPR JSON or Last.fm CSV plays found in selected file(s).",
          { tone: "warning" }
        );
      }
    } catch {
      notify("Failed to import listening history file(s).", { tone: "warning" });
    } finally {
      setImportingHistory(false);
    }
  };

  const handlePlayBpmSweetSpot = () => {
    if (!dna.bpmSweetSpot) return;
    const { min, max } = dna.bpmSweetSpot;
    const matching = tracks.filter(
      (t) => typeof t.bpm === "number" && Number.isFinite(t.bpm) && t.bpm >= min && t.bpm <= max
    );
    if (matching.length === 0) {
      notify(`No library tracks tagged between ${min}–${max} BPM yet`, { tone: "warning" });
      return;
    }
    playTrack(matching[0], matching);
    notify(`Playing ${matching.length} BPM Sweet Spot tracks (${min}–${max} BPM)`, {
      tone: "success",
    });
  };

  const handlePlayHourVibe = (hour: number) => {
    const hourEvents = rangeHistory.filter((ev) => new Date(ev.playedAt).getHours() === hour);
    const matching = resolveTracksForEvents(hourEvents, tracks);
    if (matching.length === 0) {
      notify(`No library tracks recorded for ${formatHourRange(hour)} yet`, { tone: "warning" });
      return;
    }
    playTrack(matching[0], matching);
    notify(`Playing ${formatHourRange(hour)} vibe (${matching.length} tracks)`, {
      tone: "success",
    });
  };

  const handlePlayCamelotKey = (key: string) => {
    const keyUpper = key.toUpperCase();
    const keyEvents = rangeHistory.filter((ev) => ev.camelotKey?.toUpperCase() === keyUpper);
    const fromEvents = resolveTracksForEvents(keyEvents, tracks);
    const seen = new Set(fromEvents.map((t) => t.id));
    const fromLibrary = tracks.filter((t) => {
      if (seen.has(t.id)) return false;
      const trackKey = (
        (t as Track & { camelotKey?: string; musicalKey?: string }).camelotKey ??
        (t as Track & { musicalKey?: string }).musicalKey ??
        inferCamelotKey(t) ??
        ""
      ).toUpperCase();
      if (!trackKey) return false;
      return trackKey === keyUpper || camelotCompatibility(trackKey, keyUpper) !== "neutral";
    });
    const matching = [...fromEvents, ...fromLibrary];
    if (matching.length === 0) {
      notify(`No library tracks matched Camelot key ${keyUpper}`, { tone: "warning" });
      return;
    }
    playTrack(matching[0], matching);
    notify(`Playing ${matching.length} harmonically compatible tracks (${keyUpper})`, {
      tone: "success",
    });
  };

  const handleApplyDnaToEnergyCurve = () => {
    const points = deriveEnergyCurveFromDna(dna);
    setEnergyCurveProfile({ presetId: "custom", points });
    notify("Applied Listening DNA to Energy Curve", {
      tone: "success",
      detail: `Warm-Up ${points[0]}% · Peak ${points[1]}% · Cruise ${points[2]}% · Cooldown ${points[3]}%`,
    });
  };

  const wrappedInitialPeriod: WrappedPeriod =
    timeRange === "7d" || timeRange === "30d"
      ? "month"
      : timeRange === "season"
        ? "season"
        : timeRange === "all"
          ? "all"
          : "year";

  const maxArtistPlays = Math.max(1, recap.topArtists[0]?.plays ?? 1);
  const maxAlbumPlays = Math.max(1, recap.topAlbums[0]?.plays ?? 1);
  const maxGenrePlays = Math.max(1, recap.topGenres[0]?.[1] ?? 1);

  const renderListeningDnaCard = () => (
    <section
      aria-label="Listening DNA"
      className="glass-card space-y-4 rounded-2xl p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Dna className="h-4 w-4 text-violet-400" />
          <h2 className="text-xs font-bold uppercase tracking-wider text-violet-300">
            Listening DNA
          </h2>
          <span className="rounded-full border border-white/10 bg-white/[0.06] px-2 py-0.5 text-[10px] font-medium text-zinc-300">
            {dna.totalPlays.toLocaleString()} {dna.totalPlays === 1 ? "play" : "plays"}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="dna-bpm-sweet-spot"
            disabled={!dna.bpmSweetSpot}
            onClick={handlePlayBpmSweetSpot}
            title={
              dna.bpmSweetSpot
                ? `Play tracks matching ${dna.bpmSweetSpot.min}–${dna.bpmSweetSpot.max} BPM`
                : "Play more BPM-tagged tracks to unlock BPM Sweet Spot"
            }
            className="inline-flex items-center gap-1.5 rounded-full border border-violet-500/30 bg-violet-500/15 px-3 py-1 text-[11px] font-semibold text-violet-200 transition hover:border-violet-400/60 hover:bg-violet-500/25 disabled:opacity-60"
          >
            <Activity className="h-3.5 w-3.5 text-violet-400" />
            {dna.bpmSweetSpot
              ? `${dna.bpmSweetSpot.min}–${dna.bpmSweetSpot.max} BPM · med ${dna.bpmSweetSpot.median}`
              : "BPM Sweet Spot —"}
          </button>

          <button
            type="button"
            data-testid="dna-lossless-purity"
            aria-expanded={lossyDrawerOpen}
            onClick={() => setLossyDrawerOpen((open) => !open)}
            title="Inspect top lossy favorites to upgrade to FLAC"
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-semibold transition ${
              lossyDrawerOpen
                ? "border-emerald-400/70 bg-emerald-500/25 text-emerald-200"
                : "border-emerald-500/30 bg-emerald-500/15 text-emerald-300 hover:border-emerald-400/60 hover:bg-emerald-500/25"
            }`}
          >
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
            {dna.losslessPurityPct !== null
              ? `Lossless Purity ${dna.losslessPurityPct}%`
              : "Lossless Purity —"}
          </button>

          <button
            type="button"
            data-testid="dna-apply-energy-curve"
            disabled={dna.totalPlays === 0}
            onClick={handleApplyDnaToEnergyCurve}
            title="Map your 24-hour intensity pattern into Auto-Queue's 4-point Energy Curve"
            className="inline-flex items-center gap-1.5 rounded-full border border-fuchsia-500/35 bg-fuchsia-500/15 px-3 py-1 text-[11px] font-semibold text-fuchsia-200 transition hover:border-fuchsia-400/60 hover:bg-fuchsia-500/25 disabled:opacity-50"
          >
            <Sliders className="h-3.5 w-3.5 text-fuchsia-300" />
            Apply DNA to Energy Curve
          </button>
        </div>
      </div>

      {lossyDrawerOpen && (
        <div
          data-testid="dna-lossy-drawer"
          className="space-y-2.5 rounded-xl border border-emerald-500/25 bg-black/25 p-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold text-emerald-200">
              Top Lossy Favorites to Upgrade to FLAC
            </div>
            <button
              type="button"
              data-testid="dna-open-tag-studio"
              onClick={() => setNavTab("tagger")}
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-400/35 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
            >
              <Wrench className="h-3 w-3" />
              Open Tag Studio
            </button>
          </div>
          {topLossyFavorites.length === 0 ? (
            <p className="text-xs text-zinc-400">
              No lossy tracks found in your library — your collection is lossless-pure!
            </p>
          ) : (
            <div className="grid gap-1.5 sm:grid-cols-2">
              {topLossyFavorites.slice(0, 6).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => playTrack(t, topLossyFavorites)}
                  className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-white/[0.03] px-2.5 py-1.5 text-left transition hover:bg-white/[0.07]"
                >
                  <div className="min-w-0">
                    <div className="truncate text-xs font-medium text-white">{t.title}</div>
                    <div className="truncate text-[10px] text-zinc-400">{t.artist}</div>
                  </div>
                  <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] uppercase text-amber-200">
                    {t.suffix || "LOSSY"} · {t.plays ?? 0}p
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 24-Hour Intensity Heatmap */}
      <div>
        <div className="mb-1.5 flex items-center justify-between text-[11px] text-zinc-400">
          <span>24-Hour Listening Intensity (click an hour to play its vibe)</span>
          <span className="font-mono text-[10px] text-zinc-500">00:00 → 23:00</span>
        </div>
        <div
          role="list"
          aria-label="24-hour listening intensity heatmap"
          className="grid h-16 grid-cols-24 items-end gap-1 rounded-xl border border-white/[0.06] bg-black/25 px-2 py-2"
        >
          {dna.energyByHour.map((b) => {
            const pct = Math.max(10, Math.round(b.intensity * 100));
            return (
              <button
                key={b.hour}
                type="button"
                role="listitem"
                data-testid={`dna-hour-bar-${b.hour}`}
                onClick={() => handlePlayHourVibe(b.hour)}
                title={`${formatHourRange(b.hour)} · ${b.plays} plays${b.avgBpm ? ` · ~${Math.round(b.avgBpm)} BPM` : ""}`}
                className="group relative flex h-full w-full items-end"
              >
                <span
                  style={{ height: `${pct}%` }}
                  className={`block w-full rounded-t transition ${
                    b.plays > 0
                      ? "bg-gradient-to-t from-violet-600/70 to-fuchsia-400 group-hover:brightness-125"
                      : "bg-white/[0.06] group-hover:bg-white/[0.15]"
                  }`}
                />
              </button>
            );
          })}
        </div>
      </div>

      {/* Camelot Keys & Cross-Server Breakdown */}
      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-zinc-400">Top Camelot Harmonic Keys</div>
          <div data-testid="dna-camelot-keys" className="flex flex-wrap gap-1.5">
            {dna.topCamelotKeys.length === 0 ? (
              <span className="text-xs text-zinc-500">No harmonic key data yet.</span>
            ) : (
              dna.topCamelotKeys.map((k) => (
                <button
                  key={k.key}
                  type="button"
                  data-testid={`dna-camelot-chip-${k.key}`}
                  onClick={() => handlePlayCamelotKey(k.key)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.06] px-2.5 py-1 text-xs font-semibold text-zinc-200 transition hover:border-violet-400/50 hover:bg-violet-500/20"
                >
                  <span className="font-mono text-violet-300">{k.key}</span>
                  <span className="text-[10px] text-zinc-400">{k.sharePct}%</span>
                </button>
              ))
            )}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-zinc-400">Cross-Server Playback Share</div>
          {dna.serverBreakdown.length === 0 ? (
            <span className="text-xs text-zinc-500">No server telemetry yet.</span>
          ) : (
            <div className="space-y-1.5">
              <div
                data-testid="dna-server-bar"
                aria-label={dna.serverBreakdown
                  .map((s) => `${SERVER_LABELS[s.serverType]} ${s.sharePct}%`)
                  .join(", ")}
                className="flex h-2.5 w-full overflow-hidden rounded-full bg-white/[0.06]"
              >
                {dna.serverBreakdown.map((s) => (
                  <div
                    key={s.serverType}
                    style={{ width: `${s.sharePct}%` }}
                    className={SERVER_BAR_COLORS[s.serverType]}
                  />
                ))}
              </div>
              <div className="flex flex-wrap gap-3 text-[11px] text-zinc-300">
                {dna.serverBreakdown.map((s) => (
                  <span key={s.serverType} className="inline-flex items-center gap-1.5">
                    <span className={`h-2 w-2 rounded-full ${SERVER_BAR_COLORS[s.serverType]}`} />
                    {SERVER_LABELS[s.serverType]} {s.sharePct}%
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );

  return (
    <div className="space-y-5 pb-10">
      {/* Clean Header + Time-Range Switcher + 3-Tab Hub (scrolls naturally with page) */}
      <div className="rounded-2xl border border-white/[0.07] bg-white/[0.03] px-3.5 py-3 backdrop-blur-xl sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-violet-500/20 text-violet-300 ring-1 ring-violet-400/30">
              <BarChart3 className="h-4 w-4" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-white">Stats & Recaps</h1>
              <p className="text-[11px] text-zinc-400">
                Cross-device history, playable recaps, Auto-DJ taste brain & library health
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Time-Range Switcher */}
            <div
              role="group"
              aria-label="Stats time range"
              data-testid="stats-time-range-bar"
              className="inline-flex items-center rounded-xl border border-white/[0.08] bg-black/35 p-0.5"
            >
              {TIME_RANGES.map((r) => (
                <button
                  key={r}
                  type="button"
                  data-testid={`stats-range-${r}`}
                  aria-pressed={timeRange === r}
                  onClick={() => setTimeRange(r)}
                  className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${
                    timeRange === r
                      ? "bg-violet-500/30 text-violet-100 ring-1 ring-violet-400/45"
                      : "text-zinc-400 hover:text-white"
                  }`}
                >
                  {STATS_TIME_RANGE_LABELS[r]}
                </button>
              ))}
            </div>

            {!IS_GAMIFY_LITE && (
              <>
                <input
                  ref={historyFileInputRef}
                  type="file"
                  multiple
                  accept=".json,.csv"
                  data-testid="stats-import-history-input"
                  className="hidden"
                  onChange={(e) => {
                    const picked = e.target.files ? Array.from(e.target.files) : [];
                    e.target.value = "";
                    void handleImportExternalHistory(picked);
                  }}
                />
                <button
                  type="button"
                  data-testid="stats-import-history-btn"
                  disabled={importingHistory}
                  onClick={() => historyFileInputRef.current?.click()}
                  title="Import Spotify GDPR Streaming_History_Audio_*.json or Last.fm CSV exports"
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-3 py-1.5 text-xs font-semibold text-zinc-100 transition hover:bg-white/[0.12] disabled:opacity-50"
                >
                  <Upload className="h-3.5 w-3.5 text-violet-300" />
                  {importingHistory ? "Importing…" : "Import Spotify / Last.fm"}
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => setWrappedOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-violet-600 to-fuchsia-600 px-3 py-1.5 text-xs font-semibold text-white shadow-md shadow-violet-950/40 transition hover:brightness-110 active:scale-95"
            >
              <Sparkles className="h-3.5 w-3.5" />
              Open Gamify Lookback
            </button>
          </div>
        </div>

        {!IS_GAMIFY_LITE && lastImportSummary && (
          <div
            data-testid="stats-import-summary"
            className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-400/25 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-100"
          >
            <span>
              Imported <strong>{lastImportSummary.importedCount.toLocaleString()}</strong> plays (
              {lastImportSummary.matchedCatalogCount.toLocaleString()} matched library ·{" "}
              {lastImportSummary.unmatchedHistoricalCount.toLocaleString()} historical ·{" "}
              {lastImportSummary.dedupedSkippedCount.toLocaleString()} deduped
              {lastImportSummary.filteredShortPlays > 0
                ? ` · ${lastImportSummary.filteredShortPlays.toLocaleString()} <30s skipped`
                : ""}
              )
            </span>
            <button
              type="button"
              onClick={() => setLastImportSummary(null)}
              className="rounded px-2 py-0.5 text-[10px] font-semibold text-emerald-200 hover:bg-emerald-500/20"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* 3-Tab Navigation */}
        <div
          role="tablist"
          aria-label="Stats hub sections"
          className="mt-3 grid grid-cols-3 gap-1.5 rounded-xl border border-white/[0.07] bg-black/30 p-1"
        >
          {(
            [
              { id: "overview", label: "Overview & Recaps", icon: TrendingUp },
              { id: "taste", label: "Taste & Auto-DJ", icon: Brain },
              { id: "health", label: "Library Health", icon: ShieldCheck },
            ] as { id: StatsHubTab; label: string; icon: typeof TrendingUp }[]
          ).map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`stats-tab-${tab.id}`}
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition ${
                  active
                    ? "bg-violet-500/25 text-white ring-1 ring-violet-400/40"
                    : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <WrappedStoryModal
        open={wrappedOpen}
        onClose={() => setWrappedOpen(false)}
        initialPeriod={wrappedInitialPeriod}
      />

      {/* ==================== TAB 1: OVERVIEW & RECAPS ==================== */}
      {activeTab === "overview" && (
        <div className="space-y-5">
          {/* 4 Compact KPI Cards */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="glass-card rounded-2xl p-4">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                <Clock className="h-3.5 w-3.5 text-violet-400" />
                Listening Time
              </div>
              <div className="mt-1.5 text-2xl font-bold text-white tabular-nums">
                {formatListeningTime(recap.totalSecs)}
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-500">
                {STATS_TIME_RANGE_LABELS[timeRange]}
              </div>
            </div>

            <div className="glass-card rounded-2xl p-4">
              <div className="flex items-center justify-between gap-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                <span className="inline-flex items-center gap-1.5">
                  <Flame className="h-3.5 w-3.5 text-amber-400" />
                  Total Plays
                </span>
                {recap.deltaPlaysPct !== null && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                      recap.deltaPlaysPct >= 0
                        ? "bg-emerald-500/15 text-emerald-300"
                        : "bg-rose-500/15 text-rose-300"
                    }`}
                  >
                    {recap.deltaPlaysPct >= 0 ? "+" : ""}
                    {recap.deltaPlaysPct}%
                  </span>
                )}
              </div>
              <div className="mt-1.5 text-2xl font-bold text-white tabular-nums">
                {recap.totalPlays.toLocaleString()}
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-400">
                {streakDays > 0 ? `${streakDays}-day streak` : "Start a streak today"}
              </div>
            </div>

            <div className="glass-card rounded-2xl p-4">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                <Music className="h-3.5 w-3.5 text-emerald-400" />
                Top Genre
              </div>
              <div className="mt-1.5 line-clamp-2 text-lg font-bold leading-tight text-white">
                {recap.topGenre ?? "—"}
              </div>
            </div>

            <div className="glass-card rounded-2xl p-4">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                <Heart className="h-3.5 w-3.5 text-rose-400" />
                Loved Tracks
              </div>
              <div className="mt-1.5 text-2xl font-bold text-white tabular-nums">
                {lovedCount.toLocaleString()}
              </div>
            </div>
          </div>

          {/* Interactive Recap Banner Card */}
          <section
            data-testid="stats-recap-card"
            className="relative overflow-hidden rounded-2xl border border-violet-400/25 bg-gradient-to-br from-violet-600/20 via-[#121325] to-fuchsia-600/15 p-5"
          >
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="space-y-1.5">
                <div className="inline-flex items-center gap-2">
                  <span className="rounded-full bg-violet-500/25 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-violet-200 ring-1 ring-violet-400/35">
                    {recap.title}
                  </span>
                  <span className="text-xs font-medium text-zinc-300">{recap.persona}</span>
                </div>
                <h2 className="text-xl font-extrabold tracking-tight text-white">
                  {recap.topArtist ? (
                    <>
                      Most played:{" "}
                      <span className="text-violet-200">
                        <LocalizedText kind="artist" text={recap.topArtist.name} />
                      </span>{" "}
                      <span className="text-sm font-medium text-zinc-400">
                        ({recap.topArtist.plays} plays)
                      </span>
                    </>
                  ) : (
                    "Play a few tracks to generate your recap"
                  )}
                </h2>
                {recap.topTrack && (
                  <p className="text-xs text-zinc-300">
                    Top Track:{" "}
                    <span className="font-semibold text-white">
                      <LocalizedText
                        kind="track"
                        text={recap.topTrack.title}
                        artist={recap.topTrack.artist}
                      />
                    </span>{" "}
                    by <LocalizedText kind="artist" text={recap.topTrack.artist} /> (
                    {recap.topTrack.plays} plays)
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="recap-play-btn"
                  disabled={recap.topTrackIds.length === 0}
                  onClick={handlePlayRecap}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-violet-500 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-violet-400 disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  Play Recap
                </button>
                <button
                  type="button"
                  data-testid="recap-save-playlist-btn"
                  disabled={recap.topTrackIds.length === 0 || savingRecapPlaylist}
                  onClick={() => void handleSaveRecapPlaylist()}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 text-xs font-semibold text-zinc-100 transition hover:bg-white/[0.12] disabled:opacity-50"
                >
                  <ListPlus className="h-3.5 w-3.5" />
                  {savingRecapPlaylist ? "Saving…" : "Save Top 25"}
                </button>
                <button
                  type="button"
                  data-testid="recap-export-png-btn"
                  disabled={recap.totalPlays === 0}
                  onClick={handleExportRecapPng}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 text-xs font-semibold text-zinc-100 transition hover:bg-white/[0.12] disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  PNG Card
                </button>
              </div>
            </div>
          </section>

          {/* 1-Click Actionable Mixes */}
          <div className="grid gap-3 md:grid-cols-3">
            <button
              type="button"
              data-testid="mix-on-repeat-btn"
              onClick={() => playMix("On Repeat", onRepeatTracks)}
              className="glass-card group flex items-center justify-between gap-3 rounded-2xl p-4 text-left transition hover:border-violet-400/40 hover:bg-violet-500/10"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs font-bold text-violet-200">
                  <Flame className="h-3.5 w-3.5 text-orange-400" />
                  On Repeat
                </div>
                <p className="mt-0.5 text-[11px] text-zinc-400">
                  {onRepeatTracks.length} recent obsession tracks
                </p>
              </div>
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-violet-500/20 text-violet-200 transition group-hover:bg-violet-500 group-hover:text-white">
                <Play className="h-4 w-4 fill-current" />
              </span>
            </button>

            <button
              type="button"
              data-testid="mix-forgotten-favorites-btn"
              onClick={() => playMix("Forgotten Favorites", forgottenFavorites)}
              className="glass-card group flex items-center justify-between gap-3 rounded-2xl p-4 text-left transition hover:border-amber-400/40 hover:bg-amber-500/10"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs font-bold text-amber-200">
                  <History className="h-3.5 w-3.5 text-amber-400" />
                  Forgotten Favorites
                </div>
                <p className="mt-0.5 text-[11px] text-zinc-400">
                  {forgottenFavorites.length} loved tracks unheard in 45+ days
                </p>
              </div>
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-500/20 text-amber-200 transition group-hover:bg-amber-500 group-hover:text-black">
                <Play className="h-4 w-4 fill-current" />
              </span>
            </button>

            <button
              type="button"
              data-testid="mix-unplayed-gems-btn"
              onClick={() => playMix("Unplayed Gems", unplayedGems)}
              className="glass-card group flex items-center justify-between gap-3 rounded-2xl p-4 text-left transition hover:border-emerald-400/40 hover:bg-emerald-500/10"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-200">
                  <Sparkles className="h-3.5 w-3.5 text-emerald-400" />
                  Unplayed Gems
                </div>
                <p className="mt-0.5 text-[11px] text-zinc-400">
                  {unplayedGems.length} 0-play tracks matching your taste
                </p>
              </div>
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-emerald-500/20 text-emerald-200 transition group-hover:bg-emerald-500 group-hover:text-black">
                <Play className="h-4 w-4 fill-current" />
              </span>
            </button>
          </div>

          {/* Top Artists & Top Albums */}
          <div className="grid gap-4 lg:grid-cols-2">
            <section className="glass-card space-y-3 rounded-2xl p-4 sm:p-5">
              <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
                <User className="h-3.5 w-3.5" />
                Top Artists ({STATS_TIME_RANGE_LABELS[timeRange]})
              </div>
              {recap.topArtists.length === 0 ? (
                <p className="text-xs text-zinc-500">No artist plays in this period yet.</p>
              ) : (
                <div className="space-y-2">
                  {recap.topArtists.slice(0, 8).map((ar, idx) => (
                    <button
                      key={ar.name}
                      type="button"
                      onClick={() => openArtist(ar.name)}
                      className="block w-full rounded-xl p-2 text-left transition hover:bg-white/[0.05]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="w-5 font-mono text-xs text-zinc-500">#{idx + 1}</span>
                          <div className="truncate text-sm font-semibold text-white">
                            <LocalizedText kind="artist" text={ar.name} />
                          </div>
                        </div>
                        <span className="shrink-0 font-mono text-xs font-semibold text-violet-300">
                          {ar.plays} plays
                        </span>
                      </div>
                      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
                        <div
                          style={{ width: `${Math.round((ar.plays / maxArtistPlays) * 100)}%` }}
                          className="h-full rounded-full bg-gradient-to-r from-violet-500 to-fuchsia-400"
                        />
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </section>

            <section className="glass-card space-y-3 rounded-2xl p-4 sm:p-5">
              <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
                <Disc3 className="h-3.5 w-3.5" />
                Top Albums ({STATS_TIME_RANGE_LABELS[timeRange]})
              </div>
              {recap.topAlbums.length === 0 ? (
                <p className="text-xs text-zinc-500">No album plays in this period yet.</p>
              ) : (
                <div className="space-y-2">
                  {recap.topAlbums.slice(0, 8).map((alb, idx) => (
                    <button
                      key={`${alb.name}-${alb.artist}`}
                      type="button"
                      onClick={() => {
                        const match = albums.find(
                          (a) =>
                            a.name.toLowerCase() === alb.name.toLowerCase() &&
                            a.artist.toLowerCase() === alb.artist.toLowerCase()
                        );
                        if (match) openAlbum(match);
                        else openArtist(alb.artist);
                      }}
                      className="block w-full rounded-xl p-2 text-left transition hover:bg-white/[0.05]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="w-5 font-mono text-xs text-zinc-500">#{idx + 1}</span>
                          <div className="min-w-0">
                            <div className="truncate text-sm font-semibold text-white">
                              <LocalizedText kind="album" text={alb.name} artist={alb.artist} />
                            </div>
                            <div className="truncate text-[11px] text-zinc-400">
                              <LocalizedText kind="artist" text={alb.artist} />
                            </div>
                          </div>
                        </div>
                        <span className="shrink-0 font-mono text-xs font-semibold text-violet-300">
                          {alb.plays} plays
                        </span>
                      </div>
                      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
                        <div
                          style={{ width: `${Math.round((alb.plays / maxAlbumPlays) * 100)}%` }}
                          className="h-full rounded-full bg-gradient-to-r from-sky-400 to-violet-500"
                        />
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* Top Playlists */}
          {topPlaylists.length > 0 && (
            <section data-testid="stats-top-playlists" className="glass-card space-y-3 rounded-2xl p-4 sm:p-5">
              <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
                <ListPlus className="h-3.5 w-3.5" />
                Top Playlists ({STATS_TIME_RANGE_LABELS[timeRange]})
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                {topPlaylists.map((item, idx) => (
                  <button
                    key={item.playlist.id}
                    type="button"
                    onClick={() => openPlaylist(item.summary)}
                    className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-white/[0.03] p-2.5 text-left transition hover:bg-white/[0.07]"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="w-5 font-mono text-xs text-zinc-500">#{idx + 1}</span>
                      {item.summary.coverArtUrl ? (
                        <img
                          src={item.summary.coverArtUrl}
                          alt=""
                          className="h-9 w-9 shrink-0 rounded-lg object-cover"
                        />
                      ) : (
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-violet-500/20 text-violet-300">
                          <Music className="h-4 w-4" />
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="truncate text-xs font-semibold text-white">
                          {item.playlist.name}
                        </div>
                        <div className="text-[10px] text-zinc-400">
                          {item.heardCount}/{item.totalTracks} tracks heard
                          {item.secs > 0 ? ` · ${formatListeningTime(item.secs)}` : ""}
                        </div>
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-xs font-semibold text-violet-300">
                      {item.plays}p
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* Top Genres & Top Tracks */}
          <div className="grid gap-4 lg:grid-cols-2">
            <section className="glass-card space-y-3 rounded-2xl p-4 sm:p-5">
              <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
                <Music className="h-3.5 w-3.5" />
                Top Genres
              </div>
              {recap.topGenres.length === 0 ? (
                <p className="text-xs text-zinc-500">No genre data in this period.</p>
              ) : (
                <div className="space-y-2">
                  {recap.topGenres.slice(0, 8).map(([genre, count]) => (
                    <div key={genre} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-zinc-200">{genre}</span>
                        <span className="font-mono text-zinc-400">{count}</span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
                        <div
                          style={{ width: `${Math.round((count / maxGenrePlays) * 100)}%` }}
                          className="h-full rounded-full bg-emerald-400/80"
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="glass-card space-y-3 rounded-2xl p-4 sm:p-5">
              <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
                <Flame className="h-3.5 w-3.5" />
                Top Tracks
              </div>
              {recap.topTracks.length === 0 ? (
                <p className="text-xs text-zinc-500">No tracks played in this period.</p>
              ) : (
                <div className="space-y-1">
                  {recap.topTracks.slice(0, 8).map((tr, idx) => {
                    const full = tracksById.get(tr.id);
                    return (
                      <button
                        key={tr.id}
                        type="button"
                        onClick={() => {
                          if (full) {
                            const queue = recap.topTrackIds
                              .map((id) => tracksById.get(id))
                              .filter((x): x is Track => Boolean(x));
                            playTrack(full, queue.length > 0 ? queue : [full]);
                          }
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-xl px-2 py-1.5 text-left transition hover:bg-white/[0.05]"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="w-5 font-mono text-xs text-zinc-500">#{idx + 1}</span>
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-white">
                              <LocalizedText kind="track" text={tr.title} artist={tr.artist} />
                            </div>
                            <div className="truncate text-[11px] text-zinc-400">
                              <LocalizedText kind="artist" text={tr.artist} />
                            </div>
                          </div>
                        </div>
                        <span className="shrink-0 font-mono text-xs text-violet-300">
                          {tr.plays}p
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      {/* ==================== TAB 2: TASTE & AUTO-DJ BRAIN ==================== */}
      {activeTab === "taste" && (
        <div className="space-y-5">
          {renderListeningDnaCard()}

          {/* Learned Time-of-Day Energy Profile */}
          <section
            data-testid="taste-energy-memory-card"
            className="glass-card space-y-4 rounded-2xl p-4 sm:p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sliders className="h-4 w-4 text-amber-300" />
                <div>
                  <h2 className="text-xs font-bold uppercase tracking-wider text-amber-200">
                    Learned Time-of-Day Energy Profile
                  </h2>
                  <p className="text-[11px] text-zinc-400">
                    Powers the Adaptive Energy Curve — currently in{" "}
                    <span className="font-semibold text-zinc-200">
                      {getTimeOfDayBucketLabel(currentTimeBucket)}
                    </span>
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    applyEnergyCurvePreset("adaptive");
                    notify("Activated Adaptive Time-of-Day Energy Curve", { tone: "success" });
                  }}
                  className="rounded-xl border border-violet-400/40 bg-violet-500/20 px-3 py-1.5 text-[11px] font-semibold text-violet-100 transition hover:bg-violet-500/30"
                >
                  Use Adaptive Curve
                </button>
                <button
                  type="button"
                  onClick={() => {
                    resetSessionEnergyAdaptation();
                    notify("Reset live session energy adjustments");
                  }}
                  className="inline-flex items-center gap-1 rounded-xl border border-white/10 bg-white/[0.05] px-2.5 py-1.5 text-[11px] font-semibold text-zinc-300 transition hover:text-white"
                >
                  <RotateCcw className="h-3 w-3" />
                  Reset Session
                </button>
              </div>
            </div>

            <div className="grid grid-cols-6 gap-2 rounded-xl border border-white/[0.06] bg-black/25 p-3">
              {ENERGY_BUCKET_ORDER.map((b) => {
                const rec = energyMem.buckets[b.id];
                const energy = rec?.avgEnergy ?? b.defaultEnergy;
                const isNow = b.id === currentTimeBucket;
                return (
                  <div key={b.id} className="flex flex-col items-center gap-1.5">
                    <div className="flex h-24 w-full items-end justify-center rounded-lg bg-white/[0.03] p-1">
                      <div
                        style={{ height: `${Math.max(12, energy)}%` }}
                        className={`w-full max-w-[32px] rounded-md transition-all ${
                          isNow
                            ? "bg-gradient-to-t from-orange-500 to-amber-300 shadow-[0_0_12px_rgba(251,146,60,0.45)]"
                            : rec
                              ? "bg-gradient-to-t from-violet-600/80 to-violet-400/90"
                              : "bg-white/15"
                        }`}
                      />
                    </div>
                    <div className="text-center leading-tight">
                      <div
                        className={`text-[10px] font-semibold ${
                          isNow ? "text-amber-300" : "text-zinc-300"
                        }`}
                      >
                        {energy}%
                      </div>
                      <div className="text-[9px] text-zinc-500">{b.short}</div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Skip Memory & Redemptions Control */}
          <section
            data-testid="taste-skip-memory-card"
            className="glass-card space-y-3 rounded-2xl p-4 sm:p-5"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Brain className="h-4 w-4 text-violet-300" />
                <div>
                  <h2 className="text-xs font-bold uppercase tracking-wider text-violet-300">
                    Skip Memory & Auto-DJ Steering
                  </h2>
                  <p className="text-[11px] text-zinc-400">
                    Artists & tracks currently deprioritized due to early skips (forgive or permanently hide)
                  </p>
                </div>
              </div>
              <span className="rounded-full bg-white/[0.06] px-2.5 py-0.5 text-[10px] font-semibold text-zinc-300">
                {skipDiag.penalizedArtists.length} artists · {skipDiag.penalizedTracks.length} tracks
              </span>
            </div>

            {skipDiag.penalizedArtists.length === 0 && skipDiag.penalizedTracks.length === 0 ? (
              <p className="rounded-xl border border-white/[0.06] bg-black/20 p-3 text-xs text-zinc-400">
                No active skip penalties right now — your Auto-DJ queue is completely neutral.
              </p>
            ) : (
              <div className="grid gap-3 md:grid-cols-2">
                {skipDiag.penalizedArtists.slice(0, 6).map((item) => (
                  <div
                    key={item.key}
                    data-testid={`skip-artist-row-${item.key}`}
                    className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-white/[0.03] px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-white">{item.label}</div>
                      <div className="text-[10px] text-zinc-400">
                        Penalty {item.penalty} · {item.strikes.toFixed(1)} strikes
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        data-testid={`forgive-artist-${item.key}`}
                        onClick={() => {
                          recordSkipMemoryRedemption(
                            {
                              id: `forgive:${item.key}`,
                              title: "",
                              artist: item.label,
                              album: "",
                              durationSecs: 0,
                              palette: ["#1e1b4b", "#312e81", "#0f172a"],
                              source: "navidrome",
                            },
                            "manual_play"
                          );
                          notify(`Forgave ${item.label} in Skip Memory`, { tone: "success" });
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-emerald-400/35 bg-emerald-500/15 px-2 py-1 text-[10px] font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
                      >
                        <CheckCircle2 className="h-3 w-3" />
                        Forgive
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          toggleDontRecommendArtist(item.label);
                          notify(`Added ${item.label} to Don't Recommend`);
                        }}
                        title="Never recommend this artist"
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-400/30 bg-rose-500/15 px-2 py-1 text-[10px] font-semibold text-rose-200 transition hover:bg-rose-500/25"
                      >
                        <Ban className="h-3 w-3" />
                        Hide
                      </button>
                    </div>
                  </div>
                ))}
                {skipDiag.penalizedTracks.slice(0, 4).map((item) => (
                  <div
                    key={item.key}
                    className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-white/[0.03] px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-white">{item.label}</div>
                      <div className="text-[10px] text-zinc-400">
                        Track penalty {item.penalty}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          const match = tracksById.get(item.key);
                          recordSkipMemoryRedemption(
                            match ?? {
                              id: item.key,
                              title: item.label,
                              artist: "",
                              album: "",
                              durationSecs: 0,
                              palette: ["#1e1b4b", "#312e81", "#0f172a"],
                              source: "navidrome",
                            },
                            "manual_play"
                          );
                          notify(`Forgave "${item.label}"`, { tone: "success" });
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-emerald-400/35 bg-emerald-500/15 px-2 py-1 text-[10px] font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
                      >
                        <CheckCircle2 className="h-3 w-3" />
                        Forgive
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          toggleDontRecommendTrack(item.key);
                          notify(`Added "${item.label}" to Don't Recommend`);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-400/30 bg-rose-500/15 px-2 py-1 text-[10px] font-semibold text-rose-200 transition hover:bg-rose-500/25"
                      >
                        <Ban className="h-3 w-3" />
                        Hide
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* ==================== TAB 3: LIBRARY HEALTH & UPGRADE CENTER ==================== */}
      {activeTab === "health" && (
        <div className="space-y-5">
          {/* Quality & Metadata Audit Summary KPIs */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="glass-card rounded-2xl p-4">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
                Lossless Purity
              </div>
              <div className="mt-1.5 text-2xl font-bold text-white tabular-nums">
                {dna.losslessPurityPct !== null ? `${dna.losslessPurityPct}%` : "—"}
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-400">
                {topLossyFavorites.length} lossy favorites to upgrade
              </div>
            </div>
            <div className="glass-card rounded-2xl p-4">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                Missing BPM
              </div>
              <div className="mt-1.5 text-2xl font-bold text-white tabular-nums">
                {metadataAudit.missingBpmCount.toLocaleString()}
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-500">tracks untagged</div>
            </div>
            <div className="glass-card rounded-2xl p-4">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                Missing Genre
              </div>
              <div className="mt-1.5 text-2xl font-bold text-white tabular-nums">
                {metadataAudit.missingGenreCount.toLocaleString()}
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-500">tracks untagged</div>
            </div>
            <div className="glass-card rounded-2xl p-4">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                Missing Artwork
              </div>
              <div className="mt-1.5 text-2xl font-bold text-white tabular-nums">
                {metadataAudit.missingArtCount.toLocaleString()}
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-500">tracks missing cover</div>
            </div>
          </div>

          {/* Priority FLAC Upgrade Queue */}
          <section
            data-testid="health-lossy-upgrades"
            className="glass-card space-y-3 rounded-2xl p-4 sm:p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-xs font-bold uppercase tracking-wider text-emerald-300">
                  Priority FLAC Upgrade Queue
                </h2>
                <p className="text-[11px] text-zinc-400">
                  Your most-played lossy tracks ranked first so you know what to upgrade next
                </p>
              </div>
              <button
                type="button"
                onClick={() => setNavTab("tagger")}
                className="inline-flex items-center gap-1.5 rounded-xl border border-violet-400/35 bg-violet-500/20 px-3 py-1.5 text-xs font-semibold text-violet-100 transition hover:bg-violet-500/30"
              >
                <Tag className="h-3.5 w-3.5" />
                Open Tag Studio
              </button>
            </div>

            {topLossyFavorites.length === 0 ? (
              <p className="rounded-xl border border-emerald-400/20 bg-emerald-500/10 p-3 text-xs text-emerald-200">
                Zero lossy tracks detected in your loaded library!
              </p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {topLossyFavorites.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => playTrack(t, topLossyFavorites)}
                    className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-white/[0.03] px-3 py-2 text-left transition hover:bg-white/[0.07]"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-white">
                        <LocalizedText kind="track" text={t.title} artist={t.artist} />
                      </div>
                      <div className="truncate text-[11px] text-zinc-400">
                        <LocalizedText kind="artist" text={t.artist} />
                      </div>
                    </div>
                    <span className="shrink-0 rounded-lg bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase text-amber-200">
                      {t.suffix || "LOSSY"}
                      {t.bitrateKbps ? ` ${t.bitrateKbps}k` : ""} · {t.plays ?? 0}p
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>

          {/* Priority Metadata Fixes */}
          <section
            data-testid="health-metadata-fixes"
            className="glass-card space-y-3 rounded-2xl p-4 sm:p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-xs font-bold uppercase tracking-wider text-violet-300">
                  Most-Played Tracks Missing Tags or Art
                </h2>
                <p className="text-[11px] text-zinc-400">
                  Fix these in Tag Studio to improve Auto-DJ BPM matching & artwork display
                </p>
              </div>
              <button
                type="button"
                data-testid="health-fix-tag-studio-btn"
                onClick={() => setNavTab("tagger")}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-3 py-1.5 text-xs font-semibold text-zinc-100 transition hover:bg-white/[0.12]"
              >
                <Wrench className="h-3.5 w-3.5" />
                Fix in Tag Studio
              </button>
            </div>

            {metadataAudit.priorityFixes.length === 0 ? (
              <p className="rounded-xl border border-emerald-400/20 bg-emerald-500/10 p-3 text-xs text-emerald-200">
                All of your played tracks have BPM, genre, and cover art tagged!
              </p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {metadataAudit.priorityFixes.map((t) => {
                  const missing: string[] = [];
                  if (!t.bpm || t.bpm <= 0) missing.push("BPM");
                  if (!t.genre?.trim()) missing.push("Genre");
                  if (!t.coverArtUrl?.trim()) missing.push("Art");
                  return (
                    <div
                      key={t.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-white/[0.03] px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-xs font-semibold text-white">{t.title}</div>
                        <div className="truncate text-[11px] text-zinc-400">{t.artist}</div>
                      </div>
                      <span className="shrink-0 rounded-lg bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-200">
                        No {missing.join(" / ")}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
