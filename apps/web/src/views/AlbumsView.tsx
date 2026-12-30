import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import {
  Disc3,
  Grid,
  Infinity as InfinityIcon,
  Layers,
  List,
  ListPlus,
  Loader2,
  MoreHorizontal,
  Play,
  RefreshCw,
  Share2,
} from "lucide-react";
import { AlbumCdShelf } from "../components/AlbumCdShelf";
import { AlbumContextMenu, type AlbumContextMenuState } from "../components/AlbumContextMenu";
import {
  SUBPAGE_BTN_CLASS,
  SUBPAGE_ICON_BTN_CLASS,
  SUBPAGE_PRIMARY_ICON_BTN_CLASS,
  SUBPAGE_SELECT_CLASS,
  SubpageToolbar,
} from "../components/SubpageToolbar";
import type { AlbumListType } from "../lib/subsonic";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { isThinViewEnabled, thinQueryAlbumsPage } from "../lib/thinViewBridge";
import { setSyncedSort } from "../lib/uiPrefsSync";
import { groupAlbumEditions } from "../lib/libraryTools";
import type { Track } from "../types/music";
import { getActiveSubsonicClient } from "../store/clientContext";
import { computeTotalAlbumCount } from "../store/slices/catalogSlice";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Album } from "../types/music";

const ALBUM_RENDER_BATCH = 60;

const FEISHIN_ALBUM_SORTS: { value: AlbumListType; label: string }[] = [
  { value: "newest", label: "Recently Added" },
  { value: "alphabeticalByName", label: "Name (A–Z)" },
  { value: "alphabeticalByArtist", label: "Artist (A–Z)" },
  { value: "frequent", label: "Most Played" },
  { value: "recent", label: "Recently Played" },
  { value: "highest", label: "Highest Rated" },
  { value: "starred", label: "Favorites" },
  { value: "random", label: "Random" },
];

