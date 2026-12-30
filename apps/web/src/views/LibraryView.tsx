import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Bookmark,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  CloudUpload,
  Columns3,
  Database,
  Disc3,
  Download,
  Folder,
  FolderLock,
  FolderOpen,
  FolderPlus,
  FolderTree,
  Grid,
  Heart,
  Infinity as InfinityIcon,
  List,
  ListPlus,
  ListStart,
  Loader2,
  MoreHorizontal,
  MoreVertical,
  Play,
  Plus,
  Shuffle,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { AlbumContextMenu, type AlbumContextMenuState } from "../components/AlbumContextMenu";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";
import { FavoriteTracksCanvas } from "../components/FavoriteTracksCanvas";
import { OfflineStatusControl } from "../components/OfflineStatusControl";
import { PlayingEqBars } from "../components/PlayingEqBars";
import {
  SUBPAGE_BTN_CLASS,
  SUBPAGE_ICON_BTN_CLASS,
  SUBPAGE_PRIMARY_ICON_BTN_CLASS,
  SUBPAGE_SELECT_CLASS,
  SubpageToolbar,
} from "../components/SubpageToolbar";
import { SwipeableTrackRow } from "../components/SwipeableTrackRow";
import { useViewportProfile } from "../hooks/useViewportProfile";
import {
  formatBookmarkTime,
  getBookmarks,
  isLongFormTrack,
  removeBookmark,
  saveBookmark,
  type TrackBookmark,
} from "../lib/bookmarks";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { useFeatureConfig } from "../lib/featurePacks";
import { getNativeBridge } from "../lib/nativeBridge";
import { isThinViewEnabled, thinQueryTracksPage } from "../lib/thinViewBridge";
import {
  countActiveTrackFilters,
  extractAvailableCodecs,
  extractAvailableGenres,
  filterAlbums,
  findMatchingLyricSnippet,
  hydrateCachedLyricsIndex,
  parsePowerSearchQuery,
  queryTracks,
  sortAlbums,
  type TrackDurationFilter,
  type TrackPlayStatusFilter,
  type TrackQueryFilters,
  type TrackSortCriterion,
  type TrackSortField,
} from "../lib/trackQuery";
import { getActiveSubsonicClient } from "../store/clientContext";
import { isAbortError } from "../store/slices/offlineSlice";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type {
  Album,
  ArtistSummary,
  LibrarySortField,
  MoodFilter,
  SortDirection,
  Track,
  TrackSource,
  TrackTableColumn,
  UiDensity,
} from "../types/music";

const GRID_PAGE_SIZE = 60;

export const DENSITY_ROW_HEIGHT: Record<UiDensity, number> = {
  compact: 40,
  comfortable: 52,
  spacious: 64,
};
export const OVERSCAN_ROWS = 8;
export const DEFAULT_VIEWPORT_HEIGHT = 600;

function formatTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 MB";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface DirectoryNode {
  name: string;
  fullPath: string;
  children: Map<string, DirectoryNode>;
  tracks: Track[];
}

function getTrackDirectorySegments(track: Track): string[] {
  if (track.path && track.path.trim().length > 0) {
    const normalized = track.path.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    const parts = normalized.split("/").filter(Boolean);
    if (parts.length > 1) {
      return parts.slice(0, -1);
    }
  }
  const artist = track.artist?.trim();
  const album = track.album?.trim();
  if (artist && album) return [artist, album];
  if (artist) return [artist];
  return ["Unsorted"];
}

function buildDirectoryTree(tracks: Track[]): DirectoryNode {
  const root: DirectoryNode = {
    name: "",
    fullPath: "",
    children: new Map(),
    tracks: [],
  };

  for (const track of tracks) {
    const segments = getTrackDirectorySegments(track);
    let current = root;
    let accumPath = "";
    for (const seg of segments) {
      accumPath = accumPath ? `${accumPath}/${seg}` : seg;
      let child = current.children.get(seg);
      if (!child) {
        child = {
          name: seg,
          fullPath: accumPath,
          children: new Map(),
          tracks: [],
        };
        current.children.set(seg, child);
      }
      current = child;
    }
    current.tracks.push(track);
  }

  return root;
}

function collectDirectoryTracks(node: DirectoryNode): Track[] {
  const list: Track[] = [...node.tracks];
  const sortedChildren = Array.from(node.children.values()).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const child of sortedChildren) {
    list.push(...collectDirectoryTracks(child));
  }
  return list;
}

function collectDirectoryPaths(node: DirectoryNode): string[] {
  const paths: string[] = [];
  for (const child of node.children.values()) {
    paths.push(child.fullPath);
    paths.push(...collectDirectoryPaths(child));
  }
  return paths;
}

const SOURCE_TABS: { id: "all" | TrackSource; label: string }[] = [
  { id: "all", label: "All Sources" },
  { id: "navidrome", label: "Navidrome" },
  { id: "downloaded", label: "Downloaded" },
  { id: "local_private", label: "Local Private" },
];

const MOOD_OPTIONS: MoodFilter[] = [
  "All",
  "Energize",
  "Relax",
  "Focus",
  "Workout",
  "Late Night",
];

interface ColumnDef {
  id: TrackTableColumn;
  label: string;
  width: string;
  sortField?: TrackSortField;
  align?: "left" | "right";
}

const COLUMN_DEFS: Record<TrackTableColumn, ColumnDef> = {
  index: { id: "index", label: "#", width: "44px" },
  title: { id: "title", label: "Title", width: "minmax(190px, 2.2fr)", sortField: "title" },
  artist: { id: "artist", label: "Artist", width: "minmax(130px, 1.2fr)", sortField: "artist" },
  album: { id: "album", label: "Album", width: "minmax(140px, 1.3fr)", sortField: "album" },
  source: { id: "source", label: "Source", width: "106px", sortField: "source" },
  codec: { id: "codec", label: "Codec / Rate", width: "118px", sortField: "codec" },
  bpm: { id: "bpm", label: "BPM", width: "68px", sortField: "bpm", align: "right" },
  year: { id: "year", label: "Year", width: "64px", sortField: "year", align: "right" },
  plays: { id: "plays", label: "Plays", width: "64px", sortField: "plays", align: "right" },
  rating: { id: "rating", label: "Rating", width: "96px", sortField: "rating" },
  duration: { id: "duration", label: "Time", width: "68px", sortField: "duration", align: "right" },
  actions: { id: "actions", label: "Actions", width: "116px", align: "right" },
};

const ALL_COLUMN_ORDER: TrackTableColumn[] = [
  "index",
  "title",
  "artist",
  "album",
  "source",
  "codec",
  "bpm",
  "year",
  "plays",
  "rating",
  "duration",
  "actions",
];

const SORT_FIELD_TO_STORE: Partial<Record<TrackSortField, LibrarySortField>> = {
  title: "title",
  artist: "artist",
  album: "album",
  year: "year",
  genre: "genre",
  bpm: "bpm",
  bitrate: "bitrate",
  codec: "bitrate",
  duration: "duration",
  plays: "plays",
  playCount: "plays",
  rating: "rating",
  userRating: "rating",
  dateAdded: "dateAdded",
};

