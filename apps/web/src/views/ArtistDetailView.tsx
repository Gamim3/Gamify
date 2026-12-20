import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Award,
  Ban,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  CloudDownload,
  Disc3,
  ExternalLink,
  Grid,
  Headphones,
  Heart,
  ListPlus,
  Loader2,
  Mic2,
  MoreHorizontal,
  Play,
  Radio,
  Share2,
  Shuffle,
  Star,
  Tag,
  Trophy,
} from "lucide-react";
import { splitArtistString } from "../lib/artistSplitter";
import { AlbumCdShelf } from "../components/AlbumCdShelf";
import { AlbumContextMenu, type AlbumContextMenuState } from "../components/AlbumContextMenu";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";
import { ExternalMusicLinks } from "../components/ExternalMusicLinks";
import { TopSongsCoverFlow } from "../components/TopSongsCoverFlow";
import { UnifiedTrackTable } from "../components/UnifiedTrackTable";
import { generateTunableRadio } from "../lib/radioEngine";
import { isDontRecommendArtist, toggleDontRecommendArtist } from "../lib/smartQueueEngine";
import { getActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { LocalizedText } from "../components/LocalizedText";
import { notify } from "../store/useToastStore";

function copyTextSafe(text: string): boolean {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText && window.isSecureContext) {
      void navigator.clipboard.writeText(text);
      return true;
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function scrollRow(ref: React.RefObject<HTMLDivElement | null>, dir: -1 | 1) {
  const el = ref.current;
  if (!el) return;
  el.scrollBy({ left: dir * Math.max(260, Math.floor(el.clientWidth * 0.75)), behavior: "smooth" });
}

export function ArtistDetailView() {
  const artist = useEmifyStore((s) => s.selectedArtist);
  const artistName = useEmifyStore((s) => s.selectedArtistName);
  const artistAlbums = useEmifyStore((s) => s.selectedArtistAlbums);
  const topTracks = useEmifyStore((s) => s.selectedArtistTopTracks);
  const allAlbums = useEmifyStore((s) => s.albums);
  const allTracks = useEmifyStore((s) => s.tracks);
  const ingestJobs = useEmifyStore((s) => s.ingestJobs);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const bio = useEmifyStore((s) => s.selectedArtistBio);
  const similarArtists = useEmifyStore((s) => s.selectedArtistSimilar);
  const loading = useEmifyStore((s) => s.loadingDetail);
  const currentTrackId = useEmifyStore((s) => s.currentTrack?.id);
  const isPlaying = useEmifyStore((s) => s.isPlaying);

  const goBack = useEmifyStore((s) => s.goBack);
  const openAlbum = useEmifyStore((s) => s.openAlbum);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const setActiveTab = useEmifyStore((s) => s.setActiveTab);
  const loadAlbumAndPlay = useEmifyStore((s) => s.loadAlbumAndPlay);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const addToQueue = useEmifyStore((s) => s.addToQueue);
  const toggleStar = useEmifyStore((s) => s.toggleStar);
  const demoMode = serverConfig.demoMode;

  interface MissingAlbumRelease {
    id: string;
    name: string;
    artist: string;
    year?: number;
    trackCount?: number;
    artworkUrl?: string;
    releaseType?: string;
    qobuzUrl: string;
    youtubeSearchUrl: string;
  }
  const [missingAlbums, setMissingAlbums] = useState<MissingAlbumRelease[]>([]);
  const [missingFormat, setMissingFormat] = useState<"opus" | "flac" | "mp3" | "m4a">("opus");
  const [missingDownloads, setMissingDownloads] = useState<
    Record<string, { status: "loading" | "queued" | "ready"; resolvedUrl?: string }>
  >({});
  const [, setDontRecVersion] = useState(0);
  const artistDontRecommend = isDontRecommendArtist(artist?.name || artistName || "");
  const combinedArtistParts = useMemo(
    () => splitArtistString(artist?.name || artistName || ""),
    [artist?.name, artistName]
  );

  // Sync queued Missing Album downloads with Companion ingestJobs (mirrors Discover)
  useEffect(() => {
    const entries = Object.entries(missingDownloads).filter(
      ([, v]) => v.status === "queued" && v.resolvedUrl
    );
    if (entries.length === 0) return;
    let changed = false;
    const next = { ...missingDownloads };
    for (const [relId, info] of entries) {
      const doneJob = ingestJobs.find(
        (j) =>
          j.status === "completed" &&
          info.resolvedUrl &&
          j.sourceLabel.includes(info.resolvedUrl)
      );
      if (doneJob) {
        next[relId] = { ...info, status: "ready" };
        changed = true;
      }
    }
    if (changed) setMissingDownloads(next);
  }, [ingestJobs, missingDownloads]);

  useEffect(() => {
    if (!artistName || demoMode) {
      setMissingAlbums([]);
      return;
    }
    const controller = new AbortController();

    const stripDiacritics = (s: string) =>
      s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");

    const normArtist = (s: string) =>
      stripDiacritics(s)
        .toLowerCase()
        .replace(/^the\s+/i, "")
        .replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ")
        .trim();

    const normAlbum = (s: string) =>
      stripDiacritics(s)
        .toLowerCase()
        .replace(
          /\s*[\(\[]\s*(?:deluxe|expanded|special|anniversary|remaster(?:ed)?|explicit|clean|bonus|complete|edition|version|single|ep|soundtrack|ost|super\s+deluxe|collector'?s|limited|\d{4}\s+remaster)[^\)\]]*[\)\]]/gi,
          ""
        )
        .replace(/\s*-\s*(?:single|ep|remaster(?:ed)?(?:\s+\d{4})?|deluxe(?:\s+edition)?|explicit|clean)$/i, "")
        .replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ")
        .trim();

    const targetArtistNorm = normArtist(artistName);

    // Build owned album lookup from artistAlbums + full library albums + allTracks (name + artist name)
    const ownedAlbumNames: string[] = [];
    const ownedPairKeys = new Set<string>();
    const addOwned = (art: string | undefined, alb: string | undefined) => {
      if (!alb) return;
      const na = normAlbum(alb);
      if (!na) return;
      const nArt = normArtist(art || "");
      if (
        !nArt ||
        nArt === targetArtistNorm ||
        nArt.includes(targetArtistNorm) ||
        targetArtistNorm.includes(nArt)
      ) {
        ownedAlbumNames.push(na);
        ownedPairKeys.add(`${targetArtistNorm}::${na}`);
      }
      if (nArt) {
        ownedPairKeys.add(`${nArt}::${na}`);
      }
    };

    for (const a of artistAlbums) addOwned(a.artist || artistName, a.name);
    for (const a of allAlbums) addOwned(a.artist, a.name);
    for (const t of allTracks) {
      addOwned(t.artist, t.album);
      if (t.albumArtist) addOwned(t.albumArtist, t.album);
    }

    const isAlbumOwned = (relArtist: string, relTitle: string): boolean => {
      const na = normAlbum(relTitle);
      if (!na) return true;
      const nArt = normArtist(relArtist);
      if (ownedPairKeys.has(`${nArt}::${na}`) || ownedPairKeys.has(`${targetArtistNorm}::${na}`)) {
        return true;
      }
      // Also match containment for edition variants (e.g. "Album" vs "Album Deluxe") when >= 5 chars
      if (na.length >= 5) {
        for (const owned of ownedAlbumNames) {
          if (owned.length >= 5 && (owned === na || owned.includes(na) || na.includes(owned))) {
            return true;
          }
        }
      }
      return false;
    };

    void fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(artistName)}&entity=album&limit=100`,
      { signal: controller.signal }
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { results?: Array<Record<string, unknown>> } | null) => {
        if (!data?.results || controller.signal.aborted) return;
        const byNormTitle = new Map<string, MissingAlbumRelease>();
        for (const r of data.results) {
          const rArtist = String(r.artistName ?? "");
          const rName = String(r.collectionName ?? "");
          if (!rName || !rArtist) continue;
          const primaryArtist = normArtist(rArtist.split(/\s*(?:,|&|;|feat\.|ft\.)\s*/i)[0] ?? rArtist);
          const fullArtistNorm = normArtist(rArtist);
          if (primaryArtist !== targetArtistNorm && fullArtistNorm !== targetArtistNorm) {
            continue;
          }
          if (isAlbumOwned(rArtist, rName)) continue;
          const nName = normAlbum(rName);
          if (!nName) continue;
          const releaseDate = String(r.releaseDate ?? "");
          const year = releaseDate ? Number(releaseDate.slice(0, 4)) : undefined;
          const trackCount = typeof r.trackCount === "number" ? r.trackCount : undefined;
          const art = String(r.artworkUrl100 ?? "").replace("100x100bb", "300x300bb");
          const releaseType =
            /\-\s*Single$/i.test(rName) || (trackCount !== undefined && trackCount <= 3)
              ? "Single"
              : /\-\s*EP$/i.test(rName) || (trackCount !== undefined && trackCount <= 6)
                ? "EP"
                : "Album";

          const existing = byNormTitle.get(nName);
          if (!existing || (trackCount ?? 0) > (existing.trackCount ?? 0)) {
            const q = encodeURIComponent(`${rArtist} ${rName}`.trim());
            byNormTitle.set(nName, {
              id: String(r.collectionId ?? nName),
              name: rName,
              artist: rArtist,
              year: Number.isFinite(year) ? year : undefined,
              trackCount,
              artworkUrl: art || undefined,
              releaseType,
              qobuzUrl: `https://www.qobuz.com/us-en/search?q=${q}`,
              youtubeSearchUrl: `https://music.youtube.com/search?q=${q}`,
            });
          }
        }
        const sorted = Array.from(byNormTitle.values())
          .sort((a, b) => (b.year ?? 0) - (a.year ?? 0))
          .slice(0, 16);
        setMissingAlbums(sorted);
      })
      .catch(() => {
        if (!controller.signal.aborted) setMissingAlbums([]);
      });

    return () => controller.abort();
  }, [artistName, artistAlbums, allAlbums, allTracks, demoMode]);

  const handleYubalDownloadMissing = async (rel: MissingAlbumRelease) => {
    const mbUrl = `https://musicbrainz.org/search?query=${encodeURIComponent(`${rel.artist} ${rel.name}`)}&type=release`;
    window.open(mbUrl, "_blank", "noopener,noreferrer");
    notify(`Opened MusicBrainz release search for "${rel.name}"`);
  };

  const [bioExpanded, setBioExpanded] = useState(false);
  const [showAllArtistTracks, setShowAllArtistTracks] = useState(false);
  const albumDisplayMode = useEmifyStore((s) => s.pageLayouts.artistAlbums);
  const setPageLayout = useEmifyStore((s) => s.setPageLayout);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [albumMenu, setAlbumMenu] = useState<AlbumContextMenuState | null>(null);
  const [artistStarred, setArtistStarred] = useState(false);
  const [artistRating, setArtistRating] = useState(0);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [holdingPlay, setHoldingPlay] = useState(false);
  const holdTimerRef = useRef<number | null>(null);
  const didHoldShuffleRef = useRef(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [moreMenuOpen]);

  const allArtistTracks = useMemo(() => {
    const targetName = (artistName ?? "").trim().toLowerCase();
    const matched = allTracks.filter(
      (t) =>
        (artist?.id && t.artistId === artist.id) ||
        (targetName.length > 0 && t.artist.trim().toLowerCase() === targetName)
    );
    if (matched.length === 0) return topTracks;
    const seen = new Set(matched.map((t) => t.id));
    const extras = topTracks.filter((t) => !seen.has(t.id));
    return [...matched, ...extras];
  }, [allTracks, topTracks, artist?.id, artistName]);

  const shuffleTopTracks = () => {
    if (allArtistTracks.length === 0) return;
    const shuffled = [...allArtistTracks].sort(() => Math.random() - 0.5);
    playTrack(shuffled[0], shuffled);
    notify(`Shuffling ${allArtistTracks.length} tracks by ${artistName}`);
  };

  const handlePlayPointerDown = () => {
    if (allArtistTracks.length === 0) return;
    didHoldShuffleRef.current = false;
    setHoldingPlay(true);
    holdTimerRef.current = window.setTimeout(() => {
      didHoldShuffleRef.current = true;
      setHoldingPlay(false);
      shuffleTopTracks();
    }, 450);
  };

  const handlePlayPointerUpOrLeave = () => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    setHoldingPlay(false);
  };

  const handlePlayClick = () => {
    if (didHoldShuffleRef.current) {
      didHoldShuffleRef.current = false;
      return;
    }
    if (allArtistTracks[0]) playTrack(allArtistTracks[0], allArtistTracks);
  };

  const sessionStatus = useEmifyStore((s) => s.sessionStatus);

  // Sync artist starred state & saved rating when artist changes
  useEffect(() => {
    setArtistStarred(false);
    setArtistRating(0);
    if (!artist?.id) return;
    try {
      const saved = localStorage.getItem(`emify_artist_rating_${artist.id}`);
      if (saved) setArtistRating(Number(saved) || 0);
    } catch {
      // ignore
    }
    const client = getActiveSubsonicClient();
    if (sessionStatus !== "authenticated" || !client) return;
    let cancelled = false;
    void client
      .getStarred()
      .then((res) => {
        if (!cancelled) {
          setArtistStarred(res.artists.some((a) => a.id === artist.id));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [artist?.id, sessionStatus]);

  const handleToggleArtistStar = async () => {
    const next = !artistStarred;
    setArtistStarred(next);
    const client = getActiveSubsonicClient();
    if (sessionStatus === "authenticated" && client && artist?.id) {
      try {
        await client.setArtistStarred(artist.id, next);
      } catch {
        setArtistStarred(!next);
        return;
      }
    }
    notify(next ? `Favorited ${artistName}` : `Removed ${artistName} from favorites`);
  };

  const handleRateArtist = async (stars: number) => {
    const next = artistRating === stars ? 0 : stars;
    setArtistRating(next);
    if (artist?.id) {
      try {
        localStorage.setItem(`emify_artist_rating_${artist.id}`, String(next));
      } catch {
        // ignore
      }
      const client = getActiveSubsonicClient();
      if (sessionStatus === "authenticated" && client) {
        void client.setRating(artist.id, next).catch(() => {});
      }
    }
    notify(next > 0 ? `Rated ${artistName} ${next}/5 stars` : `Cleared rating for ${artistName}`);
  };

  const handleShareArtist = () => {
    const url = typeof window !== "undefined" ? window.location.href : "";
    if (url && copyTextSafe(url)) {
      notify(`Copied link for ${artistName}`);
    } else {
      notify(`Share URL: ${url}`);
    }
  };

  const relatedRef = useRef<HTMLDivElement>(null);

  const sortedAlbums = useMemo(
    () => [...artistAlbums].sort((a, b) => (b.year ?? 0) - (a.year ?? 0)),
    [artistAlbums]
  );

  // Compute Artist Listening Stats (Rank #N, total plays, time listened, loved tracks, trophy milestone)
  const listeningStats = useMemo(() => {
    const normTarget = (artistName ?? "").trim().toLowerCase();
    const byId = new Map<string, typeof allTracks[number]>();
    for (const t of allTracks) byId.set(t.id, t);
    for (const t of topTracks) {
      const existing = byId.get(t.id);
      if (!existing || (t.plays ?? 0) > (existing.plays ?? 0)) {
        byId.set(t.id, t);
      }
    }

    const playsByArtist = new Map<string, number>();
    let totalPlays = 0;
    let totalSeconds = 0;
    let lovedCount = 0;

    for (const t of byId.values()) {
      const key = t.artist.trim().toLowerCase();
      const plays = t.plays ?? 0;
      if (plays > 0) {
        playsByArtist.set(key, (playsByArtist.get(key) ?? 0) + plays);
      }
      if (
        (artist?.id && t.artistId === artist.id) ||
        key === normTarget
      ) {
        totalPlays += plays;
        totalSeconds += plays * (t.durationSecs || 0);
        if (t.starred) lovedCount += 1;
      }
    }

    const ranked = Array.from(playsByArtist.entries()).sort((a, b) => b[1] - a[1]);
    const rankIdx = ranked.findIndex(([k]) => k === normTarget);
    const rank = rankIdx >= 0 && totalPlays > 0 ? rankIdx + 1 : null;

    const totalMins = Math.round(totalSeconds / 60);
    const timeLabel =
      totalMins >= 60
        ? `${(totalMins / 60).toFixed(1)}h`
        : totalMins > 0
          ? `${totalMins}m`
          : "0m";

    const milestone =
      rank === 1
        ? "Most Listened Artist"
        : rank !== null && rank <= 3
          ? `Top ${rank} Artist`
          : totalPlays >= 100
            ? "100+ Plays Club"
            : lovedCount >= 5
              ? `${lovedCount} Loved Tracks`
              : totalPlays >= 25
                ? "Heavy Rotation"
                : null;

    return { rank, totalPlays, timeLabel, lovedCount, milestone };
  }, [allTracks, topTracks, artistName, artist?.id]);

  const portraitCandidates = useMemo(() => {
    const urls: string[] = [];
    const pushUnique = (u?: string) => {
      if (u && !urls.includes(u)) urls.push(u);
    };
    pushUnique(artist?.coverArtUrl);
    for (const alb of artistAlbums) pushUnique(alb.coverArtUrl);
    for (const tr of topTracks) pushUnique(tr.coverArtUrl);
    return urls;
  }, [artist?.coverArtUrl, artistAlbums, topTracks]);

  const [portraitIdx, setPortraitIdx] = useState(0);
  useEffect(() => {
    setPortraitIdx(0);
  }, [artistName, artist?.id, artist?.coverArtUrl]);

  const activePortraitUrl = portraitCandidates[portraitIdx];

  if (!artistName) {
    return <div className="py-16 text-center text-sm text-zinc-500">No artist selected.</div>;
  }

  return (
    <div className="@container min-w-0 space-y-5 pb-8">
      {/* Compact Back Navigation */}
      <button
        type="button"
        onClick={goBack}
        className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        Back
      </button>

      {/* Atmospheric Artist Hero Banner (container-aware: stacks Stats below on scaled/narrow center panes) */}
      <section className="glass-panel relative z-30 flex min-w-0 flex-col gap-5 rounded-2xl border border-white/[0.08] p-5 @3xl:flex-row @3xl:items-center sm:p-6">
        <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-2xl">
          {activePortraitUrl && (
            <img
              src={activePortraitUrl}
              alt=""
              aria-hidden="true"
              className="absolute -left-10 -top-16 h-72 w-72 rounded-full object-cover opacity-20 blur-3xl"
            />
          )}
        </div>

        <div className="relative flex min-w-0 flex-1 flex-col items-center gap-4 text-center @md:flex-row @md:items-center @md:text-left">
        <div className="group/cover relative h-28 w-28 shrink-0 @md:h-28 @md:w-28 @3xl:h-32 @3xl:w-32">
          <div className="flex h-full w-full items-center justify-center overflow-hidden rounded-full bg-white/[0.06] shadow-2xl shadow-black/60 ring-1 ring-white/15">
            {activePortraitUrl ? (
              <img
                src={activePortraitUrl}
                alt={artistName}
                onError={() => setPortraitIdx((i) => i + 1)}
                className="h-full w-full object-cover"
              />
            ) : (
              <Mic2 className="h-10 w-10 text-zinc-500" />
            )}
          </div>
          <button
            type="button"
            onClick={() => void handleToggleArtistStar()}
            aria-label={artistStarred ? `Unfavorite ${artistName}` : `Favorite ${artistName}`}
            title={artistStarred ? "Remove from Favorite Artists" : "Favorite Artist"}
            className={`absolute bottom-1 right-1 flex h-8 w-8 items-center justify-center rounded-full border backdrop-blur-md transition ${
              artistStarred
                ? "border-violet-400/50 bg-black/75 text-violet-400"
                : "border-white/15 bg-black/60 text-zinc-200 opacity-85 hover:bg-black/85 hover:text-white group-hover/cover:opacity-100"
            }`}
          >
            <Heart
              key={artistStarred ? "artist-fav-on" : "artist-fav-off"}
              className={`h-4 w-4 ${
                artistStarred ? "animate-heart-pop fill-violet-400 text-violet-400" : ""
              }`}
            />
          </button>
        </div>

        <div className="relative min-w-0 w-full flex-1 space-y-2">
          <div className="flex flex-wrap items-baseline justify-center gap-x-2.5 gap-y-1 @md:justify-start">
            <h1 className="line-clamp-2 text-2xl font-extrabold leading-tight tracking-tight text-white @2xl:text-3xl">
              <LocalizedText kind="artist" text={artistName} variant="stacked" />
            </h1>
            <span className="whitespace-nowrap text-xs text-zinc-400">
              {sortedAlbums.length} album{sortedAlbums.length === 1 ? "" : "s"} · {topTracks.length} top track
              {topTracks.length === 1 ? "" : "s"}
            </span>
          </div>

          {combinedArtistParts.length > 1 && (
            <div
              data-testid="combined-artist-quick-jump"
              className="flex flex-wrap items-center justify-center gap-1.5 pt-0.5 @md:justify-start"
            >
              {combinedArtistParts.map((part) => (
                <button
                  key={part}
                  type="button"
                  onClick={() => {
                    const matched = useEmifyStore
                      .getState()
                      .artists.find((a) => a.name.toLowerCase() === part.toLowerCase());
                    void openArtist(part, matched?.id);
                  }}
                  className="inline-flex h-6 items-center gap-1 rounded-full border border-violet-400/30 bg-violet-500/15 px-2.5 text-[11px] font-medium text-violet-200 transition hover:bg-violet-500/25 hover:text-white"
                >
                  View {part}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setActiveTab("tagger")}
                title="Split combined multi-artist tags in Tag Studio"
                className="inline-flex h-6 items-center gap-1 rounded-full border border-white/10 bg-white/[0.05] px-2.5 text-[11px] font-medium text-zinc-300 transition hover:bg-white/[0.1] hover:text-white"
              >
                <Tag className="h-3 w-3 text-violet-300" />
                Fix in Tag Studio
              </button>
            </div>
          )}

          {bio && (
            <div className="mx-auto max-w-3xl text-xs leading-relaxed text-zinc-300/85 @md:mx-0">
              <p className={bioExpanded ? "" : "line-clamp-2"}>{bio}</p>
              {bio.length > 180 && (
                <button
                  type="button"
                  data-touch-target="inline"
                  onClick={() => setBioExpanded((v) => !v)}
                  className="mt-0.5 text-[11px] font-semibold text-violet-300 hover:underline"
                >
                  {bioExpanded ? "Show less" : "Read more"}
                </button>
              )}
            </div>
          )}

          {/* Clean, Decluttered Toolbar (Hold Play to Shuffle + '...' Submenu) */}
          <div className="flex flex-wrap items-center justify-center gap-1.5 pt-1 @md:justify-start">
            <button
              type="button"
              onPointerDown={handlePlayPointerDown}
              onPointerUp={handlePlayPointerUpOrLeave}
              onPointerLeave={handlePlayPointerUpOrLeave}
              onPointerCancel={handlePlayPointerUpOrLeave}
              onClick={handlePlayClick}
              disabled={allArtistTracks.length === 0 && topTracks.length === 0}
              title="Click to Play · Hold to Shuffle"
              className={`inline-flex h-7 select-none items-center gap-1.5 rounded-md border px-3 text-[11px] font-semibold transition disabled:opacity-40 ${
                holdingPlay
                  ? "scale-95 border-violet-400 bg-violet-500/35 text-white"
                  : "border-violet-500/45 bg-violet-500/20 text-violet-100 hover:bg-violet-500/35"
              }`}
            >
              {holdingPlay ? (
                <Shuffle className="h-3 w-3 animate-pulse" />
              ) : (
                <Play className="h-3 w-3 fill-current" />
              )}
              {holdingPlay ? "Shuffling…" : "Play"}
            </button>

            <button
              type="button"
              onClick={() => {
                const seed = topTracks[0] ?? allArtistTracks[0];
                if (!seed) return;
                const st = useEmifyStore.getState();
                void generateTunableRadio(
                  seed,
                  "Blend",
                  st.tracks,
                  st.serverConfig.companionUrl,
                  st.companionConnected
                ).then((res) => {
                  const list = res.tracks.length > 0 ? res.tracks : allArtistTracks;
                  if (list.length > 0) {
                    playTrack(list[0], list);
                    notify(`Started ${artistName} Radio (${list.length} tracks)`, { tone: "success" });
                  }
                });
              }}
              disabled={allArtistTracks.length === 0 && topTracks.length === 0}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2.5 text-[11px] font-medium text-zinc-300 transition hover:bg-white/[0.09] hover:text-white disabled:opacity-40"
            >
              <Radio className="h-3 w-3 text-violet-300" />
              Radio
            </button>

            <button
              type="button"
              onClick={() => {
                const chronological = [...topTracks].sort(
                  (a, b) => (a.year ?? 9999) - (b.year ?? 9999)
                );
                if (chronological[0]) {
                  playTrack(chronological[0], chronological);
                  notify(`Time Travel: playing ${artistName} chronologically`);
                }
              }}
              disabled={topTracks.length === 0}
              title="Play chronologically from earliest to latest"
              className="hidden h-7 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2.5 text-[11px] font-medium text-zinc-300 transition hover:bg-white/[0.09] hover:text-white disabled:opacity-40 sm:inline-flex"
            >
              <Clock className="h-3 w-3 text-violet-300" />
              Time Travel
            </button>

            <button
              type="button"
              onClick={() => {
                const targetName = artist?.name || artistName || "";
                if (!targetName) return;
                const active = toggleDontRecommendArtist(targetName);
                setDontRecVersion((v) => v + 1);
                notify(
                  active
                    ? `Marked "${targetName}" as Don't Recommend (heavy penalty in Radio & Smart Queue)`
                    : `Re-enabled recommendations for "${targetName}"`,
                  { tone: active ? "default" : "success" }
                );
              }}
              disabled={!(artist?.name || artistName)}
              title={
                artistDontRecommend
                  ? "Allow this artist in Radio & Smart Queue recommendations again"
                  : "Heavily penalize this artist in Radio & Smart Queue recommendations"
              }
              className={`hidden h-7 items-center gap-1 rounded-md border px-2.5 text-[11px] font-medium transition disabled:opacity-40 sm:inline-flex ${
                artistDontRecommend
                  ? "border-rose-400/40 bg-rose-500/20 text-rose-200 hover:bg-rose-500/30"
                  : "border-white/[0.08] bg-white/[0.04] text-zinc-300 hover:bg-white/[0.09] hover:text-white"
              }`}
            >
              <Ban className={`h-3 w-3 ${artistDontRecommend ? "text-rose-300" : "text-zinc-400"}`} />
              {artistDontRecommend ? "Hidden from Recs" : "Don't Recommend"}
            </button>

            {/* Submenu for Rating, Queue, Shuffle & Share */}
            <div ref={moreMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setMoreMenuOpen((v) => !v)}
                aria-label="More artist options"
                title="Rating, Queue, Share…"
                className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-white/[0.08] bg-white/[0.04] text-zinc-300 transition hover:bg-white/[0.09] hover:text-white"
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>

              {moreMenuOpen && (
                <div className="absolute right-0 top-full z-40 mt-1.5 w-52 max-w-[calc(100vw-2rem)] rounded-xl border border-white/15 bg-[#151621] p-1.5 text-xs text-zinc-100 shadow-2xl shadow-black/85 sm:left-0 sm:right-auto">
                  <div className="flex items-center justify-between px-2.5 py-1.5">
                    <span className="text-[11px] text-zinc-400">Rating</span>
                    <div className="flex items-center gap-0.5">
                      {[1, 2, 3, 4, 5].map((star) => (
                        <button
                          key={star}
                          type="button"
                          onClick={() => void handleRateArtist(star)}
                          title={`Rate ${star} star${star > 1 ? "s" : ""}`}
                          className="p-0.5 text-zinc-600 transition hover:text-violet-300"
                        >
                          <Star
                            className={`h-3.5 w-3.5 ${
                              artistRating >= star ? "fill-violet-400 text-violet-400" : ""
                            }`}
                          />
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="my-1 border-t border-white/[0.07]" />

                  <button
                    type="button"
                    onClick={() => {
                      shuffleTopTracks();
                      setMoreMenuOpen(false);
                    }}
                    disabled={topTracks.length === 0}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-violet-500/15 hover:text-white disabled:opacity-40"
                  >
                    <Shuffle className="h-3.5 w-3.5 text-zinc-400" />
                    Shuffle Top Tracks
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      topTracks.forEach((t) => addToQueue(t));
                      notify(`Added ${topTracks.length} tracks to queue`);
                      setMoreMenuOpen(false);
                    }}
                    disabled={topTracks.length === 0}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-violet-500/15 hover:text-white disabled:opacity-40"
                  >
                    <ListPlus className="h-3.5 w-3.5 text-zinc-400" />
                    Add Top Tracks to Queue
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const chronological = [...topTracks].sort(
                        (a, b) => (a.year ?? 9999) - (b.year ?? 9999)
                      );
                      if (chronological[0]) {
                        playTrack(chronological[0], chronological);
                        notify(`Time Travel: playing ${artistName} chronologically`);
                      }
                      setMoreMenuOpen(false);
                    }}
                    disabled={topTracks.length === 0}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-violet-500/15 hover:text-white disabled:opacity-40 sm:hidden"
                  >
                    <Clock className="h-3.5 w-3.5 text-violet-300" />
                    Time Travel
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const targetName = artist?.name || artistName || "";
                      if (!targetName) return;
                      const active = toggleDontRecommendArtist(targetName);
                      setDontRecVersion((v) => v + 1);
                      notify(
                        active
                          ? `Marked "${targetName}" as Don't Recommend (heavy penalty in Radio & Smart Queue)`
                          : `Re-enabled recommendations for "${targetName}"`,
                        { tone: active ? "default" : "success" }
                      );
                      setMoreMenuOpen(false);
                    }}
                    disabled={!(artist?.name || artistName)}
                    className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition disabled:opacity-40 sm:hidden ${
                      artistDontRecommend
                        ? "text-rose-200 hover:bg-rose-500/15"
                        : "text-zinc-200 hover:bg-violet-500/15 hover:text-white"
                    }`}
                  >
                    <Ban className={`h-3.5 w-3.5 ${artistDontRecommend ? "text-rose-300" : "text-zinc-400"}`} />
                    {artistDontRecommend ? "Hidden from Recs" : "Don't Recommend"}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      handleShareArtist();
                      setMoreMenuOpen(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-violet-500/15 hover:text-white"
                  >
                    <Share2 className="h-3.5 w-3.5 text-zinc-400" />
                    Share Artist
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Quick External Logo Links */}
          <div className="flex justify-center @md:justify-start">
            <ExternalMusicLinks
              query={artistName}
              artistName={artistName}
              type="artist"
            />
          </div>
        </div>
        </div>

        {/* Right Corner on wide center panes, sleek full-width strip on scaled/narrow center panes */}
        <div className="relative flex shrink-0 flex-col justify-between gap-2.5 rounded-xl border border-white/[0.08] bg-white/[0.03] p-3.5 backdrop-blur-md @3xl:w-60">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
              Your Stats
            </span>
            {listeningStats.rank !== null ? (
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ${
                  listeningStats.rank <= 3
                    ? "bg-violet-500/20 text-violet-200 ring-1 ring-violet-400/40"
                    : "bg-white/[0.07] text-zinc-200 ring-1 ring-white/10"
                }`}
              >
                {listeningStats.rank <= 3 ? (
                  <Trophy className="h-3 w-3 text-violet-300" />
                ) : (
                  <Award className="h-3 w-3 text-zinc-400" />
                )}
                #{listeningStats.rank}
              </span>
            ) : (
              <span className="rounded-full bg-white/[0.05] px-2 py-0.5 text-[10px] text-zinc-500">
                Unranked
              </span>
            )}
          </div>

          <div className="grid grid-cols-3 gap-1.5 text-center">
            <div className="rounded-lg border border-white/[0.05] bg-white/[0.03] px-1.5 py-2">
              <div className="flex items-center justify-center gap-1 text-sm font-bold tabular-nums text-zinc-100">
                <Headphones className="h-3 w-3 text-violet-300" />
                {listeningStats.totalPlays}
              </div>
              <div className="mt-0.5 text-[10px] text-zinc-500">Plays</div>
            </div>

            <div className="rounded-lg border border-white/[0.05] bg-white/[0.03] px-1.5 py-2">
              <div className="flex items-center justify-center gap-1 text-sm font-bold tabular-nums text-zinc-100">
                <Clock className="h-3 w-3 text-violet-300" />
                {listeningStats.timeLabel}
              </div>
              <div className="mt-0.5 text-[10px] text-zinc-500">Listened</div>
            </div>

            <div className="rounded-lg border border-white/[0.05] bg-white/[0.03] px-1.5 py-2">
              <div className="flex items-center justify-center gap-1 text-sm font-bold tabular-nums text-zinc-100">
                <Heart className="h-3 w-3 fill-violet-400 text-violet-400" />
                {listeningStats.lovedCount}
              </div>
              <div className="mt-0.5 text-[10px] text-zinc-500">Loved</div>
            </div>
          </div>

          {listeningStats.milestone && (
            <div className="flex items-center justify-center gap-1.5 rounded-md border border-violet-500/20 bg-violet-500/[0.08] px-2 py-1 text-[10px] font-medium text-violet-200">
              <Trophy className="h-3 w-3 shrink-0 text-violet-300" />
              <span className="truncate">{listeningStats.milestone}</span>
            </div>
          )}
        </div>
      </section>

      {loading && topTracks.length === 0 && sortedAlbums.length === 0 && (
        <div className="flex items-center justify-center gap-2 py-12 text-xs text-zinc-400">
          <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
          Loading artist discography &amp; top songs…
        </div>
      )}

      {/* Top Songs — Silky 60fps 3D CoverFlow */}
      <TopSongsCoverFlow
        tracks={topTracks}
        currentTrackId={currentTrackId}
        isPlaying={isPlaying}
        onPlayTrack={(track, list) => playTrack(track, list)}
        onToggleStar={(trackId) => toggleStar(trackId)}
        onContextMenuTrack={(track, x, y) =>
          setContextMenu({ x, y, tracks: [track], contextList: topTracks })
        }
      />

      {/* All Artist Tracks — Unified Tracks UI */}
      {allArtistTracks.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2 className="text-base font-bold tracking-tight text-zinc-100">Tracks</h2>
              <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px] font-medium tabular-nums text-zinc-400">
                {allArtistTracks.length}
              </span>
            </div>
            {allArtistTracks.length > 10 && (
              <button
                type="button"
                onClick={() => setShowAllArtistTracks((v) => !v)}
                className="text-xs font-medium text-violet-300 transition hover:text-violet-200"
              >
                {showAllArtistTracks ? "Show top 10" : `Show all ${allArtistTracks.length}`}
              </button>
            )}
          </div>
          <UnifiedTrackTable
            tracks={showAllArtistTracks ? allArtistTracks : allArtistTracks.slice(0, 10)}
            contextList={allArtistTracks}
            showCover
            showAlbum
            onOpenContextMenu={(menu) => setContextMenu(menu)}
            emptyMessage="No tracks found for this artist."
          />
        </section>
      )}

      {/* Discography — 3D CD Spine Shelf + Selected Album Showcase (with Grid toggle) */}
      {sortedAlbums.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-bold tracking-tight text-zinc-100">Discography</h2>
            <div className="flex rounded-md bg-white/[0.06] p-0.5">
              <button
                type="button"
                onClick={() => setPageLayout("artistAlbums", "shelf")}
                title="3D CD Shelf"
                aria-label="3D CD Shelf"
                className={`flex h-6 w-6 items-center justify-center rounded transition ${
                  albumDisplayMode === "shelf"
                    ? "bg-white/12 text-white"
                    : "text-zinc-400 hover:text-white"
                }`}
              >
                <Disc3 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setPageLayout("artistAlbums", "grid")}
                title="Album Grid"
                aria-label="Album Grid"
                className={`flex h-6 w-6 items-center justify-center rounded transition ${
                  albumDisplayMode === "grid"
                    ? "bg-white/12 text-white"
                    : "text-zinc-400 hover:text-white"
                }`}
              >
                <Grid className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {albumDisplayMode === "shelf" ? (
            <AlbumCdShelf
              albums={sortedAlbums}
              onContextMenuAlbum={(album, x, y) => setAlbumMenu({ x, y, album })}
            />
          ) : (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
              {sortedAlbums.map((album) => (
                <div
                  key={album.id}
                  onClick={() => void openAlbum(album)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setAlbumMenu({ x: e.clientX, y: e.clientY, album });
                  }}
                  className="group flex cursor-pointer flex-col text-left"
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
                      onClick={(e) => {
                        e.stopPropagation();
                        void loadAlbumAndPlay(album);
                      }}
                      title="Play Album"
                      className="absolute bottom-2 right-2 flex h-9 w-9 translate-y-1.5 items-center justify-center rounded-full bg-violet-500 text-white opacity-0 shadow-lg transition group-hover:translate-y-0 group-hover:opacity-100"
                    >
                      <Play className="ml-0.5 h-4 w-4 fill-current" />
                    </button>
                  </div>
                  <div className="truncate text-[13px] font-semibold text-zinc-100">{album.name}</div>
                  {album.year && <div className="text-[11px] text-zinc-500">{album.year}</div>}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Missing Albums (not yet in Navidrome — same Yubal Download workflow as Discover) */}
      {missingAlbums.length > 0 && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-bold tracking-tight text-zinc-100">
                Missing from Your Library
              </h2>
              <p className="text-[11px] text-zinc-400">
                Releases by {artistName} not matched in your Navidrome library
              </p>
            </div>
            <div className="flex items-center gap-1 rounded-full border border-white/10 bg-white/[0.03] p-0.5 text-[10px] font-semibold">
              {(["opus", "flac", "mp3", "m4a"] as const).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => setMissingFormat(fmt)}
                  className={`rounded-full px-2.5 py-1 uppercase transition ${
                    missingFormat === fmt
                      ? "bg-violet-500/30 text-violet-100"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {fmt}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {missingAlbums.map((rel) => {
              const dl = missingDownloads[rel.id];
              const isLoading = dl?.status === "loading";
              const isQueued = dl?.status === "queued";
              const isReady = dl?.status === "ready";
              return (
                <div
                  key={rel.id}
                  className="group flex flex-col justify-between rounded-xl border border-white/[0.07] bg-white/[0.025] p-2.5 transition hover:border-violet-400/30 hover:bg-white/[0.05]"
                >
                  <div>
                    <div className="relative mb-2 aspect-square w-full overflow-hidden rounded-lg bg-white/[0.05]">
                      {rel.artworkUrl ? (
                        <img
                          src={rel.artworkUrl}
                          alt={rel.name}
                          loading="lazy"
                          className="h-full w-full object-cover opacity-90 transition duration-300 group-hover:scale-105 group-hover:opacity-100"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center">
                          <Disc3 className="h-8 w-8 text-zinc-600" />
                        </div>
                      )}
                      {rel.releaseType && (
                        <span className="absolute left-1.5 top-1.5 rounded-full bg-black/75 px-2 py-0.5 text-[10px] font-semibold text-violet-200 backdrop-blur-sm">
                          {rel.releaseType}
                        </span>
                      )}
                    </div>
                    <div className="truncate text-xs font-semibold text-zinc-100" title={rel.name}>
                      {rel.name}
                    </div>
                    <div className="text-[11px] text-zinc-500">
                      {[rel.year, rel.trackCount ? `${rel.trackCount} tracks` : null]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  </div>
                  <div className="mt-2 flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isLoading || isQueued}
                      onClick={() => void handleYubalDownloadMissing(rel)}
                      className={`inline-flex min-h-[32px] flex-1 items-center justify-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] font-semibold transition disabled:opacity-70 ${
                        isReady
                          ? "border-emerald-400/40 bg-emerald-500/20 text-emerald-200"
                          : isQueued
                            ? "border-amber-400/35 bg-amber-500/15 text-amber-200"
                            : "border-violet-400/35 bg-violet-500/20 text-violet-100 hover:bg-violet-500/30"
                      }`}
                    >
                      {isLoading ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : isReady ? (
                        <CheckCircle2 className="h-3 w-3" />
                      ) : isQueued ? (
                        <Check className="h-3 w-3" />
                      ) : (
                        <CloudDownload className="h-3 w-3" />
                      )}
                      {isLoading
                        ? "Resolving…"
                        : isReady
                          ? "Downloaded"
                          : isQueued
                            ? "Queued"
                            : "Download"}
                    </button>
                    <a
                      href={rel.qobuzUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      title="Search on Qobuz"
                      aria-label={`Search ${rel.name} on Qobuz`}
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/[0.04] text-zinc-400 transition hover:bg-white/[0.1] hover:text-white"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Related Artists — Circular Horizontal Portrait Strip (matching Home) */}
      {similarArtists.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-bold tracking-tight text-zinc-100">Related Artists</h2>
            <div className="flex items-center gap-1 text-zinc-400">
              <button
                type="button"
                aria-label="Scroll Related Artists left"
                onClick={() => scrollRow(relatedRef, -1)}
                className="hidden rounded-md p-1 hover:bg-white/[0.07] hover:text-white md:inline-flex"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="Scroll Related Artists right"
                onClick={() => scrollRow(relatedRef, 1)}
                className="hidden rounded-md p-1 hover:bg-white/[0.07] hover:text-white md:inline-flex"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div
            ref={relatedRef}
            style={{
              maskImage:
                "linear-gradient(to right, black 0%, black calc(100% - 36px), transparent 100%)",
              WebkitMaskImage:
                "linear-gradient(to right, black 0%, black calc(100% - 36px), transparent 100%)",
            }}
            className="flex snap-x gap-4 overflow-x-auto pb-1 pr-8 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {similarArtists.map((sim) => (
              <button
                key={sim.id}
                type="button"
                onClick={() => void openArtist(sim.name, sim.id)}
                className="group flex w-24 shrink-0 snap-start flex-col items-center text-center sm:w-28"
              >
                <div className="mb-2 flex h-20 w-20 items-center justify-center overflow-hidden rounded-full bg-gradient-to-br from-violet-900/50 to-slate-900 ring-1 ring-white/10 transition group-hover:ring-violet-400/60 sm:h-24 sm:w-24">
                  {sim.coverArtUrl ? (
                    <img
                      src={sim.coverArtUrl}
                      alt={sim.name}
                      loading="lazy"
                      className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                    />
                  ) : (
                    <span className="text-xl font-bold text-violet-300">
                      {sim.name.slice(0, 1).toUpperCase()}
                    </span>
                  )}
                </div>
                <div className="w-full truncate text-xs font-semibold text-zinc-100 group-hover:text-violet-300">
                  {sim.name}
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      <ContextMenu state={contextMenu} onClose={() => setContextMenu(null)} />
      <AlbumContextMenu state={albumMenu} onClose={() => setAlbumMenu(null)} />
    </div>
  );
}
