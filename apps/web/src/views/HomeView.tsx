import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Compass,
  Download,
  Flower2,
  Heart,
  History,
  Leaf,
  ListMusic,
  MoreVertical,
  Play,
  RefreshCw,
  Shuffle,
  Snowflake,
  Sparkles,
  Sun,
  Users,
  X,
} from "lucide-react";
import { AlbumContextMenu, type AlbumContextMenuState } from "../components/AlbumContextMenu";
import { ArtistContextMenu, type ArtistContextMenuState } from "../components/ArtistContextMenu";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";
import { PlaylistContextMenu, type PlaylistContextMenuState } from "../components/PlaylistContextMenu";
import { anchorDailyCutFlow, MixCollageArt } from "../components/DiscoverMixesSection";
import { FavoriteTracksCanvas } from "../components/FavoriteTracksCanvas";
import { LookbackSceneLayer } from "../components/LookbackSceneLayer";
import { PlayingEqBars } from "../components/PlayingEqBars";
import { SwipeableTrackRow } from "../components/SwipeableTrackRow";
import { WrappedStoryModal, computeWrappedStats } from "../components/WrappedStoryModal";
import { useViewportProfile } from "../hooks/useViewportProfile";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import {
  buildCircadianDailyCut,
  getHiddenDailyMixIds,
  getNextCircadianRefreshAt,
  loadOrGenerateDailyMixes,
  subscribeDailyMixes,
} from "../lib/dailyMixEngine";
import {
  buildRecapMixPlaylist,
  dismissRecapBanner,
  getActiveRecapWindow,
  getOrFreezeLookbackMixesForYear,
  isRecapBannerDismissed,
  resolveLookbackThemeMeta,
  subscribeRecapDebugDate,
} from "../lib/seasonalRecap";
import {
  getLocalPlaylistsAccountKey,
  loadLocalPlaylists,
  registerPlaylistPlaybackQueue,
  resolveLocalPlaylistTracks,
  subscribeLocalPlaylists,
  toPlaylistSummary,
  type LocalPlaylist,
} from "../lib/localPlaylists";
import { getActiveSubsonicClient } from "../store/clientContext";
import { computeTotalAlbumCount } from "../store/slices/catalogSlice";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Album, ArtistSummary, Track } from "../types/music";

function scrollContainer(ref: React.RefObject<HTMLDivElement | null>, dir: -1 | 1) {
  const el = ref.current;
  if (!el) return;
  const amount = Math.max(260, Math.floor(el.clientWidth * 0.78));
  el.scrollBy({ left: dir * amount, behavior: "smooth" });
}