export function LibraryView({ mode }: { mode: "favorites" | "albums" | "tracks" }) {
  const tracks = useEmifyStore((s) => s.tracks);
  const albums = useEmifyStore((s) => s.albums);
  const totalTrackCount = useEmifyStore((s) => s.totalTrackCount);
  const thinViewActive = useEmifyStore((s) => s.thinViewActive);
  const getCatalogServerKey = useEmifyStore((s) => s.getCatalogServerKey);
  const genres = useEmifyStore((s) => s.genres);
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const offlineTrackIds = useEmifyStore((s) => s.offlineTrackIds);
  const manualOfflineTrackIds = useEmifyStore((s) => s.manualOfflineTrackIds);
  const libraryFilters = useEmifyStore((s) => s.libraryFilters);
  const librarySort = useEmifyStore((s) => s.librarySort);
  const sourceFilter = useEmifyStore((s) => s.sourceFilter);
  const selectedGenre = useEmifyStore((s) => s.selectedGenre);
  const searchQuery = useEmifyStore((s) => s.searchQuery);
  const deferredSearch = useDeferredValue(searchQuery);
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const currentTrackId = useEmifyStore((s) => s.currentTrack?.id);
  const currentTime = useEmifyStore((s) => s.currentTime);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const seek = useEmifyStore((s) => s.seek);
  const downloadingIds = useEmifyStore((s) => s.downloadingIds);
  const downloadProgress = useEmifyStore((s) => s.downloadProgress);
  const offlineStorageBytes = useEmifyStore((s) => s.offlineStorageBytes);
  const localStorageBytes = useEmifyStore((s) => s.localStorageBytes);
  const density = useEmifyStore((s) => s.density);
  const visibleColumns = useEmifyStore((s) => s.visibleColumns);
  const playlists = useEmifyStore((s) => s.playlists);

  const setSourceFilter = useEmifyStore((s) => s.setSourceFilter);
  const setSelectedGenre = useEmifyStore((s) => s.setSelectedGenre);
  const setSearchQuery = useEmifyStore((s) => s.setSearchQuery);
  const setLibraryFilters = useEmifyStore((s) => s.setLibraryFilters);
  const resetLibraryFilters = useEmifyStore((s) => s.resetLibraryFilters);
  const setLibrarySort = useEmifyStore((s) => s.setLibrarySort);
  const setDensity = useEmifyStore((s) => s.setDensity);
  const toggleVisibleColumn = useEmifyStore((s) => s.toggleVisibleColumn);
  const liveSearch = useEmifyStore((s) => s.liveSearch);

  const playTrack = useEmifyStore((s) => s.playTrack);
  const openAlbum = useEmifyStore((s) => s.openAlbum);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const loadAlbumAndPlay = useEmifyStore((s) => s.loadAlbumAndPlay);
  const toggleStar = useEmifyStore((s) => s.toggleStar);
  const setTrackRating = useEmifyStore((s) => s.setTrackRating);
  const playNext = useEmifyStore((s) => s.playNext);
  const addToQueue = useEmifyStore((s) => s.addToQueue);
  const addTracksToPlaylist = useEmifyStore((s) => s.addTracksToPlaylist);
  const createServerPlaylist = useEmifyStore((s) => s.createServerPlaylist);
  const downloadTracksBatch = useEmifyStore((s) => s.downloadTracksBatch);
  const cancelDownloads = useEmifyStore((s) => s.cancelDownloads);
  const importLocalFiles = useEmifyStore((s) => s.importLocalFiles);
  const linkLocalFolder = useEmifyStore((s) => s.linkLocalFolder);
  const hasNativeFolderLink = Boolean(getNativeBridge().localFolders?.available);

  const handleAddFolderClick = () => {
    if (hasNativeFolderLink) {
      setImportError(null);
      void linkLocalFolder()
        .then((res) => {
          if (!res.canceled && res.count > 0) {
            setSourceFilter("local_private");
            notify(`Linked ${res.count} local track${res.count === 1 ? "" : "s"} directly from disk (zero copy)`, {
              tone: "success",
            });
          } else if (!res.canceled) {
            notify("No supported audio files found in that folder.", { tone: "warning" });
          }
        })
        .catch((err) => {
          setImportError(
            err instanceof Error ? err.message : "Failed to link local music folder."
          );
        });
      return;
    }
    folderInputRef.current?.click();
  };
  const removeLocalTrack = useEmifyStore((s) => s.removeLocalTrack);
  const uploadLocalTrack = useEmifyStore((s) => s.uploadLocalTrack);
  const tracksHasMore = useEmifyStore((s) => s.tracksHasMore);
  const loadingMoreTracks = useEmifyStore((s) => s.loadingMoreTracks);
  const loadMoreTracks = useEmifyStore((s) => s.loadMoreTracks);
  const localOnlyMode = useEmifyStore((s) => Boolean(s.serverConfig.localOnlyMode));

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);

  const viewport = useViewportProfile();
  const isCompactMobileList = viewport.width < 768;
  const [selectMode, setSelectMode] = useState(false);
  const [cleanRowsDesktop, setCleanRowsDesktop] = useState(false);
  const [columnsPopoverOpen, setColumnsPopoverOpen] = useState(false);
  const [codecFilter, setCodecFilter] = useState<string | null>(null);
  const [offlineOnly, setOfflineOnly] = useState(false);
  const [durationFilter, setDurationFilter] = useState<TrackDurationFilter>("any");
  const [playStatusFilter, setPlayStatusFilter] = useState<TrackPlayStatusFilter>("any");
  const [camelotKeyFilter, setCamelotKeyFilter] = useState<string | null>(null);
  const [hiResOnly, setHiResOnly] = useState(false);
  const [replayGainOnly, setReplayGainOnly] = useState(false);

  useEffect(() => {
    if (typeof window !== "undefined" && window.__GAMIFY_PENDING_OFFLINE_FILTER__) {
      setOfflineOnly(true);
      window.__GAMIFY_PENDING_OFFLINE_FILTER__ = undefined;
    }
    const onOfflineFilter = (e: Event) => {
      const custom = e as CustomEvent<{ enabled?: boolean }>;
      if (custom.detail?.enabled !== undefined) {
        setOfflineOnly(Boolean(custom.detail.enabled));
      }
      if (typeof window !== "undefined") {
        window.__GAMIFY_PENDING_OFFLINE_FILTER__ = undefined;
      }
    };
    window.addEventListener("gamify:library-offline-filter", onOfflineFilter);
    return () => window.removeEventListener("gamify:library-offline-filter", onOfflineFilter);
  }, []);
  const layoutKey: "favorites" | "tracks" = mode === "favorites" ? "favorites" : "tracks";
  const trackDisplayMode = useEmifyStore((s) => s.pageLayouts[layoutKey]);
  const setPageLayout = useEmifyStore((s) => s.setPageLayout);
  const [foldersMode, setFoldersMode] = useState(false);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
  const [bookmarksVersion, setBookmarksVersion] = useState(0);
  const [bookmarkModalTrack, setBookmarkModalTrack] = useState<Track | null>(null);
  const [bookmarkLabelInput, setBookmarkLabelInput] = useState("");
  const setTrackDisplayMode = (next: "table" | "grid" | "shelf") => {
    setFoldersMode(false);
    setPageLayout(layoutKey, next);
  };
  const [favoritesTab, setFavoritesTab] = useState<"tracks" | "albums" | "artists">("tracks");
  const [starredData, setStarredData] = useState<{
    tracks: Track[];
    albums: Album[];
    artists: ArtistSummary[];
  }>({ tracks: [], albums: [], artists: [] });
  const [albumContextMenu, setAlbumContextMenu] = useState<AlbumContextMenuState | null>(null);
  const [letterFilter, setLetterFilter] = useState<string>("All");
  const [letterTracks, setLetterTracks] = useState<Track[]>([]);
  const [loadingLetter, setLoadingLetter] = useState(false);
  const [visibleGridCount, setVisibleGridCount] = useState(GRID_PAGE_SIZE);
  const letterTrackCacheRef = useRef<Map<string, Track[]>>(new Map());
  const gridSentinelRef = useRef<HTMLDivElement>(null);

  const [primarySortField, setPrimarySortField] = useState<TrackSortField>(librarySort.field);
  const [primarySortDir, setPrimarySortDir] = useState<SortDirection>(librarySort.direction);
  const [secondarySorts, setSecondarySorts] = useState<TrackSortCriterion[]>([]);

  const [albumSortField, setAlbumSortField] = useState<"name" | "artist" | "year" | "songCount">("name");
  const [albumSortDir, setAlbumSortDir] = useState<SortDirection>("asc");
  const [albumMenuId, setAlbumMenuId] = useState<string | null>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lastAnchorIdx, setLastAnchorIdx] = useState<number | null>(null);
  const [batchPlaylistOpen, setBatchPlaylistOpen] = useState(false);
  const [batchPlaylistName, setBatchPlaylistName] = useState("");
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  const [liveTracks, setLiveTracks] = useState<Track[]>([]);
  const [liveAlbums, setLiveAlbums] = useState<Album[]>([]);
  const [liveSearching, setLiveSearching] = useState(false);
  const [liveActive, setLiveActive] = useState(false);

  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [importError, setImportError] = useState<string | null>(null);
  const [lyricsIndexTick, setLyricsIndexTick] = useState(0);

  const parsedPowerQuery = useMemo(
    () => (!IS_GAMIFY_LITE ? parsePowerSearchQuery(deferredSearch) : null),
    [deferredSearch]
  );

  useEffect(() => {
    if (IS_GAMIFY_LITE || !parsedPowerQuery?.lyricsPhrases.length) return;
    void hydrateCachedLyricsIndex()
      .then((count) => {
        if (count > 0) setLyricsIndexTick((n) => n + 1);
      })
      .catch(() => {});
  }, [parsedPowerQuery]);

  // Sync primary sort when store librarySort changes externally
  useEffect(() => {
    setPrimarySortField((prev) => {
      if (prev === "codec" && librarySort.field === "bitrate") return prev;
      return librarySort.field;
    });
    setPrimarySortDir(librarySort.direction);
  }, [librarySort.field, librarySort.direction]);

  // Debounced live OpenSubsonic search when authenticated
  useEffect(() => {
    const rawTrimmed = searchQuery.trim();
    const parsedLive = !IS_GAMIFY_LITE ? parsePowerSearchQuery(rawTrimmed) : null;
    const q = parsedLive?.hasTokens ? parsedLive.freeText : rawTrimmed;
    if (q.length < 2 || sessionStatus !== "authenticated") {
      setLiveTracks([]);
      setLiveAlbums([]);
      setLiveActive(false);
      setLiveSearching(false);
      return;
    }

    let cancelled = false;
    setLiveSearching(true);
    const timer = window.setTimeout(() => {
      void liveSearch(q)
        .then((res) => {
          if (cancelled) return;
          setLiveTracks(res.tracks);
          setLiveAlbums(res.albums);
          setLiveActive(true);
        })
        .catch(() => {
          if (cancelled) return;
          setLiveTracks([]);
          setLiveAlbums([]);
          setLiveActive(false);
        })
        .finally(() => {
          if (!cancelled) setLiveSearching(false);
        });
    }, 300);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchQuery, sessionStatus, liveSearch]);

  // Measure virtual scroller height safely (with jsdom fallback)
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [mode]);

  // Fetch full starred catalog from Navidrome when opening Favorites Hub
  useEffect(() => {
    if (mode !== "favorites") return;
    const client = getActiveSubsonicClient();
    if (sessionStatus !== "authenticated" || !client) {
      setStarredData({ tracks: [], albums: [], artists: [] });
      return;
    }
    let cancelled = false;
    void client
      .getStarred()
      .then((res) => {
        if (!cancelled) setStarredData(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [mode, sessionStatus]);

  // Dynamically fetch tracks starting with the chosen A–Z bookshelf letter from Navidrome
  useEffect(() => {
    setVisibleGridCount(GRID_PAGE_SIZE);
    if (mode !== "tracks" || letterFilter === "All" || letterFilter === "#") {
      setLetterTracks([]);
      setLoadingLetter(false);
      return;
    }
    const cached = letterTrackCacheRef.current.get(letterFilter);
    if (cached) {
      setLetterTracks(cached);
      return;
    }
    const client = getActiveSubsonicClient();
    if (sessionStatus !== "authenticated" || !client) {
      setLetterTracks([]);
      return;
    }
    let cancelled = false;
    setLoadingLetter(true);
    void client
      .search(letterFilter, { songCount: 250, albumCount: 0, artistCount: 0 })
      .then((res) => {
        if (cancelled) return;
        const matching = res.tracks.filter((t) =>
          t.title.trim().toUpperCase().startsWith(letterFilter)
        );
        letterTrackCacheRef.current.set(letterFilter, matching);
        setLetterTracks(matching);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingLetter(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, letterFilter, sessionStatus]);

  const [thinPageTracks, setThinPageTracks] = useState<Track[]>([]);
  const [thinPageTotal, setThinPageTotal] = useState<number>(0);

  useEffect(() => {
    if (!thinViewActive || sessionStatus === "demo" || mode === "albums" || !isThinViewEnabled()) {
      setThinPageTracks([]);
      setThinPageTotal(0);
      return;
    }
    let cancelled = false;
    const effectiveQuery =
      deferredSearch.trim() || (letterFilter !== "All" && letterFilter !== "#" ? letterFilter : undefined);
    void thinQueryTracksPage(getCatalogServerKey(), {
      query: effectiveQuery,
      starredOnly: mode === "favorites" || libraryFilters.starredOnly,
      losslessOnly: libraryFilters.losslessOnly,
      genre: selectedGenre ?? undefined,
      sort: `${primarySortField}:${primarySortDir}`,
      offset: 0,
      limit: 250,
    })
      .then((res) => {
        if (!cancelled) {
          setThinPageTracks(res.tracks);
          setThinPageTotal(res.total);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    thinViewActive,
    sessionStatus,
    mode,
    deferredSearch,
    letterFilter,
    libraryFilters.starredOnly,
    libraryFilters.losslessOnly,
    selectedGenre,
    primarySortField,
    primarySortDir,
    getCatalogServerKey,
  ]);

  const mergedTracks = useMemo(() => {
    const byId = new Map(tracks.map((t) => [t.id, t]));
    const extras: Track[] = [];
    if (thinPageTracks.length > 0) {
      for (const tt of thinPageTracks) {
        if (!byId.has(tt.id)) {
          byId.set(tt.id, tt);
          extras.push(tt);
        }
      }
    }
    if (mode === "favorites" && starredData.tracks.length > 0) {
      for (const st of starredData.tracks) {
        if (!byId.has(st.id)) {
          byId.set(st.id, st);
          extras.push(st);
        }
      }
    }
    if (mode === "tracks" && letterTracks.length > 0) {
      for (const lt of letterTracks) {
        if (!byId.has(lt.id)) {
          byId.set(lt.id, lt);
          extras.push(lt);
        }
      }
    }
    for (const lt of liveTracks) {
      if (!byId.has(lt.id)) {
        byId.set(lt.id, lt);
        extras.push(lt);
      }
    }
    return extras.length > 0 ? [...tracks, ...extras] : tracks;
  }, [tracks, thinPageTracks, liveTracks, mode, starredData.tracks, letterTracks]);

  const favoriteAlbumsList = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const base = starredData.albums;
    if (!q) return base;
    return base.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.artist.toLowerCase().includes(q) ||
        (a.genre?.toLowerCase().includes(q) ?? false)
    );
  }, [starredData.albums, searchQuery]);

  const favoriteArtistsList = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const base = starredData.artists;
    if (!q) return base;
    return base.filter((a) => a.name.toLowerCase().includes(q));
  }, [starredData.artists, searchQuery]);

  const mergedAlbums = useMemo(() => {
    if (liveAlbums.length === 0) return albums;
    const byId = new Map(albums.map((a) => [a.id, a]));
    const extras = liveAlbums.filter((a) => !byId.has(a.id));
    return extras.length > 0 ? [...albums, ...extras] : albums;
  }, [albums, liveAlbums]);

  const offlineSet = useMemo(() => new Set(offlineTrackIds), [offlineTrackIds]);
  const manualOfflineSet = useMemo(() => new Set(manualOfflineTrackIds), [manualOfflineTrackIds]);
  const availableGenres = useMemo(() => extractAvailableGenres(mergedTracks), [mergedTracks]);
  const availableCodecs = useMemo(() => extractAvailableCodecs(mergedTracks), [mergedTracks]);

  const queryFilters: TrackQueryFilters = useMemo(
    () => ({
      ...libraryFilters,
      source: sourceFilter,
      genre: selectedGenre,
      query: deferredSearch,
      codec: codecFilter,
      offlineOnly,
      favoritesMode: mode === "favorites",
      offlineIds: offlineSet,
      durationBucket: durationFilter,
      playStatus: playStatusFilter,
      camelotKey: camelotKeyFilter,
      hiResOnly,
      replayGainOnly,
    }),
    [
      libraryFilters,
      sourceFilter,
      selectedGenre,
      deferredSearch,
      codecFilter,
      offlineOnly,
      mode,
      offlineSet,
      durationFilter,
      playStatusFilter,
      camelotKeyFilter,
      hiResOnly,
      replayGainOnly,
    ]
  );

  const sortCriteria: TrackSortCriterion[] = useMemo(
    () => [{ field: primarySortField, direction: primarySortDir }, ...secondarySorts],
    [primarySortField, primarySortDir, secondarySorts]
  );

  const filtered = useMemo(() => {
    const base = queryTracks(mergedTracks, queryFilters, sortCriteria);
    if (letterFilter === "All") return base;
    if (letterFilter === "#") {
      return base.filter((t) => !/^[a-z]/i.test(t.title.trim()));
    }
    return base.filter((t) => t.title.trim().toUpperCase().startsWith(letterFilter));
  }, [mergedTracks, queryFilters, sortCriteria, letterFilter, lyricsIndexTick]);

  // Progressive infinite-scroll for Track Card Grid (prevents mounting 7,600 cards at once)
  useEffect(() => {
    if (trackDisplayMode !== "grid") return;
    const el = gridSentinelRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          if (visibleGridCount < filtered.length) {
            setVisibleGridCount((c) => Math.min(filtered.length, c + GRID_PAGE_SIZE));
          } else if (mode === "tracks" && tracksHasMore && !loadingMoreTracks && letterFilter === "All") {
            void loadMoreTracks();
          }
        }
      },
      { rootMargin: "320px" }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [
    trackDisplayMode,
    visibleGridCount,
    filtered.length,
    mode,
    tracksHasMore,
    loadingMoreTracks,
    loadMoreTracks,
    letterFilter,
  ]);

  const filteredAlbums = useMemo(
    () =>
      sortAlbums(
        filterAlbums(mergedAlbums, deferredSearch, selectedGenre),
        albumSortField,
        albumSortDir
      ),
    [mergedAlbums, deferredSearch, selectedGenre, albumSortField, albumSortDir]
  );

  const activeFilterCount = countActiveTrackFilters(queryFilters);

  const bookmarksByTrack = useMemo(() => {
    void bookmarksVersion;
    const all = getBookmarks();
    const map = new Map<string, TrackBookmark[]>();
    for (const bm of all) {
      const list = map.get(bm.trackId);
      if (list) list.push(bm);
      else map.set(bm.trackId, [bm]);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.positionSec - b.positionSec);
    }
    return map;
  }, [bookmarksVersion]);

  const directoryTree = useMemo(
    () => (foldersMode ? buildDirectoryTree(filtered) : null),
    [foldersMode, filtered]
  );

  const toggleFolderNode = (fullPath: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(fullPath)) next.delete(fullPath);
      else next.add(fullPath);
      return next;
    });
  };

  const handleSaveTrackBookmark = (track: Track, posSec: number, label?: string) => {
    const saved = saveBookmark(track.id, posSec, label);
    setBookmarksVersion((v) => v + 1);
    notify(`Saved bookmark "${saved.label}"`, { tone: "success" });
  };

  const handleResumeTrackBookmark = (track: Track, positionSec: number) => {
    if (currentTrackId === track.id) {
      seek(positionSec);
    } else {
      playTrack(track, filtered);
      window.setTimeout(() => {
        seek(positionSec);
      }, 180);
    }
    notify(`Resuming "${track.title}" @ ${formatBookmarkTime(positionSec)}`, { tone: "default" });
  };

  const handleRemoveTrackBookmark = (trackId: string, bookmarkId: string) => {
    removeBookmark(trackId, bookmarkId);
    setBookmarksVersion((v) => v + 1);
  };

  const renderDirectoryNode = (node: DirectoryNode, depth = 0): React.ReactNode => {
    const isExpanded = expandedFolders.has(node.fullPath);
    const childNodes = Array.from(node.children.values()).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    const subtreeTracks = collectDirectoryTracks(node);
    return (
      <div key={node.fullPath} className="select-none">
        <div
          style={{ paddingLeft: `${depth * 14 + 8}px` }}
          className="group flex items-center justify-between gap-2 rounded-lg py-1.5 pr-2 transition hover:bg-white/[0.05]"
        >
          <button
            type="button"
            onClick={() => toggleFolderNode(node.fullPath)}
            aria-expanded={isExpanded}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            {isExpanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
            )}
            {isExpanded ? (
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-300" />
            ) : (
              <Folder className="h-3.5 w-3.5 shrink-0 text-amber-300/80" />
            )}
            <span className="truncate text-xs font-medium text-zinc-100">{node.name}</span>
            <span className="shrink-0 rounded-full bg-white/[0.07] px-1.5 py-0.5 text-[10px] tabular-nums text-zinc-400">
              {subtreeTracks.length}
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              if (subtreeTracks.length > 0) playTrack(subtreeTracks[0], subtreeTracks, 0);
            }}
            title={`Play folder ${node.name}`}
            aria-label={`Play folder ${node.name}`}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2 text-[10px] font-medium text-zinc-300 opacity-80 transition hover:border-violet-400/40 hover:bg-violet-500/20 hover:text-white group-hover:opacity-100"
          >
            <Play className="h-2.5 w-2.5 fill-current" />
            Play
          </button>
        </div>

        {isExpanded && (
          <div>
            {childNodes.map((child) => renderDirectoryNode(child, depth + 1))}
            {node.tracks.map((track) => {
              const active = track.id === currentTrackId;
              const trackBookmarks = bookmarksByTrack.get(track.id) ?? [];
              const showBookmark = isLongFormTrack(track) || trackBookmarks.length > 0;
              return (
                <div
                  key={`dir-trk-${track.id}`}
                  style={{ paddingLeft: `${(depth + 1) * 14 + 18}px` }}
                  onClick={() => playTrack(track, subtreeTracks)}
                  className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg py-1 pr-2 text-xs transition hover:bg-white/[0.05] ${
                    active ? "bg-violet-500/[0.1] text-violet-200" : "text-zinc-300"
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    {active ? (
                      <PlayingEqBars playing={isPlaying} />
                    ) : (
                      <Play className="h-3 w-3 shrink-0 text-zinc-500" />
                    )}
                    <span className="truncate font-medium">{track.title}</span>
                    <span className="hidden truncate text-[11px] text-zinc-500 sm:inline">
                      — {track.artist}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {showBookmark && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setBookmarkModalTrack(track);
                          setBookmarkLabelInput("");
                        }}
                        title="Bookmarks"
                        aria-label={`Bookmarks for ${track.title}`}
                        className={`inline-flex h-6 items-center gap-1 rounded-md border px-1.5 text-[10px] transition ${
                          trackBookmarks.length > 0
                            ? "border-amber-400/40 bg-amber-500/15 text-amber-200"
                            : "border-white/10 bg-white/[0.04] text-zinc-400 hover:text-white"
                        }`}
                      >
                        <Bookmark className="h-2.5 w-2.5" />
                        {trackBookmarks.length > 0 && <span>{trackBookmarks.length}</span>}
                      </button>
                    )}
                    <span className="tabular-nums text-[11px] text-zinc-500">
                      {formatTime(track.durationSecs)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const rowHeight = DENSITY_ROW_HEIGHT[density];
  const effectiveHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
  const maxScroll = Math.max(0, filtered.length * rowHeight - effectiveHeight);
  const clampedScrollTop = Math.min(scrollTop, maxScroll);
  const startIndex = Math.max(0, Math.floor(clampedScrollTop / rowHeight) - OVERSCAN_ROWS);
  const visibleCount = Math.ceil(effectiveHeight / rowHeight) + OVERSCAN_ROWS * 2;
  const endIndex = Math.min(filtered.length, startIndex + visibleCount);
  const virtualRows = filtered.slice(startIndex, endIndex);

  const featureConfig = useFeatureConfig();
  const activeColumns = useMemo(() => {
    const set = new Set(visibleColumns);
    const w = viewport.width || 1280;
    return ALL_COLUMN_ORDER.filter((col) => {
      if (!set.has(col)) return false;
      // Simple / Custom metadata trimming: hide technical codec/source/bpm columns when disabled
      if (!featureConfig.showTechMetadata && (col === "codec" || col === "source")) return false;
      if (!featureConfig.showSonicPills && col === "bpm") return false;
      // Responsive column pruning so rows stay crisp with zero overlap
      if (col === "codec" && w < 1180) return false;
      if (col === "album" && w < 960) return false;
      if (col === "plays" && w < 720) return false;
      if (col === "duration" && w < 660) return false;
      return true;
    }).map((col) => COLUMN_DEFS[col]);
  }, [visibleColumns, viewport.width, featureConfig.showTechMetadata, featureConfig.showSonicPills]);

  const showDesktopCheckboxes = !cleanRowsDesktop || selectedIds.size > 0;
  const gridTemplateColumns = useMemo(
    () =>
      showDesktopCheckboxes
        ? ["22px", ...activeColumns.map((c) => c.width)].join(" ")
        : activeColumns.map((c) => c.width).join(" "),
    [activeColumns, showDesktopCheckboxes]
  );

  const playLongPressTimerRef = useRef<number | null>(null);
  const playLongPressFiredRef = useRef(false);

  const clearPlayLongPress = () => {
    if (playLongPressTimerRef.current !== null) {
      window.clearTimeout(playLongPressTimerRef.current);
      playLongPressTimerRef.current = null;
    }
  };

  const startTrackRadio = (seed: Track) => {
    useEmifyStore.getState().startRadio(seed, "Blend", {
      fallbackTracks: mergedTracks,
    });
  };

  const handleSortHeaderClick = (field: TrackSortField, shiftKey: boolean) => {
    if (!shiftKey) {
      const nextDir: SortDirection =
        primarySortField === field ? (primarySortDir === "asc" ? "desc" : "asc") : "asc";
      setPrimarySortField(field);
      setPrimarySortDir(nextDir);
      setSecondarySorts([]);
      const mapped = SORT_FIELD_TO_STORE[field];
      if (mapped) {
        setLibrarySort({ field: mapped, direction: nextDir });
      }
      return;
    }

    if (primarySortField === field) {
      const nextDir: SortDirection = primarySortDir === "asc" ? "desc" : "asc";
      setPrimarySortDir(nextDir);
      const mapped = SORT_FIELD_TO_STORE[field];
      if (mapped) setLibrarySort({ field: mapped, direction: nextDir });
      return;
    }

    setSecondarySorts((prev) => {
      const idx = prev.findIndex((s) => s.field === field);
      if (idx >= 0) {
        const next = [...prev];
        if (next[idx].direction === "asc") {
          next[idx] = { field, direction: "desc" };
          return next;
        }
        next.splice(idx, 1);
        return next;
      }
      return [...prev, { field, direction: "asc" }];
    });
  };

  const handleRowSelection = (
    trackId: string,
    rowIndex: number,
    opts: { shiftKey?: boolean; ctrlOrMeta?: boolean }
  ) => {
    if (opts.shiftKey) {
      if (lastAnchorIdx === null) {
        setSelectedIds((prev) => {
          const next = new Set(prev);
          next.add(trackId);
          return next;
        });
        setLastAnchorIdx(rowIndex);
        return;
      }
      const lo = Math.min(lastAnchorIdx, rowIndex);
      const hi = Math.max(lastAnchorIdx, rowIndex);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (let i = lo; i <= hi; i++) {
          const item = filtered[i];
          if (item) next.add(item.id);
        }
        return next;
      });
      return;
    }

    if (opts.ctrlOrMeta) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(trackId)) next.delete(trackId);
        else next.add(trackId);
        return next;
      });
      setLastAnchorIdx(rowIndex);
    }
  };

  const selectedTracks = useMemo(
    () => filtered.filter((t) => selectedIds.has(t.id)),
    [filtered, selectedIds]
  );

  const totalDurationLabel = useMemo(() => {
    let totalSecs = 0;
    for (const t of filtered) totalSecs += t.durationSecs || 0;
    if (totalSecs < 60) return `${Math.round(totalSecs)}s`;
    const totalMins = Math.round(totalSecs / 60);
    if (totalMins < 60) return `${totalMins}m`;
    const hours = totalMins / 60;
    return hours >= 10 ? `${Math.round(hours)}h` : `${hours.toFixed(1)}h`;
  }, [filtered]);

  const heading =
    mode === "favorites" ? "Favorites" : mode === "albums" ? "Albums" : "Tracks";
  const eyebrow =
    mode === "favorites"
      ? "LIBRARY · FAVORITES"
      : mode === "albums"
        ? "LIBRARY · ALBUMS"
        : "LIBRARY · ALL TRACKS";
  const showLetterStrip = mode === "tracks" || (mode === "favorites" && favoritesTab === "tracks");

  return (
    <div
      className="@container min-w-0 space-y-2.5 pb-6 sm:space-y-4"
      onKeyDown={(e) => {
        if (e.key === "Escape" && selectedIds.size > 0) {
          setSelectedIds(new Set());
          setLastAnchorIdx(null);
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
          const target = e.target as HTMLElement | null;
          if (
            target?.tagName !== "INPUT" &&
            target?.tagName !== "TEXTAREA" &&
            scrollerRef.current?.contains(target)
          ) {
            e.preventDefault();
            setSelectedIds(new Set(filtered.map((t) => t.id)));
          }
        }
      }}
    >
      {/* Hidden input for importing Private Local audio files */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="audio/*,.flac,.opus,.mp3,.m4a,.ogg,.wav"
        className="hidden"
        onChange={(e) => {
          const input = e.currentTarget;
          const files = input.files;
          if (!files?.length) return;
          setImportError(null);
          notify(`Importing folder (${files.length} file${files.length === 1 ? "" : "s"})…`);
          void importLocalFiles(files)
            .then((count) => {
              if (count > 0) {
                setSourceFilter("local_private");
                notify(`Imported ${count} local track${count === 1 ? "" : "s"} from folder.`, {
                  tone: "success",
                });
              } else {
                notify("No supported audio files found in that folder.", { tone: "warning" });
              }
            })
            .catch((err) => {
              if (!isAbortError(err)) {
                setImportError(
                  err instanceof Error
                    ? err.message
                    : "Failed to import local audio files."
                );
              }
            })
            .finally(() => {
              input.value = "";
            });
        }}
      />

      {/* Hidden input for importing Private Local audio folders */}
      <input
        ref={folderInputRef}
        type="file"
        multiple
        {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
        className="hidden"
        onChange={(e) => {
          const input = e.currentTarget;
          const files = input.files;
          if (!files?.length) return;
          setImportError(null);
          notify(`Importing folder (${files.length} file${files.length === 1 ? "" : "s"})…`);
          void importLocalFiles(files)
            .then((count) => {
              if (count > 0) {
                setSourceFilter("local_private");
                notify(`Imported ${count} local track${count === 1 ? "" : "s"} from folder.`, {
                  tone: "success",
                });
              } else {
                notify("No supported audio files found in that folder.", { tone: "warning" });
              }
            })
            .catch((err) => {
              if (!isAbortError(err)) {
                setImportError(
                  err instanceof Error
                    ? err.message
                    : "Failed to import local music folder."
                );
              }
            })
            .finally(() => {
              input.value = "";
            });
        }}
      />

      {importError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-xl border border-amber-400/25 bg-amber-500/[0.08] px-3 py-2 text-xs text-amber-200"
        >
          <span className="min-w-0 flex-1">{importError}</span>
          <button
            type="button"
            onClick={() => setImportError(null)}
            className="min-h-[44px] shrink-0 rounded-lg px-2 text-xs font-semibold text-amber-100 hover:bg-amber-500/20"
          >
            Dismiss
          </button>
        </div>
      )}

      <SubpageToolbar
        eyebrow={eyebrow}
        title={heading}
        countLabel={
          mode === "albums"
            ? `${filteredAlbums.length} albums`
            : mode === "favorites" && favoritesTab === "albums"
              ? `${favoriteAlbumsList.length} albums`
              : mode === "favorites" && favoritesTab === "artists"
                ? `${favoriteArtistsList.length} artists`
                : `${(
                    thinViewActive
                      ? thinPageTotal > 0
                        ? Math.max(filtered.length, thinPageTotal)
                        : activeFilterCount === 0 && !deferredSearch.trim() && mode === "tracks"
                          ? Math.max(filtered.length, totalTrackCount)
                          : filtered.length
                      : filtered.length
                  ).toLocaleString()} tracks`
        }
        metaPills={
          mode === "favorites"
            ? [
                `${favoriteAlbumsList.length.toLocaleString()} albums`,
                `${favoriteArtistsList.length.toLocaleString()} artists`,
              ]
            : mode === "albums"
              ? []
              : [
                  ...(filtered.length > 0 ? [totalDurationLabel] : []),
                  ...(offlineStorageBytes > 0 ? [`Offline ${formatBytes(offlineStorageBytes)}`] : []),
                  ...(localStorageBytes > 0 && getNativeBridge().platform !== "web"
                    ? [`Local ${formatBytes(localStorageBytes)}`]
                    : []),
                ]
        }
        subtitle={
          (localOnlyMode || liveSearching || liveActive) ? (
            <div className="flex flex-wrap items-center gap-2">
              {localOnlyMode && (
                <span className="inline-flex items-center gap-1 rounded-full border border-violet-400/30 bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold text-violet-200">
                  <FolderLock className="h-2.5 w-2.5" />
                  Local Only
                </span>
              )}
              {liveSearching && (
                <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/15 px-2 py-0.5 text-[10px] text-violet-300">
                  <Loader2 className="h-3 w-3 animate-spin" /> Searching…
                </span>
              )}
              {!liveSearching && liveActive && (
                <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] text-sky-300">
                  Live server search
                </span>
              )}
            </div>
          ) : undefined
        }
        primaryActions={
          mode !== "albums" &&
          !(mode === "favorites" && favoritesTab !== "tracks") &&
          filtered.length > 0 ? (
            <>
              <button
                type="button"
                onClick={() => playTrack(filtered[0], filtered)}
                title={mode === "favorites" ? "Play All Favorites" : "Play Tracks"}
                aria-label={mode === "favorites" ? "Play All" : "Play"}
                className={SUBPAGE_PRIMARY_ICON_BTN_CLASS}
              >
                <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
              </button>
              <button
                type="button"
                onClick={() => {
                  const shuffled = [...filtered].sort(() => Math.random() - 0.5);
                  if (shuffled[0]) playTrack(shuffled[0], shuffled);
                }}
                title={mode === "favorites" ? "Shuffle Favorites" : "Shuffle Tracks"}
                aria-label={mode === "favorites" ? "Shuffle Favorites" : "Shuffle Tracks"}
                className={SUBPAGE_ICON_BTN_CLASS}
              >
                <Shuffle className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  if (filtered[0]) startTrackRadio(filtered[0]);
                }}
                title="Start Endless Queue"
                aria-label="Endless Queue"
                className={SUBPAGE_ICON_BTN_CLASS}
              >
                <InfinityIcon className="h-3.5 w-3.5 text-violet-300" />
              </button>
              {mode === "favorites" && (
                <button
                  type="button"
                  onClick={() => downloadTracksBatch(filtered)}
                  title="Download All Favorites Offline"
                  aria-label="Download All Favorites"
                  className={SUBPAGE_ICON_BTN_CLASS}
                >
                  <Download className="h-3.5 w-3.5" />
                </button>
              )}
            </>
          ) : undefined
        }
        underlineTabs={
          mode === "favorites"
            ? [
                { id: "tracks", label: "Tracks", count: filtered.length },
                { id: "albums", label: "Albums", count: favoriteAlbumsList.length },
                { id: "artists", label: "Artists", count: favoriteArtistsList.length },
              ]
            : mode === "tracks"
              ? SOURCE_TABS.filter(
                  (tab) => getNativeBridge().platform !== "web" || tab.id !== "local_private"
                ).map((tab) => ({ id: tab.id, label: tab.label }))
              : undefined
        }
        activeTabId={mode === "favorites" ? favoritesTab : mode === "tracks" ? sourceFilter : undefined}
        onTabChange={
          mode === "favorites"
            ? (id) => setFavoritesTab(id as "tracks" | "albums" | "artists")
            : mode === "tracks"
              ? (id) => setSourceFilter(id as "all" | TrackSource)
              : undefined
        }
        tabsAriaLabel={mode === "favorites" ? "Favorites sections" : "Library sources"}
        searchValue={searchQuery}
        onSearchChange={setSearchQuery}
        searchPlaceholder={
          IS_GAMIFY_LITE
            ? "Filter library…"
            : 'Filter library… (bpm:120..140, key:8A, bits:24, lyrics:"…")'
        }
        letterValue={showLetterStrip ? letterFilter : undefined}
        onLetterChange={showLetterStrip ? setLetterFilter : undefined}
        letterTrailing={
          loadingLetter ? (
            <span className="ml-2 inline-flex shrink-0 items-center gap-1 text-[11px] text-violet-300">
              <Loader2 className="h-3 w-3 animate-spin" /> Loading {letterFilter}…
            </span>
          ) : undefined
        }
        extraRow={
          selectedGenre ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setSelectedGenre(null)}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-violet-500/40 bg-violet-500/15 px-2 py-0.5 text-[11px] font-medium text-violet-200"
              >
                <span>Genre: {selectedGenre}</span>
                <X className="h-3 w-3" />
              </button>
            </div>
          ) : undefined
        }
        headerActions={
          <>
            {getNativeBridge().platform !== "web" && (
              <>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  title="Add Local Music (Files)"
                  aria-label="Add Local Music"
                  className={SUBPAGE_BTN_CLASS}
                >
                  <Plus className="h-3.5 w-3.5 text-violet-400" />
                  <span className="hidden @xl:inline">Add Files</span>
                </button>
                <button
                  type="button"
                  onClick={handleAddFolderClick}
                  title={hasNativeFolderLink ? "Link Music Folder (Zero-Copy)" : "Add Music Folder (Recursive)"}
                  aria-label="Add Music Folder"
                  className={SUBPAGE_BTN_CLASS}
                >
                  <FolderPlus className="h-3.5 w-3.5 text-violet-400" />
                  <span className="hidden @xl:inline">Add Folder</span>
                </button>
              </>
            )}
            {mode !== "albums" && !(mode === "favorites" && favoritesTab !== "tracks") && (
              <div className="flex h-8 items-center rounded-lg border border-white/[0.08] bg-white/[0.04] p-0.5">
                <button
                  type="button"
                  onClick={() => setTrackDisplayMode("table")}
                  className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
                    !foldersMode && trackDisplayMode === "table"
                      ? "bg-white/12 text-white"
                      : "text-zinc-400 hover:text-white"
                  }`}
                  title="Track Table"
                  aria-label="Track Table"
                >
                  <List className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setTrackDisplayMode("grid")}
                  className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
                    !foldersMode && trackDisplayMode === "grid"
                      ? "bg-white/12 text-white"
                      : "text-zinc-400 hover:text-white"
                  }`}
                  title="Track Grid"
                  aria-label="Track Grid"
                >
                  <Grid className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setTrackDisplayMode("shelf")}
                  className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
                    !foldersMode && trackDisplayMode === "shelf"
                      ? "bg-white/12 text-white"
                      : "text-zinc-400 hover:text-white"
                  }`}
                  title="3D CD Shelf"
                  aria-label="3D CD Shelf"
                >
                  <Disc3 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setFoldersMode(true)}
                  className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
                    foldersMode
                      ? "bg-white/12 text-amber-300"
                      : "text-zinc-400 hover:text-white"
                  }`}
                  title="Folders Browse Mode"
                  aria-label="Folders Browse Mode"
                >
                  <FolderTree className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </>
        }
        sortControl={
          mode === "albums" ? (
            <select
              aria-label="Sort albums"
              value={`${albumSortField}:${albumSortDir}`}
              onChange={(e) => {
                const [f, d] = e.target.value.split(":") as [
                  "name" | "artist" | "year" | "songCount",
                  SortDirection,
                ];
                setAlbumSortField(f);
                setAlbumSortDir(d);
              }}
              className={SUBPAGE_SELECT_CLASS}
            >
              <option value="name:asc">Album A–Z</option>
              <option value="name:desc">Album Z–A</option>
              <option value="artist:asc">Artist A–Z</option>
              <option value="year:desc">Year (Newest)</option>
              <option value="year:asc">Year (Oldest)</option>
              <option value="songCount:desc">Most Tracks</option>
            </select>
          ) : !(mode === "favorites" && favoritesTab !== "tracks") ? (
            <select
              aria-label="Sort tracks"
              value={`${primarySortField}:${primarySortDir}`}
              onChange={(e) => {
                const [f, d] = e.target.value.split(":") as [TrackSortField, SortDirection];
                setPrimarySortField(f);
                setPrimarySortDir(d);
                setSecondarySorts([]);
                const storeField = SORT_FIELD_TO_STORE[f];
                if (storeField) setLibrarySort({ field: storeField, direction: d });
              }}
              className={SUBPAGE_SELECT_CLASS}
            >
              <option value="title:asc">Title (A–Z)</option>
              <option value="artist:asc">Artist (A–Z)</option>
              <option value="album:asc">Album (A–Z)</option>
              <option value="dateAdded:desc">Recently Added</option>
              <option value="plays:desc">Most Played</option>
              <option value="rating:desc">Highest Rated</option>
              <option value="year:desc">Year (Newest)</option>
              <option value="duration:desc">Longest</option>
            </select>
          ) : undefined
        }
        secondaryFiltersWide
        activeSecondaryFilterCount={
          mode !== "albums" && !(mode === "favorites" && favoritesTab !== "tracks")
            ? activeFilterCount
            : 0
        }
        secondaryFilters={
          mode !== "albums" && !(mode === "favorites" && favoritesTab !== "tracks") ? (
            <div className="space-y-3 text-left">
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                <div className="min-w-0">
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    Genre
                  </label>
                  <select
                    aria-label="Filter tracks by genre"
                    value={selectedGenre ?? ""}
                    onChange={(e) => setSelectedGenre(e.target.value || null)}
                    className="min-h-[34px] w-full min-w-0 max-w-full rounded-xl border border-white/[0.09] bg-[#151624] px-2.5 py-1 text-xs font-medium text-zinc-100 outline-none transition hover:border-white/[0.16] focus:border-violet-400/60"
                  >
                    <option value="" className="bg-[#12131e] text-zinc-100">All Genres</option>
                    {(genres.length > 0 ? genres.map((g) => g.name) : availableGenres).map((g) => (
                      <option key={g} value={g} className="bg-[#12131e] text-zinc-100">
                        {g}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="min-w-0">
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    Mood
                  </label>
                  <select
                    aria-label="Filter by mood"
                    value={libraryFilters.mood}
                    onChange={(e) => setLibraryFilters({ mood: e.target.value as MoodFilter })}
                    className="min-h-[34px] w-full min-w-0 max-w-full rounded-xl border border-white/[0.09] bg-[#151624] px-2.5 py-1 text-xs font-medium text-zinc-100 outline-none transition hover:border-white/[0.16] focus:border-violet-400/60"
                  >
                    {MOOD_OPTIONS.map((m) => (
                      <option key={m} value={m} className="bg-[#12131e] text-zinc-100">
                        {m}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="min-w-0">
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    Codec
                  </label>
                  <select
                    aria-label="Filter by codec"
                    value={codecFilter ?? ""}
                    onChange={(e) => setCodecFilter(e.target.value || null)}
                    className="min-h-[34px] w-full min-w-0 max-w-full rounded-xl border border-white/[0.09] bg-[#151624] px-2.5 py-1 text-xs font-medium text-zinc-100 outline-none transition hover:border-white/[0.16] focus:border-violet-400/60"
                  >
                    <option value="" className="bg-[#12131e] text-zinc-100">All Codecs</option>
                    {availableCodecs.map((c) => (
                      <option key={c} value={c} className="bg-[#12131e] text-zinc-100">
                        {c.toUpperCase()}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="min-w-0">
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    Min Rating
                  </label>
                  <select
                    aria-label="Filter by minimum rating"
                    value={String(libraryFilters.minRating)}
                    onChange={(e) => setLibraryFilters({ minRating: Number(e.target.value) })}
                    className="min-h-[34px] w-full min-w-0 max-w-full rounded-xl border border-white/[0.09] bg-[#151624] px-2.5 py-1 text-xs font-medium text-zinc-100 outline-none transition hover:border-white/[0.16] focus:border-violet-400/60"
                  >
                    <option value="0" className="bg-[#12131e] text-zinc-100">Any Rating</option>
                    <option value="1" className="bg-[#12131e] text-zinc-100">1+ Stars</option>
                    <option value="2" className="bg-[#12131e] text-zinc-100">2+ Stars</option>
                    <option value="3" className="bg-[#12131e] text-zinc-100">3+ Stars</option>
                    <option value="4" className="bg-[#12131e] text-zinc-100">4+ Stars</option>
                    <option value="5" className="bg-[#12131e] text-zinc-100">5 Stars</option>
                  </select>
                </div>

                <div className="min-w-0">
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    Duration
                  </label>
                  <select
                    aria-label="Filter by duration"
                    value={durationFilter}
                    onChange={(e) => setDurationFilter(e.target.value as TrackDurationFilter)}
                    className="min-h-[34px] w-full min-w-0 max-w-full rounded-xl border border-white/[0.09] bg-[#151624] px-2.5 py-1 text-xs font-medium text-zinc-100 outline-none transition hover:border-white/[0.16] focus:border-violet-400/60"
                  >
                    <option value="any">Any Length</option>
                    <option value="short">Short (&lt; 2 min)</option>
                    <option value="standard">Standard (2–5 min)</option>
                    <option value="long">Long (5–10 min)</option>
                    <option value="epic">Epic (10+ min)</option>
                  </select>
                </div>

                <div className="min-w-0">
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    Play Status
                  </label>
                  <select
                    aria-label="Filter by play status"
                    value={playStatusFilter}
                    onChange={(e) => setPlayStatusFilter(e.target.value as TrackPlayStatusFilter)}
                    className="min-h-[34px] w-full min-w-0 max-w-full rounded-xl border border-white/[0.09] bg-[#151624] px-2.5 py-1 text-xs font-medium text-zinc-100 outline-none transition hover:border-white/[0.16] focus:border-violet-400/60"
                  >
                    <option value="any">Any Plays</option>
                    <option value="unplayed">Unplayed (0)</option>
                    <option value="played">Played (1+)</option>
                    <option value="heavy">Heavy Rotation (10+)</option>
                    <option value="recent30d">Added Last 30 Days</option>
                  </select>
                </div>

                <div className="min-w-0">
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    Musical Key
                  </label>
                  <select
                    aria-label="Filter by musical key"
                    value={camelotKeyFilter ?? ""}
                    onChange={(e) => setCamelotKeyFilter(e.target.value || null)}
                    className="min-h-[34px] w-full min-w-0 max-w-full rounded-xl border border-white/[0.09] bg-[#151624] px-2.5 py-1 text-xs font-medium text-zinc-100 outline-none transition hover:border-white/[0.16] focus:border-violet-400/60"
                  >
                    <option value="">All Keys</option>
                    {[
                      "1A","2A","3A","4A","5A","6A","7A","8A","9A","10A","11A","12A",
                      "1B","2B","3B","4B","5B","6B","7B","8B","9B","10B","11B","12B",
                    ].map((k) => (
                      <option key={k} value={k}>
                        Camelot {k}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="min-w-0">
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    Source
                  </label>
                  <select
                    aria-label="Filter by source"
                    value={sourceFilter}
                    onChange={(e) => setSourceFilter(e.target.value as "all" | TrackSource)}
                    className="min-h-[34px] w-full min-w-0 max-w-full rounded-xl border border-white/[0.09] bg-[#151624] px-2.5 py-1 text-xs font-medium text-zinc-100 outline-none transition hover:border-white/[0.16] focus:border-violet-400/60"
                  >
                    <option value="all">All Sources</option>
                    <option value="navidrome">Server / Navidrome</option>
                    <option value="downloaded">Downloaded</option>
                    <option value="local_private">Local Files</option>
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-1.5">
                  <div className="min-w-0">
                    <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                      BPM Min
                    </label>
                    <input
                      type="number"
                      placeholder="60"
                      value={libraryFilters.bpmMin ?? ""}
                      onChange={(e) => {
                        const n = Number(e.target.value);
                        setLibraryFilters({
                          bpmMin: e.target.value === "" || !Number.isFinite(n) ? undefined : n,
                        });
                      }}
                      className="min-h-[34px] w-full rounded-xl border border-white/[0.09] bg-white/[0.05] px-2 py-1 text-xs text-white placeholder-zinc-500 outline-none transition focus:border-violet-400/60 focus:bg-[#151624]"
                    />
                  </div>
                  <div className="min-w-0">
                    <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                      BPM Max
                    </label>
                    <input
                      type="number"
                      placeholder="180"
                      value={libraryFilters.bpmMax ?? ""}
                      onChange={(e) => {
                        const n = Number(e.target.value);
                        setLibraryFilters({
                          bpmMax: e.target.value === "" || !Number.isFinite(n) ? undefined : n,
                        });
                      }}
                      className="min-h-[34px] w-full rounded-xl border border-white/[0.09] bg-white/[0.05] px-2 py-1 text-xs text-white placeholder-zinc-500 outline-none transition focus:border-violet-400/60 focus:bg-[#151624]"
                    />
                  </div>
                </div>

                <div className="col-span-2 grid grid-cols-2 gap-1.5 sm:col-span-1">
                  <div className="min-w-0">
                    <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                      Year Min
                    </label>
                    <input
                      type="number"
                      placeholder="1990"
                      value={libraryFilters.yearMin ?? ""}
                      onChange={(e) => {
                        const n = Number(e.target.value);
                        setLibraryFilters({
                          yearMin: e.target.value === "" || !Number.isFinite(n) ? undefined : n,
                        });
                      }}
                      className="min-h-[34px] w-full rounded-xl border border-white/[0.09] bg-white/[0.05] px-2 py-1 text-xs text-white placeholder-zinc-500 outline-none transition focus:border-violet-400/60 focus:bg-[#151624]"
                    />
                  </div>
                  <div className="min-w-0">
                    <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                      Year Max
                    </label>
                    <input
                      type="number"
                      placeholder="2026"
                      value={libraryFilters.yearMax ?? ""}
                      onChange={(e) => {
                        const n = Number(e.target.value);
                        setLibraryFilters({
                          yearMax: e.target.value === "" || !Number.isFinite(n) ? undefined : n,
                        });
                      }}
                      className="min-h-[34px] w-full rounded-xl border border-white/[0.09] bg-white/[0.05] px-2 py-1 text-xs text-white placeholder-zinc-500 outline-none transition focus:border-violet-400/60 focus:bg-[#151624]"
                    />
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.07] pt-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setLibraryFilters({ starredOnly: !libraryFilters.starredOnly })}
                    className={`ui-pressable rounded-full border px-2.5 py-1 text-[11px] font-semibold ${
                      libraryFilters.starredOnly
                        ? "border-violet-400/55 bg-violet-500/20 text-violet-100"
                        : "border-white/[0.09] bg-white/[0.04] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200"
                    }`}
                  >
                    Starred
                  </button>
                  <button
                    type="button"
                    onClick={() => setLibraryFilters({ losslessOnly: !libraryFilters.losslessOnly })}
                    className={`ui-pressable rounded-full border px-2.5 py-1 text-[11px] font-semibold ${
                      libraryFilters.losslessOnly
                        ? "border-emerald-400/55 bg-emerald-500/20 text-emerald-100"
                        : "border-white/[0.09] bg-white/[0.04] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200"
                    }`}
                  >
                    Lossless
                  </button>
                  <button
                    type="button"
                    onClick={() => setHiResOnly((v) => !v)}
                    className={`ui-pressable rounded-full border px-2.5 py-1 text-[11px] font-semibold ${
                      hiResOnly
                        ? "border-amber-400/55 bg-amber-500/20 text-amber-100"
                        : "border-white/[0.09] bg-white/[0.04] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200"
                    }`}
                  >
                    Hi-Res 24-bit
                  </button>
                  <button
                    type="button"
                    onClick={() => setOfflineOnly((v) => !v)}
                    className={`ui-pressable rounded-full border px-2.5 py-1 text-[11px] font-semibold ${
                      offlineOnly
                        ? "border-sky-400/55 bg-sky-500/20 text-sky-100"
                        : "border-white/[0.09] bg-white/[0.04] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200"
                    }`}
                  >
                    Offline
                  </button>
                  <button
                    type="button"
                    onClick={() => setReplayGainOnly((v) => !v)}
                    className={`ui-pressable rounded-full border px-2.5 py-1 text-[11px] font-semibold ${
                      replayGainOnly
                        ? "border-fuchsia-400/55 bg-fuchsia-500/20 text-fuchsia-100"
                        : "border-white/[0.09] bg-white/[0.04] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200"
                    }`}
                  >
                    ReplayGain
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    resetLibraryFilters();
                    setCodecFilter(null);
                    setOfflineOnly(false);
                    setDurationFilter("any");
                    setPlayStatusFilter("any");
                    setCamelotKeyFilter(null);
                    setHiResOnly(false);
                    setReplayGainOnly(false);
                  }}
                  className="ui-pressable rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 text-[11px] font-semibold text-zinc-300 hover:bg-white/[0.12] hover:text-white"
                >
                  Reset
                </button>
              </div>
            </div>
          ) : undefined
        }
        filters={
          <>
            {mode !== "albums" && !(mode === "favorites" && favoritesTab !== "tracks") && (
              <>

                {trackDisplayMode === "table" && isCompactMobileList && selectMode && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectMode(false);
                      setSelectedIds(new Set());
                    }}
                    title="Exit multi-select"
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-violet-500/50 bg-violet-500/15 px-2.5 text-xs font-medium text-violet-200 transition"
                  >
                    <Check className="h-3.5 w-3.5" />
                    <span>Done</span>
                  </button>
                )}

                {trackDisplayMode === "table" && !isCompactMobileList && (
                  <div className="relative shrink-0">
                    <button
                      type="button"
                      onClick={() => setColumnsPopoverOpen((v) => !v)}
                      aria-expanded={columnsPopoverOpen}
                      title="Columns, Density & Clean Rows"
                      className={SUBPAGE_BTN_CLASS}
                    >
                      <Columns3 className="h-3.5 w-3.5" />
                      <span className="hidden @xl:inline">View</span>
                    </button>

                    {columnsPopoverOpen && (
                      <div className="fixed inset-x-4 top-28 z-50 mx-auto max-w-xs rounded-2xl border border-white/[0.12] bg-[#10111a]/97 p-3.5 shadow-2xl shadow-black/90 backdrop-blur-2xl sm:inset-auto sm:mx-0 sm:absolute sm:right-0 sm:top-full sm:mt-2 sm:w-72">
                        <div className="mb-2 flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-violet-300">
                          <span>Row Density</span>
                          <button
                            type="button"
                            onClick={() => setColumnsPopoverOpen(false)}
                            aria-label="Close view options"
                            className="flex min-h-[36px] min-w-[36px] items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/10 hover:text-white xl:min-h-[26px] xl:min-w-[26px]"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                        <div className="mb-3 grid grid-cols-3 gap-1 rounded-full border border-white/[0.08] bg-white/[0.04] p-1">
                          {(["compact", "comfortable", "spacious"] as UiDensity[]).map((d) => (
                            <button
                              key={d}
                              type="button"
                              onClick={() => setDensity(d)}
                              className={`min-h-[36px] rounded-full px-2 py-1 text-[11px] font-semibold capitalize transition xl:min-h-[28px] ${
                                density === d
                                  ? "bg-violet-500/30 text-white shadow-sm ring-1 ring-violet-400/50"
                                  : "text-zinc-400 hover:text-zinc-100"
                              }`}
                            >
                              {d}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => setCleanRowsDesktop((v) => !v)}
                          className={`mb-3.5 flex w-full items-center justify-between rounded-xl border px-2.5 py-2 text-[11px] font-medium transition ${
                            cleanRowsDesktop
                              ? "border-violet-400/40 bg-violet-500/15 text-violet-100"
                              : "border-white/[0.07] bg-white/[0.03] text-zinc-300 hover:border-white/[0.14] hover:bg-white/[0.06]"
                          }`}
                        >
                          <span>Clean Rows (Hide Checkboxes)</span>
                          <Check
                            className={`h-3.5 w-3.5 shrink-0 ${cleanRowsDesktop ? "text-violet-300 opacity-100" : "opacity-25"}`}
                          />
                        </button>
                        <div className="mb-2 text-[10px] font-bold uppercase tracking-wider text-violet-300">
                          Visible Columns
                        </div>
                        <div className="grid grid-cols-2 gap-1.5">
                          {ALL_COLUMN_ORDER.map((colId) => {
                            const checked = visibleColumns.includes(colId);
                            return (
                              <button
                                key={colId}
                                type="button"
                                onClick={() => toggleVisibleColumn(colId)}
                                className={`flex min-h-[38px] items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-left text-[11px] font-medium transition xl:min-h-[30px] ${
                                  checked
                                    ? "border-violet-400/40 bg-violet-500/20 text-violet-100"
                                    : "border-white/[0.06] bg-white/[0.03] text-zinc-400 hover:border-white/[0.12] hover:bg-white/[0.07] hover:text-zinc-100"
                                }`}
                              >
                                <Check
                                  className={`h-3 w-3 shrink-0 ${checked ? "text-violet-300 opacity-100" : "opacity-0"}`}
                                />
                                <span className="truncate">{COLUMN_DEFS[colId].label}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </>
        }
      />

      {/* Power Search Matched Lyrics Snippet Highlights (Gamify Full exclusive) */}
      {!IS_GAMIFY_LITE &&
        parsedPowerQuery &&
        parsedPowerQuery.lyricsPhrases.length > 0 &&
        filtered.length > 0 && (
          <div
            data-testid="library-lyrics-match-banner"
            className="space-y-1.5 rounded-2xl border border-violet-400/25 bg-violet-500/[0.08] px-3.5 py-2.5"
          >
            <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-violet-200">
              <span>
                Cached Lyrics Match for &ldquo;{parsedPowerQuery.lyricsPhrases.join(" · ")}&rdquo; (
                {filtered.length})
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {filtered.slice(0, 6).map((t) => {
                const snippet = findMatchingLyricSnippet(t, parsedPowerQuery.lyricsPhrases[0]);
                if (!snippet) return null;
                return (
                  <button
                    key={`lyr-${t.id}`}
                    type="button"
                    onClick={() => playTrack(t, filtered)}
                    className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-white/10 bg-black/25 px-2.5 py-1 text-left text-[11px] text-zinc-200 transition hover:border-violet-400/45 hover:bg-violet-500/20"
                  >
                    <span className="shrink-0 font-semibold text-white">{t.title}</span>
                    <span className="truncate italic text-violet-200/90">&ldquo;{snippet}&rdquo;</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

      {/* Active Offline Batch Download Progress */}
      {downloadProgress.active && (
        <div className="glass-card flex flex-wrap items-center justify-between gap-3 rounded-xl border border-violet-500/30 bg-violet-500/10 px-4 py-2.5 text-xs">
          <div className="min-w-0 flex-1">
            <div className="font-semibold text-violet-200">
              Downloading offline cache ({downloadProgress.completed}/{downloadProgress.total})
            </div>
            {downloadProgress.currentTrackTitle && (
              <div className="truncate text-[11px] text-zinc-300">
                {downloadProgress.currentTrackTitle}
              </div>
            )}
          </div>
          <div className="h-1.5 w-32 overflow-hidden rounded-full bg-white/10">
            <div
              className="h-full rounded-full bg-violet-400 transition-all"
              style={{
                width: `${
                  downloadProgress.total > 0
                    ? Math.round((downloadProgress.completed / downloadProgress.total) * 100)
                    : 0
                }%`,
              }}
            />
          </div>
          <button
            type="button"
            onClick={cancelDownloads}
            className="min-h-[44px] rounded-lg border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/20 xl:min-h-[32px] xl:py-1"
          >
            Cancel
          </button>
        </div>
      )}

      {/* Multi-Select Batch Action Toolbar */}
      {mode !== "albums" && selectedTracks.length > 0 && (
        <div className="glass-panel sticky top-0 z-30 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-violet-500/40 bg-[#171826]/95 px-3.5 py-2 text-xs shadow-xl">
          <span className="font-semibold text-violet-200">
            {selectedTracks.length} selected
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => selectedTracks[0] && playTrack(selectedTracks[0], selectedTracks)}
              className="inline-flex min-h-[44px] items-center gap-1 rounded-lg bg-violet-600 px-3 py-1.5 font-semibold text-white hover:bg-violet-500 xl:min-h-[30px] xl:px-2.5 xl:py-1"
            >
              <Play className="h-3 w-3 fill-current" /> Play
            </button>
            <button
              type="button"
              onClick={() => {
                for (let i = selectedTracks.length - 1; i >= 0; i--) {
                  playNext(selectedTracks[i]);
                }
              }}
              className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-white/10 bg-white/[0.06] px-3 py-1.5 text-zinc-200 hover:bg-white/[0.12] xl:min-h-[30px] xl:px-2.5 xl:py-1"
            >
              <ListStart className="h-3 w-3" /> Play Next
            </button>
            <button
              type="button"
              onClick={() => selectedTracks.forEach((t) => addToQueue(t))}
              className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-white/10 bg-white/[0.06] px-3 py-1.5 text-zinc-200 hover:bg-white/[0.12] xl:min-h-[30px] xl:px-2.5 xl:py-1"
            >
              <ListPlus className="h-3 w-3" /> Add to Queue
            </button>
            <div className="relative">
              <button
                type="button"
                onClick={() => setBatchPlaylistOpen((v) => !v)}
                className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-white/10 bg-white/[0.06] px-3 py-1.5 text-zinc-200 hover:bg-white/[0.12] xl:min-h-[30px] xl:px-2.5 xl:py-1"
              >
                <Plus className="h-3 w-3" /> Add to Playlist
              </button>
              {batchPlaylistOpen && (
                <div className="glass-panel absolute left-0 top-full z-40 mt-1.5 w-56 rounded-xl border border-white/10 bg-[#151621]/95 p-2 shadow-2xl">
                  {playlists.map((pl) => (
                    <button
                      key={pl.id}
                      type="button"
                      onClick={async () => {
                        await addTracksToPlaylist(
                          pl.id,
                          selectedTracks.map((t) => t.id)
                        );
                        setBatchPlaylistOpen(false);
                      }}
                      className="block min-h-[44px] w-full truncate rounded-md px-2 py-1.5 text-left text-xs text-zinc-200 hover:bg-violet-500/15 xl:min-h-0"
                    >
                      {pl.name}
                    </button>
                  ))}
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!batchPlaylistName.trim()) return;
                      await createServerPlaylist(
                        batchPlaylistName.trim(),
                        selectedTracks.map((t) => t.id)
                      );
                      setBatchPlaylistName("");
                      setBatchPlaylistOpen(false);
                    }}
                    className="mt-1 flex gap-1 border-t border-white/10 pt-1.5"
                  >
                    <input
                      type="text"
                      value={batchPlaylistName}
                      onChange={(e) => setBatchPlaylistName(e.target.value)}
                      placeholder="New playlist…"
                      className="min-h-[44px] min-w-0 flex-1 rounded bg-white/[0.05] px-2 py-1 text-[11px] text-white outline-none xl:min-h-0"
                    />
                    <button
                      type="submit"
                      className="min-h-[44px] min-w-[44px] rounded bg-violet-600 px-2 py-1 text-[11px] font-semibold text-white xl:min-h-0 xl:min-w-0"
                    >
                      Save
                    </button>
                  </form>
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => selectedTracks.forEach((t) => toggleStar(t.id))}
              className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-white/10 bg-white/[0.06] px-3 py-1.5 text-zinc-200 hover:bg-white/[0.12] xl:min-h-[30px] xl:px-2.5 xl:py-1"
            >
              <Heart className="h-3 w-3" /> Star
            </button>
            <button
              type="button"
              onClick={() => downloadTracksBatch(selectedTracks)}
              className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-white/10 bg-white/[0.06] px-3 py-1.5 text-zinc-200 hover:bg-white/[0.12] xl:min-h-[30px] xl:px-2.5 xl:py-1"
            >
              <Download className="h-3 w-3" /> Download Offline
            </button>
            {selectedTracks.some((t) => offlineTrackIds.includes(t.id)) && (
              <button
                type="button"
                onClick={() => {
                  void useEmifyStore
                    .getState()
                    .removeOfflineTracksBatch(selectedTracks.map((t) => t.id))
                    .then((removed) => {
                      if (removed > 0) {
                        notify(`Removed ${removed} track${removed === 1 ? "" : "s"} from offline cache`);
                      }
                    });
                }}
                className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-1.5 text-rose-200 hover:bg-rose-500/20 xl:min-h-[30px] xl:px-2.5 xl:py-1"
              >
                <Trash2 className="h-3 w-3" /> Remove Offline
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setSelectedIds(new Set());
                setLastAnchorIdx(null);
              }}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg px-3 py-1.5 text-zinc-400 hover:text-white xl:min-h-[30px] xl:min-w-0 xl:px-2 xl:py-1"
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {mode === "albums" ? (
        filteredAlbums.length === 0 ? (
          <div className="glass-panel rounded-xl px-6 py-14 text-center text-xs text-zinc-400">
            No albums match your search or genre filter.
          </div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(136px,1fr))] gap-4 @xl:grid-cols-[repeat(auto-fill,minmax(156px,1fr))]">
            {filteredAlbums.map((album) => {
              const albTracks = mergedTracks.filter(
                (t) => t.albumId === album.id || t.album === album.name
              );
              return (
                <div
                  key={album.id}
                  onClick={() => openAlbum(album)}
                  className="group relative flex cursor-pointer flex-col text-left"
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
                      aria-label={`Play ${album.name}`}
                      className="absolute bottom-2 right-2 flex h-9 w-9 shrink-0 aspect-square translate-y-1.5 items-center justify-center rounded-full bg-violet-500 text-white opacity-0 shadow-lg transition hover:scale-105 hover:bg-violet-400 group-hover:translate-y-0 group-hover:opacity-100"
                    >
                      <Play className="ml-0.5 h-4 w-4 fill-current" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setAlbumMenuId((cur) => (cur === album.id ? null : album.id));
                      }}
                      aria-label={`Album actions for ${album.name}`}
                      className="absolute right-2 top-2 flex h-7 w-7 shrink-0 aspect-square items-center justify-center rounded-full bg-black/60 text-zinc-200 opacity-0 backdrop-blur-md transition hover:bg-black/85 group-hover:opacity-100"
                    >
                      <MoreHorizontal className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="truncate text-[13px] font-semibold text-zinc-100">{album.name}</div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      openArtist(album.artist, album.artistId);
                    }}
                    className="truncate text-left text-xs text-zinc-400 hover:text-violet-300 hover:underline"
                  >
                    {album.artist}
                  </button>
                  {album.year && <div className="text-[11px] text-zinc-500">{album.year}</div>}

                  {albumMenuId === album.id && (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="glass-panel absolute right-1 top-10 z-30 w-44 rounded-xl border border-white/10 bg-[#151621]/95 p-1 text-xs shadow-2xl"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          loadAlbumAndPlay(album);
                          setAlbumMenuId(null);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-violet-500/15"
                      >
                        <Play className="h-3.5 w-3.5" /> Play Album
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (albTracks.length > 0) {
                            const shuffled = [...albTracks].sort(() => Math.random() - 0.5);
                            playTrack(shuffled[0], shuffled);
                          } else {
                            loadAlbumAndPlay(album);
                          }
                          setAlbumMenuId(null);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-violet-500/15"
                      >
                        <Shuffle className="h-3.5 w-3.5" /> Shuffle Album
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          albTracks.forEach((t) => addToQueue(t));
                          setAlbumMenuId(null);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-violet-500/15"
                      >
                        <ListPlus className="h-3.5 w-3.5" /> Add to Queue
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          downloadTracksBatch(albTracks);
                          setAlbumMenuId(null);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-violet-500/15"
                      >
                        <Download className="h-3.5 w-3.5" /> Download Album
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )
      ) : mode === "favorites" && favoritesTab === "albums" ? (
        favoriteAlbumsList.length === 0 ? (
          <div className="glass-panel rounded-xl px-6 py-14 text-center text-xs text-zinc-400">
            No favorited albums yet. Heart an album in Navidrome to see it here.
          </div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(136px,1fr))] gap-4 @xl:grid-cols-[repeat(auto-fill,minmax(156px,1fr))]">
            {favoriteAlbumsList.map((album) => (
              <div
                key={`fav-alb-${album.id}`}
                onClick={() => openAlbum(album)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setAlbumContextMenu({ x: e.clientX, y: e.clientY, album });
                }}
                className="group relative flex cursor-pointer flex-col text-left"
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
                    aria-label={`Album actions for ${album.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      const r = e.currentTarget.getBoundingClientRect();
                      setAlbumContextMenu({ x: r.right, y: r.bottom + 4, album });
                    }}
                    className="absolute right-2 top-2 flex h-7 w-7 shrink-0 aspect-square items-center justify-center rounded-full bg-black/60 text-zinc-200 opacity-0 backdrop-blur-md transition hover:bg-black/85 group-hover:opacity-100"
                  >
                    <MoreHorizontal className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      loadAlbumAndPlay(album);
                    }}
                    title="Play Album"
                    aria-label={`Play ${album.name}`}
                    className="absolute bottom-2 right-2 flex h-9 w-9 shrink-0 aspect-square translate-y-1.5 items-center justify-center rounded-full bg-violet-500 text-white opacity-0 shadow-lg transition hover:scale-105 hover:bg-violet-400 group-hover:translate-y-0 group-hover:opacity-100"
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
        )
      ) : mode === "favorites" && favoritesTab === "artists" ? (
        favoriteArtistsList.length === 0 ? (
          <div className="glass-panel rounded-xl px-6 py-14 text-center text-xs text-zinc-400">
            No favorited artists yet. Heart an artist in Navidrome to see them here.
          </div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(136px,1fr))] gap-4 @xl:grid-cols-[repeat(auto-fill,minmax(156px,1fr))]">
            {favoriteArtistsList.map((artist) => (
              <button
                key={`fav-art-${artist.id}`}
                type="button"
                onClick={() => openArtist(artist.name, artist.id)}
                className="group flex flex-col items-center text-center"
              >
                <div className="relative mb-2.5 aspect-square w-full max-w-[144px] overflow-hidden rounded-full bg-gradient-to-br from-violet-900/50 to-slate-900 ring-1 ring-white/10 transition group-hover:ring-violet-400/60">
                  {artist.coverArtUrl ? (
                    <img
                      src={artist.coverArtUrl}
                      alt={artist.name}
                      loading="lazy"
                      className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-3xl font-bold text-violet-300">
                      {artist.name.slice(0, 1).toUpperCase()}
                    </div>
                  )}
                </div>
                <div className="w-full truncate text-sm font-semibold text-zinc-100 group-hover:text-violet-300">
                  {artist.name}
                </div>
                <div className="text-xs text-zinc-500">
                  {artist.albumCount} {artist.albumCount === 1 ? "album" : "albums"}
                </div>
              </button>
            ))}
          </div>
        )
      ) : foldersMode ? (
        filtered.length === 0 ? (
          <div className="glass-panel rounded-xl px-6 py-14 text-center text-xs text-zinc-400">
            No tracks match your current filter.
          </div>
        ) : (
          <div
            data-testid="library-folders-tree"
            className="glass-panel rounded-2xl border border-white/[0.08] p-2.5 sm:p-3"
          >
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] pb-2">
              <div className="flex items-center gap-2">
                <FolderTree className="h-4 w-4 text-amber-300" />
                <span className="text-xs font-semibold text-zinc-200">
                  Folders ({filtered.length} track{filtered.length === 1 ? "" : "s"})
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    if (directoryTree) {
                      setExpandedFolders(new Set(collectDirectoryPaths(directoryTree)));
                    }
                  }}
                  className="rounded-md border border-white/[0.08] bg-white/[0.04] px-2 py-1 text-[10px] font-medium text-zinc-300 transition hover:text-white"
                >
                  Expand All
                </button>
                <button
                  type="button"
                  onClick={() => setExpandedFolders(new Set())}
                  className="rounded-md border border-white/[0.08] bg-white/[0.04] px-2 py-1 text-[10px] font-medium text-zinc-300 transition hover:text-white"
                >
                  Collapse All
                </button>
              </div>
            </div>
            <div className="max-h-[68vh] space-y-0.5 overflow-y-auto pr-1">
              {directoryTree &&
                Array.from(directoryTree.children.values())
                  .sort((a, b) => a.name.localeCompare(b.name))
                  .map((child) => renderDirectoryNode(child, 0))}
            </div>
          </div>
        )
      ) : trackDisplayMode === "shelf" ? (
        filtered.length === 0 ? (
          <div className="glass-panel rounded-xl px-6 py-14 text-center text-xs text-zinc-400">
            No tracks match your current filter.
          </div>
        ) : (
          <FavoriteTracksCanvas
            tracks={filtered}
            showDetails
            onPlayTrack={(track, list) => playTrack(track, list)}
            onContextMenuTrack={(track, x, y) =>
              setContextMenu({ x, y, tracks: [track], contextList: filtered })
            }
            onReachEnd={() => {
              if (mode === "tracks" && tracksHasMore && !loadingMoreTracks && letterFilter === "All") {
                void loadMoreTracks();
              }
            }}
          />
        )
      ) : trackDisplayMode === "grid" ? (
        filtered.length === 0 ? (
          <div className="glass-panel rounded-xl px-6 py-14 text-center text-xs text-zinc-400">
            No tracks match your current filter.
          </div>
        ) : (
          <>
          <div
            data-testid="track-card-grid"
            className="grid grid-cols-[repeat(auto-fill,minmax(136px,1fr))] gap-4 @xl:grid-cols-[repeat(auto-fill,minmax(156px,1fr))]"
          >
            {filtered.slice(0, visibleGridCount).map((track) => {
              const active = track.id === currentTrackId;
              return (
                <div
                  key={`grid-trk-${track.id}`}
                  onClick={() => playTrack(track, filtered)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setContextMenu({
                      x: e.clientX,
                      y: e.clientY,
                      tracks: [track],
                      contextList: filtered,
                    });
                  }}
                  className={`group relative flex cursor-pointer flex-col rounded-xl p-2 text-left transition hover:bg-white/[0.05] ${
                    active ? "bg-violet-500/[0.10] ring-1 ring-violet-400/35" : ""
                  }`}
                >
                  <div className="relative mb-2 aspect-square w-full overflow-hidden rounded-lg bg-white/[0.04] ring-1 ring-white/[0.07]">
                    <img
                      src={track.coverArtUrl}
                      alt={track.title}
                      loading="lazy"
                      className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
                    />
                    {active && (
                      <div className="absolute left-2 top-2 flex items-center gap-1 rounded-full bg-black/70 px-2 py-1 backdrop-blur-md">
                        <PlayingEqBars playing={isPlaying} />
                      </div>
                    )}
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
                          contextList: filtered,
                        });
                      }}
                      className="absolute right-2 top-2 flex h-7 w-7 shrink-0 aspect-square items-center justify-center rounded-full bg-black/60 text-zinc-200 opacity-0 backdrop-blur-md transition hover:bg-black/85 group-hover:opacity-100"
                    >
                      <MoreHorizontal className="h-3.5 w-3.5" />
                    </button>
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-end bg-gradient-to-t from-black/75 via-black/25 to-transparent p-2 opacity-0 transition group-hover:opacity-100">
                      <button
                        type="button"
                        aria-label={`Play ${track.title}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          playTrack(track, filtered);
                        }}
                        className="pointer-events-auto flex h-9 w-9 shrink-0 aspect-square items-center justify-center rounded-full bg-violet-500 text-white shadow-lg transition hover:scale-105 hover:bg-violet-400"
                      >
                        <Play className="ml-0.5 h-4 w-4 fill-current" />
                      </button>
                    </div>
                  </div>
                  <div
                    className={`truncate text-[13px] font-semibold ${
                      active ? "text-violet-300" : "text-zinc-100 group-hover:text-white"
                    }`}
                  >
                    {track.title}
                  </div>
                  <button
                    type="button"
                    data-touch-target="inline"
                    onClick={(e) => {
                      e.stopPropagation();
                      openArtist(track.artist, track.artistId);
                    }}
                    className="truncate text-left text-xs text-zinc-400 hover:text-violet-300 hover:underline"
                  >
                    {track.artist}
                  </button>
                  <div className="mt-0.5 flex items-center justify-between text-[10px] text-zinc-500">
                    <span className="truncate uppercase">{track.suffix || "FLAC"}</span>
                    <span className="tabular-nums">{formatTime(track.durationSecs)}</span>
                  </div>
                </div>
              );
            })}
          </div>
          {(visibleGridCount < filtered.length || (mode === "tracks" && tracksHasMore && letterFilter === "All")) && (
            <div ref={gridSentinelRef} className="flex items-center justify-center py-4 text-xs text-zinc-500">
              {loadingMoreTracks ? (
                <span className="inline-flex items-center gap-2 text-zinc-400">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-400" />
                  Loading more tracks…
                </span>
              ) : (
                <span>Showing {Math.min(visibleGridCount, filtered.length)} of {filtered.length}</span>
              )}
            </div>
          )}
          </>
        )
      ) : (
        <div className="glass-panel min-w-0 overflow-hidden rounded-xl">
          <div
            ref={scrollerRef}
            data-testid="library-virtual-scroller"
            data-allow-horizontal-scroll="true"
            tabIndex={0}
            onScroll={(e) => {
              const el = e.currentTarget as HTMLDivElement;
              setScrollTop(el.scrollTop);
              if (
                mode === "tracks" &&
                tracksHasMore &&
                !loadingMoreTracks &&
                letterFilter === "All" &&
                el.scrollTop + el.clientHeight >= el.scrollHeight - 600
              ) {
                void loadMoreTracks();
              }
            }}
            className={`relative h-[calc(100dvh-295px)] min-h-[360px] outline-none ${
              isCompactMobileList ? "overflow-y-auto overflow-x-hidden" : "overflow-auto"
            }`}
          >
            <div className={isCompactMobileList ? "w-full" : "min-w-fit"}>
              {/* Sticky Multi-Column Sort Header (Desktop/Tablet) */}
              {!isCompactMobileList && (
              <div
                role="row"
                style={{ gridTemplateColumns }}
                className="sticky top-0 z-20 grid items-center border-b border-white/[0.06] bg-[#14151e]/95 px-2 py-2.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400 backdrop-blur-md"
              >
                {showDesktopCheckboxes && (
                <div className="flex items-center justify-center">
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={filtered.length > 0 && selectedIds.size === filtered.length}
                    aria-label="Select all filtered tracks"
                    title="Select all filtered tracks"
                    onClick={() => {
                      if (filtered.length > 0 && selectedIds.size === filtered.length) {
                        setSelectedIds(new Set());
                      } else {
                        setSelectedIds(new Set(filtered.map((t) => t.id)));
                      }
                    }}
                    className="flex h-6 w-4 items-center justify-center rounded transition hover:bg-white/10"
                  >
                    <span
                      className={`h-4 w-1 rounded-full transition ${
                        filtered.length > 0 && selectedIds.size === filtered.length
                          ? "bg-violet-400 shadow-[0_0_8px_rgba(167,139,250,0.8)]"
                          : "bg-white/20 hover:bg-white/40"
                      }`}
                    />
                  </button>
                </div>
                )}

                {activeColumns.map((col) => {
                  const isPrimary = col.sortField && primarySortField === col.sortField;
                  const secondaryIdx = col.sortField
                    ? secondarySorts.findIndex((s) => s.field === col.sortField)
                    : -1;
                  const secondaryDir =
                    secondaryIdx >= 0 ? secondarySorts[secondaryIdx].direction : null;

                  if (!col.sortField) {
                    return (
                      <div
                        key={col.id}
                        className={`px-2 ${col.align === "right" ? "text-right" : "text-left"}`}
                      >
                        {col.label}
                      </div>
                    );
                  }

                  return (
                    <button
                      key={col.id}
                      type="button"
                      onClick={(e) => handleSortHeaderClick(col.sortField!, e.shiftKey)}
                      title={`Sort by ${col.label} (Shift+click for multi-column sort)`}
                      className={`flex items-center gap-1 px-2 text-left uppercase transition hover:text-white ${
                        col.align === "right" ? "justify-end" : ""
                      } ${isPrimary || secondaryIdx >= 0 ? "text-violet-300" : ""}`}
                    >
                      <span>{col.label}</span>
                      {isPrimary &&
                        (primarySortDir === "asc" ? (
                          <ArrowUp className="h-3 w-3" />
                        ) : (
                          <ArrowDown className="h-3 w-3" />
                        ))}
                      {secondaryIdx >= 0 && (
                        <span className="inline-flex items-center gap-0.5 text-[9px] text-violet-300">
                          {secondaryIdx + 2}
                          {secondaryDir === "asc" ? "↑" : "↓"}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
              )}

              {/* Virtualized Body */}
              {filtered.length === 0 ? (
                localOnlyMode && tracks.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
                    <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-violet-500/15 text-violet-300 ring-1 ring-violet-400/30">
                      <FolderPlus className="h-6 w-6" />
                    </div>
                    <div className="space-y-1">
                      <h3 className="text-sm font-semibold text-white">Your Local Library is empty</h3>
                      <p className="max-w-sm text-xs text-zinc-400">
                        Import audio files or an entire music folder from your device. Everything stays private and plays offline.
                      </p>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="inline-flex min-h-[38px] items-center gap-1.5 rounded-full bg-violet-600 px-4 py-1.5 text-xs font-semibold text-white shadow-lg shadow-violet-600/20 transition hover:bg-violet-500"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        Import Audio Files
                      </button>
                      <button
                        type="button"
                        onClick={handleAddFolderClick}
                        className="inline-flex min-h-[38px] items-center gap-1.5 rounded-full border border-white/[0.12] bg-white/[0.06] px-4 py-1.5 text-xs font-semibold text-zinc-100 transition hover:bg-white/[0.12]"
                      >
                        <FolderPlus className="h-3.5 w-3.5 text-violet-300" />
                        {hasNativeFolderLink ? "Link Music Folder (Zero-Copy)" : "Import Music Folder"}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="px-4 py-14 text-center text-xs text-zinc-500">
                    No tracks match your current filter. Click <strong>Add Local Music</strong> to import private audio files.
                  </div>
                )
              ) : (
                <div
                  style={{
                    height: filtered.length * rowHeight,
                    position: "relative",
                  }}
                >
                  {virtualRows.map((track, idx) => {
                    const rowIndex = startIndex + idx;
                    const active = track.id === currentTrackId;
                    const isSelected = selectedIds.has(track.id);
                    const isDownloading = Boolean(downloadingIds[track.id]);

                    if (isCompactMobileList) {
                      return (
                        <div
                          key={track.id}
                          data-testid="virtual-track-row"
                          data-track-id={track.id}
                          data-density={density}
                          style={{
                            position: "absolute",
                            top: 0,
                            left: 0,
                            right: 0,
                            height: rowHeight,
                            transform: `translateY(${rowIndex * rowHeight}px)`,
                          }}
                          className="border-b border-white/[0.04]"
                        >
                          <SwipeableTrackRow
                            track={track}
                            className="h-full rounded-none"
                            onLongPressContextMenu={(x, y) =>
                              setContextMenu({
                                x,
                                y,
                                tracks: [track],
                                contextList: filtered,
                                onSelectMultiple: () => {
                                  setSelectMode(true);
                                  handleRowSelection(track.id, rowIndex, { ctrlOrMeta: true });
                                },
                              })
                            }
                          >
                            <div
                              onClick={(e) => {
                                if ((e.target as HTMLElement)?.closest("button,input,a")) return;
                                if (selectMode) {
                                  handleRowSelection(track.id, rowIndex, { ctrlOrMeta: true });
                                  return;
                                }
                                playTrack(track, filtered);
                              }}
                              className={`flex h-full w-full items-center gap-2.5 px-2.5 text-xs transition active:bg-white/[0.06] ${
                                isSelected
                                  ? "bg-violet-500/[0.16]"
                                  : active
                                    ? "bg-violet-500/[0.09]"
                                    : ""
                              }`}
                            >
                              {selectMode && (
                                <input
                                  type="checkbox"
                                  aria-label={`Select ${track.title}`}
                                  checked={isSelected}
                                  onChange={() =>
                                    handleRowSelection(track.id, rowIndex, { ctrlOrMeta: true })
                                  }
                                  onClick={(e) => e.stopPropagation()}
                                  className="h-4 w-4 shrink-0 rounded accent-violet-500"
                                />
                              )}
                              <div className="relative h-9 w-9 shrink-0 overflow-hidden rounded-lg bg-white/[0.05] ring-1 ring-white/10">
                                <img
                                  src={track.coverArtUrl}
                                  alt={track.title}
                                  loading="lazy"
                                  className="h-full w-full object-cover"
                                />
                                {active && (
                                  <div className="absolute inset-0 flex items-center justify-center bg-black/55">
                                    <PlayingEqBars playing={isPlaying} />
                                  </div>
                                )}
                              </div>
                              <div className="min-w-0 flex-1">
                                <div
                                  className={`truncate text-[13px] font-medium ${
                                    active ? "text-violet-300" : "text-zinc-100"
                                  }`}
                                >
                                  {track.title}
                                </div>
                                <div className="truncate text-[11px] text-zinc-400">
                                  {track.artist}
                                  {track.album ? ` · ${track.album}` : ""}
                                </div>
                              </div>
                              {(isLongFormTrack(track) || (bookmarksByTrack.get(track.id)?.length ?? 0) > 0) && (
                                <button
                                  type="button"
                                  aria-label={`Bookmarks for ${track.title}`}
                                  title="Long-form Bookmarks"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setBookmarkModalTrack(track);
                                    setBookmarkLabelInput("");
                                  }}
                                  className={`flex h-7 shrink-0 items-center gap-0.5 rounded-full px-1.5 text-[10px] transition ${
                                    (bookmarksByTrack.get(track.id)?.length ?? 0) > 0
                                      ? "bg-amber-500/20 text-amber-300"
                                      : "text-zinc-400 hover:bg-white/10 hover:text-white"
                                  }`}
                                >
                                  <Bookmark className="h-3.5 w-3.5" />
                                  {(bookmarksByTrack.get(track.id)?.length ?? 0) > 0 && (
                                    <span>{bookmarksByTrack.get(track.id)!.length}</span>
                                  )}
                                </button>
                              )}
                              <span className="shrink-0 text-[11px] tabular-nums text-zinc-500">
                                {formatTime(track.durationSecs)}
                              </span>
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
                                    contextList: filtered,
                                    onSelectMultiple: () => {
                                      setSelectMode(true);
                                      handleRowSelection(track.id, rowIndex, { ctrlOrMeta: true });
                                    },
                                  });
                                }}
                                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/10 hover:text-white"
                              >
                                <MoreVertical className="h-4 w-4" />
                              </button>
                            </div>
                          </SwipeableTrackRow>
                        </div>
                      );
                    }

                    return (
                      <div
                        key={track.id}
                        data-testid="virtual-track-row"
                        data-track-id={track.id}
                        data-density={density}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          right: 0,
                          height: rowHeight,
                          transform: `translateY(${rowIndex * rowHeight}px)`,
                          gridTemplateColumns,
                        }}
                        onClick={(e) => {
                          if (e.shiftKey || e.ctrlKey || e.metaKey) {
                            handleRowSelection(track.id, rowIndex, {
                              shiftKey: e.shiftKey,
                              ctrlOrMeta: e.ctrlKey || e.metaKey,
                            });
                            return;
                          }
                          if (
                            typeof window !== "undefined" &&
                            (window.innerWidth < 768 ||
                              window.matchMedia?.("(pointer: coarse)")?.matches) &&
                            !(e.target as HTMLElement)?.closest("button,input,a,select")
                          ) {
                            playTrack(track, filtered);
                          }
                        }}
                        onDoubleClick={() => playTrack(track, filtered)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          const targetTracks =
                            selectedIds.has(track.id) && selectedTracks.length > 1
                              ? selectedTracks
                              : [track];
                          setContextMenu({
                            x: e.clientX,
                            y: e.clientY,
                            tracks: targetTracks,
                            contextList: filtered,
                            onSelectMultiple: () => {
                              setCleanRowsDesktop(false);
                              handleRowSelection(track.id, rowIndex, { ctrlOrMeta: true });
                            },
                          });
                        }}
                        className={`group grid items-center border-b border-white/[0.04] px-2 text-xs transition hover:bg-white/[0.045] ${
                          isSelected
                            ? "rounded-lg bg-violet-500/[0.13] ring-1 ring-inset ring-violet-500/80"
                            : active
                              ? "bg-violet-500/[0.09]"
                              : ""
                        }`}
                      >
                        {showDesktopCheckboxes && (
                        <div className="flex items-center justify-center">
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={isSelected}
                            aria-label={`Select ${track.title}`}
                            title={isSelected ? "Deselect track" : "Select track"}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (e.shiftKey) {
                                handleRowSelection(track.id, rowIndex, { shiftKey: true });
                              } else {
                                handleRowSelection(track.id, rowIndex, { ctrlOrMeta: true });
                              }
                            }}
                            className="flex h-7 w-4 items-center justify-center rounded transition hover:bg-white/10"
                          >
                            <span
                              className={`w-1 rounded-full transition-all ${
                                isSelected
                                  ? "h-5 bg-violet-400 shadow-[0_0_8px_rgba(167,139,250,0.85)]"
                                  : "h-3.5 bg-white/15 opacity-50 group-hover:bg-white/35 group-hover:opacity-100"
                              }`}
                            />
                          </button>
                        </div>
                        )}

                        {activeColumns.map((col) => {
                          switch (col.id) {
                            case "index":
                              return (
                                <div key={col.id} className="px-2">
                                  <button
                                    type="button"
                                    onPointerDown={(e) => {
                                      if (e.button !== 0) return;
                                      playLongPressFiredRef.current = false;
                                      clearPlayLongPress();
                                      playLongPressTimerRef.current = window.setTimeout(() => {
                                        playLongPressTimerRef.current = null;
                                        playLongPressFiredRef.current = true;
                                        void startTrackRadio(track);
                                      }, 500);
                                    }}
                                    onPointerUp={clearPlayLongPress}
                                    onPointerLeave={clearPlayLongPress}
                                    onPointerCancel={clearPlayLongPress}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      if (playLongPressFiredRef.current) {
                                        playLongPressFiredRef.current = false;
                                        return;
                                      }
                                      playTrack(track, filtered);
                                    }}
                                    title="Play (Hold for Endless Queue)"
                                    aria-label={`Play ${track.title}`}
                                    className="flex h-6 w-6 items-center justify-center rounded text-zinc-400 hover:bg-white/10 hover:text-white"
                                  >
                                    {active ? (
                                      <span className="group-hover:hidden">
                                        <PlayingEqBars playing={isPlaying} />
                                      </span>
                                    ) : (
                                      <span className="tabular-nums group-hover:hidden">
                                        {rowIndex + 1}
                                      </span>
                                    )}
                                    <Play className="hidden h-3.5 w-3.5 fill-current group-hover:block" />
                                  </button>
                                </div>
                              );
                            case "title":
                              return (
                                <div key={col.id} className="min-w-0 overflow-hidden px-2">
                                  <div className="flex min-w-0 items-center gap-2.5">
                                    {density !== "compact" && (
                                      <img
                                        src={track.coverArtUrl}
                                        alt={track.title}
                                        className="h-8 w-8 shrink-0 rounded object-cover"
                                      />
                                    )}
                                    <div className="min-w-0 flex-1 overflow-hidden">
                                      <div
                                        className={`truncate font-medium ${
                                          active ? "text-violet-300" : "text-zinc-100"
                                        }`}
                                      >
                                        {track.title}
                                      </div>
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          openArtist(track.artist, track.artistId);
                                        }}
                                        className="block max-w-full truncate text-left text-[11px] text-zinc-500 hover:text-zinc-300 hover:underline"
                                      >
                                        {track.artist}
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              );
                            case "artist":
                              return (
                                <div key={col.id} className="min-w-0 overflow-hidden px-2 text-zinc-300">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      openArtist(track.artist, track.artistId);
                                    }}
                                    className="block max-w-full truncate text-left hover:text-violet-300 hover:underline"
                                  >
                                    {track.artist}
                                  </button>
                                </div>
                              );
                            case "album":
                              return (
                                <div key={col.id} className="min-w-0 overflow-hidden px-2 text-zinc-400">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      const alb = mergedAlbums.find(
                                        (a) => a.id === track.albumId || a.name === track.album
                                      );
                                      if (alb) openAlbum(alb);
                                    }}
                                    className="block max-w-full truncate text-left hover:text-violet-300 hover:underline"
                                  >
                                    {track.album}
                                  </button>
                                </div>
                              );
                            case "source":
                              return (
                                <div
                                  key={col.id}
                                  className="group/src relative flex h-7 items-center px-2"
                                >
                                  <div
                                    className={`transition-opacity ${
                                      isDownloading
                                        ? "opacity-0 pointer-events-none"
                                        : "group-hover/src:opacity-0 group-hover/src:pointer-events-none group-focus-within/src:opacity-0"
                                    }`}
                                  >
                                    {track.source === "navidrome" && (
                                      <span className="inline-flex items-center gap-1 rounded bg-sky-500/12 px-2 py-0.5 text-[10px] font-medium text-sky-300">
                                        <Cloud className="h-3 w-3" /> Navidrome
                                      </span>
                                    )}
                                    {track.source === "downloaded" &&
                                      (manualOfflineSet.has(track.id) || track.offlineOrigin === "manual" ? (
                                        <span className="inline-flex items-center gap-1 rounded bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                                          <CheckCircle2 className="h-3 w-3" /> Downloaded
                                        </span>
                                      ) : (
                                        <span className="inline-flex items-center gap-1 rounded bg-sky-500/12 px-2 py-0.5 text-[10px] font-medium text-sky-300">
                                          <Database className="h-3 w-3" /> Cached
                                        </span>
                                      ))}
                                    {track.source === "local_private" && (
                                      <span className="inline-flex items-center gap-1 rounded bg-amber-500/12 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                                        <FolderLock className="h-3 w-3" /> Local
                                      </span>
                                    )}
                                  </div>
                                  <div
                                    className={`absolute inset-y-0 left-2 flex items-center gap-1 transition-opacity ${
                                      isDownloading
                                        ? "opacity-100"
                                        : "opacity-0 group-hover/src:opacity-100 group-focus-within/src:opacity-100"
                                    }`}
                                  >
                                    <OfflineStatusControl
                                      track={track}
                                      isOffline={offlineSet.has(track.id) || track.source === "downloaded"}
                                      isManual={manualOfflineSet.has(track.id) || track.offlineOrigin === "manual"}
                                      isDownloading={isDownloading}
                                      stopPropagation
                                      downloadTitle="Download for Offline Playback"
                                    />
                                    {track.source === "local_private" && (
                                      <>
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            uploadLocalTrack(track.id);
                                          }}
                                          title="Upload local track to Navidrome via Gamify Connect"
                                          className="inline-flex items-center gap-1 rounded bg-violet-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-violet-300 hover:bg-violet-500/30"
                                        >
                                          <CloudUpload className="h-3 w-3" />
                                        </button>
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            removeLocalTrack(track.id);
                                          }}
                                          title="Remove from local private library"
                                          className="rounded p-1 text-zinc-500 hover:bg-white/10 hover:text-rose-300"
                                        >
                                          <Trash2 className="h-3.5 w-3.5" />
                                        </button>
                                      </>
                                    )}
                                  </div>
                                </div>
                              );
                            case "codec":
                              return (
                                <div
                                  key={col.id}
                                  className="truncate px-2 font-mono text-[11px] text-zinc-400"
                                >
                                  {(track.suffix || "flac").toUpperCase()}{" "}
                                  {track.sampleRateHz ? `· ${track.sampleRateHz}` : ""}
                                </div>
                              );
                            case "bpm":
                              return (
                                <div
                                  key={col.id}
                                  className="px-2 text-right font-mono text-[11px] tabular-nums text-zinc-400"
                                >
                                  {track.bpm ?? "—"}
                                </div>
                              );
                            case "year":
                              return (
                                <div
                                  key={col.id}
                                  className="px-2 text-right tabular-nums text-zinc-400"
                                >
                                  {track.year ?? "—"}
                                </div>
                              );
                            case "plays":
                              return (
                                <div
                                  key={col.id}
                                  className="px-2 text-right tabular-nums text-zinc-400"
                                >
                                  {track.plays ?? 0}
                                </div>
                              );
                            case "rating":
                              return (
                                <div key={col.id} className="px-2">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setTrackRating(track.id, ((track.rating ?? 0) % 5) + 1);
                                    }}
                                    title={`Rating: ${track.rating ?? 0}/5`}
                                    className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-zinc-400 hover:bg-white/10 hover:text-violet-300"
                                  >
                                    <Star
                                      className={`h-3 w-3 ${
                                        (track.rating ?? 0) > 0
                                          ? "fill-violet-400 text-violet-400"
                                          : ""
                                      }`}
                                    />
                                    <span>{track.rating ?? 0}</span>
                                  </button>
                                </div>
                              );
                            case "duration":
                              return (
                                <div
                                  key={col.id}
                                  className="px-2 text-right tabular-nums text-zinc-400"
                                >
                                  {formatTime(track.durationSecs)}
                                </div>
                              );
                            case "actions":
                              return (
                                <div key={col.id} className="px-1.5">
                                  <div className="flex items-center justify-end gap-0.5">
                                    {!activeColumns.some((c) => c.id === "source") && (
                                      <OfflineStatusControl
                                        track={track}
                                        isOffline={offlineSet.has(track.id) || track.source === "downloaded"}
                                        isManual={manualOfflineSet.has(track.id) || track.offlineOrigin === "manual"}
                                        isDownloading={isDownloading}
                                        stopPropagation
                                        showPinButtonWhenCached={false}
                                        downloadTitle="Download for Offline Playback"
                                      />
                                    )}
                                    {(isLongFormTrack(track) ||
                                      (bookmarksByTrack.get(track.id)?.length ?? 0) > 0) && (
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setBookmarkModalTrack(track);
                                          setBookmarkLabelInput("");
                                        }}
                                        title="Timestamped Bookmarks"
                                        aria-label={`Bookmarks for ${track.title}`}
                                        className={`inline-flex items-center gap-0.5 rounded p-1 text-[10px] transition ${
                                          (bookmarksByTrack.get(track.id)?.length ?? 0) > 0
                                            ? "bg-amber-500/15 text-amber-300 hover:bg-amber-500/25"
                                            : "text-zinc-400 hover:bg-white/10 hover:text-amber-300"
                                        }`}
                                      >
                                        <Bookmark className="h-3.5 w-3.5" />
                                        {(bookmarksByTrack.get(track.id)?.length ?? 0) > 0 && (
                                          <span className="tabular-nums">
                                            {bookmarksByTrack.get(track.id)!.length}
                                          </span>
                                        )}
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        playNext(track);
                                      }}
                                      title="Play Next"
                                      aria-label={`Play ${track.title} next`}
                                      className="rounded p-1 text-zinc-400 transition hover:bg-white/10 hover:text-emerald-300"
                                    >
                                      <ListStart className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        addToQueue(track);
                                      }}
                                      title="Add to Queue"
                                      aria-label={`Add ${track.title} to queue`}
                                      className="rounded p-1 text-zinc-400 transition hover:bg-white/10 hover:text-violet-300"
                                    >
                                      <ListPlus className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        toggleStar(track.id);
                                      }}
                                      title="Favorite"
                                      aria-label={track.starred ? `Unfavorite ${track.title}` : `Favorite ${track.title}`}
                                      className="rounded p-1 text-zinc-400 transition hover:bg-white/10 hover:text-white"
                                    >
                                      <Heart
                                        className={`h-3.5 w-3.5 ${
                                          track.starred ? "fill-violet-400 text-violet-400" : ""
                                        }`}
                                      />
                                    </button>
                                    <button
                                      type="button"
                                      aria-label={`More actions for ${track.title}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        const rect = e.currentTarget.getBoundingClientRect();
                                        setContextMenu({
                                          x: rect.left,
                                          y: rect.bottom + 4,
                                          tracks: [track],
                                          contextList: filtered,
                                        });
                                      }}
                                      className="rounded p-1 text-zinc-400 transition hover:bg-white/10 hover:text-white"
                                    >
                                      <MoreVertical className="h-3.5 w-3.5" />
                                    </button>
                                  </div>
                                </div>
                              );
                          }
                        })}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {mode !== "albums" && currentTrack && isLongFormTrack(currentTrack) && (
        <section
          data-testid="longform-bookmark-bar"
          className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-400/25 bg-amber-500/[0.06] px-3 py-2"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Bookmark className="h-4 w-4 shrink-0 text-amber-300" />
            <div className="min-w-0">
              <div className="truncate text-xs font-semibold text-white">
                {currentTrack.title}
              </div>
              <div className="text-[11px] tabular-nums text-amber-200/80">
                Long-form playback · {formatBookmarkTime(currentTime)} /{" "}
                {formatBookmarkTime(currentTrack.durationSecs)}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => handleSaveTrackBookmark(currentTrack, currentTime)}
              className="inline-flex h-7 items-center gap-1 rounded-lg bg-amber-500 px-2.5 text-[11px] font-semibold text-black transition hover:bg-amber-400"
            >
              <Bookmark className="h-3 w-3" />
              Save @ {formatBookmarkTime(currentTime)}
            </button>
            <button
              type="button"
              onClick={() => {
                setBookmarkModalTrack(currentTrack);
                setBookmarkLabelInput("");
              }}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-amber-400/35 bg-amber-500/15 px-2.5 text-[11px] font-medium text-amber-200 transition hover:bg-amber-500/25"
            >
              Bookmarks ({bookmarksByTrack.get(currentTrack.id)?.length ?? 0})
            </button>
          </div>
        </section>
      )}

      {mode === "tracks" && tracksHasMore && !foldersMode && trackDisplayMode === "table" && letterFilter === "All" && (
        <div className="flex justify-center pt-2">
          <button
            type="button"
            onClick={() => void loadMoreTracks()}
            disabled={loadingMoreTracks}
            className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-white/[0.06] px-5 py-2 text-xs font-semibold text-zinc-200 transition hover:bg-white/[0.12] disabled:opacity-50"
          >
            {loadingMoreTracks ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-400" />
                Loading more tracks…
              </>
            ) : (
              "Load More Tracks"
            )}
          </button>
        </div>
      )}

      {bookmarkModalTrack && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Bookmarks for ${bookmarkModalTrack.title}`}
          onClick={() => setBookmarkModalTrack(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="glass-panel w-full max-w-md rounded-2xl border border-white/12 bg-[#141520]/95 p-4 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-2 border-b border-white/[0.08] pb-3">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-sm font-bold text-white">
                  <Bookmark className="h-4 w-4 text-amber-300" />
                  <span className="truncate">{bookmarkModalTrack.title}</span>
                </div>
                <p className="mt-0.5 truncate text-xs text-zinc-400">
                  {bookmarkModalTrack.artist} · {formatBookmarkTime(bookmarkModalTrack.durationSecs)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setBookmarkModalTrack(null)}
                aria-label="Close bookmarks"
                className="rounded-lg p-1 text-zinc-400 transition hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                const pos = currentTrackId === bookmarkModalTrack.id ? currentTime : 0;
                handleSaveTrackBookmark(bookmarkModalTrack, pos, bookmarkLabelInput);
                setBookmarkLabelInput("");
              }}
              className="mt-3 flex items-center gap-2"
            >
              <input
                type="text"
                value={bookmarkLabelInput}
                onChange={(e) => setBookmarkLabelInput(e.target.value)}
                placeholder="Bookmark note (optional)…"
                className="h-8 min-w-0 flex-1 rounded-lg border border-white/10 bg-white/[0.05] px-2.5 text-xs text-white placeholder-zinc-500 outline-none focus:border-amber-400/50"
              />
              <button
                type="submit"
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-amber-500 px-3 text-xs font-semibold text-black transition hover:bg-amber-400"
              >
                <Bookmark className="h-3 w-3" />
                Save @{" "}
                {formatBookmarkTime(
                  currentTrackId === bookmarkModalTrack.id ? currentTime : 0
                )}
              </button>
            </form>

            <div className="mt-3 max-h-60 space-y-1.5 overflow-y-auto">
              {(bookmarksByTrack.get(bookmarkModalTrack.id) ?? []).length === 0 ? (
                <p className="py-6 text-center text-xs text-zinc-500">
                  No bookmarks saved yet for this track.
                </p>
              ) : (
                (bookmarksByTrack.get(bookmarkModalTrack.id) ?? []).map((bm) => (
                  <div
                    key={bm.id}
                    className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-white/[0.03] px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-amber-300">
                          {formatBookmarkTime(bm.positionSec)}
                        </span>
                        <span className="truncate text-xs font-medium text-zinc-100">
                          {bm.label}
                        </span>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          handleResumeTrackBookmark(bookmarkModalTrack, bm.positionSec);
                          setBookmarkModalTrack(null);
                        }}
                        className="inline-flex h-7 items-center gap-1 rounded-lg bg-violet-600 px-2.5 text-[11px] font-semibold text-white transition hover:bg-violet-500"
                      >
                        <Play className="h-3 w-3 fill-current" />
                        Resume
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRemoveTrackBookmark(bookmarkModalTrack.id, bm.id)}
                        aria-label={`Remove bookmark ${bm.label}`}
                        className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      <ContextMenu state={contextMenu} onClose={() => setContextMenu(null)} />
      <AlbumContextMenu state={albumContextMenu} onClose={() => setAlbumContextMenu(null)} />
    </div>
  );
}
