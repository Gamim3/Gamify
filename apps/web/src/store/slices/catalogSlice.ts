import { sendAutoFavorite } from "../../lib/androidAutoBridge";
import { setSyncedSort } from "../../lib/uiPrefsSync";
import {
  applyGamifyTagsToAlbum,
  applyGamifyTagsToAlbums,
  applyGamifyTagsToTracks,
} from "../../lib/gamifyTagStore";
import { matchesLocalizedSearch } from "../../lib/localizationStore";
import { setPlayHistoryServerKey } from "../../lib/playHistory";
import {
  THIN_VIEW_WORKING_SET_MAX,
  isThinViewEnabled,
  sharedWorkingSetLru,
  thinExportFlowCorpus,
  thinGetAlbumTracks,
  thinGetArtistTracks,
  thinGetCounts,
  thinGetWorkingSet,
  thinSearchAll,
  thinUpsertTracks,
} from "../../lib/thinViewBridge";
import {
  DEMO_ALBUMS,
  DEMO_GENRES,
  DEMO_MIXES,
  DEMO_PLAYLISTS,
  DEMO_TRACKS,
} from "../../lib/demoData";
import {
  getLocalPlaylistById,
  getLocalPlaylistsAccountKey,
  resolveLocalPlaylistTracks,
} from "../../lib/localPlaylists";
import { parseRoute, serializeRoute } from "../../lib/router";
import {
  artistsShareIdentity,
  resolveCanonicalArtistKeys,
} from "../../lib/smartQueueFlowEngine";
import type { AlbumListType } from "../../lib/subsonic";
import type {
  Album,
  ArtistSummary,
  GenreItem,
  LibraryFilters,
  LibrarySort,
  MixCard,
  MoodFilter,
  NavTab,
  PlaylistSummary,
  RouteEntry,
  RouteParams,
  Track,
  TrackSource,
} from "../../types/music";
import {
  deriveArtistsFromCatalog,
  getActiveMusicProvider,
  getActiveSubsonicClient,
} from "../clientContext";
import { notify } from "../useToastStore";
import type { EmifySliceCreator } from "../types";

interface OptionalSubsonicPlaylistClient {
  createPlaylist?: (
    name: string,
    songIds?: string[]
  ) => Promise<Partial<PlaylistSummary> & { id: string; name: string }>;
  updatePlaylist?: (
    playlistId: string,
    opts: {
      name?: string;
      comment?: string;
      public?: boolean;
      songIdToAdd?: string[];
      songIndexToRemove?: number[];
    }
  ) => Promise<void>;
  deletePlaylist?: (playlistId: string) => Promise<void>;
}

const DEFAULT_FILTERS: LibraryFilters = {
  source: "all",
  genre: null,
  mood: "All",
  starredOnly: false,
  losslessOnly: false,
  minRating: 0,
};

const DEFAULT_SORT: LibrarySort = {
  field: "title",
  direction: "asc",
};

function paramsMatch(a?: RouteParams, b?: RouteParams): boolean {
  return (
    (a?.id ?? undefined) === (b?.id ?? undefined) &&
    (a?.code ?? undefined) === (b?.code ?? undefined) &&
    (a?.token ?? undefined) === (b?.token ?? undefined)
  );
}

/**
 * Computes the true total album count for the library without needing to download
 * all album pages up front (Navidrome `getAlbumList2` caps a single page at 500).
 * Takes the maximum of loaded albums, unique album IDs/names across tracks,
 * and the sum of unique artist `albumCount` values.
 */
export function computeTotalAlbumCount(
  albums: readonly Pick<Album, "id">[],
  artists: readonly Pick<ArtistSummary, "id" | "albumCount">[],
  tracks: readonly Pick<Track, "albumId" | "album">[]
): number {
  const seenArtistIds = new Set<string>();
  let artistAlbumCountEstimate = 0;
  for (const artist of artists) {
    if (artist.id) {
      if (seenArtistIds.has(artist.id)) continue;
      seenArtistIds.add(artist.id);
    }
    if (
      typeof artist.albumCount === "number" &&
      Number.isFinite(artist.albumCount) &&
      artist.albumCount > 0
    ) {
      artistAlbumCountEstimate += artist.albumCount;
    }
  }

  const uniqueAlbumIdsFromTracks = new Set<string>();
  for (const track of tracks) {
    const key = track.albumId?.trim() || track.album?.trim().toLowerCase();
    if (key) uniqueAlbumIdsFromTracks.add(key);
  }

  return Math.max(albums.length, uniqueAlbumIdsFromTracks.size, artistAlbumCountEstimate);
}

export interface CatalogSlice {
  activeTab: NavTab;
  routeParams: RouteParams;
  history: RouteEntry[];
  historyIndex: number;

  selectedAlbum: Album | null;
  selectedAlbumTracks: Track[];
  selectedArtist: ArtistSummary | null;
  selectedArtistName: string | null;
  selectedArtistAlbums: Album[];
  selectedArtistTopTracks: Track[];
  selectedArtistBio: string | null;
  selectedArtistSimilar: ArtistSummary[];
  selectedPlaylistId: string | null;
  selectedPlaylistTracks: Track[];
  loadingDetail: boolean;

  albumListType: AlbumListType;
  albumListGenre: string | null;
  albumsHasMore: boolean;
  loadingAlbums: boolean;
  tracksHasMore: boolean;
  loadingMoreTracks: boolean;
  resyncingLibrary: boolean;

  searchQuery: string;
  libraryFilters: LibraryFilters;
  librarySort: LibrarySort;

  // Legacy filter aliases
  moodFilter: MoodFilter;
  selectedGenre: string | null;
  sourceFilter: "all" | TrackSource;

  tracks: Track[];
  albums: Album[];
  totalTrackCount: number;
  totalAlbumCount: number;
  totalArtistCount: number;
  thinViewActive: boolean;
  artists: ArtistSummary[];
  playlists: PlaylistSummary[];
  genres: GenreItem[];
  mixes: MixCard[];

  getTotalAlbumCount: () => number;
  getCatalogServerKey: () => string;
  ensureFullCatalogLoaded: () => Promise<Track[]>;
  releaseFullCatalogToWorkingSet: () => Promise<void>;

  navigate: (
    tab: NavTab,
    params?: RouteParams,
    options?: { replace?: boolean; fromPopState?: boolean }
  ) => void;
  setActiveTab: (tab: NavTab) => void;
  goBack: () => void;
  goForward: () => void;
  initRouter: () => () => void;
  resolveActiveRouteDetail: () => Promise<void>;

  openAlbum: (album: Album) => Promise<void>;
  openArtist: (artistName: string, artistId?: string) => Promise<void>;
  openPlaylist: (playlist: PlaylistSummary) => Promise<void>;
  loadAlbums: (
    type?: AlbumListType,
    opts?: { genre?: string | null; append?: boolean }
  ) => Promise<void>;
  refreshAlbums: (triggerServerScan?: boolean) => Promise<void>;
  resyncLibrary: (opts?: { fullScan?: boolean; triggerServerScan?: boolean }) => Promise<void>;
  loadMoreTracks: () => Promise<void>;