export function HomeView() {
  const viewport = useViewportProfile();
  const isPhone = viewport.width < 640;
  const tracks = useEmifyStore((s) => s.tracks);
  const albums = useEmifyStore((s) => s.albums);
  const artists = useEmifyStore((s) => s.artists);
  const totalTrackCount = useEmifyStore((s) => s.totalTrackCount);
  const storeTotalAlbumCount = useEmifyStore((s) => s.totalAlbumCount);
  const thinViewActive = useEmifyStore((s) => s.thinViewActive);
  const genres = useEmifyStore((s) => s.genres);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const recentTracks = useEmifyStore((s) => s.recentTracks);
  const recentTrackIds = useEmifyStore((s) => s.recentTrackIds);
  const favoritePlaylistIds = useEmifyStore((s) => s.favoritePlaylistIds);
  const offlineTrackIds = useEmifyStore((s) => s.offlineTrackIds);
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const currentTrackId = useEmifyStore((s) => s.currentTrack?.id);
  const isPlaying = useEmifyStore((s) => s.isPlaying);

  const setActiveTab = useEmifyStore((s) => s.setActiveTab);
  const setSelectedGenre = useEmifyStore((s) => s.setSelectedGenre);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const toggleFavoritePlaylist = useEmifyStore((s) => s.toggleFavoritePlaylist);
  const openAlbum = useEmifyStore((s) => s.openAlbum);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const navigate = useEmifyStore((s) => s.navigate);
  const loadAlbumAndPlay = useEmifyStore((s) => s.loadAlbumAndPlay);
  const resyncLibrary = useEmifyStore((s) => s.resyncLibrary);
  const resyncingLibrary = useEmifyStore((s) => s.resyncingLibrary);
  const [homeSyncTick, setHomeSyncTick] = useState(0);
  const [dailyMixTick, setDailyMixTick] = useState(0);
  const [circadianTick, setCircadianTick] = useState(0);

  useEffect(() => {
    return subscribeDailyMixes(() => setDailyMixTick((n) => n + 1));
  }, []);

  // Auto-morph Circadian Cut at every 4-hour circadian window boundary (Gamify Full exclusive)
  useEffect(() => {
    if (IS_GAMIFY_LITE || typeof window === "undefined") return;
    const msUntilRefresh = Math.max(5_000, getNextCircadianRefreshAt(new Date()) - Date.now() + 500);
    const timer = window.setTimeout(() => {
      setCircadianTick((n) => n + 1);
    }, Math.min(msUntilRefresh, 4 * 3600 * 1000));
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        setCircadianTick((n) => n + 1);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      window.clearTimeout(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [circadianTick]);

  const circadianCut = useMemo(() => {
    if (IS_GAMIFY_LITE || tracks.length === 0) return null;
    return buildCircadianDailyCut(tracks, { now: new Date() });
  }, [tracks, dailyMixTick, circadianTick]);

  // Scheduled Seasonal (Apr 1–7, Jul 1–7, Oct 1–7) & Yearly (Dec 1–14) Recap Banner
  const [recapDateTick, setRecapDateTick] = useState(0);
  useEffect(() => subscribeRecapDebugDate(() => setRecapDateTick((n) => n + 1)), []);

  const homeDailyMixes = useMemo(() => {
    const hiddenSet = new Set(getHiddenDailyMixIds());
    const daily = loadOrGenerateDailyMixes(tracks).filter((m) => !hiddenSet.has(m.id));
    const lookbacks = getOrFreezeLookbackMixesForYear(tracks).filter((m) => !hiddenSet.has(m.id));
    return lookbacks.length > 0 ? [...lookbacks, ...daily] : daily;
  }, [tracks, dailyMixTick, recapDateTick]);
  const activeRecapWindow = useMemo(() => getActiveRecapWindow(), [recapDateTick]);
  const [recapDismissed, setRecapDismissed] = useState(() =>
    activeRecapWindow ? isRecapBannerDismissed(activeRecapWindow.id) : false
  );
  useEffect(() => {
    setRecapDismissed(activeRecapWindow ? isRecapBannerDismissed(activeRecapWindow.id) : false);
  }, [activeRecapWindow, recapDateTick]);
  const [homeWrappedOpen, setHomeWrappedOpen] = useState(false);
  const recapPreview = useMemo(() => {
    if (!activeRecapWindow || tracks.length === 0) return null;
    const stats = computeWrappedStats(tracks, activeRecapWindow.wrappedPeriod);
    const collageCovers = Array.from(
      new Set(
        [
          ...stats.topAlbums.map((a) => a.coverArtUrl),
          ...stats.topArtists.map((a) => a.coverArtUrl),
          ...stats.topTracks.map((t) => t.coverArtUrl),
        ].filter((u): u is string => Boolean(u))
      )
    ).slice(0, 4);
    return { stats, collageCovers };
  }, [activeRecapWindow, tracks]);

  const [randomAlbums, setRandomAlbums] = useState<Album[]>([]);
  const [randomPos, setRandomPos] = useState(0);
  const [starredTracks, setStarredTracks] = useState<Track[]>([]);
  const [starredArtists, setStarredArtists] = useState<ArtistSummary[]>([]);
  const [serverRecentTracks, setServerRecentTracks] = useState<Track[]>([]);
  const [rediscoverAlbums, setRediscoverAlbums] = useState<Album[]>([]);

  const [shufflingRandom, setShufflingRandom] = useState(false);
  const [refreshingRediscover, setRefreshingRediscover] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [albumMenu, setAlbumMenu] = useState<AlbumContextMenuState | null>(null);
  const [playlistMenu, setPlaylistMenu] = useState<PlaylistContextMenuState | null>(null);
  const [artistMenu, setArtistMenu] = useState<ArtistContextMenuState | null>(null);
  const [isDraggingRandom, setIsDraggingRandom] = useState(false);

  const randomPosRef = useRef(0);
  const randomTargetRef = useRef(0);
  const randomVelRef = useRef(0);
  const randomDraggingRef = useRef(false);
  const randomDragRef = useRef<{
    startX: number;
    startPos: number;
    lastX: number;
    lastT: number;
    moved: number;
  } | null>(null);
  const genresScrollRef = useRef<HTMLDivElement>(null);
  const recentScrollRef = useRef<HTMLDivElement>(null);
  const playlistsScrollRef = useRef<HTMLDivElement>(null);
  const artistsScrollRef = useRef<HTMLDivElement>(null);
  const newestScrollRef = useRef<HTMLDivElement>(null);
  const rediscoverScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const client = getActiveSubsonicClient();
    if (sessionStatus !== "authenticated" || !client) {
      setRandomAlbums([]);
      setStarredTracks([]);
      setStarredArtists([]);
      setServerRecentTracks([]);
      setRediscoverAlbums([]);
      return;
    }

    let cancelled = false;

    const loadHomeFeeds = async () => {
      const [randomRes, starredRes, recentAlbRes, frequentAlbRes] = await Promise.allSettled([
        client.getAlbums("random", 12, 0),
        client.getStarred(),
        client.getAlbums("recent", 12, 0),
        client.getAlbums("frequent", 24, 0),
      ]);
      if (cancelled) return;

      const randList = randomRes.status === "fulfilled" ? randomRes.value : [];
      const recentAlbs = recentAlbRes.status === "fulfilled" ? recentAlbRes.value : [];
      const freqAlbs = frequentAlbRes.status === "fulfilled" ? frequentAlbRes.value : [];

      if (randList.length > 0) setRandomAlbums(randList);

      if (starredRes.status === "fulfilled") {
        setStarredTracks(starredRes.value.tracks);
        setStarredArtists(starredRes.value.artists);
      }

      // Build Rediscover Albums: frequent + random albums excluding recently played & newest 8
      const recentIds = new Set(recentAlbs.map((a) => a.id));
      const newestIds = new Set(albums.slice(0, 8).map((a) => a.id));
      const seenRediscover = new Set<string>();
      const rediscoverPool: Album[] = [];
      for (const alb of [...freqAlbs, ...randList]) {
        if (!recentIds.has(alb.id) && !newestIds.has(alb.id) && !seenRediscover.has(alb.id)) {
          seenRediscover.add(alb.id);
          rediscoverPool.push(alb);
        }
      }
      if (rediscoverPool.length > 0) {
        setRediscoverAlbums(rediscoverPool);
      }

      // Fetch tracks from recently played albums and strictly keep individual tracks with real `lastPlayed` timestamps
      if (recentAlbs.length > 0) {
        const recentTrackResults = await Promise.allSettled(
          recentAlbs.slice(0, 10).map((a) => client.getAlbumTracks(a.id))
        );
        if (cancelled) return;
        const playedTracks: Track[] = [];
        const seenTrackIds = new Set<string>();
        for (const r of recentTrackResults) {
          if (r.status === "fulfilled") {
            for (const t of r.value) {
              if (t.lastPlayed && !seenTrackIds.has(t.id)) {
                seenTrackIds.add(t.id);
                playedTracks.push(t);
              }
            }
          }
        }
        playedTracks.sort((a, b) => Date.parse(b.lastPlayed || "0") - Date.parse(a.lastPlayed || "0"));
        if (playedTracks.length > 0) setServerRecentTracks(playedTracks.slice(0, 28));
      }
    };

    void loadHomeFeeds();

    return () => {
      cancelled = true;
    };
  }, [sessionStatus, homeSyncTick]);

  // 1. Top Random Picks (Silky 60fps Continuous Spring 3D CoverFlow)
  const heroAlbums = useMemo(() => {
    if (randomAlbums.length > 0) return randomAlbums;
    return albums.slice(0, 12);
  }, [randomAlbums, albums]);

  // Smooth spring + inertia animation loop for Random Picks 3D CoverFlow
  useEffect(() => {
    if (typeof window === "undefined" || heroAlbums.length === 0) return;
    let rafId = 0;
    let lastT = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastT) / 1000));
      lastT = now;

      if (!randomDraggingRef.current) {
        const diff = randomTargetRef.current - randomPosRef.current;
        if (Math.abs(diff) > 0.001) {
          // Critically-damped smooth exponential spring
          randomPosRef.current += diff * (1 - Math.exp(-11 * dt));
          setRandomPos(randomPosRef.current);
        } else if (randomPosRef.current !== randomTargetRef.current) {
          randomPosRef.current = randomTargetRef.current;
          setRandomPos(randomPosRef.current);
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [heroAlbums.length]);

  const roundedRandomPos = Math.round(randomPos);
  const activeRandomIndex =
    heroAlbums.length > 0
      ? ((roundedRandomPos % heroAlbums.length) + heroAlbums.length) % heroAlbums.length
      : 0;
  const activeHeroAlbum = heroAlbums[activeRandomIndex] ?? null;

  const stepRandom = (delta: number) => {
    if (heroAlbums.length === 0) return;
    randomTargetRef.current = Math.round(randomTargetRef.current) + delta;
  };

  // 2. Genres (single-line scrollable chip bar)
  const visibleGenres = genres.slice(0, 36);

  // 3. Favorite Tracks (Infinite 2D Auto-Drifting Canvas)
  const { favoriteTrackList, favoritesAreFallback } = useMemo(() => {
    const map = new Map<string, Track>();
    for (const t of starredTracks) map.set(t.id, t);
    for (const t of tracks) {
      if (t.starred && !map.has(t.id)) map.set(t.id, t);
    }
    const starredList = Array.from(map.values());
    if (starredList.length > 0) {
      return { favoriteTrackList: starredList, favoritesAreFallback: false };
    }
    const fallback = [...tracks]
      .sort((a, b) => (b.plays ?? 0) - (a.plays ?? 0))
      .slice(0, 24);
    return { favoriteTrackList: fallback, favoritesAreFallback: true };
  }, [starredTracks, tracks]);

  // 4. Last Played Tracks (True individual track history by `lastPlayed` timestamp + local plays)
  const lastPlayedTracks = useMemo(() => {
    const seen = new Set<string>();
    const out: Track[] = [];
    const trackById = new Map(tracks.map((t) => [t.id, t]));

    const push = (t: Track | undefined) => {
      if (!t || seen.has(t.id)) return;
      seen.add(t.id);
      out.push(t);
    };

    // 1. Individual tracks played in this Emify session (exact order)
    for (const t of recentTracks) push(t);
    for (const id of recentTrackIds) push(trackById.get(id));

    // 2. Individual tracks with real Navidrome `played` timestamps, sorted strictly newest first
    const timestampedMap = new Map<string, Track>();
    for (const t of [...serverRecentTracks, ...tracks]) {
      if (t.lastPlayed && !timestampedMap.has(t.id)) {
        timestampedMap.set(t.id, t);
      }
    }
    const sortedByLastPlayed = Array.from(timestampedMap.values()).sort(
      (a, b) => Date.parse(b.lastPlayed || "0") - Date.parse(a.lastPlayed || "0")
    );
    for (const t of sortedByLastPlayed) {
      push(t);
      if (out.length >= 24) break;
    }

    // 3. Only if zero timestamped/session tracks exist (e.g. Demo Mode), fall back to playCount
    if (out.length === 0) {
      const byPlays = [...tracks].sort((a, b) => (b.plays ?? 0) - (a.plays ?? 0));
      for (const t of byPlays) {
        push(t);
        if (out.length >= 24) break;
      }
    }
    return out.slice(0, 24);
  }, [recentTracks, recentTrackIds, serverRecentTracks, tracks]);

  // 5. Favorite Playlists (local-first account-synced playlists, pinned first)
  const accountKey = useMemo(() => getLocalPlaylistsAccountKey(serverConfig), [serverConfig]);
  const [localPlaylists, setLocalPlaylists] = useState<LocalPlaylist[]>(() =>
    loadLocalPlaylists(accountKey)
  );

  useEffect(() => {
    setLocalPlaylists(loadLocalPlaylists(accountKey));
    return subscribeLocalPlaylists(() => {
      setLocalPlaylists(loadLocalPlaylists(accountKey));
    });
  }, [accountKey]);

  const localPlaylistItems = useMemo(
    () =>
      localPlaylists.map((local) => ({
        local,
        summary: toPlaylistSummary(local, tracks),
      })),
    [localPlaylists, tracks]
  );

  const orderedPlaylists = useMemo(() => {
    const favSet = new Set(favoritePlaylistIds);
    const pinned = localPlaylistItems.filter((item) => favSet.has(item.local.id));
    const rest = localPlaylistItems.filter((item) => !favSet.has(item.local.id));
    return [...pinned, ...rest];
  }, [localPlaylistItems, favoritePlaylistIds]);

  const openLocalPlaylist = (localPl: LocalPlaylist) => {
    const resolved = resolveLocalPlaylistTracks(localPl, tracks);
    useEmifyStore.setState({
      selectedPlaylistId: localPl.id,
      selectedPlaylistTracks: resolved,
      loadingDetail: false,
    });
    navigate("playlist_detail", { id: localPl.id });
  };

  // 6. Favorite Artists (starred artists, falling back to top artists by album count)
  const { favoriteArtistList, favoriteArtistsFallback } = useMemo(() => {
    if (starredArtists.length > 0) {
      return { favoriteArtistList: starredArtists, favoriteArtistsFallback: false };
    }
    const top = [...artists]
      .sort((a, b) => b.albumCount - a.albumCount)
      .slice(0, 16);
    return { favoriteArtistList: top, favoriteArtistsFallback: true };
  }, [starredArtists, artists]);

  // 7. Newly Added & Rediscover Albums
  const newlyAddedAlbums = useMemo(() => albums.slice(0, 20), [albums]);

  const effectiveRediscoverAlbums = useMemo(() => {
    if (rediscoverAlbums.length > 0) return rediscoverAlbums;
    if (albums.length > 8) return albums.slice(8, 24);
    return [...albums].reverse();
  }, [rediscoverAlbums, albums]);

  const shuffleRandomHero = async () => {
    setShufflingRandom(true);
    try {
      const client = getActiveSubsonicClient();
      if (sessionStatus === "authenticated" && client) {
        const fresh = await client.getAlbums("random", 12, 0);
        if (fresh.length > 0) {
          setRandomAlbums(fresh);
          randomPosRef.current = 0;
          randomTargetRef.current = 0;
          setRandomPos(0);
          return;
        }
      }
      const shuffled = [...albums].sort(() => Math.random() - 0.5).slice(0, 12);
      setRandomAlbums(shuffled);
      randomPosRef.current = 0;
      randomTargetRef.current = 0;
      setRandomPos(0);
    } catch {
      // keep existing
    } finally {
      setShufflingRandom(false);
    }
  };

  const refreshRediscover = async () => {
    setRefreshingRediscover(true);
    try {
      const client = getActiveSubsonicClient();
      if (sessionStatus === "authenticated" && client) {
        const [randList, recentList] = await Promise.all([
          client.getAlbums("random", 20, 0),
          client.getAlbums("recent", 12, 0).catch(() => [] as Album[]),
        ]);
        const recentIds = new Set(recentList.map((a) => a.id));
        const filtered = randList.filter((a) => !recentIds.has(a.id));
        const next = filtered.length > 0 ? filtered : randList;
        if (next.length > 0) {
          setRediscoverAlbums(next);
          rediscoverScrollRef.current?.scrollTo({ left: 0, behavior: "smooth" });
          return;
        }
      }
      const rotated = [...effectiveRediscoverAlbums].sort(() => Math.random() - 0.5);
      setRediscoverAlbums(rotated);
    } catch {
      // keep existing
    } finally {
      setRefreshingRediscover(false);
    }
  };

  const handlePlayPlaylist = (localPl: LocalPlaylist) => {
    const resolved = resolveLocalPlaylistTracks(localPl, tracks);
    if (resolved.length > 0) {
      registerPlaylistPlaybackQueue(resolved, localPl.id);
      playTrack(resolved[0], resolved);
      return;
    }
    openLocalPlaylist(localPl);
  };

  const totalAlbumCount = useMemo(
    () =>
      thinViewActive && storeTotalAlbumCount > 0
        ? storeTotalAlbumCount
        : computeTotalAlbumCount(albums, artists, tracks),
    [thinViewActive, storeTotalAlbumCount, albums, artists, tracks]
  );
  const displayedTrackCount =
    thinViewActive && totalTrackCount > 0
      ? Math.max(totalTrackCount, tracks.length)
      : tracks.length;

  return (
    <div className="min-w-0 space-y-5 pb-8">
      {/* Slim Home Action Strip with Resync Library */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          data-testid="home-library-summary"
          className="flex min-w-0 items-center gap-2 text-xs text-zinc-400"
        >
          <span className="shrink-0 font-semibold text-zinc-200">
            {totalAlbumCount.toLocaleString()} {totalAlbumCount === 1 ? "album" : "albums"}
          </span>
          <span className="text-zinc-600">·</span>
          <span className="shrink-0">
            {displayedTrackCount.toLocaleString()} {displayedTrackCount === 1 ? "track" : "tracks"}
          </span>
          {offlineTrackIds.length > 0 && !isPhone && viewport.width >= viewport.height && (
            <>
              <span className="hidden text-zinc-600 sm:inline">·</span>
              <button
                type="button"
                onClick={() => setActiveTab("tracks")}
                title={`${offlineTrackIds.length} track${offlineTrackIds.length === 1 ? "" : "s"} offline — Open Library`}
                className="hidden shrink-0 items-center gap-1 rounded-full border border-emerald-500/20 bg-emerald-500/[0.08] px-2 py-0.5 text-[11px] font-medium text-emerald-300 transition hover:bg-emerald-500/15 hover:text-emerald-200 sm:inline-flex"
              >
                <Download className="h-3 w-3 text-emerald-400" />
                <span>{offlineTrackIds.length} offline</span>
              </button>
            </>
          )}
        </div>
        <button
          type="button"
          disabled={resyncingLibrary}
          onClick={async () => {
            notify("Resyncing library…");
            await resyncLibrary({ triggerServerScan: true });
            setHomeSyncTick((n) => n + 1);
            notify("Library resynced", { tone: "success" });
          }}
          className="inline-flex h-8 items-center gap-1.5 rounded-full border border-white/[0.09] bg-white/[0.04] px-3.5 text-xs font-semibold text-zinc-200 transition hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white disabled:opacity-50"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${resyncingLibrary ? "animate-spin text-violet-300" : "text-violet-300"}`}
          />
          {resyncingLibrary ? "Resyncing…" : "Resync Library"}
        </button>
      </div>

      {/* 1. Random Picks — Space-Efficient Infinite Wrap-Around 3D CoverFlow */}
      {heroAlbums.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-violet-400" />
              <h2 className="text-lg font-bold tracking-tight text-zinc-100">Random Picks</h2>
            </div>
            <div className="flex items-center gap-1 text-zinc-400">
              <span className="mr-1 font-mono text-[11px] tabular-nums text-zinc-500">
                {activeRandomIndex + 1} / {heroAlbums.length}
              </span>
              <button
                type="button"
                aria-label="Shuffle Random Picks"
                onClick={() => void shuffleRandomHero()}
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.07] hover:text-white"
              >
                <Shuffle className={`h-3.5 w-3.5 ${shufflingRandom ? "animate-spin text-violet-300" : ""}`} />
                <span className="hidden sm:inline">Shuffle</span>
              </button>
              <button
                type="button"
                aria-label="Previous Random Pick"
                onClick={() => stepRandom(-1)}
                className="rounded-lg p-1.5 hover:bg-white/[0.07] hover:text-white"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="Next Random Pick"
                onClick={() => stepRandom(1)}
                className="rounded-lg p-1.5 hover:bg-white/[0.07] hover:text-white"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div
            onWheel={(e) => {
              if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 4) {
                e.preventDefault();
                randomTargetRef.current += e.deltaX / 150;
                // Snap gently to nearest album after trackpad scroll settles
                const snapped = Math.round(randomTargetRef.current);
                if (Math.abs(randomTargetRef.current - snapped) < 0.15) {
                  randomTargetRef.current = snapped;
                }
              }
            }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              if ((e.target as HTMLElement | null)?.closest("button")) return;
              randomDraggingRef.current = true;
              randomVelRef.current = 0;
              randomDragRef.current = {
                startX: e.clientX,
                startPos: randomPosRef.current,
                lastX: e.clientX,
                lastT: performance.now(),
                moved: 0,
              };
            }}
            onPointerMove={(e) => {
              const drag = randomDragRef.current;
              if (!randomDraggingRef.current || !drag) return;
              const totalDx = e.clientX - drag.startX;
              const prevMoved = drag.moved;
              drag.moved = Math.max(drag.moved, Math.abs(totalDx));
              if (drag.moved <= 5) return;
              if (prevMoved <= 5) {
                setIsDraggingRandom(true);
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  // ignore
                }
              }

              const now = performance.now();
              const stepDt = Math.max(0.004, (now - drag.lastT) / 1000);
              const stepDx = e.clientX - drag.lastX;
              const instVel = -(stepDx / 135) / stepDt; // cards per second
              randomVelRef.current = randomVelRef.current * 0.55 + Math.max(-14, Math.min(14, instVel)) * 0.45;
              drag.lastX = e.clientX;
              drag.lastT = now;

              const nextPos = drag.startPos - totalDx / 135;
              randomPosRef.current = nextPos;
              randomTargetRef.current = nextPos;
              setRandomPos(nextPos);
            }}
            onPointerUp={(e) => {
              const drag = randomDragRef.current;
              if (!randomDraggingRef.current) return;
              randomDraggingRef.current = false;
              setIsDraggingRandom(false);
              if (drag && drag.moved > 5) {
                const paused = performance.now() - drag.lastT > 85;
                const momentumCards = paused ? 0 : Math.max(-2.4, Math.min(2.4, randomVelRef.current * 0.22));
                randomTargetRef.current = Math.round(randomPosRef.current + momentumCards);
              }
              try {
                if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }
              } catch {
                // ignore
              }
            }}
            onPointerCancel={() => {
              randomDraggingRef.current = false;
              setIsDraggingRandom(false);
              randomTargetRef.current = Math.round(randomPosRef.current);
            }}
            data-dark-overlay="true"
            className={`glass-card relative select-none overflow-hidden rounded-2xl border border-white/[0.08] touch-pan-y ${
              isDraggingRandom ? "cursor-grabbing" : "cursor-grab"
            }`}
            style={
              activeHeroAlbum
                ? {
                    background: `radial-gradient(ellipse at 50% 35%, ${activeHeroAlbum.palette[0]}30 0%, rgba(16, 17, 26, 0.92) 70%)`,
                  }
                : undefined
            }
          >
            {/* Silky Continuous 60fps 3D CoverFlow Stage */}
            <div
              className="relative flex h-40 w-full items-center justify-center overflow-hidden px-2 py-2 sm:h-48 sm:px-4"
              style={{ perspective: "1100px" }}
            >
              {([-4, -3, -2, -1, 0, 1, 2, 3, 4] as const).map((slotOffset) => {
                const len = heroAlbums.length;
                if (len < 3 && Math.abs(slotOffset) > 1) return null;
                if (len < 5 && Math.abs(slotOffset) > 2) return null;
                if (len < 7 && Math.abs(slotOffset) > 3) return null;
                const slotPos = roundedRandomPos + slotOffset;
                const idx = ((slotPos % len) + len) % len;
                const album = heroAlbums[idx];

                // Continuous fractional distance `d` from center -> 100% smooth interpolation!
                const d = slotPos - randomPos;
                const absD = Math.abs(d);
                if (absD > 4.6) return null;

                const isCenter = absD < 0.35;
                const sign = d < 0 ? -1 : 1;
                const step1 = isPhone ? 82 : 148;
                const step2 = isPhone ? 52 : 102;
                const translateX =
                  absD <= 1 ? d * step1 : sign * (step1 + (absD - 1) * step2);
                const rotateY = -Math.max(-1, Math.min(1, d)) * (isPhone ? 44 : 38);
                const scale = Math.max(
                  0.46,
                  1 - Math.min(absD, 1) * (isPhone ? 0.16 : 0.18) - Math.max(0, absD - 1) * (isPhone ? 0.11 : 0.1)
                );
                const opacity = Math.max(0.16, 1 - absD * (isPhone ? 0.19 : 0.21));
                const zIndex = Math.round(40 - absD * 8);

                return (
                  <div
                    key={`hero-slot-${slotPos}`}
                    onClick={() => {
                      if ((randomDragRef.current?.moved ?? 0) > 8) return;
                      if (isCenter) {
                        openAlbum(album);
                      } else {
                        randomTargetRef.current = slotPos;
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setAlbumMenu({ x: e.clientX, y: e.clientY, album });
                    }}
                    style={{
                      transform: `translate3d(${translateX}px, 0, 0) scale(${scale}) rotateY(${rotateY}deg)`,
                      opacity,
                      zIndex,
                    }}
                    className={`group absolute h-32 w-32 overflow-hidden rounded-xl shadow-2xl shadow-black/75 will-change-transform sm:h-44 sm:w-44 ${
                      isCenter
                        ? "ring-2 ring-violet-400/75"
                        : "ring-1 ring-white/10"
                    } ${Math.abs(slotOffset) === 4 ? "hidden xl:block" : ""}`}
                  >
                    <img
                      src={album.coverArtUrl}
                      alt={album.name}
                      draggable={false}
                      className="h-full w-full object-cover transition duration-500 group-hover:scale-105"
                    />
                    {isCenter && (
                      <>
                        {/* Integrated top-right year badge */}
                        {album.year && (
                          <span className="pointer-events-none absolute left-2 top-2 rounded-md bg-black/60 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-200 backdrop-blur-md">
                            {album.year}
                          </span>
                        )}
                        {/* Integrated bottom glass scrim with title, artist & Play button */}
                        <div className="absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 bg-gradient-to-t from-black/95 via-black/75 to-transparent px-2.5 pb-2.5 pt-8">
                          <div className="min-w-0 flex-1 text-left">
                            <div className="truncate text-xs font-bold leading-tight text-white">
                              {album.name}
                            </div>
                            <button
                              type="button"
                              data-touch-target="inline"
                              onClick={(e) => {
                                e.stopPropagation();
                                openArtist(album.artist, album.artistId);
                              }}
                              className="block max-w-full truncate text-[11px] text-zinc-300 hover:text-violet-300 hover:underline"
                            >
                              {album.artist}
                            </button>
                          </div>
                          <button
                            type="button"
                            aria-label={`Play ${album.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              loadAlbumAndPlay(album);
                            }}
                            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-violet-500 text-white shadow-lg transition hover:scale-105 hover:bg-violet-400"
                          >
                            <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      )}

      {/* 1b. Scheduled Seasonal / Yearly Gamify Lookback Banner (Apr 1–7, Jul 1–7, Oct 1–7, Dec 1–14) */}
      {activeRecapWindow && !recapDismissed && recapPreview && (() => {
        const themeMeta = resolveLookbackThemeMeta(activeRecapWindow.kind, activeRecapWindow.id);
        const lookbackTier = themeMeta.tier;
        const isYearlyLookback = themeMeta.isLoud;
        const SeasonIcon =
          themeMeta.iconName === "snowflake"
            ? Snowflake
            : themeMeta.iconName === "flower"
              ? Flower2
              : themeMeta.iconName === "sun"
                ? Sun
                : themeMeta.iconName === "leaf"
                  ? Leaf
                  : Sparkles;
        const stardustSpecs = [
          { left: "12%", top: "74%", size: 3, delay: "0s", dur: "4.8s", color: "bg-amber-200" },
          { left: "24%", top: "30%", size: 2.5, delay: "1.1s", dur: "5.4s", color: "bg-fuchsia-200" },
          { left: "38%", top: "82%", size: 3.5, delay: "0.5s", dur: "6.0s", color: "bg-white" },
          { left: "51%", top: "24%", size: 2.5, delay: "2.2s", dur: "4.9s", color: "bg-amber-300" },
          { left: "63%", top: "76%", size: 3, delay: "1.6s", dur: "5.6s", color: "bg-violet-200" },
          { left: "74%", top: "36%", size: 2.5, delay: "0.8s", dur: "5.1s", color: "bg-white" },
          { left: "84%", top: "70%", size: 3.5, delay: "2.7s", dur: "6.2s", color: "bg-amber-200" },
          { left: "92%", top: "28%", size: 2.5, delay: "1.9s", dur: "5.3s", color: "bg-fuchsia-200" },
        ];
        return (
        <section
          data-testid="home-recap-banner"
          data-lookback-tier={lookbackTier}
          className={`lookback-banner-shell glass-panel group relative overflow-hidden rounded-2xl border p-4 shadow-[0_16px_48px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.20)] backdrop-blur-2xl sm:p-5 ${
            isYearlyLookback ? "border-white/[0.22]" : "border-white/[0.14]"
          }`}
        >
          {/* Living Album-Art Prism: slowly drifting & breathing 4-cover mosaic */}
          {recapPreview.collageCovers.length > 0 && (
            <div
              aria-hidden="true"
              className={`lookback-prism-mosaic pointer-events-none absolute inset-0 grid grid-cols-4 overflow-hidden blur-2xl saturate-150 ${
                isYearlyLookback ? "opacity-45" : "opacity-30"
              }`}
            >
              {recapPreview.collageCovers.map((url, idx) => (
                <img
                  key={`bg-${url}-${idx}`}
                  src={url}
                  alt=""
                  loading="lazy"
                  className="h-full w-full object-cover"
                />
              ))}
            </div>
          )}

          {/* Counter-drifting seasonal / yearly liquid prism light orbs */}
          <div
            aria-hidden="true"
            className="lookback-prism-orb-a pointer-events-none absolute -left-16 -top-24 h-64 w-64 rounded-full blur-3xl"
          />
          <div
            aria-hidden="true"
            className="lookback-prism-orb-b pointer-events-none absolute -bottom-24 right-8 h-72 w-72 rounded-full blur-3xl"
          />

          {/* Theme-adaptive frosted readability veil (Dark / OLED / Light) */}
          <div
            aria-hidden="true"
            className="lookback-prism-veil pointer-events-none absolute inset-0"
          />

          {/* Bespoke animated seasonal/yearly scene (snowflakes, spring rain & flowers, summer sun & volleyball, yearly fireworks & disco) */}
          <LookbackSceneLayer tier={lookbackTier} />

          {/* Periodic diagonal holographic sheen sweep across the glass */}
          <div
            aria-hidden="true"
            className="lookback-prism-sheen pointer-events-none absolute -inset-y-8 left-0 w-1/3"
          />

          {/* Yearly-only celebratory drifting stardust sparkles */}
          {isYearlyLookback && (
            <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
              {stardustSpecs.map((dot, idx) => (
                <span
                  key={idx}
                  className={`lookback-stardust-dot absolute rounded-full ${dot.color} shadow-[0_0_8px_rgba(255,255,255,0.8)]`}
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

          {/* Breathing prismatic top-edge glass rim highlight */}
          <div
            aria-hidden="true"
            className="lookback-rim-highlight pointer-events-none absolute inset-x-0 top-0 h-[1.5px]"
          />

          <button
            type="button"
            onClick={() => {
              dismissRecapBanner(activeRecapWindow.id);
              setRecapDismissed(true);
            }}
            aria-label="Dismiss recap banner"
            className="absolute right-3 top-3 z-20 flex h-7 w-7 items-center justify-center rounded-full border border-white/15 bg-black/35 text-zinc-200 backdrop-blur-md transition hover:bg-black/60 hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>

          <div className="relative z-10 flex flex-col gap-3.5 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex min-w-0 items-center gap-3.5 pr-8 lg:pr-0">
              {/* Tactile floating glass-framed album collage — visible on phones, foldables & desktop */}
              {recapPreview.collageCovers.length > 0 && (
                <div className="relative h-16 w-[92px] shrink-0 sm:h-[72px] sm:w-[108px]">
                  {recapPreview.collageCovers.slice(0, 4).map((url, idx) => (
                    <img
                      key={`${url}-${idx}`}
                      src={url}
                      alt=""
                      loading="lazy"
                      className="lookback-collage-card absolute h-12 w-12 rounded-xl object-cover shadow-xl shadow-black/75 ring-1 ring-white/30 sm:h-14 sm:w-14"
                      style={
                        {
                          left: `${idx * 13}px`,
                          top: `${idx % 2 === 0 ? 3 : 14}px`,
                          transform: `rotate(${(idx - 1.5) * 6}deg)`,
                          zIndex: 10 + idx,
                          "--bob-delay": `${idx * 0.45}s`,
                          "--fan-x": `${(idx - 1.5) * 5}px`,
                          "--fan-y": `${idx % 2 === 0 ? -4 : 2}px`,
                          "--fan-rot": `${(idx - 1.5) * 11}deg`,
                        } as React.CSSProperties
                      }
                    />
                  ))}
                </div>
              )}

              <div className="min-w-0 flex-1 space-y-1">
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white/95 backdrop-blur-md ${themeMeta.badgeBorderClass} ${themeMeta.badgeBgClass}`}
                >
                  <SeasonIcon className={`h-3 w-3 ${themeMeta.iconColorClass}`} />
                  {themeMeta.seasonName}
                </span>
                <h2 className="truncate text-base font-extrabold tracking-tight text-white drop-shadow-sm sm:text-lg">
                  {activeRecapWindow.title}
                </h2>
                <p className="truncate text-xs text-zinc-200/85">
                  {recapPreview.stats.topArtist
                    ? `Top Artist: ${recapPreview.stats.topArtist.name} · ${recapPreview.stats.totalMinutes.toLocaleString()} min`
                    : activeRecapWindow.subtitle}
                </p>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2 lg:pr-8">
              <button
                type="button"
                onClick={() => setHomeWrappedOpen(true)}
                className="lookback-cta-primary relative inline-flex h-9 flex-1 items-center justify-center gap-1.5 overflow-hidden whitespace-nowrap rounded-xl bg-white/95 px-3.5 text-xs font-bold text-black shadow-lg shadow-black/35 transition hover:scale-[1.02] hover:bg-white active:scale-[0.98] lg:flex-none"
              >
                {isYearlyLookback && (
                  <span
                    aria-hidden="true"
                    className="lookback-cta-shimmer pointer-events-none absolute -inset-y-2 left-0 w-1/2"
                  />
                )}
                <SeasonIcon className="relative z-10 h-3.5 w-3.5 text-violet-600" />
                <span className="relative z-10">Open Lookback</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const mix = buildRecapMixPlaylist(tracks, activeRecapWindow.wrappedPeriod, 30);
                  if (mix.tracks.length > 0) {
                    playTrack(mix.tracks[0], mix.tracks);
                    notify(
                      `Playing ${activeRecapWindow.playlistName} (${mix.breakdown.mostPlayedCount} anthems · ${mix.breakdown.deepCutsCount} deep cuts · ${mix.breakdown.discoveryCount} discoveries)`,
                      { tone: "success" }
                    );
                  }
                }}
                className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-white/20 bg-white/[0.12] px-3.5 text-xs font-semibold text-white backdrop-blur-md transition hover:bg-white/[0.2] lg:flex-none"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                Play Mix
              </button>
            </div>
          </div>
        </section>
        );
      })()}

      {activeRecapWindow && (
        <WrappedStoryModal
          open={homeWrappedOpen}
          onClose={() => setHomeWrappedOpen(false)}
          initialPeriod={activeRecapWindow.wrappedPeriod}
        />
      )}

      {/* 2. Genres — Single-Line Slim Choice Chips (mobile & desktop) */}
      {genres.length > 0 && (
        <section className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-400">Genres</h2>
            <div className="hidden items-center gap-0.5 text-zinc-400 md:flex">
              <button
                type="button"
                aria-label="Scroll Genres left"
                onClick={() => scrollContainer(genresScrollRef, -1)}
                className="rounded-md p-1 hover:bg-white/[0.07] hover:text-white"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label="Scroll Genres right"
                onClick={() => scrollContainer(genresScrollRef, 1)}
                className="rounded-md p-1 hover:bg-white/[0.07] hover:text-white"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div
            ref={genresScrollRef}
            style={{
              maskImage:
                "linear-gradient(to right, black 0%, black calc(100% - 36px), transparent 100%)",
              WebkitMaskImage:
                "linear-gradient(to right, black 0%, black calc(100% - 36px), transparent 100%)",
            }}
            className="flex flex-nowrap gap-1.5 overflow-x-auto pb-0.5 pr-8 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {visibleGenres.map((genre) => (
              <button
                key={`chip-${genre.name}`}
                type="button"
                data-touch-target="inline"
                onClick={() => {
                  setSelectedGenre(genre.name);
                  setActiveTab("tracks");
                }}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-white/[0.09] bg-white/[0.05] px-3 py-1 text-xs font-medium text-zinc-200 transition active:scale-95 hover:border-violet-500 hover:bg-violet-500/10 hover:text-zinc-100"
              >
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: genre.accent }}
                />
                <span>{genre.name}</span>
                {typeof genre.songCount === "number" && (
                  <span className="hidden text-[10px] tabular-nums text-zinc-500 md:inline">
                    {genre.songCount}
                  </span>
                )}
              </button>
            ))}
          </div>
        </section>
      )}

      {/* 3. Favorite Tracks — Infinite 2D Auto-Drifting Canvas */}
      {favoriteTrackList.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Heart className="h-4 w-4 fill-violet-400 text-violet-400" />
              <h2 className="text-lg font-bold tracking-tight text-zinc-100">Favorite Tracks</h2>
              <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px] font-medium tabular-nums text-zinc-400">
                {favoriteTrackList.length}
              </span>
              {favoritesAreFallback && (
                <span className="hidden rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] font-medium text-zinc-400 sm:inline">
                  Top Played · Heart tracks to pin
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  const shuffled = [...favoriteTrackList].sort(() => Math.random() - 0.5);
                  if (shuffled[0]) playTrack(shuffled[0], shuffled);
                }}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2.5 text-[11px] font-medium text-zinc-300 transition hover:bg-white/[0.09] hover:text-white"
              >
                <Shuffle className="h-3 w-3" />
                Shuffle
              </button>
              <button
                type="button"
                onClick={() => playTrack(favoriteTrackList[0], favoriteTrackList)}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-violet-500/45 bg-violet-500/20 px-2.5 text-[11px] font-semibold text-violet-100 transition hover:bg-violet-500/35"
              >
                <Play className="h-3 w-3 fill-current" />
                Play All
              </button>
            </div>
          </div>

          <FavoriteTracksCanvas
            tracks={favoriteTrackList}
            onPlayTrack={(track, list) => playTrack(track, list)}
            onContextMenuTrack={(track, x, y) =>
              setContextMenu({
                x,
                y,
                tracks: [track],
                contextList: favoriteTrackList,
              })
            }
          />
        </section>
      )}

      {/* 4. Last Played Tracks — YouTube Music "Quick Picks" Tiles (dynamic 1–4 rows + PlayingEqBars) */}
      {lastPlayedTracks.length > 0 && (() => {
        const recentRowClass =
          lastPlayedTracks.length === 1
            ? "grid-rows-1"
            : lastPlayedTracks.length === 2
              ? "grid-rows-2"
              : lastPlayedTracks.length === 3
                ? "grid-rows-3"
                : "grid-rows-4";
        return (
        <section className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <History className="h-4 w-4 text-violet-400" />
              <h2 className="text-base font-bold tracking-tight text-zinc-100">Last Played</h2>
            </div>
            <div className="flex items-center gap-1 text-zinc-400">
              <button
                type="button"
                onClick={() => playTrack(lastPlayedTracks[0], lastPlayedTracks)}
                className="mr-1 inline-flex h-7 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2.5 text-[11px] font-medium text-zinc-300 transition hover:bg-white/[0.09] hover:text-white"
              >
                <Play className="h-3 w-3 fill-current" />
                Play all
              </button>
              <button
                type="button"
                aria-label="Scroll Last Played left"
                onClick={() => scrollContainer(recentScrollRef, -1)}
                className="hidden rounded-md p-1 hover:bg-white/[0.07] hover:text-white md:inline-flex"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="Scroll Last Played right"
                onClick={() => scrollContainer(recentScrollRef, 1)}
                className="hidden rounded-md p-1 hover:bg-white/[0.07] hover:text-white md:inline-flex"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div
            ref={recentScrollRef}
            style={{
              maskImage:
                "linear-gradient(to right, black 0%, black calc(100% - 36px), transparent 100%)",
              WebkitMaskImage:
                "linear-gradient(to right, black 0%, black calc(100% - 36px), transparent 100%)",
            }}
            className={`grid snap-x grid-flow-col ${recentRowClass} auto-cols-[260px] gap-x-4 gap-y-1.5 overflow-x-auto pb-1 pr-8 sm:auto-cols-[310px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden`}
          >
            {lastPlayedTracks.map((track) => {
              const active = track.id === currentTrackId;
              return (
              <SwipeableTrackRow
                key={`recent-tile-${track.id}`}
                track={track}
                className="snap-start"
                onLongPressContextMenu={(x, y) =>
                  setContextMenu({
                    x,
                    y,
                    tracks: [track],
                    contextList: lastPlayedTracks,
                  })
                }
              >
              <div
                onClick={() => playTrack(track, lastPlayedTracks)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setContextMenu({
                    x: e.clientX,
                    y: e.clientY,
                    tracks: [track],
                    contextList: lastPlayedTracks,
                  });
                }}
                className={`ui-pressable group flex cursor-pointer items-center gap-2.5 rounded-xl border p-1.5 backdrop-blur-sm transition ${
                  active
                    ? "border-violet-400/35 bg-violet-500/[0.16] shadow-sm shadow-violet-950/30"
                    : "border-white/[0.07] bg-white/[0.045] hover:border-white/[0.16] hover:bg-white/[0.095]"
                }`}
              >
                <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-md bg-white/[0.05] ring-1 ring-white/10">
                  <img
                    src={track.coverArtUrl}
                    alt={track.title}
                    loading="lazy"
                    className="h-full w-full object-cover"
                  />
                  {active ? (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/55">
                      <PlayingEqBars playing={isPlaying} />
                    </div>
                  ) : (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/45 opacity-0 transition group-hover:opacity-100">
                      <Play className="ml-0.5 h-3.5 w-3.5 fill-white text-white" />
                    </div>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div
                    className={`truncate text-[13px] font-semibold ${
                      active ? "text-violet-300" : "text-zinc-100 group-hover:text-white"
                    }`}
                  >
                    {track.title}
                  </div>
                  <div className="truncate text-[11px] text-zinc-400">
                    {track.artist} · {track.album}
                  </div>
                </div>
                <button
                  type="button"
                  data-touch-target="inline"
                  aria-label={`More actions for ${track.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    const r = e.currentTarget.getBoundingClientRect();
                    setContextMenu({
                      x: r.right,
                      y: r.bottom + 4,
                      tracks: [track],
                      contextList: lastPlayedTracks,
                    });
                  }}
                  className="rounded-md p-1 text-zinc-400 opacity-80 transition hover:bg-white/10 hover:text-zinc-200 sm:text-zinc-500 sm:opacity-0 sm:group-hover:opacity-100"
                >
                  <MoreVertical className="h-3.5 w-3.5" />
                </button>
              </div>
              </SwipeableTrackRow>
              );
            })}
          </div>
        </section>
        );
      })()}

      {/* 4b. Daily Mixes — Shared Flow-Powered Shelf */}
      {homeDailyMixes.length > 0 && (
        <section data-testid="home-daily-mixes-section" className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-violet-400" />
              <h2 className="text-base font-bold tracking-tight text-zinc-100">
                Daily Cuts
              </h2>
            </div>
            <button
              type="button"
              onClick={() => setActiveTab("ingest")}
              className="text-xs font-semibold text-violet-300 transition hover:text-violet-200"
            >
              See all in Discover →
            </button>
          </div>

          {/* Circadian Auto-Morphing Daily Cut Spotlight Hero Card (Gamify Full exclusive) */}
          {!IS_GAMIFY_LITE && circadianCut && (
            <div
              data-testid="home-circadian-cut-hero"
              className={`group relative overflow-hidden rounded-2xl border border-violet-400/25 bg-gradient-to-r ${circadianCut.accentGradient} p-4 shadow-lg shadow-black/30`}
            >
              <div className="relative z-10 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 items-center gap-3.5">
                  <MixCollageArt
                    coverUrls={circadianCut.coverUrls}
                    gradient={circadianCut.accentGradient}
                    sizeClass="h-16 w-16"
                  />
                  <div className="min-w-0">
                    <div className="mb-1 flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 rounded-full border border-violet-300/35 bg-violet-500/25 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-violet-100">
                        <Sparkles className="h-2.5 w-2.5" />
                        Circadian Cut · {circadianCut.windowLabel} ({circadianCut.windowHours})
                      </span>
                      <span className="rounded-full bg-black/30 px-2 py-0.5 text-[10px] font-medium tabular-nums text-zinc-300">
                        ~{circadianCut.targetEnergy}% energy
                        {circadianCut.avgBpm ? ` · ~${circadianCut.avgBpm} BPM` : ""}
                      </span>
                    </div>
                    <h3 className="truncate text-sm font-bold text-white sm:text-base">
                      {circadianCut.title}
                    </h3>
                    <p className="truncate text-xs text-zinc-300/85">{circadianCut.subtitle}</p>
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="home-circadian-cut-play"
                  onClick={() => {
                    const byId = new Map(tracks.map((t) => [t.id, t]));
                    const list = circadianCut.trackIds
                      .map((id) => byId.get(id))
                      .filter((t): t is Track => Boolean(t));
                    if (list.length > 0) {
                      playTrack(list[0], list);
                      anchorDailyCutFlow(circadianCut, list);
                      notify(`Playing ${circadianCut.title}`, { tone: "success" });
                    }
                  }}
                  className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl bg-violet-500 px-4 py-2.5 text-xs font-semibold text-white shadow-lg shadow-violet-600/30 transition hover:bg-violet-400"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  <span>Play Flow</span>
                </button>
              </div>
            </div>
          )}

          <div className="flex gap-3 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {homeDailyMixes.map((mix) => (
              <button
                key={mix.id}
                type="button"
                onClick={() => {
                  const byId = new Map(tracks.map((t) => [t.id, t]));
                  const list = mix.trackIds
                    .map((id) => byId.get(id))
                    .filter((t): t is Track => Boolean(t));
                  if (list.length > 0) {
                    playTrack(list[0], list);
                    anchorDailyCutFlow(mix, list);
                  }
                }}
                data-lookback-tier={mix.kind === "lookback" ? mix.lookbackTier : undefined}
                className={`group relative flex w-64 shrink-0 items-center gap-3 overflow-hidden rounded-2xl border bg-gradient-to-br ${mix.accentGradient} p-2.5 text-left transition hover:border-violet-400/40 ${
                  mix.kind === "lookback"
                    ? "lookback-banner-shell border-white/[0.18]"
                    : "border-white/[0.08]"
                }`}
              >
                {mix.kind === "lookback" && mix.lookbackTier && (
                  <LookbackSceneLayer tier={mix.lookbackTier} compact />
                )}
                <div className="relative z-10 flex min-w-0 flex-1 items-center gap-3">
                  <MixCollageArt
                    coverUrls={mix.coverUrls}
                    gradient={mix.accentGradient}
                    sizeClass="h-12 w-12"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-bold text-white">{mix.title}</div>
                    <div className="truncate text-[10px] text-zinc-300/80">{mix.vibeTag}</div>
                  </div>
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-violet-500/85 text-white transition group-hover:scale-105 group-hover:bg-violet-400">
                    <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
                  </span>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* 5. Favorite Playlists */}
      {orderedPlaylists.length > 0 && (
        <section data-testid="home-favorite-playlists-section" className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ListMusic className="h-4 w-4 text-violet-400" />
              <h2 className="text-lg font-bold tracking-tight text-zinc-100">Favorite Playlists</h2>
            </div>
            <div className="flex items-center gap-1 text-zinc-400">
              <button
                type="button"
                aria-label="Scroll Favorite Playlists left"
                onClick={() => scrollContainer(playlistsScrollRef, -1)}
                className="hidden rounded-lg p-1.5 hover:bg-white/[0.07] hover:text-white md:inline-flex"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="Scroll Favorite Playlists right"
                onClick={() => scrollContainer(playlistsScrollRef, 1)}
                className="hidden rounded-lg p-1.5 hover:bg-white/[0.07] hover:text-white md:inline-flex"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div
            ref={playlistsScrollRef}
            className="flex snap-x gap-4 overflow-x-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {orderedPlaylists.map(({ local, summary: pl }) => {
              const isFav = favoritePlaylistIds.includes(pl.id);
              return (
                <div
                  key={`home-pl-${pl.id}`}
                  onClick={() => openLocalPlaylist(local)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setPlaylistMenu({
                      x: e.clientX,
                      y: e.clientY,
                      playlist: pl,
                      local,
                      onOpen: () => openLocalPlaylist(local),
                    });
                  }}
                  className="group relative flex w-36 shrink-0 cursor-pointer snap-start flex-col text-left sm:w-44"
                >
                  <div className="relative mb-2 aspect-square w-full overflow-hidden rounded-xl bg-gradient-to-br from-violet-950/60 via-slate-900 to-zinc-950 ring-1 ring-white/[0.08]">
                    {pl.coverArtUrl ? (
                      <img
                        src={pl.coverArtUrl}
                        alt={pl.name}
                        className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.04]"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center text-violet-400/60">
                        <ListMusic className="h-10 w-10" />
                      </div>
                    )}
                    <button
                      type="button"
                      data-touch-target="inline"
                      aria-label={isFav ? `Unpin ${pl.name}` : `Pin ${pl.name} to favorites`}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleFavoritePlaylist(pl.id);
                      }}
                      className={`absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-full backdrop-blur-md transition ${
                        isFav
                          ? "bg-violet-500/80 text-white"
                          : "bg-black/50 text-zinc-300 opacity-0 hover:bg-black/75 group-hover:opacity-100"
                      }`}
                    >
                      <Heart className={`h-3.5 w-3.5 ${isFav ? "fill-current" : ""}`} />
                    </button>
                    <button
                      type="button"
                      aria-label={`Play playlist ${pl.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handlePlayPlaylist(local);
                      }}
                      className="absolute bottom-2 right-2 flex h-9 w-9 translate-y-1.5 items-center justify-center rounded-full bg-violet-500 text-white opacity-0 shadow-lg transition hover:bg-violet-400 group-hover:translate-y-0 group-hover:opacity-100"
                    >
                      <Play className="ml-0.5 h-4 w-4 fill-current" />
                    </button>
                  </div>
                  <div className="truncate text-[13px] font-semibold text-zinc-100 group-hover:text-white">
                    {pl.name}
                  </div>
                  <div className="truncate text-xs text-zinc-400">
                    {pl.songCount} {pl.songCount === 1 ? "track" : "tracks"} · {pl.durationLabel}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 6. Favorite Artists */}
      {favoriteArtistList.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4 text-violet-400" />
              <h2 className="text-lg font-bold tracking-tight text-zinc-100">Favorite Artists</h2>
              {favoriteArtistsFallback && (
                <span className="hidden rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] font-medium text-zinc-400 sm:inline">
                  Top in Library
                </span>
              )}
            </div>
            <div className="flex items-center gap-1 text-zinc-400">
              <button
                type="button"
                onClick={() => setActiveTab("artists")}
                className="mr-1 text-xs font-medium text-zinc-400 hover:text-zinc-200"
              >
                View all
              </button>
              <button
                type="button"
                aria-label="Scroll Favorite Artists left"
                onClick={() => scrollContainer(artistsScrollRef, -1)}
                className="hidden rounded-lg p-1.5 hover:bg-white/[0.07] hover:text-white md:inline-flex"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="Scroll Favorite Artists right"
                onClick={() => scrollContainer(artistsScrollRef, 1)}
                className="hidden rounded-lg p-1.5 hover:bg-white/[0.07] hover:text-white md:inline-flex"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div
            ref={artistsScrollRef}
            className="flex snap-x gap-4 overflow-x-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {favoriteArtistList.map((artist) => (
              <button
                key={`home-artist-${artist.id}`}
                type="button"
                onClick={() => openArtist(artist.name, artist.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setArtistMenu({ x: e.clientX, y: e.clientY, artist });
                }}
                className="group flex w-28 shrink-0 snap-start flex-col items-center text-center sm:w-32"
              >
                <div className="relative mb-2 h-24 w-24 overflow-hidden rounded-full bg-gradient-to-br from-violet-900/50 to-slate-900 ring-1 ring-white/10 transition group-hover:ring-violet-400/60 sm:h-28 sm:w-28">
                  {artist.coverArtUrl ? (
                    <img
                      src={artist.coverArtUrl}
                      alt={artist.name}
                      className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-2xl font-bold text-violet-300">
                      {artist.name.slice(0, 1).toUpperCase()}
                    </div>
                  )}
                </div>
                <div className="w-full truncate text-xs font-semibold text-zinc-100 group-hover:text-violet-300">
                  {artist.name}
                </div>
                <div className="text-[11px] text-zinc-500">
                  {artist.albumCount} {artist.albumCount === 1 ? "album" : "albums"}
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* 7a. Newly Added Albums */}
      {newlyAddedAlbums.length > 0 && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-bold tracking-tight text-zinc-100">Newly Added</h2>
            <div className="flex items-center gap-1 text-zinc-400">
              <button
                type="button"
                onClick={() => setActiveTab("albums")}
                className="mr-1 text-xs font-medium text-zinc-400 hover:text-zinc-200"
              >
                View all
              </button>
              <button
                type="button"
                aria-label="Scroll Newly Added left"
                onClick={() => scrollContainer(newestScrollRef, -1)}
                className="hidden rounded-lg p-1.5 hover:bg-white/[0.07] hover:text-white md:inline-flex"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="Scroll Newly Added right"
                onClick={() => scrollContainer(newestScrollRef, 1)}
                className="hidden rounded-lg p-1.5 hover:bg-white/[0.07] hover:text-white md:inline-flex"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div
            ref={newestScrollRef}
            className="flex snap-x gap-4 overflow-x-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {newlyAddedAlbums.map((album) => (
              <div
                key={`newest-${album.id}`}
                data-testid="home-album-card"
                onClick={() => openAlbum(album)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setAlbumMenu({ x: e.clientX, y: e.clientY, album });
                }}
                className="group relative flex w-36 shrink-0 cursor-pointer snap-start flex-col text-left sm:w-44"
              >
                <div className="relative mb-2 aspect-square w-full overflow-hidden rounded-lg bg-white/[0.04] ring-1 ring-white/[0.06]">
                  <img
                    src={album.coverArtUrl}
                    alt={album.name}
                    loading="lazy"
                    className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
                  />
                  <button
                    type="button"
                    data-touch-target="inline"
                    aria-label={`More options for ${album.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      const r = e.currentTarget.getBoundingClientRect();
                      setAlbumMenu({ x: r.right, y: r.bottom + 4, album });
                    }}
                    className="absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-full bg-black/55 text-zinc-200 opacity-85 backdrop-blur-md transition hover:bg-black/80 sm:opacity-0 sm:group-hover:opacity-100"
                  >
                    <MoreVertical className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      loadAlbumAndPlay(album);
                    }}
                    title="Play Album"
                    className="absolute bottom-2 right-2 flex h-9 w-9 translate-y-1.5 items-center justify-center rounded-full bg-violet-500 text-white opacity-0 shadow-lg transition hover:bg-violet-400 group-hover:translate-y-0 group-hover:opacity-100"
                  >
                    <Play className="ml-0.5 h-4 w-4 fill-current" />
                  </button>
                </div>
                <div className="truncate text-[13px] font-semibold text-zinc-100 group-hover:text-white">
                  {album.name}
                </div>
                <button
                  type="button"
                  data-touch-target="inline"
                  onClick={(e) => {
                    e.stopPropagation();
                    openArtist(album.artist, album.artistId);
                  }}
                  className="truncate text-left text-xs text-zinc-400 hover:text-violet-300 hover:underline"
                >
                  {album.artist}
                </button>
                {album.year && <div className="text-[11px] text-zinc-500">{album.year}</div>}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 7b. Rediscover Albums (Albums you haven't listened to in a while) */}
      {effectiveRediscoverAlbums.length > 0 && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <Compass className="h-4 w-4 text-violet-400" />
                <h2 className="text-lg font-bold tracking-tight text-zinc-100">Rediscover Albums</h2>
              </div>
              <p className="text-xs text-zinc-500">Albums you haven&apos;t listened to in a while</p>
            </div>
            <div className="flex items-center gap-1 text-zinc-400">
              <button
                type="button"
                aria-label="Refresh Rediscover Albums"
                onClick={() => void refreshRediscover()}
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.07] hover:text-white"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshingRediscover ? "animate-spin text-violet-300" : ""}`} />
                <span className="hidden sm:inline">Refresh</span>
              </button>
              <button
                type="button"
                aria-label="Scroll Rediscover left"
                onClick={() => scrollContainer(rediscoverScrollRef, -1)}
                className="hidden rounded-lg p-1.5 hover:bg-white/[0.07] hover:text-white md:inline-flex"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="Scroll Rediscover right"
                onClick={() => scrollContainer(rediscoverScrollRef, 1)}
                className="hidden rounded-lg p-1.5 hover:bg-white/[0.07] hover:text-white md:inline-flex"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div
            ref={rediscoverScrollRef}
            className="flex snap-x gap-4 overflow-x-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {effectiveRediscoverAlbums.map((album) => (
              <div
                key={`rediscover-${album.id}`}
                data-testid="home-rediscover-card"
                onClick={() => openAlbum(album)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setAlbumMenu({ x: e.clientX, y: e.clientY, album });
                }}
                className="group relative flex w-36 shrink-0 cursor-pointer snap-start flex-col text-left sm:w-44"
              >
                <div className="relative mb-2 aspect-square w-full overflow-hidden rounded-lg bg-white/[0.04] ring-1 ring-white/[0.06]">
                  <img
                    src={album.coverArtUrl}
                    alt={album.name}
                    className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
                  />
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      loadAlbumAndPlay(album);
                    }}
                    title="Play Album"
                    className="absolute bottom-2 right-2 flex h-9 w-9 translate-y-1.5 items-center justify-center rounded-full bg-violet-500 text-white opacity-0 shadow-lg transition hover:bg-violet-400 group-hover:translate-y-0 group-hover:opacity-100"
                  >
                    <Play className="ml-0.5 h-4 w-4 fill-current" />
                  </button>
                </div>
                <div className="truncate text-[13px] font-semibold text-zinc-100 group-hover:text-white">
                  {album.name}
                </div>
                <button
                  type="button"
                  data-touch-target="inline"
                  onClick={(e) => {
                    e.stopPropagation();
                    openArtist(album.artist, album.artistId);
                  }}
                  className="truncate text-left text-xs text-zinc-400 hover:text-violet-300 hover:underline"
                >
                  {album.artist}
                </button>
                {album.year && <div className="text-[11px] text-zinc-500">{album.year}</div>}
              </div>
            ))}
          </div>
        </section>
      )}

      <ContextMenu state={contextMenu} onClose={() => setContextMenu(null)} />
      <AlbumContextMenu state={albumMenu} onClose={() => setAlbumMenu(null)} />
      <PlaylistContextMenu state={playlistMenu} onClose={() => setPlaylistMenu(null)} />
      <ArtistContextMenu state={artistMenu} onClose={() => setArtistMenu(null)} />
    </div>
  );
}
