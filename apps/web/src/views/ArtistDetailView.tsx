import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ArrowLeft,
  Award,
  Ban,
  ChevronLeft,
  ChevronRight,
  Clock,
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
  Plug,
  Radio,
  Share2,
  Shuffle,
  Sparkles,
  Star,
  Tag,
  Trophy,
} from "lucide-react";
import { splitArtistString } from "../lib/artistSplitter";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { useFeatureConfig } from "../lib/featurePacks";
import { gamifyPluginRegistry } from "../lib/pluginRegistry";
import { runDeclarativePluginAction } from "../lib/pluginSidecarClient";
import type { Album, Track } from "../types/music";
import { AlbumCdShelf } from "../components/AlbumCdShelf";
import { AlbumContextMenu, type AlbumContextMenuState } from "../components/AlbumContextMenu";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";
import { ContextualCutsShelf } from "../components/ContextualCutsShelf";
import { ExternalMusicLinks } from "../components/ExternalMusicLinks";
import {
  buildContextualCutsForArtist,
  loadOrGenerateDailyMixes,
  loadOrGenerateWeeklyMonthlyMixes,
  subscribeDailyMixes,
} from "../lib/dailyMixEngine";
import { usePluginEnabled } from "../components/PluginSlotRenderer";
import { QuickPicardModal } from "../components/QuickPicardModal";
import { TopSongsCoverFlow } from "../components/TopSongsCoverFlow";
import { PICARD_TAGGER_PLUGIN_ID } from "../plugins/picardTaggerPlugin";
import { UnifiedTrackTable } from "../components/UnifiedTrackTable";
import { isDontRecommendArtist, toggleDontRecommendArtist } from "../lib/smartQueueEngine";
import { getActiveSubsonicClient } from "../store/clientContext";
import {
  artistsShareIdentity,
  isInstrumentalVariantTrack,
  isShortInterludeTrack,
  resolveCanonicalArtistKeys,
} from "../lib/smartQueueFlowEngine";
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

export type DiscographySectionTab =
  | "all"
  | "albums"
  | "eps_singles"
  | "live_soundtracks"
  | "appears_on";

export interface StructuredArtistDiscography {
  all: Album[];
  albums: Album[];
  epsAndSingles: Album[];
  liveAndSoundtracks: Album[];
  appearsOn: Album[];
}

const LIVE_SOUNDTRACK_REGEX =
  /\b(ost|soundtrack|original\s+(?:motion\s+picture\s+)?score|live|unplugged|in\s+concert|compilation|anthology|greatest\s+hits|best\s+of)\b/i;

const EP_SINGLE_REGEX =
  /(?:^|[\s\-–—(\[])(?:ep|single)(?:$|[\s\-–—)\]])/i;

function artistNameMatchesTarget(
  candidate: string | undefined,
  targetKeys: readonly string[],
  targetLower: string,
  matchCache?: Map<string, boolean>
): boolean {
  const clean = (candidate || "").trim();
  if (!clean) return false;
  const lower = clean.toLowerCase();
  if (lower === targetLower) return true;
  if (targetKeys.length === 0) return false;
  if (matchCache) {
    const cached = matchCache.get(lower);
    if (cached !== undefined) return cached;
  }
  const matched = artistsShareIdentity(resolveCanonicalArtistKeys(clean), targetKeys);
  matchCache?.set(lower, matched);
  return matched;
}

function trackCreditsArtist(
  track: Track,
  targetKeys: readonly string[],
  targetLower: string,
  artistMatchCache: Map<string, boolean>,
  rawCreditCache: Map<string, boolean>
): boolean {
  if (Array.isArray(track.artists) && track.artists.length > 0) {
    for (const ref of track.artists) {
      if (artistNameMatchesTarget(ref?.name, targetKeys, targetLower, artistMatchCache)) {
        return true;
      }
    }
  }
  const raw = (track.artist || "").trim();
  if (!raw) return false;
  const rawLower = raw.toLowerCase();
  const cachedRaw = rawCreditCache.get(rawLower);
  if (cachedRaw !== undefined) return cachedRaw;

  const parts = splitArtistString(raw);
  let hit = false;
  for (const part of parts) {
    if (artistNameMatchesTarget(part, targetKeys, targetLower, artistMatchCache)) {
      hit = true;
      break;
    }
  }
  rawCreditCache.set(rawLower, hit);
  return hit;
}

