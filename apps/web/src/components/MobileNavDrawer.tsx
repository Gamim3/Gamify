import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  BarChart3,
  Car,
  Cast,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Compass,
  Tag,
  Disc3,
  Download,
  Heart,
  Home,
  ListMusic,
  LogOut,
  Mic2,
  Music,
  Plug,
  Plus,
  Radio,
  Search,
  Server,
  Settings,
  X,
} from "lucide-react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { sortItemsByNavOrder, useFeatureConfig, type MoreNavPinId } from "../lib/featurePacks";
import {
  createLocalPlaylist,
  getLocalPlaylistsAccountKey,
  loadLocalPlaylists,
  subscribeLocalPlaylists,
  toPlaylistSummary,
} from "../lib/localPlaylists";
import { detectRuntimePlatform } from "../lib/nativeBridge";
import { gamifyPluginRegistry, isPluginVisibleInExperience } from "../lib/pluginRegistry";
import { PICARD_TAGGER_PLUGIN_ID } from "../plugins/picardTaggerPlugin";
import { useEmifyStore } from "../store/useEmifyStore";
import type { NavTab } from "../types/music";
import { DownloadGamifyModal } from "./DownloadGamifyModal";

export interface MobileNavDrawerProps {
  open: boolean;
  onClose: () => void;
}


