import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  BarChart3,
  Cast,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Compass,
  Tag,
  Disc3,
  Download,
  Heart,
  Home,
  LayoutGrid,
  ListMusic,
  Loader2,
  LogOut,
  Mic2,
  Music,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Plug,
  Plus,
  Radio,
  Search,
  Server,
  Settings,
  X,
} from "lucide-react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { loadBackdropPrefs, subscribeBackdropPrefs } from "../lib/themeManager";
import {
  setSidebarNavOrder,
  sortItemsByNavOrder,
  useFeatureConfig,
  type MoreNavPinId,
} from "../lib/featurePacks";
import { pushSidebarOrderToServer } from "../lib/uiPrefsSync";
import { fuzzyMatchAny } from "../lib/fuzzySearch";
import {
  createLocalPlaylist,
  getLocalPlaylistsAccountKey,
  loadLocalPlaylists,
  resolveLocalPlaylistTracks,
  subscribeLocalPlaylists,
  syncPlaylistsWithCompanion,
  toPlaylistSummary,
  updateLocalPlaylist,
  type LocalPlaylist,
} from "../lib/localPlaylists";
import { detectRuntimePlatform } from "../lib/nativeBridge";
import { gamifyPluginRegistry, isPluginVisibleInExperience } from "../lib/pluginRegistry";
import { PICARD_TAGGER_PLUGIN_ID } from "../plugins/picardTaggerPlugin";
import { useViewportProfile } from "../hooks/useViewportProfile";
import { companionAuthHeaders, getActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Album, ArtistSummary, NavTab, PlaylistSummary, Track } from "../types/music";
import { DownloadGamifyModal } from "./DownloadGamifyModal";

interface NavItemDef {
  id: NavTab;
  label: string;
  icon: typeof Home;
}

/**
 * Photoshop-style icon-rail flyout button for the "More" group.
 * Used on both the collapsed Desktop sidebar and LandscapeIconRail so secondary
 * features pop out cleanly to the right instead of crowding the narrow icon rail.
 */
function RailMoreFlyoutButton({
  items,
  activeTab,
  onSelect,
  jamSessionActive,
  wsConnected,
  buttonClassName,
  testId = "rail-more-flyout-btn",
}: {
  items: NavItemDef[];
  activeTab: NavTab;
  onSelect: (id: NavTab) => void;
  jamSessionActive: boolean;
  wsConnected: boolean;
  buttonClassName?: string;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 120, left: 72 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const hasActiveChild = items.some((i) => i.id === activeTab);

  const syncPosition = () => {
    const rect = btnRef.current?.getBoundingClientRect();
    if (!rect) return;
    const estHeight = Math.min(360, items.length * 40 + 44);
    const maxTop = Math.max(12, window.innerHeight - estHeight - 16);
    setPos({
      top: Math.min(Math.max(12, rect.top - 4), maxTop),
      left: rect.right + 10,
    });
  };

  useEffect(() => {
    if (!open) return;
    syncPosition();
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !btnRef.current?.contains(target) &&
        !menuRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onResize = () => syncPosition();
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, items.length]);

  if (items.length === 0) return null;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        data-testid={testId}
        aria-label="More features"
        aria-expanded={open}
        aria-haspopup="menu"
        title="More"
        onClick={() => {
          if (!open) syncPosition();
          setOpen((v) => !v);
        }}
        className={
          buttonClassName ??
          `ui-pressable relative flex h-9 w-full items-center justify-center rounded-xl px-0 text-[13px] font-medium ${
            open || hasActiveChild
              ? "bg-white/[0.09] text-white ring-1 ring-white/[0.14] backdrop-blur-md"
              : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-100"
          }`
        }
      >
        <LayoutGrid
          className={`h-4 w-4 shrink-0 ${
            open || hasActiveChild ? "text-violet-400" : "text-zinc-400"
          }`}
        />
        {/* Photoshop-style bottom-right corner flyout triangle */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-1 right-1 h-0 w-0 border-b-[5px] border-l-[5px] border-b-zinc-400/75 border-l-transparent"
        />
        {(jamSessionActive || wsConnected) && (
          <span
            aria-hidden="true"
            className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full ${
              jamSessionActive ? "animate-pulse bg-violet-400" : "bg-emerald-400"
            }`}
          />
        )}
      </button>

      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            data-testid={`${testId}-popover`}
            style={{ top: pos.top, left: pos.left }}
            className="fixed z-50 w-52 overflow-hidden rounded-2xl border border-white/[0.12] bg-[#10111a]/95 p-1.5 shadow-2xl shadow-black/75 backdrop-blur-2xl"
          >
            <div className="mb-1 flex items-center justify-between px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              <span>More</span>
              <span className="rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[9px] tabular-nums text-zinc-400">
                {items.length}
              </span>
            </div>
            <div className="space-y-0.5">
              {items.map(({ id, label, icon: Icon }) => {
                const active = activeTab === id;
                const showJamDot = id === "connect" && jamSessionActive;
                const showWsDot = id === "connect" && !jamSessionActive && wsConnected;
                return (
                  <button
                    key={id}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onSelect(id);
                      setOpen(false);
                    }}
                    className={`ui-pressable flex h-9 w-full items-center gap-2.5 rounded-xl px-2.5 text-left text-[13px] font-medium ${
                      active
                        ? "bg-white/[0.1] text-white ring-1 ring-white/[0.12]"
                        : "text-zinc-300 hover:bg-white/[0.06] hover:text-white"
                    }`}
                  >
                    <Icon
                      className={`h-4 w-4 shrink-0 ${active ? "text-violet-400" : "text-zinc-400"}`}
                    />
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    {(showJamDot || showWsDot) && (
                      <span
                        aria-hidden="true"
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          showJamDot ? "animate-pulse bg-violet-400" : "bg-emerald-400"
                        }`}
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>,
          document.body
        )}
    </>
  );
}


const MOBILE_ITEMS: { id: NavTab; label: string; icon: typeof Home }[] = [
  { id: "home", label: "Home", icon: Home },
  { id: "albums", label: "Albums", icon: Disc3 },
  { id: "tracks", label: "Tracks", icon: Music },
  { id: "playlists", label: "Playlists", icon: ListMusic },
];