/**
 * Classifies an artist's discography into Albums, EPs & Singles, Live & Soundtracks,
 * and Guest "Appears On" releases (using OpenSubsonic `track.artists` & `splitArtistString`).
 * Memoizes canonical artist fingerprint resolution so 8,000+ track libraries stay 60fps.
 */
export function classifyArtistDiscography(
  artistName: string,
  artistAlbums: Album[],
  allAlbums: Album[],
  allTracks: Track[]
): StructuredArtistDiscography {
  const cleanTarget = (artistName || "").trim();
  const targetLower = cleanTarget.toLowerCase();
  const targetKeys = cleanTarget ? resolveCanonicalArtistKeys(cleanTarget) : [];
  const artistMatchCache = new Map<string, boolean>();
  const rawCreditCache = new Map<string, boolean>();
  const durationByAlbumId = new Map<string, number>();
  for (const t of allTracks) {
    if (!t.albumId) continue;
    durationByAlbumId.set(t.albumId, (durationByAlbumId.get(t.albumId) ?? 0) + (t.durationSecs || 0));
  }

  const albums: Album[] = [];
  const epsAndSingles: Album[] = [];
  const liveAndSoundtracks: Album[] = [];
  const appearsOn: Album[] = [];
  const primaryIds = new Set<string>();

  const sortedPrimary = [...artistAlbums].sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
  for (const alb of sortedPrimary) {
    primaryIds.add(alb.id);
    const albArtist = (alb.artist || "").trim();
    const isPrimaryArtist =
      !cleanTarget ||
      !albArtist ||
      artistNameMatchesTarget(albArtist, targetKeys, targetLower, artistMatchCache);

    if (!isPrimaryArtist) {
      appearsOn.push(alb);
      continue;
    }

    const dur = durationByAlbumId.get(alb.id) ?? 0;
    const isLiveOrSoundtrack =
      Boolean(alb.isCompilation) ||
      LIVE_SOUNDTRACK_REGEX.test(alb.name || "") ||
      LIVE_SOUNDTRACK_REGEX.test(alb.genre || "");

    if (isLiveOrSoundtrack) {
      liveAndSoundtracks.push(alb);
    } else if (
      EP_SINGLE_REGEX.test(alb.name || "") ||
      (alb.songCount > 0 && alb.songCount <= 6 && (dur === 0 || dur < 1500))
    ) {
      epsAndSingles.push(alb);
    } else {
      albums.push(alb);
    }
  }

  // Discover Guest "Appears On" releases across allTracks where albumArtist != viewed artist
  if (cleanTarget) {
    const albumById = new Map(allAlbums.map((a) => [a.id, a]));
    const appearsOnIds = new Set(appearsOn.map((a) => a.id));

    for (const t of allTracks) {
      if (!t.albumId || primaryIds.has(t.albumId) || appearsOnIds.has(t.albumId)) continue;
      if (!trackCreditsArtist(t, targetKeys, targetLower, artistMatchCache, rawCreditCache)) {
        continue;
      }

      const parentAlbum = albumById.get(t.albumId);
      const albumArtistName = (parentAlbum?.artist || t.albumArtist || "").trim();
      const albumIsBySelf =
        albumArtistName.length > 0 &&
        !albumArtistName.toLowerCase().includes("various") &&
        artistNameMatchesTarget(albumArtistName, targetKeys, targetLower, artistMatchCache);
      if (albumIsBySelf) continue;

      appearsOnIds.add(t.albumId);
      if (parentAlbum) {
        appearsOn.push(parentAlbum);
      } else {
        appearsOn.push({
          id: t.albumId,
          name: t.album || "Unknown Album",
          artist: albumArtistName || "Various Artists",
          year: t.year,
          genre: t.genre,
          songCount: 1,
          coverArtUrl: t.coverArtUrl,
          palette: t.palette ?? ["#1f2937", "#111827", "#030712"],
        });
      }
    }
  }

  appearsOn.sort((a, b) => (b.year ?? 0) - (a.year ?? 0));

  const seenAll = new Set<string>();
  const all: Album[] = [];
  for (const list of [albums, epsAndSingles, liveAndSoundtracks, appearsOn]) {
    for (const a of list) {
      if (!seenAll.has(a.id)) {
        seenAll.add(a.id);
        all.push(a);
      }
    }
  }

  return { all, albums, epsAndSingles, liveAndSoundtracks, appearsOn };
}

