import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Camera,
  ChevronLeft,
  ChevronRight,
  Clock,
  Crown,
  Disc3,
  Download,
  Flame,
  Flower2,
  Heart,
  Leaf,
  ListPlus,
  Music2,
  Pause,
  Play,
  Repeat,
  ShieldCheck,
  Snowflake,
  Sparkles,
  Sun,
  TrendingUp,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { useEmifyStore } from "../store/useEmifyStore";
import { companionAuthHeaders } from "../store/clientContext";
import { notify } from "../store/useToastStore";
import {
  createLocalPlaylist,
  getLocalPlaylistsAccountKey,
  syncPlaylistsWithCompanion,
} from "../lib/localPlaylists";
import { computeListeningStreakDays } from "../lib/playHistory";
import {
  computeLookbackReport,
  type LookbackReport,
  type LookbackTrackStat,
} from "../lib/lookbackAnalytics";
import {
  LOOKBACK_POSTER_THEMES,
  downloadLookbackPosterPng,
  downloadLookbackSlidePng,
  type LookbackPosterData,
  type LookbackPosterThemeId,
  type LookbackSlideSnapshotData,
} from "../lib/lookbackPosterRenderer";
import {
  buildRecapMixPlaylist,
  resolveLookbackThemeMeta,
} from "../lib/seasonalRecap";
import { LookbackSceneLayer } from "./LookbackSceneLayer";
import type { Track } from "../types/music";

// ============================================================================
// Backward-Compatible Exports (HomeView, v2_4_expansion.test.ts, etc.)
// ============================================================================

export type WrappedPeriod = "month" | "season" | "year" | "all";

export interface WrappedArtistStat {
  name: string;
  plays: number;
  minutes: number;
  sharePct: number;
  coverArtUrl?: string;
}

export interface WrappedAlbumStat {
  name: string;
  artist: string;
  plays: number;
  minutes: number;
  coverArtUrl?: string;
}

export interface WrappedStats {
  periodLabel: string;
  totalMinutes: number;
  totalHours: number;
  totalDays: number;
  totalPlays: number;
  uniqueArtists: number;
  uniqueTracks: number;
  uniqueAlbums: number;
  lovedCount: number;
  streakDays: number;
  topArtist: { name: string; plays: number; minutes: number; coverArtUrl?: string; sharePct?: number } | null;
  topArtists: WrappedArtistStat[];
  topAlbums: WrappedAlbumStat[];
  topTracks: Track[];
  topGenres: { genre: string; count: number; pct: number }[];
  avgBpm: number;
  losslessPct: number;
  personality: string;
  personalityDesc: string;
  funComparison: string;
}

function formatDurationCompact(minutes: number): string {
  if (minutes >= 1440) {
    const d = Math.floor(minutes / 1440);
    const h = Math.round((minutes % 1440) / 60);
    return h > 0 ? `${d}d ${h}h` : `${d}d`;
  }
  if (minutes >= 60) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  return `${minutes}m`;
}

function formatHourLabel(hour: number): string {
  const h = ((hour % 24) + 24) % 24;
  if (h === 0) return "12 AM";
  if (h < 12) return `${h} AM`;
  if (h === 12) return "12 PM";
  return `${h - 12} PM`;
}