export function SidebarNav() {
  const activeTab = useEmifyStore((s) => s.activeTab);
  const history = useEmifyStore((s) => s.history);
  const historyIndex = useEmifyStore((s) => s.historyIndex);
  const selectedPlaylistId = useEmifyStore((s) => s.selectedPlaylistId);
  const setActiveTab = useEmifyStore((s) => s.setActiveTab);
  const goBack = useEmifyStore((s) => s.goBack);
  const goForward = useEmifyStore((s) => s.goForward);
  const searchQuery = useEmifyStore((s) => s.searchQuery);
  const setSearchQuery = useEmifyStore((s) => s.setSearchQuery);
  const tracks = useEmifyStore((s) => s.tracks);
  const albums = useEmifyStore((s) => s.albums);
  const artists = useEmifyStore((s) => s.artists);
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const navigate = useEmifyStore((s) => s.navigate);
  const openAlbum = useEmifyStore((s) => s.openAlbum);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const storeSidebarCollapsed = useEmifyStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useEmifyStore((s) => s.toggleSidebar);
  const viewport = useViewportProfile();
  const isMediumViewport = viewport.width >= 740 && viewport.width < 1024;
  const [mediumOverlayOpen, setMediumOverlayOpen] = useState(false);
  useEffect(() => {
    if (!isMediumViewport && mediumOverlayOpen) {
      setMediumOverlayOpen(false);
    }
  }, [isMediumViewport, mediumOverlayOpen]);
  useEffect(() => {
    if (mediumOverlayOpen) {
      setMediumOverlayOpen(false);
    }
    // Close overlay sidebar after navigating to a new tab on medium viewports
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);
  const sidebarCollapsed = isMediumViewport ? !mediumOverlayOpen : storeSidebarCollapsed;
  const handleToggleSidebar = () => {
    if (isMediumViewport) {
      setMediumOverlayOpen((v) => !v);
    } else {
      toggleSidebar();
    }
  };
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const serverVersion = useEmifyStore((s) => s.serverVersion);
  const connectionStatus = useEmifyStore((s) => s.connectionStatus);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const wsStatus = useEmifyStore((s) => s.wsStatus);
  const jamSession = useEmifyStore((s) => s.jamSession);
  const pluginSnapshot = useSyncExternalStore(
    (cb) => gamifyPluginRegistry.subscribe(cb),
    () => gamifyPluginRegistry.getSnapshotVersion()
  );
  const picardPluginEnabled = gamifyPluginRegistry.isPluginEnabled(PICARD_TAGGER_PLUGIN_ID);
  const hasCompanionFeatures =
    Boolean(serverConfig.companionUrl?.trim()) ||
    companionConnected ||
    sessionStatus === "demo" ||
    Boolean(jamSession);
  const featureConfig = useFeatureConfig();
  const backdropMode = useSyncExternalStore(
    subscribeBackdropPrefs,
    loadBackdropPrefs,
    loadBackdropPrefs
  ).mode;
  const isFullBleedBackdrop =
    !IS_GAMIFY_LITE && backdropMode !== "off" && backdropMode !== "album-mesh";
  const [moreExpanded, setMoreExpanded] = useState<boolean>(() => {
    try {
      return localStorage.getItem("gamify_sidebar_more_expanded_v1") === "true";
    } catch {
      return false;
    }
  });
  const toggleMoreExpanded = () => {
    setMoreExpanded((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("gamify_sidebar_more_expanded_v1", String(next));
      } catch {
        // ignore
      }
      return next;
    });
  };
  const { primaryNavItems, moreNavItems } = useMemo(() => {
    const pinnedSet = new Set<string>(featureConfig.pinnedMoreNavIds);
    const core: Array<{ id: NavTab; label: string; icon: typeof Home }> = [
      { id: "favorites", label: "Favorites", icon: Heart },
    ];
    if (!IS_GAMIFY_LITE) {
      core.push({ id: "ingest", label: "Discover", icon: Compass });
    }
    core.push(
      { id: "albums", label: "Albums", icon: Disc3 },
      { id: "artists", label: "Artists", icon: Mic2 },
      { id: "playlists", label: "Playlists", icon: ListMusic }
    );

    const moreCandidates: Array<{ id: NavTab; label: string; icon: typeof Home }> = [
      { id: "tracks", label: "Tracks", icon: Music },
    ];
    if (featureConfig.insightsRadio) {
      moreCandidates.push(
        { id: "stats", label: "Stats", icon: BarChart3 },
        { id: "radio", label: "Internet Radio", icon: Radio }
      );
    }
    if (hasCompanionFeatures && featureConfig.socialLive) {
      moreCandidates.push({ id: "connect", label: "Link & Rooms", icon: Cast });
    }
    if (picardPluginEnabled && featureConfig.libraryTools) {
      const slotLabel =
        gamifyPluginRegistry
          .getUiSlots("sidebar-nav")
          .find((s) => s.pluginId === PICARD_TAGGER_PLUGIN_ID || s.navTabId === "tagger")?.label ??
        "Tag Studio";
      moreCandidates.push({ id: "tagger", label: slotLabel, icon: Tag });
    }
    for (const p of gamifyPluginRegistry.getEnabledUiViewPlugins()) {
      if (isPluginVisibleInExperience(p, featureConfig)) {
        moreCandidates.push({
          id: `plugin:${p.id}`,
          label: p.uiView?.navLabel ?? p.name,
          icon: Plug,
        });
      }
    }

    const pinned: Array<{ id: NavTab; label: string; icon: typeof Home }> = [];
    const remainingMore: Array<{ id: NavTab; label: string; icon: typeof Home }> = [];
    for (const item of moreCandidates) {
      if (pinnedSet.has(item.id as MoreNavPinId)) {
        pinned.push(item);
      } else {
        remainingMore.push(item);
      }
    }
    return {
      primaryNavItems: sortItemsByNavOrder([...core, ...pinned], featureConfig.libraryNavOrder),
      moreNavItems: sortItemsByNavOrder(remainingMore, featureConfig.moreNavOrder),
    };
  }, [hasCompanionFeatures, picardPluginEnabled, pluginSnapshot, featureConfig]);

  const [dragNavItem, setDragNavItem] = useState<{ section: "library" | "more"; id: string } | null>(
    null
  );
  const [dragOverNavId, setDragOverNavId] = useState<string | null>(null);

  const handleNavDrop = (section: "library" | "more", targetId: string) => {
    if (!dragNavItem || dragNavItem.section !== section || dragNavItem.id === targetId) {
      setDragNavItem(null);
      setDragOverNavId(null);
      return;
    }
    const list = section === "library" ? primaryNavItems : moreNavItems;
    const ids = list.map((item) => item.id);
    const fromIdx = ids.indexOf(dragNavItem.id as NavTab);
    const toIdx = ids.indexOf(targetId as NavTab);
    if (fromIdx < 0 || toIdx < 0) {
      setDragNavItem(null);
      setDragOverNavId(null);
      return;
    }
    const reordered = [...ids];
    const [moved] = reordered.splice(fromIdx, 1);
    reordered.splice(toIdx, 0, moved);
    const updated = setSidebarNavOrder(section, reordered);
    pushSidebarOrderToServer(updated.libraryNavOrder, updated.moreNavOrder);
    setDragNavItem(null);
    setDragOverNavId(null);
  };

  const showMoreList = moreExpanded;
  const setServerModalOpen = useEmifyStore((s) => s.setServerModalOpen);
  const setSettingsModalOpen = useEmifyStore((s) => s.setSettingsModalOpen);
  const logout = useEmifyStore((s) => s.logout);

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

  const openLocalPlaylist = (localPl: LocalPlaylist) => {
    const resolved = resolveLocalPlaylistTracks(localPl, tracks);
    useEmifyStore.setState({
      selectedPlaylistId: localPl.id,
      selectedPlaylistTracks: resolved,
      loadingDetail: false,
    });
    navigate("playlist_detail", { id: localPl.id });
  };

  const triggerBackgroundPlaylistSync = () => {
    const base = serverConfig.companionUrl?.trim().replace(/\/+$/, "");
    if (!base) return;
    void syncPlaylistsWithCompanion(base, companionAuthHeaders(serverConfig), accountKey);
  };

  const [creatingPlaylist, setCreatingPlaylist] = useState(false);
  const [newPlaylistName, setNewPlaylistName] = useState("");
  const [dragOverPlaylistId, setDragOverPlaylistId] = useState<string | null>(null);
  const [playlistsExpanded, setPlaylistsExpanded] = useState(false);
  const [downloadModalOpen, setDownloadModalOpen] = useState(false);
  const isWebApp = detectRuntimePlatform() === "web";

  // Live universal search state
  const [searchFocused, setSearchFocused] = useState(false);
  const [remoteSearching, setRemoteSearching] = useState(false);
  const [remoteResults, setRemoteResults] = useState<{
    tracks: Track[];
    albums: Album[];
    artists: ArtistSummary[];
  }>({ tracks: [], albums: [], artists: [] });
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const canGoBack = historyIndex > 0;
  const canGoForward = historyIndex < history.length - 1;
  const trimmedQuery = searchQuery.trim();

  // Close search dropdown on outside click
  useEffect(() => {
    if (!searchFocused) return;
    const onPointerDown = (e: PointerEvent) => {
      if (searchWrapRef.current && !searchWrapRef.current.contains(e.target as Node)) {
        setSearchFocused(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [searchFocused]);

  // Debounced live Navidrome search3 for universal results
  useEffect(() => {
    if (!searchFocused || trimmedQuery.length < 2) {
      setRemoteResults({ tracks: [], albums: [], artists: [] });
      setRemoteSearching(false);
      return;
    }
    const client = getActiveSubsonicClient();
    if (!client || serverConfig.demoMode) {
      setRemoteSearching(false);
      return;
    }

    let cancelled = false;
    setRemoteSearching(true);
    const timer = window.setTimeout(() => {
      void client
        .search(trimmedQuery, { songCount: 6, albumCount: 4, artistCount: 4 })
        .then((res) => {
          if (cancelled) return;
          setRemoteResults({
            tracks: res.tracks ?? [],
            albums: res.albums ?? [],
            artists: res.artists ?? [],
          });
        })
        .catch(() => {
          if (!cancelled) setRemoteResults({ tracks: [], albums: [], artists: [] });
        })
        .finally(() => {
          if (!cancelled) setRemoteSearching(false);
        });
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [trimmedQuery, searchFocused, serverConfig.demoMode]);

  const localResults = useMemo(() => {
    if (!trimmedQuery) {
      return {
        tracks: [] as Track[],
        albums: [] as Album[],
        artists: [] as ArtistSummary[],
        playlists: [] as Array<{ local: LocalPlaylist; summary: PlaylistSummary }>,
      };
    }
    const rank = <T,>(items: T[], getFields: (item: T) => Array<string | undefined>, limit: number): T[] => {
      const scored: Array<{ item: T; score: number }> = [];
      for (const item of items) {
        const score = fuzzyMatchAny(trimmedQuery, getFields(item));
        if (score > 0) scored.push({ item, score });
      }
      scored.sort((a, b) => b.score - a.score);
      return scored.slice(0, limit).map((s) => s.item);
    };
    return {
      tracks: rank(tracks, (t) => [t.title, t.artist, t.album], 5),
      albums: rank(albums, (a) => [a.name, a.artist], 4),
      artists: rank(artists, (a) => [a.name], 4),
      playlists: rank(localPlaylistItems, (item) => [item.local.name], 4),
    };
  }, [trimmedQuery, tracks, albums, artists, localPlaylistItems]);

  const mergedSearch = useMemo(() => {
    const mergeById = <T extends { id: string }>(a: T[], b: T[], limit: number) => {
      const seen = new Set<string>();
      const out: T[] = [];
      for (const item of [...a, ...b]) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
        if (out.length >= limit) break;
      }
      return out;
    };
    return {
      tracks: mergeById(remoteResults.tracks, localResults.tracks, 5),
      albums: mergeById(remoteResults.albums, localResults.albums, 3),
      artists: mergeById(remoteResults.artists, localResults.artists, 3),
      playlists: localResults.playlists.slice(0, 3),
    };
  }, [remoteResults, localResults]);

  const hasAnyResults =
    mergedSearch.tracks.length > 0 ||
    mergedSearch.albums.length > 0 ||
    mergedSearch.artists.length > 0 ||
    mergedSearch.playlists.length > 0;

  const isOverlayExpanded = isMediumViewport && mediumOverlayOpen;

  return (
    <>
      {isOverlayExpanded && (
        <>
          <div aria-hidden="true" className="h-full w-[64px] shrink-0" />
          <div
            aria-hidden="true"
            onClick={() => setMediumOverlayOpen(false)}
            className="fixed inset-x-0 top-0 bottom-[76px] z-30 bg-black/50 backdrop-blur-sm"
          />
        </>
      )}
      <aside
        className={`emify-shell-chrome emify-shell-left flex min-h-0 flex-col overflow-hidden transition-[width] duration-200 ${
          isFullBleedBackdrop
            ? ""
            : "border-r border-white/[0.06] bg-[#0c0d15]/92 backdrop-blur-2xl"
        } ${
          isOverlayExpanded
            ? "fixed left-0 top-0 bottom-[76px] z-40 w-[232px] shadow-2xl shadow-black/80"
            : isMediumViewport
              ? "relative h-full w-[64px] shrink-0"
              : `relative h-full shrink-0 ${sidebarCollapsed ? "w-[64px]" : "w-[216px] xl:w-[224px] 2xl:w-[244px]"}`
        }`}
      >
      {/* Subtle atmospheric cover-art glow melting into the desktop PlayerBar */}
      {currentTrack?.coverArtUrl && (
        <div
          aria-hidden="true"
          className="emify-panel-album-tint pointer-events-none absolute inset-0 -z-10 overflow-hidden"
          style={{
            maskImage: "linear-gradient(to top, black 0%, black 35%, transparent 85%)",
            WebkitMaskImage: "linear-gradient(to top, black 0%, black 35%, transparent 85%)",
          }}
        >
          <img
            src={currentTrack.coverArtUrl}
            alt=""
            loading="lazy"
            className="h-full w-full scale-150 object-cover opacity-[0.12] blur-3xl saturate-150"
          />
        </div>
      )}

      {/* Top Full Emify Logo + Navigation History + Collapse Toggle */}
      <div
        className={`flex shrink-0 items-center border-b border-white/[0.06] px-3 py-3 ${
          sidebarCollapsed ? "flex-col gap-2 px-2" : "justify-between gap-2"
        }`}
      >
        <button
          type="button"
          onClick={() => setActiveTab("home")}
          title="Gamify Home"
          aria-label="Gamify Home"
          className="flex min-w-0 items-center rounded-lg transition hover:opacity-90 focus:outline-none focus-visible:ring-1 focus-visible:ring-violet-400/50"
        >
          {sidebarCollapsed ? (
            <img
              src="/icons/iconlogo.svg"
              alt="Gamify"
              draggable={false}
              className="h-9 w-9 shrink-0 object-contain"
            />
          ) : (
            <img
              src="/icons/Fulllogo.svg"
              alt="Gamify"
              draggable={false}
              className="h-12 w-auto max-w-[150px] object-contain"
            />
          )}
        </button>

        <div className={`flex shrink-0 items-center gap-0.5 ${sidebarCollapsed ? "flex-col gap-1" : ""}`}>
          {!sidebarCollapsed && (
            <>
              <button
                type="button"
                onClick={goBack}
                disabled={!canGoBack}
                title="Back"
                aria-label="Back"
                className="flex h-7 w-7 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/[0.08] hover:text-white disabled:opacity-25"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={goForward}
                disabled={!canGoForward}
                title="Forward"
                aria-label="Forward"
                className="flex h-7 w-7 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/[0.08] hover:text-white disabled:opacity-25"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={handleToggleSidebar}
            title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.04] text-zinc-400 transition hover:bg-white/[0.1] hover:text-white"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="h-3.5 w-3.5" />
            ) : (
              <PanelLeftClose className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>

      {/* Working Universal Search Bar Underneath the Logo */}
      <div ref={searchWrapRef} className={`relative shrink-0 px-2.5 pt-2.5 ${sidebarCollapsed ? "flex justify-center px-2" : ""}`}>
        {sidebarCollapsed ? (
          <button
            type="button"
            onClick={() => {
              handleToggleSidebar();
              window.setTimeout(() => searchInputRef.current?.focus(), 60);
            }}
            title="Search library (/)"
            aria-label="Search library"
            className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.04] text-zinc-400 transition hover:bg-white/[0.1] hover:text-white"
          >
            <Search className="h-4 w-4" />
          </button>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (trimmedQuery) {
                setActiveTab("tracks");
                setSearchFocused(false);
              }
            }}
            className="relative"
          >
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              ref={searchInputRef}
              id="emify-global-search"
              type="text"
              value={searchQuery}
              onFocus={() => setSearchFocused(true)}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setSearchFocused(true);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setSearchFocused(false);
                  searchInputRef.current?.blur();
                }
              }}
              placeholder="Search (/)"
              className="h-8 w-full rounded-xl border border-white/[0.08] bg-white/[0.05] pl-8 pr-7 text-xs text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-violet-400/50 focus:bg-white/[0.08]"
            />
            {trimmedQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery("");
                  searchInputRef.current?.focus();
                }}
                aria-label="Clear search"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </form>
        )}

        {/* Instant Live Universal Search Dropdown */}
        {!sidebarCollapsed && searchFocused && trimmedQuery.length > 0 && (
          <div className="absolute left-2.5 right-2.5 top-full z-50 mt-1.5 max-h-[65vh] overflow-y-auto rounded-2xl border border-white/12 bg-[#12131f]/98 p-2 shadow-2xl shadow-black/85 backdrop-blur-2xl [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {remoteSearching && !hasAnyResults && (
              <div className="flex items-center justify-center gap-2 py-4 text-xs text-zinc-400">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-400" />
                <span>Searching library…</span>
              </div>
            )}

            {!remoteSearching && !hasAnyResults && (
              <div className="py-4 text-center text-xs text-zinc-500">
                No matches for &ldquo;{trimmedQuery}&rdquo;
              </div>
            )}

            {mergedSearch.tracks.length > 0 && (
              <div className="mb-2">
                <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  Tracks
                </div>
                {mergedSearch.tracks.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => {
                      playTrack(t, mergedSearch.tracks);
                      setSearchFocused(false);
                    }}
                    className="group flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left transition hover:bg-white/[0.08]"
                  >
                    <img
                      src={t.coverArtUrl}
                      alt={t.title}
                      className="h-7 w-7 shrink-0 rounded-md object-cover"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-white">{t.title}</div>
                      <div className="truncate text-[10px] text-zinc-400">{t.artist}</div>
                    </div>
                    <Play className="h-3 w-3 shrink-0 text-violet-300 opacity-0 group-hover:opacity-100" />
                  </button>
                ))}
              </div>
            )}

            {mergedSearch.albums.length > 0 && (
              <div className="mb-2">
                <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  Albums
                </div>
                {mergedSearch.albums.map((alb) => (
                  <button
                    key={alb.id}
                    type="button"
                    onClick={() => {
                      void openAlbum(alb);
                      setSearchFocused(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left transition hover:bg-white/[0.08]"
                  >
                    <img
                      src={alb.coverArtUrl}
                      alt={alb.name}
                      className="h-7 w-7 shrink-0 rounded-md object-cover"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-white">{alb.name}</div>
                      <div className="truncate text-[10px] text-zinc-400">{alb.artist}</div>
                    </div>
                  </button>
                ))}
              </div>
            )}

            {mergedSearch.artists.length > 0 && (
              <div className="mb-2">
                <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  Artists
                </div>
                {mergedSearch.artists.map((art) => (
                  <button
                    key={art.id}
                    type="button"
                    onClick={() => {
                      void openArtist(art.name, art.id);
                      setSearchFocused(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left transition hover:bg-white/[0.08]"
                  >
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-violet-500/20 text-violet-300">
                      <Mic2 className="h-3.5 w-3.5" />
                    </div>
                    <div className="truncate text-xs font-medium text-white">{art.name}</div>
                  </button>
                ))}
              </div>
            )}

            {mergedSearch.playlists.length > 0 && (
              <div className="mb-1">
                <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  Playlists
                </div>
                {mergedSearch.playlists.map((item) => (
                  <button
                    key={item.local.id}
                    type="button"
                    onClick={() => {
                      openLocalPlaylist(item.local);
                      setSearchFocused(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left transition hover:bg-white/[0.08]"
                  >
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-white/[0.08] text-zinc-300">
                      <ListMusic className="h-3.5 w-3.5" />
                    </div>
                    <div className="truncate text-xs font-medium text-white">{item.local.name}</div>
                  </button>
                ))}
              </div>
            )}

            <button
              type="button"
              onClick={() => {
                setActiveTab("tracks");
                setSearchFocused(false);
              }}
              className="mt-1 flex w-full items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] py-1.5 text-[11px] font-medium text-violet-300 transition hover:bg-violet-500/15"
            >
              <Search className="h-3 w-3" />
              <span>View all results in Tracks</span>
            </button>
          </div>
        )}
      </div>

      {/* Scrollable Home + Core Nav + Collapsible More + Collapsible Playlists */}
      <div className="flex-1 space-y-3.5 overflow-y-auto px-2.5 py-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {/* Standalone Home */}
        <div>
          <button
            type="button"
            onClick={() => setActiveTab("home")}
            title="Home"
            className={`ui-pressable flex h-9 w-full items-center gap-2.5 rounded-xl px-2.5 text-[13px] font-medium ${
              activeTab === "home"
                ? "bg-white/[0.09] text-white ring-1 ring-white/[0.11] backdrop-blur-md"
                : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-100"
            } ${sidebarCollapsed ? "justify-center px-0" : ""}`}
          >
            <Home
              className={`h-4 w-4 shrink-0 ${
                activeTab === "home" ? "text-violet-400" : "text-zinc-400"
              }`}
            />
            {!sidebarCollapsed && <span className="truncate">Home</span>}
          </button>
        </div>

        {/* Core Must-Have Navigation (Discover, Favorites, Albums, Artists, Playlists + Pinned) */}
        <div className="space-y-0.5 border-t border-white/[0.06] pt-3">
          {!sidebarCollapsed && (
            <div className="mb-1.5 px-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              Library
            </div>
          )}
          {primaryNavItems.map(({ id, label, icon: Icon }) => {
            const active =
              activeTab === id ||
              (id === "playlists" && activeTab === "playlist_detail") ||
              (id === "albums" && activeTab === "album_detail") ||
              (id === "artists" && activeTab === "artist_detail");
            const showJamDot = id === "connect" && Boolean(jamSession);
            const showWsDot = id === "connect" && !jamSession && wsStatus === "connected";
            return (
              <button
                key={id}
                type="button"
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = "move";
                  setDragNavItem({ section: "library", id });
                }}
                onDragOver={(e) => {
                  if (dragNavItem?.section === "library" && dragNavItem.id !== id) {
                    e.preventDefault();
                    setDragOverNavId(id);
                  }
                }}
                onDragLeave={() => {
                  if (dragOverNavId === id) setDragOverNavId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  handleNavDrop("library", id);
                }}
                onDragEnd={() => {
                  setDragNavItem(null);
                  setDragOverNavId(null);
                }}
                onClick={() => setActiveTab(id)}
                title={`${label} (drag to reorder)`}
                className={`ui-pressable flex h-9 w-full items-center gap-2.5 rounded-xl px-2.5 text-[13px] font-medium ${
                  active
                    ? "bg-white/[0.09] text-white ring-1 ring-white/[0.11] backdrop-blur-md"
                    : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-100"
                } ${sidebarCollapsed ? "justify-center px-0" : ""} ${
                  dragOverNavId === id && dragNavItem?.section === "library"
                    ? "ring-2 ring-violet-400/70"
                    : ""
                }`}
              >
                <Icon className={`h-4 w-4 shrink-0 ${active ? "text-violet-400" : "text-zinc-400"}`} />
                {!sidebarCollapsed && <span className="truncate">{label}</span>}
                {(showJamDot || showWsDot) && (
                  <span
                    aria-hidden="true"
                    className={`ml-auto h-2 w-2 shrink-0 rounded-full ${
                      showJamDot ? "animate-pulse bg-violet-400" : "bg-emerald-400"
                    }`}
                  />
                )}
              </button>
            );
          })}
        </div>

        {/* Collapsible "More" Dropdown (Expanded) OR Photoshop-Style Flyout Popout (Collapsed) */}
        {moreNavItems.length > 0 && (
          <div className="space-y-0.5 border-t border-white/[0.06] pt-3" data-testid="sidebar-more-section">
            {sidebarCollapsed ? (
              <RailMoreFlyoutButton
                items={moreNavItems}
                activeTab={activeTab}
                onSelect={(id) => setActiveTab(id)}
                jamSessionActive={Boolean(jamSession)}
                wsConnected={wsStatus === "connected"}
                testId="sidebar-more-flyout-btn"
              />
            ) : (
              <>
                <button
                  type="button"
                  data-testid="sidebar-more-toggle"
                  onClick={toggleMoreExpanded}
                  aria-expanded={showMoreList}
                  className="ui-pressable mb-1 flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-[11px] font-semibold uppercase tracking-wider text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200 focus:outline-none focus-visible:ring-1 focus-visible:ring-violet-400/50"
                >
                  {showMoreList ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                  )}
                  <span className="truncate">More</span>
                  <span className="rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-zinc-500">
                    {moreNavItems.length}
                  </span>
                  {!showMoreList && (Boolean(jamSession) || wsStatus === "connected") && (
                    <span
                      aria-hidden="true"
                      className={`ml-auto h-2 w-2 shrink-0 rounded-full ${
                        jamSession ? "animate-pulse bg-violet-400" : "bg-emerald-400"
                      }`}
                    />
                  )}
                </button>
                {showMoreList &&
                  moreNavItems.map(({ id, label, icon: Icon }) => {
                    const active = activeTab === id;
                    const showJamDot = id === "connect" && Boolean(jamSession);
                    const showWsDot = id === "connect" && !jamSession && wsStatus === "connected";
                    return (
                      <button
                        key={id}
                        type="button"
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.effectAllowed = "move";
                          setDragNavItem({ section: "more", id });
                        }}
                        onDragOver={(e) => {
                          if (dragNavItem?.section === "more" && dragNavItem.id !== id) {
                            e.preventDefault();
                            setDragOverNavId(id);
                          }
                        }}
                        onDragLeave={() => {
                          if (dragOverNavId === id) setDragOverNavId(null);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          handleNavDrop("more", id);
                        }}
                        onDragEnd={() => {
                          setDragNavItem(null);
                          setDragOverNavId(null);
                        }}
                        onClick={() => setActiveTab(id)}
                        title={`${label} (drag to reorder)`}
                        className={`ui-pressable flex h-9 w-full items-center gap-2.5 rounded-xl px-2.5 text-[13px] font-medium ${
                          active
                            ? "bg-white/[0.09] text-white ring-1 ring-white/[0.11] backdrop-blur-md"
                            : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-100"
                        } ${
                          dragOverNavId === id && dragNavItem?.section === "more"
                            ? "ring-2 ring-violet-400/70"
                            : ""
                        }`}
                      >
                        <Icon
                          className={`h-4 w-4 shrink-0 ${active ? "text-violet-400" : "text-zinc-400"}`}
                        />
                        <span className="truncate">{label}</span>
                        {(showJamDot || showWsDot) && (
                          <span
                            aria-hidden="true"
                            className={`ml-auto h-2 w-2 shrink-0 rounded-full ${
                              showJamDot ? "animate-pulse bg-violet-400" : "bg-emerald-400"
                            }`}
                          />
                        )}
                      </button>
                    );
                  })}
              </>
            )}
          </div>
        )}

        {/* Collapsible Playlists Dropdown (Local-First Account-Synced) */}
        {!sidebarCollapsed && (
          <div className="space-y-1 border-t border-white/[0.06] pt-3" data-testid="sidebar-playlists-section">
            <div className="flex items-center justify-between gap-1 px-1">
              <button
                type="button"
                onClick={() => setPlaylistsExpanded((v) => !v)}
                aria-expanded={playlistsExpanded}
                className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-[11px] font-semibold uppercase tracking-wider text-zinc-400 transition hover:bg-white/[0.05] hover:text-zinc-200"
              >
                {playlistsExpanded ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                )}
                <span className="truncate">Playlists</span>
                <span
                  data-testid="sidebar-playlists-count"
                  className="rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-zinc-500"
                >
                  {localPlaylistItems.length}
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setPlaylistsExpanded(true);
                  setCreatingPlaylist((v) => !v);
                }}
                title="Create Playlist"
                aria-label="Create Playlist"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.04] text-zinc-400 transition hover:bg-white/[0.1] hover:text-white"
              >
                <Plus className="h-3 w-3" />
              </button>
            </div>

            {creatingPlaylist && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const trimmed = newPlaylistName.trim();
                  if (trimmed) {
                    const created = createLocalPlaylist(accountKey, trimmed);
                    setNewPlaylistName("");
                    setCreatingPlaylist(false);
                    triggerBackgroundPlaylistSync();
                    notify(`Created playlist "${created.name}"`, { tone: "success" });
                    openLocalPlaylist(created);
                  }
                }}
                className="px-1 pt-1"
              >
                <input
                  type="text"
                  autoFocus
                  value={newPlaylistName}
                  onChange={(e) => setNewPlaylistName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setCreatingPlaylist(false);
                      setNewPlaylistName("");
                    }
                  }}
                  placeholder="New playlist name…"
                  aria-label="New playlist name"
                  className="h-8 w-full rounded-lg border border-violet-500/40 bg-white/[0.05] px-2.5 text-xs text-white placeholder-zinc-500 outline-none"
                />
              </form>
            )}

            {playlistsExpanded && (
              <div className="space-y-0.5 pt-0.5">
                {localPlaylistItems.length === 0 ? (
                  <div className="px-2 py-2 text-[11px] text-zinc-500">
                    No playlists yet.{" "}
                    <button
                      type="button"
                      onClick={() => setActiveTab("playlists")}
                      className="text-violet-300 hover:text-violet-200 hover:underline"
                    >
                      Open Playlists
                    </button>
                  </div>
                ) : (
                  localPlaylistItems.map(({ local, summary: pl }) => {
                    const isSelected = activeTab === "playlist_detail" && selectedPlaylistId === local.id;
                    const isDropTarget = dragOverPlaylistId === local.id;
                    return (
                      <button
                        key={local.id}
                        type="button"
                        onClick={() => openLocalPlaylist(local)}
                        onDragOver={(e) => {
                          if (e.dataTransfer.types.includes("application/x-emify-track-id")) {
                            e.preventDefault();
                            if (dragOverPlaylistId !== local.id) setDragOverPlaylistId(local.id);
                          }
                        }}
                        onDragLeave={() => {
                          if (dragOverPlaylistId === local.id) setDragOverPlaylistId(null);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          setDragOverPlaylistId(null);
                          const trackId = e.dataTransfer.getData("application/x-emify-track-id");
                          if (trackId) {
                            const nextIds = local.trackIds.includes(trackId)
                              ? local.trackIds
                              : [...local.trackIds, trackId];
                            const matchedTrack = tracks.find((t) => t.id === trackId);
                            const nextSnap =
                              matchedTrack && !local.tracksSnapshot.some((t) => t.id === trackId)
                                ? [...local.tracksSnapshot, matchedTrack]
                                : local.tracksSnapshot;
                            const updated = updateLocalPlaylist(accountKey, local.id, {
                              trackIds: nextIds,
                              tracksSnapshot: nextSnap,
                            });
                            if (updated && selectedPlaylistId === local.id) {
                              useEmifyStore.setState({
                                selectedPlaylistTracks: resolveLocalPlaylistTracks(updated, tracks),
                              });
                            }
                            triggerBackgroundPlaylistSync();
                            notify(`Added track to "${local.name}"`, { tone: "success" });
                          }
                        }}
                        className={`group flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left transition ${
                          isDropTarget
                            ? "bg-violet-500/25 text-white ring-1 ring-violet-400"
                            : isSelected
                              ? "bg-white/[0.09] text-violet-200 ring-1 ring-white/[0.1]"
                              : "hover:bg-white/[0.05]"
                        }`}
                      >
                        {pl.coverArtUrl ? (
                          <img
                            src={pl.coverArtUrl}
                            alt={pl.name}
                            loading="lazy"
                            className="h-7 w-7 shrink-0 rounded-md object-cover ring-1 ring-white/10"
                          />
                        ) : (
                          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-violet-500/15 text-violet-300 ring-1 ring-white/10">
                            <Music className="h-3.5 w-3.5" />
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-zinc-200 group-hover:text-white">
                            {pl.name}
                          </div>
                          <div className="truncate text-[10px] text-zinc-500">
                            {pl.songCount} {pl.songCount === 1 ? "track" : "tracks"}
                            {pl.durationLabel ? ` · ${pl.durationLabel}` : ""}
                          </div>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Web-only Download Native Gamify App CTA */}
      {isWebApp && (
        <div className="border-t border-white/[0.06] px-2.5 py-2">
          <button
            type="button"
            onClick={() => setDownloadModalOpen(true)}
            title="Download Gamify Desktop & Android Apps"
            aria-label="Download Gamify"
            className={`flex w-full items-center gap-2 rounded-xl border border-violet-500/25 bg-violet-500/10 text-xs font-semibold text-violet-200 transition hover:border-violet-400/45 hover:bg-violet-500/20 hover:text-white ${
              sidebarCollapsed ? "h-9 justify-center px-0" : "px-2.5 py-2"
            }`}
          >
            <Download className="h-3.5 w-3.5 shrink-0 text-violet-300" />
            {!sidebarCollapsed && <span className="truncate">Download Gamify</span>}
          </button>
        </div>
      )}

      {/* Compact Server Connection & Account Footer */}
      <div
        className={`border-t border-white/[0.06] p-2 ${
          sidebarCollapsed ? "flex flex-col items-center gap-1.5" : "flex items-center gap-1"
        }`}
      >
        <button
          type="button"
          onClick={() => setServerModalOpen(true)}
          title="Server settings"
          className={`flex items-center gap-2 rounded-xl px-2 py-1.5 text-left transition hover:bg-white/[0.06] ${
            sidebarCollapsed ? "h-9 w-9 justify-center px-0" : "min-w-0 flex-1"
          }`}
        >
          <div className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-white/[0.06]">
            <Server className="h-3.5 w-3.5 text-zinc-300" />
            <span
              className={`absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full ring-2 ring-[#0c0d15] ${
                connectionStatus === "connected" || companionConnected
                  ? "bg-emerald-400"
                  : serverConfig.localOnlyMode || connectionStatus === "demo"
                    ? "bg-violet-400"
                    : "bg-amber-400"
              }`}
            />
          </div>
          {!sidebarCollapsed && (
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-medium text-zinc-200">
                {serverConfig.localOnlyMode
                  ? "Local Library"
                  : sessionStatus === "authenticated"
                    ? serverConfig.username || "Navidrome Live"
                    : "Demo Mode"}
              </div>
              <div className="truncate text-[10px] text-zinc-500">
                {companionConnected
                  ? serverConfig.localOnlyMode
                    ? "GCI - Toolset Active"
                    : "Gamify Connect Online"
                  : serverConfig.localOnlyMode
                    ? "Local Offline Mode"
                    : connectionStatus === "disconnected"
                      ? "Offline Mode"
                      : serverVersion || "Click to configure"}
              </div>
            </div>
          )}
        </button>

        <button
          type="button"
          onClick={() => setSettingsModalOpen(true)}
          aria-label="Settings"
          title="Settings"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/[0.08] hover:text-white"
        >
          <Settings className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={logout}
          aria-label="Sign out"
          title="Sign out"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/[0.08] hover:text-white"
        >
          <LogOut className="h-3.5 w-3.5" />
        </button>
      </div>
      {isWebApp && (
        <DownloadGamifyModal
          open={downloadModalOpen}
          onClose={() => setDownloadModalOpen(false)}
        />
      )}
      </aside>
    </>
  );
}

export function LandscapeIconRail({ onOpenSearch }: { onOpenSearch?: () => void }) {
  const activeTab = useEmifyStore((s) => s.activeTab);
  const setActiveTab = useEmifyStore((s) => s.setActiveTab);
  const setSettingsModalOpen = useEmifyStore((s) => s.setSettingsModalOpen);
  const wsStatus = useEmifyStore((s) => s.wsStatus);
  const jamSession = useEmifyStore((s) => s.jamSession);
  const viewport = useViewportProfile();
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const pluginSnapshot = useSyncExternalStore(
    (cb) => gamifyPluginRegistry.subscribe(cb),
    () => gamifyPluginRegistry.getSnapshotVersion()
  );
  const picardPluginEnabled = gamifyPluginRegistry.isPluginEnabled(PICARD_TAGGER_PLUGIN_ID);
  const hasCompanionFeatures =
    Boolean(serverConfig.companionUrl?.trim()) ||
    companionConnected ||
    sessionStatus === "demo" ||
    Boolean(jamSession);
  const featureConfig = useFeatureConfig();
  const { primaryRailItems, moreRailItems } = useMemo(() => {
    const pinnedSet = new Set<string>(featureConfig.pinnedMoreNavIds);
    const core: NavItemDef[] = [{ id: "home", label: "Home", icon: Home }];
    if (!IS_GAMIFY_LITE) {
      core.push({ id: "ingest", label: "Discover", icon: Compass });
    }
    core.push(
      { id: "favorites", label: "Favorites", icon: Heart },
      { id: "albums", label: "Albums", icon: Disc3 },
      { id: "artists", label: "Artists", icon: Mic2 },
      { id: "playlists", label: "Playlists", icon: ListMusic }
    );

    const moreCandidates: NavItemDef[] = [{ id: "tracks", label: "Tracks", icon: Music }];
    if (featureConfig.insightsRadio) {
      moreCandidates.push(
        { id: "stats", label: "Stats", icon: BarChart3 },
        { id: "radio", label: "Internet Radio", icon: Radio }
      );
    }
    if (hasCompanionFeatures && featureConfig.socialLive) {
      moreCandidates.push({ id: "connect", label: "Link & Rooms", icon: Cast });
    }
    if (picardPluginEnabled && featureConfig.libraryTools) {
      const slotLabel =
        gamifyPluginRegistry
          .getUiSlots("sidebar-nav")
          .find((s) => s.pluginId === PICARD_TAGGER_PLUGIN_ID || s.navTabId === "tagger")?.label ??
        "Tag Studio";
      moreCandidates.push({ id: "tagger", label: slotLabel, icon: Tag });
    }
    if (featureConfig.libraryTools) {
      for (const p of gamifyPluginRegistry.getEnabledUiViewPlugins()) {
        moreCandidates.push({
          id: `plugin:${p.id}`,
          label: p.uiView?.navLabel ?? p.name,
          icon: Plug,
        });
      }
    }

    const pinned: NavItemDef[] = [];
    const remaining: NavItemDef[] = [];
    for (const item of moreCandidates) {
      if (pinnedSet.has(item.id as MoreNavPinId)) pinned.push(item);
      else remaining.push(item);
    }
    return { primaryRailItems: [...core, ...pinned], moreRailItems: remaining };
  }, [hasCompanionFeatures, picardPluginEnabled, pluginSnapshot, featureConfig]);

  const railScrollRef = useRef<HTMLDivElement>(null);
  const [railCanScrollUp, setRailCanScrollUp] = useState(false);
  const [railCanScrollDown, setRailCanScrollDown] = useState(false);

  const syncRailScrollHints = () => {
    const el = railScrollRef.current;
    if (!el) return;
    setRailCanScrollUp(el.scrollTop > 4);
    setRailCanScrollDown(el.scrollTop + el.clientHeight < el.scrollHeight - 4);
  };

  useEffect(() => {
    syncRailScrollHints();
    const el = railScrollRef.current;
    if (!el) return;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncRailScrollHints) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [primaryRailItems.length, viewport.height]);

  if (viewport.posture === "foldable_unfolded") {
    return null;
  }

  return (
    <nav
      aria-label="Primary navigation"
      className="landscape-phone-nav-rail flex h-dvh shrink-0 flex-col items-center justify-between border-r border-white/[0.07] bg-[#08090f]/95 py-[max(0.5rem,env(safe-area-inset-top))] pb-[max(0.5rem,env(safe-area-inset-bottom))] pl-[max(0.5rem,env(safe-area-inset-left))] pr-1.5 backdrop-blur-2xl"
    >
      <div className="relative flex min-h-0 flex-1 flex-col items-center overflow-hidden">
        {railCanScrollUp && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-5 items-start justify-center bg-gradient-to-b from-[#08090f] via-[#08090f]/80 to-transparent pt-0.5"
          >
            <ChevronUp className="h-3 w-3 text-violet-300/80" />
          </div>
        )}
        <div
          ref={railScrollRef}
          onScroll={syncRailScrollHints}
          className="flex flex-1 flex-col items-center gap-1 overflow-y-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {onOpenSearch && (
            <button
              type="button"
              onClick={onOpenSearch}
              aria-label="Search"
              title="Search (/)"
              className="ui-pressable mb-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.04] text-zinc-400 hover:bg-white/[0.1] hover:text-white"
            >
              <Search className="h-4 w-4" />
            </button>
          )}

          {primaryRailItems.map(({ id, label, icon: Icon }) => {
            const active =
              activeTab === id ||
              (id === "albums" && activeTab === "album_detail") ||
              (id === "artists" && activeTab === "artist_detail") ||
              (id === "playlists" && activeTab === "playlist_detail");
            const showJamDot = id === "connect" && Boolean(jamSession);
            const showWsDot = id === "connect" && !jamSession && wsStatus === "connected";
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                aria-label={label}
                title={label}
                className={`ui-pressable relative flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                  active
                    ? "bg-violet-500/20 text-violet-300 ring-1 ring-violet-400/40"
                    : "text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100"
                }`}
              >
                <Icon className="h-4 w-4" />
                {(showJamDot || showWsDot) && (
                  <span
                    aria-hidden="true"
                    className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full ${
                      showJamDot ? "animate-pulse bg-violet-400" : "bg-emerald-400"
                    }`}
                  />
                )}
              </button>
            );
          })}
        </div>
        {railCanScrollDown && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex h-5 items-end justify-center bg-gradient-to-t from-[#08090f] via-[#08090f]/80 to-transparent pb-0.5"
          >
            <ChevronDown className="h-3 w-3 text-violet-300/80" />
          </div>
        )}
      </div>

      {/* Pinned Footer: More Flyout + Settings (always visible above bottom edge) */}
      <div className="mt-1 flex shrink-0 flex-col items-center gap-1 border-t border-white/[0.07] pt-1.5">
        {moreRailItems.length > 0 && (
          <RailMoreFlyoutButton
            items={moreRailItems}
            activeTab={activeTab}
            onSelect={(id) => setActiveTab(id)}
            jamSessionActive={Boolean(jamSession)}
            wsConnected={wsStatus === "connected"}
            testId="landscape-rail-more-flyout-btn"
            buttonClassName={`ui-pressable relative flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
              moreRailItems.some((i) => i.id === activeTab)
                ? "bg-violet-500/20 text-violet-300 ring-1 ring-violet-400/40"
                : "text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100"
            }`}
          />
        )}

        <button
          type="button"
          onClick={() => setSettingsModalOpen(true)}
          aria-label="Settings"
          title="Settings"
          className="ui-pressable flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100"
        >
          <Settings className="h-4 w-4" />
        </button>
      </div>
    </nav>
  );
}

export function MobileBottomNav({
  mobileNavOpen = false,
  onToggleMore,
}: {
  mobileNavOpen?: boolean;
  onToggleMore?: () => void;
} = {}) {
  const activeTab = useEmifyStore((s) => s.activeTab);
  const setActiveTab = useEmifyStore((s) => s.setActiveTab);
  const wsStatus = useEmifyStore((s) => s.wsStatus);
  const jamSession = useEmifyStore((s) => s.jamSession);
  const viewport = useViewportProfile();

  if (viewport.posture === "foldable_unfolded") {
    return null;
  }

  const isSecondaryActive =
    activeTab === "favorites" ||
    activeTab === "artists" ||
    activeTab === "artist_detail" ||
    activeTab === "stats" ||
    activeTab === "radio" ||
    activeTab === "ingest" ||
    activeTab === "connect";
  const showJamDot = Boolean(jamSession);
  const showWsDot = !jamSession && wsStatus === "connected";

  return (
    <nav className="landscape-phone-hide fixed inset-x-0 bottom-0 z-50 flex items-center justify-around border-t border-white/[0.08] bg-[#0a0b11]/[0.98] px-1 pt-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))] pl-[max(0.25rem,env(safe-area-inset-left))] pr-[max(0.25rem,env(safe-area-inset-right))] backdrop-blur-2xl md:hidden">
      {MOBILE_ITEMS.map(({ id, label, icon: Icon }) => {
        const active =
          !mobileNavOpen &&
          (activeTab === id ||
            (id === "albums" && activeTab === "album_detail") ||
            (id === "playlists" && activeTab === "playlist_detail"));
        return (
          <button
            key={id}
            type="button"
            onClick={() => {
              if (mobileNavOpen) onToggleMore?.();
              setActiveTab(id);
            }}
            className={`relative flex min-h-[44px] min-w-[44px] flex-1 flex-col items-center justify-center gap-0.5 rounded-lg px-1 py-1 text-[10px] font-medium transition-all duration-200 active:scale-90 ${
              active ? "text-violet-400" : "text-zinc-400"
            }`}
          >
            <span
              aria-hidden="true"
              className={`absolute top-0.5 h-0.5 rounded-full bg-violet-400 transition-all duration-200 ${
                active ? "w-5 opacity-100" : "w-0 opacity-0"
              }`}
            />
            <Icon className={`h-5 w-5 transition-transform duration-200 ${active ? "scale-110" : "scale-100"}`} />
            <span className="truncate">{label}</span>
          </button>
        );
      })}
      <button
        type="button"
        onClick={() => onToggleMore?.()}
        aria-label="Open navigation menu"
        aria-expanded={mobileNavOpen}
        className={`relative flex min-h-[44px] min-w-[44px] flex-1 flex-col items-center justify-center gap-0.5 rounded-lg px-1 py-1 text-[10px] font-medium transition active:scale-95 ${
          mobileNavOpen || isSecondaryActive ? "text-violet-400" : "text-zinc-400"
        }`}
      >
        <LayoutGrid className="h-5 w-5" />
        <span className="truncate">More</span>
        {(showJamDot || showWsDot) && (
          <span
            aria-hidden="true"
            className={`absolute right-2.5 top-1.5 h-2 w-2 rounded-full ${
              showJamDot ? "animate-pulse bg-violet-400" : "bg-emerald-400"
            }`}
          />
        )}
      </button>
    </nav>
  );
}