export function ArtistDetailView() {
  const artist = useEmifyStore((s) => s.selectedArtist);
  const artistName = useEmifyStore((s) => s.selectedArtistName);
  const artistAlbums = useEmifyStore((s) => s.selectedArtistAlbums);
  const topTracks = useEmifyStore((s) => s.selectedArtistTopTracks);
  const allAlbums = useEmifyStore((s) => s.albums);
  const allTracks = useEmifyStore((s) => s.tracks);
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
  const featureConfig = useFeatureConfig();
  const [missingAlbums, setMissingAlbums] = useState<MissingAlbumRelease[]>([]);
  const [dontRecVersion, setDontRecVersion] = useState(0);
  const [quickPicardOpen, setQuickPicardOpen] = useState(false);
  const picardPluginEnabled = usePluginEnabled(PICARD_TAGGER_PLUGIN_ID);
  void dontRecVersion;
  const artistDontRecommend = isDontRecommendArtist(artist?.name || artistName || "");
  const handleToggleDontRecommend = () => {
    const targetName = artist?.name || artistName || "";
    if (!targetName) return;
    const active = toggleDontRecommendArtist(targetName);
    setDontRecVersion((v) => v + 1);
    notify(
      active
        ? `Marked "${targetName}" as Don't Recommend (heavy penalty in Endless Queue & Flow)`
        : `Re-enabled recommendations for "${targetName}"`,
      { tone: active ? "default" : "success" }
    );
  };
  const combinedArtistParts = useMemo(
    () => splitArtistString(artist?.name || artistName || ""),
    [artist?.name, artistName]
  );

  useEffect(() => {
    if (!artistName || demoMode) {
      setMissingAlbums([]);
      return;
    }
    const controller = new AbortController();

    const artistNormCache = new Map<string, string>();
    const albumNormCache = new Map<string, string>();

    const stripDiacritics = (s: string) =>
      s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");

    const normArtist = (s: string) => {
      const hit = artistNormCache.get(s);
      if (hit !== undefined) return hit;
      const computed = stripDiacritics(s)
        .toLowerCase()
        .replace(/^the\s+/i, "")
        .replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ")
        .trim();
      artistNormCache.set(s, computed);
      return computed;
    };

    const normAlbum = (s: string) => {
      const hit = albumNormCache.get(s);
      if (hit !== undefined) return hit;
      const computed = stripDiacritics(s)
        .toLowerCase()
        .replace(
          /\s*[\(\[]\s*(?!.*?\b(?:vol(?:ume)?|part|pt|disc|cd)\b)(?:deluxe|expanded|special|anniversary|remaster(?:ed)?|explicit|clean|bonus|complete|edition|version|single|ep|soundtrack|ost|super\s+deluxe|collector'?s|limited|\d{4}\s+remaster)[^\)\]]*[\)\]]/gi,
          ""
        )
        .replace(/\s*-\s*(?:single|ep|remaster(?:ed)?(?:\s+\d{4})?|deluxe(?:\s+edition)?|explicit|clean)$/i, "")
        .replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ")
        .trim();
      albumNormCache.set(s, computed);
      return computed;
    };

    const targetArtistNorm = normArtist(artistName);

    // Build owned album lookup from artistAlbums + full library albums + allTracks (name + artist name)
    const ownedAlbumNameSet = new Set<string>();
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
        ownedAlbumNameSet.add(na);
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

    const SEQUEL_REM_REGEX =
      /^(?:\d+|[ivx]+|(?:vol(?:ume)?|part|pt|disc|cd|act|book|chapter)\s*(?:\d+|[ivx]+))$/i;

    const isAlbumOwned = (relArtist: string, relTitle: string): boolean => {
      const na = normAlbum(relTitle);
      if (!na) return true;
      const nArt = normArtist(relArtist);
      if (
        ownedAlbumNameSet.has(na) ||
        ownedPairKeys.has(`${nArt}::${na}`) ||
        ownedPairKeys.has(`${targetArtistNorm}::${na}`)
      ) {
        return true;
      }
      // Match word-boundary edition containment ("Album" vs "Album Deluxe") without false-matching
      // numbered/Roman sequels ("Spring I" vs "Spring II" or "Vol 1" vs "Vol 10").
      if (na.length >= 5) {
        for (const owned of ownedAlbumNameSet) {
          if (owned.length < 5) continue;
          if (owned.startsWith(`${na} `)) {
            const rem = owned.slice(na.length + 1).trim();
            if (!SEQUEL_REM_REGEX.test(rem)) return true;
          } else if (na.startsWith(`${owned} `)) {
            const rem = na.slice(owned.length + 1).trim();
            if (!SEQUEL_REM_REGEX.test(rem)) return true;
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

  const handleLookupMissingRelease = (rel: MissingAlbumRelease) => {
    const mbUrl = `https://musicbrainz.org/search?query=${encodeURIComponent(`${rel.artist} ${rel.name}`)}&type=release`;
    window.open(mbUrl, "_blank", "noopener,noreferrer");
    notify(`Opened MusicBrainz release search for "${rel.name}"`);
  };

  const gciToolsetEnabled = useEmifyStore((s) => s.gciToolsetEnabled);
  const pluginSnapshot = useSyncExternalStore(
    (cb) => gamifyPluginRegistry.subscribe(cb),
    () => gamifyPluginRegistry.getSnapshotVersion()
  );
  const missingReleaseActions = useMemo(
    () => gamifyPluginRegistry.getEnabledActionsForSlot("artist-missing-release"),
    [pluginSnapshot]
  );
  const [busyMissingId, setBusyMissingId] = useState<string | null>(null);

  const [bioExpanded, setBioExpanded] = useState(false);
  const [showAllArtistTracks, setShowAllArtistTracks] = useState(false);
  const [discographyTab, setDiscographyTab] = useState<DiscographySectionTab>("all");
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
    const targetKeys = resolveCanonicalArtistKeys(artistName, artist?.id);
    const identityCache = new Map<string, boolean>();
    const matchesArtist = (t: Track): boolean => {
      if (artist?.id && t.artistId === artist.id) return true;
      const clean = (t.artist || "").trim();
      const lower = clean.toLowerCase();
      if (targetName.length > 0 && lower === targetName) return true;
      if (targetKeys.length === 0) return false;
      const cacheKey = `${t.artistId ?? ""}::${lower}`;
      const cached = identityCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const hit = artistsShareIdentity(
        targetKeys,
        resolveCanonicalArtistKeys(clean, t.artistId)
      );
      identityCache.set(cacheKey, hit);
      return hit;
    };
    const matched = allTracks.filter(matchesArtist);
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

  const structuredDiscography = useMemo(
    () =>
      classifyArtistDiscography(artist?.name || artistName || "", artistAlbums, allAlbums, allTracks),
    [artist?.name, artistName, artistAlbums, allAlbums, allTracks]
  );

  const displayedDiscographyAlbums = useMemo(() => {
    if (IS_GAMIFY_LITE) return sortedAlbums;
    switch (discographyTab) {
      case "albums":
        return structuredDiscography.albums;
      case "eps_singles":
        return structuredDiscography.epsAndSingles;
      case "live_soundtracks":
        return structuredDiscography.liveAndSoundtracks;
      case "appears_on":
        return structuredDiscography.appearsOn;
      default:
        return structuredDiscography.all.length > 0 ? structuredDiscography.all : sortedAlbums;
    }
  }, [discographyTab, structuredDiscography, sortedAlbums]);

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

  const [dailyMixTick, setDailyMixTick] = useState(0);
  useEffect(() => subscribeDailyMixes(() => setDailyMixTick((n) => n + 1)), []);

  const contextualCuts = useMemo(() => {
    if (IS_GAMIFY_LITE || !artistName || allTracks.length === 0) return [];
    const existingMixes = [
      ...loadOrGenerateDailyMixes(allTracks),
      ...loadOrGenerateWeeklyMonthlyMixes(allTracks),
    ];
    return buildContextualCutsForArtist(artistName, allArtistTracks, allTracks, {
      existingMixes,
      isTopArtist: listeningStats.rank !== null && listeningStats.rank <= 10,
    });
  }, [artistName, allArtistTracks, allTracks, listeningStats.rank, dailyMixTick]);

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

        <div className="relative flex min-w-0 flex-1 flex-col items-center gap-4 text-center @lg:flex-row @lg:items-center @lg:gap-6 @lg:text-left">
        <div className="group/cover relative h-32 w-32 shrink-0 @lg:h-36 @lg:w-36 @2xl:h-40 @2xl:w-40">
          <div className="flex h-full w-full items-center justify-center overflow-hidden rounded-full bg-white/[0.06] shadow-2xl shadow-black/60 ring-1 ring-white/15">
            {activePortraitUrl ? (
              <img
                src={activePortraitUrl}
                alt={artistName}
                onError={() => setPortraitIdx((i) => i + 1)}
                className="h-full w-full object-cover"
              />
            ) : (
              <Mic2 className="h-12 w-12 text-zinc-500" />
            )}
          </div>
          <button
            type="button"
            onClick={() => void handleToggleArtistStar()}
            aria-label={artistStarred ? `Unfavorite ${artistName}` : `Favorite ${artistName}`}
            title={artistStarred ? "Remove from Favorite Artists" : "Favorite Artist"}
            className={`absolute bottom-1.5 right-1.5 flex h-8 w-8 items-center justify-center rounded-full border backdrop-blur-md transition ${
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

        <div className="relative min-w-0 w-full flex-1 space-y-2.5">
          {/* Uppercase Editorial Eyebrow */}
          <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-zinc-400 @md:justify-start">
            <span>Artist</span>
            <span className="text-zinc-600">·</span>
            <span className="tabular-nums">
              {sortedAlbums.length} {sortedAlbums.length === 1 ? "Album" : "Albums"}
            </span>
            <span className="text-zinc-600">·</span>
            <span className="tabular-nums">
              {topTracks.length} Top {topTracks.length === 1 ? "Track" : "Tracks"}
            </span>
            {listeningStats.rank !== null && (
              <>
                <span className="text-zinc-600">·</span>
                <span
                  className={`inline-flex items-center gap-1 tracking-normal ${
                    listeningStats.rank <= 3 ? "text-violet-300" : "text-zinc-300"
                  }`}
                >
                  {listeningStats.rank <= 3 ? (
                    <Trophy className="h-3 w-3 text-violet-300" />
                  ) : (
                    <Award className="h-3 w-3 text-zinc-400" />
                  )}
                  #{listeningStats.rank}
                </span>
              </>
            )}
            {artistDontRecommend && (
              <button
                type="button"
                onClick={handleToggleDontRecommend}
                data-testid="artist-dont-recommend-pill"
                title="Hidden from Endless Queue & Flow recommendations — click to allow recommendations again"
                className="inline-flex items-center gap-1 rounded-full border border-rose-400/35 bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium normal-case tracking-normal text-rose-200 transition hover:bg-rose-500/25 hover:text-rose-100"
              >
                <Ban className="h-2.5 w-2.5 text-rose-300" />
                Hidden from Auto-DJ
              </button>
            )}
          </div>

          <h1 className="line-clamp-2 text-2xl font-black leading-tight tracking-tight text-white sm:text-3xl @2xl:text-4xl">
            <LocalizedText kind="artist" text={artistName} variant="stacked" />
          </h1>

          {combinedArtistParts.length > 1 && (
            <div
              data-testid="combined-artist-quick-jump"
              className="flex flex-wrap items-center justify-center gap-1.5 @md:justify-start"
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

          {/* Editorial Single-Row Action Bar (matching Album & Playlist Detail Views) */}
          <div
            data-testid="artist-hero-actions"
            className="flex flex-wrap items-center justify-center gap-2 pt-0.5 @md:justify-start"
          >
            <button
              type="button"
              onPointerDown={handlePlayPointerDown}
              onPointerUp={handlePlayPointerUpOrLeave}
              onPointerLeave={handlePlayPointerUpOrLeave}
              onPointerCancel={handlePlayPointerUpOrLeave}
              onClick={handlePlayClick}
              disabled={allArtistTracks.length === 0 && topTracks.length === 0}
              title="Click to Play · Hold to Shuffle"
              className={`inline-flex h-9 shrink-0 select-none items-center gap-1.5 rounded-lg px-4 text-xs font-semibold shadow-lg transition disabled:opacity-40 ${
                holdingPlay
                  ? "scale-95 bg-violet-500 text-white shadow-violet-500/30"
                  : "bg-violet-600 text-white shadow-violet-600/25 hover:bg-violet-500"
              }`}
            >
              {holdingPlay ? (
                <Shuffle className="h-3.5 w-3.5 animate-pulse" />
              ) : (
                <Play className="h-3.5 w-3.5 fill-current" />
              )}
              {holdingPlay ? "Shuffling…" : "Play"}
            </button>

            <button
              type="button"
              onClick={() => {
                const rawPool = allArtistTracks.length > 0 ? allArtistTracks : topTracks;
                if (rawPool.length === 0) return;
                const st = useEmifyStore.getState();
                const fullTracks = rawPool.filter(
                  (t) => !isShortInterludeTrack(t) && !isInstrumentalVariantTrack(t)
                );
                const basePool = fullTracks.length > 0 ? fullTracks : rawPool;
                const nonCurrentPool =
                  st.currentTrack && basePool.length > 1
                    ? basePool.filter((t) => t.id !== st.currentTrack?.id)
                    : basePool;
                const seedPool = nonCurrentPool.length > 0 ? nonCurrentPool : basePool;
                const seed = seedPool[Math.floor(Math.random() * seedPool.length)];
                if (!seed) return;
                st.startRadio(seed, "Blend", {
                  seedContext: {
                    kind: "artist",
                    label: artistName,
                    artistName,
                    seedTrackId: seed.id,
                  },
                  artists: st.artists,
                  fallbackTracks: allArtistTracks,
                  label: artistName,
                });
              }}
              disabled={allArtistTracks.length === 0 && topTracks.length === 0}
              aria-label="Endless Queue"
              title="Start Endless Queue"
              className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.1] hover:text-white disabled:opacity-40 @xl:px-3.5"
            >
              <Radio className="h-3.5 w-3.5 text-violet-300" />
              <span className="hidden @xl:inline">Endless Queue</span>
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
              aria-label="Time Travel"
              title="Play chronologically from earliest to latest"
              className="hidden h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.1] hover:text-white disabled:opacity-40 @lg:inline-flex @2xl:px-3.5"
            >
              <Clock className="h-3.5 w-3.5 text-violet-300" />
              <span className="hidden @2xl:inline">Time Travel</span>
            </button>

            {!IS_GAMIFY_LITE && picardPluginEnabled && (
              <button
                type="button"
                onClick={() => setQuickPicardOpen(true)}
                data-testid="artist-quick-picard-btn"
                title="Unify artist name, split multi-artist credits, or Picard-match albums"
                className="hidden h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-3.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.1] hover:text-white @3xl:inline-flex"
              >
                <Sparkles className="h-3.5 w-3.5 text-violet-300" />
                <span>Quick Picard Fix</span>
              </button>
            )}

            {/* Unified Overflow Menu (⋯): Rating, Shuffle, Queue, Time Travel, Picard Fix, Share, Don't Recommend & External Links */}
            <div ref={moreMenuRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => setMoreMenuOpen((v) => !v)}
                aria-label="More artist options"
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                title="More artist options"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/[0.04] text-zinc-200 transition hover:bg-white/[0.1] hover:text-white"
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>

              {moreMenuOpen && (
                <div
                  role="menu"
                  className="absolute right-0 top-full z-40 mt-1.5 w-60 max-w-[calc(100vw-2rem)] rounded-xl border border-white/15 bg-[#151621] p-1.5 text-left text-xs text-zinc-100 shadow-2xl shadow-black/85 sm:left-0 sm:right-auto"
                >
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
                    role="menuitem"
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
                    role="menuitem"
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
                    role="menuitem"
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
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-violet-500/15 hover:text-white disabled:opacity-40 @lg:hidden"
                  >
                    <Clock className="h-3.5 w-3.5 text-violet-300" />
                    Time Travel
                  </button>

                  {!IS_GAMIFY_LITE && picardPluginEnabled && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setQuickPicardOpen(true);
                        setMoreMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-violet-200 transition hover:bg-violet-500/15 hover:text-white @3xl:hidden"
                    >
                      <Sparkles className="h-3.5 w-3.5 text-violet-300" />
                      Quick Picard Fix
                    </button>
                  )}

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      handleShareArtist();
                      setMoreMenuOpen(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-violet-500/15 hover:text-white"
                  >
                    <Share2 className="h-3.5 w-3.5 text-zinc-400" />
                    Share Artist
                  </button>

                  <div className="my-1 border-t border-white/[0.07]" />

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      handleToggleDontRecommend();
                      setMoreMenuOpen(false);
                    }}
                    disabled={!(artist?.name || artistName)}
                    className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition disabled:opacity-40 ${
                      artistDontRecommend
                        ? "text-rose-200 hover:bg-rose-500/15 hover:text-rose-100"
                        : "text-zinc-200 hover:bg-rose-500/15 hover:text-rose-200"
                    }`}
                  >
                    <Ban className="h-3.5 w-3.5 text-rose-400" />
                    {artistDontRecommend ? "Allow Recommendations" : "Don't Recommend Artist"}
                  </button>

                  <div className="my-1 border-t border-white/[0.07]" />
                  <div className="px-2 py-1">
                    <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Open External
                    </div>
                    <ExternalMusicLinks
                      query={artistName}
                      artistName={artistName}
                      type="artist"
                    />
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Inline Horizontal Stats Strip (replaces bulky Your Stats card box) */}
          <div
            data-testid="artist-stats-strip"
            className="flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1 border-t border-white/[0.06] pt-2.5 text-xs text-zinc-400 @md:justify-start"
          >
            <span className="inline-flex items-center gap-1.5 tabular-nums text-zinc-300">
              <Headphones className="h-3.5 w-3.5 text-zinc-400" />
              {listeningStats.totalPlays.toLocaleString()} Plays
            </span>
            <span className="text-zinc-600">·</span>
            <span className="inline-flex items-center gap-1.5 tabular-nums text-zinc-300">
              <Clock className="h-3.5 w-3.5 text-zinc-400" />
              {listeningStats.timeLabel} Listened
            </span>
            <span className="text-zinc-600">·</span>
            <span className="inline-flex items-center gap-1.5 tabular-nums text-zinc-300">
              <Heart className="h-3.5 w-3.5 fill-violet-400 text-violet-400" />
              {listeningStats.lovedCount} Loved
            </span>
            {listeningStats.milestone && (
              <>
                <span className="text-zinc-600">·</span>
                <span className="inline-flex items-center gap-1 font-medium text-violet-300">
                  <Trophy className="h-3.5 w-3.5 text-violet-300" />
                  {listeningStats.milestone}
                </span>
              </>
            )}
          </div>
        </div>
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

      {/* Contextual Flow Cuts Shelf (1-row, 0..3 smart cards) */}
      <ContextualCutsShelf
        cuts={contextualCuts}
        title="Flow Cuts"
        allTracks={allTracks}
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
      {(sortedAlbums.length > 0 || (!IS_GAMIFY_LITE && structuredDiscography.appearsOn.length > 0)) && (
        <section className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-bold tracking-tight text-zinc-100">Discography</h2>
              {!IS_GAMIFY_LITE && (
                <div
                  role="tablist"
                  aria-label="Discography sections"
                  className="flex flex-wrap items-center gap-4 border-b border-white/[0.07]"
                >
                  {(
                    [
                      ["all", "All", structuredDiscography.all.length],
                      ["albums", "Albums", structuredDiscography.albums.length],
                      ["eps_singles", "EPs & Singles", structuredDiscography.epsAndSingles.length],
                      [
                        "live_soundtracks",
                        "Live & Soundtracks",
                        structuredDiscography.liveAndSoundtracks.length,
                      ],
                      ["appears_on", "Appears On", structuredDiscography.appearsOn.length],
                    ] as const
                  )
                    .filter(([key, , count]) => key === "all" || count > 0)
                    .map(([key, label, count]) => (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={discographyTab === key}
                        onClick={() => setDiscographyTab(key)}
                        className={`relative pb-2 text-xs font-semibold transition ${
                          discographyTab === key
                            ? "text-white after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full after:bg-violet-500"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        {label} <span className="tabular-nums opacity-65">({count})</span>
                      </button>
                    ))}
                </div>
              )}
            </div>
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
              albums={displayedDiscographyAlbums}
              onContextMenuAlbum={(album, x, y) => setAlbumMenu({ x, y, album })}
            />
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(136px,1fr))] gap-4 @xl:grid-cols-[repeat(auto-fill,minmax(156px,1fr))]">
              {displayedDiscographyAlbums.map((album) => (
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
                      className="absolute bottom-2 right-2 flex h-9 w-9 shrink-0 aspect-square translate-y-1.5 items-center justify-center rounded-full bg-violet-500 text-white opacity-0 shadow-lg transition group-hover:translate-y-0 group-hover:opacity-100"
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

      {/* Missing Albums (not yet in Navidrome) */}
      {featureConfig.showExtendedArtistSections && missingAlbums.length > 0 && (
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
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {missingAlbums.map((rel) => {
              return (
                <div
                  key={rel.id}
                  className="group flex min-w-0 flex-col justify-between overflow-hidden rounded-xl border border-white/[0.07] bg-white/[0.025] p-2.5 transition hover:border-violet-400/30 hover:bg-white/[0.05]"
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
                  <div className="mt-2 flex min-w-0 items-center gap-1.5 overflow-hidden">
                    {missingReleaseActions.length > 0 ? (
                      missingReleaseActions.slice(0, 1).map(({ plugin, action }) => (
                        <button
                          key={`${plugin.id}:${action.id}`}
                          type="button"
                          disabled={busyMissingId === rel.id}
                          onClick={async () => {
                            setBusyMissingId(rel.id);
                            try {
                              const query = `${artistName} ${rel.name}`.trim();
                              const res = await runDeclarativePluginAction(
                                plugin,
                                action,
                                serverConfig,
                                gciToolsetEnabled,
                                {
                                  query,
                                  "release.artist": artistName,
                                  "release.title": rel.name,
                                  "release.query": query,
                                }
                              );
                              if (res.ok) {
                                notify(`${action.label}: "${rel.name}" via ${plugin.name}`, {
                                  tone: "success",
                                });
                              } else {
                                notify(res.error ?? `${plugin.name} action failed.`, {
                                  tone: "warning",
                                });
                              }
                            } finally {
                              setBusyMissingId(null);
                            }
                          }}
                          className="inline-flex min-h-[32px] min-w-0 flex-1 items-center justify-center gap-1.5 overflow-hidden rounded-lg border border-violet-400/35 bg-violet-500/20 px-2 py-1 text-[11px] font-semibold text-violet-100 transition hover:bg-violet-500/30 disabled:opacity-50"
                        >
                          {busyMissingId === rel.id ? (
                            <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                          ) : (
                            <Plug className="h-3 w-3 shrink-0" />
                          )}
                          <span className="truncate">{action.label}</span>
                        </button>
                      ))
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleLookupMissingRelease(rel)}
                        className="inline-flex min-h-[32px] min-w-0 flex-1 items-center justify-center gap-1.5 overflow-hidden rounded-lg border border-violet-400/35 bg-violet-500/20 px-2 py-1 text-[11px] font-semibold text-violet-100 transition hover:bg-violet-500/30"
                      >
                        <ExternalLink className="h-3 w-3 shrink-0" />
                        <span className="truncate">Release Info</span>
                      </button>
                    )}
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
      {!IS_GAMIFY_LITE && picardPluginEnabled && (
        <QuickPicardModal
          open={quickPicardOpen}
          onClose={() => setQuickPicardOpen(false)}
          mode="artist"
          artist={
            artist ?? {
              id: "",
              name: artistName,
              albumCount: artistAlbums.length,
            }
          }
          tracks={allArtistTracks.length > 0 ? allArtistTracks : topTracks}
        />
      )}
    </div>
  );
}