  setMoodFilter: (mood: MoodFilter) => void;
  setSelectedGenre: (genre: string | null) => void;
  setSourceFilter: (src: "all" | TrackSource) => void;
  setSearchQuery: (q: string) => void;
  setLibraryFilters: (patch: Partial<LibraryFilters>) => void;
  resetLibraryFilters: () => void;
  setLibrarySort: (sort: LibrarySort) => void;

  loadAlbumAndPlay: (album: Album) => Promise<void>;
  playPlaylist: (playlist: PlaylistSummary) => void;
  createPlaylist: (name: string) => void;
  createServerPlaylist: (name: string, trackIds?: string[]) => Promise<PlaylistSummary | null>;
  addTrackToPlaylist: (playlistId: string, trackId: string) => void;
  addTracksToPlaylist: (playlistId: string, trackIds: string[]) => Promise<void>;
  removeTrackFromPlaylist: (playlistId: string, trackId: string) => void;
  deletePlaylist: (playlistId: string) => Promise<void>;
  deleteServerPlaylist: (playlistId: string) => Promise<void>;
  liveSearch: (query: string) => Promise<{ tracks: Track[]; albums: Album[]; artists: ArtistSummary[] }>;
  toggleStar: (trackId: string) => void;
  setTrackRating: (trackId: string, rating: number) => void;
}

