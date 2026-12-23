import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ExternalLink,
  Heart,
  Loader2,
  Music2,
  Play,
  Plug,
  RefreshCw,
  Search,
  ShoppingBag,
  Sparkles,
  X,
} from "lucide-react";
import {
  gamifyPluginRegistry,
  type GamifyPluginAction,
  type GamifyPluginManifest,
} from "../lib/pluginRegistry";
import { invokePluginSidecar } from "../lib/pluginSidecarClient";
import { getActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Album, Track } from "../types/music";

export const DISCOVER_LINKS_STORAGE_KEY = "gamify_discover_links_v1";
const RELEASES_CACHE_KEY = "gamify_discover_releases_cache_v7";
const RECS_CACHE_KEY = "gamify_discover_recs_cache_v5";
const DOWNLOADED_RELEASES_KEY = "gamify_discover_downloaded_v1";
const CACHE_TTL_MS = 30 * 60 * 1000;
const DEGRADED_CACHE_TTL_MS = 2 * 60 * 1000;
const DOWNLOADED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface PersistedDownloadEntry {
  status: "loading" | "queued" | "ready";
  resolvedUrl?: string;
  artist?: string;
  title?: string;
  ts?: number;
}

function readPersistedDownloads(): Record<string, PersistedDownloadEntry> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(DOWNLOADED_RELEASES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, PersistedDownloadEntry>;
    const now = Date.now();
    const out: Record<string, PersistedDownloadEntry> = {};
    for (const [k, v] of Object.entries(parsed || {})) {
      if (!v || v.status === "loading") continue;
      if (v.ts && now - v.ts > DOWNLOADED_TTL_MS) continue;
      out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writePersistedDownloads(map: Record<string, PersistedDownloadEntry>): void {
  if (typeof window === "undefined") return;
  try {
    const clean: Record<string, PersistedDownloadEntry> = {};
    for (const [k, v] of Object.entries(map)) {
      if (v.status === "queued" || v.status === "ready") {
        clean[k] = v;
      }
    }
    window.localStorage.setItem(DOWNLOADED_RELEASES_KEY, JSON.stringify(clean));
  } catch {
    // ignore quota errors
  }
}

function splitArtistTokens(artist: string | undefined): string[] {
  return (artist || "")
    .split(/\s*(?:,|&|;|\/|\bfeat\.?|\bft\.?|\bfeaturing\b|×|\bx\b)\s*/i)
    .map((a) => normalizeText(a))
    .filter((a) => a.length >= 2);
}

const VARIOUS_ARTISTS_RE =
  /^(various\s+artists?|v\.?\s*a\.?|compilation|dj\s+mix|unknown\s+artist|soundtrack)$/i;

const COLLECTOR_SPAM_TITLE_RE =
  /\b(greatest\s+hits|best\s+of|top\s+\d+|hits\s+20\d{2}|20\d{2}\s+hits|anthology|collector'?s?\s+(edition|box|series)|compilation|playlist|non-?stop\s+mix|megamix|traxxx|party\s+hits|club\s+hits|dance\s+hits|100%\s+\w+|box\s+set|complete\s+collection|the\s+very\s+best|essential\s+collection|hits,?\s+vol\.?)\b/i;

function isCompilationOrCollectorSpam(
  artist: string,
  title: string,
  secondaryTypes?: string[]
): boolean {
  const cleanArtist = (artist || "").trim();
  if (!cleanArtist || VARIOUS_ARTISTS_RE.test(cleanArtist)) return true;
  if (COLLECTOR_SPAM_TITLE_RE.test(title || "")) return true;
  if (Array.isArray(secondaryTypes) && secondaryTypes.length > 0) {
    const blocked = new Set(["compilation", "dj-mix", "mixtape/street"]);
    if (secondaryTypes.some((t) => blocked.has(String(t || "").toLowerCase()))) {
      return true;
    }
  }
  return false;
}

interface DiscoverLinksState {
  listenbrainzUser: string;
  youtubeChannelUrl: string;
  hideListenBrainz?: boolean;
  hideYoutube?: boolean;
}

export interface DetectedRelease {
  id: string;
  title: string;
  artist: string;
  releaseDate: string; // YYYY-MM-DD
  releaseType: string;
  genre?: string;
  coverUrl?: string;
  source: "listenbrainz" | "fav_artist" | "recommended";
  matchedFavoriteArtist: boolean;
  inLibrary: boolean;
  qobuzUrl: string;
  youtubeSearchUrl: string;
  listenbrainzUrl?: string;
}

const FORMATS = ["opus", "flac", "mp3", "m4a"] as const;
type DownloadFormat = (typeof FORMATS)[number];

function readDiscoverLinks(): DiscoverLinksState {
  try {
    const raw = window.localStorage.getItem(DISCOVER_LINKS_STORAGE_KEY);
    if (!raw) {
      return {
        listenbrainzUser: "",
        youtubeChannelUrl: "",
        hideListenBrainz: false,
        hideYoutube: false,
      };
    }
    const parsed = JSON.parse(raw) as Partial<DiscoverLinksState>;
    return {
      listenbrainzUser: typeof parsed.listenbrainzUser === "string" ? parsed.listenbrainzUser : "",
      youtubeChannelUrl: typeof parsed.youtubeChannelUrl === "string" ? parsed.youtubeChannelUrl : "",
      hideListenBrainz: Boolean(parsed.hideListenBrainz),
      hideYoutube: Boolean(parsed.hideYoutube),
    };
  } catch {
    return {
      listenbrainzUser: "",
      youtubeChannelUrl: "",
      hideListenBrainz: false,
      hideYoutube: false,
    };
  }
}

function saveDiscoverLinks(next: DiscoverLinksState): void {
  try {
    window.localStorage.setItem(DISCOVER_LINKS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, "")
    .replace(/\s*[-–—]\s*(single|ep|topic)\s*$/i, "")
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ")
    .trim();
}

function buildQobuzUrl(artist: string, title: string): string {
  return `https://www.qobuz.com/us-en/search?q=${encodeURIComponent(`${artist} ${title}`.trim())}`;
}

function buildYoutubeSearchUrl(artist: string, title: string): string {
  return `https://music.youtube.com/search?q=${encodeURIComponent(`${artist} ${title}`.trim())}`;
}

const NOISE_GENRE_TAGS = new Set([
  "music",
  "seen live",
  "video game as artist",
  "various",
  "various artists",
  "other",
  "unknown",
  "unknown genre",
  "all",
  "english",
  "japanese",
  "asian music",
  "hololive",
  "vtuber",
  "favorites",
  "favourite",
]);

const CANONICAL_GENRE_MAP: Record<string, string> = {
  "bandes originales de films": "Soundtrack",
  "original soundtrack": "Soundtrack",
  "film soundtrack": "Soundtrack",
  "ost": "Soundtrack",
  "soundtrack": "Soundtrack",
  "vgm": "Video Game",
  "video game music": "Video Game",
  "video game": "Video Game",
  "j-pop": "J-Pop",
  "jpop": "J-Pop",
  "j-rock": "J-Rock",
  "jrock": "J-Rock",
  "k-pop": "K-Pop",
  "kpop": "K-Pop",
  "c-pop": "C-Pop",
  "cpop": "C-Pop",
  "r&b": "R&B",
  "rnb": "R&B",
  "r&b/soul": "R&B",
  "dark r&b": "Dark R&B",
  "hip hop": "Hip-Hop",
  "hip-hop": "Hip-Hop",
  "hip-hop/rap": "Hip-Hop",
  "rap": "Hip-Hop",
  "edm": "EDM",
  "dnb": "Drum & Bass",
  "drum and bass": "Drum & Bass",
  "drum & bass": "Drum & Bass",
  "lo-fi": "Lo-Fi",
  "lofi": "Lo-Fi",
  "indie pop": "Indie Pop",
  "indie rock": "Indie Rock",
  "alt rock": "Alternative Rock",
  "alternative rock": "Alternative Rock",
  "synthpop": "Synth-Pop",
  "synth-pop": "Synth-Pop",
  "psychedelic rock": "Psychedelic Rock",
  "electronic": "Electronic",
  "alternative": "Alternative",
  "anime": "Anime",
  "pop": "Pop",
  "rock": "Rock",
  "metal": "Metal",
  "jazz": "Jazz",
  "classical": "Classical",
  "folk": "Folk",
  "indie": "Indie",
};

export function normalizeReleaseGenre(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/\s+/g, " ");
  if (!cleaned) return undefined;
  const lower = cleaned.toLowerCase();
  if (NOISE_GENRE_TAGS.has(lower)) return undefined;
  const mapped = CANONICAL_GENRE_MAP[lower];
  if (mapped) return mapped;
  return cleaned
    .split(" ")
    .map((word) => (word.length > 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word))
    .join(" ");
}

export function isUpcomingRelease(isoDate: string, nowMs = Date.now()): boolean {
  if (!isoDate) return false;
  const ts = Date.parse(isoDate);
  if (!Number.isFinite(ts)) return false;
  return ts - nowMs > 43_200_000;
}

export function sortNewReleases<T extends Pick<DetectedRelease, "releaseDate" | "matchedFavoriteArtist">>(
  items: T[],
  sortOrder: "newest" | "favorites" = "newest",
  nowMs = Date.now()
): T[] {
  return [...items].sort((a, b) => {
    const aUpcoming = isUpcomingRelease(a.releaseDate, nowMs);
    const bUpcoming = isUpcomingRelease(b.releaseDate, nowMs);
    // Keep already-released music cleanly ahead of upcoming/future pre-releases
    if (aUpcoming !== bUpcoming) return aUpcoming ? 1 : -1;
    const aTs = Date.parse(a.releaseDate) || 0;
    const bTs = Date.parse(b.releaseDate) || 0;
    if (aUpcoming && bUpcoming) {
      // Upcoming releases: soonest release date first
      if (aTs !== bTs) return aTs - bTs;
      return Number(b.matchedFavoriteArtist) - Number(a.matchedFavoriteArtist);
    }
    if (sortOrder === "favorites" && a.matchedFavoriteArtist !== b.matchedFavoriteArtist) {
      return a.matchedFavoriteArtist ? -1 : 1;
    }
    if (aTs !== bTs) return bTs - aTs;
    if (a.matchedFavoriteArtist !== b.matchedFavoriteArtist) {
      return a.matchedFavoriteArtist ? -1 : 1;
    }
    return 0;
  });
}

export function formatReleaseDateLabel(isoDate: string, nowMs = Date.now()): string {
  if (!isoDate) return "Recent";
  const ts = Date.parse(isoDate);
  if (!Number.isFinite(ts)) return isoDate;
  const diffDays = Math.round((nowMs - ts) / 86_400_000);
  if (diffDays < 0) {
    return `In ${Math.abs(diffDays)}d`;
  }
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  if (diffDays <= 14) return `${diffDays}d ago`;
  const d = new Date(ts);
  const currentYear = new Date(nowMs).getFullYear();
  if (d.getFullYear() === currentYear) {
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
  const shortYear = String(d.getFullYear()).slice(-2);
  return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })} '${shortYear}`;
}

export interface DiscoverReleasesSectionProps {
  format?: DownloadFormat;
  onFormatChange?: (fmt: DownloadFormat) => void;
  expanded?: boolean;
  onOpenMore?: () => void;
  onBack?: () => void;
  initialReleases?: DetectedRelease[];
}

export function DiscoverReleasesSection({
  expanded = false,
  onOpenMore,
  onBack,
  initialReleases,
}: DiscoverReleasesSectionProps) {
  const tracks = useEmifyStore((s) => s.tracks);
  const albums = useEmifyStore((s) => s.albums);
  const artists = useEmifyStore((s) => s.artists);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const openAlbum = useEmifyStore((s) => s.openAlbum);

  const [links, setLinks] = useState<DiscoverLinksState>(() => readDiscoverLinks());
  const [lbInput, setLbInput] = useState(links.listenbrainzUser);
  const [editingLb, setEditingLb] = useState(!links.listenbrainzUser);

  const [starredArtistNames, setStarredArtistNames] = useState<string[]>([]);
  const [releases, setReleases] = useState<DetectedRelease[]>(() => initialReleases ?? []);
  const [recommendedReleases, setRecommendedReleases] = useState<DetectedRelease[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingRecs, setLoadingRecs] = useState(false);
  const [catalogMode, setCatalogMode] = useState<"new" | "recommended">("new");
  const [filterMode, setFilterMode] = useState<"all" | "missing" | "listenbrainz" | "favorites" | "upcoming">("all");
  const [sortOrder, setSortOrder] = useState<"newest" | "favorites">("newest");
  const [genreFilter, setGenreFilter] = useState<string>("All");
  const [searchText, setSearchText] = useState("");
  const [visibleCount, setVisibleCount] = useState(32);
  const releasesCountRef = useRef(releases.length);
  releasesCountRef.current = releases.length;
  const recsCountRef = useRef(recommendedReleases.length);
  recsCountRef.current = recommendedReleases.length;
  const [downloadingIds, setDownloadingIds] = useState<
    Record<string, PersistedDownloadEntry>
  >(() => readPersistedDownloads());

  useEffect(() => {
    writePersistedDownloads(downloadingIds);
  }, [downloadingIds]);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [enrichedCovers, setEnrichedCovers] = useState<Record<string, string>>({});
  const [failedCoverUrls, setFailedCoverUrls] = useState<Record<string, true>>({});
  const coverEnrichAttemptedRef = useRef<Set<string>>(new Set());

  // 1. Collect favorited artists from Navidrome getStarred2() + starred tracks
  useEffect(() => {
    if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return;
    let cancelled = false;
    const client = getActiveSubsonicClient();
    if (!client) {
      setStarredArtistNames([]);
      return;
    }
    client
      .getStarred()
      .then((res) => {
        if (cancelled) return;
        const names = new Set<string>();
        res.artists.forEach((a) => {
          if (a.name) names.add(a.name);
        });
        res.albums.forEach((a) => {
          if (a.artist) names.add(a.artist);
        });
        res.tracks.forEach((t) => {
          if (t.artist) names.add(t.artist);
        });
        setStarredArtistNames(Array.from(names));
      })
      .catch(() => {
        if (!cancelled) setStarredArtistNames([]);
      });
    return () => {
      cancelled = true;
    };
  }, [serverConfig.navidromeUrl, serverConfig.username]);

  const favoriteArtists = useMemo(() => {
    const set = new Set<string>(starredArtistNames);
    for (const t of tracks) {
      if (t.starred && t.artist) set.add(t.artist);
    }
    if (set.size > 0) {
      return { names: Array.from(set).slice(0, 20), isFallback: false };
    }
    const top = [...artists]
      .sort((a, b) => b.albumCount - a.albumCount)
      .slice(0, 12)
      .map((a) => a.name);
    return { names: top, isFallback: true };
  }, [starredArtistNames, tracks, artists]);

  const topLibraryGenres = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of tracks) {
      if (t.genre) {
        const g = t.genre.trim();
        if (g) counts.set(g, (counts.get(g) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([g]) => g);
  }, [tracks]);

  const ownedAlbumKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const alb of albums) {
      keys.add(`${normalizeText(alb.artist)}::${normalizeText(alb.name)}`);
    }
    return keys;
  }, [albums]);

  const favNormalizedSet = useMemo(
    () => new Set(favoriteArtists.names.map((n) => normalizeText(n))),
    [favoriteArtists.names]
  );

  // Lookup map from normalized artist name -> primary genre in user's Navidrome library
  const artistGenreMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const alb of albums) {
      if (alb.artist && alb.genre) {
        const key = normalizeText(alb.artist);
        if (!map.has(key)) map.set(key, alb.genre);
      }
    }
    for (const t of tracks) {
      if (t.artist && t.genre) {
        const key = normalizeText(t.artist);
        if (!map.has(key)) map.set(key, t.genre);
      }
    }
    return map;
  }, [albums, tracks]);

  // 2. Fetch releases from ListenBrainz + Favorited Artists (iTunes catalog)
  const artistSig = useMemo(
    () => favoriteArtists.names.slice(0, 10).join("|"),
    [favoriteArtists.names]
  );
  const lastFetchedReleasesSigRef = useRef<string>("");
  const lastFetchedRecsSigRef = useRef<string>("");

  const fetchReleases = useCallback(
    async (forceRefresh = false) => {
      if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return;

      const cacheSig = `${links.listenbrainzUser.toLowerCase()}|${favoriteArtists.names.slice(0, 10).join(",")}`;
      if (!forceRefresh) {
        try {
          const cachedRaw = window.localStorage.getItem(RELEASES_CACHE_KEY);
          if (cachedRaw) {
            const parsed = JSON.parse(cachedRaw) as {
              sig: string;
              ts: number;
              degraded?: boolean;
              items: DetectedRelease[];
            };
            const ttl = parsed.degraded ? DEGRADED_CACHE_TTL_MS : CACHE_TTL_MS;
            if (
              parsed.sig === cacheSig &&
              Date.now() - parsed.ts < ttl &&
              Array.isArray(parsed.items) &&
              parsed.items.length > 0
            ) {
              setReleases(
                parsed.items.map((r) => ({
                  ...r,
                  genre: normalizeReleaseGenre(r.genre) || artistGenreMap.get(normalizeText(r.artist)),
                  inLibrary: ownedAlbumKeys.has(`${normalizeText(r.artist)}::${normalizeText(r.title)}`),
                }))
              );
              return;
            }
          }
        } catch {
          // ignore cache parse errors
        }
      }

      setLoading((prev) => prev || releasesCountRef.current === 0);
      const found: DetectedRelease[] = [];
      let lbFailed = false;

      // A) ListenBrainz Fresh Releases (if username linked)
      if (links.listenbrainzUser.trim()) {
        try {
          const lbUser = encodeURIComponent(links.listenbrainzUser.trim());
          const res = await fetch(
            `https://api.listenbrainz.org/1/user/${lbUser}/fresh_releases?days=90&future=true&sort=release_date`
          );
          if (res.ok) {
            const data = (await res.json()) as {
              payload?: {
                releases?: Array<{
                  artist_credit_name?: string;
                  release_name?: string;
                  release_date?: string;
                  release_group_primary_type?: string;
                  release_group_secondary_type?: string;
                  release_group_secondary_types?: string[];
                  release_mbid?: string;
                  release_tags?: string[];
                  caa_id?: number;
                  caa_release_mbid?: string;
                }>;
              };
            };
            // ListenBrainz returns ascending by release_date; reverse so newest releases come first
            const list = [...(data.payload?.releases ?? [])].reverse();
            for (const rel of list.slice(0, 120)) {
              const artist = (rel.artist_credit_name || "").trim();
              const title = (rel.release_name || "").trim();
              if (!artist || !title) continue;
              const secTypes = [
                ...(Array.isArray(rel.release_group_secondary_types)
                  ? rel.release_group_secondary_types
                  : []),
                ...(rel.release_group_secondary_type ? [rel.release_group_secondary_type] : []),
              ];
              if (isCompilationOrCollectorSpam(artist, title, secTypes)) continue;
              // Only use Cover Art Archive when ListenBrainz confirms a real caa_id exists;
              // guessing /front-500 without caa_id causes 404s and blank covers on boot.
              const coverUrl =
                rel.caa_id && rel.caa_release_mbid
                  ? `https://coverartarchive.org/release/${rel.caa_release_mbid}/${rel.caa_id}-500.jpg`
                  : undefined;
              const matchedFav = favNormalizedSet.has(normalizeText(artist));
              const lbGenre = (rel.release_tags ?? [])
                .map((t) => normalizeReleaseGenre(t))
                .find((g): g is string => Boolean(g));
              const genre =
                lbGenre || normalizeReleaseGenre(artistGenreMap.get(normalizeText(artist)));
              found.push({
                id: `lb-${rel.release_mbid || `${artist}-${title}`}`,
                title,
                artist,
                releaseDate: rel.release_date || "",
                releaseType: rel.release_group_primary_type || "Release",
                genre,
                coverUrl,
                source: "listenbrainz",
                matchedFavoriteArtist: matchedFav,
                inLibrary: ownedAlbumKeys.has(`${normalizeText(artist)}::${normalizeText(title)}`),
                qobuzUrl: buildQobuzUrl(artist, title),
                youtubeSearchUrl: buildYoutubeSearchUrl(artist, title),
                listenbrainzUrl: rel.release_mbid
                  ? `https://musicbrainz.org/release/${rel.release_mbid}`
                  : undefined,
              });
            }
          } else {
            lbFailed = true;
          }
        } catch {
          lbFailed = true;
          // ListenBrainz unavailable; continue with artist radar
        }
      }

      // B) Favorited Artists Release Radar via iTunes Search API (paced batches of 3 to avoid Apple 403/429 bursts)
      const artistsToScan = favoriteArtists.names.slice(0, 14);
      const cutoffTs = Date.now() - 365 * 86_400_000;
      let failedArtistCalls = 0;
      const ITUNES_BATCH_SIZE = 3;
      for (let i = 0; i < artistsToScan.length; i += ITUNES_BATCH_SIZE) {
        if (i > 0) {
          await new Promise((r) => setTimeout(r, 180));
        }
        const batch = artistsToScan.slice(i, i + ITUNES_BATCH_SIZE);
        const batchResults = await Promise.allSettled(
          batch.map(async (artistName) => {
            const res = await fetch(
              `https://itunes.apple.com/search?term=${encodeURIComponent(artistName)}&entity=album&attribute=artistTerm&limit=8`
            );
            if (!res.ok) {
              throw new Error(`iTunes HTTP ${res.status}`);
            }
            const json = (await res.json()) as {
              results?: Array<{
                collectionId?: number;
                artistName?: string;
                collectionName?: string;
                releaseDate?: string;
                artworkUrl100?: string;
                primaryGenreName?: string;
                trackCount?: number;
              }>;
            };
            const normTarget = normalizeText(artistName);
            const items: DetectedRelease[] = [];
            for (const item of json.results ?? []) {
              const aName = (item.artistName || "").trim();
              const title = (item.collectionName || "").trim();
              if (!aName || !title) continue;
              if (isCompilationOrCollectorSpam(aName, title)) continue;
              // Ensure artist actually matches the favorited artist
              const normA = normalizeText(aName);
              if (normA !== normTarget && !normA.includes(normTarget) && !normTarget.includes(normA)) {
                continue;
              }
              const iso = item.releaseDate ? item.releaseDate.slice(0, 10) : "";
              const ts = iso ? Date.parse(iso) : 0;
              if (!ts || ts < cutoffTs) continue;
              const releaseType =
                (item.trackCount ?? 0) <= 2
                  ? "Single"
                  : (item.trackCount ?? 0) <= 6
                    ? "EP"
                    : "Album";
              const genre =
                normalizeReleaseGenre(item.primaryGenreName) ||
                normalizeReleaseGenre(artistGenreMap.get(normA)) ||
                normalizeReleaseGenre(artistGenreMap.get(normTarget));
              items.push({
                id: `itunes-${item.collectionId || `${aName}-${title}`}`,
                title: title.replace(/\s*-\s*(Single|EP)$/i, "").trim(),
                artist: aName,
                releaseDate: iso,
                releaseType,
                genre,
                coverUrl: item.artworkUrl100
                  ? item.artworkUrl100.replace("100x100bb", "500x500bb")
                  : undefined,
                source: "fav_artist",
                matchedFavoriteArtist: true,
                inLibrary: ownedAlbumKeys.has(`${normalizeText(aName)}::${normalizeText(title)}`),
                qobuzUrl: buildQobuzUrl(aName, title),
                youtubeSearchUrl: buildYoutubeSearchUrl(aName, title),
              });
            }
            return items;
          })
        );

        for (const r of batchResults) {
          if (r.status === "fulfilled") {
            found.push(...r.value);
          } else {
            failedArtistCalls += 1;
          }
        }
      }

      // Deduplicate by normalized artist + title, preferring entries with coverUrl & ListenBrainz metadata
      const dedup = new Map<string, DetectedRelease>();
      for (const rel of found) {
        if (isCompilationOrCollectorSpam(rel.artist, rel.title)) continue;
        const key = `${normalizeText(rel.artist)}::${normalizeText(rel.title)}`;
        const existing = dedup.get(key);
        if (!existing) {
          dedup.set(key, rel);
        } else {
          dedup.set(key, {
            ...existing,
            coverUrl: existing.coverUrl || rel.coverUrl,
            genre: existing.genre || rel.genre,
            matchedFavoriteArtist: existing.matchedFavoriteArtist || rel.matchedFavoriteArtist,
          });
        }
      }

      const sorted = sortNewReleases(Array.from(dedup.values()), "newest");
      const degraded =
        lbFailed ||
        (artistsToScan.length > 0 && failedArtistCalls > artistsToScan.length / 2);

      // Never wipe an already-populated grid if upstream APIs rate-limit and return 0 items
      if (sorted.length > 0) {
        setReleases(sorted);
        try {
          window.localStorage.setItem(
            RELEASES_CACHE_KEY,
            JSON.stringify({ sig: cacheSig, ts: Date.now(), degraded, items: sorted })
          );
        } catch {
          // ignore quota errors
        }
      }
      setLoading(false);
    },
    [links.listenbrainzUser, favoriteArtists.names, ownedAlbumKeys, favNormalizedSet, artistGenreMap]
  );

  useEffect(() => {
    const fetchSig = `${links.listenbrainzUser.trim().toLowerCase()}|${artistSig}`;
    if (!artistSig && !links.listenbrainzUser.trim()) return;
    if (lastFetchedReleasesSigRef.current === fetchSig) return;
    lastFetchedReleasesSigRef.current = fetchSig;
    void fetchReleases(false);
  }, [artistSig, links.listenbrainzUser, fetchReleases]);

  // 3. Fetch date-independent Recommended Releases (deep catalog of favorited artists + genre discovery)
  const fetchRecommendations = useCallback(
    async (forceRefresh = false) => {
      if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return;

      const cacheSig = `${links.listenbrainzUser.toLowerCase()}|${favoriteArtists.names.slice(0, 12).join(",")}|${topLibraryGenres.join(",")}`;
      if (!forceRefresh) {
        try {
          const cachedRaw = window.localStorage.getItem(RECS_CACHE_KEY);
          if (cachedRaw) {
            const parsed = JSON.parse(cachedRaw) as {
              sig: string;
              ts: number;
              items: DetectedRelease[];
            };
            if (
              parsed.sig === cacheSig &&
              Date.now() - parsed.ts < CACHE_TTL_MS &&
              Array.isArray(parsed.items) &&
              parsed.items.length > 0
            ) {
              setRecommendedReleases(
                parsed.items.map((r) => ({
                  ...r,
                  inLibrary: ownedAlbumKeys.has(`${normalizeText(r.artist)}::${normalizeText(r.title)}`),
                }))
              );
              return;
            }
          }
        } catch {
          // ignore cache parse errors
        }
      }

      setLoadingRecs((prev) => prev || recsCountRef.current === 0);
      const found: DetectedRelease[] = [];

      // 0) ListenBrainz Weekly Exploration Recommendations (when ListenBrainz user is linked)
      if (links.listenbrainzUser.trim()) {
        try {
          const lbUser = encodeURIComponent(links.listenbrainzUser.trim());
          const listRes = await fetch(
            `https://api.listenbrainz.org/1/user/${lbUser}/playlists/recommendations?count=4`
          );
          if (listRes.ok) {
            const listJson = (await listRes.json()) as {
              playlists?: Array<{
                playlist?: {
                  identifier?: string;
                  title?: string;
                };
              }>;
            };
            const exploration =
              listJson.playlists?.find((p) =>
                p.playlist?.title?.toLowerCase().includes("exploration")
              ) ?? listJson.playlists?.[0];
            const rawId = exploration?.playlist?.identifier ?? "";
            const mbid = rawId.split("/").filter(Boolean).pop();
            if (mbid) {
              const plRes = await fetch(
                `https://api.listenbrainz.org/1/playlist/${encodeURIComponent(mbid)}`
              );
              if (plRes.ok) {
                const plJson = (await plRes.json()) as {
                  playlist?: {
                    track?: Array<{
                      title?: string;
                      creator?: string;
                      album?: string;
                      extension?: {
                        "https://musicbrainz.org/doc/jspf#track"?: {
                          additional_metadata?: {
                            caa_id?: number;
                            caa_release_mbid?: string;
                          };
                        };
                      };
                    }>;
                  };
                };
                for (const tr of (plJson.playlist?.track ?? []).slice(0, 40)) {
                  const aName = (tr.creator || "").trim();
                  const title = (tr.title || tr.album || "").trim();
                  if (!aName || !title) continue;
                  const meta =
                    tr.extension?.["https://musicbrainz.org/doc/jspf#track"]?.additional_metadata;
                  const coverUrl =
                    meta?.caa_id && meta?.caa_release_mbid
                      ? `https://coverartarchive.org/release/${meta.caa_release_mbid}/${meta.caa_id}-500.jpg`
                      : undefined;
                  found.push({
                    id: `lb-rec-${normalizeText(aName)}-${normalizeText(title)}`,
                    title,
                    artist: aName,
                    releaseDate: "",
                    releaseType: tr.album && tr.album !== tr.title ? "Track" : "Release",
                    genre: artistGenreMap.get(normalizeText(aName)),
                    coverUrl,
                    source: "listenbrainz",
                    matchedFavoriteArtist: favNormalizedSet.has(normalizeText(aName)),
                    inLibrary: ownedAlbumKeys.has(`${normalizeText(aName)}::${normalizeText(title)}`),
                    qobuzUrl: buildQobuzUrl(aName, title),
                    youtubeSearchUrl: buildYoutubeSearchUrl(aName, title),
                  });
                }
              }
            }
          }
        } catch {
          // ListenBrainz recommendations unavailable; continue with iTunes catalog
        }
      }

      // A) Deep-catalog albums from favorited artists (ANY release year!)
      const favJobs = favoriteArtists.names.slice(0, 12).map(async (artistName) => {
        const res = await fetch(
          `https://itunes.apple.com/search?term=${encodeURIComponent(artistName)}&entity=album&attribute=artistTerm&limit=12`
        );
        if (!res.ok) return [] as DetectedRelease[];
        const json = (await res.json()) as {
          results?: Array<{
            collectionId?: number;
            artistName?: string;
            collectionName?: string;
            releaseDate?: string;
            artworkUrl100?: string;
            primaryGenreName?: string;
            trackCount?: number;
          }>;
        };
        const normTarget = normalizeText(artistName);
        const items: DetectedRelease[] = [];
        for (const item of json.results ?? []) {
          const aName = (item.artistName || "").trim();
          const title = (item.collectionName || "").trim();
          if (!aName || !title) continue;
          const normA = normalizeText(aName);
          if (normA !== normTarget && !normA.includes(normTarget) && !normTarget.includes(normA)) {
            continue;
          }
          const iso = item.releaseDate ? item.releaseDate.slice(0, 10) : "";
          const releaseType =
            (item.trackCount ?? 0) <= 2
              ? "Single"
              : (item.trackCount ?? 0) <= 6
                ? "EP"
                : "Album";
          const genre =
            item.primaryGenreName?.trim() || artistGenreMap.get(normA) || artistGenreMap.get(normTarget);
          items.push({
            id: `rec-fav-${item.collectionId || `${aName}-${title}`}`,
            title: title.replace(/\s*-\s*(Single|EP)$/i, "").trim(),
            artist: aName,
            releaseDate: iso,
            releaseType,
            genre,
            coverUrl: item.artworkUrl100
              ? item.artworkUrl100.replace("100x100bb", "500x500bb")
              : undefined,
            source: "recommended",
            matchedFavoriteArtist: true,
            inLibrary: ownedAlbumKeys.has(`${normalizeText(aName)}::${normalizeText(title)}`),
            qobuzUrl: buildQobuzUrl(aName, title),
            youtubeSearchUrl: buildYoutubeSearchUrl(aName, title),
          });
        }
        return items;
      });

      // B) Genre-based discovery (discovers other artists in user's top genres across any era)
      const genreJobs = topLibraryGenres.slice(0, 4).map(async (genreName) => {
        const res = await fetch(
          `https://itunes.apple.com/search?term=${encodeURIComponent(genreName)}&entity=album&limit=12`
        );
        if (!res.ok) return [] as DetectedRelease[];
        const json = (await res.json()) as {
          results?: Array<{
            collectionId?: number;
            artistName?: string;
            collectionName?: string;
            releaseDate?: string;
            artworkUrl100?: string;
            primaryGenreName?: string;
            trackCount?: number;
          }>;
        };
        const items: DetectedRelease[] = [];
        for (const item of json.results ?? []) {
          const aName = (item.artistName || "").trim();
          const title = (item.collectionName || "").trim();
          if (!aName || !title) continue;
          const iso = item.releaseDate ? item.releaseDate.slice(0, 10) : "";
          const releaseType =
            (item.trackCount ?? 0) <= 2
              ? "Single"
              : (item.trackCount ?? 0) <= 6
                ? "EP"
                : "Album";
          items.push({
            id: `rec-genre-${item.collectionId || `${aName}-${title}`}`,
            title: title.replace(/\s*-\s*(Single|EP)$/i, "").trim(),
            artist: aName,
            releaseDate: iso,
            releaseType,
            genre: item.primaryGenreName?.trim() || genreName,
            coverUrl: item.artworkUrl100
              ? item.artworkUrl100.replace("100x100bb", "500x500bb")
              : undefined,
            source: "recommended",
            matchedFavoriteArtist: favNormalizedSet.has(normalizeText(aName)),
            inLibrary: ownedAlbumKeys.has(`${normalizeText(aName)}::${normalizeText(title)}`),
            qobuzUrl: buildQobuzUrl(aName, title),
            youtubeSearchUrl: buildYoutubeSearchUrl(aName, title),
          });
        }
        return items;
      });

      const settled = await Promise.allSettled([...favJobs, ...genreJobs]);
      for (const r of settled) {
        if (r.status === "fulfilled") found.push(...r.value);
      }

      const dedup = new Map<string, DetectedRelease>();
      for (const rel of found) {
        if (isCompilationOrCollectorSpam(rel.artist, rel.title)) continue;
        const key = `${normalizeText(rel.artist)}::${normalizeText(rel.title)}`;
        if (!dedup.has(key)) {
          dedup.set(key, { ...rel, genre: normalizeReleaseGenre(rel.genre) });
        }
      }

      // Prioritize releases NOT yet in library, then full albums before singles, mixing eras
      const sorted = Array.from(dedup.values()).sort((a, b) => {
        if (a.inLibrary !== b.inLibrary) return a.inLibrary ? 1 : -1;
        if (a.matchedFavoriteArtist !== b.matchedFavoriteArtist) {
          return a.matchedFavoriteArtist ? -1 : 1;
        }
        const typeRank = (t: string) => (t === "Album" ? 0 : t === "EP" ? 1 : 2);
        return typeRank(a.releaseType) - typeRank(b.releaseType);
      });

      if (sorted.length > 0) {
        setRecommendedReleases(sorted);
        try {
          window.localStorage.setItem(
            RECS_CACHE_KEY,
            JSON.stringify({ sig: cacheSig, ts: Date.now(), items: sorted })
          );
        } catch {
          // ignore quota errors
        }
      }
      setLoadingRecs(false);
    },
    [links.listenbrainzUser, favoriteArtists.names, topLibraryGenres, ownedAlbumKeys, favNormalizedSet, artistGenreMap]
  );

  useEffect(() => {
    if (!expanded || catalogMode !== "recommended") return;
    const recSig = `${links.listenbrainzUser.trim().toLowerCase()}|${artistSig}`;
    if (recommendedReleases.length > 0 && lastFetchedRecsSigRef.current === recSig) return;
    lastFetchedRecsSigRef.current = recSig;
    void fetchRecommendations(false);
  }, [expanded, catalogMode, artistSig, links.listenbrainzUser, recommendedReleases.length, fetchRecommendations]);

  const handleSaveListenBrainz = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = lbInput.trim().replace(/^@/, "");
    const next = { ...links, listenbrainzUser: cleaned };
    setLinks(next);
    saveDiscoverLinks(next);
    setEditingLb(false);
    notify(
      cleaned
        ? `Linked ListenBrainz account @${cleaned}`
        : "Unlinked ListenBrainz account",
      { tone: "success" }
    );
    void fetchReleases(true);
  };

  // Match a release against existing library albums AND tracks by exact artist::title
  // AND by normalized title + overlapping collaboration artist tokens
  const libraryLookup = useMemo(() => {
    const tracksByKey = new Map<string, Track[]>();
    const tracksByTitle = new Map<string, Track[]>();
    const albumByKey = new Map<string, Album>();
    const albumsByTitle = new Map<string, Album[]>();

    for (const alb of albums) {
      const aNorm = normalizeText(alb.artist);
      const tNorm = normalizeText(alb.name);
      const key = `${aNorm}::${tNorm}`;
      const existingAlb = albumByKey.get(key);
      if (!existingAlb || (!existingAlb.coverArtUrl && alb.coverArtUrl)) {
        albumByKey.set(key, alb);
      }
      if (tNorm) {
        const list = albumsByTitle.get(tNorm) ?? [];
        list.push(alb);
        albumsByTitle.set(tNorm, list);
      }
    }

    for (const t of tracks) {
      const aNorm = normalizeText(t.artist);
      const tNorm = normalizeText(t.title);
      const albNorm = normalizeText(t.album);
      if (aNorm && tNorm) {
        const k1 = `${aNorm}::${tNorm}`;
        const list1 = tracksByKey.get(k1) ?? [];
        list1.push(t);
        tracksByKey.set(k1, list1);
      }
      if (aNorm && albNorm) {
        const k2 = `${aNorm}::${albNorm}`;
        const list2 = tracksByKey.get(k2) ?? [];
        list2.push(t);
        tracksByKey.set(k2, list2);
      }
      if (tNorm) {
        const byT = tracksByTitle.get(tNorm) ?? [];
        byT.push(t);
        tracksByTitle.set(tNorm, byT);
      }
      if (albNorm && albNorm !== tNorm) {
        const byAlb = tracksByTitle.get(albNorm) ?? [];
        byAlb.push(t);
        tracksByTitle.set(albNorm, byAlb);
      }
    }

    return { tracksByKey, tracksByTitle, albumByKey, albumsByTitle };
  }, [albums, tracks]);

  const gciToolsetEnabled = useEmifyStore((s) => s.gciToolsetEnabled);
  const pluginSnapshot = useSyncExternalStore(
    (cb) => gamifyPluginRegistry.subscribe(cb),
    () => gamifyPluginRegistry.getSnapshotVersion()
  );
  const discoverCardActions = useMemo(
    () => gamifyPluginRegistry.getEnabledActionsForSlot("discover-release-card"),
    [pluginSnapshot]
  );

  const handleOpenReleaseInfo = (rel: DetectedRelease) => {
    const mbSearch = `https://musicbrainz.org/search?query=${encodeURIComponent(`${rel.artist} ${rel.title}`)}&type=release`;
    window.open(mbSearch, "_blank", "noopener,noreferrer");
    notify(`Opened release info for "${rel.title}"`, { tone: "default" });
  };

  const handleRunPluginCardAction = async (
    rel: DetectedRelease,
    plugin: GamifyPluginManifest,
    action: GamifyPluginAction
  ) => {
    setDownloadingIds((prev) => ({
      ...prev,
      [rel.id]: { status: "loading", artist: rel.artist, title: rel.title },
    }));
    try {
      const query = `${rel.artist} ${rel.title}`.trim();
      let resolved: Record<string, unknown> = {};
      if (action.resolvePath) {
        const param = action.resolveQueryParam || "q";
        const sep = action.resolvePath.includes("?") ? "&" : "?";
        const res = await invokePluginSidecar<Record<string, unknown>>(
          plugin.id,
          serverConfig,
          gciToolsetEnabled,
          `${action.resolvePath}${sep}${encodeURIComponent(param)}=${encodeURIComponent(query)}`,
          "GET"
        );
        if (!res.ok || !res.data || typeof res.data !== "object") {
          throw new Error(res.error ?? `Could not resolve "${rel.title}" via ${plugin.name}.`);
        }
        resolved = res.data;
      }
      const payload: Record<string, unknown> = {};
      const ctx: Record<string, string> = {
        "release.artist": rel.artist,
        "release.title": rel.title,
        "release.query": query,
      };
      for (const [k, v] of Object.entries(resolved)) {
        if (v !== undefined && v !== null) ctx[`resolved.${k}`] = String(v);
      }
      if (action.payloadTemplate) {
        for (const [k, tpl] of Object.entries(action.payloadTemplate)) {
          payload[k] = tpl.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_m, key) => ctx[key] ?? "");
        }
      } else {
        Object.assign(payload, { artist: rel.artist, title: rel.title, query, ...resolved });
      }
      const invokeRes = await invokePluginSidecar(
        plugin.id,
        serverConfig,
        gciToolsetEnabled,
        action.path,
        action.method,
        payload
      );
      if (!invokeRes.ok) {
        throw new Error(invokeRes.error ?? `${plugin.name} action failed.`);
      }
      setDownloadingIds((prev) => ({
        ...prev,
        [rel.id]: {
          status: "queued",
          resolvedUrl: typeof resolved.url === "string" ? resolved.url : undefined,
          artist: rel.artist,
          title: rel.title,
        },
      }));
      notify(`${action.label}: "${rel.title}" via ${plugin.name}`, { tone: "success" });
    } catch (err) {
      setDownloadingIds((prev) => {
        const next = { ...prev };
        delete next[rel.id];
        return next;
      });
      notify(err instanceof Error ? err.message : `${plugin.name} action failed.`, {
        tone: "warning",
      });
    }
  };

  const handlePlayDownloaded = async (
    rel: DetectedRelease & { matchedTracks?: Track[] }
  ) => {
    setPlayingId(rel.id);
    try {
      if (rel.matchedTracks && rel.matchedTracks.length > 0) {
        playTrack(rel.matchedTracks[0], rel.matchedTracks);
        return;
      }
      const key = `${normalizeText(rel.artist)}::${normalizeText(rel.title)}`;
      const localMatches = libraryLookup.tracksByKey.get(key) ?? [];
      if (localMatches.length > 0) {
        playTrack(localMatches[0], localMatches);
        return;
      }

      const client = getActiveSubsonicClient();
      if (client) {
        const res = await client.search(`${rel.artist} ${rel.title}`, {
          songCount: 10,
          albumCount: 2,
          artistCount: 0,
        });
        if (res.tracks.length > 0) {
          playTrack(res.tracks[0], res.tracks);
          return;
        }
        const byTitle = await client.search(rel.title, {
          songCount: 8,
          albumCount: 0,
          artistCount: 0,
        });
        if (byTitle.tracks.length > 0) {
          playTrack(byTitle.tracks[0], byTitle.tracks);
          return;
        }
      }

      notify(`"${rel.title}" is still scanning into Navidrome — try Play again in a moment`, {
        tone: "default",
      });
    } catch {
      notify(`Could not locate "${rel.title}" in Navidrome yet`, { tone: "warning" });
    } finally {
      setPlayingId(null);
    }
  };

  const activeDataset = expanded && catalogMode === "recommended" ? recommendedReleases : releases;
  const activeLoading = expanded && catalogMode === "recommended" ? loadingRecs : loading;

  // Enrich each release with live library match (album, tracks, and local Navidrome coverArtUrl)
  // so in-library releases immediately resolve crisp local artwork as soon as albums/tracks hydrate.
  const annotatedDataset = useMemo(() => {
    const items = activeDataset.flatMap((r) => {
      // Filter out Various Artists compilations, playlist spam, and collector albums
      if (isCompilationOrCollectorSpam(r.artist, r.title)) return [];

      const normTitle = normalizeText(r.title);
      const key = `${normalizeText(r.artist)}::${normTitle}`;
      const relTokens = splitArtistTokens(r.artist);
      const overlapsRelArtist = (candArtist: string | undefined): boolean => {
        if (relTokens.length === 0) return false;
        const candTokens = splitArtistTokens(candArtist);
        if (candTokens.length === 0) return false;
        return relTokens.some((tok) =>
          candTokens.some(
            (cTok) =>
              tok === cTok ||
              (tok.length >= 4 && cTok.length >= 4 && (cTok.includes(tok) || tok.includes(cTok)))
          )
        );
      };

      let matchedTracks = libraryLookup.tracksByKey.get(key) ?? [];
      if (matchedTracks.length === 0 && normTitle) {
        const byTitle = libraryLookup.tracksByTitle.get(normTitle) ?? [];
        matchedTracks = byTitle.filter(
          (t) => overlapsRelArtist(t.artist) || overlapsRelArtist(t.albumArtist)
        );
      }

      let matchedAlbum = libraryLookup.albumByKey.get(key);
      if (!matchedAlbum && normTitle) {
        const albCandidates = libraryLookup.albumsByTitle.get(normTitle) ?? [];
        matchedAlbum =
          albCandidates.find((a) => overlapsRelArtist(a.artist) && Boolean(a.coverArtUrl)) ??
          albCandidates.find((a) => overlapsRelArtist(a.artist));
      }

      const inLibrary = Boolean(matchedAlbum) || matchedTracks.length > 0;
      const localCoverUrl =
        matchedAlbum?.coverArtUrl ||
        matchedTracks.find((t) => Boolean(t.coverArtUrl))?.coverArtUrl ||
        undefined;

      return [
        {
          ...r,
          genre: normalizeReleaseGenre(r.genre) || normalizeReleaseGenre(artistGenreMap.get(normalizeText(r.artist))),
          inLibrary,
          localCoverUrl,
          matchedAlbum,
          matchedTracks,
        },
      ];
    });
    return expanded && catalogMode === "recommended"
      ? items
      : sortNewReleases(items, sortOrder);
  }, [activeDataset, libraryLookup, artistGenreMap, expanded, catalogMode, sortOrder]);

  const cleanNewReleasesCount = useMemo(
    () => releases.filter((r) => !isCompilationOrCollectorSpam(r.artist, r.title)).length,
    [releases]
  );

  const upcomingCount = useMemo(
    () => annotatedDataset.filter((r) => isUpcomingRelease(r.releaseDate)).length,
    [annotatedDataset]
  );

  const availableGenres = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const r of annotatedDataset) {
      if (r.genre) {
        const key = r.genre.trim().toLowerCase();
        const prev = counts.get(key);
        if (prev) {
          prev.count += 1;
        } else {
          counts.set(key, { label: r.genre.trim(), count: 1 });
        }
      }
    }
    return Array.from(counts.values())
      .sort((a, b) => b.count - a.count)
      .map((v) => ({ name: v.label, key: v.label.toLowerCase(), count: v.count }));
  }, [annotatedDataset]);

  const visibleReleases = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return annotatedDataset.filter((r) => {
      if (filterMode === "missing" && r.inLibrary) return false;
      if (filterMode === "listenbrainz" && r.source !== "listenbrainz") return false;
      if (filterMode === "favorites" && !r.matchedFavoriteArtist) return false;
      if (filterMode === "upcoming" && !isUpcomingRelease(r.releaseDate)) return false;
      if (genreFilter !== "All" && (r.genre?.trim().toLowerCase() ?? "") !== genreFilter.toLowerCase()) {
        return false;
      }
      if (
        q &&
        !r.title.toLowerCase().includes(q) &&
        !r.artist.toLowerCase().includes(q) &&
        !(r.genre && r.genre.toLowerCase().includes(q))
      ) {
        return false;
      }
      return true;
    });
  }, [annotatedDataset, filterMode, genreFilter, searchText]);

  const renderedReleases = useMemo(
    () => visibleReleases.slice(0, expanded ? visibleCount : 16),
    [visibleReleases, expanded, visibleCount]
  );

  // Automatically enrich missing or failed external covers on initial mount via iTunes Search API
  // so ListenBrainz/external releases never stay blank without requiring a tab switch.
  useEffect(() => {
    const isJsdom = typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
    if (isJsdom && !initialReleases) return;
    if (typeof fetch !== "function") return;
    if (activeLoading) return;

    const missing = renderedReleases.filter((rel) => {
      if (coverEnrichAttemptedRef.current.has(rel.id)) return false;
      const candidates = [
        rel.localCoverUrl,
        enrichedCovers[rel.id],
        rel.coverUrl,
      ].filter((u): u is string => Boolean(u && !failedCoverUrls[u]));
      return candidates.length === 0;
    });

    if (missing.length === 0) return;

    let cancelled = false;
    const queue = missing.slice(0, 16);
    queue.forEach((rel) => coverEnrichAttemptedRef.current.add(rel.id));

    const lookupCover = async (rel: { artist: string; title: string }): Promise<string | undefined> => {
      const term = encodeURIComponent(`${rel.artist} ${rel.title}`.trim());
      for (const entity of ["album", "song"] as const) {
        try {
          const res = await fetch(
            `https://itunes.apple.com/search?term=${term}&entity=${entity}&limit=3`
          );
          if (!res.ok) continue;
          const json = (await res.json()) as {
            results?: Array<{
              artistName?: string;
              collectionName?: string;
              trackName?: string;
              artworkUrl100?: string;
            }>;
          };
          const normTitle = normalizeText(rel.title);
          const normArtist = normalizeText(rel.artist);
          const items = json.results ?? [];
          const best =
            items.find((it) => {
              const a = normalizeText(it.artistName || "");
              const t = normalizeText(it.collectionName || it.trackName || "");
              return (
                Boolean(it.artworkUrl100) &&
                (t === normTitle || t.includes(normTitle) || normTitle.includes(t)) &&
                (a === normArtist || a.includes(normArtist) || normArtist.includes(a))
              );
            }) ?? items.find((it) => Boolean(it.artworkUrl100));
          if (best?.artworkUrl100) {
            return best.artworkUrl100.replace("100x100bb", "500x500bb");
          }
        } catch {
          // try next entity or leave fallback placeholder
        }
      }
      return undefined;
    };

    const run = async () => {
      const BATCH_SIZE = 4;
      for (let i = 0; i < queue.length && !cancelled; i += BATCH_SIZE) {
        const batch = queue.slice(i, i + BATCH_SIZE);
        const results = await Promise.all(
          batch.map(async (rel) => ({ id: rel.id, url: await lookupCover(rel) }))
        );
        if (cancelled) return;
        const updates: Record<string, string> = {};
        for (const r of results) {
          if (r.url) updates[r.id] = r.url;
        }
        if (Object.keys(updates).length > 0) {
          setEnrichedCovers((prev) => ({ ...prev, ...updates }));
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [renderedReleases, failedCoverUrls, enrichedCovers, initialReleases, activeLoading]);

  const toggleHidePanel = (panel: "lb" | "yt", hidden: boolean) => {
    const next: DiscoverLinksState =
      panel === "lb"
        ? { ...links, hideListenBrainz: hidden }
        : { ...links, hideYoutube: hidden };
    setLinks(next);
    saveDiscoverLinks(next);
  };

  const showLbBar = !links.hideListenBrainz;

  return (
    <div className="min-w-0 space-y-4">
      {/* Compact Single-Row Dismissible Link Bar */}
      {showLbBar && (
        <div className="flex flex-wrap items-center gap-2">
          {/* Compact ListenBrainz Bar */}
          {showLbBar && (
            <div className="flex min-w-0 flex-1 basis-[280px] flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-white/[0.03] px-3 py-1.5 backdrop-blur-md">
              <div className="flex min-w-0 items-center gap-2">
                <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-300">
                  <Music2 className="h-3.5 w-3.5" />
                </div>
                <span className="text-xs font-semibold text-white">ListenBrainz</span>
                {links.listenbrainzUser && !editingLb && (
                  <a
                    href={`https://listenbrainz.org/user/${encodeURIComponent(links.listenbrainzUser)}`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-300 hover:bg-emerald-500/25"
                  >
                    <CheckCircle2 className="h-2.5 w-2.5" />@{links.listenbrainzUser}
                    <ExternalLink className="h-2.5 w-2.5 opacity-75" />
                  </a>
                )}
              </div>

              <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5">
                {editingLb || !links.listenbrainzUser ? (
                  <form onSubmit={handleSaveListenBrainz} className="flex min-w-0 flex-1 items-center justify-end gap-1.5">
                    <input
                      type="text"
                      value={lbInput}
                      onChange={(e) => setLbInput(e.target.value)}
                      placeholder="Username…"
                      aria-label="ListenBrainz username"
                      className="h-7 w-full min-w-[100px] max-w-[180px] rounded-full border border-white/10 bg-black/25 px-2.5 text-[11px] text-white placeholder-zinc-500 outline-none focus:border-violet-400/60"
                    />
                    <button
                      type="submit"
                      className="h-7 shrink-0 rounded-full bg-white px-3 text-[11px] font-semibold text-black hover:bg-zinc-200"
                    >
                      {links.listenbrainzUser ? "Save" : "Link"}
                    </button>
                    {links.listenbrainzUser && (
                      <button
                        type="button"
                        onClick={() => setEditingLb(false)}
                        className="h-7 shrink-0 rounded-full px-2 text-[11px] text-zinc-400 hover:text-white"
                      >
                        Cancel
                      </button>
                    )}
                  </form>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setLbInput(links.listenbrainzUser);
                      setEditingLb(true);
                    }}
                    className="h-6 rounded-full border border-white/10 bg-white/[0.04] px-2.5 text-[10px] font-medium text-zinc-300 hover:bg-white/[0.1] hover:text-white"
                  >
                    Edit
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => toggleHidePanel("lb", true)}
                  aria-label="Dismiss ListenBrainz bar"
                  title="Hide ListenBrainz bar"
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-zinc-500 transition hover:bg-white/10 hover:text-zinc-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* New Releases / Expanded More Releases & Recommended */}
      <section className="space-y-3">
        <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
          <div className="flex flex-wrap items-center gap-2">
            {expanded && onBack && (
              <button
                type="button"
                onClick={onBack}
                className="inline-flex h-7 items-center gap-1 rounded-full border border-white/10 bg-white/[0.05] px-2.5 text-[11px] font-medium text-zinc-200 transition hover:bg-white/[0.12] hover:text-white"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                Back
              </button>
            )}
            <Sparkles className="h-4 w-4 text-violet-400" />
            <h2 className="text-base font-bold text-white">
              {expanded
                ? catalogMode === "recommended"
                  ? "Recommended Releases"
                  : "More Releases"
                : "New Releases"}
            </h2>
            <span className="inline-flex items-center gap-1 rounded-full bg-white/[0.06] px-2.5 py-0.5 text-[11px] text-zinc-300">
              <Heart className="h-3 w-3 fill-violet-400 text-violet-400" />
              {favoriteArtists.isFallback
                ? `Top ${favoriteArtists.names.length} Library Artists`
                : `${favoriteArtists.names.length} Favorited Artists`}
            </span>
            {!showLbBar && (
              <button
                type="button"
                onClick={() => toggleHidePanel("lb", false)}
                className="rounded-full border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 text-[10px] text-zinc-400 transition hover:bg-white/[0.08] hover:text-amber-200"
                title="Show ListenBrainz link bar"
              >
                + ListenBrainz
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {expanded && (
              <>
                <div className="flex items-center rounded-full border border-white/[0.08] bg-white/[0.04] p-0.5 text-[11px] font-medium">
                  <button
                    type="button"
                    onClick={() => {
                      setCatalogMode("new");
                      setGenreFilter("All");
                      setVisibleCount(32);
                    }}
                    className={`rounded-full px-2.5 py-0.5 transition ${
                      catalogMode === "new"
                        ? "bg-violet-500 text-white font-semibold"
                        : "text-zinc-400 hover:text-zinc-100"
                    }`}
                  >
                    New Releases ({cleanNewReleasesCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCatalogMode("recommended");
                      setGenreFilter("All");
                      setVisibleCount(32);
                    }}
                    className={`rounded-full px-2.5 py-0.5 transition ${
                      catalogMode === "recommended"
                        ? "bg-violet-500 text-white font-semibold"
                        : "text-zinc-400 hover:text-zinc-100"
                    }`}
                  >
                    Recommended (Any Era)
                  </button>
                </div>

                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-zinc-500" />
                  <input
                    type="search"
                    value={searchText}
                    onChange={(e) => setSearchText(e.target.value)}
                    placeholder="Filter releases…"
                    aria-label="Filter releases"
                    className="h-7 w-36 rounded-full border border-white/[0.08] bg-white/[0.04] pl-7 pr-2.5 text-[11px] text-white placeholder-zinc-500 outline-none focus:border-violet-400/55 sm:w-44"
                  />
                </div>
              </>
            )}

            {(
              [
                ["all", "All"],
                ["missing", "Not in Library"],
                ["favorites", "Fav Artists"],
                ...(upcomingCount > 0 ? ([["upcoming", `Upcoming (${upcomingCount})`]] as const) : []),
                ...(links.listenbrainzUser ? ([["listenbrainz", "ListenBrainz"]] as const) : []),
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setFilterMode(id)}
                className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                  filterMode === id
                    ? "bg-white text-black font-semibold"
                    : "border border-white/[0.07] bg-white/[0.04] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100"
                }`}
              >
                {label}
              </button>
            ))}

            {expanded && catalogMode === "new" && (
              <button
                type="button"
                onClick={() => setSortOrder((s) => (s === "newest" ? "favorites" : "newest"))}
                title="Toggle sort order between chronological Newest and Favorited Artists First"
                className="rounded-full border border-white/[0.09] bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-zinc-300 transition hover:bg-white/[0.1] hover:text-white"
              >
                Sort: {sortOrder === "newest" ? "Newest" : "Fav First"}
              </button>
            )}

            {!expanded && onOpenMore && (
              <button
                type="button"
                onClick={onOpenMore}
                className="inline-flex h-7 items-center gap-1 rounded-full border border-violet-400/35 bg-violet-500/15 px-3 text-[11px] font-semibold text-violet-200 transition hover:bg-violet-500/25 hover:text-white"
              >
                More &amp; Recommended
                <ArrowRight className="h-3 w-3" />
              </button>
            )}

            <button
              type="button"
              onClick={() =>
                expanded && catalogMode === "recommended"
                  ? void fetchRecommendations(true)
                  : void fetchReleases(true)
              }
              disabled={activeLoading}
              title="Refresh releases"
              className="flex h-7 w-7 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.04] text-zinc-400 hover:bg-white/[0.1] hover:text-white disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${activeLoading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {/* Slim Genre Filter Strip (case-insensitively deduplicated) */}
        {availableGenres.length > 0 && (
          <div
            data-allow-horizontal-scroll="true"
            className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
          >
            <button
              type="button"
              onClick={() => setGenreFilter("All")}
              className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                genreFilter === "All"
                  ? "bg-violet-500/25 text-violet-100 ring-1 ring-violet-400/45"
                  : "border border-white/[0.07] bg-white/[0.03] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200"
              }`}
            >
              All Genres
            </button>
            {availableGenres.map((g) => (
              <button
                key={g.key}
                type="button"
                onClick={() => setGenreFilter((cur) => (cur.toLowerCase() === g.key ? "All" : g.name))}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                  genreFilter.toLowerCase() === g.key
                    ? "bg-violet-500/25 text-violet-100 ring-1 ring-violet-400/45"
                    : "border border-white/[0.07] bg-white/[0.03] text-zinc-300 hover:bg-white/[0.08] hover:text-white"
                }`}
              >
                <span>{g.name}</span>
                <span className="text-[10px] text-zinc-500">{g.count}</span>
              </button>
            ))}
          </div>
        )}

        {activeLoading && activeDataset.length === 0 ? (
          <div className="glass-panel flex items-center justify-center gap-2 rounded-2xl p-8 text-xs text-zinc-400">
            <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
            {expanded && catalogMode === "recommended"
              ? "Building timeless recommendations from your favorited artists & genres…"
              : "Scanning ListenBrainz & favorited artists for new releases…"}
          </div>
        ) : visibleReleases.length === 0 ? (
          <div className="glass-panel rounded-2xl p-7 text-center">
            <p className="text-xs font-medium text-zinc-300">
              No releases found for this filter yet.
            </p>
            <p className="mt-1 text-[11px] text-zinc-500">
              Try switching filters, clearing search, or refreshing above.
            </p>
          </div>
        ) : (
          <>
            {/* Intrinsic Responsive Square Album Grid — adapts to actual center pane width */}
            <div className="grid grid-cols-[repeat(auto-fill,minmax(168px,1fr))] gap-3.5 py-1">
              {renderedReleases.map((rel) => {
                const dlInfo = downloadingIds[rel.id];
                const dlStatus = dlInfo?.status;
                const isDownloadedHere = dlStatus === "queued" || dlStatus === "ready";
                const isPlayingThis = playingId === rel.id;
                const dateBadge =
                  expanded && catalogMode === "recommended"
                    ? rel.releaseDate
                      ? rel.releaseDate.slice(0, 4)
                      : "Classic"
                    : formatReleaseDateLabel(rel.releaseDate);

                const coverCandidates = [
                  rel.localCoverUrl,
                  enrichedCovers[rel.id],
                  rel.coverUrl,
                ].filter((u): u is string => Boolean(u && !failedCoverUrls[u]));
                const resolvedCoverUrl = coverCandidates[0];

                return (
                  <div
                    key={rel.id}
                    className="group relative z-0 flex min-w-0 flex-col text-left transition-transform duration-200 ease-out hover:z-20 hover:-translate-y-0.5 hover:scale-[1.03]"
                  >
                    {/* Square Album Cover with Hover Glow & Overlaid Metadata */}
                    <div
                      className={`relative mb-1.5 aspect-square w-full ${rel.matchedAlbum ? "cursor-pointer" : ""}`}
                      onClick={
                        rel.matchedAlbum
                          ? () => void openAlbum(rel.matchedAlbum!)
                          : undefined
                      }
                    >
                      {resolvedCoverUrl && (
                        <img
                          src={resolvedCoverUrl}
                          alt=""
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-1 -z-10 h-full w-full scale-95 rounded-xl object-cover opacity-0 blur-xl transition duration-300 group-hover:scale-110 group-hover:opacity-55"
                        />
                      )}
                      <div className="relative h-full w-full overflow-hidden rounded-lg bg-white/[0.04] shadow-md ring-1 ring-white/[0.08] transition group-hover:shadow-2xl group-hover:ring-violet-400/45">
                        {resolvedCoverUrl ? (
                          <img
                            key={resolvedCoverUrl}
                            src={resolvedCoverUrl}
                            alt={rel.title}
                            loading="lazy"
                            onError={() => {
                              setFailedCoverUrls((prev) =>
                                prev[resolvedCoverUrl]
                                  ? prev
                                  : { ...prev, [resolvedCoverUrl]: true }
                              );
                            }}
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <div
                            data-testid={`release-cover-fallback-${rel.id}`}
                            className="flex h-full w-full items-center justify-center bg-gradient-to-br from-violet-950/60 via-[#151624] to-[#0a0b12] text-zinc-500"
                          >
                            <Music2 className="h-6 w-6" />
                          </div>
                        )}

                        {/* Top Overlay Badges: Type/Date + In Library / Downloaded Badge */}
                        <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-1 bg-gradient-to-b from-black/75 via-black/30 to-transparent p-1.5">
                          <span className="truncate rounded-full bg-black/55 px-1.5 py-0.5 text-[8px] font-semibold uppercase tracking-wide text-zinc-100 backdrop-blur-md">
                            {rel.releaseType} · {dateBadge}
                          </span>
                          {rel.inLibrary ? (
                            <span
                              title="In your library"
                              className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-emerald-500/90 px-1.5 py-0.5 text-[8px] font-bold uppercase tracking-wide text-black shadow"
                            >
                              <Check className="h-2.5 w-2.5 stroke-[3]" />
                              In Library
                            </span>
                          ) : isDownloadedHere ? (
                            <span
                              title="In your library"
                              className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-emerald-500/90 px-1.5 py-0.5 text-[8px] font-bold uppercase tracking-wide text-black shadow"
                            >
                              <Check className="h-2.5 w-2.5 stroke-[3]" />
                              Ready
                            </span>
                          ) : null}
                        </div>

                        {/* Bottom Info Scrim inside Cover */}
                        <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/95 via-black/70 to-transparent px-2 pb-2 pt-7">
                          <h3
                            className="line-clamp-2 text-[11px] font-bold leading-tight text-white drop-shadow-sm"
                            title={rel.title}
                          >
                            {rel.title}
                          </h3>
                          <p className="mt-0.5 truncate text-[10px] font-medium text-zinc-200/90" title={rel.artist}>
                            {rel.artist}
                          </p>
                          <div className="mt-1 flex flex-wrap items-center gap-1 text-[8px]">
                            {rel.genre && (
                              <span className="max-w-[92px] truncate rounded bg-white/15 px-1.5 py-0.5 font-medium text-zinc-100 backdrop-blur-sm">
                                {rel.genre}
                              </span>
                            )}
                            {rel.source === "listenbrainz" && (
                              <span className="rounded bg-amber-500/25 px-1 py-0.5 font-semibold text-amber-200">
                                LB
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Action Chips Directly Underneath the Cover */}
                    <div className="flex min-w-0 items-center gap-1 overflow-hidden">
                      {rel.inLibrary ? (
                        <>
                          <button
                            type="button"
                            disabled={isPlayingThis}
                            onClick={() => void handlePlayDownloaded(rel)}
                            title={`Play "${rel.title}" from your library`}
                            className="inline-flex h-6 min-w-0 flex-1 items-center justify-center gap-1 rounded-full bg-emerald-500 px-2.5 text-[9px] font-semibold text-black shadow-sm transition hover:bg-emerald-400 disabled:opacity-60"
                          >
                            {isPlayingThis ? (
                              <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin" />
                            ) : (
                              <Play className="h-2.5 w-2.5 shrink-0 fill-current" />
                            )}
                            <span className="truncate">Play</span>
                          </button>
                          {rel.matchedAlbum && (
                            <button
                              type="button"
                              onClick={() => void openAlbum(rel.matchedAlbum!)}
                              title={`Open "${rel.matchedAlbum.name}" in Library`}
                              className="inline-flex h-6 shrink-0 items-center justify-center gap-1 rounded-full border border-white/[0.1] bg-white/[0.05] px-2 text-[9px] font-medium text-zinc-200 transition hover:border-emerald-400/45 hover:bg-emerald-500/15 hover:text-white"
                            >
                              <span>Album</span>
                            </button>
                          )}
                        </>
                      ) : isDownloadedHere ? (
                        <>
                          <button
                            type="button"
                            disabled={isPlayingThis}
                            onClick={() => void handlePlayDownloaded(rel)}
                            title={`Play "${rel.title}"`}
                            className="inline-flex h-6 flex-1 items-center justify-center gap-1 rounded-full bg-emerald-500 px-2 text-[9px] font-semibold text-black shadow-sm transition hover:bg-emerald-400 disabled:opacity-60"
                          >
                            {isPlayingThis ? (
                              <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin" />
                            ) : (
                              <Play className="h-2.5 w-2.5 shrink-0 fill-current" />
                            )}
                            <span className="truncate">
                              {dlStatus === "ready" ? "Play" : "Play (Queued)"}
                            </span>
                          </button>
                          <a
                            href={rel.qobuzUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-white/[0.09] bg-white/[0.04] text-sky-300 transition hover:border-sky-400/45 hover:bg-sky-500/15"
                            title={`Buy "${rel.title}" on Qobuz`}
                          >
                            <ShoppingBag className="h-2.5 w-2.5" />
                          </a>
                        </>
                      ) : (
                        <>
                          <a
                            href={rel.qobuzUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex h-6 min-w-0 flex-1 items-center justify-center gap-1 rounded-full border border-white/[0.09] bg-white/[0.04] px-1.5 text-[9px] font-medium text-zinc-200 transition hover:border-sky-400/45 hover:bg-sky-500/15 hover:text-white"
                            title={`Buy "${rel.title}" on Qobuz`}
                          >
                            <ShoppingBag className="h-2.5 w-2.5 shrink-0 text-sky-300" />
                            <span className="truncate">Qobuz</span>
                          </a>

                          {discoverCardActions.length > 0 ? (
                            discoverCardActions.slice(0, 1).map(({ plugin, action }) => (
                              <button
                                key={`${plugin.id}:${action.id}`}
                                type="button"
                                disabled={dlStatus === "loading"}
                                onClick={() => void handleRunPluginCardAction(rel, plugin, action)}
                                title={`${action.label} "${rel.title}" via ${plugin.name}`}
                                className="inline-flex h-6 min-w-0 flex-1 items-center justify-center gap-1 rounded-full bg-violet-500/90 px-1.5 text-[9px] font-semibold text-white transition hover:bg-violet-400 disabled:opacity-50"
                              >
                                {dlStatus === "loading" ? (
                                  <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin" />
                                ) : (
                                  <Plug className="h-2.5 w-2.5 shrink-0" />
                                )}
                                <span className="truncate">{action.label}</span>
                              </button>
                            ))
                          ) : (
                            <button
                              type="button"
                              onClick={() => handleOpenReleaseInfo(rel)}
                              title={`View release info for "${rel.title}" on MusicBrainz`}
                              className="inline-flex h-6 min-w-0 flex-1 items-center justify-center gap-1 rounded-full bg-violet-500/90 px-1.5 text-[9px] font-semibold text-white transition hover:bg-violet-400"
                            >
                              <ExternalLink className="h-2.5 w-2.5 shrink-0" />
                              <span className="truncate">Info</span>
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Footer CTA: Browse More & Recommended (compact) or Load More (expanded) */}
            {!expanded && onOpenMore && visibleReleases.length > 0 && (
              <div className="flex justify-center pt-1">
                <button
                  type="button"
                  onClick={onOpenMore}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-4 text-xs font-medium text-zinc-200 transition hover:border-violet-400/40 hover:bg-violet-500/15 hover:text-white"
                >
                  Browse all {cleanNewReleasesCount}+ releases &amp; timeless recommendations
                  <ArrowRight className="h-3.5 w-3.5 text-violet-300" />
                </button>
              </div>
            )}

            {expanded && visibleReleases.length > visibleCount && (
              <div className="flex justify-center pt-2">
                <button
                  type="button"
                  onClick={() => setVisibleCount((c) => c + 32)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.05] px-5 text-xs font-semibold text-zinc-200 transition hover:border-violet-400/40 hover:bg-violet-500/15 hover:text-white"
                >
                  Load More ({visibleReleases.length - visibleCount} remaining)
                </button>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