export function AlbumsView() {
  const albums = useEmifyStore((s) => s.albums);
  const artists = useEmifyStore((s) => s.artists);
  const tracks = useEmifyStore((s) => s.tracks);
  const storeTotalAlbumCount = useEmifyStore((s) => s.totalAlbumCount);
  const thinViewActive = useEmifyStore((s) => s.thinViewActive);
  const getCatalogServerKey = useEmifyStore((s) => s.getCatalogServerKey);
  const genres = useEmifyStore((s) => s.genres);
  const albumListType = useEmifyStore((s) => s.albumListType);
  const albumListGenre = useEmifyStore((s) => s.albumListGenre);
  const albumsHasMore = useEmifyStore((s) => s.albumsHasMore);
  const loadingAlbums = useEmifyStore((s) => s.loadingAlbums);
  const searchQuery = useEmifyStore((s) => s.searchQuery);
  const demoMode = useEmifyStore((s) => s.serverConfig.demoMode);

  const setSearchQuery = useEmifyStore((s) => s.setSearchQuery);
  const loadAlbums = useEmifyStore((s) => s.loadAlbums);
  const refreshAlbums = useEmifyStore((s) => s.refreshAlbums);
  const openAlbum = useEmifyStore((s) => s.openAlbum);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const loadAlbumAndPlay = useEmifyStore((s) => s.loadAlbumAndPlay);
  const startRadio = useEmifyStore((s) => s.startRadio);
  const addToQueue = useEmifyStore((s) => s.addToQueue);
  const displayMode = useEmifyStore((s) => s.pageLayouts.albums);
  const setPageLayout = useEmifyStore((s) => s.setPageLayout);

  const deferredSearch = useDeferredValue(searchQuery);
  const [albumMenu, setAlbumMenu] = useState<AlbumContextMenuState | null>(null);
  const [letterFilter, setLetterFilter] = useState<string>("All");
  const [decadeFilter, setDecadeFilter] = useState<string>("");
  const [groupEditions, setGroupEditions] = useState<boolean>(() => {
    if (IS_GAMIFY_LITE || typeof localStorage === "undefined") return false;
    try {
      const saved = localStorage.getItem("emify_albums_group_editions_v1");
      return saved === null ? true : saved === "true";
    } catch {
      return true;
    }
  });
  const [letterAlbums, setLetterAlbums] = useState<Album[]>([]);
  const [loadingLetter, setLoadingLetter] = useState(false);
  const [renderCount, setRenderCount] = useState(ALBUM_RENDER_BATCH);
  const [thinPageAlbums, setThinPageAlbums] = useState<Album[]>([]);
  const [thinPageTotal, setThinPageTotal] = useState<number>(0);
  const letterCacheRef = useRef<Map<string, Album[]>>(new Map());
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!thinViewActive || demoMode || !isThinViewEnabled()) {
      setThinPageAlbums([]);
      setThinPageTotal(0);
      return;
    }
    let cancelled = false;
    void thinQueryAlbumsPage(getCatalogServerKey(), {
      query: deferredSearch.trim() || undefined,
      sort: albumListType,
      offset: 0,
      limit: Math.max(renderCount + ALBUM_RENDER_BATCH, 120),
    })
      .then((res) => {
        if (!cancelled) {
          setThinPageAlbums(res.albums);
          setThinPageTotal(res.total);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [thinViewActive, demoMode, deferredSearch, albumListType, renderCount, getCatalogServerKey]);

  // Dynamically fetch albums starting with the chosen A–Z bookshelf letter from Navidrome
  useEffect(() => {
    if (letterFilter === "All" || letterFilter === "#") {
      setLetterAlbums([]);
      setLoadingLetter(false);
      return;
    }
    const cached = letterCacheRef.current.get(letterFilter);
    if (cached) {
      setLetterAlbums(cached);
      return;
    }
    const client = getActiveSubsonicClient();
    if (demoMode || !client) {
      setLetterAlbums([]);
      return;
    }
    let cancelled = false;
    setLoadingLetter(true);
    void client
      .search(letterFilter, { albumCount: 250, songCount: 0, artistCount: 0 })
      .then((res) => {
        if (cancelled) return;
        const matching = res.albums.filter((a) =>
          a.name.trim().toUpperCase().startsWith(letterFilter)
        );
        letterCacheRef.current.set(letterFilter, matching);
        setLetterAlbums(matching);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingLetter(false);
      });
    return () => {
      cancelled = true;
    };
  }, [letterFilter, demoMode]);

  // Reset progressive render window whenever filters or sort change
  useEffect(() => {
    setRenderCount(ALBUM_RENDER_BATCH);
  }, [letterFilter, decadeFilter, albumListGenre, albumListType, deferredSearch, displayMode]);

  const visibleAlbums = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    // Merge local albums with dynamically fetched letter-shelf albums
    const seen = new Set<string>();
    const combined: Album[] = [];
    for (const a of [...albums, ...thinPageAlbums, ...letterAlbums]) {
      if (!seen.has(a.id)) {
        seen.add(a.id);
        combined.push(a);
      }
    }

    let list = combined.filter((a) => {
      if (letterFilter === "#") {
        if (/^[a-z]/i.test(a.name.trim())) return false;
      } else if (letterFilter !== "All") {
        if (!a.name.trim().toUpperCase().startsWith(letterFilter)) return false;
      }
      if (albumListGenre && demoMode && a.genre?.toLowerCase() !== albumListGenre.toLowerCase()) {
        return false;
      }
      if (decadeFilter) {
        const y = a.year ?? 0;
        if (decadeFilter === "2020s" && y < 2020) return false;
        if (decadeFilter === "2010s" && (y < 2010 || y > 2019)) return false;
        if (decadeFilter === "2000s" && (y < 2000 || y > 2009)) return false;
        if (decadeFilter === "1990s" && (y < 1990 || y > 1999)) return false;
        if (decadeFilter === "classic" && (y === 0 || y >= 1990)) return false;
      }
      if (!q) return true;
      return (
        a.name.toLowerCase().includes(q) ||
        a.artist.toLowerCase().includes(q) ||
        (a.genre?.toLowerCase().includes(q) ?? false) ||
        (a.year !== undefined && String(a.year).includes(q))
      );
    });

    if (letterFilter !== "All") {
      list = [...list].sort((a, b) => a.name.localeCompare(b.name));
    } else if (demoMode) {
      list = [...list].sort((a, b) => {
        if (albumListType === "alphabeticalByName") return a.name.localeCompare(b.name);
        if (albumListType === "alphabeticalByArtist") return a.artist.localeCompare(b.artist);
        if (albumListType === "newest") return (b.year ?? 0) - (a.year ?? 0);
        return 0;
      });
    }

    return list;
  }, [albums, letterAlbums, letterFilter, decadeFilter, albumListGenre, albumListType, demoMode, deferredSearch]);

  const tracksByAlbumId = useMemo(() => {
    const map = new Map<string, Track[]>();
    if (IS_GAMIFY_LITE || !groupEditions) return map;
    for (const t of tracks) {
      if (!t.albumId) continue;
      let list = map.get(t.albumId);
      if (!list) {
        list = [];
        map.set(t.albumId, list);
      }
      list.push(t);
    }
    return map;
  }, [tracks, groupEditions]);

  const { displayAlbums, editionCountByAlbumId } = useMemo(() => {
    const counts = new Map<string, number>();
    if (IS_GAMIFY_LITE || !groupEditions) {
      return { displayAlbums: visibleAlbums, editionCountByAlbumId: counts };
    }
    const groups = groupAlbumEditions(visibleAlbums, tracksByAlbumId);
    const primaries: Album[] = new Array(groups.length);
    for (let i = 0; i < groups.length; i++) {
      const grp = groups[i];
      primaries[i] = grp.primary;
      if (grp.editions.length > 1) {
        counts.set(grp.primary.id, grp.editions.length);
      }
    }
    return { displayAlbums: primaries, editionCountByAlbumId: counts };
  }, [visibleAlbums, tracksByAlbumId, groupEditions]);

  const hasMoreLocal = renderCount < displayAlbums.length;
  const renderedAlbums = useMemo(
    () => displayAlbums.slice(0, renderCount),
    [displayAlbums, renderCount]
  );

  // Automatic dynamic infinite-scroll: expands local DOM window first, then fetches next server page
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || displayMode === "shelf") return;
    if (!hasMoreLocal && (!albumsHasMore || loadingAlbums || letterFilter !== "All")) return;
    if (typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          if (hasMoreLocal) {
            setRenderCount((c) => Math.min(displayAlbums.length, c + ALBUM_RENDER_BATCH));
          } else if (albumsHasMore && !loadingAlbums && letterFilter === "All") {
            void loadAlbums(albumListType, { append: true });
          }
        }
      },
      { rootMargin: "420px" }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMoreLocal, displayAlbums.length, albumsHasMore, loadingAlbums, albumListType, loadAlbums, letterFilter, displayMode]);

  const queueAlbum = async (album: Album) => {
    const allTracks = useEmifyStore.getState().tracks;
    let matching = allTracks.filter((t) => t.albumId === album.id || t.album === album.name);
    const client = getActiveSubsonicClient();
    if (client && matching.length < Math.max(1, album.songCount)) {
      try {
        const fetched = await client.getAlbumTracks(album.id);
        if (fetched.length > 0) matching = fetched;
      } catch {
        // fallback to local matching tracks
      }
    }
    if (matching.length === 0) return;
    matching.forEach((t) => addToQueue(t));
    notify(`Added ${matching.length} track${matching.length === 1 ? "" : "s"} from ${album.name} to queue`, {
      tone: "success",
    });
  };

  const shareAlbum = async (album: Album) => {
    const allTracks = useEmifyStore.getState().tracks;
    let list = allTracks.filter((t) => t.albumId === album.id || t.album === album.name);
    const client = getActiveSubsonicClient();
    if (client && list.length < Math.max(1, album.songCount)) {
      try {
        const fetched = await client.getAlbumTracks(album.id);
        if (fetched.length > 0) list = fetched;
      } catch {
        // fallback to local matching tracks
      }
    }
    useEmifyStore.getState().openShareModal({
      kind: "album",
      id: album.id,
      title: album.name,
      subtitle: album.artist,
      coverArtUrl: album.coverArtUrl,
      tracks: list,
    });
  };

  const totalAlbumCount = useMemo(
    () =>
      thinViewActive
        ? Math.max(storeTotalAlbumCount, thinPageTotal, albums.length)
        : computeTotalAlbumCount(albums, artists, tracks),
    [thinViewActive, storeTotalAlbumCount, thinPageTotal, albums, artists, tracks]
  );
  const isFiltered = Boolean(
    deferredSearch.trim() || letterFilter !== "All" || albumListGenre || decadeFilter
  );
  const displayedTotalAlbums = isFiltered
    ? visibleAlbums.length
    : Math.max(visibleAlbums.length, totalAlbumCount);
  const toolbarCountLabel = isFiltered
    ? visibleAlbums.length.toLocaleString()
    : `${displayedTotalAlbums.toLocaleString()}${albumsHasMore && totalAlbumCount <= visibleAlbums.length ? "+" : ""}`;


  return (
    <div className={`@container min-w-0 space-y-4 ${displayMode === "shelf" ? "pb-0" : "pb-8"}`}>
      <SubpageToolbar
        eyebrow="LIBRARY · ALBUMS"
        title="Albums"
        countLabel={toolbarCountLabel}
        metaPills={[
          ...(genres.length > 0 ? [`${genres.length} genres`] : []),
          ...(!IS_GAMIFY_LITE && groupEditions && editionCountByAlbumId.size > 0
            ? [`${editionCountByAlbumId.size} multi-edition`]
            : []),
        ]}
        primaryActions={
          <>
            <button
              type="button"
              disabled={displayAlbums.length === 0}
              onClick={() => {
                if (displayAlbums.length === 0) return;
                const pick = displayAlbums[Math.floor(Math.random() * displayAlbums.length)];
                if (pick) void loadAlbumAndPlay(pick);
              }}
              title="Play Random Album"
              aria-label="Play Random"
              className={SUBPAGE_PRIMARY_ICON_BTN_CLASS}
            >
              <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
            </button>
            <button
              type="button"
              disabled={tracks.length === 0}
              onClick={() => {
                if (tracks.length === 0) return;
                const seed = tracks[Math.floor(Math.random() * tracks.length)];
                if (seed) {
                  void startRadio(seed, "Blend", { fallbackTracks: tracks, label: "Albums" });
                }
              }}
              title="Start Endless Queue"
              aria-label="Endless Queue"
              className={SUBPAGE_ICON_BTN_CLASS}
            >
              <InfinityIcon className="h-3.5 w-3.5 text-violet-300" />
            </button>
            {!IS_GAMIFY_LITE && (
              <button
                type="button"
                data-testid="albums-group-editions-toggle"
                onClick={() => {
                  setGroupEditions((prev) => {
                    const next = !prev;
                    try {
                      localStorage.setItem("emify_albums_group_editions_v1", String(next));
                    } catch {
                      // ignore
                    }
                    return next;
                  });
                }}
                aria-pressed={groupEditions}
                aria-label="Group Editions"
                title="Collapse Deluxe, Remaster & multi-codec editions into one album card"
                className={`${SUBPAGE_ICON_BTN_CLASS} ${
                  groupEditions
                    ? "border-violet-400/45 bg-violet-500/20 text-violet-200"
                    : ""
                }`}
              >
                <Layers className="h-3.5 w-3.5" />
              </button>
            )}
          </>
        }
        searchValue={searchQuery}
        onSearchChange={setSearchQuery}
        searchPlaceholder="Search albums…"
        letterValue={letterFilter}
        onLetterChange={setLetterFilter}
        letterTrailing={
          loadingLetter ? (
            <span className="ml-2 inline-flex shrink-0 items-center gap-1 text-[11px] text-violet-300">
              <Loader2 className="h-3 w-3 animate-spin" /> Loading {letterFilter}…
            </span>
          ) : undefined
        }
        headerActions={
          <>
            <button
              type="button"
              onClick={() => {
                notify("Resyncing albums…");
                void refreshAlbums(true).then(() => notify("Albums refreshed", { tone: "success" }));
              }}
              disabled={loadingAlbums}
              title="Resync & Refresh Albums"
              aria-label="Resync Albums"
              className={`${SUBPAGE_BTN_CLASS} disabled:opacity-50`}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingAlbums ? "animate-spin text-violet-400" : ""}`} />
              <span className="hidden @2xl:inline">Resync</span>
            </button>
            <div className="flex h-8 items-center rounded-lg border border-white/[0.08] bg-white/[0.04] p-0.5">
              <button
                type="button"
                onClick={() => setPageLayout("albums", "grid")}
                title="Album Grid"
                aria-label="Album Grid"
                className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
                  displayMode === "grid" ? "bg-white/12 text-white" : "text-zinc-400 hover:text-white"
                }`}
              >
                <Grid className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setPageLayout("albums", "table")}
                title="Album Table"
                aria-label="Album Table"
                className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
                  displayMode === "table" ? "bg-white/12 text-white" : "text-zinc-400 hover:text-white"
                }`}
              >
                <List className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setPageLayout("albums", "shelf")}
                title="3D CD Shelf"
                aria-label="3D CD Shelf"
                className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
                  displayMode === "shelf" ? "bg-white/12 text-white" : "text-zinc-400 hover:text-white"
                }`}
              >
                <Disc3 className="h-3.5 w-3.5" />
              </button>
            </div>
          </>
        }
        sortControl={
          <select
            aria-label="Sort albums"
            value={albumListType}
            onChange={(e) => {
              const next = e.target.value as AlbumListType;
              setSyncedSort("albums", next);
              void loadAlbums(next, { append: false });
            }}
            className={SUBPAGE_SELECT_CLASS}
          >
            {FEISHIN_ALBUM_SORTS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        }
        secondaryFilters={
          <>
            <select
              aria-label="Filter albums by genre"
              value={albumListGenre ?? ""}
              onChange={(e) =>
                void loadAlbums(albumListType, {
                  genre: e.target.value || null,
                  append: false,
                })
              }
              className={SUBPAGE_SELECT_CLASS}
            >
              <option value="">All Genres</option>
              {genres.map((g) => (
                <option key={g.name} value={g.name}>
                  {g.name}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter albums by era"
              value={decadeFilter}
              onChange={(e) => setDecadeFilter(e.target.value)}
              className={SUBPAGE_SELECT_CLASS}
            >
              <option value="">All Eras</option>
              <option value="2020s">2020s</option>
              <option value="2010s">2010s</option>
              <option value="2000s">2000s</option>
              <option value="1990s">1990s</option>
              <option value="classic">80s &amp; Earlier</option>
            </select>
          </>
        }
        activeSecondaryFilterCount={(albumListGenre ? 1 : 0) + (decadeFilter ? 1 : 0)}
      />

      {/* Empty / Loading State */}
      {(loadingAlbums || loadingLetter) && visibleAlbums.length === 0 ? (
        <div className="flex items-center justify-center gap-2 py-20 text-xs text-zinc-400">
          <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
          Loading albums from Navidrome…
        </div>
      ) : visibleAlbums.length === 0 ? (
        <div className="glass-panel rounded-xl px-6 py-14 text-center text-xs text-zinc-400">
          No albums match your current filter.
        </div>
      ) : displayMode === "shelf" ? (
        <AlbumCdShelf
          albums={displayAlbums}
          onContextMenuAlbum={(album, x, y) => setAlbumMenu({ x, y, album })}
          onReachEnd={() => {
            if (albumsHasMore && !loadingAlbums && letterFilter === "All") {
              void loadAlbums(albumListType, { append: true });
            }
          }}
        />
      ) : displayMode === "grid" ? (
        /* Container-Aware Auto-Fill Square Album Grid */
        <div className="grid grid-cols-[repeat(auto-fill,minmax(136px,1fr))] gap-4 @xl:grid-cols-[repeat(auto-fill,minmax(156px,1fr))]">
          {renderedAlbums.map((album) => (
            <div
              key={album.id}
              onClick={() => void openAlbum(album)}
              onContextMenu={(e) => {
                e.preventDefault();
                setAlbumMenu({ x: e.clientX, y: e.clientY, album });
              }}
              style={{ contentVisibility: "auto", containIntrinsicSize: "180px 230px" }}
              className="group flex cursor-pointer flex-col text-left"
            >
              <div className="relative mb-2 aspect-square w-full">
                <div className="relative h-full w-full overflow-hidden rounded-lg bg-white/[0.04] ring-1 ring-white/[0.06] transition group-hover:ring-violet-400/35">
                <img
                  src={album.coverArtUrl}
                  alt={album.name}
                  loading="lazy"
                  decoding="async"
                  className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
                />
                {!IS_GAMIFY_LITE && (editionCountByAlbumId.get(album.id) ?? 0) > 1 && (
                  <span
                    data-testid="album-editions-badge"
                    className="pointer-events-none absolute left-2 top-2 inline-flex items-center gap-1 rounded-full border border-violet-300/35 bg-black/70 px-2 py-0.5 text-[10px] font-semibold text-violet-200 backdrop-blur-md"
                  >
                    <Layers className="h-2.5 w-2.5" />
                    {editionCountByAlbumId.get(album.id)} Editions
                  </span>
                )}
                <button
                  type="button"
                  data-touch-target="inline"
                  aria-label={`Album actions for ${album.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    const r = e.currentTarget.getBoundingClientRect();
                    setAlbumMenu({ x: r.right, y: r.bottom + 4, album });
                  }}
                  className="absolute right-2 top-2 flex h-7 w-7 shrink-0 aspect-square items-center justify-center rounded-full bg-black/60 text-zinc-200 opacity-0 backdrop-blur-md transition hover:bg-black/85 group-hover:opacity-100"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </button>
                <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-end bg-gradient-to-t from-black/70 via-black/25 to-transparent p-2 opacity-0 transition group-hover:opacity-100">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void loadAlbumAndPlay(album);
                    }}
                    title="Play Album"
                    aria-label={`Play ${album.name}`}
                    className="pointer-events-auto flex h-9 w-9 shrink-0 aspect-square items-center justify-center rounded-full bg-violet-500 text-white shadow-lg transition hover:scale-105 hover:bg-violet-400"
                  >
                    <Play className="ml-0.5 h-4 w-4 fill-current" />
                  </button>
                </div>
                </div>
              </div>

              <div className="truncate text-[13px] font-semibold text-zinc-100 group-hover:text-white">
                {album.name}
              </div>
              <button
                type="button"
                data-touch-target="inline"
                onClick={(e) => {
                  e.stopPropagation();
                  void openArtist(album.artist, album.artistId);
                }}
                className="truncate text-left text-xs text-zinc-400 hover:text-violet-300 hover:underline"
              >
                {album.artist}
              </button>
              <div className="flex items-center gap-1.5 text-[11px] text-zinc-500">
                {album.year && <span>{album.year}</span>}
                {album.year && album.songCount > 0 && <span>·</span>}
                {album.songCount > 0 && <span>{album.songCount} tracks</span>}
              </div>
            </div>
          ))}
        </div>
      ) : (
        /* Feishin Dense Album Table */
        <div className="glass-panel overflow-x-auto rounded-xl">
          <table className="w-full min-w-[640px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-white/[0.06] text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                <th className="w-10 px-3.5 py-2.5">#</th>
                <th className="px-3 py-2.5">Album</th>
                <th className="px-3 py-2.5">Artist</th>
                <th className="px-3 py-2.5">Genre</th>
                <th className="px-3 py-2.5 text-right">Year</th>
                <th className="px-3 py-2.5 text-right">Tracks</th>
                <th className="px-3.5 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.04]">
              {renderedAlbums.map((album, idx) => (
                <tr
                  key={album.id}
                  onClick={() => void openAlbum(album)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setAlbumMenu({ x: e.clientX, y: e.clientY, album });
                  }}
                  className="group cursor-pointer transition hover:bg-white/[0.045]"
                >
                  <td className="px-3.5 py-2 tabular-nums text-zinc-500">{idx + 1}</td>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-2.5">
                      <img
                        src={album.coverArtUrl}
                        alt={album.name}
                        className="h-9 w-9 rounded object-cover"
                      />
                      <span className="truncate font-medium text-zinc-100 group-hover:text-white">
                        {album.name}
                      </span>
                      {!IS_GAMIFY_LITE && (editionCountByAlbumId.get(album.id) ?? 0) > 1 && (
                        <span
                          data-testid="album-editions-badge"
                          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-violet-300/35 bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold text-violet-200"
                        >
                          <Layers className="h-2.5 w-2.5" />
                          {editionCountByAlbumId.get(album.id)} Editions
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <button
                      type="button"
                      data-touch-target="inline"
                      onClick={(e) => {
                        e.stopPropagation();
                        void openArtist(album.artist, album.artistId);
                      }}
                      className="text-zinc-300 hover:text-violet-300 hover:underline"
                    >
                      {album.artist}
                    </button>
                  </td>
                  <td className="px-3 py-2 text-zinc-400">{album.genre || "—"}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-zinc-400">
                    {album.year || "—"}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-zinc-400">
                    {album.songCount}
                  </td>
                  <td className="px-3.5 py-2 text-right">
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void loadAlbumAndPlay(album);
                        }}
                        title="Play Album"
                        className="rounded p-1.5 text-zinc-400 hover:bg-white/10 hover:text-white"
                      >
                        <Play className="h-3.5 w-3.5 fill-current" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void queueAlbum(album);
                        }}
                        title="Add to Queue"
                        className="rounded p-1.5 text-zinc-400 hover:bg-white/10 hover:text-white"
                      >
                        <ListPlus className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void shareAlbum(album);
                        }}
                        title="Share Album"
                        aria-label={`Share ${album.name}`}
                        className="rounded p-1.5 text-zinc-400 hover:bg-white/10 hover:text-violet-300"
                      >
                        <Share2 className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Album actions for ${album.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          const r = e.currentTarget.getBoundingClientRect();
                          setAlbumMenu({ x: r.right, y: r.bottom + 4, album });
                        }}
                        className="rounded p-1.5 text-zinc-400 hover:bg-white/10 hover:text-white"
                      >
                        <MoreHorizontal className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Automatic Infinite-Scroll Sentinel (Grid & Table only — CD Shelf loads horizontally via onReachEnd) */}
      {(hasMoreLocal || (albumsHasMore && letterFilter === "All")) && displayMode !== "shelf" && (
        <div ref={sentinelRef} className="flex items-center justify-center py-4 text-xs text-zinc-500">
          {loadingAlbums ? (
            <span className="inline-flex items-center gap-2 text-zinc-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-400" />
              Loading more albums…
            </span>
          ) : hasMoreLocal ? (
            <button
              type="button"
              onClick={() =>
                setRenderCount((c) => Math.min(displayAlbums.length, c + ALBUM_RENDER_BATCH))
              }
              className="rounded-md px-3 py-1 text-[11px] text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200"
            >
              Showing {renderedAlbums.length.toLocaleString()} of {displayedTotalAlbums.toLocaleString()} albums · Load more
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void loadAlbums(albumListType, { append: true })}
              className="rounded-md px-3 py-1 text-[11px] text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200"
            >
              Load more albums
            </button>
          )}
        </div>
      )}

      <AlbumContextMenu state={albumMenu} onClose={() => setAlbumMenu(null)} />
    </div>
  );
}