export const createCatalogSlice: EmifySliceCreator<CatalogSlice> = (set, get) => {
  let albumDetailSeq = 0;
  let artistDetailSeq = 0;
  let playlistDetailSeq = 0;

  const resolveCatalogServerKey = (): string => {
    const cfg = get().serverConfig;
    if (cfg.demoMode) return "demo";
    if (cfg.localOnlyMode) return "local";
    const url = (cfg.navidromeUrl || "").trim().replace(/\/+$/, "").toLowerCase();
    const user = (cfg.username || "").trim().toLowerCase();
    const key = url ? `${cfg.providerType || "subsonic"}::${url}::${user || "anon"}` : "default";
    setPlayHistoryServerKey(key);
    return key;
  };

  const buildBoundedWorkingSet = (
    sqliteWorkingSet: readonly Track[],
    extraPriority: readonly Track[] = []
  ): Track[] => {
    const st = get();
    const seen = new Set<string>();
    const result: Track[] = [];
    const pushIfRoom = (track: Track | null | undefined) => {
      if (!track?.id || seen.has(track.id) || result.length >= THIN_VIEW_WORKING_SET_MAX) return;
      seen.add(track.id);
      result.push(track);
      sharedWorkingSetLru.set(track);
    };
    pushIfRoom(st.currentTrack);
    for (const qTrack of st.queue) pushIfRoom(qTrack);
    for (const pTrack of extraPriority) pushIfRoom(pTrack);
    for (const wsTrack of sqliteWorkingSet) pushIfRoom(wsTrack);
    for (const locTrack of st.localTracks) pushIfRoom(locTrack);
    return result;
  };

  const loadAlbumDetailData = async (album: Album) => {
    const seq = ++albumDetailSeq;
    set({ selectedAlbum: applyGamifyTagsToAlbum(album), loadingDetail: true });
    const provider = getActiveMusicProvider();
    if (provider && !get().serverConfig.demoMode) {
      try {
        const albumTracks = await provider.getAlbumTracks(album.id);
        if (seq !== albumDetailSeq) return;
        set({ selectedAlbumTracks: applyGamifyTagsToTracks(albumTracks), loadingDetail: false });
        return;
      } catch {
        if (seq !== albumDetailSeq) return;
        // fallback to SQLite or local filter
      }
    }
    if (isThinViewEnabled() && !get().serverConfig.demoMode) {
      try {
        const sqliteTracks = await thinGetAlbumTracks(resolveCatalogServerKey(), {
          albumId: album.id,
          albumName: album.name,
          artistName: album.artist,
        });
        if (seq !== albumDetailSeq) return;
        if (sqliteTracks.length > 0) {
          set({ selectedAlbumTracks: applyGamifyTagsToTracks(sqliteTracks), loadingDetail: false });
          return;
        }
      } catch {
        if (seq !== albumDetailSeq) return;
      }
    }
    if (seq !== albumDetailSeq) return;
    const matching = get()
      .tracks.filter((t) => t.albumId === album.id || t.album === album.name)
      .sort((a, b) => (a.trackNumber ?? 0) - (b.trackNumber ?? 0));
    set({ selectedAlbumTracks: applyGamifyTagsToTracks(matching), loadingDetail: false });
  };

  const loadArtistDetailData = async (artistName: string, artistId?: string) => {
    const seq = ++artistDetailSeq;
    const matchedSummary =
      get().artists.find(
        (a) =>
          (artistId && a.id === artistId) ||
          a.name.toLowerCase() === artistName.toLowerCase()
      ) ?? null;
    const resolvedId = artistId || matchedSummary?.id;

    set({
      selectedArtist: matchedSummary ?? {
        id: resolvedId || artistName,
        name: artistName,
        albumCount: 0,
      },
      selectedArtistName: matchedSummary?.name ?? artistName,
      selectedArtistTopTracks: [],
      selectedArtistBio: null,
      selectedArtistSimilar: [],
      loadingDetail: true,
    });

    const client = getActiveSubsonicClient();
    const provider = getActiveMusicProvider();
    if (client && !get().serverConfig.demoMode) {
      try {
        const [artistRes, topSongs, artistInfo] = await Promise.all([
          resolvedId ? client.getArtist(resolvedId).catch(() => null) : Promise.resolve(null),
          client.getTopSongs(matchedSummary?.name ?? artistName, 20).catch(() => [] as Track[]),
          resolvedId ? client.getArtistInfo(resolvedId, 12).catch(() => null) : Promise.resolve(null),
        ]);
        if (seq !== artistDetailSeq) return;

        const targetArtistKeys = resolveCanonicalArtistKeys(
          artistRes?.artist.name || matchedSummary?.name || artistName,
          artistRes?.artist.id || resolvedId
        );
        const primaryAlbums = artistRes?.albums ?? [];
        const aliasAlbums = get().albums.filter(
          (a) =>
            a.artist.toLowerCase() === artistName.toLowerCase() ||
            artistsShareIdentity(targetArtistKeys, resolveCanonicalArtistKeys(a.artist, a.artistId))
        );
        const seenAlbIds = new Set(primaryAlbums.map((a) => a.id));
        const albums = [
          ...primaryAlbums,
          ...aliasAlbums.filter((a) => !seenAlbIds.has(a.id)),
        ];
        const fallbackTracks = get()
          .tracks.filter(
            (t) =>
              (resolvedId && t.artistId === resolvedId) ||
              t.artist.toLowerCase() === artistName.toLowerCase() ||
              artistsShareIdentity(targetArtistKeys, resolveCanonicalArtistKeys(t.artist, t.artistId))
          )
          .sort((a, b) => (b.plays ?? 0) - (a.plays ?? 0));

        const rawInfoImg = artistInfo?.largeImageUrl?.trim() || "";
        const safeInfoImg =
          rawInfoImg && !rawInfoImg.includes("2a96cbd8b46e442fc41c2b86b821562f")
            ? rawInfoImg
            : undefined;

        set({
          selectedArtist: {
            id: artistRes?.artist.id || resolvedId || artistName,
            name: artistRes?.artist.name || matchedSummary?.name || artistName,
            albumCount: artistRes?.artist.albumCount ?? albums.length,
            coverArtUrl:
              artistRes?.artist.coverArtUrl ||
              matchedSummary?.coverArtUrl ||
              safeInfoImg ||
              albums[0]?.coverArtUrl,
          },
          selectedArtistName: artistRes?.artist.name || matchedSummary?.name || artistName,
          selectedArtistAlbums: albums,
          selectedArtistTopTracks: topSongs.length > 0 ? topSongs : fallbackTracks,
          selectedArtistBio: artistInfo?.biography ?? null,
          selectedArtistSimilar: artistInfo?.similarArtists ?? [],
          loadingDetail: false,
        });
        return;
      } catch {
        if (seq !== artistDetailSeq) return;
        // fallback below
      }
    } else if (provider && !get().serverConfig.demoMode) {
      try {
        const fetchedAlbums = resolvedId
          ? await provider.getArtistAlbums(resolvedId).catch(() => [] as Album[])
          : [];
        if (seq !== artistDetailSeq) return;
        const albums =
          fetchedAlbums.length > 0
            ? fetchedAlbums
            : get().albums.filter((a) => a.artist.toLowerCase() === artistName.toLowerCase());
        const fallbackTracks = get()
          .tracks.filter(
            (t) =>
              (resolvedId && t.artistId === resolvedId) ||
              t.artist.toLowerCase() === artistName.toLowerCase()
          )
          .sort((a, b) => (b.plays ?? 0) - (a.plays ?? 0));
        set({
          selectedArtist: {
            id: resolvedId || artistName,
            name: matchedSummary?.name ?? artistName,
            albumCount: albums.length,
            coverArtUrl: matchedSummary?.coverArtUrl ?? albums[0]?.coverArtUrl,
          },
          selectedArtistName: matchedSummary?.name ?? artistName,
          selectedArtistAlbums: albums,
          selectedArtistTopTracks: fallbackTracks,
          selectedArtistBio: null,
          selectedArtistSimilar: [],
          loadingDetail: false,
        });
        return;
      } catch {
        if (seq !== artistDetailSeq) return;
        // fallback below
      }
    }

    if (seq !== artistDetailSeq) return;
    const matchingAlbums = get().albums.filter(
      (a) => a.artist.toLowerCase() === artistName.toLowerCase()
    );
    let matchingTracks = get()
      .tracks.filter((t) => t.artist.toLowerCase() === artistName.toLowerCase())
      .sort((a, b) => (b.plays ?? 0) - (a.plays ?? 0));
    if (isThinViewEnabled() && !get().serverConfig.demoMode) {
      try {
        const sqliteTracks = await thinGetArtistTracks(
          resolveCatalogServerKey(),
          matchedSummary?.name ?? artistName
        );
        if (seq !== artistDetailSeq) return;
        if (sqliteTracks.length > 0) {
          matchingTracks = sqliteTracks.sort((a, b) => (b.plays ?? 0) - (a.plays ?? 0));
        }
      } catch {
        if (seq !== artistDetailSeq) return;
      }
    }
    set({
      selectedArtist: {
        id: resolvedId || artistName,
        name: matchedSummary?.name ?? artistName,
        albumCount: matchingAlbums.length,
        coverArtUrl: matchedSummary?.coverArtUrl ?? matchingAlbums[0]?.coverArtUrl,
      },
      selectedArtistAlbums: matchingAlbums,
      selectedArtistTopTracks: matchingTracks,
      selectedArtistBio: null,
      selectedArtistSimilar: [],
      loadingDetail: false,
    });
  };

  const loadPlaylistDetailData = async (playlist: PlaylistSummary) => {
    const seq = ++playlistDetailSeq;
    if (playlist.id.startsWith("lpl-")) {
      const accountKey = getLocalPlaylistsAccountKey(get().serverConfig);
      const localPl = getLocalPlaylistById(accountKey, playlist.id);
      const resolved = localPl ? resolveLocalPlaylistTracks(localPl, get().tracks) : [];
      set({
        selectedPlaylistId: playlist.id,
        selectedPlaylistTracks: resolved,
        loadingDetail: false,
      });
      return;
    }
    set({ selectedPlaylistId: playlist.id, loadingDetail: true });
    const provider = getActiveMusicProvider();
    if (provider && !get().serverConfig.demoMode && !playlist.id.startsWith("pl-")) {
      try {
        const plTracks = await provider.getPlaylistTracks(playlist.id);
        if (seq !== playlistDetailSeq) return;
        const trackIds = plTracks.map((t) => t.id);
        set((s) => ({
          selectedPlaylistTracks: plTracks,
          loadingDetail: false,
          playlists: s.playlists.map((p) =>
            p.id === playlist.id
              ? { ...p, trackIds, songCount: plTracks.length }
              : p
          ),
        }));
        return;
      } catch {
        if (seq !== playlistDetailSeq) return;
        // fallback
      }
    }
    if (seq !== playlistDetailSeq) return;
    const byId = new Map(get().tracks.map((t) => [t.id, t]));
    const matching = playlist.trackIds
      .map((id) => byId.get(id))
      .filter((t): t is Track => Boolean(t));
    set({ selectedPlaylistTracks: matching, loadingDetail: false });
  };

  const applyRouteDetail = async (tab: NavTab, params: RouteParams = {}) => {
    const id = params.id;
    if (!id) return;

    if (tab === "album_detail") {
      const existing = get().albums.find((a) => a.id === id);
      if (existing) {
        await loadAlbumDetailData(existing);
        return;
      }
      const provider = getActiveMusicProvider();
      if (provider && !get().serverConfig.demoMode) {
        try {
          set({ loadingDetail: true });
          const albumTracks = await provider.getAlbumTracks(id);
          const first = albumTracks[0];
          const synthesized: Album = {
            id,
            name: first?.album || "Album",
            artist: first?.artist || "Unknown Artist",
            artistId: first?.artistId,
            year: first?.year,
            genre: first?.genre,
            songCount: albumTracks.length,
            coverArtUrl: first?.coverArtUrl,
            coverArtId: first?.coverArtId,
            palette: first?.palette ?? ["#6366f1", "#4c1d95", "#0f1018"],
          };
          set({
            selectedAlbum: synthesized,
            selectedAlbumTracks: albumTracks,
            loadingDetail: false,
          });
          return;
        } catch {
          set({ loadingDetail: false });
        }
      }
    } else if (tab === "artist_detail") {
      const matched = get().artists.find(
        (a) => a.id === id || a.name.toLowerCase() === id.toLowerCase()
      );
      await loadArtistDetailData(matched?.name ?? id, matched?.id);
    } else if (tab === "playlist_detail") {
      const pl = get().playlists.find((p) => p.id === id);
      if (pl) {
        await loadPlaylistDetailData(pl);
      } else {
        await loadPlaylistDetailData({
          id,
          name: "Playlist",
          songCount: 0,
          durationLabel: "0m",
          coverArtUrl: "",
          trackIds: [],
        });
      }
    }
  };

  return {
    activeTab: "home",
    routeParams: {},
    history: [{ tab: "home", params: {} }],
    historyIndex: 0,

    selectedAlbum: null,
    selectedAlbumTracks: [],
    selectedArtist: null,
    selectedArtistName: null,
    selectedArtistAlbums: [],
    selectedArtistTopTracks: [],
    selectedArtistBio: null,
    selectedArtistSimilar: [],
    selectedPlaylistId: null,
    selectedPlaylistTracks: [],
    loadingDetail: false,

    albumListType: "newest",
    albumListGenre: null,
    albumsHasMore: false,
    loadingAlbums: false,
    tracksHasMore: false,
    loadingMoreTracks: false,
    resyncingLibrary: false,

    searchQuery: "",
    libraryFilters: { ...DEFAULT_FILTERS },
    librarySort: { ...DEFAULT_SORT },
    moodFilter: "All",
    selectedGenre: null,
    sourceFilter: "all",

    tracks: DEMO_TRACKS,
    albums: DEMO_ALBUMS,
    totalTrackCount: DEMO_TRACKS.length,
    totalAlbumCount: computeTotalAlbumCount(
      DEMO_ALBUMS,
      deriveArtistsFromCatalog(DEMO_TRACKS, DEMO_ALBUMS),
      DEMO_TRACKS
    ),
    totalArtistCount: deriveArtistsFromCatalog(DEMO_TRACKS, DEMO_ALBUMS).length,
    thinViewActive: false,
    artists: deriveArtistsFromCatalog(DEMO_TRACKS, DEMO_ALBUMS),
    playlists: DEMO_PLAYLISTS,
    genres: DEMO_GENRES,
    mixes: DEMO_MIXES,

    getTotalAlbumCount: () => {
      const s = get();
      if (s.thinViewActive && s.totalAlbumCount > 0) return s.totalAlbumCount;
      return computeTotalAlbumCount(s.albums, s.artists, s.tracks);
    },

    getCatalogServerKey: () => resolveCatalogServerKey(),

    ensureFullCatalogLoaded: async () => {
      const s = get();
      if (isThinViewEnabled() && s.thinViewActive && !s.serverConfig.demoMode) {
        const corpus = await thinExportFlowCorpus(resolveCatalogServerKey()).catch(() => [] as Track[]);
        if (corpus.length > 0) return corpus;
      }
      return s.tracks;
    },

    releaseFullCatalogToWorkingSet: async () => {
      if (!isThinViewEnabled() || get().serverConfig.demoMode) return;
      const serverKey = resolveCatalogServerKey();
      const [ws, counts] = await Promise.all([
        thinGetWorkingSet(serverKey, 250).catch(() => [] as Track[]),
        thinGetCounts(serverKey),
      ]);
      if (ws.length === 0 && !counts) return;
      const bounded = buildBoundedWorkingSet(ws);
      set((s) => ({
        tracks: bounded.length > 0 ? bounded : s.tracks.slice(0, THIN_VIEW_WORKING_SET_MAX),
        totalTrackCount: counts?.totalTracks ?? Math.max(s.totalTrackCount, bounded.length),
        totalAlbumCount: counts?.totalAlbums ?? s.totalAlbumCount,
        totalArtistCount: counts?.totalArtists ?? s.totalArtistCount,
        thinViewActive: true,
      }));
    },

    navigate: (tab, params = {}, options = {}) => {
      const { history, historyIndex } = get();
      const sliced = history.slice(0, historyIndex + 1);
      const last = sliced[sliced.length - 1];
      const normalizedParams: RouteParams = { ...params };
      const entryId = normalizedParams.id;

      if (!options.fromPopState) {
        const isSame =
          last &&
          last.tab === tab &&
          last.id === entryId &&
          paramsMatch(last.params, normalizedParams);
        if (!isSame) {
          const entry: RouteEntry = { tab, id: entryId, params: normalizedParams };
          const nextHistory = [...sliced, entry];
          set({
            activeTab: tab,
            routeParams: normalizedParams,
            history: nextHistory,
            historyIndex: nextHistory.length - 1,
          });
        } else {
          set({ activeTab: tab, routeParams: normalizedParams });
        }
      } else {
        set({ activeTab: tab, routeParams: normalizedParams });
      }

      if (typeof window !== "undefined" && !options.fromPopState) {
        const nextUrl = serializeRoute(tab, normalizedParams);
        const currentUrl = window.location.pathname + window.location.search;
        if (currentUrl !== nextUrl) {
          if (options.replace) {
            window.history.replaceState(null, "", nextUrl);
          } else {
            window.history.pushState(null, "", nextUrl);
          }
        }
      }
    },

    setActiveTab: (tab) => {
      get().navigate(tab);
    },

    goBack: () => {
      const { history, historyIndex } = get();
      if (historyIndex <= 0) return;
      const nextIdx = historyIndex - 1;
      const entry = history[nextIdx];
      const nextParams = entry.params ?? (entry.id ? { id: entry.id } : {});
      set({
        historyIndex: nextIdx,
        activeTab: entry.tab,
        routeParams: nextParams,
      });
      if (typeof window !== "undefined") {
        window.history.replaceState(null, "", serializeRoute(entry.tab, nextParams));
      }
      void applyRouteDetail(entry.tab, nextParams);
    },

    goForward: () => {
      const { history, historyIndex } = get();
      if (historyIndex >= history.length - 1) return;
      const nextIdx = historyIndex + 1;
      const entry = history[nextIdx];
      const nextParams = entry.params ?? (entry.id ? { id: entry.id } : {});
      set({
        historyIndex: nextIdx,
        activeTab: entry.tab,
        routeParams: nextParams,
      });
      if (typeof window !== "undefined") {
        window.history.replaceState(null, "", serializeRoute(entry.tab, nextParams));
      }
      void applyRouteDetail(entry.tab, nextParams);
    },

    initRouter: () => {
      if (typeof window === "undefined") return () => {};
      const onPopState = () => {
        const parsed = parseRoute(window.location.pathname, window.location.search);
        const status = get().sessionStatus;
        if (
          parsed.isJamInvite &&
          parsed.params.code &&
          (status === "unauthenticated" || status === "guest_jam")
        ) {
          get().enterGuestJam(parsed.params.code, parsed.params.token);
          return;
        }
        if (status === "guest_jam" && !parsed.isJamInvite) {
          get().exitGuestJam({ updateUrl: false });
          get().navigate(parsed.tab, parsed.params, { fromPopState: true });
          return;
        }
        get().navigate(parsed.tab, parsed.params, { fromPopState: true });
        void applyRouteDetail(parsed.tab, parsed.params);
      };
      window.addEventListener("popstate", onPopState);
      return () => {
        window.removeEventListener("popstate", onPopState);
      };
    },

    resolveActiveRouteDetail: async () => {
      const { activeTab, routeParams } = get();
      await applyRouteDetail(activeTab, routeParams);
    },

    openAlbum: async (album) => {
      get().navigate("album_detail", { id: album.id });
      await loadAlbumDetailData(album);
    },

    openArtist: async (artistName, artistId) => {
      get().navigate("artist_detail", { id: artistName });
      await loadArtistDetailData(artistName, artistId);
    },

    openPlaylist: async (playlist) => {
      get().navigate("playlist_detail", { id: playlist.id });
      await loadPlaylistDetailData(playlist);
    },

    loadAlbums: async (type, opts) => {
      const nextType = type ?? get().albumListType;
      const nextGenre = opts?.genre !== undefined ? opts.genre : get().albumListGenre;
      const append = Boolean(opts?.append);
      const client = getActiveSubsonicClient();
      const provider = getActiveMusicProvider();
      const PAGE_SIZE = 500;
      if (append && get().loadingAlbums) return;

      if ((!client && !provider) || get().serverConfig.demoMode) {
        set({
          albumListType: nextType,
          albumListGenre: nextGenre,
          albumsHasMore: false,
          loadingAlbums: false,
        });
        return;
      }

      const offset = append ? get().albums.length : 0;
      set({
        albumListType: nextType,
        albumListGenre: nextGenre,
        loadingAlbums: true,
      });

      try {
        const effectiveType: AlbumListType = nextGenre ? "byGenre" : nextType;
        const page = client
          ? await client.getAlbums(
              effectiveType,
              PAGE_SIZE,
              offset,
              nextGenre ? { genre: nextGenre } : undefined
            )
          : await provider!.getAlbums(PAGE_SIZE, offset);
        set((s) => {
          if (!append) {
            return {
              albums: page,
              totalAlbumCount: computeTotalAlbumCount(page, s.artists, s.tracks),
              albumsHasMore: page.length >= PAGE_SIZE,
              loadingAlbums: false,
            };
          }
          const seen = new Set(s.albums.map((a) => a.id));
          const merged = [...s.albums, ...page.filter((a) => !seen.has(a.id))];
          return {
            albums: merged,
            totalAlbumCount: computeTotalAlbumCount(merged, s.artists, s.tracks),
            albumsHasMore: page.length >= PAGE_SIZE,
            loadingAlbums: false,
          };
        });
      } catch {
        set({ loadingAlbums: false });
      }
    },

    refreshAlbums: async (triggerServerScan = true) => {
      const state = get();
      const client = getActiveSubsonicClient();
      const provider = getActiveMusicProvider();
      if ((!client && !provider) || state.serverConfig.demoMode) {
        return;
      }
      set({ loadingAlbums: true });
      try {
        if (triggerServerScan && client && typeof client.startScan === "function") {
          await client.startScan(false).catch(() => {});
          await new Promise((r) => setTimeout(r, 600));
        }
        await get().loadAlbums(get().albumListType, { append: false });
        const curAlbum = get().selectedAlbum;
        if (curAlbum) {
          try {
            if (client) {
              const detail = await client.getAlbum(curAlbum.id);
              set({
                selectedAlbum: applyGamifyTagsToAlbum(detail.album),
                selectedAlbumTracks: applyGamifyTagsToTracks(detail.tracks),
              });
            } else if (provider) {
              const tracks = await provider.getAlbumTracks(curAlbum.id);
              set({ selectedAlbumTracks: applyGamifyTagsToTracks(tracks) });
            }
          } catch {
            // keep existing detail
          }
        }
      } finally {
        set({ loadingAlbums: false });
      }
    },

    resyncLibrary: async (opts) => {
      if (get().resyncingLibrary) return;
      const fullScan = opts?.fullScan ?? false;
      const triggerServerScan = opts?.triggerServerScan ?? true;
      const client = getActiveSubsonicClient();
      const provider = getActiveMusicProvider();

      if (get().serverConfig.localOnlyMode) {
        set({ resyncingLibrary: true });
        try {
          await get().enterLocalLibraryMode();
        } finally {
          set({ resyncingLibrary: false });
        }
        return;
      }

      if ((!client && !provider) || get().serverConfig.demoMode) return;
      set({ resyncingLibrary: true });
      try {
        if (triggerServerScan && client && typeof client.startScan === "function") {
          await client.startScan(fullScan).catch(() => {});
          await new Promise((r) => setTimeout(r, 750));
        }

        const albumListType = get().albumListType;
        const albumListGenre = get().albumListGenre ?? undefined;

        const fetchAllAlbums = async (): Promise<Album[]> => {
          if (!client) {
            return provider!.getAlbums(500, 0).catch(() => [] as Album[]);
          }
          const PAGE_SIZE = 500;
          const MAX_PAGES = 20;
          const CONCURRENCY = 3;
          const collected: Album[] = [];
          const seen = new Set<string>();
          for (let batchStart = 0; batchStart < MAX_PAGES; batchStart += CONCURRENCY) {
            const batchIndices = Array.from(
              { length: Math.min(CONCURRENCY, MAX_PAGES - batchStart) },
              (_, i) => batchStart + i
            );
            const pages = await Promise.all(
              batchIndices.map((idx) =>
                client
                  .getAlbums(albumListType, PAGE_SIZE, idx * PAGE_SIZE, { genre: albumListGenre })
                  .catch(() => [] as Album[])
              )
            );
            let reachedEnd = false;
            for (const page of pages) {
              if (page.length === 0) {
                reachedEnd = true;
                break;
              }
              let added = 0;
              for (const alb of page) {
                if (!seen.has(alb.id)) {
                  seen.add(alb.id);
                  collected.push(alb);
                  added++;
                }
              }
              if (page.length < PAGE_SIZE || added === 0) {
                reachedEnd = true;
                break;
              }
            }
            if (reachedEnd) break;
          }
          return collected;
        };

        const fetchAllSongs = async (): Promise<Track[]> => {
          if (!client) {
            return provider!.getTracks(2000, 0).catch(() => [] as Track[]);
          }
          const PAGE_SIZE = 500;
          const MAX_PAGES = 40;
          const CONCURRENCY = 3;
          const collected: Track[] = [];
          const seen = new Set<string>();
          for (let batchStart = 0; batchStart < MAX_PAGES; batchStart += CONCURRENCY) {
            const batchIndices = Array.from(
              { length: Math.min(CONCURRENCY, MAX_PAGES - batchStart) },
              (_, i) => batchStart + i
            );
            const pages = await Promise.all(
              batchIndices.map((idx) =>
                client.getSongsPage(PAGE_SIZE, idx * PAGE_SIZE).catch(() => [] as Track[])
              )
            );
            let reachedEnd = false;
            for (const page of pages) {
              if (page.length === 0) {
                reachedEnd = true;
                break;
              }
              let added = 0;
              for (const tr of page) {
                if (!seen.has(tr.id)) {
                  seen.add(tr.id);
                  collected.push(tr);
                  added++;
                }
              }
              if (page.length < PAGE_SIZE || added === 0) {
                reachedEnd = true;
                break;
              }
            }
            if (reachedEnd) break;
          }
          return collected;
        };

        const activeProvider = provider!;
        const useThinView = isThinViewEnabled();

        if (useThinView) {
          const serverKey = resolveCatalogServerKey();
          const localPrivate = get().localTracks;
          const prevDownloadedById = new Map(
            get()
              .tracks.filter((t) => t.source === "downloaded")
              .map((t) => [t.id, t])
          );

          const streamPagesToSqlite = async (): Promise<number> => {
            const PAGE_SIZE = 500;
            const MAX_PAGES = 60;
            let totalUpserted = 0;
            let firstBatch = true;

            if (localPrivate.length > 0) {
              const taggedLocal = applyGamifyTagsToTracks(localPrivate);
              await thinUpsertTracks(serverKey, taggedLocal, true);
              totalUpserted += taggedLocal.length;
              firstBatch = false;
            }

            const seenIds = new Set<string>(localPrivate.map((t) => t.id));
            for (let pageIdx = 0; pageIdx < MAX_PAGES; pageIdx++) {
              const offset = pageIdx * PAGE_SIZE;
              const rawPage = client
                ? await client.getSongsPage(PAGE_SIZE, offset).catch(() => [] as Track[])
                : await activeProvider.getTracks(PAGE_SIZE, offset).catch(() => [] as Track[]);
              if (rawPage.length === 0) break;

              const freshPage: Track[] = [];
              for (const tr of rawPage) {
                if (seenIds.has(tr.id)) continue;
                seenIds.add(tr.id);
                const prev = prevDownloadedById.get(tr.id);
                freshPage.push(
                  prev
                    ? {
                        ...tr,
                        source: "downloaded" as const,
                        streamUrl: prev.streamUrl || tr.streamUrl,
                      }
                    : tr
                );
              }

              if (freshPage.length > 0) {
                const taggedPage = applyGamifyTagsToTracks(freshPage);
                await thinUpsertTracks(serverKey, taggedPage, firstBatch);
                firstBatch = false;
                totalUpserted += taggedPage.length;
              }
              if (rawPage.length < PAGE_SIZE || freshPage.length === 0) break;
            }
            return totalUpserted;
          };

          const [albumsRes, artistsRes, playlistsRes, genresRes, upsertedRes] =
            await Promise.allSettled([
              fetchAllAlbums(),
              activeProvider.getArtists(),
              activeProvider.getPlaylists(),
              activeProvider.getGenres ? activeProvider.getGenres() : Promise.resolve(get().genres),
              streamPagesToSqlite(),
            ]);

          const nextAlbums = applyGamifyTagsToAlbums(
            albumsRes.status === "fulfilled" && albumsRes.value.length > 0
              ? albumsRes.value
              : get().albums
          );
          const nextArtists = artistsRes.status === "fulfilled" ? artistsRes.value : get().artists;
          const nextPlaylists =
            playlistsRes.status === "fulfilled" ? playlistsRes.value : get().playlists;
          const nextGenres = genresRes.status === "fulfilled" ? genresRes.value : get().genres;

          const [counts, workingSet] = await Promise.all([
            thinGetCounts(serverKey),
            thinGetWorkingSet(serverKey, 250).catch(() => [] as Track[]),
          ]);
          const boundedTracks = buildBoundedWorkingSet(workingSet);
          const upsertedCount = upsertedRes.status === "fulfilled" ? upsertedRes.value : 0;

          set({
            albums: nextAlbums,
            albumsHasMore: false,
            artists: nextArtists,
            playlists: nextPlaylists,
            genres: nextGenres,
            ...(boundedTracks.length > 0 ? { tracks: boundedTracks } : {}),
            tracksHasMore: false,
            thinViewActive: true,
            totalTrackCount:
              counts?.totalTracks ?? Math.max(upsertedCount, boundedTracks.length),
            totalAlbumCount:
              counts?.totalAlbums ??
              computeTotalAlbumCount(nextAlbums, nextArtists, boundedTracks),
            totalArtistCount: counts?.totalArtists ?? nextArtists.length,
          });
        } else {
          const [albumsRes, artistsRes, playlistsRes, genresRes, songsRes] =
            await Promise.allSettled([
              fetchAllAlbums(),
              activeProvider.getArtists(),
              activeProvider.getPlaylists(),
              activeProvider.getGenres ? activeProvider.getGenres() : Promise.resolve(get().genres),
              fetchAllSongs(),
            ]);

          const localPrivate = get().localTracks;
          const prevTracksById = new Map(get().tracks.map((t) => [t.id, t]));
          const nextAlbums = applyGamifyTagsToAlbums(
            albumsRes.status === "fulfilled" && albumsRes.value.length > 0
              ? albumsRes.value
              : get().albums
          );
          const nextArtists = artistsRes.status === "fulfilled" ? artistsRes.value : get().artists;
          const nextPlaylists =
            playlistsRes.status === "fulfilled" ? playlistsRes.value : get().playlists;
          const nextGenres = genresRes.status === "fulfilled" ? genresRes.value : get().genres;

          const patch: Partial<ReturnType<typeof get>> = {
            albums: nextAlbums,
            albumsHasMore: false,
            artists: nextArtists,
            playlists: nextPlaylists,
            genres: nextGenres,
          };

          if (songsRes.status === "fulfilled" && songsRes.value.length > 0) {
            const freshServer = songsRes.value.map((tr) => {
              const prev = prevTracksById.get(tr.id);
              if (prev && prev.source === "downloaded") {
                return {
                  ...tr,
                  source: "downloaded" as const,
                  streamUrl: prev.streamUrl || tr.streamUrl,
                };
              }
              return tr;
            });
            const seen = new Set(localPrivate.map((t) => t.id));
            const mergedTracks = applyGamifyTagsToTracks([
              ...localPrivate,
              ...freshServer.filter((t) => !seen.has(t.id)),
            ]);
            patch.tracks = mergedTracks;
            patch.tracksHasMore = false;
            patch.totalTrackCount = mergedTracks.length;
          }

          patch.totalAlbumCount = computeTotalAlbumCount(
            nextAlbums,
            nextArtists,
            patch.tracks ?? get().tracks
          );
          patch.totalArtistCount = nextArtists.length;
          patch.thinViewActive = false;

          set(patch);
        }

        const curAlbum = get().selectedAlbum;
        if (curAlbum) {
          try {
            if (client) {
              const detail = await client.getAlbum(curAlbum.id);
              set({
                selectedAlbum: applyGamifyTagsToAlbum(detail.album),
                selectedAlbumTracks: applyGamifyTagsToTracks(detail.tracks),
              });
            } else if (provider) {
              const tracks = await provider.getAlbumTracks(curAlbum.id);
              set({ selectedAlbumTracks: applyGamifyTagsToTracks(tracks) });
            }
          } catch {
            // ignore
          }
        }
      } finally {
        set({ resyncingLibrary: false });
      }
    },

    loadMoreTracks: async () => {
      const client = getActiveSubsonicClient();
      const provider = getActiveMusicProvider();
      if ((!client && !provider) || get().serverConfig.demoMode || get().loadingMoreTracks) return;
      const PAGE_SIZE = 200;
      const serverCount = get().tracks.filter((t) => t.source !== "local_private").length;
      set({ loadingMoreTracks: true });
      try {
        const page = client
          ? await client.getSongsPage(PAGE_SIZE, serverCount)
          : await provider!.getTracks(PAGE_SIZE, serverCount);
        set((s) => {
          const seen = new Set(s.tracks.map((t) => t.id));
          const fresh = page.filter((t) => !seen.has(t.id));
          const nextTracks = [...s.tracks, ...fresh];
          return {
            tracks: nextTracks,
            totalAlbumCount: computeTotalAlbumCount(s.albums, s.artists, nextTracks),
            tracksHasMore: page.length >= PAGE_SIZE,
            loadingMoreTracks: false,
          };
        });
      } catch {
        set({ loadingMoreTracks: false });
      }
    },

    setMoodFilter: (moodFilter) =>
      set((s) => ({
        moodFilter,
        libraryFilters: { ...s.libraryFilters, mood: moodFilter },
      })),

    setSelectedGenre: (selectedGenre) =>
      set((s) => ({
        selectedGenre,
        libraryFilters: { ...s.libraryFilters, genre: selectedGenre },
      })),

    setSourceFilter: (sourceFilter) =>
      set((s) => ({
        sourceFilter,
        libraryFilters: { ...s.libraryFilters, source: sourceFilter },
      })),

    setSearchQuery: (searchQuery) => set({ searchQuery }),

    setLibraryFilters: (patch) =>
      set((s) => {
        const next = { ...s.libraryFilters, ...patch };
        return {
          libraryFilters: next,
          moodFilter: next.mood,
          selectedGenre: next.genre,
          sourceFilter: next.source,
        };
      }),

    resetLibraryFilters: () =>
      set({
        libraryFilters: { ...DEFAULT_FILTERS },
        moodFilter: "All",
        selectedGenre: null,
        sourceFilter: "all",
      }),

    setLibrarySort: (librarySort) => {
      setSyncedSort("library", `${librarySort.field}:${librarySort.direction}`);
      set({ librarySort });
    },

    loadAlbumAndPlay: async (album) => {
      const provider = getActiveMusicProvider();
      if (provider && !get().serverConfig.demoMode) {
        try {
          const albumTracks = await provider.getAlbumTracks(album.id);
          if (albumTracks.length > 0) {
            get().playTrack(albumTracks[0], albumTracks);
            return;
          }
        } catch {
          // fallback
        }
      }
      const matching = get()
        .tracks.filter((t) => t.albumId === album.id || t.album === album.name)
        .sort((a, b) => (a.trackNumber ?? 0) - (b.trackNumber ?? 0));
      if (matching.length > 0) {
        get().playTrack(matching[0], matching);
      }
    },

    playPlaylist: (playlist) => {
      const { tracks, playTrack } = get();
      const matched = tracks.filter((t) => playlist.trackIds.includes(t.id));
      const list = matched.length > 0 ? matched : tracks;
      if (list[0]) playTrack(list[0], list);
    },

    createPlaylist: (name) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      const pl: PlaylistSummary = {
        id: `pl-${Date.now()}`,
        name: trimmed,
        songCount: 0,
        durationLabel: "0m",
        coverArtUrl: DEMO_PLAYLISTS[0]?.coverArtUrl || "",
        trackIds: [],
      };
      set((s) => ({ playlists: [pl, ...s.playlists] }));
    },

    createServerPlaylist: async (name, trackIds = []) => {
      const trimmed = name.trim();
      if (!trimmed) return null;
      const provider = getActiveMusicProvider();
      if (provider && !get().serverConfig.demoMode && typeof provider.createPlaylist === "function") {
        try {
          const created = await provider.createPlaylist(trimmed, trackIds);
          const pl: PlaylistSummary = {
            id: created.id,
            name: created.name || trimmed,
            songCount:
              typeof created.songCount === "number" && created.songCount > 0
                ? created.songCount
                : trackIds.length,
            durationLabel: created.durationLabel || "0m",
            coverArtUrl: created.coverArtUrl || DEMO_PLAYLISTS[0]?.coverArtUrl || "",
            trackIds:
              Array.isArray(created.trackIds) && created.trackIds.length > 0
                ? created.trackIds
                : [...trackIds],
          };
          set((s) => ({ playlists: [pl, ...s.playlists] }));
          return pl;
        } catch {
          // fallback to local creation
        }
      }
      const pl: PlaylistSummary = {
        id: `pl-${Date.now()}`,
        name: trimmed,
        songCount: trackIds.length,
        durationLabel: "0m",
        coverArtUrl: DEMO_PLAYLISTS[0]?.coverArtUrl || "",
        trackIds: [...trackIds],
      };
      set((s) => ({ playlists: [pl, ...s.playlists] }));
      return pl;
    },

    addTrackToPlaylist: (playlistId, trackId) => {
      set((s) => ({
        playlists: s.playlists.map((p) => {
          if (p.id !== playlistId || p.trackIds.includes(trackId)) return p;
          const nextIds = [...p.trackIds, trackId];
          return { ...p, trackIds: nextIds, songCount: nextIds.length };
        }),
      }));
    },

    addTracksToPlaylist: async (playlistId, trackIds) => {
      if (trackIds.length === 0) return;
      const client = getActiveSubsonicClient() as OptionalSubsonicPlaylistClient | null;
      if (
        client &&
        !get().serverConfig.demoMode &&
        !playlistId.startsWith("pl-") &&
        typeof client.updatePlaylist === "function"
      ) {
        try {
          await client.updatePlaylist(playlistId, { songIdToAdd: trackIds });
        } catch {
          notify("Failed to add tracks to playlist on server.", { tone: "warning" });
          return;
        }
      }
      const trackById = new Map(get().tracks.map((t) => [t.id, t]));
      set((s) => ({
        playlists: s.playlists.map((p) => {
          if (p.id !== playlistId) return p;
          const nextSet = new Set(p.trackIds);
          for (const id of trackIds) nextSet.add(id);
          const nextIds = Array.from(nextSet);
          return { ...p, trackIds: nextIds, songCount: nextIds.length };
        }),
        selectedPlaylistTracks:
          s.selectedPlaylistId === playlistId
            ? [
                ...s.selectedPlaylistTracks,
                ...trackIds
                  .filter((id) => !s.selectedPlaylistTracks.some((t) => t.id === id))
                  .map((id) => trackById.get(id))
                  .filter((t): t is Track => Boolean(t)),
              ]
            : s.selectedPlaylistTracks,
      }));
    },

    removeTrackFromPlaylist: (playlistId, trackId) => {
      const prevPlaylists = get().playlists;
      const prevSelectedTracks = get().selectedPlaylistTracks;
      const playlist = prevPlaylists.find((p) => p.id === playlistId);
      let removeIdx = playlist ? playlist.trackIds.indexOf(trackId) : -1;
      if (removeIdx < 0 && get().selectedPlaylistId === playlistId) {
        removeIdx = prevSelectedTracks.findIndex((t) => t.id === trackId);
      }

      set((s) => ({
        playlists: s.playlists.map((p) => {
          if (p.id !== playlistId) return p;
          const nextIds = p.trackIds.filter((id) => id !== trackId);
          return { ...p, trackIds: nextIds, songCount: nextIds.length };
        }),
        selectedPlaylistTracks: s.selectedPlaylistTracks.filter((t) => t.id !== trackId),
      }));

      const client = getActiveSubsonicClient() as OptionalSubsonicPlaylistClient | null;
      if (
        client &&
        !get().serverConfig.demoMode &&
        !playlistId.startsWith("pl-") &&
        removeIdx >= 0 &&
        typeof client.updatePlaylist === "function"
      ) {
        void client.updatePlaylist(playlistId, { songIndexToRemove: [removeIdx] }).catch(() => {
          set({ playlists: prevPlaylists, selectedPlaylistTracks: prevSelectedTracks });
          notify("Failed to remove track from playlist on server.", { tone: "warning" });
        });
      }
    },

    deletePlaylist: async (playlistId) => {
      const provider = getActiveMusicProvider();
      const client = getActiveSubsonicClient() as OptionalSubsonicPlaylistClient | null;
      const deleter = provider?.deletePlaylist
        ? (id: string) => provider.deletePlaylist!(id)
        : client?.deletePlaylist
          ? (id: string) => client.deletePlaylist!(id)
          : null;
      if (deleter && !get().serverConfig.demoMode && !playlistId.startsWith("pl-")) {
        try {
          await deleter(playlistId);
        } catch {
          notify("Failed to delete playlist on server.", { tone: "warning" });
          return;
        }
      }
      const wasViewing =
        get().activeTab === "playlist_detail" && get().selectedPlaylistId === playlistId;
      set((s) => ({
        playlists: s.playlists.filter((p) => p.id !== playlistId),
        selectedPlaylistId:
          s.selectedPlaylistId === playlistId ? null : s.selectedPlaylistId,
        selectedPlaylistTracks:
          s.selectedPlaylistId === playlistId ? [] : s.selectedPlaylistTracks,
      }));
      if (wasViewing) {
        if (get().historyIndex > 0) {
          get().goBack();
        } else {
          get().navigate("home");
        }
      }
    },

    deleteServerPlaylist: async (playlistId) => {
      await get().deletePlaylist(playlistId);
    },

    liveSearch: async (query) => {
      const q = query.trim();
      if (!q) return { tracks: [], albums: [], artists: [] };
      const lower = q.toLowerCase();
      const targetLang = get().localizationTargetLang || "en";
      const localMatches = () => ({
        tracks: get().tracks.filter(
          (t) =>
            matchesLocalizedSearch(t.title, lower, targetLang) ||
            matchesLocalizedSearch(t.artist, lower, targetLang) ||
            matchesLocalizedSearch(t.album, lower, targetLang)
        ),
        albums: get().albums.filter(
          (a) =>
            matchesLocalizedSearch(a.name, lower, targetLang) ||
            matchesLocalizedSearch(a.artist, lower, targetLang)
        ),
        artists: get().artists.filter((ar) =>
          matchesLocalizedSearch(ar.name, lower, targetLang)
        ),
      });

      const mergeById = <T extends { id: string }>(primary: T[], extra: T[]): T[] => {
        const seen = new Set(primary.map((item) => item.id));
        const out = [...primary];
        for (const item of extra) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            out.push(item);
          }
        }
        return out;
      };

      if (isThinViewEnabled() && !get().serverConfig.demoMode) {
        try {
          const sqliteRes = await thinSearchAll(resolveCatalogServerKey(), q, 30);
          if (
            sqliteRes.tracks.length > 0 ||
            sqliteRes.albums.length > 0 ||
            sqliteRes.artists.length > 0
          ) {
            const local = localMatches();
            return {
              tracks: mergeById(sqliteRes.tracks, local.tracks),
              albums: mergeById(sqliteRes.albums, local.albums),
              artists: mergeById(sqliteRes.artists, local.artists),
            };
          }
        } catch {
          // Fall through to provider search
        }
      }

      const provider = getActiveMusicProvider();
      if (provider && !get().serverConfig.demoMode) {
        try {
          const res = await provider.search(q);
          const local = localMatches();
          return {
            tracks: mergeById(res.tracks, local.tracks),
            albums: mergeById(res.albums, local.albums),
            artists: mergeById(res.artists ?? [], local.artists),
          };
        } catch {
          // fallback to local search
        }
      }
      return localMatches();
    },

    toggleStar: (trackId) => {
      const target =
        get().tracks.find((t) => t.id === trackId) ??
        get().selectedArtistTopTracks.find((t) => t.id === trackId) ??
        get().selectedAlbumTracks.find((t) => t.id === trackId) ??
        get().selectedPlaylistTracks.find((t) => t.id === trackId) ??
        get().recentTracks.find((t) => t.id === trackId) ??
        get().queue.find((t) => t.id === trackId);
      const prevStarred = Boolean(target?.starred);
      const nextStarred = !prevStarred;
      const applyStar = (starred: boolean) => {
        const patch = (t: Track) => (t.id === trackId ? { ...t, starred } : t);
        set((s) => ({
          tracks: s.tracks.map(patch),
          queue: s.queue.map(patch),
          recentTracks: s.recentTracks.map(patch),
          selectedArtistTopTracks: s.selectedArtistTopTracks.map(patch),
          selectedAlbumTracks: s.selectedAlbumTracks.map(patch),
          selectedPlaylistTracks: s.selectedPlaylistTracks.map(patch),
          relatedTracks: s.relatedTracks.map(patch),
          currentTrack:
            s.currentTrack?.id === trackId
              ? { ...s.currentTrack, starred }
              : s.currentTrack,
          inspectedTrack:
            s.inspectedTrack?.id === trackId
              ? { ...s.inspectedTrack, starred }
              : s.inspectedTrack,
        }));
      };
      applyStar(nextStarred);
      sendAutoFavorite(trackId, nextStarred);
      const provider = getActiveMusicProvider();
      if (provider && !get().serverConfig.demoMode) {
        provider.toggleStar(trackId, nextStarred).catch(() => {
          applyStar(prevStarred);
          sendAutoFavorite(trackId, prevStarred);
          notify("Could not update favorite status on server.", { tone: "warning" });
        });
      }
    },

    setTrackRating: (trackId, rating) => {
      if (!Number.isFinite(rating)) return;
      const existing =
        get().tracks.find((t) => t.id === trackId) ??
        get().selectedArtistTopTracks.find((t) => t.id === trackId) ??
        get().selectedAlbumTracks.find((t) => t.id === trackId) ??
        get().selectedPlaylistTracks.find((t) => t.id === trackId) ??
        get().recentTracks.find((t) => t.id === trackId) ??
        get().queue.find((t) => t.id === trackId);
      const prevRating = existing?.rating ?? 0;
      const nextRating = prevRating === rating ? 0 : rating;
      const applyRating = (r: number) => {
        const patch = (t: Track) => (t.id === trackId ? { ...t, rating: r } : t);
        set((s) => ({
          tracks: s.tracks.map(patch),
          queue: s.queue.map(patch),
          recentTracks: s.recentTracks.map(patch),
          selectedArtistTopTracks: s.selectedArtistTopTracks.map(patch),
          selectedAlbumTracks: s.selectedAlbumTracks.map(patch),
          selectedPlaylistTracks: s.selectedPlaylistTracks.map(patch),
          relatedTracks: s.relatedTracks.map(patch),
          currentTrack:
            s.currentTrack?.id === trackId
              ? { ...s.currentTrack, rating: r }
              : s.currentTrack,
          inspectedTrack:
            s.inspectedTrack?.id === trackId
              ? { ...s.inspectedTrack, rating: r }
              : s.inspectedTrack,
        }));
      };
      applyRating(nextRating);
      const provider = getActiveMusicProvider();
      if (provider && !get().serverConfig.demoMode) {
        provider.setRating(trackId, nextRating).catch(() => {
          applyRating(prevRating);
          notify("Could not save track rating on server.", { tone: "warning" });
        });
      }
    },
  };
};
