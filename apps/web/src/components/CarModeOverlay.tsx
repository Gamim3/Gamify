import { useEffect, useMemo, useState } from "react";
import {
  Car,
  Disc3,
  Heart,
  Home,
  ListMusic,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Sparkles,
  X,
} from "lucide-react";
import { generateTunableRadio } from "../lib/radioEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Album, PlaylistSummary, Track } from "../types/music";

type CarTab = "now_playing" | "home" | "albums" | "playlists" | "favorites" | "queue";

function fmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function CarModeOverlay() {
  const open = useEmifyStore((s) => s.carModeOpen);
  const setOpen = useEmifyStore((s) => s.setCarModeOpen);

  const track = useEmifyStore((s) => s.currentTrack);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const currentTime = useEmifyStore((s) => s.currentTime);
  const duration = useEmifyStore((s) => s.duration);
  const repeatMode = useEmifyStore((s) => s.repeatMode);
  const activeDeck = useEmifyStore((s) => s.activeDeck);
  const transitionMode = useEmifyStore((s) => s.transitionMode);

  const queue = useEmifyStore((s) => s.queue);
  const queueIndex = useEmifyStore((s) => s.queueIndex);
  const tracks = useEmifyStore((s) => s.tracks);
  const albums = useEmifyStore((s) => s.albums);
  const playlists = useEmifyStore((s) => s.playlists);
  const recentTracks = useEmifyStore((s) => s.recentTracks);
  const companionUrl = useEmifyStore((s) => s.serverConfig.companionUrl);
  const companionConnected = useEmifyStore((s) => s.companionConnected);

  const togglePlay = useEmifyStore((s) => s.togglePlay);
  const nextTrack = useEmifyStore((s) => s.nextTrack);
  const prevTrack = useEmifyStore((s) => s.prevTrack);
  const toggleStar = useEmifyStore((s) => s.toggleStar);
  const setShuffleMode = useEmifyStore((s) => s.setShuffleMode);
  const shuffleUpcomingOnce = useEmifyStore((s) => s.shuffleUpcomingOnce);
  const shuffleMode = useEmifyStore((s) => s.shuffleMode);
  const cycleRepeatMode = useEmifyStore((s) => s.cycleRepeatMode);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const loadAlbumAndPlay = useEmifyStore((s) => s.loadAlbumAndPlay);
  const openPlaylist = useEmifyStore((s) => s.openPlaylist);

  const [tab, setTab] = useState<CarTab>("now_playing");
  const [radioBusy, setRadioBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, setOpen]);

  const homeItems = useMemo<Track[]>(() => {
    const base = recentTracks.length > 0 ? recentTracks : tracks;
    return base.slice(0, 12);
  }, [recentTracks, tracks]);

  const favoriteTracks = useMemo<Track[]>(
    () => tracks.filter((t) => t.starred).slice(0, 18),
    [tracks]
  );

  const upNextTracks = useMemo<Track[]>(() => {
    if (queue.length === 0) return [];
    return queue.slice(queueIndex + 1, queueIndex + 15);
  }, [queue, queueIndex]);

  if (!open) return null;

  const progressPct =
    track && duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;
  const palette0 = track?.palette?.[0] || "#7c3aed";
  const palette1 = track?.palette?.[1] || "#4c1d95";

  const handleStartRadio = async () => {
    if (!track || radioBusy) return;
    setRadioBusy(true);
    try {
      const res = await generateTunableRadio(
        track,
        "Blend",
        tracks,
        companionUrl,
        companionConnected
      );
      if (res.tracks.length > 0) {
        playTrack(res.tracks[0], res.tracks, 0);
        notify(`MuseAI Radio started (${res.tracks.length} tracks)`);
      }
    } finally {
      setRadioBusy(false);
    }
  };

  const handlePlayAlbum = (album: Album) => {
    void loadAlbumAndPlay(album);
    setTab("now_playing");
  };

  const handleOpenPlaylist = (pl: PlaylistSummary) => {
    void openPlaylist(pl);
    setOpen(false);
  };

  const TABS: Array<{ id: CarTab; label: string; icon: typeof Home }> = [
    { id: "home", label: "Home", icon: Home },
    { id: "albums", label: "Albums", icon: Disc3 },
    { id: "playlists", label: "Playlists", icon: ListMusic },
    { id: "favorites", label: "Favorites", icon: Heart },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Gamify Car Mode"
      className="fixed inset-0 z-50 flex flex-col overflow-hidden bg-[#0b0c12] text-white pt-[max(0.5rem,env(safe-area-inset-top))] pb-[max(0.5rem,env(safe-area-inset-bottom))] pl-[max(0.5rem,env(safe-area-inset-left))] pr-[max(0.5rem,env(safe-area-inset-right))]"
    >
      {/* Dynamic UltraBlur Cover-Art Backdrop */}
      <div className="pointer-events-none absolute inset-0 -z-10 overflow-hidden" aria-hidden="true">
        {track?.coverArtUrl && (
          <img
            src={track.coverArtUrl}
            alt=""
            className="h-full w-full scale-125 object-cover opacity-[0.16] blur-[80px] saturate-150 transition-opacity duration-700"
          />
        )}
        <div
          className="absolute -left-20 -top-20 h-96 w-96 rounded-full opacity-30 blur-[120px]"
          style={{ background: `radial-gradient(circle, ${palette0}, transparent 70%)` }}
        />
        <div
          className="absolute -bottom-24 right-0 h-96 w-96 rounded-full opacity-25 blur-[120px]"
          style={{ background: `radial-gradient(circle, ${palette1}, transparent 70%)` }}
        />
        <div className="absolute inset-0 bg-gradient-to-b from-[#08090f]/60 via-[#08090f]/45 to-[#08090f]/90" />
      </div>

      {/* Top CarPlay / Android Auto Template Header */}
      <header className="relative z-10 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] bg-[#0b0c12]/70 px-3 py-2.5 backdrop-blur-xl sm:px-5">
        <div className="flex min-w-0 items-center gap-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <div className="mr-1 flex shrink-0 items-center gap-2">
            <img
              src="/icons/iconlogo.svg"
              alt="Gamify"
              draggable={false}
              className="h-7 w-7 shrink-0 object-contain"
            />
            <span className="hidden text-sm font-extrabold tracking-tight text-white sm:inline">
              Gamify Car
            </span>
          </div>

          {TABS.map(({ id, label, icon: Icon }) => {
            const active = tab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setTab(id)}
                className={`inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-semibold transition ${
                  active
                    ? "bg-white/[0.12] text-white ring-1 ring-white/[0.16]"
                    : "bg-white/[0.04] text-zinc-300 hover:bg-white/[0.1] hover:text-white"
                }`}
              >
                <Icon className={`h-4 w-4 ${active ? "text-violet-400" : "text-zinc-400"}`} />
                <span>{label}</span>
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setTab("now_playing")}
            className={`inline-flex min-h-[44px] items-center gap-2 rounded-full border px-4 py-2 text-xs font-semibold transition ${
              tab === "now_playing"
                ? "border-violet-400/55 bg-violet-500/20 text-violet-100"
                : "border-white/[0.1] bg-white/[0.06] text-zinc-200 hover:bg-white/[0.14]"
            }`}
          >
            <Car className="h-4 w-4 text-violet-300" />
            <span>Now Playing</span>
          </button>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="Exit Car Mode"
            title="Exit Car Mode"
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full border border-white/[0.1] bg-white/[0.06] text-zinc-200 transition hover:bg-white/[0.16] hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      </header>

      {/* Main Content */}
      {tab === "now_playing" && (
        <div className="relative z-10 flex min-h-0 flex-1 flex-col justify-between gap-3 overflow-y-auto px-4 py-4 sm:px-7 sm:py-5">
          {/* Auto Mix Telemetry Pill */}
          <div className="flex items-center justify-center gap-2 text-xs text-zinc-400">
            <Sparkles className="h-3.5 w-3.5 text-violet-400" />
            <span className="font-medium capitalize text-zinc-200">
              {transitionMode.replace("_", " ")}
            </span>
            <span className="text-zinc-600">·</span>
            <span>Deck {activeDeck}</span>
            {typeof track?.bpm === "number" && track.bpm > 0 && (
              <>
                <span className="text-zinc-600">·</span>
                <span className="tabular-nums">{track.bpm} BPM</span>
              </>
            )}
          </div>

          {/* Center Hero: Cover + Track Info + Inline Up Next (landscape / wide) */}
          {track ? (
            <div className="mx-auto grid w-full max-w-5xl flex-1 grid-cols-1 items-center gap-5 md:grid-cols-12">
              <div className="flex flex-col items-center gap-5 sm:flex-row md:col-span-8">
                <div className="relative h-44 w-44 shrink-0 sm:h-52 sm:w-52">
                  {track.coverArtUrl && (
                    <img
                      src={track.coverArtUrl}
                      alt=""
                      aria-hidden="true"
                      className="pointer-events-none absolute -inset-2 -z-10 h-full w-full rounded-3xl object-cover opacity-50 blur-2xl"
                    />
                  )}
                  <div className="relative h-full w-full overflow-hidden rounded-2xl bg-zinc-900 shadow-2xl shadow-black/80 ring-2 ring-white/15">
                    {track.coverArtUrl ? (
                      <img
                        src={track.coverArtUrl}
                        alt={track.title}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center text-zinc-500">
                        <Disc3 className="h-14 w-14" />
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => toggleStar(track.id)}
                      aria-label="Toggle favorite"
                      className={`absolute right-2.5 top-2.5 flex h-11 w-11 items-center justify-center rounded-full border backdrop-blur-md transition active:scale-90 ${
                        track.starred
                          ? "border-violet-400/60 bg-black/65 text-violet-300"
                          : "border-white/15 bg-black/50 text-zinc-200 hover:bg-black/75"
                      }`}
                    >
                      <Heart
                        className={`h-5 w-5 ${
                          track.starred ? "fill-violet-400 text-violet-400" : ""
                        }`}
                      />
                    </button>
                  </div>
                </div>

                <div className="min-w-0 flex-1 space-y-1.5 text-center sm:text-left">
                  <span className="inline-flex items-center rounded-full border border-white/[0.1] bg-white/[0.06] px-3 py-0.5 text-xs font-medium text-zinc-300">
                    {track.year ? `${track.year} · ` : ""}
                    {track.suffix?.toUpperCase() || "AUDIO"}
                  </span>
                  <h2 className="truncate text-2xl font-extrabold tracking-tight text-white sm:text-3xl">
                    {track.title}
                  </h2>
                  <p className="truncate text-base font-medium text-zinc-200">{track.artist}</p>
                  <p className="truncate text-xs text-zinc-400">{track.album}</p>

                  {/* Slim Scrubber */}
                  <div className="space-y-1.5 pt-3">
                    <div className="h-2 w-full overflow-hidden rounded-full bg-white/15">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-violet-400 via-fuchsia-300 to-white transition-all"
                        style={{ width: `${progressPct}%` }}
                      />
                    </div>
                    <div className="flex justify-between text-xs font-medium tabular-nums text-zinc-400">
                      <span>{fmtTime(currentTime)}</span>
                      <span>-{fmtTime(Math.max(0, duration - currentTime))}</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Inline Up Next Preview Card (visible on tablet/landscape phones, eliminates dead space) */}
              {upNextTracks.length > 0 && (
                <div className="hidden flex-col gap-2 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3 backdrop-blur-md md:col-span-4 md:flex">
                  <div className="flex items-center justify-between px-1">
                    <span className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                      Up Next
                    </span>
                    <button
                      type="button"
                      onClick={() => setTab("queue")}
                      className="text-xs font-semibold text-violet-300 hover:text-violet-200"
                    >
                      All ({upNextTracks.length})
                    </button>
                  </div>
                  {upNextTracks.slice(0, 3).map((nextT) => (
                    <button
                      key={nextT.id}
                      type="button"
                      onClick={() => playTrack(nextT, queue)}
                      className="flex min-h-[48px] w-full items-center gap-2.5 rounded-xl border border-white/[0.06] bg-white/[0.04] px-2.5 py-1.5 text-left transition hover:border-violet-400/40 hover:bg-white/[0.1]"
                    >
                      {nextT.coverArtUrl && (
                        <img
                          src={nextT.coverArtUrl}
                          alt={nextT.title}
                          loading="lazy"
                          className="h-9 w-9 shrink-0 rounded-lg object-cover"
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-bold text-white">{nextT.title}</div>
                        <div className="truncate text-xs text-zinc-400">{nextT.artist}</div>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 text-zinc-400">
              <Disc3 className="h-12 w-12 opacity-60" />
              <p className="text-sm font-medium">Pick a track from Home, Albums, or Playlists</p>
            </div>
          )}

          {/* Large Car-Safe Transport Dock */}
          <div className="glass-surface mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/[0.09] px-4 py-3 shadow-2xl shadow-black/60 sm:px-6">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  if (shuffleMode === "smart") setShuffleMode("off");
                  else shuffleUpcomingOnce();
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setShuffleMode("smart");
                }}
                aria-label="Shuffle"
                className={`flex min-h-[48px] min-w-[48px] items-center justify-center rounded-full border transition active:scale-95 ${
                  shuffleMode === "smart"
                    ? "border-violet-400/55 bg-violet-500/20 text-violet-200"
                    : "border-white/[0.08] bg-white/[0.05] text-zinc-300 hover:bg-white/[0.12]"
                }`}
              >
                <Shuffle className="h-5 w-5" />
              </button>
              <button
                type="button"
                onClick={cycleRepeatMode}
                aria-label="Repeat"
                className={`flex min-h-[48px] min-w-[48px] items-center justify-center rounded-full border transition active:scale-95 ${
                  repeatMode !== "off"
                    ? "border-violet-400/55 bg-violet-500/20 text-violet-200"
                    : "border-white/[0.08] bg-white/[0.05] text-zinc-300 hover:bg-white/[0.12]"
                }`}
              >
                {repeatMode === "one" ? (
                  <Repeat1 className="h-5 w-5" />
                ) : (
                  <Repeat className="h-5 w-5" />
                )}
              </button>
            </div>

            <div className="flex items-center gap-3 sm:gap-5">
              <button
                type="button"
                onClick={prevTrack}
                aria-label="Previous track"
                className="flex min-h-[52px] min-w-[52px] items-center justify-center rounded-full bg-white/[0.07] text-white transition hover:bg-white/[0.16] active:scale-95"
              >
                <SkipBack className="h-6 w-6 fill-current" />
              </button>
              <button
                type="button"
                onClick={togglePlay}
                aria-label={isPlaying ? "Pause" : "Play"}
                className="flex h-16 w-16 items-center justify-center rounded-full bg-white text-black shadow-xl shadow-white/20 transition hover:scale-105 active:scale-95"
              >
                {isPlaying ? (
                  <Pause className="h-7 w-7 fill-current" />
                ) : (
                  <Play className="ml-0.5 h-7 w-7 fill-current" />
                )}
              </button>
              <button
                type="button"
                onClick={nextTrack}
                aria-label="Next track"
                className="flex min-h-[52px] min-w-[52px] items-center justify-center rounded-full bg-white/[0.07] text-white transition hover:bg-white/[0.16] active:scale-95"
              >
                <SkipForward className="h-6 w-6 fill-current" />
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!track || radioBusy}
                onClick={() => void handleStartRadio()}
                className="inline-flex min-h-[48px] items-center gap-1.5 rounded-full border border-violet-400/35 bg-violet-500/15 px-4 text-xs font-semibold text-violet-200 transition hover:bg-violet-500/25 active:scale-95 disabled:opacity-40"
              >
                <Sparkles className="h-4 w-4" />
                <span>{radioBusy ? "Starting…" : "Radio"}</span>
              </button>
              <button
                type="button"
                onClick={() => setTab("queue")}
                className="inline-flex min-h-[48px] items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.06] px-4 text-xs font-semibold text-zinc-100 transition hover:bg-white/[0.14] active:scale-95"
              >
                <ListMusic className="h-4 w-4" />
                <span>Queue</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Browse: Home & Favorites Grid */}
      {(tab === "home" || tab === "favorites") && (
        <div className="relative z-10 flex-1 overflow-y-auto p-4 sm:p-6">
          <div className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
            <Sparkles className="h-4 w-4" />
            <span>{tab === "home" ? "Recently Played & Quick Picks" : "Favorite Tracks"}</span>
          </div>
          <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 lg:grid-cols-4">
            {(tab === "home" ? homeItems : favoriteTracks).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  playTrack(t, tab === "home" ? homeItems : favoriteTracks);
                  setTab("now_playing");
                }}
                className={`group relative aspect-square overflow-hidden rounded-2xl text-left shadow-xl shadow-black/60 transition active:scale-[0.98] ${
                  track?.id === t.id
                    ? "ring-2 ring-violet-400/80"
                    : "ring-1 ring-white/15 hover:ring-violet-400/50"
                }`}
              >
                {t.coverArtUrl ? (
                  <img
                    src={t.coverArtUrl}
                    alt={t.title}
                    loading="lazy"
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center bg-zinc-900 text-zinc-500">
                    <Disc3 className="h-10 w-10" />
                  </div>
                )}
                {t.year && (
                  <span className="absolute left-2.5 top-2.5 rounded-md bg-black/65 px-2 py-0.5 text-xs font-semibold text-zinc-200 backdrop-blur-md">
                    {t.year}
                  </span>
                )}
                <div className="absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 bg-gradient-to-t from-black/95 via-black/75 to-transparent px-3 pb-3 pt-10">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-bold leading-tight text-white">
                      {t.title}
                    </div>
                    <div className="truncate text-xs text-zinc-300">{t.artist}</div>
                  </div>
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-violet-600 text-white shadow-lg shadow-violet-600/40">
                    <Play className="ml-0.5 h-4 w-4 fill-current" />
                  </span>
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Browse: Albums Grid */}
      {tab === "albums" && (
        <div className="relative z-10 flex-1 overflow-y-auto p-4 sm:p-6">
          <div className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
            <Disc3 className="h-4 w-4" />
            <span>Albums</span>
          </div>
          <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 lg:grid-cols-4">
            {albums.slice(0, 24).map((alb) => (
              <button
                key={alb.id}
                type="button"
                onClick={() => handlePlayAlbum(alb)}
                className="group relative aspect-square overflow-hidden rounded-2xl text-left shadow-xl shadow-black/60 ring-1 ring-white/15 transition hover:ring-violet-400/50 active:scale-[0.98]"
              >
                {alb.coverArtUrl ? (
                  <img
                    src={alb.coverArtUrl}
                    alt={alb.name}
                    loading="lazy"
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center bg-zinc-900 text-zinc-500">
                    <Disc3 className="h-10 w-10" />
                  </div>
                )}
                {alb.year && (
                  <span className="absolute left-2.5 top-2.5 rounded-md bg-black/65 px-2 py-0.5 text-xs font-semibold text-zinc-200 backdrop-blur-md">
                    {alb.year}
                  </span>
                )}
                <div className="absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 bg-gradient-to-t from-black/95 via-black/75 to-transparent px-3 pb-3 pt-10">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-bold leading-tight text-white">
                      {alb.name}
                    </div>
                    <div className="truncate text-xs text-zinc-300">{alb.artist}</div>
                  </div>
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-violet-600 text-white shadow-lg shadow-violet-600/40">
                    <Play className="ml-0.5 h-4 w-4 fill-current" />
                  </span>
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Browse: Playlists List */}
      {tab === "playlists" && (
        <div className="relative z-10 flex-1 overflow-y-auto p-4 sm:p-6">
          <div className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
            <ListMusic className="h-4 w-4" />
            <span>Playlists</span>
          </div>
          <div className="space-y-2.5">
            {playlists.map((pl) => (
              <button
                key={pl.id}
                type="button"
                onClick={() => handleOpenPlaylist(pl)}
                className="glass-card flex min-h-[68px] w-full items-center gap-4 rounded-2xl p-3 text-left transition hover:border-violet-400/45 hover:bg-white/[0.08]"
              >
                {pl.coverArtUrl ? (
                  <img
                    src={pl.coverArtUrl}
                    alt={pl.name}
                    loading="lazy"
                    className="h-14 w-14 shrink-0 rounded-xl object-cover ring-1 ring-white/15"
                  />
                ) : (
                  <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl bg-white/[0.06] text-zinc-400">
                    <ListMusic className="h-6 w-6" />
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-base font-bold text-white">{pl.name}</div>
                  <div className="text-xs text-zinc-400">
                    {pl.songCount} tracks{pl.durationLabel ? ` · ${pl.durationLabel}` : ""}
                  </div>
                </div>
                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-violet-600 text-white shadow-lg shadow-violet-600/35">
                  <Play className="ml-0.5 h-5 w-5 fill-current" />
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Queue View */}
      {tab === "queue" && (
        <div className="relative z-10 flex-1 overflow-y-auto p-4 sm:p-6">
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
              <ListMusic className="h-4 w-4" />
              <span>Up Next Queue ({upNextTracks.length})</span>
            </div>
            <button
              type="button"
              onClick={() => setTab("now_playing")}
              className="min-h-[40px] rounded-full border border-white/[0.1] bg-white/[0.06] px-4 text-xs font-semibold text-zinc-200 hover:bg-white/[0.14]"
            >
              Back to Player
            </button>
          </div>
          <div className="space-y-2">
            {upNextTracks.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  playTrack(t, queue);
                  setTab("now_playing");
                }}
                className="flex min-h-[60px] w-full items-center gap-3.5 rounded-2xl border border-white/[0.08] bg-white/[0.04] px-3.5 py-2 text-left transition hover:border-violet-400/45 hover:bg-white/[0.1]"
              >
                {t.coverArtUrl && (
                  <img
                    src={t.coverArtUrl}
                    alt={t.title}
                    loading="lazy"
                    className="h-11 w-11 shrink-0 rounded-xl object-cover"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-bold text-white">{t.title}</div>
                  <div className="truncate text-xs text-zinc-400">
                    {t.artist} · {t.album}
                  </div>
                </div>
                <span className="text-xs font-medium tabular-nums text-zinc-400">
                  {fmtTime(t.durationSecs)}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
