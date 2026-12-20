import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronLeft,
  ChevronRight,
  Crown,
  Disc3,
  Download,
  Flame,
  Flower2,
  Heart,
  Leaf,
  ListPlus,
  Pause,
  Play,
  Snowflake,
  Sparkles,
  Sun,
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
import { buildRecapMixPlaylist, resolveLookbackThemeMeta } from "../lib/seasonalRecap";
import { LookbackSceneLayer } from "./LookbackSceneLayer";
import { ACCENT_PALETTES, loadAccentColor, loadThemeMode } from "../lib/themeManager";
import type { Track } from "../types/music";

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
          : "Press play on a few tracks to start building your Wrapped story!";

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

const SLIDE_THEMES = [
  {
    bg: "from-[#28165c] via-[#171235] to-[#0a0b14]",
    orb1: "bg-fuchsia-500/30",
    orb2: "bg-violet-500/30",
    accent: "text-violet-300",
    bar: "bg-gradient-to-r from-violet-400 to-fuchsia-400",
  },
  {
    bg: "from-[#4a1232] via-[#211129] to-[#0b0a12]",
    orb1: "bg-rose-500/30",
    orb2: "bg-amber-500/25",
    accent: "text-rose-300",
    bar: "bg-gradient-to-r from-rose-400 to-amber-400",
  },
  {
    bg: "from-[#0d3b36] via-[#0e202b] to-[#090d14]",
    orb1: "bg-emerald-500/25",
    orb2: "bg-cyan-500/25",
    accent: "text-emerald-300",
    bar: "bg-gradient-to-r from-emerald-400 to-cyan-400",
  },
  {
    bg: "from-[#122b59] via-[#111936] to-[#090c14]",
    orb1: "bg-sky-500/30",
    orb2: "bg-indigo-500/30",
    accent: "text-sky-300",
    bar: "bg-gradient-to-r from-sky-400 to-indigo-400",
  },
  {
    bg: "from-[#3d155c] via-[#1c1033] to-[#0a0914]",
    orb1: "bg-purple-500/30",
    orb2: "bg-pink-500/25",
    accent: "text-fuchsia-300",
    bar: "bg-gradient-to-r from-fuchsia-400 to-pink-400",
  },
  {
    bg: "from-[#2d1e5e] via-[#16132e] to-[#090910]",
    orb1: "bg-amber-400/20",
    orb2: "bg-violet-500/30",
    accent: "text-amber-300",
    bar: "bg-gradient-to-r from-amber-300 via-fuchsia-400 to-violet-400",
  },
];

