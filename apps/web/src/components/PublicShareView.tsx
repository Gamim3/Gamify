import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Disc3,
  Download,
  ExternalLink,
  Loader2,
  Music2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Sparkles,
  Volume2,
  VolumeX,
} from "lucide-react";
import { EQ_PRESETS, audioEngine } from "../lib/audioEngine";
import { toSafeDownloadUrl } from "../lib/safeUrl";
import type { EqSettings, Track, TransitionMode } from "../types/music";

interface PublicShareTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  durationSec: number;
  suffix?: string | null;
  streamUrl: string;
  coverUrl?: string | null;
  downloadUrl?: string | null;
}

export interface ShareMixtapeMetadata {
  trackIds: string[];
  transitionMode?: string | null;
  crossfadeSecs?: number | null;
  eqPreset?: string | null;
  energyCurve?: number[] | null;
}

interface PublicSharePayload {
  id: string;
  kind: "track" | "album" | "playlist" | "mixtape" | string;
  title: string;
  subtitle: string;
  allowDownload: boolean;
  startTimeSec: number;
  createdAt: string;
  expiresAt?: string | null;
  tracks: PublicShareTrack[];
  mixtape?: ShareMixtapeMetadata | null;
}

function toEngineTrack(t: PublicShareTrack): Track {
  return {
    id: t.id,
    title: t.title,
    artist: t.artist,
    album: t.album || "",
    durationSecs: t.durationSec || 0,
    suffix: t.suffix ?? undefined,
    streamUrl: t.streamUrl,
    coverArtUrl: t.coverUrl ?? undefined,
    source: "navidrome",
    palette: ["#6366f1", "#8b5cf6", "#0f172a"],
  };
}

const SHARE_MIX_MODES: Array<{ id: TransitionMode; label: string }> = [
  { id: "auto_mix", label: "AutoMix" },
  { id: "smart_crossfade", label: "Crossfade" },
  { id: "gapless", label: "Gapless" },
  { id: "off", label: "Off" },
];

function resolveMixtapeTransitionMode(raw?: string | null): TransitionMode {
  const norm = (raw ?? "").trim().toLowerCase();
  if (norm === "smart_crossfade" || norm === "crossfade") return "smart_crossfade";
  if (norm === "gapless") return "gapless";
  if (norm === "off") return "off";
  return "auto_mix";
}

function clampCrossfadeSecs(raw?: number | null): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(15, raw));
}

function normalizeEnergyCurve(raw?: number[] | null): number[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return raw
    .slice(0, 4)
    .map((v) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 0));
}