export function MobileNavDrawer({ open, onClose }: MobileNavDrawerProps) {
  const activeTab = useEmifyStore((s) => s.activeTab);
  const history = useEmifyStore((s) => s.history);
  const historyIndex = useEmifyStore((s) => s.historyIndex);
  const selectedPlaylistId = useEmifyStore((s) => s.selectedPlaylistId);
  const searchQuery = useEmifyStore((s) => s.searchQuery);
  const currentTrack = useEmifyStore((s) => s.currentTrack);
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
  const [moreExpanded, setMoreExpanded] = useState(false);
  const { primaryDrawerItems, moreDrawerItems } = useMemo(() => {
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
      primaryDrawerItems: sortItemsByNavOrder([...core, ...pinned], featureConfig.libraryNavOrder),
      moreDrawerItems: sortItemsByNavOrder(remainingMore, featureConfig.moreNavOrder),
    };
  }, [hasCompanionFeatures, picardPluginEnabled, pluginSnapshot, featureConfig]);
  const showMoreDrawer = moreExpanded;

  const setActiveTab = useEmifyStore((s) => s.setActiveTab);
  const goBack = useEmifyStore((s) => s.goBack);
  const goForward = useEmifyStore((s) => s.goForward);
  const setSearchQuery = useEmifyStore((s) => s.setSearchQuery);
  const openPlaylist = useEmifyStore((s) => s.openPlaylist);
  const setServerModalOpen = useEmifyStore((s) => s.setServerModalOpen);
  const setSettingsModalOpen = useEmifyStore((s) => s.setSettingsModalOpen);
  const setCarModeOpen = useEmifyStore((s) => s.setCarModeOpen);
  const logout = useEmifyStore((s) => s.logout);

  const [localPlVersion, setLocalPlVersion] = useState(0);
  useEffect(() => subscribeLocalPlaylists(() => setLocalPlVersion((v) => v + 1)), []);
  const accountKey = useMemo(() => getLocalPlaylistsAccountKey(serverConfig), [serverConfig]);
  const localPlaylists = useMemo(
    () => loadLocalPlaylists(accountKey).map((pl) => toPlaylistSummary(pl)),
    [accountKey, localPlVersion]
  );

  const [playlistsExpanded, setPlaylistsExpanded] = useState(false);
  const [downloadModalOpen, setDownloadModalOpen] = useState(false);
  const [logoutConfirm, setLogoutConfirm] = useState(false);
  const isWebApp = detectRuntimePlatform() === "web";
  const [creatingPlaylist, setCreatingPlaylist] = useState(false);
  const [newPlaylistName, setNewPlaylistName] = useState("");
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const dismissTimerRef = useRef<number | null>(null);
  const dragRef = useRef<{
    startX: number;
    startY: number;
    lastY: number;
    lastTime: number;
    velY: number;
    axis: "x" | "y" | null;
  } | null>(null);

  useEffect(() => {
    if (!open) {
      setDragY(0);
      setDragging(false);
      setDismissing(false);
      dragRef.current = null;
      if (dismissTimerRef.current !== null) {
        window.clearTimeout(dismissTimerRef.current);
        dismissTimerRef.current = null;
      }
    }
  }, [open]);

  const dismissAnimated = () => {
    if (dismissing) return;
    setDragging(false);
    setDismissing(true);
    const vh = typeof window !== "undefined" ? window.innerHeight || 800 : 800;
    setDragY(vh);
    dismissTimerRef.current = window.setTimeout(() => {
      dismissTimerRef.current = null;
      setDismissing(false);
      setDragY(0);
      onClose();
    }, 220);
  };

  const handleSheetTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (dismissing) return;
    const t = e.touches[0];
    if (!t) return;
    // Only allow swipe-down when inner scroll container is at the top (or touch is on header/handle)
    const scroller = scrollRef.current;
    if (scroller && scroller.contains(e.target as Node) && scroller.scrollTop > 2) {
      dragRef.current = null;
      return;
    }
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    dragRef.current = {
      startX: t.clientX,
      startY: t.clientY,
      lastY: t.clientY,
      lastTime: now,
      velY: 0,
      axis: null,
    };
  };

  const handleSheetTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const st = dragRef.current;
    const t = e.touches[0];
    if (!st || !t) return;
    const dx = t.clientX - st.startX;
    const dy = t.clientY - st.startY;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const dt = Math.max(1, now - st.lastTime);
    st.velY = st.velY * 0.55 + ((t.clientY - st.lastY) / dt) * 0.45;
    st.lastY = t.clientY;
    st.lastTime = now;
    if (!st.axis) {
      if (Math.abs(dx) > 6 || Math.abs(dy) > 6) {
        st.axis = Math.abs(dy) >= Math.abs(dx) ? "y" : "x";
      } else {
        return;
      }
    }
    if (st.axis !== "y") return;
    if (dy > 0) {
      setDragging(true);
      setDragY(dy);
    } else if (dragging) {
      setDragY(0);
    }
  };

  const handleSheetTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    const st = dragRef.current;
    dragRef.current = null;
    if (!st) return;
    const t = e.changedTouches[0];
    const dy = t ? t.clientY - st.startY : dragY;
    if (st.axis === "y" && (dy > 85 || (dy > 20 && st.velY > 0.4))) {
      dismissAnimated();
      return;
    }
    setDragging(false);
    setDragY(0);
  };

  const canGoBack = historyIndex > 0;
  const canGoForward = historyIndex < history.length - 1;

  useEffect(() => {
    if (!logoutConfirm) return;
    const t = window.setTimeout(() => setLogoutConfirm(false), 4000);
    return () => window.clearTimeout(t);
  }, [logoutConfirm]);

  useEffect(() => {
    if (!open) {
      setLogoutConfirm(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const handleNavigate = (tab: NavTab) => {
    setActiveTab(tab);
    onClose();
  };

  return (
    <div
      className="fixed inset-x-0 top-0 bottom-[calc(58px+env(safe-area-inset-bottom))] z-40 flex items-stretch justify-center md:hidden"
      role="presentation"
    >
      {/* Backdrop (above bottom nav so MobileBottomNav remains visible & interactive) */}
      <div
        aria-hidden="true"
        onClick={dismissAnimated}
        style={{
          opacity: dragY > 0 ? Math.max(0.08, 1 - dragY / 380) : 1,
          transition: dragging ? "none" : "opacity 220ms ease-out",
        }}
        className={`${
          dragging || dismissing || dragY > 0 ? "" : "animate-backdrop-fade"
        } fixed inset-x-0 top-0 bottom-[calc(58px+env(safe-area-inset-bottom))] bg-black/70 backdrop-blur-sm`}
      />

      {/* Full-Height "More" Drawer (reaches top of screen, keeps bottom nav visible) */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Navigation menu"
        onTouchStart={handleSheetTouchStart}
        onTouchMove={handleSheetTouchMove}
        onTouchEnd={handleSheetTouchEnd}
        onTouchCancel={handleSheetTouchEnd}
        style={{
          transform: dragY > 0 ? `translate3d(0, ${dragY}px, 0)` : "translate3d(0, 0, 0)",
          transition: dragging
            ? "none"
            : dismissing
              ? "transform 240ms cubic-bezier(0.32, 0.72, 0, 1)"
              : "transform 280ms cubic-bezier(0.22, 1, 0.36, 1)",
        }}
        className={`${
          dragging || dismissing || dragY > 0 ? "" : "animate-sheet-enter-up"
        } relative z-10 flex h-full w-full max-w-lg flex-col overflow-hidden border-b border-white/[0.08] bg-[#0c0d15]/[0.98] shadow-2xl shadow-black/90 backdrop-blur-2xl pt-[max(0.75rem,env(safe-area-inset-top))] pb-3 pl-[max(0.875rem,env(safe-area-inset-left))] pr-[max(0.875rem,env(safe-area-inset-right))] will-change-transform`}
      >
        {/* Subtle atmospheric cover-art glow matching Desktop SidebarNav */}
        {currentTrack?.coverArtUrl && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 -z-10 overflow-hidden"
            style={{
              maskImage: "linear-gradient(to top, black 0%, black 35%, transparent 85%)",
              WebkitMaskImage: "linear-gradient(to top, black 0%, black 35%, transparent 85%)",
            }}
          >
            <img
              src={currentTrack.coverArtUrl}
              alt=""
              loading="lazy"
              className="h-full w-full scale-150 object-cover opacity-[0.14] blur-3xl saturate-150"
            />
          </div>
        )}

        {/* Header: Full Gamify Logo + History Arrows + Close */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/[0.06] pb-3">
          <button
            type="button"
            onClick={() => handleNavigate("home")}
            aria-label="Gamify Home"
            title="Gamify Home"
            className="flex min-w-0 items-center rounded-lg transition hover:opacity-90"
          >
            <img
              src="/icons/Fulllogo.svg"
              alt="Gamify"
              draggable={false}
              className="h-10 w-auto max-w-[140px] object-contain"
            />
          </button>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => {
                goBack();
                onClose();
              }}
              disabled={!canGoBack}
              aria-label="Go back"
              title="Back"
              className="flex h-9 w-9 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/[0.08] hover:text-white disabled:opacity-30"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                goForward();
                onClose();
              }}
              disabled={!canGoForward}
              aria-label="Go forward"
              title="Forward"
              className="flex h-9 w-9 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/[0.08] hover:text-white disabled:opacity-30"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                onClose();
                setSettingsModalOpen(true);
              }}
              aria-label="Settings"
              title="Settings"
              className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full text-zinc-300 transition hover:bg-white/[0.08] hover:text-white"
            >
              <Settings className="h-4 w-4" />
            </button>
            <button
              type="button"
              data-testid="mobile-drawer-logout-btn"
              onClick={() => {
                if (!logoutConfirm) {
                  setLogoutConfirm(true);
                  return;
                }
                setLogoutConfirm(false);
                onClose();
                logout();
              }}
              aria-label={logoutConfirm ? "Confirm Sign Out" : "Sign Out"}
              title={logoutConfirm ? "Tap again to sign out" : "Sign Out"}
              className={`flex min-h-[44px] shrink-0 items-center justify-center gap-1 rounded-full transition ${
                logoutConfirm
                  ? "border border-rose-400/40 bg-rose-500/20 px-3 text-[11px] font-semibold text-rose-200"
                  : "min-w-[44px] text-zinc-400 hover:bg-rose-500/15 hover:text-rose-300"
              }`}
            >
              <LogOut className="h-4 w-4" />
              {logoutConfirm && <span>Sign Out?</span>}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close navigation menu"
              className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full bg-white/[0.06] text-zinc-300 transition hover:bg-white/[0.12] hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Quick Search */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setActiveTab("tracks");
            onClose();
          }}
          className="mt-3 flex min-w-0 shrink-0 items-center gap-1.5"
        >
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search tracks, albums, artists…"
              aria-label="Quick search"
              className="min-h-[44px] w-full min-w-0 rounded-xl border border-white/[0.08] bg-white/[0.05] py-2 pl-9 pr-3 text-base text-white placeholder-zinc-500 outline-none focus:border-violet-400/70 sm:text-sm"
            />
          </div>
          <button
            type="submit"
            aria-label="Go to search results"
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl bg-violet-600 px-3 text-xs font-semibold text-white transition hover:bg-violet-500"
          >
            Go
          </button>
        </form>

        {/* Scrollable Library + Collapsible Playlists + Playback & Stage */}
        <div ref={scrollRef} className="mt-3 flex-1 space-y-4 overflow-y-auto overflow-x-hidden pr-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {/* Standalone Home */}
          <div>
            <button
              type="button"
              onClick={() => handleNavigate("home")}
              className={`ui-pressable flex min-h-[44px] min-w-[44px] w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm font-medium ${
                activeTab === "home"
                  ? "bg-white/[0.09] text-white ring-1 ring-white/[0.11] backdrop-blur-md"
                  : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-100"
              }`}
            >
              <Home
                className={`h-4 w-4 shrink-0 ${
                  activeTab === "home" ? "text-violet-400" : "text-zinc-400"
                }`}
              />
              <span className="min-w-0 flex-1 truncate">Home</span>
            </button>
          </div>

          {/* Core Library & Discover Navigation */}
          <div className="space-y-0.5 border-t border-white/[0.06] pt-3">
            <div className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              Library
            </div>
            {primaryDrawerItems.map(({ id, label, icon: Icon }) => {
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
                  onClick={() => handleNavigate(id)}
                  className={`ui-pressable flex min-h-[44px] min-w-[44px] w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm font-medium ${
                    active
                      ? "bg-white/[0.09] text-white ring-1 ring-white/[0.11] backdrop-blur-md"
                      : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-100"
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

          {/* Collapsible "More" Dropdown */}
          {moreDrawerItems.length > 0 && (
            <div className="space-y-0.5 border-t border-white/[0.06] pt-3" data-testid="mobile-drawer-more-section">
              <button
                type="button"
                data-testid="mobile-drawer-more-toggle"
                onClick={() => setMoreExpanded((v) => !v)}
                aria-expanded={showMoreDrawer}
                className="ui-pressable mb-1 flex min-h-[38px] w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-[11px] font-semibold uppercase tracking-wider text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200 focus:outline-none focus-visible:ring-1 focus-visible:ring-violet-400/50"
              >
                {showMoreDrawer ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                )}
                <span className="truncate">More</span>
                <span className="rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-zinc-500">
                  {moreDrawerItems.length}
                </span>
              </button>
              {showMoreDrawer &&
                moreDrawerItems.map(({ id, label, icon: Icon }) => {
                  const active = activeTab === id;
                  const showJamDot = id === "connect" && Boolean(jamSession);
                  const showWsDot = id === "connect" && !jamSession && wsStatus === "connected";
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => handleNavigate(id)}
                      className={`ui-pressable flex min-h-[44px] min-w-[44px] w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm font-medium ${
                        active
                          ? "bg-white/[0.09] text-white ring-1 ring-white/[0.11] backdrop-blur-md"
                          : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-100"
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
          )}

          {/* Car Mode Shortcut */}
          <div className="space-y-0.5">
            <button
              type="button"
              onClick={() => {
                setCarModeOpen(true);
                onClose();
              }}
              className="flex min-h-[44px] min-w-[44px] w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm font-medium text-zinc-400 transition hover:bg-white/[0.05] hover:text-zinc-100"
            >
              <Car className="h-4 w-4 shrink-0 text-violet-400" />
              <span className="min-w-0 flex-1 truncate">Car Mode</span>
            </button>
          </div>

          {/* Collapsible Playlists Dropdown (matches Desktop SidebarNav) */}
          <div className="space-y-1 border-t border-white/[0.06] pt-3">
            <div className="flex items-center justify-between gap-1 px-1">
              <button
                type="button"
                onClick={() => setPlaylistsExpanded((v) => !v)}
                aria-expanded={playlistsExpanded}
                className="flex min-h-[36px] min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-[11px] font-semibold uppercase tracking-wider text-zinc-400 transition hover:bg-white/[0.05] hover:text-zinc-200"
              >
                {playlistsExpanded ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                )}
                <span className="truncate">My Playlists</span>
                <span className="rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-zinc-500">
                  {localPlaylists.length}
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
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.04] text-zinc-400 transition hover:bg-white/[0.1] hover:text-white"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>

            {creatingPlaylist && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (newPlaylistName.trim()) {
                    createLocalPlaylist(accountKey, newPlaylistName.trim());
                    setNewPlaylistName("");
                    setCreatingPlaylist(false);
                  }
                }}
                className="px-1 pt-1"
              >
                <input
                  type="text"
                  autoFocus
                  value={newPlaylistName}
                  onChange={(e) => setNewPlaylistName(e.target.value)}
                  placeholder="New playlist name…"
                  className="h-10 w-full rounded-xl border border-violet-500/40 bg-white/[0.05] px-3 text-sm text-white placeholder-zinc-500 outline-none"
                />
              </form>
            )}

            {playlistsExpanded && (
              <div className="space-y-0.5 pt-0.5">
                {localPlaylists.length === 0 ? (
                  <p className="px-2.5 py-2 text-[11px] text-zinc-500">
                    No local playlists yet. Tap + to create one or open Playlists to import from server.
                  </p>
                ) : (
                  localPlaylists.map((pl) => {
                    const isSelected =
                      activeTab === "playlist_detail" && selectedPlaylistId === pl.id;
                    return (
                      <button
                        key={pl.id}
                        type="button"
                        onClick={() => {
                          void openPlaylist(pl);
                          onClose();
                        }}
                        className={`group flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left transition ${
                          isSelected
                            ? "bg-white/[0.09] text-white ring-1 ring-white/[0.1]"
                            : "text-zinc-300 hover:bg-white/[0.05]"
                        }`}
                      >
                        {pl.coverArtUrl ? (
                          <img
                            src={pl.coverArtUrl}
                            alt={pl.name}
                            loading="lazy"
                            className="h-8 w-8 shrink-0 rounded-lg object-cover ring-1 ring-white/10"
                          />
                        ) : (
                          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.06] text-zinc-400">
                            <ListMusic className="h-4 w-4" />
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-zinc-200 group-hover:text-white">
                            {pl.name}
                          </div>
                          <div className="truncate text-[10px] text-zinc-500">
                            {pl.songCount} tracks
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
        </div>

        {/* Web-only Download Native Gamify App CTA */}
        {isWebApp && (
          <div className="mt-2 shrink-0 border-t border-white/[0.06] pt-2">
            <button
              type="button"
              onClick={() => setDownloadModalOpen(true)}
              aria-label="Download Gamify"
              className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-violet-500/25 bg-violet-500/12 px-3 py-2 text-xs font-semibold text-violet-200 transition hover:bg-violet-500/20 hover:text-white"
            >
              <Download className="h-4 w-4 text-violet-300" />
              <span>Download Gamify App</span>
            </button>
          </div>
        )}

        {/* Compact Server Connection & Account Footer (matches Desktop SidebarNav) */}
        <div className="mt-2 flex shrink-0 items-center gap-1 border-t border-white/[0.06] pt-2.5">
          <button
            type="button"
            onClick={() => {
              onClose();
              setServerModalOpen(true);
            }}
            title="Server settings"
            className="flex min-h-[44px] min-w-0 flex-1 items-center gap-2.5 rounded-xl px-2 py-1.5 text-left transition hover:bg-white/[0.06]"
          >
            <div className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.06]">
              <Server className="h-4 w-4 text-zinc-300" />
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
                    ? "Link Toolset Active"
                    : "Gamify Link Online"
                  : serverConfig.localOnlyMode
                    ? "Local Offline Mode"
                    : connectionStatus === "disconnected"
                      ? "Offline Mode"
                      : serverVersion || "Click to configure"}
              </div>
            </div>
          </button>
        </div>
      </div>
      {isWebApp && (
        <DownloadGamifyModal
          open={downloadModalOpen}
          onClose={() => setDownloadModalOpen(false)}
        />
      )}
    </div>
  );
}
