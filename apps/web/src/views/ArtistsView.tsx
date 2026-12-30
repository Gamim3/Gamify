import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Grid, List, Mic2, Play } from "lucide-react";
import { subscribeLocalizationCache } from "../lib/localizationStore";
import {
  mergeTranslatedArtistSummaries,
  type MergedArtistSummary,
} from "../lib/smartQueueFlowEngine";
import { filterArtists } from "../lib/trackQuery";
import { isThinViewEnabled, thinQueryArtistsPage } from "../lib/thinViewBridge";
import { useEmifyStore } from "../store/useEmifyStore";
import { SUBPAGE_SELECT_CLASS, SubpageToolbar } from "../components/SubpageToolbar";
import { ArtistContextMenu, type ArtistContextMenuState } from "../components/ArtistContextMenu";
import { getSyncedSort, setSyncedSort } from "../lib/uiPrefsSync";
import type { Track } from "../types/music";

const ARTIST_RENDER_BATCH = 60;

export function ArtistsView() {
  const artists = useEmifyStore((s) => s.artists);
  const albums = useEmifyStore((s) => s.albums);
  const tracks = useEmifyStore((s) => s.tracks);
  const totalArtistCount = useEmifyStore((s) => s.totalArtistCount);
  const totalAlbumCount = useEmifyStore((s) => s.totalAlbumCount);
  const thinViewActive = useEmifyStore((s) => s.thinViewActive);
  const demoMode = useEmifyStore((s) => s.serverConfig.demoMode);
  const getCatalogServerKey = useEmifyStore((s) => s.getCatalogServerKey);
  const genres = useEmifyStore((s) => s.genres);
  const searchQuery = useEmifyStore((s) => s.searchQuery);
  const setSearchQuery = useEmifyStore((s) => s.setSearchQuery);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const displayMode = useEmifyStore((s) => s.pageLayouts.artists);
  const setPageLayout = useEmifyStore((s) => s.setPageLayout);

  const deferredSearch = useDeferredValue(searchQuery);
  const [sortOrder, setSortOrder] = useState<"name_asc" | "name_desc" | "albums_desc" | "plays_desc">(() =>
    getSyncedSort("artists", "name_asc")
  );
  const [artistMenu, setArtistMenu] = useState<ArtistContextMenuState | null>(null);
  const [letterFilter, setLetterFilter] = useState<string>("All");
  const [genreFilter, setGenreFilter] = useState<string>("");
  const [extraFilter, setExtraFilter] = useState<"all" | "loved" | "2plus" | "5plus">("all");
  const [renderCount, setRenderCount] = useState(ARTIST_RENDER_BATCH);
  const [locTick, setLocTick] = useState(0);
  const [thinArtists, setThinArtists] = useState<typeof artists>([]);
  const [thinArtistTotal, setThinArtistTotal] = useState(0);
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!thinViewActive || demoMode || !isThinViewEnabled()) {
      setThinArtists([]);
      setThinArtistTotal(0);
      return;
    }
    let cancelled = false;
    void thinQueryArtistsPage(getCatalogServerKey(), {
      query: deferredSearch.trim() || undefined,
      sort: sortOrder,
      offset: 0,
      limit: Math.max(renderCount + ARTIST_RENDER_BATCH, 120),
    })
      .then((res) => {
        if (!cancelled) {
          setThinArtists(res.artists);
          setThinArtistTotal(res.total);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [thinViewActive, demoMode, deferredSearch, sortOrder, renderCount, getCatalogServerKey]);

  useEffect(() => subscribeLocalizationCache(() => setLocTick((n) => n + 1)), []);

  // Merge duplicate / translated artist entries (e.g. "初音ミク" + "Hatsune Miku") into a single card
  const mergedArtists = useMemo<MergedArtistSummary[]>(() => {
    if (thinArtists.length === 0) return mergeTranslatedArtistSummaries(artists);
    const seen = new Set(artists.map((a) => a.name.toLowerCase()));
    const combined = [
      ...artists,
      ...thinArtists.filter((a) => !seen.has(a.name.toLowerCase())),
    ];
    return mergeTranslatedArtistSummaries(combined);
  }, [artists, thinArtists, locTick]);

  // Pre-index tracks by artistId and lowercase artist name once in O(M) instead of O(N*M) per render
  const { artistMeta, tracksByArtistId, tracksByArtistName } = useMemo(() => {
    const map = new Map<string, { genres: Set<string>; plays: number; hasLoved: boolean }>();
    const byId = new Map<string, Track[]>();
    const byName = new Map<string, Track[]>();
    const ensure = (name: string) => {
      const k = name.trim().toLowerCase();
      let entry = map.get(k);
      if (!entry) {
        entry = { genres: new Set(), plays: 0, hasLoved: false };
        map.set(k, entry);
      }
      return entry;
    };
    for (const a of albums) {
      if (a.genre) ensure(a.artist).genres.add(a.genre.toLowerCase());
    }
    for (const t of tracks) {
      const entry = ensure(t.artist);
      if (t.genre) entry.genres.add(t.genre.toLowerCase());
      entry.plays += t.plays ?? 0;
      if (t.starred) entry.hasLoved = true;
      if (t.artistId) {
        const list = byId.get(t.artistId);
        if (list) list.push(t);
        else byId.set(t.artistId, [t]);
      }
      const nameKey = t.artist.trim().toLowerCase();
      const nameList = byName.get(nameKey);
      if (nameList) nameList.push(t);
      else byName.set(nameKey, [t]);
    }
    // Fold alias stats & tracks into each merged artist's primary key
    for (const ma of mergedArtists) {
      if (ma.aliases.length === 0) continue;
      const primaryKey = ma.name.trim().toLowerCase();
      const primaryMeta = ensure(ma.name);
      const combinedTracks = [...(byName.get(primaryKey) ?? [])];
      const seenTrackIds = new Set(combinedTracks.map((t) => t.id));
      for (const alias of ma.aliases) {
        const ak = alias.trim().toLowerCase();
        const am = map.get(ak);
        if (am) {
          for (const g of am.genres) primaryMeta.genres.add(g);
          primaryMeta.plays += am.plays;
          if (am.hasLoved) primaryMeta.hasLoved = true;
        }
        for (const t of byName.get(ak) ?? []) {
          if (!seenTrackIds.has(t.id)) {
            seenTrackIds.add(t.id);
            combinedTracks.push(t);
          }
        }
      }
      byName.set(primaryKey, combinedTracks);
      for (const mid of ma.mergedIds) {
        const idTracks = byId.get(mid) ?? [];
        for (const t of idTracks) {
          if (!seenTrackIds.has(t.id)) {
            seenTrackIds.add(t.id);
            combinedTracks.push(t);
          }
        }
      }
      byId.set(ma.id, combinedTracks);
    }
    return { artistMeta: map, tracksByArtistId: byId, tracksByArtistName: byName };
  }, [albums, tracks, mergedArtists]);

  const filtered = useMemo(() => {
    const baseSort = sortOrder === "plays_desc" ? "name_asc" : sortOrder;
    const trimmedQ = deferredSearch.trim().toLowerCase();
    let list: MergedArtistSummary[];
    if (trimmedQ) {
      const matchedBase = new Set(
        filterArtists(mergedArtists, deferredSearch, baseSort).map((a) => a.id)
      );
      list = mergedArtists.filter(
        (a) =>
          matchedBase.has(a.id) ||
          a.aliases.some((al) => al.toLowerCase().includes(trimmedQ))
      );
      if (baseSort === "name_asc") list.sort((a, b) => a.name.localeCompare(b.name));
      else if (baseSort === "name_desc") list.sort((a, b) => b.name.localeCompare(a.name));
      else if (baseSort === "albums_desc") list.sort((a, b) => (b.albumCount ?? 0) - (a.albumCount ?? 0));
    } else {
      list = filterArtists(mergedArtists, "", baseSort) as MergedArtistSummary[];
    }

    if (letterFilter === "#") {
      list = list.filter((a) => !/^[a-z]/i.test(a.name.trim()));
    } else if (letterFilter !== "All") {
      list = list.filter((a) => a.name.trim().toUpperCase().startsWith(letterFilter));
    }

    if (genreFilter) {
      const gf = genreFilter.toLowerCase();
      list = list.filter((a) => artistMeta.get(a.name.trim().toLowerCase())?.genres.has(gf));
    }

    if (extraFilter === "loved") {
      list = list.filter((a) => artistMeta.get(a.name.trim().toLowerCase())?.hasLoved);
    } else if (extraFilter === "2plus") {
      list = list.filter((a) => a.albumCount >= 2);
    } else if (extraFilter === "5plus") {
      list = list.filter((a) => a.albumCount >= 5);
    }

    if (sortOrder === "plays_desc") {
      list = [...list].sort(
        (a, b) =>
          (artistMeta.get(b.name.trim().toLowerCase())?.plays ?? 0) -
          (artistMeta.get(a.name.trim().toLowerCase())?.plays ?? 0)
      );
    }

    return list;
  }, [mergedArtists, deferredSearch, sortOrder, letterFilter, genreFilter, extraFilter, artistMeta]);

  useEffect(() => {
    setRenderCount(ARTIST_RENDER_BATCH);
  }, [deferredSearch, sortOrder, letterFilter, genreFilter, extraFilter, displayMode]);

  const hasMoreArtists = renderCount < filtered.length;
  const renderedArtists = useMemo(
    () => filtered.slice(0, renderCount),
    [filtered, renderCount]
  );

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMoreArtists) return;
    if (typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setRenderCount((c) => Math.min(filtered.length, c + ARTIST_RENDER_BATCH));
        }
      },
      { rootMargin: "420px" }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMoreArtists, filtered.length]);

  return (
    <div className="@container min-w-0 space-y-4 pb-8">
      <SubpageToolbar
        eyebrow="LIBRARY · ARTISTS"
        title="Artists"
        countLabel={`${filtered.length} / ${
          thinViewActive
            ? Math.max(mergedArtists.length, thinArtistTotal, totalArtistCount)
            : mergedArtists.length
        }`}
        metaPills={[
          `${(thinViewActive && totalAlbumCount > 0 ? totalAlbumCount : albums.length).toLocaleString()} albums`,
        ]}
        searchValue={searchQuery}
        onSearchChange={setSearchQuery}
        searchPlaceholder="Filter artists…"
        letterValue={letterFilter}
        onLetterChange={setLetterFilter}
        headerActions={
          <div className="flex h-8 items-center rounded-lg border border-white/[0.08] bg-white/[0.04] p-0.5">
            <button
              type="button"
              onClick={() => setPageLayout("artists", "grid")}
              title="Artist Grid"
              aria-label="Artist Grid"
              className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
                displayMode === "grid" ? "bg-white/12 text-white" : "text-zinc-400 hover:text-white"
              }`}
            >
              <Grid className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setPageLayout("artists", "table")}
              title="Artist Table"
              aria-label="Artist Table"
              className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
                displayMode === "table" ? "bg-white/12 text-white" : "text-zinc-400 hover:text-white"
              }`}
            >
              <List className="h-3.5 w-3.5" />
            </button>
          </div>
        }
        sortControl={
          <select
            aria-label="Sort artists"
            value={sortOrder}
            onChange={(e) => {
              const next = e.target.value as "name_asc" | "name_desc" | "albums_desc" | "plays_desc";
              setSortOrder(next);
              setSyncedSort("artists", next);
            }}
            className={SUBPAGE_SELECT_CLASS}
          >
            <option value="name_asc">Name (A–Z)</option>
            <option value="name_desc">Name (Z–A)</option>
            <option value="albums_desc">Most Albums</option>
            <option value="plays_desc">Most Played</option>
          </select>
        }
        secondaryFilters={
          <>
            <select
              aria-label="Filter artists by genre"
              value={genreFilter}
              onChange={(e) => setGenreFilter(e.target.value)}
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
              aria-label="Filter artists by collection"
              value={extraFilter}
              onChange={(e) =>
                setExtraFilter(e.target.value as "all" | "loved" | "2plus" | "5plus")
              }
              className={SUBPAGE_SELECT_CLASS}
            >
              <option value="all">All Artists</option>
              <option value="loved">With Loved Tracks</option>
              <option value="2plus">2+ Albums</option>
              <option value="5plus">5+ Albums</option>
            </select>
          </>
        }
        activeSecondaryFilterCount={(genreFilter ? 1 : 0) + (extraFilter !== "all" ? 1 : 0)}
      />

      {filtered.length === 0 ? (
        <div className="glass-panel space-y-3 rounded-xl px-6 py-12 text-center text-xs text-zinc-400">
          <p>No artists match your filter.</p>
          {(searchQuery || letterFilter !== "All" || genreFilter !== "" || extraFilter !== "all") && (
            <button
              type="button"
              onClick={() => {
                setSearchQuery("");
                setLetterFilter("All");
                setGenreFilter("");
                setExtraFilter("all");
              }}
              className="rounded-lg border border-white/10 bg-white/[0.06] px-3 py-1.5 font-semibold text-zinc-200 hover:bg-white/[0.1]"
            >
              Reset Filter
            </button>
          )}
        </div>
      ) : displayMode === "grid" ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(136px,1fr))] gap-4 @xl:grid-cols-[repeat(auto-fill,minmax(156px,1fr))]">
          {renderedArtists.map((artist) => {
            const artistTracks =
              tracksByArtistId.get(artist.id) ??
              tracksByArtistName.get(artist.name.trim().toLowerCase()) ??
              [];
            return (
              <div
                key={artist.id}
                onClick={() => void openArtist(artist.name, artist.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setArtistMenu({ x: e.clientX, y: e.clientY, artist });
                }}
                style={{ contentVisibility: "auto", containIntrinsicSize: "160px 190px" }}
                className="glass-card group relative flex cursor-pointer flex-col items-center rounded-xl p-4 text-center transition hover:bg-white/[0.08]"
              >
                <div className="relative mb-3 flex h-24 w-24 items-center justify-center overflow-hidden rounded-full bg-white/[0.06] ring-1 ring-white/10">
                  {artist.coverArtUrl ? (
                    <img
                      src={artist.coverArtUrl}
                      alt={artist.name}
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                    />
                  ) : (
                    <Mic2 className="h-8 w-8 text-zinc-500" />
                  )}
                  {artistTracks.length > 0 && (
                    <button
                      type="button"
                      aria-label={`Play ${artist.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        playTrack(artistTracks[0], artistTracks);
                      }}
                      className="absolute inset-0 flex items-center justify-center bg-black/45 opacity-0 transition group-hover:opacity-100"
                    >
                      <span className="flex h-9 w-9 shrink-0 aspect-square items-center justify-center rounded-full bg-violet-500 text-white shadow-lg">
                        <Play className="ml-0.5 h-4 w-4 fill-current" />
                      </span>
                    </button>
                  )}
                </div>
                <div className="w-full truncate text-sm font-semibold text-zinc-100">{artist.name}</div>
                <div className="text-[11px] text-zinc-500">
                  {artist.albumCount} album{artist.albumCount === 1 ? "" : "s"}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="glass-panel overflow-x-auto rounded-xl">
          <table className="w-full min-w-[460px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-white/[0.06] text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                <th className="w-10 px-4 py-2.5">#</th>
                <th className="px-3 py-2.5">Artist</th>
                <th className="px-4 py-2.5 text-right">Albums</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.04]">
              {renderedArtists.map((artist, idx) => (
                <tr
                  key={artist.id}
                  onClick={() => void openArtist(artist.name, artist.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setArtistMenu({ x: e.clientX, y: e.clientY, artist });
                  }}
                  className="cursor-pointer transition hover:bg-white/[0.045]"
                >
                  <td className="px-4 py-2 tabular-nums text-zinc-500">{idx + 1}</td>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-3">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-white/[0.06]">
                        {artist.coverArtUrl ? (
                          <img src={artist.coverArtUrl} alt={artist.name} loading="lazy" decoding="async" className="h-full w-full object-cover" />
                        ) : (
                          <Mic2 className="h-4 w-4 text-zinc-500" />
                        )}
                      </div>
                      <span className="font-medium text-zinc-100">{artist.name}</span>
                    </div>
                  </td>
                  <td className="px-4 py-2 text-right tabular-nums text-zinc-400">
                    {artist.albumCount}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {hasMoreArtists && (
        <div ref={sentinelRef} className="flex items-center justify-center py-4 text-xs text-zinc-500">
          <button
            type="button"
            onClick={() => setRenderCount((c) => Math.min(filtered.length, c + ARTIST_RENDER_BATCH))}
            className="rounded-md px-3 py-1 text-[11px] text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200"
          >
            Showing {renderedArtists.length} of {filtered.length} artists · Load more
          </button>
        </div>
      )}
      <ArtistContextMenu state={artistMenu} onClose={() => setArtistMenu(null)} />
    </div>
  );
}
