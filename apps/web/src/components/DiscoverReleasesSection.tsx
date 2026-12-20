import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  CloudDownload,
  ExternalLink,
  Heart,
  Link2,
  Loader2,
  Music2,
  Play,
  RefreshCw,
  Search,
  ShoppingBag,
  Sparkles,
  Tag,
  X,
  Youtube,
} from "lucide-react";
import { writeTrackTagsRemote } from "../lib/libraryTools";
import { getActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { MoodFilter, Track } from "../types/music";

export const DISCOVER_LINKS_STORAGE_KEY = "gamify_discover_links_v1";
const RELEASES_CACHE_KEY = "gamify_discover_releases_cache_v4";
const RECS_CACHE_KEY = "gamify_discover_recs_cache_v2";
const TAG_OVERRIDES_STORAGE_KEY = "gamify_tag_overrides_v1";
const CACHE_TTL_MS = 30 * 60 * 1000;

type TrackMood = Exclude<MoodFilter, "All">;

function inferMoodFromGenre(genre?: string): TrackMood | undefined {
  if (!genre) return undefined;
  const g = genre.toLowerCase();
  if (/ambient|chill|lo-?fi|acoustic|classical|folk|ballad|sleep|new age/.test(g)) return "Relax";
  if (/soundtrack|vgm|video game|instrumental|orchestral|score|post-rock|study/.test(g)) return "Focus";
  if (/jazz|downtempo|synthwave|r&b|soul|vaporwave|trip-hop|lounge|blues/.test(g)) return "Late Night";
  if (/metal|punk|hardcore|drum.*bass|dnb|techno|dubstep|phonk|workout/.test(g)) return "Workout";
  if (/pop|rock|electronic|dance|electro|j-?pop|anime|vocaloid|indie|hip-?hop|rap|house/.test(g)) return "Energize";
  return undefined;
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
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ")
    .trim();
}

function buildQobuzUrl(artist: string, title: string): string {
  return `https://www.qobuz.com/us-en/search?q=${encodeURIComponent(`${artist} ${title}`.trim())}`;
}

function buildYoutubeSearchUrl(artist: string, title: string): string {
  return `https://music.youtube.com/search?q=${encodeURIComponent(`${artist} ${title}`.trim())}`;
}

function formatReleaseDateLabel(isoDate: string): string {
  if (!isoDate) return "Recent";
  const ts = Date.parse(isoDate);
  if (!Number.isFinite(ts)) return isoDate;
  const diffDays = Math.round((Date.now() - ts) / 86_400_000);
  if (diffDays < 0) {
    return `In ${Math.abs(diffDays)}d`;
  }
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  if (diffDays <= 14) return `${diffDays}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

async function waitForNavidromeScanAndResync(
  resyncLibrary: (opts?: { fullScan?: boolean; triggerServerScan?: boolean }) => Promise<void>,
  maxWaitMs = 12_000,
  onStage?: (stage: "scanning" | "done") => void
): Promise<void> {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  onStage?.("scanning");
  const deadline = Date.now() + maxWaitMs;
  await sleep(Math.min(600, maxWaitMs));
  const client = getActiveSubsonicClient();
  if (client) {
    while (true) {
      try {
        const status = await client.getScanStatus();
        if (!status.scanning) break;
      } catch {
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(800, remaining));
    }
  }
  await resyncLibrary({ triggerServerScan: false });
  onStage?.("done");
}

export interface DiscoverReleasesSectionProps {
  format?: DownloadFormat;
  onFormatChange?: (fmt: DownloadFormat) => void;
  expanded?: boolean;
  onOpenMore?: () => void;
  onBack?: () => void;
}

export function DiscoverReleasesSection({
  format: externalFormat,
  onFormatChange,
  expanded = false,
  onOpenMore,
  onBack,
}: DiscoverReleasesSectionProps) {
  const tracks = useEmifyStore((s) => s.tracks);
  const albums = useEmifyStore((s) => s.albums);
  const artists = useEmifyStore((s) => s.artists);
  const ingestJobs = useEmifyStore((s) => s.ingestJobs);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const queueYoutubeIngest = useEmifyStore((s) => s.queueYoutubeIngest);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const resyncLibrary = useEmifyStore((s) => s.resyncLibrary);

  const [links, setLinks] = useState<DiscoverLinksState>(() => readDiscoverLinks());
  const [lbInput, setLbInput] = useState(links.listenbrainzUser);
  const [editingLb, setEditingLb] = useState(!links.listenbrainzUser);
  const [ytInput, setYtInput] = useState(links.youtubeChannelUrl);
  const [editingYt, setEditingYt] = useState(false);

  const [internalFormat, setInternalFormat] = useState<DownloadFormat>("opus");
  const downloadFormat = externalFormat ?? internalFormat;
  const setDownloadFormat = (fmt: DownloadFormat) => {
    setInternalFormat(fmt);
    onFormatChange?.(fmt);
  };

  const [starredArtistNames, setStarredArtistNames] = useState<string[]>([]);
  const [releases, setReleases] = useState<DetectedRelease[]>([]);
  const [recommendedReleases, setRecommendedReleases] = useState<DetectedRelease[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingRecs, setLoadingRecs] = useState(false);
  const [catalogMode, setCatalogMode] = useState<"new" | "recommended">("new");
  const [filterMode, setFilterMode] = useState<"all" | "missing" | "listenbrainz" | "favorites">("all");
  const [genreFilter, setGenreFilter] = useState<string>("All");
  const [searchText, setSearchText] = useState("");
  const [visibleCount, setVisibleCount] = useState(32);
  const [downloadingIds, setDownloadingIds] = useState<
    Record<string, { status: "loading" | "queued" | "ready"; resolvedUrl?: string }>
  >({});
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [updatedReleaseIds, setUpdatedReleaseIds] = useState<Record<string, boolean>>({});
  const [updatingReleaseIds, setUpdatingReleaseIds] = useState<Record<string, boolean>>({});
  const [tagSyncStatus, setTagSyncStatus] = useState<{
    releaseTitle: string;
    stage: "writing" | "scanning" | "done";
  } | null>(null);
  const [tagErrors, setTagErrors] = useState<string[]>([]);
  const [syncingYoutubeLink, setSyncingYoutubeLink] = useState(false);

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
              items: DetectedRelease[];
            };
            if (parsed.sig === cacheSig && Date.now() - parsed.ts < CACHE_TTL_MS && Array.isArray(parsed.items)) {
              setReleases(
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

      setLoading(true);
      const found: DetectedRelease[] = [];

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
              const coverUrl =
                rel.caa_id && rel.caa_release_mbid
                  ? `https://coverartarchive.org/release/${rel.caa_release_mbid}/${rel.caa_id}-500.jpg`
                  : rel.release_mbid
                    ? `https://coverartarchive.org/release/${rel.release_mbid}/front-500`
                    : undefined;
              const matchedFav = favNormalizedSet.has(normalizeText(artist));
              const rawTag = rel.release_tags?.[0]?.trim();
              const genre =
                (rawTag ? rawTag.charAt(0).toUpperCase() + rawTag.slice(1) : undefined) ||
                artistGenreMap.get(normalizeText(artist));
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
          }
        } catch {
          // ListenBrainz unavailable; continue with artist radar
        }
      }

      // B) Favorited Artists Release Radar via iTunes Search API (top 14 favorited artists)
      const artistsToScan = favoriteArtists.names.slice(0, 14);
      const cutoffTs = Date.now() - 365 * 86_400_000;
      const artistResults = await Promise.allSettled(
        artistsToScan.map(async (artistName) => {
          const res = await fetch(
            `https://itunes.apple.com/search?term=${encodeURIComponent(artistName)}&entity=album&attribute=artistTerm&limit=8`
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
              item.primaryGenreName?.trim() || artistGenreMap.get(normA) || artistGenreMap.get(normTarget);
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

      for (const r of artistResults) {
        if (r.status === "fulfilled") {
          found.push(...r.value);
        }
      }

      // Deduplicate by normalized artist + title, preferring entries with coverUrl & ListenBrainz metadata
      const dedup = new Map<string, DetectedRelease>();
      for (const rel of found) {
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

      const sorted = Array.from(dedup.values()).sort((a, b) => {
        // Favorited artists newest first
        if (a.matchedFavoriteArtist !== b.matchedFavoriteArtist) {
          return a.matchedFavoriteArtist ? -1 : 1;
        }
        return (Date.parse(b.releaseDate) || 0) - (Date.parse(a.releaseDate) || 0);
      });

      setReleases(sorted);
      try {
        window.localStorage.setItem(
          RELEASES_CACHE_KEY,
          JSON.stringify({ sig: cacheSig, ts: Date.now(), items: sorted })
        );
      } catch {
        // ignore quota errors
      }
      setLoading(false);
    },
    [links.listenbrainzUser, favoriteArtists.names, ownedAlbumKeys, favNormalizedSet, artistGenreMap]
  );

  useEffect(() => {
    if (favoriteArtists.names.length > 0 || links.listenbrainzUser.trim()) {
      void fetchReleases(false);
    }
  }, [favoriteArtists.names.length, links.listenbrainzUser, fetchReleases]);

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
            if (parsed.sig === cacheSig && Date.now() - parsed.ts < CACHE_TTL_MS && Array.isArray(parsed.items)) {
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

      setLoadingRecs(true);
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
                      : meta?.caa_release_mbid
                        ? `https://coverartarchive.org/release/${meta.caa_release_mbid}/front-500`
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
        const key = `${normalizeText(rel.artist)}::${normalizeText(rel.title)}`;
        if (!dedup.has(key)) dedup.set(key, rel);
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

      setRecommendedReleases(sorted);
      try {
        window.localStorage.setItem(
          RECS_CACHE_KEY,
          JSON.stringify({ sig: cacheSig, ts: Date.now(), items: sorted })
        );
      } catch {
        // ignore quota errors
      }
      setLoadingRecs(false);
    },
    [links.listenbrainzUser, favoriteArtists.names, topLibraryGenres, ownedAlbumKeys, favNormalizedSet, artistGenreMap]
  );

  useEffect(() => {
    if (expanded && catalogMode === "recommended" && recommendedReleases.length === 0) {
      void fetchRecommendations(false);
    }
  }, [expanded, catalogMode, recommendedReleases.length, fetchRecommendations]);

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

  const handleSaveYoutubeLink = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = ytInput.trim();
    const next = { ...links, youtubeChannelUrl: cleaned };
    setLinks(next);
    saveDiscoverLinks(next);
    setEditingYt(false);
    notify(cleaned ? "Saved YouTube / YT Music link" : "Cleared YouTube link", {
      tone: "success",
    });
  };

  const handleSyncSavedYoutube = async () => {
    if (!links.youtubeChannelUrl) return;
    setSyncingYoutubeLink(true);
    try {
      await queueYoutubeIngest(links.youtubeChannelUrl, true, downloadFormat);
      notify("Queued linked YouTube playlist/channel in Yubal Ingest", { tone: "success" });
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to queue YouTube sync", {
        tone: "warning",
      });
    } finally {
      setSyncingYoutubeLink(false);
    }
  };

  // Match a release against existing library albums AND tracks by normalized artist + title/album
  const libraryLookup = useMemo(() => {
    const tracksByKey = new Map<string, Track[]>();
    const albumGenreByKey = new Map<string, string | undefined>();
    const albumIdsByKey = new Map<string, string[]>();

    for (const alb of albums) {
      const key = `${normalizeText(alb.artist)}::${normalizeText(alb.name)}`;
      if (!albumGenreByKey.has(key)) albumGenreByKey.set(key, alb.genre);
      const ids = albumIdsByKey.get(key) ?? [];
      ids.push(alb.id);
      albumIdsByKey.set(key, ids);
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
    }

    return { tracksByKey, albumGenreByKey, albumIdsByKey };
  }, [albums, tracks]);

  // Promote queued Yubal downloads to "ready" (Play button) when the ingest job completes
  useEffect(() => {
    const queuedEntries = Object.entries(downloadingIds).filter(
      ([, v]) => v.status === "queued" && v.resolvedUrl
    );
    if (queuedEntries.length === 0) return;
    let changed = false;
    const next = { ...downloadingIds };
    for (const [relId, info] of queuedEntries) {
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
    if (changed) setDownloadingIds(next);
  }, [ingestJobs, downloadingIds]);

  const handleDirectYubalDownload = async (rel: DetectedRelease) => {
    const mbSearch = `https://musicbrainz.org/search?query=${encodeURIComponent(`${rel.artist} ${rel.title}`)}&type=release`;
    window.open(mbSearch, "_blank", "noopener,noreferrer");
    notify(`Opened release info for "${rel.title}"`, { tone: "default" });
  };

  const handlePlayDownloaded = async (rel: DetectedRelease) => {
    setPlayingId(rel.id);
    try {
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

  const handleUpdateTags = async (rel: DetectedRelease) => {
    const key = `${normalizeText(rel.artist)}::${normalizeText(rel.title)}`;
    const targetGenre = rel.genre?.trim();
    const targetMood = inferMoodFromGenre(targetGenre);
    if (!targetGenre && !targetMood) {
      notify(`No genre or mood metadata available to write for "${rel.title}"`, { tone: "warning" });
      return;
    }

    setUpdatingReleaseIds((prev) => ({ ...prev, [rel.id]: true }));
    try {
      let matchedTracks = [...(libraryLookup.tracksByKey.get(key) ?? [])];
      const matchedAlbumIds = new Set(libraryLookup.albumIdsByKey.get(key) ?? []);

      // If matched tracks are missing server paths (or only the album was indexed in memory),
      // fetch full track details from Subsonic so we can write tags directly to the audio files on disk.
      const client = getActiveSubsonicClient();
      if (client && matchedTracks.filter((t) => Boolean(t.path)).length === 0) {
        const fetched: Track[] = [];
        for (const albId of matchedAlbumIds) {
          try {
            const detail = await client.getAlbum(albId);
            if (detail?.tracks?.length) fetched.push(...detail.tracks);
          } catch {
            // fallback to search below
          }
        }
        if (fetched.length === 0) {
          try {
            const res = await client.search(`${rel.artist} ${rel.title}`, {
              songCount: 15,
              albumCount: 0,
              artistCount: 0,
            });
            const normTitle = normalizeText(rel.title);
            const normPrimaryArtist = normalizeText(rel.artist.split(/[&,]|feat\.|ft\./i)[0] || rel.artist);
            for (const tr of res.tracks) {
              const titleMatches =
                normalizeText(tr.title) === normTitle || normalizeText(tr.album) === normTitle;
              const artistMatches =
                !normPrimaryArtist ||
                normalizeText(tr.artist).includes(normPrimaryArtist) ||
                normPrimaryArtist.includes(normalizeText(tr.artist));
              if (titleMatches && artistMatches) fetched.push(tr);
            }
          } catch {
            // ignore search failure
          }
        }
        if (fetched.length > 0) {
          matchedTracks = fetched;
        }
      }

      const matchedTrackIds = new Set(matchedTracks.map((t) => t.id));
      const uniquePaths = Array.from(
        new Set(matchedTracks.map((t) => t.path).filter((p): p is string => Boolean(p && p.trim())))
      );
      const parsedYear = rel.releaseDate?.slice(0, 4);
      const numericYear =
        parsedYear && /^\d{4}$/.test(parsedYear) ? Number.parseInt(parsedYear, 10) : undefined;

      const label = [targetGenre, targetMood].filter(Boolean).join(" · ");

      if (companionConnected && uniquePaths.length > 0) {
        setTagErrors([]);
        setTagSyncStatus({ releaseTitle: rel.title, stage: "writing" });
        const result = await writeTrackTagsRemote(
          serverConfig,
          uniquePaths.map((path) => ({
            path,
            genre: targetGenre,
            mood: targetMood,
            year: numericYear,
          }))
        );
        if (result.errors.length > 0) {
          setTagErrors(result.errors);
        }
        if (result.updated === 0) {
          setTagSyncStatus(null);
          const reason = result.errors[0] || "Companion could not write tags to the server files";
          notify(`Tag update failed for "${rel.title}": ${reason}`, { tone: "warning" });
          return;
        }
        useEmifyStore.setState((s) => ({
          tracks: s.tracks.map((t) =>
            matchedTrackIds.has(t.id) || (t.path && uniquePaths.includes(t.path))
              ? {
                  ...t,
                  genre: targetGenre || t.genre,
                  mood: targetMood || t.mood,
                  year: numericYear ?? t.year,
                }
              : t
          ),
          albums: s.albums.map((alb) =>
            matchedAlbumIds.has(alb.id)
              ? { ...alb, genre: targetGenre || alb.genre, year: numericYear ?? alb.year }
              : alb
          ),
        }));
        setUpdatedReleaseIds((prev) => ({ ...prev, [rel.id]: true }));
        notify(
          `Wrote ${label} to ${result.updated} track file${result.updated === 1 ? "" : "s"} & scanning Navidrome`,
          { tone: "success" }
        );
        await waitForNavidromeScanAndResync(resyncLibrary, 12_000, (st) =>
          setTagSyncStatus({ releaseTitle: rel.title, stage: st })
        );
        return;
      }

      // Fallback when Companion is disconnected or tracks have no disk path:
      useEmifyStore.setState((s) => ({
        tracks: s.tracks.map((t) =>
          matchedTrackIds.has(t.id)
            ? { ...t, genre: targetGenre || t.genre, mood: targetMood || t.mood }
            : t
        ),
        albums: s.albums.map((alb) =>
          matchedAlbumIds.has(alb.id) ? { ...alb, genre: targetGenre || alb.genre } : alb
        ),
      }));
      try {
        const raw = window.localStorage.getItem(TAG_OVERRIDES_STORAGE_KEY);
        const map: Record<string, { genre?: string; mood?: string }> = raw ? JSON.parse(raw) : {};
        map[key] = { genre: targetGenre, mood: targetMood };
        window.localStorage.setItem(TAG_OVERRIDES_STORAGE_KEY, JSON.stringify(map));
      } catch {
        // ignore storage errors
      }
      setUpdatedReleaseIds((prev) => ({ ...prev, [rel.id]: true }));
      notify(
        companionConnected
          ? `Could not resolve file path for "${rel.title}" — updated UI only (use Tag Studio to write to disk)`
          : `Gamify Connect offline — applied ${label} in UI only (connect Companion to write to disk)`,
        { tone: "warning" }
      );
    } catch (err) {
      notify(
        err instanceof Error ? err.message : `Failed to update tags for "${rel.title}"`,
        { tone: "warning" }
      );
    } finally {
      setUpdatingReleaseIds((prev) => {
        const next = { ...prev };
        delete next[rel.id];
        return next;
      });
    }
  };

  const activeDataset = expanded && catalogMode === "recommended" ? recommendedReleases : releases;
  const activeLoading = expanded && catalogMode === "recommended" ? loadingRecs : loading;

  // Enrich each release with live library match + genre/mood accuracy check:
  // - If already in library AND genre/mood match -> automatically removed from the view!
  // - If already in library AND genre/mood missing or mismatched -> kept with an "Update" button!
  // - If downloaded from this page -> kept with a "Play" button!
  const annotatedDataset = useMemo(() => {
    return activeDataset.flatMap((r) => {
      if (updatedReleaseIds[r.id]) return [];

      const key = `${normalizeText(r.artist)}::${normalizeText(r.title)}`;
      const matchedTracks = libraryLookup.tracksByKey.get(key) ?? [];
      const hasAlbum = libraryLookup.albumGenreByKey.has(key);
      const inLibrary = hasAlbum || matchedTracks.length > 0;
      const dlInfo = downloadingIds[r.id];
      const downloadedOnPage = Boolean(dlInfo);

      if (inLibrary && !downloadedOnPage) {
        const expectedGenre = r.genre?.trim();
        const expectedMood = inferMoodFromGenre(expectedGenre);
        const existingGenre = (
          libraryLookup.albumGenreByKey.get(key) ||
          matchedTracks.find((t) => t.genre)?.genre ||
          ""
        ).trim();
        const existingMood = matchedTracks.find((t) => t.mood)?.mood;

        const genreMissingOrWrong = Boolean(
          expectedGenre &&
            (!existingGenre || existingGenre.toLowerCase() !== expectedGenre.toLowerCase())
        );
        const moodMissingOrWrong = Boolean(
          matchedTracks.length > 0 && expectedMood && existingMood !== expectedMood
        );

        if (!genreMissingOrWrong && !moodMissingOrWrong) {
          // Already in library with correct genre & mood -> remove from view
          return [];
        }

        return [
          {
            ...r,
            inLibrary: true,
            needsTagUpdate: true,
            expectedMood,
          },
        ];
      }

      return [
        {
          ...r,
          inLibrary,
          needsTagUpdate: false,
          expectedMood: inferMoodFromGenre(r.genre),
        },
      ];
    });
  }, [activeDataset, libraryLookup, downloadingIds, updatedReleaseIds]);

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

  const toggleHidePanel = (panel: "lb" | "yt", hidden: boolean) => {
    const next: DiscoverLinksState =
      panel === "lb"
        ? { ...links, hideListenBrainz: hidden }
        : { ...links, hideYoutube: hidden };
    setLinks(next);
    saveDiscoverLinks(next);
  };

  const showLbBar = !links.hideListenBrainz;
  const showYtBar = !links.hideYoutube;

  return (
    <div className="min-w-0 space-y-4">
      {/* Compact Single-Row Dismissible Link Bars */}
      {(showLbBar || showYtBar) && (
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

          {/* Compact YouTube / Yubal Bar */}
          {showYtBar && (
            <div className="flex min-w-0 flex-1 basis-[280px] flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-white/[0.03] px-3 py-1.5 backdrop-blur-md">
              <div className="flex min-w-0 items-center gap-2">
                <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300">
                  <Youtube className="h-3.5 w-3.5" />
                </div>
                <span className="text-xs font-semibold text-white">YouTube</span>
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[9px] font-semibold ${
                    companionConnected
                      ? "bg-emerald-500/15 text-emerald-300"
                      : "bg-amber-500/15 text-amber-300"
                  }`}
                >
                  {companionConnected ? "Yubal" : "Offline"}
                </span>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-1.5">
                {editingYt ? (
                  <form onSubmit={handleSaveYoutubeLink} className="flex items-center gap-1.5">
                    <input
                      type="url"
                      value={ytInput}
                      onChange={(e) => setYtInput(e.target.value)}
                      placeholder="YT playlist URL…"
                      aria-label="YouTube Music playlist or channel URL"
                      className="h-7 w-40 rounded-full border border-white/10 bg-black/25 px-2.5 text-[11px] text-white placeholder-zinc-500 outline-none focus:border-violet-400/60"
                    />
                    <button
                      type="submit"
                      className="h-7 shrink-0 rounded-full bg-white px-2.5 text-[11px] font-semibold text-black hover:bg-zinc-200"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingYt(false)}
                      className="h-7 shrink-0 rounded-full px-1.5 text-[11px] text-zinc-400 hover:text-white"
                    >
                      Cancel
                    </button>
                  </form>
                ) : (
                  <>
                    <div className="flex items-center rounded-full border border-white/[0.07] bg-black/20 p-0.5">
                      {FORMATS.map((fmt) => (
                        <button
                          key={fmt}
                          type="button"
                          onClick={() => setDownloadFormat(fmt)}
                          className={`rounded-full px-1.5 py-0.5 font-mono text-[9px] uppercase transition ${
                            downloadFormat === fmt
                              ? "bg-violet-500/35 text-violet-100"
                              : "text-zinc-400 hover:text-zinc-200"
                          }`}
                        >
                          {fmt}
                        </button>
                      ))}
                    </div>
                    {links.youtubeChannelUrl && (
                      <button
                        type="button"
                        disabled={syncingYoutubeLink}
                        onClick={() => void handleSyncSavedYoutube()}
                        className="inline-flex h-6 items-center gap-1 rounded-full bg-violet-500 px-2 text-[10px] font-semibold text-white hover:bg-violet-400 disabled:opacity-50"
                      >
                        {syncingYoutubeLink ? (
                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        ) : (
                          <CloudDownload className="h-2.5 w-2.5" />
                        )}
                        Sync
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setYtInput(links.youtubeChannelUrl);
                        setEditingYt(true);
                      }}
                      className="inline-flex h-6 items-center gap-1 rounded-full border border-white/10 bg-white/[0.04] px-2 text-[10px] font-medium text-zinc-300 hover:bg-white/[0.1] hover:text-white"
                    >
                      <Link2 className="h-2.5 w-2.5" />
                      {links.youtubeChannelUrl ? "Edit" : "Link"}
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => toggleHidePanel("yt", true)}
                  aria-label="Dismiss YouTube bar"
                  title="Hide YouTube bar"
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
        {tagSyncStatus && (
          <div
            role="status"
            aria-live="polite"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-violet-500/30 bg-violet-500/10 px-3 py-2 text-[11px]"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              {tagSyncStatus.stage === "done" ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-300" />
              )}
              <span className="font-medium text-zinc-200">{tagSyncStatus.releaseTitle}:</span>
              <span className={tagSyncStatus.stage === "writing" ? "font-semibold text-white" : "text-emerald-300"}>
                Writing tags
              </span>
              <span className="text-zinc-500">&rarr;</span>
              <span
                className={
                  tagSyncStatus.stage === "scanning"
                    ? "font-semibold text-white"
                    : tagSyncStatus.stage === "done"
                      ? "text-emerald-300"
                      : "text-zinc-400"
                }
              >
                Scanning Navidrome
              </span>
              <span className="text-zinc-500">&rarr;</span>
              <span className={tagSyncStatus.stage === "done" ? "font-semibold text-emerald-300" : "text-zinc-400"}>
                Done
              </span>
            </div>
            {tagSyncStatus.stage === "done" && (
              <button
                type="button"
                onClick={() => setTagSyncStatus(null)}
                aria-label="Dismiss tag sync status"
                className="text-zinc-400 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}

        {tagErrors.length > 0 && (
          <div
            role="alert"
            className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-100"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-semibold text-amber-200">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {tagErrors.length} file tag error{tagErrors.length === 1 ? "" : "s"}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setTagErrors([])}
                aria-label="Dismiss tag errors"
                className="text-amber-200/70 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <ul className="mt-1 max-h-24 list-disc space-y-0.5 overflow-y-auto pl-5 text-[11px] text-amber-100/90">
              {tagErrors.map((err, i) => (
                <li key={`${i}-${err}`} className="break-all">
                  {err}
                </li>
              ))}
            </ul>
          </div>
        )}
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
            {!showYtBar && (
              <button
                type="button"
                onClick={() => toggleHidePanel("yt", false)}
                className="rounded-full border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 text-[10px] text-zinc-400 transition hover:bg-white/[0.08] hover:text-rose-200"
                title="Show YouTube link bar"
              >
                + YouTube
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
                    New Releases ({releases.length})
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
              {visibleReleases.slice(0, expanded ? visibleCount : 16).map((rel) => {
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

                return (
                  <div
                    key={rel.id}
                    className="group relative z-0 flex min-w-0 flex-col text-left transition-transform duration-200 ease-out hover:z-20 hover:-translate-y-0.5 hover:scale-[1.03]"
                  >
                    {/* Square Album Cover with Hover Glow & Overlaid Metadata */}
                    <div className="relative mb-1.5 aspect-square w-full">
                      {rel.coverUrl && (
                        <img
                          src={rel.coverUrl}
                          alt=""
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-1 -z-10 h-full w-full scale-95 rounded-xl object-cover opacity-0 blur-xl transition duration-300 group-hover:scale-110 group-hover:opacity-55"
                        />
                      )}
                      <div className="relative h-full w-full overflow-hidden rounded-lg bg-white/[0.04] shadow-md ring-1 ring-white/[0.08] transition group-hover:shadow-2xl group-hover:ring-violet-400/45">
                        {rel.coverUrl ? (
                          <img
                            src={rel.coverUrl}
                            alt={rel.title}
                            loading="lazy"
                            onError={(e) => {
                              e.currentTarget.style.display = "none";
                            }}
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-violet-950/60 via-[#151624] to-[#0a0b12] text-zinc-500">
                            <Music2 className="h-6 w-6" />
                          </div>
                        )}

                        {/* Top Overlay Badges: Type/Date + Tag Update / Library Check */}
                        <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-1 bg-gradient-to-b from-black/75 via-black/30 to-transparent p-1.5">
                          <span className="truncate rounded-full bg-black/55 px-1.5 py-0.5 text-[8px] font-semibold uppercase tracking-wide text-zinc-100 backdrop-blur-md">
                            {rel.releaseType} · {dateBadge}
                          </span>
                          {rel.needsTagUpdate ? (
                            <span
                              title="In library — genre/mood tags can be updated"
                              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-amber-400 text-black shadow"
                            >
                              <Tag className="h-2.5 w-2.5 stroke-[2.5]" />
                            </span>
                          ) : isDownloadedHere ? (
                            <span
                              title="Downloaded via Yubal"
                              className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-black shadow"
                            >
                              <Check className="h-2 w-2 stroke-[3]" />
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
                            {rel.expectedMood && rel.needsTagUpdate && (
                              <span className="rounded bg-amber-500/25 px-1 py-0.5 font-medium text-amber-200">
                                {rel.expectedMood}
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
                      {rel.needsTagUpdate ? (
                        <>
                          <button
                            type="button"
                            disabled={Boolean(updatingReleaseIds[rel.id])}
                            onClick={() => void handleUpdateTags(rel)}
                            title={`Write genre/mood (${[rel.genre, rel.expectedMood].filter(Boolean).join(" · ")}) to server files`}
                            className="inline-flex h-6 min-w-0 flex-1 items-center justify-center gap-1 rounded-full border border-amber-400/45 bg-amber-500/20 px-2 text-[9px] font-semibold text-amber-100 transition hover:bg-amber-500/35 hover:text-white disabled:opacity-60"
                          >
                            {updatingReleaseIds[rel.id] ? (
                              <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin" />
                            ) : (
                              <Tag className="h-2.5 w-2.5 shrink-0" />
                            )}
                            <span className="truncate">
                              {updatingReleaseIds[rel.id] ? "Writing…" : "Update"}
                            </span>
                          </button>
                          <button
                            type="button"
                            disabled={isPlayingThis}
                            onClick={() => void handlePlayDownloaded(rel)}
                            title={`Play "${rel.title}" from your library`}
                            className="inline-flex h-6 shrink-0 items-center justify-center gap-1 rounded-full bg-white px-2.5 text-[9px] font-semibold text-black transition hover:bg-zinc-200 disabled:opacity-60"
                          >
                            {isPlayingThis ? (
                              <Loader2 className="h-2.5 w-2.5 animate-spin" />
                            ) : (
                              <Play className="h-2.5 w-2.5 fill-current" />
                            )}
                            <span>Play</span>
                          </button>
                        </>
                      ) : isDownloadedHere ? (
                        <>
                          <button
                            type="button"
                            disabled={isPlayingThis}
                            onClick={() => void handlePlayDownloaded(rel)}
                            title={
                              dlStatus === "ready"
                                ? `Play "${rel.title}"`
                                : `Play "${rel.title}" (queued in Yubal — plays once Navidrome finishes scanning)`
                            }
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

                          <button
                            type="button"
                            disabled={dlStatus === "loading"}
                            onClick={() => void handleDirectYubalDownload(rel)}
                            title={`Download "${rel.title}" from YouTube via Yubal (${downloadFormat.toUpperCase()})`}
                            className="inline-flex h-6 min-w-0 flex-1 items-center justify-center gap-1 rounded-full bg-violet-500/90 px-1.5 text-[9px] font-semibold text-white transition hover:bg-violet-400 disabled:opacity-60"
                          >
                            {dlStatus === "loading" ? (
                              <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin" />
                            ) : (
                              <CloudDownload className="h-2.5 w-2.5 shrink-0" />
                            )}
                            <span className="truncate">Yubal</span>
                          </button>

                          <a
                            href={rel.youtubeSearchUrl}
                            target="_blank"
                            rel="noreferrer"
                            title="Open on YouTube Music"
                            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-white/[0.09] bg-white/[0.04] text-zinc-400 transition hover:border-rose-400/45 hover:bg-rose-500/15 hover:text-rose-200"
                          >
                            <Youtube className="h-2.5 w-2.5" />
                          </a>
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
                  Browse all {releases.length}+ releases &amp; timeless recommendations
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