function MixtapeEnergyCurveSvg({ points }: { points: number[] }) {
  if (points.length === 0) return null;
  const width = 76;
  const height = 22;
  const padX = 4;
  const padY = 4;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;
  const coords = points.map((val, idx) => {
    const x =
      points.length === 1 ? width / 2 : padX + (idx / (points.length - 1)) * innerW;
    const y = padY + (1 - val / 100) * innerH;
    return { x, y, val };
  });
  const linePoints = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
  const areaPoints = `${padX},${height - 1} ${linePoints} ${coords[coords.length - 1].x.toFixed(1)},${height - 1}`;

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`Mixtape energy curve ${points.join(", ")}`}
      className="shrink-0 overflow-visible"
    >
      <polygon points={areaPoints} fill="rgba(167, 139, 250, 0.22)" />
      <polyline
        points={linePoints}
        fill="none"
        stroke="#c4b5fd"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {coords.map((c, idx) => (
        <circle
          key={idx}
          cx={c.x}
          cy={c.y}
          r={2.1}
          fill="#f5f3ff"
          stroke="#7c3aed"
          strokeWidth="1"
        />
      ))}
    </svg>
  );
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem.toString().padStart(2, "0")}`;
}

export function PublicShareView({ shareId }: { shareId: string }) {
  const [share, setShare] = useState<PublicSharePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [activeIndex, setActiveIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isTransitioning, setIsTransitioning] = useState(false);
  const [mixMode, setMixMode] = useState<TransitionMode>("auto_mix");
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.9);
  const [muted, setMuted] = useState(false);

  const appliedInitialSeekRef = useRef(false);
  const hasLoadedEngineRef = useRef(false);
  const activeIndexRef = useRef(0);
  const shareRef = useRef<PublicSharePayload | null>(null);
  const mixModeRef = useRef<TransitionMode>("auto_mix");
  const scheduledMixIndexRef = useRef<number | null>(null);
  const multiSkipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  activeIndexRef.current = activeIndex;
  shareRef.current = share;
  mixModeRef.current = mixMode;

  const engineTracks = useMemo(
    () => (share ? share.tracks.map(toEngineTrack) : []),
    [share]
  );
  const engineTracksRef = useRef<Track[]>([]);
  engineTracksRef.current = engineTracks;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    appliedInitialSeekRef.current = false;
    hasLoadedEngineRef.current = false;

    fetch(`/api/v1/shares/${encodeURIComponent(shareId)}`)
      .then(async (res) => {
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(
            res.status === 404
              ? "This share link does not exist or was revoked."
              : res.status === 410
                ? "This share link has expired."
                : text || `Failed to load share (${res.status})`
          );
        }
        return (await res.json()) as PublicSharePayload;
      })
      .then((data) => {
        if (cancelled) return;
        scheduledMixIndexRef.current = null;
        setShare(data);
        setActiveIndex(0);
        setCurrentTime(data.startTimeSec || 0);
        setDuration(data.tracks[0]?.durationSec ?? 0);
        if (data.mixtape) {
          setMixMode(resolveMixtapeTransitionMode(data.mixtape.transitionMode));
          const cf = clampCrossfadeSecs(data.mixtape.crossfadeSecs);
          if (cf !== null && cf > 0) {
            audioEngine.setAutoMixDurationSec(Math.max(1, Math.min(15, Math.round(cf))));
          }
          const presetKey = data.mixtape.eqPreset?.trim();
          if (presetKey && presetKey in EQ_PRESETS) {
            const preset = EQ_PRESETS[presetKey];
            const eq: EqSettings = {
              enabled: presetKey !== "Flat",
              preset: presetKey,
              preampDb: preset.preampDb,
              bands: [...preset.bands],
              replayGain: "track",
              playbackSpeed: 1,
            };
            audioEngine.applyEqSettings(eq);
          }
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Could not load shared music.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [shareId]);

  // Configure DualDeckAudioEngine for the standalone share page and subscribe to playback state
  useEffect(() => {
    const mixtapeCf = clampCrossfadeSecs(share?.mixtape?.crossfadeSecs);
    const dynamicSkipSecs = mixtapeCf !== null && mixtapeCf > 0 ? Math.min(8, Math.max(0.5, mixtapeCf)) : 2.5;
    audioEngine.setTransitionMode(mixMode);
    audioEngine.setSmartSkipEnabled(mixMode === "auto_mix" || mixMode === "smart_crossfade");
    audioEngine.setDynamicSkip(mixMode === "auto_mix" || mixMode === "smart_crossfade", dynamicSkipSecs);
    if (mixtapeCf !== null && mixtapeCf > 0) {
      audioEngine.setAutoMixDurationSec(Math.max(1, Math.min(15, Math.round(mixtapeCf))));
    }
  }, [mixMode, share?.mixtape?.crossfadeSecs]);

  useEffect(() => {
    audioEngine.setVolume(muted ? 0 : volume);
  }, [volume, muted]);

  useEffect(() => {
    const unsub = audioEngine.subscribe((st) => {
      setCurrentTime(st.currentTime);
      if (Number.isFinite(st.duration) && st.duration > 0) {
        setDuration(st.duration);
      }
      setIsPlaying(st.isPlaying);
      setIsTransitioning(st.isTransitioning);

      // Schedule crossfade transition for curated Live-Mixed Mixtapes so browser/iOS
      // recipients experience the seamless set flow without login or app install.
      const currentShare = shareRef.current;
      const cfSecs = clampCrossfadeSecs(currentShare?.mixtape?.crossfadeSecs);
      const curMode = mixModeRef.current;
      const curIdx = activeIndexRef.current;
      const list = engineTracksRef.current;
      if (
        currentShare?.mixtape &&
        cfSecs !== null &&
        cfSecs > 0 &&
        st.isPlaying &&
        !st.isTransitioning &&
        (curMode === "auto_mix" || curMode === "smart_crossfade") &&
        Number.isFinite(st.duration) &&
        st.duration > cfSecs + 2 &&
        curIdx + 1 < list.length &&
        scheduledMixIndexRef.current !== curIdx &&
        st.duration - st.currentTime <= cfSecs
      ) {
        const nextIdx = curIdx + 1;
        scheduledMixIndexRef.current = curIdx;
        setActiveIndex(nextIdx);
        void audioEngine.crossfadeToTrack(list[nextIdx], true);
        audioEngine.preloadNext(list[nextIdx + 1] ?? null);
      }
    });

    audioEngine.setOnTrackEnded(() => {
      const curIdx = activeIndexRef.current;
      const list = engineTracksRef.current;
      if (curIdx + 1 < list.length) {
        const nextIdx = curIdx + 1;
        scheduledMixIndexRef.current = null;
        setActiveIndex(nextIdx);
        void audioEngine.loadAndPlay(list[nextIdx], true);
        audioEngine.preloadNext(list[nextIdx + 1] ?? null);
      } else {
        scheduledMixIndexRef.current = null;
        setIsPlaying(false);
      }
    });

    return () => {
      if (multiSkipTimerRef.current !== null) {
        clearTimeout(multiSkipTimerRef.current);
        multiSkipTimerRef.current = null;
      }
      unsub();
      audioEngine.setOnTrackEnded(() => {});
      audioEngine.stop();
    };
  }, []);

  const activeTrack = share?.tracks[activeIndex] ?? null;

  const playIndexWithMixer = (index: number, useMix: boolean) => {
    const list = engineTracksRef.current;
    const target = list[index];
    if (!target) return;
    appliedInitialSeekRef.current = true;
    hasLoadedEngineRef.current = true;
    const nextTrack = list[index + 1] ?? null;
    if (useMix && (mixMode === "auto_mix" || mixMode === "smart_crossfade")) {
      void audioEngine.crossfadeToTrack(target, true);
    } else {
      void audioEngine.loadAndPlay(target, true);
    }
    audioEngine.preloadNext(nextTrack);
  };

  const togglePlay = () => {
    const list = engineTracksRef.current;
    const target = list[activeIndex];
    if (!target) return;

    if (!hasLoadedEngineRef.current) {
      hasLoadedEngineRef.current = true;
      const startSec =
        !appliedInitialSeekRef.current && activeIndex === 0 && share && share.startTimeSec > 0
          ? share.startTimeSec
          : 0;
      appliedInitialSeekRef.current = true;
      void audioEngine.loadAndPlay(target, true, false, startSec);
      audioEngine.preloadNext(list[activeIndex + 1] ?? null);
      return;
    }

    if (isPlaying) {
      audioEngine.pause();
    } else {
      void audioEngine.togglePlay();
    }
  };

  const selectTrack = (index: number, debounceMultiSkip = false) => {
    const list = engineTracksRef.current;
    if (index < 0 || index >= list.length) return;
    scheduledMixIndexRef.current = null;
    setActiveIndex(index);
    setCurrentTime(0);
    setDuration(list[index].durationSecs || 0);

    const shouldMix = hasLoadedEngineRef.current && isPlaying && (mixMode === "auto_mix" || mixMode === "smart_crossfade");
    if (debounceMultiSkip && shouldMix) {
      if (multiSkipTimerRef.current !== null) {
        clearTimeout(multiSkipTimerRef.current);
      }
      multiSkipTimerRef.current = setTimeout(() => {
        multiSkipTimerRef.current = null;
        playIndexWithMixer(index, true);
      }, 260);
      return;
    }

    if (multiSkipTimerRef.current !== null) {
      clearTimeout(multiSkipTimerRef.current);
      multiSkipTimerRef.current = null;
    }
    playIndexWithMixer(index, shouldMix);
  };

  const handleSeek = (nextSec: number) => {
    audioEngine.seek(nextSec);
    setCurrentTime(nextSec);
  };

  const mixtapeMeta = share?.mixtape ?? null;
  const mixtapeCrossfadeSecs = clampCrossfadeSecs(mixtapeMeta?.crossfadeSecs);
  const mixtapeEnergyCurve = normalizeEnergyCurve(mixtapeMeta?.energyCurve);
  const mixtapeModeLabel = mixtapeMeta
    ? SHARE_MIX_MODES.find((m) => m.id === resolveMixtapeTransitionMode(mixtapeMeta.transitionMode))
        ?.label ?? mixtapeMeta.transitionMode ?? "AutoMix"
    : null;

  const kindLabel =
    share?.kind === "mixtape" || mixtapeMeta
      ? "Mixtape"
      : share?.kind === "album"
        ? "Shared Album"
        : share?.kind === "playlist"
          ? "Shared Playlist"
          : "Shared Song";

  const coverUrl = activeTrack?.coverUrl ?? share?.tracks.find((t) => t.coverUrl)?.coverUrl ?? null;

  return (
    <div className="relative isolate min-h-dvh w-full overflow-x-hidden bg-[#08090f] text-zinc-100">
      {/* Dynamic blurred cover-art ambient glow */}
      <div className="pointer-events-none fixed inset-0 z-0 overflow-clip bg-[#08090f]" aria-hidden="true">
        {coverUrl ? (
          <img
            src={coverUrl}
            alt=""
            className="h-full w-full scale-125 object-cover opacity-[0.22] blur-[120px] saturate-150 transition-all duration-700"
          />
        ) : (
          <div
            className="absolute left-0 top-0 h-[60vh] w-[60vw] rounded-full opacity-25 blur-[140px]"
            style={{ background: "radial-gradient(circle, #6366f1, transparent 70%)" }}
          />
        )}
        <div className="absolute inset-0 bg-gradient-to-b from-[#08090f]/45 via-[#08090f]/70 to-[#08090f]/95" />
      </div>

      {/* Top Navigation Header */}
      <header className="relative z-10 mx-auto flex max-w-4xl items-center justify-between px-5 py-5 sm:px-8">
        <a href="/" className="inline-flex items-center gap-2.5">
          <img
            src="/icons/Fulllogo.svg"
            alt="Gamify"
            className="h-7 w-auto object-contain"
          />
        </a>
        <a
          href="/"
          className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.06] px-3.5 py-1.5 text-xs font-medium text-zinc-200 backdrop-blur-md transition hover:bg-white/[0.12] hover:text-white"
        >
          Open Gamify
          <ExternalLink className="h-3 w-3" />
        </a>
      </header>

      <main className="relative z-10 mx-auto flex max-w-4xl flex-col gap-4 px-4 pb-36 pt-1 sm:gap-6 sm:px-8 sm:pb-16 sm:pt-2">
        {loading && (
          <div className="flex flex-col items-center justify-center gap-3 py-28 text-zinc-400">
            <Loader2 className="h-7 w-7 animate-spin text-violet-400" />
            <p className="text-sm">Loading shared music…</p>
          </div>
        )}

        {!loading && error && (
          <div className="mx-auto my-20 flex max-w-md flex-col items-center gap-3 rounded-3xl border border-white/10 bg-white/[0.04] p-8 text-center backdrop-blur-xl">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-500/15 text-amber-300">
              <AlertCircle className="h-6 w-6" />
            </div>
            <h1 className="text-lg font-bold text-white">Share Unavailable</h1>
            <p className="text-sm text-zinc-400">{error}</p>
            <a
              href="/"
              className="mt-2 rounded-full bg-white px-5 py-2 text-xs font-semibold text-black transition hover:bg-zinc-200"
            >
              Go to Gamify
            </a>
          </div>
        )}

        {!loading && share && activeTrack && (
          <>
            {/* Hero Player Card */}
            <section className="rounded-3xl border border-white/10 bg-white/[0.04] p-4 shadow-2xl shadow-black/50 backdrop-blur-2xl sm:p-8">
              <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-end sm:gap-6">
                {/* Album Art */}
                <div className="relative h-36 w-36 shrink-0 overflow-hidden rounded-2xl border border-white/15 bg-black/40 shadow-2xl sm:h-52 sm:w-52">
                  {coverUrl ? (
                    <img
                      src={coverUrl}
                      alt={share.title}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-zinc-500">
                      <Disc3 className="h-14 w-14" />
                    </div>
                  )}
                </div>

                {/* Metadata & Actions */}
                <div className="flex min-w-0 flex-1 flex-col items-center text-center sm:items-start sm:text-left">
                  <div className="mb-2 flex flex-wrap items-center justify-center gap-2 sm:justify-start">
                    <span className="rounded-full border border-violet-400/30 bg-violet-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-violet-200">
                      {kindLabel}
                    </span>
                    {share.tracks.length > 1 && (
                      <span className="text-xs text-zinc-400">
                        {share.tracks.length} tracks
                      </span>
                    )}
                    {isTransitioning && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-violet-400/40 bg-violet-500/25 px-2.5 py-0.5 text-[11px] font-semibold text-violet-200 animate-pulse">
                        <Sparkles className="h-3 w-3" />
                        Mixing…
                      </span>
                    )}
                    {share.startTimeSec > 0 && (
                      <span className="rounded-full bg-white/[0.08] px-2.5 py-0.5 text-[11px] text-zinc-300">
                        Starts at {formatTime(share.startTimeSec)}
                      </span>
                    )}
                    {share.expiresAt && (
                      <span className="rounded-full bg-white/[0.06] px-2.5 py-0.5 text-[11px] text-zinc-400">
                        Expires{" "}
                        {new Date(share.expiresAt).toLocaleDateString([], {
                          month: "short",
                          day: "numeric",
                        })}
                      </span>
                    )}
                  </div>

                  <h1 className="line-clamp-2 text-2xl font-bold tracking-tight text-white sm:text-3xl">
                    {share.title}
                  </h1>
                  {share.subtitle && (
                    <p className="mt-1 line-clamp-1 text-sm text-zinc-300">
                      {share.subtitle}
                    </p>
                  )}

                  {mixtapeMeta && (
                    <div
                      data-testid="mixtape-header-badge"
                      className="mt-3 flex flex-wrap items-center justify-center gap-2 rounded-2xl border border-violet-400/25 bg-violet-500/[0.12] px-3 py-2 text-[11px] text-violet-100 sm:justify-start"
                    >
                      <span className="inline-flex items-center gap-1 font-semibold text-violet-200">
                        <Sparkles className="h-3.5 w-3.5 text-violet-300" />
                        Live-Mixed Gamify Mixtape
                      </span>
                      {mixtapeModeLabel && (
                        <span className="rounded-full bg-white/[0.1] px-2 py-0.5 font-medium text-zinc-100">
                          {mixtapeModeLabel}
                        </span>
                      )}
                      {mixtapeCrossfadeSecs !== null && (
                        <span className="rounded-full bg-white/[0.1] px-2 py-0.5 font-mono text-zinc-100">
                          {Number.isInteger(mixtapeCrossfadeSecs)
                            ? `${mixtapeCrossfadeSecs}s`
                            : `${mixtapeCrossfadeSecs.toFixed(1)}s`}{" "}
                          crossfade
                        </span>
                      )}
                      {mixtapeMeta.eqPreset && (
                        <span className="rounded-full bg-white/[0.1] px-2 py-0.5 text-zinc-100">
                          EQ: {mixtapeMeta.eqPreset}
                        </span>
                      )}
                      {mixtapeEnergyCurve.length > 0 && (
                        <MixtapeEnergyCurveSvg points={mixtapeEnergyCurve} />
                      )}
                    </div>
                  )}

                  {share.tracks.length > 1 && (
                    <p className="mt-1.5 hidden text-xs text-zinc-400 sm:block">
                      Now playing:{" "}
                      <span className="font-medium text-zinc-200">
                        {activeTrack.title}
                      </span>{" "}
                      — {activeTrack.artist}
                    </p>
                  )}

                  {/* Mobile-only Download pill (playback controls live in the floating bottom playhead on phone) */}
                  {(() => {
                    const safeDownloadUrl = share.allowDownload
                      ? toSafeDownloadUrl(activeTrack.downloadUrl)
                      : undefined;
                    if (!safeDownloadUrl) return null;
                    return (
                      <div className="mt-3 sm:hidden">
                        <a
                          href={safeDownloadUrl}
                          download
                          className="inline-flex h-9 items-center gap-1.5 rounded-full border border-white/15 bg-white/[0.07] px-4 text-xs font-semibold text-zinc-100 transition hover:bg-white/[0.15]"
                        >
                          <Download className="h-3.5 w-3.5" />
                          Download
                        </a>
                      </div>
                    );
                  })()}

                  {/* Desktop/Tablet Inline Controls */}
                  <div className="mt-5 hidden flex-wrap items-center justify-center gap-3 sm:flex sm:justify-start">
                    {share.tracks.length > 1 && (
                      <button
                        type="button"
                        onClick={() => selectTrack(Math.max(0, activeIndex - 1), true)}
                        disabled={activeIndex === 0}
                        aria-label="Previous track"
                        className="flex h-10 w-10 items-center justify-center rounded-full border border-white/10 bg-white/[0.06] text-zinc-200 transition hover:bg-white/[0.14] disabled:opacity-35"
                      >
                        <SkipBack className="h-4 w-4" />
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={togglePlay}
                      className="inline-flex h-11 items-center gap-2 rounded-full bg-white px-6 text-sm font-semibold text-black shadow-lg shadow-white/15 transition hover:scale-[1.02] hover:bg-zinc-100 active:scale-[0.98]"
                    >
                      {isPlaying ? (
                        <>
                          <Pause className="h-4 w-4 fill-current" />
                          Pause
                        </>
                      ) : (
                        <>
                          <Play className="h-4 w-4 fill-current" />
                          Play
                        </>
                      )}
                    </button>

                    {share.tracks.length > 1 && (
                      <button
                        type="button"
                        onClick={() =>
                          selectTrack(Math.min(share.tracks.length - 1, activeIndex + 1), true)
                        }
                        disabled={activeIndex >= share.tracks.length - 1}
                        aria-label="Next track"
                        className="flex h-10 w-10 items-center justify-center rounded-full border border-white/10 bg-white/[0.06] text-zinc-200 transition hover:bg-white/[0.14] disabled:opacity-35"
                      >
                        <SkipForward className="h-4 w-4" />
                      </button>
                    )}

                    {share.tracks.length > 1 && (
                      <button
                        type="button"
                        onClick={() => {
                          const idx = SHARE_MIX_MODES.findIndex((m) => m.id === mixMode);
                          const next = SHARE_MIX_MODES[(idx + 1) % SHARE_MIX_MODES.length];
                          setMixMode(next.id);
                        }}
                        title="Cycle DJ mixing mode (AutoMix / Crossfade / Gapless / Off)"
                        aria-label={`Mix mode: ${SHARE_MIX_MODES.find((m) => m.id === mixMode)?.label ?? mixMode}`}
                        className={`inline-flex h-10 items-center gap-1.5 rounded-full border px-3.5 text-xs font-semibold transition ${
                          mixMode === "auto_mix" || mixMode === "smart_crossfade"
                            ? "border-violet-400/40 bg-violet-500/20 text-violet-200 hover:bg-violet-500/30"
                            : "border-white/15 bg-white/[0.06] text-zinc-300 hover:bg-white/[0.12]"
                        }`}
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        {SHARE_MIX_MODES.find((m) => m.id === mixMode)?.label ?? "AutoMix"}
                      </button>
                    )}

                    {(() => {
                      const safeDownloadUrl = share.allowDownload
                        ? toSafeDownloadUrl(activeTrack.downloadUrl)
                        : undefined;
                      if (!safeDownloadUrl) return null;
                      return (
                        <a
                          href={safeDownloadUrl}
                          download
                          className="inline-flex h-10 items-center gap-1.5 rounded-full border border-white/15 bg-white/[0.07] px-4 text-xs font-semibold text-zinc-100 transition hover:bg-white/[0.15]"
                        >
                          <Download className="h-3.5 w-3.5" />
                          Download
                        </a>
                      );
                    })()}
                  </div>
                </div>
              </div>

              {/* Desktop/Tablet Seek Bar & Volume */}
              <div className="mt-6 hidden flex-col gap-3 border-t border-white/[0.08] pt-5 sm:flex sm:flex-row sm:items-center sm:gap-5">
                <div className="flex flex-1 items-center gap-3">
                  <span className="w-10 text-right font-mono text-[11px] text-zinc-400">
                    {formatTime(currentTime)}
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(1, duration)}
                    step={0.5}
                    value={Math.min(currentTime, duration || 1)}
                    onChange={(e) => handleSeek(Number(e.target.value))}
                    aria-label="Seek audio position"
                    className="h-1.5 flex-1 cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400"
                  />
                  <span className="w-10 font-mono text-[11px] text-zinc-400">
                    {formatTime(duration)}
                  </span>
                </div>

                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setMuted((m) => !m)}
                    aria-label={muted ? "Unmute" : "Mute"}
                    className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-white/10 hover:text-white"
                  >
                    {muted || volume === 0 ? (
                      <VolumeX className="h-4 w-4" />
                    ) : (
                      <Volume2 className="h-4 w-4" />
                    )}
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={muted ? 0 : volume}
                    onChange={(e) => {
                      setMuted(false);
                      setVolume(Number(e.target.value));
                    }}
                    aria-label="Volume"
                    className="h-1.5 w-24 cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400"
                  />
                </div>
              </div>
            </section>

            {/* Tracklist for Albums & Playlists */}
            {share.tracks.length > 1 && (
              <section className="overflow-hidden rounded-3xl border border-white/10 bg-white/[0.03] backdrop-blur-xl">
                <div className="divide-y divide-white/[0.06]">
                  {share.tracks.map((t, idx) => {
                    const isCurrent = idx === activeIndex;
                    return (
                      <div
                        key={`${t.id}-${idx}`}
                        onClick={() => selectTrack(idx)}
                        className={`group flex cursor-pointer items-center gap-3 px-4 py-3 transition hover:bg-white/[0.06] sm:px-5 ${
                          isCurrent ? "bg-violet-500/[0.12]" : ""
                        }`}
                      >
                        <div className="flex w-7 shrink-0 items-center justify-center text-xs font-medium text-zinc-400">
                          {isCurrent && isPlaying ? (
                            <Music2 className="h-3.5 w-3.5 animate-pulse text-violet-300" />
                          ) : (
                            <span>{idx + 1}</span>
                          )}
                        </div>

                        <div className="min-w-0 flex-1">
                          <div
                            className={`truncate text-sm font-medium ${
                              isCurrent ? "text-violet-200" : "text-zinc-100"
                            }`}
                          >
                            {t.title}
                          </div>
                          <div className="truncate text-xs text-zinc-400">
                            {t.artist}
                            {t.album ? ` · ${t.album}` : ""}
                          </div>
                        </div>

                        <span className="shrink-0 font-mono text-xs text-zinc-500">
                          {formatTime(t.durationSec)}
                        </span>

                        {(() => {
                          const safeTrackDownloadUrl = share.allowDownload
                            ? toSafeDownloadUrl(t.downloadUrl)
                            : undefined;
                          if (!safeTrackDownloadUrl) return null;
                          return (
                            <a
                              href={safeTrackDownloadUrl}
                              download
                              onClick={(e) => e.stopPropagation()}
                              title={`Download ${t.title}`}
                              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/[0.05] text-zinc-300 transition hover:bg-white/[0.15] hover:text-white"
                            >
                              <Download className="h-3.5 w-3.5" />
                            </a>
                          );
                        })()}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </main>

      {/* Mobile Floating Bottom Playhead Dock */}
      {!loading && share && activeTrack && (
        <div className="fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-40 sm:hidden">
          <div className="overflow-hidden rounded-2xl border border-white/15 bg-[#12131d]/92 px-3.5 pb-3 pt-2.5 shadow-2xl shadow-black/80 backdrop-blur-2xl">
            {/* Scrubber Row */}
            <div className="mb-2 flex items-center gap-2">
              <span className="w-8 font-mono text-[10px] text-zinc-400">
                {formatTime(currentTime)}
              </span>
              <input
                type="range"
                min={0}
                max={Math.max(1, duration)}
                step={0.5}
                value={Math.min(currentTime, duration || 1)}
                onChange={(e) => handleSeek(Number(e.target.value))}
                aria-label="Seek audio position"
                className="h-1 flex-1 cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400"
              />
              <span className="w-8 text-right font-mono text-[10px] text-zinc-400">
                {formatTime(duration)}
              </span>
            </div>

            {/* Track Info + Controls Row */}
            <div className="flex items-center gap-2.5">
              <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-lg border border-white/10 bg-black/40">
                {coverUrl ? (
                  <img
                    src={coverUrl}
                    alt={activeTrack.title}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-zinc-500">
                    <Disc3 className="h-5 w-5" />
                  </div>
                )}
              </div>

              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-xs font-semibold text-white">
                    {activeTrack.title}
                  </span>
                  {isTransitioning && (
                    <Sparkles className="h-3 w-3 shrink-0 animate-pulse text-violet-300" />
                  )}
                </div>
                <div className="truncate text-[11px] text-zinc-400">
                  {activeTrack.artist}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {share.tracks.length > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      const idx = SHARE_MIX_MODES.findIndex((m) => m.id === mixMode);
                      const next = SHARE_MIX_MODES[(idx + 1) % SHARE_MIX_MODES.length];
                      setMixMode(next.id);
                    }}
                    title={`Mix mode: ${SHARE_MIX_MODES.find((m) => m.id === mixMode)?.label ?? mixMode}`}
                    aria-label={`Mix mode: ${SHARE_MIX_MODES.find((m) => m.id === mixMode)?.label ?? mixMode}`}
                    className={`flex h-8 items-center gap-1 rounded-full border px-2 text-[10px] font-semibold transition ${
                      mixMode === "auto_mix" || mixMode === "smart_crossfade"
                        ? "border-violet-400/40 bg-violet-500/20 text-violet-200"
                        : "border-white/15 bg-white/[0.06] text-zinc-400"
                    }`}
                  >
                    <Sparkles className="h-3 w-3" />
                    <span className="max-[360px]:hidden">
                      {SHARE_MIX_MODES.find((m) => m.id === mixMode)?.label ?? "AutoMix"}
                    </span>
                  </button>
                )}

                {share.tracks.length > 1 && (
                  <button
                    type="button"
                    onClick={() => selectTrack(Math.max(0, activeIndex - 1), true)}
                    disabled={activeIndex === 0}
                    aria-label="Previous track"
                    className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-200 transition active:scale-95 disabled:opacity-30"
                  >
                    <SkipBack className="h-4 w-4" />
                  </button>
                )}

                <button
                  type="button"
                  onClick={togglePlay}
                  aria-label={isPlaying ? "Pause" : "Play"}
                  className="flex h-10 w-10 items-center justify-center rounded-full bg-white text-black shadow-md shadow-white/15 transition active:scale-95"
                >
                  {isPlaying ? (
                    <Pause className="h-4 w-4 fill-current" />
                  ) : (
                    <Play className="h-4 w-4 translate-x-[1px] fill-current" />
                  )}
                </button>

                {share.tracks.length > 1 && (
                  <button
                    type="button"
                    onClick={() =>
                      selectTrack(Math.min(share.tracks.length - 1, activeIndex + 1), true)
                    }
                    disabled={activeIndex >= share.tracks.length - 1}
                    aria-label="Next track"
                    className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-200 transition active:scale-95 disabled:opacity-30"
                  >
                    <SkipForward className="h-4 w-4" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