export function computeWrappedStats(tracks: Track[], period: WrappedPeriod): WrappedStats {
  const now = Date.now();
  const cutoffMs =
    period === "month"
      ? now - 30 * 86_400_000
      : period === "season"
        ? now - 90 * 86_400_000
        : period === "year"
          ? now - 365 * 86_400_000
          : 0;

  const eligible = tracks.filter((t) => {
    const plays = Math.max(0, t.plays ?? 0);
    if (plays === 0) return false;
    if (cutoffMs === 0) return true;
    const lp = t.lastPlayed ? Date.parse(t.lastPlayed) : NaN;
    return Number.isFinite(lp) ? lp >= cutoffMs : true;
  });

  let totalPlays = 0;
  let totalSecs = 0;
  let bpmSum = 0;
  let bpmCount = 0;
  let losslessPlays = 0;
  let lovedCount = 0;

  const artistMap = new Map<string, { name: string; plays: number; secs: number; coverArtUrl?: string }>();
  const albumMap = new Map<string, { name: string; artist: string; plays: number; secs: number; coverArtUrl?: string }>();
  const genreMap = new Map<string, number>();

  for (const t of eligible) {
    const plays = Math.max(1, t.plays ?? 0);
    const secs = plays * (t.durationSecs || 0);
    totalPlays += plays;
    totalSecs += secs;
    if (t.starred) lovedCount += 1;
    if (t.bpm && t.bpm > 0) {
      bpmSum += t.bpm * plays;
      bpmCount += plays;
    }
    if (["flac", "wav", "alac", "aiff"].includes((t.suffix ?? "").toLowerCase())) {
      losslessPlays += plays;
    }

    const aKey = t.artist.toLowerCase();
    const prevArtist = artistMap.get(aKey);
    if (prevArtist) {
      prevArtist.plays += plays;
      prevArtist.secs += secs;
      if (!prevArtist.coverArtUrl && t.coverArtUrl) prevArtist.coverArtUrl = t.coverArtUrl;
    } else {
      artistMap.set(aKey, { name: t.artist, plays, secs, coverArtUrl: t.coverArtUrl });
    }

    if (t.album?.trim()) {
      const albKey = `${t.album.trim().toLowerCase()}::${aKey}`;
      const prevAlb = albumMap.get(albKey);
      if (prevAlb) {
        prevAlb.plays += plays;
        prevAlb.secs += secs;
        if (!prevAlb.coverArtUrl && t.coverArtUrl) prevAlb.coverArtUrl = t.coverArtUrl;
      } else {
        albumMap.set(albKey, {
          name: t.album.trim(),
          artist: t.artist,
          plays,
          secs,
          coverArtUrl: t.coverArtUrl,
        });
      }
    }

    if (t.genre?.trim()) {
      genreMap.set(t.genre.trim(), (genreMap.get(t.genre.trim()) ?? 0) + plays);
    }
  }

  const sortedArtists = Array.from(artistMap.values()).sort((a, b) => b.plays - a.plays);
  const topArtists: WrappedArtistStat[] = sortedArtists.slice(0, 5).map((a) => ({
    name: a.name,
    plays: a.plays,
    minutes: Math.round(a.secs / 60),
    sharePct: totalPlays > 0 ? Math.max(1, Math.round((a.plays / totalPlays) * 100)) : 0,
    coverArtUrl: a.coverArtUrl,
  }));

  const topArtist = topArtists[0]
    ? {
        name: topArtists[0].name,
        plays: topArtists[0].plays,
        minutes: topArtists[0].minutes,
        sharePct: topArtists[0].sharePct,
        coverArtUrl: topArtists[0].coverArtUrl,
      }
    : null;

  const topAlbums: WrappedAlbumStat[] = Array.from(albumMap.values())
    .sort((a, b) => b.secs - a.secs)
    .slice(0, 4)
    .map((al) => ({
      name: al.name,
      artist: al.artist,
      plays: al.plays,
      minutes: Math.round(al.secs / 60),
      coverArtUrl: al.coverArtUrl,
    }));

  const topTracks = [...eligible].sort((a, b) => (b.plays ?? 0) - (a.plays ?? 0)).slice(0, 5);

  const totalGenrePlays = Array.from(genreMap.values()).reduce((sum, n) => sum + n, 0) || 1;
  const topGenres = Array.from(genreMap.entries())
    .map(([genre, count]) => ({
      genre,
      count,
      pct: Math.max(1, Math.round((count / totalGenrePlays) * 100)),
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  const avgBpm = bpmCount > 0 ? Math.round(bpmSum / bpmCount) : 114;
  const losslessPct = totalPlays > 0 ? Math.round((losslessPlays / totalPlays) * 100) : 0;
  const totalMinutes = Math.round(totalSecs / 60);
  const totalHours = Math.round(totalSecs / 3600);
  const totalDays = Number((totalSecs / 86400).toFixed(1));

  const personality =
    losslessPct >= 70
      ? "Audiophile Purist"
      : avgBpm >= 125
        ? "High-Voltage Kinetic"
        : sortedArtists.length >= 25
          ? "Sonic Explorer"
          : "Deep-Cut Devotee";

  const personalityDesc =
    personality === "Audiophile Purist"
      ? "Uncompressed detail and studio-grade clarity are non-negotiable in your rotation."
      : personality === "High-Voltage Kinetic"
        ? "Your queue runs hot—fast tempos, driving rhythms, and unstoppable momentum."
        : personality === "Sonic Explorer"
          ? "You roam far and wide across artists and eras, always hunting for the next obsession."
          : "When a record clicks, you live inside it—loyal, focused, and all about the deep cuts.";

  const funComparison =
    totalDays >= 14
      ? `That's ${totalDays} non-stop days of music — like flying around the Earth ${Math.max(1, Math.round(totalHours / 45))} times.`
      : totalHours >= 24
        ? `That's ${totalHours.toLocaleString()} hours of sound — equal to ${Math.max(1, Math.round(totalHours / 2))} full-length movies.`
        : totalMinutes > 0
          ? `${totalMinutes.toLocaleString()} minutes of your own personal soundtrack.`
          : "Press play on a few tracks to start building your Lookback story!";

  const periodLabel =
    period === "month"
      ? "30-Day Lookback"
      : period === "season"
        ? "Seasonal Lookback"
        : period === "year"
          ? `${new Date().getFullYear()} Lookback`
          : "All-Time Lookback";

  return {
    periodLabel,
    totalMinutes,
    totalHours,
    totalDays,
    totalPlays,
    uniqueArtists: artistMap.size,
    uniqueTracks: eligible.length,
    uniqueAlbums: albumMap.size,
    lovedCount,
    streakDays: computeListeningStreakDays(),
    topArtist,
    topArtists,
    topAlbums,
    topTracks,
    topGenres,
    avgBpm,
    losslessPct,
    personality,
    personalityDesc,
    funComparison,
  };
}

// ============================================================================
// Lookback 2.0 Slide & Soundtrack Types / Helpers
// ============================================================================

type SlideId =
  | "opening"
  | "top-artist"
  | "top-artists-albums"
  | "top-tracks"
  | "listening-clock"
  | "rising-stars"
  | "loyalty"
  | "musical-eras"
  | "audio-dna"
  | "finale";

interface SlideTheme {
  bg: string;
  orb1: string;
  orb2: string;
  bar: string;
  accentHex: string;
}

const SLIDE_THEME_MAP: Record<SlideId, SlideTheme> = {
  opening: {
    bg: "from-[#28165c] via-[#171235] to-[#0a0b14]",
    orb1: "bg-fuchsia-500/30",
    orb2: "bg-violet-500/30",
    bar: "bg-gradient-to-r from-violet-400 to-fuchsia-400",
    accentHex: "#a855f7",
  },
  "top-artist": {
    bg: "from-[#4a1232] via-[#211129] to-[#0b0a12]",
    orb1: "bg-rose-500/30",
    orb2: "bg-amber-500/25",
    bar: "bg-gradient-to-r from-rose-400 to-amber-400",
    accentHex: "#f43f5e",
  },
  "top-artists-albums": {
    bg: "from-[#122b59] via-[#111936] to-[#090c14]",
    orb1: "bg-sky-500/30",
    orb2: "bg-indigo-500/30",
    bar: "bg-gradient-to-r from-sky-400 to-indigo-400",
    accentHex: "#38bdf8",
  },
  "top-tracks": {
    bg: "from-[#0d3b36] via-[#0e202b] to-[#090d14]",
    orb1: "bg-emerald-500/25",
    orb2: "bg-cyan-500/25",
    bar: "bg-gradient-to-r from-emerald-400 to-cyan-400",
    accentHex: "#10b981",
  },
  "listening-clock": {
    bg: "from-[#0e2d3b] via-[#131a30] to-[#090b12]",
    orb1: "bg-cyan-500/25",
    orb2: "bg-blue-500/30",
    bar: "bg-gradient-to-r from-cyan-400 to-blue-400",
    accentHex: "#06b6d4",
  },
  "rising-stars": {
    bg: "from-[#3b1d0d] via-[#261410] to-[#0c090b]",
    orb1: "bg-amber-500/30",
    orb2: "bg-orange-500/25",
    bar: "bg-gradient-to-r from-amber-400 to-orange-400",
    accentHex: "#f59e0b",
  },
  loyalty: {
    bg: "from-[#0c3627] via-[#0e1f1e] to-[#080d0d]",
    orb1: "bg-teal-500/25",
    orb2: "bg-emerald-500/25",
    bar: "bg-gradient-to-r from-teal-400 to-emerald-400",
    accentHex: "#14b8a6",
  },
  "musical-eras": {
    bg: "from-[#221652] via-[#131333] to-[#090a14]",
    orb1: "bg-indigo-500/30",
    orb2: "bg-cyan-500/25",
    bar: "bg-gradient-to-r from-indigo-400 to-cyan-400",
    accentHex: "#6366f1",
  },
  "audio-dna": {
    bg: "from-[#3d155c] via-[#1c1033] to-[#0a0914]",
    orb1: "bg-purple-500/30",
    orb2: "bg-pink-500/25",
    bar: "bg-gradient-to-r from-fuchsia-400 to-pink-400",
    accentHex: "#d946ef",
  },
  finale: {
    bg: "from-[#2d1e5e] via-[#16132e] to-[#090910]",
    orb1: "bg-amber-400/20",
    orb2: "bg-violet-500/30",
    bar: "bg-gradient-to-r from-amber-300 via-fuchsia-400 to-violet-400",
    accentHex: "#8b5cf6",
  },
};

interface PlaybackSnapshot {
  currentTrack: Track | null;
  queue: Track[];
  queueIndex: number;
  currentTime: number;
  isPlaying: boolean;
}

interface StorySlideDef {
  id: SlideId;
  coverArtUrl?: string;
  snapshot: LookbackSlideSnapshotData;
  content: ReactNode;
}

const AUTO_ADVANCE_MS = 7500;

function resolveCatalogTrack(
  stat: Pick<LookbackTrackStat, "id" | "title" | "artist" | "track"> | undefined,
  catalog: readonly Track[]
): Track | null {
  if (!stat) return null;
  if (stat.track) return stat.track;
  const byId = catalog.find((t) => t.id === stat.id);
  if (byId) return byId;
  const normTitle = stat.title.trim().toLowerCase();
  const normArtist = stat.artist.trim().toLowerCase();
  return (
    catalog.find(
      (t) =>
        t.title.trim().toLowerCase() === normTitle &&
        t.artist.trim().toLowerCase() === normArtist
    ) ?? null
  );
}

function findTrackForArtist(
  artistName: string | undefined,
  aliases: readonly string[],
  report: LookbackReport,
  catalog: readonly Track[]
): Track | null {
  if (!artistName) return null;
  const names = new Set([artistName, ...aliases].map((n) => n.trim().toLowerCase()));
  for (const st of report.topTracks) {
    if (names.has(st.artist.trim().toLowerCase())) {
      const resolved = resolveCatalogTrack(st, catalog);
      if (resolved) return resolved;
    }
  }
  const byArtist = catalog
    .filter((t) => names.has(t.artist.trim().toLowerCase()))
    .sort((a, b) => (b.plays ?? 0) - (a.plays ?? 0));
  return byArtist[0] ?? null;
}

function resolveSlideSignatureTrack(
  slideId: SlideId,
  report: LookbackReport,
  catalog: readonly Track[],
  recapMixTracks: readonly Track[]
): Track | null {
  const anthem = resolveCatalogTrack(report.topTracks[0], catalog);
  switch (slideId) {
    case "opening":
    case "top-tracks":
    case "listening-clock":
      return anthem ?? recapMixTracks[0] ?? null;
    case "top-artist":
    case "top-artists-albums":
      return (
        findTrackForArtist(
          report.topArtist?.name,
          report.topArtist?.aliases ?? [],
          report,
          catalog
        ) ??
        anthem ??
        recapMixTracks[0] ??
        null
      );
    case "rising-stars": {
      const risingName =
        report.risingStars.newDiscoveries[0]?.name ??
        report.risingStars.rankClimbers[0]?.name;
      return findTrackForArtist(risingName, [], report, catalog) ?? anthem ?? null;
    }
    case "loyalty": {
      const loyal =
        report.loyalty.unbreakableAnthems[0] ?? report.loyalty.mostReplayedTrack;
      if (loyal) {
        const hit =
          catalog.find((t) => t.id === loyal.trackId) ??
          catalog.find(
            (t) =>
              t.title.trim().toLowerCase() === loyal.title.trim().toLowerCase() &&
              t.artist.trim().toLowerCase() === loyal.artist.trim().toLowerCase()
          );
        if (hit) return hit;
      }
      return anthem ?? null;
    }
    case "musical-eras":
    case "audio-dna": {
      const topGenre = report.topGenres[0]?.genre?.toLowerCase();
      if (topGenre) {
        const genreMatch = report.topTracks.find(
          (t) => t.genre?.trim().toLowerCase() === topGenre
        );
        const resolved = resolveCatalogTrack(genreMatch, catalog);
        if (resolved) return resolved;
      }
      return anthem ?? null;
    }
    case "finale":
      return recapMixTracks[0] ?? anthem ?? null;
  }
}

function buildPosterData(report: LookbackReport, seasonName: string): LookbackPosterData {
  return {
    periodLabel: report.periodLabel,
    seasonName,
    totalMinutes: report.totalMinutes,
    totalHours: report.totalHours,
    totalDays: report.totalDays,
    totalPlays: report.totalPlays,
    uniqueArtists: report.uniqueArtists,
    streakDays: report.streakDays,
    avgBpm: report.avgBpm,
    losslessPct: report.losslessPct,
    topCamelotKey: report.topCamelotKey ?? undefined,
    personaTitle: report.persona.title,
    personaTagline: report.persona.tagline,
    topArtist: report.topArtist
      ? {
          name: report.topArtist.name,
          plays: report.topArtist.plays,
          minutes: report.topArtist.minutes,
          coverArtUrl: report.topArtist.coverArtUrl,
        }
      : undefined,
    topArtists: report.topArtists.map((a) => ({
      name: a.name,
      plays: a.plays,
      minutes: a.minutes,
      coverArtUrl: a.coverArtUrl,
    })),
    topTracks: report.topTracks.map((t) => ({
      title: t.title,
      artist: t.artist,
      plays: t.periodPlays,
      durationSecs: t.durationSecs,
      coverArtUrl: t.coverArtUrl,
    })),
    topGenres: report.topGenres.map((g) => ({ genre: g.genre, pct: g.pct })),
    peakBingeDay: report.listeningClock.peakBingeDay,
    fullListenPct: report.loyalty.fullListenPct,
    coverageNote: report.coverageNote,
  };
}

// ============================================================================
// Clean SVG Visualizations (24h Radial Clock + Musical Eras Sparkline)
// ============================================================================

function RadialListeningClockSvg({
  hourBuckets,
  peakHour,
}: {
  hourBuckets: readonly number[];
  peakHour: number;
}) {
  const maxPlays = Math.max(1, ...hourBuckets);
  const cx = 100;
  const cy = 100;
  const innerR = 38;
  const maxBarLen = 40;

  return (
    <svg
      viewBox="0 0 200 200"
      role="img"
      aria-label={`24-hour listening clock peaking at ${formatHourLabel(peakHour)}`}
      data-testid="lookback-radial-clock"
      className="h-44 w-44 drop-shadow-[0_0_24px_rgba(6,182,212,0.28)]"
    >
      <circle cx={cx} cy={cy} r={innerR - 4} fill="rgba(255,255,255,0.04)" stroke="rgba(255,255,255,0.12)" strokeWidth="1" />
      <circle cx={cx} cy={cy} r={innerR + maxBarLen} fill="none" stroke="rgba(255,255,255,0.07)" strokeDasharray="3 4" strokeWidth="1" />
      {hourBuckets.map((count, h) => {
        const angleRad = ((h / 24) * 360 - 90) * (Math.PI / 180);
        const len = count > 0 ? Math.max(6, (count / maxPlays) * maxBarLen) : 3;
        const x1 = cx + Math.cos(angleRad) * innerR;
        const y1 = cy + Math.sin(angleRad) * innerR;
        const x2 = cx + Math.cos(angleRad) * (innerR + len);
        const y2 = cy + Math.sin(angleRad) * (innerR + len);
        const isPeak = h === peakHour && count > 0;
        return (
          <line
            key={h}
            x1={x1.toFixed(1)}
            y1={y1.toFixed(1)}
            x2={x2.toFixed(1)}
            y2={y2.toFixed(1)}
            stroke={isPeak ? "#22d3ee" : count > 0 ? "rgba(125,211,252,0.72)" : "rgba(255,255,255,0.14)"}
            strokeWidth={isPeak ? 5 : 3.2}
            strokeLinecap="round"
          />
        );
      })}
      {/* Cardinal hour labels */}
      <text x={cx} y="14" textAnchor="middle" fill="rgba(255,255,255,0.55)" fontSize="9" fontWeight="700">
        12A
      </text>
      <text x="188" y={cy + 3} textAnchor="middle" fill="rgba(255,255,255,0.55)" fontSize="9" fontWeight="700">
        6A
      </text>
      <text x={cx} y="194" textAnchor="middle" fill="rgba(255,255,255,0.55)" fontSize="9" fontWeight="700">
        12P
      </text>
      <text x="12" y={cy + 3} textAnchor="middle" fill="rgba(255,255,255,0.55)" fontSize="9" fontWeight="700">
        6P
      </text>
      {/* Center peak readout */}
      <text x={cx} y={cy - 4} textAnchor="middle" fill="#67e8f9" fontSize="9" fontWeight="700">
        PEAK
      </text>
      <text x={cx} y={cy + 13} textAnchor="middle" fill="#ffffff" fontSize="15" fontWeight="900">
        {formatHourLabel(peakHour)}
      </text>
    </svg>
  );
}

function MusicalErasSparklineSvg({
  eras,
}: {
  eras: LookbackReport["musicalEras"];
}) {
  const width = 340;
  const height = 112;
  const padX = 24;
  const padY = 18;
  const usableW = width - padX * 2;
  const usableH = height - padY * 2 - 14;

  const points = eras.map((era, idx) => {
    const x =
      eras.length === 1
        ? width / 2
        : padX + (idx / (eras.length - 1)) * usableW;
    const clampedEnergy = Math.max(10, Math.min(100, era.avgEnergy));
    const y = padY + (1 - clampedEnergy / 100) * usableH;
    return { x, y, era };
  });

  const polyline = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const areaPath =
    points.length >= 2
      ? `M ${points[0].x.toFixed(1)},${height - 20} ` +
        points.map((p) => `L ${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ") +
        ` L ${points[points.length - 1].x.toFixed(1)},${height - 20} Z`
      : "";

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label="Musical eras energy and BPM evolution sparkline"
      data-testid="lookback-eras-sparkline"
      className="w-full overflow-visible"
    >
      <defs>
        <linearGradient id="lookbackEraArea" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#818cf8" stopOpacity="0.42" />
          <stop offset="100%" stopColor="#22d3ee" stopOpacity="0.02" />
        </linearGradient>
        <linearGradient id="lookbackEraStroke" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#818cf8" />
          <stop offset="100%" stopColor="#22d3ee" />
        </linearGradient>
      </defs>
      {areaPath && <path d={areaPath} fill="url(#lookbackEraArea)" />}
      {points.length >= 2 && (
        <polyline
          fill="none"
          stroke="url(#lookbackEraStroke)"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={polyline}
        />
      )}
      {points.map((p, idx) => (
        <g key={`${p.era.label}-${idx}`}>
          <circle cx={p.x} cy={p.y} r="4.5" fill="#e0e7ff" stroke="#6366f1" strokeWidth="2" />
          <text
            x={p.x}
            y={height - 4}
            textAnchor="middle"
            fill="rgba(226,232,240,0.72)"
            fontSize="9.5"
            fontWeight="700"
          >
            {p.era.label}
          </text>
        </g>
      ))}
    </svg>
  );
}

// ============================================================================
// WrappedStoryModal — Lookback 2.0 Full-Bleed Atmospheric Story Stage
// ============================================================================

export function WrappedStoryModal({
  open,
  onClose,
  initialPeriod,
}: {
  open: boolean;
  onClose: () => void;
  initialPeriod?: WrappedPeriod;
}) {
  const tracks = useEmifyStore((s) => s.tracks);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const serverConfig = useEmifyStore((s) => s.serverConfig);

  const [period, setPeriod] = useState<WrappedPeriod>(initialPeriod ?? "year");
  const [slide, setSlide] = useState(0);
  const [autoPlay, setAutoPlay] = useState(true);
  const [holdPaused, setHoldPaused] = useState(false);
  const [savingPlaylist, setSavingPlaylist] = useState(false);
  const [exportingPoster, setExportingPoster] = useState(false);
  const [exportingSlide, setExportingSlide] = useState(false);
  const [displayedMinutes, setDisplayedMinutes] = useState(0);
  const [posterTheme, setPosterTheme] = useState<LookbackPosterThemeId>("editorial");
  const [soundtrackEnabled, setSoundtrackEnabled] = useState(false);
  const [openedWhilePlaying, setOpenedWhilePlaying] = useState(false);

  // Smart Soundtrack Snapshot / Restore Refs
  const snapshotRef = useRef<PlaybackSnapshot | null>(null);
  const keepLookbackMixRef = useRef(false);
  const soundtrackTouchedRef = useRef(false);
  const restoredRef = useRef(true);
  const lastPlayedSlideTrackIdRef = useRef<string | null>(null);

  // Pointer Gesture Refs (Tap Left/Right, Hold-to-Pause, Swipe)
  const pointerDownRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const holdTimerRef = useRef<number | null>(null);
  const suppressNextTapRef = useRef(false);

  const report = useMemo(
    () => computeLookbackReport(tracks, period),
    // Re-read playHistory when modal opens or period/tracks change
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tracks, period, open]
  );

  const recapMix = useMemo(() => buildRecapMixPlaylist(tracks, period, 30), [tracks, period]);
  const lookbackMeta = useMemo(() => resolveLookbackThemeMeta(period), [period]);

  const collageUrls = useMemo(
    () =>
      Array.from(
        new Set(
          [
            ...report.topAlbums.map((a) => a.coverArtUrl),
            ...report.topArtists.map((a) => a.coverArtUrl),
            ...report.topTracks.map((t) => t.coverArtUrl),
          ].filter((u): u is string => Boolean(u))
        )
      ).slice(0, 4),
    [report]
  );

  const restorePreLookbackSnapshot = useCallback(() => {
    if (restoredRef.current || !snapshotRef.current) return;
    restoredRef.current = true;

    if (keepLookbackMixRef.current) {
      return;
    }
    if (!soundtrackTouchedRef.current) {
      return;
    }

    const snap = snapshotRef.current;
    const st = useEmifyStore.getState();

    if (snap.isPlaying && snap.currentTrack) {
      if (typeof st.playTrack === "function") {
        st.playTrack(snap.currentTrack, snap.queue, snap.queueIndex);
      }
      if (snap.currentTime > 0 && typeof st.seek === "function") {
        st.seek(snap.currentTime);
      }
      useEmifyStore.setState({
        currentTrack: snap.currentTrack,
        queue: snap.queue,
        queueIndex: snap.queueIndex,
        currentTime: snap.currentTime,
        isPlaying: true,
      });
    } else {
      if (st.isPlaying && typeof st.togglePlay === "function") {
        st.togglePlay();
      }
      useEmifyStore.setState({
        currentTrack: snap.currentTrack,
        queue: snap.queue,
        queueIndex: snap.queueIndex,
        currentTime: snap.currentTime,
        isPlaying: false,
      });
    }
  }, []);

  const handleClose = useCallback(() => {
    restorePreLookbackSnapshot();
    onClose();
  }, [onClose, restorePreLookbackSnapshot]);

  // Snapshot playback state on open; restore on close / unmount
  useEffect(() => {
    if (!open) {
      restorePreLookbackSnapshot();
      return;
    }
    if (initialPeriod) setPeriod(initialPeriod);
    setSlide(0);
    setAutoPlay(true);
    setHoldPaused(false);

    const st = useEmifyStore.getState();
    snapshotRef.current = {
      currentTrack: st.currentTrack,
      queue: [...st.queue],
      queueIndex: st.queueIndex,
      currentTime: st.currentTime,
      isPlaying: st.isPlaying,
    };
    keepLookbackMixRef.current = false;
    soundtrackTouchedRef.current = false;
    restoredRef.current = false;
    lastPlayedSlideTrackIdRef.current = null;

    const alreadyPlaying = Boolean(st.isPlaying);
    setOpenedWhilePlaying(alreadyPlaying);
    // Smart Default Rule: ON when paused/idle, OFF (opt-in) when already playing music
    setSoundtrackEnabled(!alreadyPlaying);

    return () => {
      restorePreLookbackSnapshot();
    };
  }, [open, initialPeriod, restorePreLookbackSnapshot]);

  const handleSaveTopPlaylist = useCallback(async () => {
    const fallbackTracks = report.topTracks
      .map((t) => resolveCatalogTrack(t, tracks))
      .filter((t): t is Track => Boolean(t));
    const mixTracks = recapMix.tracks.length > 0 ? recapMix.tracks : fallbackTracks;
    if (mixTracks.length === 0 || savingPlaylist) return;
    setSavingPlaylist(true);
    try {
      const accountKey = getLocalPlaylistsAccountKey(serverConfig);
      const playlistName = `Gamify ${report.periodLabel} Mix`;
      createLocalPlaylist(accountKey, playlistName, {
        tracks: mixTracks,
        description: `${recapMix.breakdown.mostPlayedCount} anthems · ${recapMix.breakdown.deepCutsCount} deep cuts · ${recapMix.breakdown.discoveryCount} discoveries`,
      });
      const base = serverConfig.companionUrl?.trim();
      if (base) {
        void syncPlaylistsWithCompanion(base, companionAuthHeaders(serverConfig), accountKey);
      }
      notify(
        `Saved "${playlistName}" (${recapMix.breakdown.mostPlayedCount} anthems · ${recapMix.breakdown.deepCutsCount} deep cuts · ${recapMix.breakdown.discoveryCount} discoveries)`,
        { tone: "success" }
      );
    } catch {
      notify("Could not save Lookback mix playlist", { tone: "warning" });
    } finally {
      setSavingPlaylist(false);
    }
  }, [recapMix, report, savingPlaylist, serverConfig, tracks]);

  const handleDownloadPoster = useCallback(async () => {
    if (exportingPoster) return;
    setExportingPoster(true);
    try {
      const posterData = buildPosterData(report, lookbackMeta.seasonName);
      const ok = await downloadLookbackPosterPng(posterData, posterTheme);
      if (ok) {
        const themeLabel =
          LOOKBACK_POSTER_THEMES.find((t) => t.id === posterTheme)?.label ?? posterTheme;
        notify(`Downloaded ${themeLabel} Lookback Poster PNG!`, { tone: "success" });
      } else {
        notify("Could not export Lookback Poster PNG", { tone: "warning" });
      }
    } finally {
      setExportingPoster(false);
    }
  }, [exportingPoster, lookbackMeta.seasonName, posterTheme, report]);

  const SeasonIcon =
    lookbackMeta.iconName === "snowflake"
      ? Snowflake
      : lookbackMeta.iconName === "flower"
        ? Flower2
        : lookbackMeta.iconName === "sun"
          ? Sun
          : lookbackMeta.iconName === "leaf"
            ? Leaf
            : Sparkles;

  // Build Adaptive 10-Slide Story Arc (auto-skips slides lacking data)
  const visibleSlides = useMemo<StorySlideDef[]>(() => {
    const out: StorySlideDef[] = [];
    const maxTrackPlays = Math.max(1, report.topTracks[0]?.periodPlays ?? 1);
    const maxArtistPlays = Math.max(1, report.topArtists[0]?.plays ?? 1);
    const topArtistTrack = findTrackForArtist(
      report.topArtist?.name,
      report.topArtist?.aliases ?? [],
      report,
      tracks
    );
    const totalClockPlays = report.listeningClock.hourBuckets.reduce((sum, n) => sum + n, 0);
    const activeEras = report.musicalEras.filter((e) => e.plays > 0);

    // 1. Opening & Honest Volume (always shown)
    out.push({
      id: "opening",
      coverArtUrl: report.topTracks[0]?.coverArtUrl ?? collageUrls[0],
      snapshot: {
        slideTitle: report.periodLabel,
        eyebrow: "LISTENING VOLUME",
        heroValue: `${report.totalMinutes.toLocaleString()} min`,
        heroSublabel: report.funComparison,
        highlights: [
          `${report.totalPlays.toLocaleString()} plays · ${report.uniqueArtists.toLocaleString()} artists`,
          `${report.totalHours.toLocaleString()} hours of music`,
          ...(report.streakDays > 0 ? [`${report.streakDays}-day listening streak`] : []),
          ...(report.coverageNote ? [report.coverageNote] : []),
        ],
        coverArtUrl: report.topTracks[0]?.coverArtUrl ?? collageUrls[0],
        accentHex: SLIDE_THEME_MAP.opening.accentHex,
        periodLabel: report.periodLabel,
      },
      content: (
        <div data-testid="lookback-slide-opening" className="animate-view-enter flex w-full flex-col items-center gap-3.5 text-center">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-violet-400/35 bg-violet-500/20 px-3.5 py-1 text-[11px] font-bold uppercase tracking-widest text-violet-200 shadow-lg shadow-violet-950/50">
            <Sparkles className="h-3 w-3 text-fuchsia-300" />
            Gamify Lookback · {report.periodLabel}
          </span>

          {report.coverageNote && (
            <div
              data-testid="lookback-coverage-note"
              className="inline-flex items-center gap-1.5 rounded-full border border-sky-400/30 bg-sky-500/15 px-3 py-0.5 text-[10px] font-semibold text-sky-200"
            >
              <Clock className="h-3 w-3 text-sky-300" />
              {report.coverageNote}
            </div>
          )}

          {collageUrls.length > 0 && (
            <div className="flex items-center justify-center -space-x-3 py-1">
              {collageUrls.map((url, idx) => (
                <img
                  key={`${url}-${idx}`}
                  src={url}
                  alt=""
                  className="h-14 w-14 rounded-xl object-cover shadow-xl shadow-black/70 ring-2 ring-[#1c133a] transition-transform duration-500 hover:scale-110"
                  style={{ transform: `rotate(${(idx - 1.5) * 7}deg)` }}
                />
              ))}
            </div>
          )}

          <div className="space-y-1">
            <div className="bg-gradient-to-b from-white via-violet-100 to-fuchsia-300 bg-clip-text text-6xl font-black tracking-tight text-transparent tabular-nums">
              {displayedMinutes.toLocaleString()}
            </div>
            <div className="text-sm font-semibold uppercase tracking-[0.18em] text-violet-200/90">
              minutes of sound
            </div>
          </div>

          <p className="max-w-[320px] text-xs leading-relaxed text-zinc-300">
            {report.funComparison}
          </p>

          <div className="mt-1 grid w-full grid-cols-3 gap-2">
            <div className="rounded-2xl border border-white/[0.15] bg-white/[0.08] px-2.5 py-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.16)] backdrop-blur-xl">
              <div className="text-lg font-extrabold text-white tabular-nums">
                {report.totalPlays.toLocaleString()}
              </div>
              <div className="mt-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-300/80">
                Plays
              </div>
            </div>
            <div className="rounded-2xl border border-white/[0.15] bg-white/[0.08] px-2.5 py-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.16)] backdrop-blur-xl">
              <div className="text-lg font-extrabold text-white tabular-nums">
                {report.uniqueArtists.toLocaleString()}
              </div>
              <div className="mt-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-300/80">
                Artists
              </div>
            </div>
            <div className="rounded-2xl border border-white/[0.15] bg-white/[0.08] px-2.5 py-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.16)] backdrop-blur-xl">
              <div className="text-lg font-extrabold text-white tabular-nums">
                {report.totalHours.toLocaleString()}h
              </div>
              <div className="mt-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-300/80">
                Total Time
              </div>
            </div>
          </div>

          {report.streakDays > 0 && (
            <div className="inline-flex items-center gap-1.5 rounded-full border border-amber-400/30 bg-amber-500/15 px-3 py-1 text-[11px] font-semibold text-amber-200">
              <Flame className="h-3.5 w-3.5 text-amber-400" />
              {report.streakDays}-day listening streak
            </div>
          )}
        </div>
      ),
    });

    // 2. #1 Artist Spotlight (auto-skipped if no topArtist)
    if (report.topArtist) {
      const ta = report.topArtist;
      out.push({
        id: "top-artist",
        coverArtUrl: ta.coverArtUrl ?? topArtistTrack?.coverArtUrl,
        snapshot: {
          slideTitle: "#1 Artist Spotlight",
          eyebrow: "TOP ARTIST",
          heroValue: ta.name,
          heroSublabel: `${ta.plays.toLocaleString()} plays · ${formatDurationCompact(ta.minutes)} · ${ta.sharePct}% share`,
          highlights: [
            ...(topArtistTrack ? [`Top Track: ${topArtistTrack.title}`] : []),
            ...(ta.aliases.length > 0 ? [`Also credited as ${ta.aliases.slice(0, 2).join(", ")}`] : []),
            `${report.uniqueArtists.toLocaleString()} total artists explored`,
          ],
          coverArtUrl: ta.coverArtUrl ?? topArtistTrack?.coverArtUrl,
          accentHex: SLIDE_THEME_MAP["top-artist"].accentHex,
          periodLabel: report.periodLabel,
        },
        content: (
          <div data-testid="lookback-slide-top-artist" className="animate-view-enter flex w-full flex-col items-center gap-4 text-center">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-widest text-rose-300">
              <Crown className="h-3.5 w-3.5 text-amber-300" />
              Your #1 Artist
            </span>

            <div className="relative flex h-36 w-36 items-center justify-center">
              <div
                aria-hidden="true"
                className="absolute inset-0 animate-spin rounded-full border border-white/15 bg-[radial-gradient(circle_at_center,#1b1826_0%,#0b0a12_45%,#181524_47%,#09080f_70%,#1d1a2c_72%,#09080f_100%)] shadow-2xl shadow-rose-950/80 [animation-duration:12s]"
              />
              {ta.coverArtUrl ? (
                <img
                  src={ta.coverArtUrl}
                  alt={ta.name}
                  className="relative z-10 h-28 w-28 rounded-full object-cover shadow-2xl ring-2 ring-rose-400/70"
                />
              ) : (
                <div className="relative z-10 flex h-28 w-28 items-center justify-center rounded-full bg-gradient-to-br from-rose-500/35 to-amber-500/25 text-4xl font-black text-white ring-2 ring-rose-400/50">
                  {ta.name[0]?.toUpperCase() ?? "?"}
                </div>
              )}
              <span className="absolute -bottom-1.5 left-1/2 z-20 -translate-x-1/2 rounded-full bg-gradient-to-r from-rose-500 to-amber-500 px-3 py-0.5 text-[10px] font-black text-white shadow-lg">
                #1
              </span>
            </div>

            <div className="space-y-1.5">
              <div className="line-clamp-2 text-3xl font-black tracking-tight text-white">
                {ta.name}
              </div>
              {ta.aliases.length > 0 && (
                <div className="mx-auto line-clamp-1 max-w-[280px] text-[10px] font-medium text-rose-200/70">
                  Merged with {ta.aliases.slice(0, 2).join(" · ")}
                  {ta.aliases.length > 2 ? ` +${ta.aliases.length - 2}` : ""}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-rose-100/85">
                <span className="font-semibold">{ta.plays.toLocaleString()} plays</span>
                <span>·</span>
                <span>{formatDurationCompact(ta.minutes)}</span>
                <span>·</span>
                <span className="rounded-full bg-rose-500/25 px-2 py-0.5 text-[10px] font-bold text-rose-200">
                  {ta.sharePct}% of plays
                </span>
              </div>
            </div>

            {topArtistTrack && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  soundtrackTouchedRef.current = true;
                  playTrack(topArtistTrack, [topArtistTrack]);
                }}
                className="flex w-full items-center gap-3 rounded-2xl border border-white/15 bg-black/30 p-3 text-left backdrop-blur-md transition hover:border-rose-400/40 hover:bg-white/10"
              >
                <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-rose-500/20">
                  {topArtistTrack.coverArtUrl ? (
                    <img src={topArtistTrack.coverArtUrl} alt="" className="h-full w-full object-cover" />
                  ) : (
                    <Play className="h-4 w-4 fill-white text-white" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-rose-300">
                    Top Track
                  </div>
                  <div className="truncate text-xs font-bold text-white">{topArtistTrack.title}</div>
                </div>
                <Play className="h-4 w-4 shrink-0 text-rose-200" />
              </button>
            )}
          </div>
        ),
      });
    }

    // 3. Top 5 Artists & Top Albums (auto-skipped if both empty)
    if (report.topArtists.length > 0 || report.topAlbums.length > 0) {
      out.push({
        id: "top-artists-albums",
        coverArtUrl: report.topAlbums[0]?.coverArtUrl ?? report.topArtists[0]?.coverArtUrl,
        snapshot: {
          slideTitle: "Top Artists & Albums",
          eyebrow: "ROTATION LEADERS",
          heroValue: `${report.uniqueArtists} Artists`,
          heroSublabel: `${report.uniqueAlbums} albums spun in ${report.periodLabel}`,
          highlights: report.topArtists
            .slice(0, 5)
            .map((a, idx) => `#${idx + 1} ${a.name} · ${formatDurationCompact(a.minutes)}`),
          coverArtUrl: report.topAlbums[0]?.coverArtUrl ?? report.topArtists[0]?.coverArtUrl,
          accentHex: SLIDE_THEME_MAP["top-artists-albums"].accentHex,
          periodLabel: report.periodLabel,
        },
        content: (
          <div data-testid="lookback-slide-top-artists-albums" className="animate-view-enter flex w-full flex-col gap-3 text-left">
            <div className="text-center">
              <div className="text-[11px] font-bold uppercase tracking-widest text-sky-300">
                Top 5 Artists &amp; Albums
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-300">
                {report.uniqueArtists.toLocaleString()} artists · {report.uniqueAlbums.toLocaleString()} albums
              </div>
            </div>

            {report.topArtists.length > 0 && (
              <div className="space-y-2 rounded-2xl border border-white/10 bg-black/25 p-3 backdrop-blur-md">
                {report.topArtists.slice(0, 5).map((a, idx) => {
                  const pct = Math.max(12, Math.round((a.plays / maxArtistPlays) * 100));
                  return (
                    <div key={a.name} className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="w-4 font-mono text-[11px] font-black text-sky-300">
                            {idx + 1}
                          </span>
                          <span className="truncate font-semibold text-white">{a.name}</span>
                        </div>
                        <span className="shrink-0 font-mono text-[10px] text-zinc-300">
                          {a.plays} plays · {formatDurationCompact(a.minutes)}
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-sky-400 to-indigo-400"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {report.topAlbums.length > 0 && (
              <div className="space-y-1.5">
                <div className="px-1 text-[10px] font-bold uppercase tracking-wider text-sky-200/80">
                  Top Albums
                </div>
                <div className="grid grid-cols-4 gap-2">
                  {report.topAlbums.slice(0, 4).map((alb, i) => (
                    <div
                      key={`${alb.name}-${alb.artist}-${i}`}
                      className="rounded-xl border border-white/10 bg-white/[0.06] p-1.5"
                    >
                      <div className="aspect-square w-full overflow-hidden rounded-lg bg-white/10">
                        {alb.coverArtUrl ? (
                          <img src={alb.coverArtUrl} alt={alb.name} className="h-full w-full object-cover" />
                        ) : (
                          <div className="flex h-full w-full items-center justify-center text-zinc-400">
                            <Disc3 className="h-5 w-5" />
                          </div>
                        )}
                      </div>
                      <div className="mt-1 truncate text-[10px] font-bold text-white">{alb.name}</div>
                      <div className="truncate text-[9px] text-zinc-400">{formatDurationCompact(alb.minutes)}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        ),
      });
    }

    // 4. #1 Anthem & Top 5 Tracks (auto-skipped if no topTracks)
    if (report.topTracks.length > 0) {
      const anthem = report.topTracks[0];
      const anthemCatalogTrack = resolveCatalogTrack(anthem, tracks);
      const topTrackQueue = report.topTracks
        .map((t) => resolveCatalogTrack(t, tracks))
        .filter((t): t is Track => Boolean(t));

      out.push({
        id: "top-tracks",
        coverArtUrl: anthem.coverArtUrl,
        snapshot: {
          slideTitle: "#1 Anthem & Top 5",
          eyebrow: "MOST PLAYED TRACKS",
          heroValue: anthem.title,
          heroSublabel: `${anthem.artist} · ${anthem.periodPlays.toLocaleString()} plays`,
          highlights: report.topTracks
            .slice(0, 5)
            .map((t, i) => `#${i + 1} ${t.title} — ${t.artist} (${t.periodPlays}×)`),
          coverArtUrl: anthem.coverArtUrl,
          accentHex: SLIDE_THEME_MAP["top-tracks"].accentHex,
          periodLabel: report.periodLabel,
        },
        content: (
          <div data-testid="lookback-slide-top-tracks" className="animate-view-enter w-full space-y-2.5">
            <div className="text-center">
              <div className="text-[11px] font-bold uppercase tracking-widest text-emerald-300">
                #1 Anthem &amp; Top 5 Tracks
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-400">Tap any track to preview</div>
            </div>

            {/* Highlighted #1 Anthem */}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (anthemCatalogTrack) {
                  soundtrackTouchedRef.current = true;
                  playTrack(anthemCatalogTrack, topTrackQueue.length > 0 ? topTrackQueue : [anthemCatalogTrack]);
                }
              }}
              className="flex w-full items-center gap-3 rounded-2xl border border-emerald-400/35 bg-gradient-to-r from-emerald-500/20 via-teal-500/10 to-transparent p-2.5 text-left transition hover:border-emerald-300/60"
            >
              <div className="h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-white/10 ring-1 ring-emerald-300/40">
                {anthem.coverArtUrl ? (
                  <img src={anthem.coverArtUrl} alt={anthem.title} className="h-full w-full object-cover" />
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-emerald-200">
                    <Disc3 className="h-6 w-6" />
                  </div>
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[10px] font-extrabold uppercase tracking-wider text-emerald-300">
                  #1 Anthem
                </div>
                <div className="truncate text-sm font-black text-white">{anthem.title}</div>
                <div className="truncate text-[11px] text-zinc-300">
                  {anthem.artist} · {anthem.periodPlays.toLocaleString()} plays
                </div>
              </div>
              <Play className="h-4 w-4 shrink-0 fill-emerald-200 text-emerald-200" />
            </button>

            <div className="space-y-1.5">
              {report.topTracks.slice(0, 5).map((t, i) => {
                const pct = Math.max(12, Math.round((t.periodPlays / maxTrackPlays) * 100));
                const resolved = resolveCatalogTrack(t, tracks);
                const isActive = currentTrack?.id === t.id && isPlaying;
                return (
                  <button
                    key={`${t.id}-${i}`}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (resolved) {
                        soundtrackTouchedRef.current = true;
                        playTrack(resolved, topTrackQueue.length > 0 ? topTrackQueue : [resolved]);
                      }
                    }}
                    className="group relative flex w-full items-center gap-2.5 overflow-hidden rounded-xl border border-white/10 bg-white/[0.06] px-2.5 py-1.5 text-left transition hover:border-emerald-400/40 hover:bg-white/[0.1]"
                  >
                    <div
                      className="pointer-events-none absolute inset-y-0 left-0 bg-gradient-to-r from-emerald-500/20 to-cyan-500/5"
                      style={{ width: `${pct}%` }}
                    />
                    <span className="relative z-10 w-4 shrink-0 text-center font-mono text-xs font-black text-emerald-300">
                      {i + 1}
                    </span>
                    <div className="relative z-10 min-w-0 flex-1">
                      <div className="truncate text-xs font-bold text-white">{t.title}</div>
                      <div className="truncate text-[10px] text-zinc-300/80">{t.artist}</div>
                    </div>
                    <span className="relative z-10 shrink-0 rounded-full bg-black/30 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-200">
                      {isActive ? "Playing" : `${t.periodPlays}×`}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ),
      });
    }

    // 5. Listening Clock & Peak Binge Day (auto-skipped if < 5 timestamped plays)
    if (totalClockPlays >= 5) {
      const clock = report.listeningClock;
      const wvw = clock.weekdayVsWeekend;
      out.push({
        id: "listening-clock",
        coverArtUrl: report.topTracks[0]?.coverArtUrl,
        snapshot: {
          slideTitle: "Listening Clock",
          eyebrow: clock.chronotype.toUpperCase(),
          heroValue: formatHourLabel(clock.peakHour),
          heroSublabel: `Peak listening hour · ${clock.chronotype}`,
          highlights: [
            ...(clock.peakBingeDay
              ? [
                  `Peak Marathon Day: ${clock.peakBingeDay.dateIso} (${clock.peakBingeDay.minutes}m · ${clock.peakBingeDay.plays} plays)`,
                ]
              : []),
            `Weekdays: ${wvw.weekdayTopGenre ?? "Mixed"}${wvw.weekdayAvgBpm ? ` · ${wvw.weekdayAvgBpm} BPM` : ""}`,
            `Weekends: ${wvw.weekendTopGenre ?? "Mixed"}${wvw.weekendAvgBpm ? ` · ${wvw.weekendAvgBpm} BPM` : ""}`,
          ],
          coverArtUrl: report.topTracks[0]?.coverArtUrl,
          accentHex: SLIDE_THEME_MAP["listening-clock"].accentHex,
          periodLabel: report.periodLabel,
        },
        content: (
          <div data-testid="lookback-slide-listening-clock" className="animate-view-enter flex w-full flex-col items-center gap-3 text-center">
            <div>
              <div className="text-[11px] font-bold uppercase tracking-widest text-cyan-300">
                Listening Clock &amp; Peak Day
              </div>
              <div className="mt-1 inline-flex items-center gap-1.5 rounded-full border border-cyan-400/30 bg-cyan-500/15 px-3 py-0.5 text-[11px] font-bold text-cyan-200">
                <Clock className="h-3 w-3" />
                {clock.chronotype}
              </div>
            </div>

            <RadialListeningClockSvg hourBuckets={clock.hourBuckets} peakHour={clock.peakHour} />

            {/* Weekday vs Weekend vibe shift */}
            <div className="grid w-full grid-cols-2 gap-2 text-left">
              <div className="rounded-xl border border-white/10 bg-black/25 p-2.5 backdrop-blur-md">
                <div className="text-[9px] font-bold uppercase tracking-wider text-zinc-400">
                  Weekday ({wvw.weekdayPlays})
                </div>
                <div className="mt-0.5 truncate text-xs font-bold text-white">
                  {wvw.weekdayTopGenre ?? "Varied"}
                </div>
                <div className="mt-0.5 font-mono text-[10px] text-cyan-200">
                  {wvw.weekdayAvgBpm ? `${wvw.weekdayAvgBpm} BPM avg` : "Steady flow"}
                </div>
              </div>
              <div className="rounded-xl border border-white/10 bg-black/25 p-2.5 backdrop-blur-md">
                <div className="text-[9px] font-bold uppercase tracking-wider text-zinc-400">
                  Weekend ({wvw.weekendPlays})
                </div>
                <div className="mt-0.5 truncate text-xs font-bold text-white">
                  {wvw.weekendTopGenre ?? "Varied"}
                </div>
                <div className="mt-0.5 font-mono text-[10px] text-sky-200">
                  {wvw.weekendAvgBpm ? `${wvw.weekendAvgBpm} BPM avg` : "Weekend groove"}
                </div>
              </div>
            </div>

            {clock.peakBingeDay && (
              <div className="flex w-full items-center justify-between rounded-2xl border border-cyan-400/25 bg-cyan-500/10 px-3.5 py-2.5 text-left">
                <div>
                  <div className="text-[10px] font-bold uppercase tracking-wider text-cyan-300">
                    Peak Marathon Day
                  </div>
                  <div className="text-sm font-black text-white">{clock.peakBingeDay.dateIso}</div>
                </div>
                <div className="text-right font-mono text-xs text-cyan-100">
                  <div className="font-bold">{formatDurationCompact(clock.peakBingeDay.minutes)}</div>
                  <div className="text-[10px] text-cyan-200/80">{clock.peakBingeDay.plays} plays</div>
                </div>
              </div>
            )}
          </div>
        ),
      });
    }

    // 6. Rising Stars & New Discoveries (auto-skipped if both lists empty)
    if (
      report.risingStars.newDiscoveries.length > 0 ||
      report.risingStars.rankClimbers.length > 0
    ) {
      const leadRising =
        report.risingStars.newDiscoveries[0]?.name ??
        report.risingStars.rankClimbers[0]?.name ??
        "Fresh Sound";
      const risingCover =
        report.risingStars.newDiscoveries[0]?.coverArtUrl ??
        report.risingStars.rankClimbers[0]?.coverArtUrl;

      out.push({
        id: "rising-stars",
        coverArtUrl: risingCover,
        snapshot: {
          slideTitle: "Rising Stars",
          eyebrow: "NEW & CLIMBING",
          heroValue: leadRising,
          heroSublabel: `${report.risingStars.newDiscoveries.length} new discoveries · ${report.risingStars.rankClimbers.length} rank climbers`,
          highlights: [
            ...report.risingStars.newDiscoveries
              .slice(0, 3)
              .map((d) => `NEW: ${d.name} (${d.plays} plays)`),
            ...report.risingStars.rankClimbers
              .slice(0, 2)
              .map((c) => `+${c.deltaRank} ${c.name} (#${c.prevRank} → #${c.currentRank})`),
          ],
          coverArtUrl: risingCover,
          accentHex: SLIDE_THEME_MAP["rising-stars"].accentHex,
          periodLabel: report.periodLabel,
        },
        content: (
          <div data-testid="lookback-slide-rising-stars" className="animate-view-enter flex w-full flex-col gap-3 text-left">
            <div className="text-center">
              <div className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-widest text-amber-300">
                <TrendingUp className="h-3.5 w-3.5" />
                Rising Stars &amp; Discoveries
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-300">
                Fresh artists &amp; biggest movers in {report.periodLabel.toLowerCase()}
              </div>
            </div>

            {report.risingStars.newDiscoveries.length > 0 && (
              <div className="space-y-1.5 rounded-2xl border border-white/10 bg-black/25 p-3 backdrop-blur-md">
                <div className="text-[10px] font-bold uppercase tracking-wider text-amber-300">
                  New Discoveries
                </div>
                {report.risingStars.newDiscoveries.slice(0, 3).map((d) => (
                  <div key={d.name} className="flex items-center justify-between gap-2 text-xs">
                    <span className="truncate font-semibold text-white">{d.name}</span>
                    <span className="shrink-0 rounded-full bg-amber-500/20 px-2 py-0.5 font-mono text-[10px] font-bold text-amber-200">
                      NEW · {d.plays}×
                    </span>
                  </div>
                ))}
              </div>
            )}

            {report.risingStars.rankClimbers.length > 0 && (
              <div className="space-y-1.5 rounded-2xl border border-white/10 bg-black/25 p-3 backdrop-blur-md">
                <div className="text-[10px] font-bold uppercase tracking-wider text-orange-300">
                  Biggest Rank Climbers
                </div>
                {report.risingStars.rankClimbers.slice(0, 3).map((c) => (
                  <div key={c.name} className="flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0">
                      <div className="truncate font-semibold text-white">{c.name}</div>
                      <div className="text-[10px] text-zinc-400">
                        #{c.prevRank} → #{c.currentRank} · {c.plays} plays
                      </div>
                    </div>
                    <span className="shrink-0 rounded-full bg-emerald-500/20 px-2 py-0.5 font-mono text-[10px] font-black text-emerald-300">
                      +{c.deltaRank}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ),
      });
    }

    // 7. Unbreakable Anthems & Loyalty (auto-skipped if outcomeSampleCount < 5)
    if (report.loyalty.outcomeSampleCount >= 5) {
      const pct = Math.max(0, Math.min(100, report.loyalty.fullListenPct ?? 0));
      const ringRadius = 40;
      const circumference = 2 * Math.PI * ringRadius;
      const dashOffset = circumference * (1 - pct / 100);

      out.push({
        id: "loyalty",
        coverArtUrl:
          report.loyalty.unbreakableAnthems[0]?.coverArtUrl ??
          report.loyalty.mostReplayedTrack?.coverArtUrl,
        snapshot: {
          slideTitle: "Unbreakable Anthems",
          eyebrow: "LISTENER LOYALTY",
          heroValue: `${pct}%`,
          heroSublabel: `Full-listen completion across ${report.loyalty.outcomeSampleCount} tracked plays`,
          highlights: [
            ...report.loyalty.unbreakableAnthems
              .slice(0, 3)
              .map((a) => `${a.title} — ${a.fullListenPct}% complete (${a.plays}×)`),
            ...(report.loyalty.mostReplayedTrack
              ? [`Replay Champion: ${report.loyalty.mostReplayedTrack.title}`]
              : []),
          ],
          coverArtUrl: report.loyalty.unbreakableAnthems[0]?.coverArtUrl,
          accentHex: SLIDE_THEME_MAP.loyalty.accentHex,
          periodLabel: report.periodLabel,
        },
        content: (
          <div data-testid="lookback-slide-loyalty" className="animate-view-enter flex w-full flex-col items-center gap-3 text-center">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-widest text-teal-300">
              <ShieldCheck className="h-3.5 w-3.5" />
              Unbreakable Anthems &amp; Loyalty
            </span>

            {/* Full-listen completion ring */}
            <div className="relative flex h-28 w-28 items-center justify-center">
              <svg viewBox="0 0 100 100" className="h-full w-full -rotate-90">
                <circle
                  cx="50"
                  cy="50"
                  r={ringRadius}
                  fill="none"
                  stroke="rgba(255,255,255,0.12)"
                  strokeWidth="8"
                />
                <circle
                  cx="50"
                  cy="50"
                  r={ringRadius}
                  fill="none"
                  stroke="#2dd4bf"
                  strokeWidth="8"
                  strokeLinecap="round"
                  strokeDasharray={circumference}
                  strokeDashoffset={dashOffset}
                />
              </svg>
              <div className="absolute inset-0 flex flex-col items-center justify-center">
                <span className="text-2xl font-black text-white tabular-nums">{pct}%</span>
                <span className="text-[9px] font-bold uppercase tracking-wider text-teal-200">
                  Full Listens
                </span>
              </div>
            </div>

            {report.loyalty.unbreakableAnthems.length > 0 && (
              <div className="w-full space-y-1.5 rounded-2xl border border-white/10 bg-black/25 p-3 text-left backdrop-blur-md">
                <div className="text-[10px] font-bold uppercase tracking-wider text-teal-300">
                  Zero-Skip Favorites
                </div>
                {report.loyalty.unbreakableAnthems.slice(0, 3).map((item) => (
                  <div key={item.trackId} className="flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0">
                      <div className="truncate font-semibold text-white">{item.title}</div>
                      <div className="truncate text-[10px] text-zinc-400">{item.artist}</div>
                    </div>
                    <span className="shrink-0 rounded-full bg-teal-500/20 px-2 py-0.5 font-mono text-[10px] font-bold text-teal-200">
                      {item.fullListenPct}% · {item.plays}×
                    </span>
                  </div>
                ))}
              </div>
            )}

            {report.loyalty.mostReplayedTrack && (
              <div className="flex w-full items-center justify-between rounded-2xl border border-emerald-400/25 bg-emerald-500/10 px-3.5 py-2.5 text-left">
                <div className="min-w-0">
                  <div className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-emerald-300">
                    <Repeat className="h-3 w-3" /> Replay Champion
                  </div>
                  <div className="truncate text-xs font-bold text-white">
                    {report.loyalty.mostReplayedTrack.title}
                  </div>
                  <div className="truncate text-[10px] text-zinc-300">
                    {report.loyalty.mostReplayedTrack.artist}
                  </div>
                </div>
                <span className="shrink-0 font-mono text-xs font-black text-emerald-200">
                  {report.loyalty.mostReplayedTrack.replays > 0
                    ? `${report.loyalty.mostReplayedTrack.replays} replays`
                    : `${report.loyalty.mostReplayedTrack.plays}×`}
                </span>
              </div>
            )}
          </div>
        ),
      });
    }

    // 8. Musical Eras / Sound Evolution (auto-skipped if < 2 active eras)
    if (activeEras.length >= 2) {
      out.push({
        id: "musical-eras",
        coverArtUrl: report.topAlbums[0]?.coverArtUrl ?? report.topTracks[0]?.coverArtUrl,
        snapshot: {
          slideTitle: "Musical Eras",
          eyebrow: "SOUND EVOLUTION",
          heroValue: `${activeEras.length} Eras`,
          heroSublabel: activeEras
            .slice(-3)
            .map((e) => `${e.label}: ${e.topGenre ?? `${e.avgEnergy}% energy`}`)
            .join(" · "),
          highlights: activeEras
            .slice(-4)
            .map(
              (e) =>
                `${e.label} · ${e.topGenre ?? "Mixed"} · ${e.avgBpm ? `${e.avgBpm} BPM` : `${e.avgEnergy}% energy`}`
            ),
          coverArtUrl: report.topAlbums[0]?.coverArtUrl,
          accentHex: SLIDE_THEME_MAP["musical-eras"].accentHex,
          periodLabel: report.periodLabel,
        },
        content: (
          <div data-testid="lookback-slide-musical-eras" className="animate-view-enter flex w-full flex-col gap-3 text-left">
            <div className="text-center">
              <div className="text-[11px] font-bold uppercase tracking-widest text-indigo-300">
                Musical Eras &amp; Sound Evolution
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-300">
                How your tempo &amp; energy shifted across {activeEras.length} chapters
              </div>
            </div>

            <div className="rounded-2xl border border-white/10 bg-black/30 p-3 backdrop-blur-md">
              <MusicalErasSparklineSvg eras={activeEras.slice(-6)} />
            </div>

            <div className="grid grid-cols-2 gap-2">
              {activeEras.slice(-4).map((era) => (
                <div
                  key={era.label}
                  className="rounded-xl border border-white/10 bg-white/[0.06] px-2.5 py-2"
                >
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="font-mono font-bold text-indigo-300">{era.label}</span>
                    <span className="text-zinc-400">{era.plays} plays</span>
                  </div>
                  <div className="mt-0.5 truncate text-xs font-bold text-white">
                    {era.topGenre ?? "Eclectic"}
                  </div>
                  <div className="mt-0.5 font-mono text-[10px] text-cyan-200">
                    {era.avgBpm ? `${era.avgBpm} BPM` : `${era.avgEnergy}% energy`}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ),
      });
    }

    // 9. Audio DNA & Listening Persona (always shown)
    out.push({
      id: "audio-dna",
      coverArtUrl: report.topArtist?.coverArtUrl ?? report.topTracks[0]?.coverArtUrl,
      snapshot: {
        slideTitle: "Listening Persona",
        eyebrow: "AUDIO DNA",
        heroValue: report.persona.title,
        heroSublabel: report.persona.tagline,
        highlights: [
          ...report.persona.evidencePills,
          ...(report.topCamelotKey ? [`Harmonic Center: ${report.topCamelotKey}`] : []),
          `${report.losslessPct}% Lossless purity`,
        ],
        coverArtUrl: report.topArtist?.coverArtUrl,
        accentHex: report.persona.badgeColor || SLIDE_THEME_MAP["audio-dna"].accentHex,
        periodLabel: report.periodLabel,
      },
      content: (
        <div data-testid="lookback-slide-audio-dna" className="animate-view-enter flex w-full flex-col items-center gap-3 text-center">
          <span className="text-[11px] font-bold uppercase tracking-widest text-fuchsia-300">
            Audio DNA &amp; Listening Persona
          </span>

          <div
            className="w-full rounded-2xl border border-white/20 bg-gradient-to-br from-fuchsia-500/20 via-purple-500/15 to-transparent px-4 py-3.5 shadow-lg"
            style={{ borderColor: `${report.persona.badgeColor}66` }}
          >
            <div className="text-2xl font-black tracking-tight text-white">
              {report.persona.title}
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-zinc-200">
              {report.persona.tagline}
            </p>
            <div className="mt-2.5 flex flex-wrap justify-center gap-1.5">
              {report.persona.evidencePills.map((pill) => (
                <span
                  key={pill}
                  className="rounded-full border border-white/15 bg-white/10 px-2.5 py-0.5 text-[10px] font-semibold text-fuchsia-100"
                >
                  {pill}
                </span>
              ))}
            </div>
          </div>

          <div className="grid w-full grid-cols-3 gap-2 text-center">
            <div className="rounded-xl border border-white/10 bg-white/[0.06] px-2 py-2.5">
              <div className="text-xs font-black text-white tabular-nums">
                {report.bpmSweetSpot
                  ? `${report.bpmSweetSpot.min}–${report.bpmSweetSpot.max}`
                  : report.avgBpm > 0
                    ? `${report.avgBpm}`
                    : "—"}
              </div>
              <div className="mt-0.5 text-[9px] uppercase tracking-wider text-zinc-400">
                BPM Sweet Spot
              </div>
            </div>
            <div className="rounded-xl border border-white/10 bg-white/[0.06] px-2 py-2.5">
              <div className="text-xs font-black text-cyan-300 tabular-nums">
                {report.topCamelotKey ?? "—"}
              </div>
              <div className="mt-0.5 text-[9px] uppercase tracking-wider text-zinc-400">
                Camelot Key
              </div>
            </div>
            <div className="rounded-xl border border-white/10 bg-white/[0.06] px-2 py-2.5">
              <div className="text-xs font-black text-emerald-300 tabular-nums">
                {report.losslessPct}%
              </div>
              <div className="mt-0.5 text-[9px] uppercase tracking-wider text-zinc-400">
                Lossless
              </div>
            </div>
          </div>

          {report.topGenres.length > 0 && (
            <div className="w-full space-y-1.5 rounded-2xl border border-white/10 bg-black/25 p-3 text-left backdrop-blur-md">
              <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                <span>Top Genres</span>
                <span className="inline-flex items-center gap-1 text-rose-300">
                  <Heart className="h-3 w-3 fill-rose-400 text-rose-400" /> {report.lovedCount} loved
                </span>
              </div>
              {report.topGenres.slice(0, 3).map((g) => (
                <div key={g.genre} className="space-y-0.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="truncate font-semibold text-white">{g.genre}</span>
                    <span className="font-mono text-[10px] text-fuchsia-300">{g.pct}%</span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-fuchsia-400 to-pink-400"
                      style={{ width: `${Math.max(8, g.pct)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ),
    });

    // 10. Finale & Poster Studio (always shown)
    out.push({
      id: "finale",
      coverArtUrl: report.topArtist?.coverArtUrl ?? collageUrls[0],
      snapshot: {
        slideTitle: `${report.periodLabel} Finale`,
        eyebrow: report.persona.title,
        heroValue: `${report.totalMinutes.toLocaleString()} min`,
        heroSublabel: `${report.totalPlays.toLocaleString()} plays · ${report.uniqueArtists} artists`,
        highlights: [
          ...(report.topArtist ? [`#1 Artist: ${report.topArtist.name}`] : []),
          ...(report.topTracks[0] ? [`#1 Anthem: ${report.topTracks[0].title}`] : []),
          `Persona: ${report.persona.title}`,
        ],
        coverArtUrl: report.topArtist?.coverArtUrl ?? collageUrls[0],
        accentHex: SLIDE_THEME_MAP.finale.accentHex,
        periodLabel: report.periodLabel,
      },
      content: (
        <div data-testid="lookback-slide-finale" className="animate-view-enter flex w-full flex-col items-center gap-2.5 text-center">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-0.5 text-[10px] font-bold uppercase tracking-widest backdrop-blur-md ${lookbackMeta.badgeBorderClass} ${lookbackMeta.badgeBgClass} ${lookbackMeta.accentTextClass}`}
          >
            <SeasonIcon className={`h-3 w-3 ${lookbackMeta.iconColorClass}`} />
            {lookbackMeta.seasonName} · {report.periodLabel}
          </span>

          {/* Compact Summary Keepsake Card */}
          <div className="lookback-keepsake-card w-full rounded-2xl border border-white/20 bg-white/[0.06] p-3 text-left backdrop-blur-2xl">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="flex items-baseline gap-1.5">
                  <span className="text-2xl font-black text-white tabular-nums">
                    {report.totalMinutes.toLocaleString()}
                  </span>
                  <span className={`text-xs font-bold ${lookbackMeta.accentTextClass}`}>min</span>
                </div>
                <div className="text-[10px] text-zinc-300 tabular-nums">
                  {report.totalPlays.toLocaleString()} plays · {report.uniqueArtists} artists
                </div>
              </div>
              <span className="rounded-full border border-white/20 bg-white/10 px-2.5 py-1 text-[10px] font-bold text-white">
                {report.persona.title}
              </span>
            </div>

            <div className="mt-2.5 grid grid-cols-3 gap-1.5">
              <div className="rounded-xl border border-white/10 bg-black/25 px-2 py-1.5">
                <div className="text-[9px] uppercase text-zinc-400">#1 Artist</div>
                <div className="truncate text-[11px] font-bold text-white">
                  {report.topArtist?.name ?? "—"}
                </div>
              </div>
              <div className="rounded-xl border border-white/10 bg-black/25 px-2 py-1.5">
                <div className="text-[9px] uppercase text-zinc-400">#1 Anthem</div>
                <div className="truncate text-[11px] font-bold text-white">
                  {report.topTracks[0]?.title ?? "—"}
                </div>
              </div>
              <div className="rounded-xl border border-white/10 bg-black/25 px-2 py-1.5">
                <div className="text-[9px] uppercase text-zinc-400">Audio DNA</div>
                <div className="truncate text-[11px] font-bold text-white tabular-nums">
                  {report.avgBpm > 0 ? `${report.avgBpm} BPM` : `${report.losslessPct}% HQ`}
                </div>
              </div>
            </div>
          </div>

          {/* 4-Theme Poster PNG Studio Picker */}
          <div className="w-full space-y-1.5 text-left">
            <div className="flex items-center justify-between px-0.5 text-[10px] font-bold uppercase tracking-wider text-zinc-300">
              <span>Poster Studio Theme</span>
              <span className="text-violet-300">1080×1920 PNG</span>
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {LOOKBACK_POSTER_THEMES.map((t) => {
                const selected = posterTheme === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    data-testid={`lookback-poster-theme-${t.id}`}
                    aria-pressed={selected}
                    onClick={(e) => {
                      e.stopPropagation();
                      setPosterTheme(t.id);
                    }}
                    className={`flex flex-col items-center gap-1 rounded-xl border p-1.5 text-center transition ${
                      selected
                        ? "border-white bg-white/15 ring-2 ring-violet-400/70"
                        : "border-white/15 bg-black/25 hover:border-white/35"
                    }`}
                  >
                    <div
                      className="h-9 w-full rounded-lg border border-white/15 shadow-inner"
                      style={{ background: t.previewGradient }}
                    />
                    <span className="w-full truncate text-[9px] font-bold text-white">
                      {t.label.split(" ")[0]}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Finale Action Bar */}
          <div className="flex w-full flex-col gap-2 pt-0.5">
            <div className="flex w-full gap-2">
              <button
                type="button"
                data-testid="lookback-play-mix-btn"
                disabled={recapMix.tracks.length === 0 && report.topTracks.length === 0}
                onClick={(e) => {
                  e.stopPropagation();
                  const fallbackTracks = report.topTracks
                    .map((t) => resolveCatalogTrack(t, tracks))
                    .filter((t): t is Track => Boolean(t));
                  const mixTracks = recapMix.tracks.length > 0 ? recapMix.tracks : fallbackTracks;
                  if (mixTracks.length > 0) {
                    keepLookbackMixRef.current = true;
                    soundtrackTouchedRef.current = true;
                    playTrack(mixTracks[0], mixTracks);
                    notify(`Playing ${report.periodLabel} Mix (${mixTracks.length} tracks)`, {
                      tone: "success",
                    });
                  }
                }}
                className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-gradient-to-r ${lookbackMeta.pillGradientClass} px-3 py-2.5 text-xs font-bold text-white shadow-lg shadow-black/40 transition hover:brightness-110 active:scale-[0.98] disabled:opacity-40`}
              >
                <Play className="h-3.5 w-3.5 fill-current" /> Play Lookback Mix
              </button>
              <button
                type="button"
                data-testid="lookback-save-mix-btn"
                disabled={savingPlaylist || (recapMix.tracks.length === 0 && report.topTracks.length === 0)}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleSaveTopPlaylist();
                }}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-white/20 bg-white/[0.10] px-3 py-2.5 text-xs font-semibold text-white backdrop-blur-md transition hover:bg-white/[0.18] active:scale-[0.98] disabled:opacity-40"
              >
                <ListPlus className="h-3.5 w-3.5" /> Save Mix
              </button>
            </div>
            <button
              type="button"
              data-testid="lookback-download-poster-btn"
              disabled={exportingPoster}
              onClick={(e) => {
                e.stopPropagation();
                void handleDownloadPoster();
              }}
              className="relative inline-flex w-full items-center justify-center gap-1.5 overflow-hidden rounded-xl border border-white/30 bg-white/95 px-3.5 py-2.5 text-xs font-bold text-black shadow-lg shadow-black/35 transition hover:bg-white active:scale-[0.99] disabled:opacity-60"
            >
              <Download className="h-3.5 w-3.5 text-violet-700" />
              <span>{exportingPoster ? "Rendering Poster..." : "Download Lookback Poster PNG"}</span>
            </button>
          </div>
        </div>
      ),
    });

    return out;
  }, [
    SeasonIcon,
    collageUrls,
    currentTrack?.id,
    displayedMinutes,
    exportingPoster,
    handleDownloadPoster,
    handleSaveTopPlaylist,
    isPlaying,
    lookbackMeta,
    playTrack,
    posterTheme,
    recapMix.tracks,
    report,
    savingPlaylist,
    tracks,
  ]);

  const totalSlides = visibleSlides.length;
  const safeSlideIdx = Math.max(0, Math.min(slide, totalSlides - 1));
  const activeSlide = visibleSlides[safeSlideIdx];
  const activeSlideId = activeSlide?.id ?? "opening";
  const theme = SLIDE_THEME_MAP[activeSlideId] ?? SLIDE_THEME_MAP.opening;
  const ambientCoverUrl =
    activeSlide?.coverArtUrl ??
    report.topArtist?.coverArtUrl ??
    report.topTracks[0]?.coverArtUrl ??
    collageUrls[0];

  // Clamp slide index if adaptive slide count shrinks on period change
  useEffect(() => {
    if (slide >= totalSlides && totalSlides > 0) {
      setSlide(totalSlides - 1);
    }
  }, [slide, totalSlides]);

  // Smooth count-up animation for hero minutes on Slide 0
  useEffect(() => {
    if (!open || safeSlideIdx !== 0) {
      setDisplayedMinutes(report.totalMinutes);
      return;
    }
    const target = report.totalMinutes;
    if (target <= 0) {
      setDisplayedMinutes(0);
      return;
    }
    let raf = 0;
    const start = performance.now();
    const durationMs = 700;
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / durationMs);
      const eased = 1 - Math.pow(1 - p, 3);
      setDisplayedMinutes(Math.round(target * eased));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [open, safeSlideIdx, report.totalMinutes]);

  // Smart Slide-Aware Soundtrack: play active slide's signature track at chorus offset
  useEffect(() => {
    if (!open || !soundtrackEnabled) return;
    if (keepLookbackMixRef.current) return;

    const sigTrack = resolveSlideSignatureTrack(
      activeSlideId,
      report,
      tracks,
      recapMix.tracks
    );
    if (!sigTrack) return;
    if (sigTrack.id === lastPlayedSlideTrackIdRef.current) return;

    lastPlayedSlideTrackIdRef.current = sigTrack.id;
    soundtrackTouchedRef.current = true;

    const st = useEmifyStore.getState();
    const duration = sigTrack.durationSecs > 0 ? sigTrack.durationSecs : 180;
    const chorusOffset = Math.round(Math.min(35, duration * 0.28));

    if (typeof st.playTrack === "function") {
      st.playTrack(sigTrack, [sigTrack]);
    }
    if (chorusOffset > 0 && typeof st.seek === "function") {
      st.seek(chorusOffset);
    }
  }, [open, soundtrackEnabled, activeSlideId, report, tracks, recapMix.tracks]);

  // Auto-advance timer (pauses when holdPaused or autoPlay is off)
  useEffect(() => {
    if (!open || !autoPlay || holdPaused || safeSlideIdx >= totalSlides - 1) return;
    const id = window.setTimeout(() => {
      setSlide((s) => Math.min(totalSlides - 1, s + 1));
    }, AUTO_ADVANCE_MS);
    return () => window.clearTimeout(id);
  }, [open, autoPlay, holdPaused, safeSlideIdx, period, totalSlides]);

  // Keyboard navigation (capture phase for Space isolation)
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") handleClose();
      else if (e.key === "ArrowRight") setSlide((s) => Math.min(totalSlides - 1, s + 1));
      else if (e.key === "ArrowLeft") setSlide((s) => Math.max(0, s - 1));
      else if (e.key === " " || e.code === "Space") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setAutoPlay((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, handleClose, totalSlides]);

  // Clear hold timer on unmount
  useEffect(() => {
    return () => {
      if (holdTimerRef.current !== null) {
        window.clearTimeout(holdTimerRef.current);
      }
    };
  }, []);

  if (!open || !activeSlide) return null;

  const handleToggleSoundtrack = () => {
    const next = !soundtrackEnabled;
    setSoundtrackEnabled(next);
    if (!next) {
      lastPlayedSlideTrackIdRef.current = null;
      const st = useEmifyStore.getState();
      if (soundtrackTouchedRef.current && st.isPlaying && typeof st.togglePlay === "function") {
        st.togglePlay();
      }
    } else {
      lastPlayedSlideTrackIdRef.current = null;
    }
  };

  const handleSaveCurrentSlidePng = async () => {
    if (exportingSlide) return;
    setExportingSlide(true);
    try {
      const ok = await downloadLookbackSlidePng(activeSlide.snapshot);
      if (ok) {
        notify(`Saved "${activeSlide.snapshot.slideTitle}" slide PNG!`, { tone: "success" });
      } else {
        notify("Could not export slide PNG", { tone: "warning" });
      }
    } finally {
      setExportingSlide(false);
    }
  };

  const isInteractiveTarget = (target: EventTarget | null): boolean => {
    if (!(target instanceof Element)) return false;
    return Boolean(
      target.closest("button, a, input, select, textarea, [role='button'], [data-no-stage-tap='true']")
    );
  };

  const handleStagePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (isInteractiveTarget(e.target)) return;
    pointerDownRef.current = { x: e.clientX, y: e.clientY, time: Date.now() };
    suppressNextTapRef.current = false;
    if (holdTimerRef.current !== null) window.clearTimeout(holdTimerRef.current);
    holdTimerRef.current = window.setTimeout(() => {
      setHoldPaused(true);
      suppressNextTapRef.current = true;
    }, 180);
  };

  const handleStagePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    if (holdPaused) {
      setHoldPaused(false);
      pointerDownRef.current = null;
      return;
    }
    const down = pointerDownRef.current;
    pointerDownRef.current = null;
    if (!down) return;

    const dx = e.clientX - down.x;
    const dy = e.clientY - down.y;
    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      suppressNextTapRef.current = true;
      if (dx < 0) {
        setSlide((s) => Math.min(totalSlides - 1, s + 1));
      } else {
        setSlide((s) => Math.max(0, s - 1));
      }
    }
  };

  const handleStagePointerCancel = () => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    setHoldPaused(false);
    pointerDownRef.current = null;
  };

  const handleStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (suppressNextTapRef.current) {
      suppressNextTapRef.current = false;
      return;
    }
    if (isInteractiveTarget(e.target)) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const relX = (e.clientX - rect.left) / rect.width;
    if (relX < 0.28) {
      setSlide((s) => Math.max(0, s - 1));
    } else {
      setSlide((s) => Math.min(totalSlides - 1, s + 1));
    }
  };

  const modal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Gamify Lookback Story"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
      className="fixed inset-0 z-[9990] flex items-center justify-center overflow-hidden bg-[#06070d]/95 p-0 backdrop-blur-2xl sm:p-4"
    >
      {/* Full-Viewport Living Atmospheric Backdrop */}
      {ambientCoverUrl && (
        <img
          key={`viewport-bg-${ambientCoverUrl}`}
          src={ambientCoverUrl}
          alt=""
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 h-full w-full scale-110 object-cover opacity-35 blur-3xl saturate-150 transition-opacity duration-700"
        />
      )}
      <div
        aria-hidden="true"
        className={`pointer-events-none fixed inset-0 bg-gradient-to-b ${theme.bg} opacity-75 transition-colors duration-700`}
      />
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden">
        <LookbackSceneLayer tier={lookbackMeta.tier} />
      </div>

      {/* Crisp Glass Story Stage (100dvh on mobile, max-w-[460px] on desktop) */}
      <div
        data-dark-overlay="true"
        data-lookback-tier={lookbackMeta.tier}
        data-testid="lookback-story-stage"
        onPointerDown={handleStagePointerDown}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerCancel}
        onPointerLeave={handleStagePointerCancel}
        onClick={handleStageClick}
        className="lookback-banner-shell relative z-10 flex h-[100dvh] w-full max-w-[460px] flex-col justify-between overflow-hidden rounded-none border-white/[0.18] bg-[#0a0b14]/75 p-4 shadow-[0_24px_80px_rgba(0,0,0,0.85),inset_0_1px_0_rgba(255,255,255,0.22)] backdrop-blur-3xl transition-all duration-500 sm:h-[680px] sm:max-h-[92dvh] sm:rounded-[28px] sm:border sm:p-5"
      >
        {/* Inner ambient glow orbs */}
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute -right-20 -top-20 h-64 w-64 rounded-full blur-3xl transition-colors duration-700 ${theme.orb1}`}
        />
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute -bottom-24 -left-20 h-72 w-72 rounded-full blur-3xl transition-colors duration-700 ${theme.orb2}`}
        />

        {/* Top Progress Segments + Controls */}
        <div className="relative z-20 space-y-2.5">
          <div className="flex gap-1">
            {visibleSlides.map((s, idx) => (
              <button
                key={s.id}
                type="button"
                aria-label={`Go to slide ${idx + 1}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setSlide(idx);
                }}
                className="h-1 flex-1 overflow-hidden rounded-full bg-white/15"
              >
                <div
                  className={`h-full rounded-full ${
                    idx < safeSlideIdx
                      ? `${theme.bar} w-full`
                      : idx === safeSlideIdx
                        ? `${theme.bar} w-full transition-all duration-500`
                        : "w-0"
                  }`}
                />
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-1.5">
            {/* Period Switcher */}
            <div className="flex gap-0.5 rounded-full border border-white/10 bg-black/40 p-0.5 text-[10px] backdrop-blur-md">
              {(["month", "season", "year", "all"] as WrappedPeriod[]).map((p) => (
                <button
                  key={p}
                  type="button"
                  data-testid={`lookback-period-${p}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPeriod(p);
                    setSlide(0);
                    lastPlayedSlideTrackIdRef.current = null;
                  }}
                  className={`rounded-full px-2 py-1 font-semibold capitalize transition ${
                    period === p
                      ? "bg-white text-black shadow-sm"
                      : "text-zinc-300 hover:text-white"
                  }`}
                >
                  {p === "all" ? "All-Time" : p}
                </button>
              ))}
            </div>

            {/* Right Control Cluster */}
            <div className="flex items-center gap-1">
              {/* Smart Soundtrack Toggle */}
              <button
                type="button"
                data-testid="lookback-soundtrack-toggle"
                aria-pressed={soundtrackEnabled}
                aria-label={soundtrackEnabled ? "Mute Lookback soundtrack" : "Enable Lookback soundtrack"}
                title={
                  soundtrackEnabled
                    ? "Soundtrack ON (click to mute)"
                    : openedWhilePlaying
                      ? "Your music is playing — click to opt-in to Lookback Soundtrack"
                      : "Enable Lookback Soundtrack"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  handleToggleSoundtrack();
                }}
                className={`inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-[10px] font-bold backdrop-blur-md transition ${
                  soundtrackEnabled
                    ? "bg-fuchsia-500/30 text-fuchsia-100 ring-1 ring-fuchsia-400/60 shadow-[0_0_14px_rgba(217,70,239,0.35)]"
                    : openedWhilePlaying
                      ? "animate-pulse bg-violet-500/20 text-violet-100 ring-1 ring-violet-400/60 shadow-[0_0_14px_rgba(139,92,246,0.4)] hover:bg-violet-500/35"
                      : "bg-white/10 text-zinc-300 hover:bg-white/20"
                }`}
              >
                {soundtrackEnabled ? (
                  <Volume2 className="h-3.5 w-3.5 text-fuchsia-200" />
                ) : openedWhilePlaying ? (
                  <Music2 className="h-3.5 w-3.5 text-violet-200" />
                ) : (
                  <VolumeX className="h-3.5 w-3.5 text-zinc-400" />
                )}
                <span>♪ Soundtrack</span>
              </button>

              {/* Per-Slide Save PNG */}
              <button
                type="button"
                data-testid="lookback-save-slide-btn"
                disabled={exportingSlide}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleSaveCurrentSlidePng();
                }}
                aria-label="Save current slide as PNG"
                title="Save this slide as 1080×1920 PNG"
                className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-zinc-200 backdrop-blur-md transition hover:bg-white/20 disabled:opacity-50"
              >
                <Camera className="h-3.5 w-3.5" />
              </button>

              {/* Auto-Advance Pause / Resume */}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setAutoPlay((v) => !v);
                }}
                aria-label={autoPlay ? "Pause story auto-advance" : "Resume story auto-advance"}
                title={autoPlay ? "Pause auto-advance (Space)" : "Resume auto-advance (Space)"}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-zinc-200 backdrop-blur-md transition hover:bg-white/20"
              >
                {autoPlay && !holdPaused ? (
                  <Pause className="h-3.5 w-3.5" />
                ) : (
                  <Play className="h-3.5 w-3.5" />
                )}
              </button>

              {/* Close */}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleClose();
                }}
                aria-label="Close Lookback"
                className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-zinc-200 backdrop-blur-md transition hover:bg-white/20"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>

        {/* Active Slide Content */}
        <div className="relative z-20 flex flex-1 items-center justify-center overflow-y-auto py-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {activeSlide.content}
        </div>

        {/* Bottom Prev / Next Navigation */}
        <div className="relative z-20 flex items-center justify-between pt-1">
          <button
            type="button"
            disabled={safeSlideIdx === 0}
            onClick={(e) => {
              e.stopPropagation();
              setSlide((s) => Math.max(0, s - 1));
            }}
            aria-label="Previous slide"
            className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/10 px-3.5 py-1.5 text-xs font-medium text-white backdrop-blur-md transition hover:bg-white/20 disabled:opacity-30"
          >
            <ChevronLeft className="h-3.5 w-3.5" /> Prev
          </button>
          <span data-testid="lookback-slide-counter" className="font-mono text-[11px] text-zinc-400">
            {safeSlideIdx + 1} / {totalSlides}
          </span>
          <button
            type="button"
            disabled={safeSlideIdx === totalSlides - 1}
            onClick={(e) => {
              e.stopPropagation();
              setSlide((s) => Math.min(totalSlides - 1, s + 1));
            }}
            aria-label="Next slide"
            className="inline-flex items-center gap-1 rounded-full bg-white px-3.5 py-1.5 text-xs font-bold text-black shadow-md transition hover:bg-zinc-200 disabled:opacity-30"
          >
            Next <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modal, document.body);
  }
  return modal;
}