const AUTO_ADVANCE_MS = 7500;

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
  const [savingPlaylist, setSavingPlaylist] = useState(false);
  const [displayedMinutes, setDisplayedMinutes] = useState(0);
  const [topArtistRevealed, setTopArtistRevealed] = useState(false);

  const stats = useMemo(() => computeWrappedStats(tracks, period), [tracks, period]);
  const recapMix = useMemo(() => buildRecapMixPlaylist(tracks, period, 30), [tracks, period]);
  const collageUrls = useMemo(
    () =>
      Array.from(
        new Set(
          [
            ...stats.topAlbums.map((a) => a.coverArtUrl),
            ...stats.topArtists.map((a) => a.coverArtUrl),
            ...stats.topTracks.map((t) => t.coverArtUrl),
          ].filter((u): u is string => Boolean(u))
        )
      ).slice(0, 4),
    [stats]
  );
  const totalSlides = SLIDE_THEMES.length;

  useEffect(() => {
    if (!open) return;
    if (initialPeriod) setPeriod(initialPeriod);
    setSlide(0);
    setAutoPlay(true);
    setTopArtistRevealed(false);
  }, [open, initialPeriod]);

  // Smooth count-up animation for hero minutes on Slide 0
  useEffect(() => {
    if (!open || slide !== 0) {
      setDisplayedMinutes(stats.totalMinutes);
      return;
    }
    const target = stats.totalMinutes;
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
  }, [open, slide, stats.totalMinutes]);

  useEffect(() => {
    if (!open || !autoPlay || slide >= totalSlides - 1) return;
    const id = window.setTimeout(() => {
      setSlide((s) => Math.min(totalSlides - 1, s + 1));
    }, AUTO_ADVANCE_MS);
    return () => window.clearTimeout(id);
  }, [open, autoPlay, slide, period, totalSlides]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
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
  }, [open, onClose, totalSlides]);

  if (!open) return null;

  const theme = SLIDE_THEMES[slide] ?? SLIDE_THEMES[0];
  const lookbackMeta = resolveLookbackThemeMeta(period);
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
  const maxTrackPlays = Math.max(1, stats.topTracks[0]?.plays ?? 1);

  const handleDownloadPng = async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 1080;
    canvas.height = 1920;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const themeMode = loadThemeMode();
    const isLight = themeMode === "light";
    const isOled = themeMode === "oled";
    const accent = ACCENT_PALETTES[loadAccentColor()] ?? ACCENT_PALETTES.violet;

    const loadImgSafe = (src?: string): Promise<HTMLImageElement | null> =>
      new Promise((resolve) => {
        if (!src) {
          resolve(null);
          return;
        }
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = src;
      });

    // Base fill tailored to active theme (Dark / OLED / Light)
    ctx.fillStyle = isLight ? "#f4f5fa" : isOled ? "#000000" : "#090a12";
    ctx.fillRect(0, 0, 1080, 1920);

    // Preload top album mosaic, #1 artist art, and Top 5 track thumbnails in parallel
    const [mosaicRaw, artistImg, ...trackImgs] = await Promise.all([
      Promise.all(collageUrls.slice(0, 4).map(loadImgSafe)),
      loadImgSafe(stats.topArtist?.coverArtUrl),
      ...stats.topTracks.slice(0, 5).map((t) => loadImgSafe(t.coverArtUrl)),
    ]);
    const loadedCovers = mosaicRaw.filter((im): im is HTMLImageElement => Boolean(im));

    // Full-bleed blurred 2x2 album-art prism mosaic
    if (loadedCovers.length > 0) {
      ctx.save();
      ctx.filter = "blur(80px) saturate(1.7)";
      ctx.globalAlpha = isLight ? 0.32 : isOled ? 0.34 : 0.52;
      loadedCovers.forEach((img, idx) => {
        const col = idx % 2;
        const row = Math.floor(idx / 2);
        ctx.drawImage(img, col * 540 - 80, row * 960 - 80, 700, 1120);
      });
      ctx.restore();
    }

    // Theme-aware frosted readability veil
    const veil = ctx.createLinearGradient(0, 0, 1080, 1920);
    if (isLight) {
      veil.addColorStop(0, "rgba(255,255,255,0.58)");
      veil.addColorStop(0.5, "rgba(244,245,250,0.72)");
      veil.addColorStop(1, "rgba(235,237,246,0.92)");
    } else if (isOled) {
      veil.addColorStop(0, "rgba(255,255,255,0.05)");
      veil.addColorStop(0.4, "rgba(0,0,0,0.72)");
      veil.addColorStop(1, "rgba(0,0,0,0.94)");
    } else {
      veil.addColorStop(0, "rgba(255,255,255,0.09)");
      veil.addColorStop(0.4, "rgba(11,12,20,0.55)");
      veil.addColorStop(1, "rgba(8,9,16,0.88)");
    }
    ctx.fillStyle = veil;
    ctx.fillRect(0, 0, 1080, 1920);

    // Diagonal prismatic glass refraction light streaks
    ctx.save();
    ctx.translate(540, 420);
    ctx.rotate((-24 * Math.PI) / 180);
    const streak = ctx.createLinearGradient(-700, 0, 700, 0);
    streak.addColorStop(0, "rgba(255,255,255,0)");
    streak.addColorStop(0.45, isLight ? "rgba(255,255,255,0.38)" : "rgba(255,255,255,0.07)");
    streak.addColorStop(0.55, accent.soft);
    streak.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = streak;
    ctx.fillRect(-800, -140, 1600, 260);
    ctx.restore();

    // Helper: draw true multi-layer frosted glass card with specular top-edge sheen
    const drawGlassCard = (x: number, y: number, w: number, h: number, r = 34) => {
      ctx.save();
      ctx.shadowColor = isLight ? "rgba(15,23,42,0.10)" : "rgba(0,0,0,0.55)";
      ctx.shadowBlur = 36;
      ctx.shadowOffsetY = 14;
      ctx.fillStyle = isLight
        ? "rgba(255,255,255,0.72)"
        : isOled
          ? "rgba(255,255,255,0.06)"
          : "rgba(255,255,255,0.085)";
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, r);
      ctx.fill();
      ctx.restore();

      // Subtle inner vertical glass sheen
      const sheen = ctx.createLinearGradient(x, y, x, y + h);
      sheen.addColorStop(0, isLight ? "rgba(255,255,255,0.55)" : "rgba(255,255,255,0.12)");
      sheen.addColorStop(0.35, "rgba(255,255,255,0)");
      ctx.fillStyle = sheen;
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, r);
      ctx.fill();

      // Crisp glass border
      ctx.strokeStyle = isLight ? "rgba(15,23,42,0.10)" : "rgba(255,255,255,0.18)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, r);
      ctx.stroke();

      // Top specular highlight edge
      const topSpec = ctx.createLinearGradient(x + 40, y, x + w - 40, y);
      topSpec.addColorStop(0, "rgba(255,255,255,0)");
      topSpec.addColorStop(0.5, isLight ? "rgba(255,255,255,0.9)" : "rgba(255,255,255,0.45)");
      topSpec.addColorStop(1, "rgba(255,255,255,0)");
      ctx.strokeStyle = topSpec;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(x + r, y + 1);
      ctx.lineTo(x + w - r, y + 1);
      ctx.stroke();
    };

    const textPrimary = isLight ? "#0f172a" : "#ffffff";
    const textMuted = isLight ? "#475569" : "#b4b4c4";
    const accentLabel = isLight ? accent.lightText[300] : accent.scale[300];

    // Draw Top Album Covers tilted fan collage in top-right corner
    loadedCovers.slice(0, 3).forEach((img, idx) => {
      ctx.save();
      const cx = 770 + idx * 54;
      const cy = 230 + (idx % 2) * 32;
      ctx.translate(cx, cy);
      ctx.rotate(((idx - 1) * 8 * Math.PI) / 180);
      ctx.shadowColor = "rgba(0,0,0,0.55)";
      ctx.shadowBlur = 32;
      ctx.beginPath();
      ctx.roundRect(-86, -86, 172, 172, 26);
      ctx.clip();
      ctx.drawImage(img, -86, -86, 172, 172);
      ctx.restore();
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(((idx - 1) * 8 * Math.PI) / 180);
      ctx.strokeStyle = isLight ? "rgba(255,255,255,0.85)" : "rgba(255,255,255,0.35)";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.roundRect(-86, -86, 172, 172, 26);
      ctx.stroke();
      ctx.restore();
    });

    // Header glass pill badge
    ctx.fillStyle = isLight ? accent.soft : "rgba(255,255,255,0.1)";
    ctx.beginPath();
    ctx.roundRect(72, 84, 560, 56, 28);
    ctx.fill();
    ctx.strokeStyle = isLight ? accent.hex : "rgba(255,255,255,0.22)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = accentLabel;
    ctx.font = "bold 28px system-ui, -apple-system, sans-serif";
    ctx.fillText(`✦  GAMIFY LOOKBACK · ${stats.periodLabel.toUpperCase()}`, 100, 122);

    // Hero Minutes
    ctx.fillStyle = textPrimary;
    ctx.font = "900 138px system-ui, -apple-system, sans-serif";
    ctx.fillText(`${stats.totalMinutes.toLocaleString()}`, 76, 290);
    ctx.fillStyle = accentLabel;
    ctx.font = "700 40px system-ui, -apple-system, sans-serif";
    ctx.fillText(`minutes of sound (${stats.totalDays} days)`, 80, 355);

    ctx.fillStyle = textMuted;
    ctx.font = "500 32px system-ui, -apple-system, sans-serif";
    ctx.fillText(
      `${stats.totalPlays.toLocaleString()} plays · ${stats.uniqueArtists} artists · ${stats.uniqueTracks} tracks`,
      80,
      415
    );

    // #1 Top Artist Frosted Glass Card with Vinyl Disc + Portrait
    drawGlassCard(72, 476, 936, 236, 36);
    if (stats.topArtist) {
      // Vinyl disc
      const vx = 188;
      const vy = 594;
      ctx.save();
      ctx.fillStyle = "#111018";
      ctx.beginPath();
      ctx.arc(vx, vy, 82, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "rgba(255,255,255,0.18)";
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(vx, vy, 66, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(255,255,255,0.08)";
      ctx.stroke();
      if (artistImg) {
        ctx.beginPath();
        ctx.arc(vx, vy, 58, 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(artistImg, vx - 58, vy - 58, 116, 116);
      }
      ctx.restore();

      ctx.fillStyle = accentLabel;
      ctx.font = "800 26px system-ui, -apple-system, sans-serif";
      ctx.fillText("#1 TOP ARTIST", 306, 545);
      ctx.fillStyle = textPrimary;
      ctx.font = "900 62px system-ui, -apple-system, sans-serif";
      ctx.fillText(stats.topArtist.name.slice(0, 20), 306, 616);
      ctx.fillStyle = textMuted;
      ctx.font = "500 30px system-ui, -apple-system, sans-serif";
      ctx.fillText(
        `${stats.topArtist.plays.toLocaleString()} plays · ${formatDurationCompact(stats.topArtist.minutes)}`,
        306,
        668
      );
    }

    // Top 5 Tracks Frosted Glass Card with Album Thumbnails & Glass Bars
    drawGlassCard(72, 748, 936, 560, 36);
    ctx.fillStyle = accentLabel;
    ctx.font = "800 26px system-ui, -apple-system, sans-serif";
    ctx.fillText("TOP 5 ANTHEMS", 112, 810);

    const topTrackMax = Math.max(1, stats.topTracks[0]?.plays ?? 1);
    stats.topTracks.slice(0, 5).forEach((t, i) => {
      const rowY = 842 + i * 90;
      const pct = Math.max(0.14, (t.plays ?? 1) / topTrackMax);

      // Subtle glass bar behind row
      ctx.fillStyle = isLight ? accent.soft : "rgba(255,255,255,0.05)";
      ctx.beginPath();
      ctx.roundRect(108, rowY, Math.round(860 * pct), 72, 18);
      ctx.fill();

      // Track thumbnail
      const tImg = trackImgs[i];
      if (tImg) {
        ctx.save();
        ctx.beginPath();
        ctx.roundRect(122, rowY + 8, 56, 56, 12);
        ctx.clip();
        ctx.drawImage(tImg, 122, rowY + 8, 56, 56);
        ctx.restore();
      } else {
        ctx.fillStyle = accent.soft;
        ctx.beginPath();
        ctx.roundRect(122, rowY + 8, 56, 56, 12);
        ctx.fill();
      }

      ctx.fillStyle = accentLabel;
      ctx.font = "900 32px system-ui, -apple-system, sans-serif";
      ctx.fillText(`${i + 1}`, 196, rowY + 46);

      ctx.fillStyle = textPrimary;
      ctx.font = "700 31px system-ui, -apple-system, sans-serif";
      ctx.fillText(t.title.slice(0, 26), 240, rowY + 34);

      ctx.fillStyle = textMuted;
      ctx.font = "500 25px system-ui, -apple-system, sans-serif";
      ctx.fillText(`${t.artist.slice(0, 24)} · ${t.plays ?? 0} plays`, 240, rowY + 62);
    });

    // Audio Aura Frosted Glass Card with Glowing Radial Aura Orb + Pill Chips
    drawGlassCard(72, 1344, 936, 360, 36);

    // Glowing Aura Orb on the right
    const ox = 865;
    const oy = 1524;
    const auraOrb = ctx.createRadialGradient(ox, oy, 16, ox, oy, 125);
    auraOrb.addColorStop(0, accent.hex);
    auraOrb.addColorStop(0.55, accent.glow);
    auraOrb.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = auraOrb;
    ctx.beginPath();
    ctx.arc(ox, oy, 125, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = isLight ? "rgba(15,23,42,0.12)" : "rgba(255,255,255,0.28)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(ox, oy, 68, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = accentLabel;
    ctx.font = "800 26px system-ui, -apple-system, sans-serif";
    ctx.fillText("SONIC AURA", 112, 1410);
    ctx.fillStyle = textPrimary;
    ctx.font = "900 56px system-ui, -apple-system, sans-serif";
    ctx.fillText(stats.personality, 112, 1482);

    ctx.fillStyle = textMuted;
    ctx.font = "600 30px system-ui, -apple-system, sans-serif";
    const genreLine = stats.topGenres.slice(0, 3).map((g) => g.genre).join(" · ") || "Eclectic Mix";
    ctx.fillText(genreLine.slice(0, 34), 112, 1546);

    // Glass metric pills
    const pills = [
      `${stats.avgBpm} BPM`,
      `${stats.losslessPct}% Lossless`,
      `${stats.lovedCount} Loved`,
    ];
    let px = 112;
    for (const label of pills) {
      ctx.font = "700 25px system-ui, -apple-system, sans-serif";
      const tw = ctx.measureText(label).width;
      const pw = tw + 40;
      ctx.fillStyle = isLight ? "rgba(15,23,42,0.07)" : "rgba(255,255,255,0.10)";
      ctx.beginPath();
      ctx.roundRect(px, 1590, pw, 54, 27);
      ctx.fill();
      ctx.strokeStyle = isLight ? "rgba(15,23,42,0.10)" : "rgba(255,255,255,0.20)";
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.fillStyle = textPrimary;
      ctx.fillText(label, px + 20, 1626);
      px += pw + 16;
    }

    // Footer
    ctx.fillStyle = textMuted;
    ctx.font = "600 28px system-ui, -apple-system, sans-serif";
    ctx.fillText("gamify · music.nodemi.nl", 80, 1840);

    const url = canvas.toDataURL("image/png");
    const a = document.createElement("a");
    a.href = url;
    a.download = `gamify-lookback-${period}.png`;
    a.click();
    notify("Downloaded Gamify Lookback PNG poster!", { tone: "success" });
  };

  const handleSaveTopPlaylist = async () => {
    const mixTracks = recapMix.tracks.length > 0 ? recapMix.tracks : stats.topTracks;
    if (mixTracks.length === 0 || savingPlaylist) return;
    setSavingPlaylist(true);
    try {
      const accountKey = getLocalPlaylistsAccountKey(serverConfig);
      const playlistName = `Gamify ${stats.periodLabel} Mix`;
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
      notify("Could not save Wrapped mix playlist", { tone: "warning" });
    } finally {
      setSavingPlaylist(false);
    }
  };

  const slides = [
    // Slide 0: Hero Listening Time with Visual Album Collage & Animated Count-Up
    (
      <div key="s0" className="animate-view-enter flex w-full flex-col items-center gap-3.5 text-center">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-violet-400/35 bg-violet-500/20 px-3.5 py-1 text-[11px] font-bold uppercase tracking-widest text-violet-200 shadow-lg shadow-violet-950/50">
          <Sparkles className="h-3 w-3 text-fuchsia-300" />
          Gamify Lookback · {stats.periodLabel}
        </span>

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

        <p className="max-w-[300px] text-xs leading-relaxed text-zinc-300">
          {stats.funComparison}
        </p>

        <div className="mt-1 grid w-full grid-cols-3 gap-2">
          <div className="rounded-2xl border border-white/[0.15] bg-white/[0.08] px-2.5 py-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.16)] backdrop-blur-xl">
            <div className="text-lg font-extrabold text-white tabular-nums">
              {stats.totalPlays.toLocaleString()}
            </div>
            <div className="mt-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-300/80">
              Plays
            </div>
          </div>
          <div className="rounded-2xl border border-white/[0.15] bg-white/[0.08] px-2.5 py-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.16)] backdrop-blur-xl">
            <div className="text-lg font-extrabold text-white tabular-nums">
              {stats.uniqueArtists.toLocaleString()}
            </div>
            <div className="mt-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-300/80">
              Artists
            </div>
          </div>
          <div className="rounded-2xl border border-white/[0.15] bg-white/[0.08] px-2.5 py-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.16)] backdrop-blur-xl">
            <div className="text-lg font-extrabold text-white tabular-nums">
              {stats.totalHours.toLocaleString()}h
            </div>
            <div className="mt-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-300/80">
              Total Time
            </div>
          </div>
        </div>

        {stats.streakDays > 0 && (
          <div className="inline-flex items-center gap-1.5 rounded-full border border-amber-400/30 bg-amber-500/15 px-3 py-1 text-[11px] font-semibold text-amber-200">
            <Flame className="h-3.5 w-3.5 text-amber-400" />
            {stats.streakDays}-day listening streak
          </div>
        )}
      </div>
    ),

    // Slide 1: #1 Top Artist + Top 5 Podium
    (
      <div key="s1" className="flex w-full flex-col items-center gap-3.5 text-center">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-widest text-rose-300">
          <Crown className="h-3.5 w-3.5 text-amber-300" />
          Your #1 Top Artist
        </span>

        <button
          type="button"
          onClick={() => setTopArtistRevealed(true)}
          className="group relative flex h-32 w-32 items-center justify-center focus:outline-none"
          title={topArtistRevealed ? stats.topArtist?.name : "Tap to reveal your #1 artist!"}
        >
          {/* Spinning vinyl disc behind artist portrait */}
          <div
            aria-hidden="true"
            className="absolute inset-0 animate-spin rounded-full border border-white/15 bg-[radial-gradient(circle_at_center,#1b1826_0%,#0b0a12_45%,#181524_47%,#09080f_70%,#1d1a2c_72%,#09080f_100%)] shadow-2xl shadow-rose-950/80 [animation-duration:12s]"
          />
          {!topArtistRevealed && stats.topArtist ? (
            <div className="relative z-10 flex h-24 w-24 flex-col items-center justify-center rounded-full bg-gradient-to-br from-rose-500/90 to-amber-500/90 text-white shadow-xl ring-2 ring-white/30 transition group-hover:scale-105">
              <Sparkles className="h-5 w-5 animate-pulse" />
              <span className="mt-0.5 text-[10px] font-black uppercase tracking-wider">Tap to Reveal</span>
            </div>
          ) : stats.topArtist?.coverArtUrl ? (
            <img
              src={stats.topArtist.coverArtUrl}
              alt={stats.topArtist.name}
              className="relative z-10 h-24 w-24 rounded-full object-cover shadow-2xl ring-2 ring-rose-400/70 transition-transform duration-500 group-hover:scale-105"
            />
          ) : (
            <div className="relative z-10 flex h-24 w-24 items-center justify-center rounded-full bg-gradient-to-br from-rose-500/30 to-amber-500/20 text-3xl font-black text-white ring-2 ring-rose-400/50">
              {stats.topArtist?.name?.[0]?.toUpperCase() ?? "?"}
            </div>
          )}
          <span className="absolute -bottom-1.5 left-1/2 z-20 -translate-x-1/2 rounded-full bg-gradient-to-r from-rose-500 to-amber-500 px-2.5 py-0.5 text-[10px] font-black text-white shadow-lg">
            #1
          </span>
        </button>

        <div className="space-y-1">
          <div className="line-clamp-1 text-2xl font-black tracking-tight text-white">
            {!topArtistRevealed && stats.topArtist
              ? "Who ruled your speakers?"
              : (stats.topArtist?.name ?? "Start listening!")}
          </div>
          {stats.topArtist && (
            <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-rose-100/85">
              <span className="font-semibold">{stats.topArtist.plays.toLocaleString()} plays</span>
              <span>·</span>
              <span>{formatDurationCompact(stats.topArtist.minutes)}</span>
              {stats.topArtist.sharePct && stats.topArtist.sharePct >= 3 && (
                <>
                  <span>·</span>
                  <span className="rounded-full bg-rose-500/25 px-2 py-0.5 text-[10px] font-bold text-rose-200">
                    {stats.topArtist.sharePct}% of plays
                  </span>
                </>
              )}
            </div>
          )}
        </div>

        {stats.topArtists.length > 1 && (
          <div className="mt-1 w-full space-y-1.5 rounded-2xl border border-white/10 bg-black/25 p-2.5 text-left backdrop-blur-md">
            <div className="px-1 text-[10px] font-bold uppercase tracking-wider text-zinc-400">
              Rounding Out Your Top 5
            </div>
            {stats.topArtists.slice(1, 5).map((a, idx) => (
              <div
                key={a.name}
                className="flex items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="w-4 font-mono text-[11px] font-bold text-rose-300/80">
                    {idx + 2}
                  </span>
                  {a.coverArtUrl ? (
                    <img
                      src={a.coverArtUrl}
                      alt=""
                      className="h-6 w-6 shrink-0 rounded-full object-cover ring-1 ring-white/15"
                    />
                  ) : (
                    <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-white/10 text-[10px] font-bold text-zinc-300">
                      {a.name[0]?.toUpperCase()}
                    </div>
                  )}
                  <span className="truncate font-semibold text-white">{a.name}</span>
                </div>
                <span className="shrink-0 font-mono text-[11px] text-zinc-400">
                  {formatDurationCompact(a.minutes)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    ),

    // Slide 2: Top 5 Tracks with Cover Art, Play Bars & Instant Play
    (
      <div key="s2" className="w-full space-y-2.5">
        <div className="text-center">
          <div className="text-[11px] font-bold uppercase tracking-widest text-emerald-300">
            Your Top 5 Tracks
          </div>
          <div className="mt-0.5 text-[11px] text-zinc-400">Tap any track to play it now</div>
        </div>

        <div className="space-y-2">
          {stats.topTracks.map((t, i) => {
            const pct = Math.max(12, Math.round(((t.plays ?? 0) / maxTrackPlays) * 100));
            const isActive = currentTrack?.id === t.id && isPlaying;
            return (
              <button
                key={t.id}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  playTrack(t, stats.topTracks);
                }}
                className="group relative flex w-full items-center gap-2.5 overflow-hidden rounded-xl border border-white/10 bg-white/[0.06] p-2 text-left transition hover:border-emerald-400/40 hover:bg-white/[0.1]"
              >
                {/* Proportional background bar */}
                <div
                  className="pointer-events-none absolute inset-y-0 left-0 bg-gradient-to-r from-emerald-500/20 to-cyan-500/5 transition-all"
                  style={{ width: `${pct}%` }}
                />

                <span className="relative z-10 w-4 shrink-0 text-center font-mono text-xs font-black text-emerald-300">
                  {i + 1}
                </span>

                <div className="relative z-10 h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-white/10 ring-1 ring-white/15">
                  {t.coverArtUrl ? (
                    <img src={t.coverArtUrl} alt="" className="h-full w-full object-cover" />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-zinc-400">
                      <Disc3 className="h-4 w-4" />
                    </div>
                  )}
                  <div className="absolute inset-0 flex items-center justify-center bg-black/45 opacity-0 transition group-hover:opacity-100">
                    {isActive ? (
                      <Pause className="h-4 w-4 fill-white text-white" />
                    ) : (
                      <Play className="h-4 w-4 fill-white text-white" />
                    )}
                  </div>
                </div>

                <div className="relative z-10 min-w-0 flex-1">
                  <div className="truncate text-xs font-bold text-white">{t.title}</div>
                  <div className="truncate text-[11px] text-zinc-300/80">{t.artist}</div>
                </div>

                <span className="relative z-10 shrink-0 rounded-full bg-black/30 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-200">
                  {(t.plays ?? 0).toLocaleString()} plays
                </span>
              </button>
            );
          })}
          {stats.topTracks.length === 0 && (
            <div className="py-12 text-center text-xs text-zinc-400">
              No plays recorded in this period yet.
            </div>
          )}
        </div>
      </div>
    ),

    // Slide 3: Top Albums 2×2 Showcase
    (
      <div key="s3" className="w-full space-y-3">
        <div className="text-center">
          <div className="text-[11px] font-bold uppercase tracking-widest text-sky-300">
            Albums On Repeat
          </div>
          <div className="mt-0.5 text-xs text-zinc-300">
            {stats.uniqueAlbums.toLocaleString()} albums spun in {stats.periodLabel.toLowerCase()}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          {stats.topAlbums.map((alb, i) => (
            <div
              key={`${alb.name}-${alb.artist}`}
              className="group overflow-hidden rounded-2xl border border-white/10 bg-white/[0.06] p-2 backdrop-blur-md"
            >
              <div className="relative aspect-square w-full overflow-hidden rounded-xl bg-white/10">
                {alb.coverArtUrl ? (
                  <img
                    src={alb.coverArtUrl}
                    alt={alb.name}
                    className="h-full w-full object-cover transition duration-500 group-hover:scale-105"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-zinc-500">
                    <Disc3 className="h-8 w-8" />
                  </div>
                )}
                <span className="absolute left-1.5 top-1.5 rounded-full bg-black/70 px-2 py-0.5 font-mono text-[10px] font-black text-sky-300 backdrop-blur-md">
                  #{i + 1}
                </span>
                <span className="absolute bottom-1.5 right-1.5 rounded-full bg-black/70 px-2 py-0.5 font-mono text-[10px] font-semibold text-white backdrop-blur-md">
                  {formatDurationCompact(alb.minutes)}
                </span>
              </div>
              <div className="mt-2 min-w-0 px-0.5">
                <div className="truncate text-xs font-bold text-white">{alb.name}</div>
                <div className="truncate text-[10px] text-zinc-400">
                  {alb.artist} · {alb.plays} plays
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    ),

    // Slide 4: Audio Aura + Genre DNA Bars
    (
      <div key="s4" className="flex w-full flex-col items-center gap-3.5 text-center">
        <span className="text-[11px] font-bold uppercase tracking-widest text-fuchsia-300">
          Your Sonic Aura
        </span>

        <div className="rounded-2xl border border-fuchsia-400/30 bg-gradient-to-br from-fuchsia-500/20 via-purple-500/15 to-transparent px-4 py-3 shadow-lg shadow-fuchsia-950/50">
          <div className="bg-gradient-to-r from-white via-fuchsia-200 to-pink-300 bg-clip-text text-2xl font-black text-transparent">
            {stats.personality}
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-zinc-300">
            {stats.personalityDesc}
          </p>
        </div>

        {/* Genre share bars */}
        {stats.topGenres.length > 0 && (
          <div className="w-full space-y-2 rounded-2xl border border-white/10 bg-black/25 p-3 text-left backdrop-blur-md">
            <div className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
              Top Genres
            </div>
            {stats.topGenres.slice(0, 4).map((g, idx) => (
              <div key={g.genre} className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="truncate font-semibold text-white">{g.genre}</span>
                  <span className="shrink-0 font-mono text-[11px] text-fuchsia-300">
                    {g.pct}%
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                  <div
                    className={`h-full rounded-full ${
                      idx === 0
                        ? "bg-gradient-to-r from-fuchsia-400 to-pink-400"
                        : "bg-gradient-to-r from-violet-400/80 to-fuchsia-400/70"
                    }`}
                    style={{ width: `${Math.max(8, g.pct)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="grid w-full grid-cols-3 gap-2 text-center">
          <div className="rounded-xl border border-white/10 bg-white/[0.05] py-2">
            <div className="text-sm font-black text-white">{stats.avgBpm}</div>
            <div className="text-[10px] text-zinc-400">Avg BPM</div>
          </div>
          <div className="rounded-xl border border-white/10 bg-white/[0.05] py-2">
            <div className="text-sm font-black text-emerald-300">{stats.losslessPct}%</div>
            <div className="text-[10px] text-zinc-400">Lossless</div>
          </div>
          <div className="rounded-xl border border-white/10 bg-white/[0.05] py-2">
            <div className="flex items-center justify-center gap-1 text-sm font-black text-rose-300">
              <Heart className="h-3 w-3 fill-rose-400 text-rose-400" />
              {stats.lovedCount}
            </div>
            <div className="text-[10px] text-zinc-400">Loved</div>
          </div>
        </div>
      </div>
    ),

    // Slide 5: Holographic Frosted-Glass Keepsake Pass & Actions
    (
      <div key="s5" className="flex w-full flex-col items-center gap-3 text-center">
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[10px] font-bold uppercase tracking-widest backdrop-blur-md ${lookbackMeta.badgeBorderClass} ${lookbackMeta.badgeBgClass} ${lookbackMeta.accentTextClass}`}
          >
            <SeasonIcon className={`h-3 w-3 ${lookbackMeta.iconColorClass}`} />
            {lookbackMeta.seasonName} · {stats.periodLabel}
          </span>
        </div>

        {/* Holographic Frosted-Glass Collector's Pass */}
        <div className="lookback-keepsake-card w-full rounded-[22px] border border-white/[0.22] p-4 text-left backdrop-blur-2xl">
          {/* Top prismatic accent hairline */}
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r ${lookbackMeta.pillGradientClass} opacity-90`}
          />

          {/* Pass Header */}
          <div className="relative z-10 flex items-center justify-between gap-2">
            <span className="text-[10px] font-bold uppercase tracking-[0.18em] text-white/70">
              GAMIFY LOOKBACK
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/[0.10] px-2.5 py-0.5 text-[10px] font-semibold text-white/95 backdrop-blur-md">
              <span
                className={`h-1.5 w-1.5 rounded-full bg-gradient-to-r ${lookbackMeta.pillGradientClass} shadow-[0_0_8px_rgba(255,255,255,0.85)]`}
              />
              {stats.personality}
            </span>
          </div>

          {/* Hero Row: Minutes + #1 Artist Vinyl Portrait */}
          <div className="relative z-10 mt-3.5 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-baseline gap-1.5">
                <span className="bg-gradient-to-br from-white via-white to-white/75 bg-clip-text text-[34px] font-black leading-none tracking-tight text-transparent tabular-nums">
                  {stats.totalMinutes.toLocaleString()}
                </span>
                <span className={`text-xs font-semibold ${lookbackMeta.accentTextClass}`}>min</span>
              </div>
              <div className="mt-1 text-[11px] font-medium text-white/65 tabular-nums">
                {stats.totalDays >= 1 ? `${stats.totalDays} days` : `${stats.totalHours}h`} ·{" "}
                {stats.totalPlays.toLocaleString()} plays · {stats.uniqueArtists} artists
              </div>
            </div>

            {stats.topArtist?.coverArtUrl && (
              <div className="relative flex h-14 w-[72px] shrink-0 items-center">
                {/* Peeking spinning vinyl disc */}
                <div
                  aria-hidden="true"
                  className="absolute right-0 flex h-12 w-12 items-center justify-center rounded-full border border-white/15 bg-gradient-to-br from-zinc-800 via-zinc-950 to-black shadow-lg"
                >
                  <div className="h-7 w-7 rounded-full border border-white/10" />
                  <div
                    className={`absolute h-3.5 w-3.5 rounded-full bg-gradient-to-tr ${lookbackMeta.pillGradientClass}`}
                  />
                </div>
                <img
                  src={stats.topArtist.coverArtUrl}
                  alt={stats.topArtist.name}
                  className="relative z-10 h-14 w-14 rounded-xl object-cover shadow-xl shadow-black/70 ring-1 ring-white/30"
                />
              </div>
            )}
          </div>

          {/* 3-Tile Frosted Glass Stat Row */}
          <div className="relative z-10 mt-3.5 grid grid-cols-3 gap-2">
            <div className="rounded-xl border border-white/10 bg-white/[0.06] px-2.5 py-2 backdrop-blur-md">
              <div className="text-[9px] font-bold uppercase tracking-wider text-white/50">
                #1 Artist
              </div>
              <div className="mt-0.5 truncate text-xs font-bold text-white">
                {stats.topArtist?.name ?? "—"}
              </div>
            </div>
            <div className="rounded-xl border border-white/10 bg-white/[0.06] px-2.5 py-2 backdrop-blur-md">
              <div className="text-[9px] font-bold uppercase tracking-wider text-white/50">
                Top Genre
              </div>
              <div className="mt-0.5 truncate text-xs font-bold text-white">
                {stats.topGenres[0]?.genre ?? "—"}
              </div>
            </div>
            <div className="rounded-xl border border-white/10 bg-white/[0.06] px-2.5 py-2 backdrop-blur-md">
              <div className="text-[9px] font-bold uppercase tracking-wider text-white/50">
                Audio DNA
              </div>
              <div className="mt-0.5 truncate text-xs font-bold text-white tabular-nums">
                {stats.avgBpm > 0 ? `${stats.avgBpm} BPM` : `${stats.losslessPct}% HQ`}
              </div>
            </div>
          </div>

          {/* Fanned Lookback Mix Strip */}
          {stats.topAlbums.length > 0 && (
            <div className="relative z-10 mt-3 flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-black/25 px-3 py-2.5 backdrop-blur-md">
              <div className="flex -space-x-2.5 pl-0.5">
                {stats.topAlbums.slice(0, 4).map((alb, i) =>
                  alb.coverArtUrl ? (
                    <img
                      key={`${alb.name}-${i}`}
                      src={alb.coverArtUrl}
                      alt={alb.name}
                      className="h-9 w-9 rounded-lg object-cover shadow-md shadow-black/70 ring-1 ring-white/30"
                      style={{ transform: `rotate(${(i - 1.5) * 5}deg)` }}
                    />
                  ) : null
                )}
              </div>
              <div className="min-w-0 flex-1 text-right">
                <div className={`text-[10px] font-extrabold uppercase tracking-wider ${lookbackMeta.accentTextClass}`}>
                  Lookback Mix · {recapMix.tracks.length} tracks
                </div>
                <div className="mt-1 flex flex-wrap justify-end gap-1 text-[9px] font-semibold">
                  <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-white/85">
                    {recapMix.breakdown.mostPlayedCount} anthems
                  </span>
                  <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-white/75">
                    {recapMix.breakdown.deepCutsCount} deep cuts
                  </span>
                  <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-white/75">
                    {recapMix.breakdown.discoveryCount} new
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Sleek Glass Action Bar */}
        <div className="flex w-full flex-col gap-2">
          <div className="flex w-full gap-2">
            <button
              type="button"
              disabled={recapMix.tracks.length === 0}
              onClick={(e) => {
                e.stopPropagation();
                if (recapMix.tracks.length > 0) {
                  playTrack(recapMix.tracks[0], recapMix.tracks);
                  notify(`Playing ${stats.periodLabel} Mix (${recapMix.tracks.length} tracks)`, {
                    tone: "success",
                  });
                }
              }}
              className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-gradient-to-r ${lookbackMeta.pillGradientClass} px-3.5 py-2.5 text-xs font-bold text-white shadow-lg shadow-black/40 transition hover:brightness-110 active:scale-[0.98] disabled:opacity-40`}
            >
              <Play className="h-3.5 w-3.5 fill-current" /> Play Lookback Mix
            </button>
            <button
              type="button"
              disabled={savingPlaylist || recapMix.tracks.length === 0}
              onClick={(e) => {
                e.stopPropagation();
                void handleSaveTopPlaylist();
              }}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-white/20 bg-white/[0.10] px-3.5 py-2.5 text-xs font-semibold text-white backdrop-blur-md transition hover:bg-white/[0.18] active:scale-[0.98] disabled:opacity-40"
            >
              <ListPlus className="h-3.5 w-3.5" /> Save Mix
            </button>
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void handleDownloadPng();
            }}
            className="relative inline-flex w-full items-center justify-center gap-1.5 overflow-hidden rounded-xl border border-white/30 bg-white/95 px-3.5 py-2.5 text-xs font-bold text-black shadow-lg shadow-black/35 transition hover:bg-white active:scale-[0.99]"
          >
            <span
              aria-hidden="true"
              className="lookback-cta-shimmer pointer-events-none absolute -inset-y-2 left-0 w-1/2"
            />
            <Download className="relative z-10 h-3.5 w-3.5 text-violet-700" />
            <span className="relative z-10">Download Lookback Poster PNG</span>
          </button>
        </div>
      </div>
    ),
  ];

  const modal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Gamify Wrapped Story"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[9990] flex items-center justify-center bg-black/85 p-3 backdrop-blur-lg"
    >
      <div
        data-dark-overlay="true"
        data-lookback-tier={lookbackMeta.tier}
        className="lookback-banner-shell relative flex h-[620px] max-h-[92dvh] w-full max-w-[420px] flex-col justify-between overflow-hidden rounded-[28px] border border-white/[0.18] bg-[#0a0b14]/75 p-5 shadow-[0_24px_80px_rgba(0,0,0,0.85),inset_0_1px_0_rgba(255,255,255,0.22)] backdrop-blur-3xl transition-all duration-500"
      >
        {/* Full-bleed living blurred 2x2 album-art prism mosaic glowing through frosted glass */}
        {collageUrls.length > 0 && (
          <div
            aria-hidden="true"
            className={`lookback-prism-mosaic pointer-events-none absolute inset-0 grid grid-cols-2 grid-rows-2 overflow-hidden blur-3xl saturate-150 transition-all duration-700 ${
              lookbackMeta.isLoud ? "opacity-45" : "opacity-30"
            }`}
          >
            {collageUrls.map((url, idx) => (
              <img
                key={`prism-${url}-${idx}`}
                src={url}
                alt=""
                className="h-full w-full object-cover"
              />
            ))}
          </div>
        )}
        {/* Frosted glass specular top-edge sheen & prismatic tint */}
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 bg-gradient-to-b ${theme.bg} opacity-65 transition-colors duration-700`}
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-gradient-to-br from-white/[0.12] via-transparent to-black/45"
        />
        {/* Periodic holographic sheen sweep */}
        <div
          aria-hidden="true"
          className="lookback-prism-sheen pointer-events-none absolute -inset-y-12 left-0 w-1/2"
        />
        {/* Bespoke seasonal / yearly animated scene */}
        <LookbackSceneLayer tier={lookbackMeta.tier} compact />
        {/* Yearly-only celebratory drifting stardust sparkles */}
        {period === "year" && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
            {[
              { left: "14%", top: "78%", size: 3, delay: "0s", dur: "5.2s", color: "bg-amber-200" },
              { left: "32%", top: "24%", size: 2.5, delay: "1.2s", dur: "5.8s", color: "bg-fuchsia-200" },
              { left: "58%", top: "84%", size: 3, delay: "0.7s", dur: "6.0s", color: "bg-white" },
              { left: "78%", top: "30%", size: 2.5, delay: "2.1s", dur: "5.4s", color: "bg-amber-300" },
              { left: "86%", top: "68%", size: 3, delay: "1.5s", dur: "5.6s", color: "bg-violet-200" },
            ].map((dot, idx) => (
              <span
                key={idx}
                className={`lookback-stardust-dot absolute rounded-full ${dot.color} shadow-[0_0_8px_rgba(255,255,255,0.75)]`}
                style={
                  {
                    left: dot.left,
                    top: dot.top,
                    width: `${dot.size}px`,
                    height: `${dot.size}px`,
                    "--dust-delay": dot.delay,
                    "--dust-duration": dot.dur,
                  } as React.CSSProperties
                }
              />
            ))}
          </div>
        )}
        <div
          aria-hidden="true"
          className="lookback-rim-highlight pointer-events-none absolute inset-x-0 top-0 h-[1.5px]"
        />
        {/* Living ambient blurred color orbs */}
        <div
          className={`lookback-prism-orb-a pointer-events-none absolute -right-20 -top-20 h-64 w-64 rounded-full blur-3xl transition-colors duration-700 ${theme.orb1}`}
        />
        <div
          className={`lookback-prism-orb-b pointer-events-none absolute -bottom-24 -left-20 h-72 w-72 rounded-full blur-3xl transition-colors duration-700 ${theme.orb2}`}
        />

        {/* Top Progress Segments + Controls */}
        <div className="relative z-20 space-y-3">
          <div className="flex gap-1.5">
            {slides.map((_, idx) => (
              <button
                key={idx}
                type="button"
                aria-label={`Go to slide ${idx + 1}`}
                onClick={() => setSlide(idx)}
                className="h-1 flex-1 overflow-hidden rounded-full bg-white/15"
              >
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    idx <= slide ? theme.bar : "w-0"
                  }`}
                  style={{ width: idx <= slide ? "100%" : "0%" }}
                />
              </button>
            ))}
          </div>

          <div className="flex items-center justify-between gap-2">
            <div className="flex gap-0.5 rounded-full border border-white/10 bg-black/35 p-0.5 text-[11px] backdrop-blur-md">
              {(["month", "season", "year", "all"] as WrappedPeriod[]).map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => {
                    setPeriod(p);
                    setSlide(0);
                  }}
                  className={`rounded-full px-2.5 py-1 font-semibold capitalize transition ${
                    period === p
                      ? "bg-white text-black shadow-sm"
                      : "text-zinc-300 hover:text-white"
                  }`}
                >
                  {p === "all" ? "All-Time" : p}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1.5">
              {stats.topTracks[0] && (
                <button
                  type="button"
                  onClick={() => {
                    const anthem = stats.topTracks[0];
                    if (anthem) {
                      playTrack(anthem, stats.topTracks);
                      notify(`Playing Lookback Soundtrack: ${anthem.title}`, { tone: "success" });
                    }
                  }}
                  aria-label="Play Lookback soundtrack"
                  title={`Play #1 Anthem: ${stats.topTracks[0].title}`}
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-fuchsia-500/25 text-fuchsia-200 ring-1 ring-fuchsia-400/40 backdrop-blur-md transition hover:bg-fuchsia-500/40"
                >
                  <Disc3 className="h-3.5 w-3.5 animate-spin [animation-duration:6s]" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setAutoPlay((v) => !v)}
                aria-label={autoPlay ? "Pause story auto-advance" : "Resume story auto-advance"}
                title={autoPlay ? "Pause auto-advance (Space)" : "Resume auto-advance (Space)"}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-zinc-200 backdrop-blur-md transition hover:bg-white/20"
              >
                {autoPlay ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              </button>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close Wrapped"
                className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-zinc-200 backdrop-blur-md transition hover:bg-white/20"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>

        {/* Active Slide Content */}
        <div className="relative z-20 flex flex-1 items-center justify-center overflow-y-auto py-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {slides[slide]}
        </div>

        {/* Bottom Prev / Next Navigation */}
        <div className="relative z-20 flex items-center justify-between pt-1">
          <button
            type="button"
            disabled={slide === 0}
            onClick={() => setSlide((s) => Math.max(0, s - 1))}
            aria-label="Previous slide"
            className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/10 px-3.5 py-1.5 text-xs font-medium text-white backdrop-blur-md transition hover:bg-white/20 disabled:opacity-30"
          >
            <ChevronLeft className="h-3.5 w-3.5" /> Prev
          </button>
          <span className="font-mono text-[11px] text-zinc-400">
            {slide + 1} / {slides.length}
          </span>
          <button
            type="button"
            disabled={slide === slides.length - 1}
            onClick={() => setSlide((s) => Math.min(slides.length - 1, s + 1))}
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
