import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Compass, RefreshCw, Search, Settings } from "lucide-react";
import { AmbientMesh } from "./components/AmbientMesh";
import { CarModeOverlay } from "./components/CarModeOverlay";
import { CommandPalette } from "./components/CommandPalette";
import { DesktopTitleBar } from "./components/DesktopTitleBar";
import { ShareTrackModal } from "./components/ShareTrackModal";
import { ToastContainer } from "./components/ToastContainer";
import { EqualizerModal } from "./components/EqualizerModal";
import { FirstBootSplash } from "./components/FirstBootSplash";
import { IosInstallBanner } from "./components/IosInstallBanner";
import { JamGuestView } from "./components/JamGuestView";
import { LoginPage } from "./components/LoginPage";
import { MobileNavDrawer } from "./components/MobileNavDrawer";
import { LandscapeIconRail, MobileBottomNav, SidebarNav } from "./components/Navigation";
import { NowPlayingOverlay } from "./components/NowPlayingOverlay";
import { PlayerBar } from "./components/PlayerBar";
import { PublicShareView } from "./components/PublicShareView";
import { RightPane } from "./components/RightPane";
import { ServerModal } from "./components/ServerModal";
import { SettingsModal } from "./components/SettingsModal";
import { TrackInspectorModal } from "./components/TrackInspectorModal";
import { UpdateBanner } from "./components/UpdateBanner";
import { useViewportProfile } from "./hooks/useViewportProfile";
import {
  computeAndroidCrossfadeSec,
  fetchAndroidAutoState,
  isAndroidTauriRuntime,
  saveAutoConfig,
  sendAutoMixConfig,
} from "./lib/androidAutoBridge";
import {
  applyMaterialYouTheme,
  isMaterialYouThemeEnabled,
  registerAndroidBackHandler,
  subscribeAndroidDeepLinks,
} from "./lib/androidSystemBridge";
import { clearDiscordPresence, syncDiscordPresence } from "./lib/discordPresence";
import { gamifyPluginRegistry } from "./lib/pluginRegistry";
import { realtimeClient } from "./lib/realtimeClient";
import { applyCustomCss } from "./lib/customCssTheme";
import { applyThemePreferences } from "./lib/themeManager";
import { hydrateLocalizationCacheFromCompanion } from "./lib/localizationStore";
import { syncPlayHistoryWithCompanion } from "./lib/playHistory";
import { checkForAppUpdate, downloadAuthenticatedUpdate } from "./lib/updateChecker";
import { registerPicardTaggerPlugin, PICARD_TAGGER_PLUGIN_ID } from "./plugins/picardTaggerPlugin";
import { YUBAL_PLUGIN_ID } from "./plugins/yubalIngestPlugin";
import {
  DEV_INSPECTOR_PLUGIN_ID,
  DEV_INSPECTOR_NAV_TAB,
} from "./plugins/devInspectorPlugin";
import { companionAuthHeaders } from "./store/clientContext";
import { useEmifyStore } from "./store/useEmifyStore";
import { notify } from "./store/useToastStore";
import { AlbumDetailView } from "./views/AlbumDetailView";
import { AlbumsView } from "./views/AlbumsView";
import { ArtistDetailView } from "./views/ArtistDetailView";
import { ArtistsView } from "./views/ArtistsView";
import { ConnectJamView } from "./views/ConnectJamView";
import { HomeView } from "./views/HomeView";
import { IngestView } from "./views/IngestView";
import { PicardTaggerView } from "./views/PicardTaggerView";
import { DevInspectorView } from "./views/DevInspectorView";
import { LibraryView } from "./views/LibraryView";
import { ListeningStatsView } from "./views/ListeningStatsView";
import { PlaylistDetailView } from "./views/PlaylistDetailView";
import { PlaylistsView } from "./views/PlaylistsView";
import { RadioView } from "./views/RadioView";

export function App() {
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const hydratingSession = useEmifyStore((s) => s.hydratingSession);
  const hydrateSession = useEmifyStore((s) => s.hydrateSession);
  const initRouter = useEmifyStore((s) => s.initRouter);
  const activeTab = useEmifyStore((s) => s.activeTab);
  const rightPaneOpen = useEmifyStore((s) => s.rightPaneOpen);
  const wsStatus = useEmifyStore((s) => s.wsStatus);
  const localDeviceId = useEmifyStore((s) => s.localDeviceId);
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const volume = useEmifyStore((s) => s.volume);
  const shuffle = useEmifyStore((s) => s.shuffle);
  const repeatMode = useEmifyStore((s) => s.repeatMode);
  const streamingQuality = useEmifyStore((s) => s.streamingQuality);
  const streamFormat = useEmifyStore((s) => s.streamFormat);
  const infiniteQueue = useEmifyStore((s) => s.infiniteQueue);
  const scrobbleEnabled = useEmifyStore((s) => s.scrobbleEnabled);
  const setSettingsModalOpen = useEmifyStore((s) => s.setSettingsModalOpen);
  const mobileQueueOpen = useEmifyStore((s) => s.mobileQueueOpen);
  const setMobileQueueOpen = useEmifyStore((s) => s.setMobileQueueOpen);
  const nowPlayingOpen = useEmifyStore((s) => s.nowPlayingOpen);
  const carModeOpen = useEmifyStore((s) => s.carModeOpen);
  const eqModalOpen = useEmifyStore((s) => s.eqModalOpen);
  const serverModalOpen = useEmifyStore((s) => s.serverModalOpen);
  const settingsModalOpen = useEmifyStore((s) => s.settingsModalOpen);
  const inspectedTrack = useEmifyStore((s) => s.inspectedTrack);
  const shareTarget = useEmifyStore((s) => s.shareTarget);

  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  useSyncExternalStore(
    (cb) => gamifyPluginRegistry.subscribe(cb),
    () => gamifyPluginRegistry.getSnapshotVersion()
  );
  const yubalPluginEnabled = gamifyPluginRegistry.isPluginEnabled(YUBAL_PLUGIN_ID);
  const picardPluginEnabled = gamifyPluginRegistry.isPluginEnabled(PICARD_TAGGER_PLUGIN_ID);
  const devInspectorPluginEnabled = gamifyPluginRegistry.isPluginEnabled(DEV_INSPECTOR_PLUGIN_ID);
  const mainScrollRef = useRef<HTMLDivElement | null>(null);
  const pullStartYRef = useRef<number | null>(null);
  const [pullDistance, setPullDistance] = useState(0);
  const [pullRefreshing, setPullRefreshing] = useState(false);

  const handleMainTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (viewport.width >= 768 || pullRefreshing) return;
    const scroller = mainScrollRef.current;
    if (!scroller || scroller.scrollTop > 2) {
      pullStartYRef.current = null;
      return;
    }
    const t = e.touches[0];
    if (t) pullStartYRef.current = t.clientY;
  };

  const handleMainTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (pullStartYRef.current === null || pullRefreshing) return;
    const scroller = mainScrollRef.current;
    if (!scroller || scroller.scrollTop > 2) {
      pullStartYRef.current = null;
      setPullDistance(0);
      return;
    }
    const t = e.touches[0];
    if (!t) return;
    const dy = t.clientY - pullStartYRef.current;
    if (dy > 10) {
      setPullDistance(Math.min(84, (dy - 10) * 0.5));
    } else if (pullDistance > 0) {
      setPullDistance(0);
    }
  };

  const handleMainTouchEnd = async () => {
    const pulled = pullDistance;
    pullStartYRef.current = null;
    if (pulled >= 56 && !pullRefreshing) {
      setPullRefreshing(true);
      setPullDistance(48);
      try {
        await useEmifyStore.getState().resyncLibrary({ triggerServerScan: false });
        notify("Library refreshed", { tone: "success" });
      } catch {
        // ignore refresh errors
      } finally {
        setPullRefreshing(false);
        setPullDistance(0);
      }
    } else {
      setPullDistance(0);
    }
  };
  const mobileNavOpenRef = useRef(mobileNavOpen);
  mobileNavOpenRef.current = mobileNavOpen;
  const commandPaletteOpenRef = useRef(commandPaletteOpen);
  commandPaletteOpenRef.current = commandPaletteOpen;
  const viewport = useViewportProfile();
  const isLandscapePhone =
    viewport.width > viewport.height && viewport.height > 0 && viewport.height <= 540;
  const isDesktopDocked = viewport.width >= 1024;
  const isMediumViewport = viewport.width >= 740 && viewport.width < 1024 && !isLandscapePhone;
  const nonDrawerModalOpen =
    nowPlayingOpen ||
    carModeOpen ||
    eqModalOpen ||
    serverModalOpen ||
    settingsModalOpen ||
    commandPaletteOpen ||
    Boolean(shareTarget) ||
    Boolean(inspectedTrack);
  const anyModalOpen = (mobileNavOpen && viewport.width < 740) || nonDrawerModalOpen;

  useEffect(() => {
    if (viewport.width >= 740 && mobileNavOpen) {
      setMobileNavOpen(false);
    }
    if (viewport.width >= 1024 && mobileQueueOpen) {
      setMobileQueueOpen(false);
    }
  }, [viewport.width, mobileNavOpen, mobileQueueOpen, setMobileQueueOpen]);

  // Global Ctrl+K / Cmd+K Command Palette shortcut
  useEffect(() => {
    const onPaletteKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onPaletteKey);
    return () => window.removeEventListener("keydown", onPaletteKey);
  }, []);

  useEffect(() => {
    registerPicardTaggerPlugin();
    const unsubRouter = initRouter();
    if (useEmifyStore.getState().sessionStatus === "unauthenticated") {
      void hydrateSession();
    }
    return unsubRouter;
  }, [hydrateSession, initRouter]);

  // Apply saved theme (Dark / OLED / Light + Accent) & Custom CSS, and wire Electron Global OS Media Keys / Tray
  useEffect(() => {
    applyThemePreferences();
    applyCustomCss();
    const win = window as Window & {
      __GAMIFY_NATIVE__?: {
        desktop?: {
          updateMprisState?: (payload: Record<string, unknown>) => Promise<unknown>;
          onMediaCommand?: (
            cb: (payload: {
              action: string;
              positionSec?: number;
              offsetSec?: number;
              volume?: number;
            }) => void
          ) => () => void;
        };
      };
    };
    const unsubMedia = win.__GAMIFY_NATIVE__?.desktop?.onMediaCommand?.((payload) => {
      const st = useEmifyStore.getState();
      if (payload.action === "toggle_play") st.togglePlay();
      else if (payload.action === "play" && !st.isPlaying) st.togglePlay();
      else if (payload.action === "pause" && st.isPlaying) st.togglePlay();
      else if (payload.action === "next") st.nextTrack();
      else if (payload.action === "prev") st.prevTrack();
      else if (payload.action === "stop" && st.isPlaying) st.togglePlay();
      else if (payload.action === "seek" && typeof payload.positionSec === "number") {
        st.seek(payload.positionSec);
      } else if (payload.action === "seek_offset" && typeof payload.offsetSec === "number") {
        st.seek(Math.max(0, st.currentTime + payload.offsetSec));
      } else if (payload.action === "set_volume" && typeof payload.volume === "number") {
        st.setVolume(Math.max(0, Math.min(1, payload.volume)));
      }
    });
    let lastMprisPush = 0;
    let lastMprisKey = "";
    const pushMprisSnapshot = (st: ReturnType<typeof useEmifyStore.getState>, force = false) => {
      const push = win.__GAMIFY_NATIVE__?.desktop?.updateMprisState;
      if (!push) return;
      const now = Date.now();
      const key = `${st.currentTrack?.id ?? ""}|${st.isPlaying}|${Math.round(st.volume * 100)}`;
      if (!force && key === lastMprisKey && now - lastMprisPush < 1000) return;
      lastMprisKey = key;
      lastMprisPush = now;
      void push({
        trackId: st.currentTrack?.id ?? "",
        title: st.currentTrack?.title ?? "",
        artist: st.currentTrack?.artist ?? "",
        album: st.currentTrack?.album ?? "",
        coverArtUrl: st.currentTrack?.coverArtUrl ?? "",
        durationSec: st.duration || st.currentTrack?.durationSecs || 0,
        positionSec: st.currentTime || 0,
        isPlaying: st.isPlaying,
        volume: st.volume,
      });
    };
    pushMprisSnapshot(useEmifyStore.getState(), true);
    const unsubMpris = useEmifyStore.subscribe((st) => pushMprisSnapshot(st, false));
    return () => {
      unsubMedia?.();
      unsubMpris();
    };
  }, []);

  // Android System UI integration: Deep Links, PiP mode, Material You theme, Predictive Back
  useEffect(() => {
    if (isMaterialYouThemeEnabled()) {
      applyMaterialYouTheme(true);
    }

    const unsubDeepLink = subscribeAndroidDeepLinks((link) => {
      const st = useEmifyStore.getState();
      switch (link.type) {
        case "now-playing":
          st.setNowPlayingOpen(true);
          break;
        case "search":
          setCommandPaletteOpen(true);
          break;
        case "favorites":
          st.setActiveTab("favorites");
          break;
        case "queue":
          st.setMobileQueueOpen(true);
          break;
        case "offline":
          window.__GAMIFY_PENDING_OFFLINE_FILTER__ = true;
          st.setActiveTab("tracks");
          window.dispatchEvent(
            new CustomEvent("gamify:library-offline-filter", { detail: { enabled: true } })
          );
          break;
        case "album":
          st.navigate("album_detail", { id: link.id });
          void st.resolveActiveRouteDetail();
          break;
        case "artist":
          st.navigate("artist_detail", { id: link.id });
          void st.resolveActiveRouteDetail();
          break;
        case "playlist":
          st.navigate("playlist_detail", { id: link.id });
          void st.resolveActiveRouteDetail();
          break;
        case "ingest":
          window.__GAMIFY_PENDING_INGEST_URL__ = link.url;
          st.setActiveTab("ingest");
          window.dispatchEvent(
            new CustomEvent("gamify:ingest-prefill", { detail: { url: link.url } })
          );
          break;
      }
    });

    const unsubBack = registerAndroidBackHandler(() => {
      if (commandPaletteOpenRef.current) {
        setCommandPaletteOpen(false);
        return true;
      }
      if (mobileNavOpenRef.current) {
        setMobileNavOpen(false);
        return true;
      }
      const st = useEmifyStore.getState();
      if (st.shareTarget) {
        st.closeShareModal();
        return true;
      }
      if (st.nowPlayingOpen) {
        st.setNowPlayingOpen(false);
        return true;
      }
      if (st.carModeOpen) {
        st.setCarModeOpen(false);
        return true;
      }
      if (st.eqModalOpen) {
        st.setEqModalOpen(false);
        return true;
      }
      if (st.settingsModalOpen) {
        st.setSettingsModalOpen(false);
        return true;
      }
      if (st.serverModalOpen) {
        st.setServerModalOpen(false);
        return true;
      }
      if (st.inspectedTrack) {
        st.closeTrackInspector();
        return true;
      }
      if (st.mobileQueueOpen) {
        st.setMobileQueueOpen(false);
        return true;
      }
      if (st.historyIndex > 0) {
        st.goBack();
        return true;
      }
      return false;
    });

    return () => {
      unsubDeepLink();
      unsubBack();
    };
  }, []);

  useEffect(() => {
    if (sessionStatus !== "authenticated" || wsStatus !== "connected") return;
    const state = useEmifyStore.getState();
    if (state.activeCastTargetId !== null) return;
    const activeDev = state.devices.find((d) => Boolean(d.isActive ?? d.active));
    const activeDeviceId = activeDev
      ? (activeDev.deviceId ?? activeDev.id ?? localDeviceId)
      : localDeviceId;
    if (activeDeviceId !== localDeviceId) return;

    realtimeClient.publishPlaybackState(
      {
        sourceDeviceId: localDeviceId,
        activeDeviceId: localDeviceId,
        trackId: currentTrack?.id,
        title: currentTrack?.title,
        artist: currentTrack?.artist,
        album: currentTrack?.album,
        durationSec: currentTrack?.durationSecs,
        positionMs: Math.round(state.currentTime * 1000),
        isPlaying,
        unitVolume: volume,
        shuffle,
        repeatMode,
        queueTrackIds: state.queue.slice(0, 50).map((t) => t.id),
      },
      true
    );
  }, [
    sessionStatus,
    wsStatus,
    localDeviceId,
    currentTrack?.id,
    currentTrack?.title,
    currentTrack?.artist,
    currentTrack?.album,
    currentTrack?.durationSecs,
    isPlaying,
    volume,
    shuffle,
    repeatMode,
  ]);

  // Auto-boot optional Gamify Connect Integrated (GCI - Toolset) on Desktop/Mobile when user opted in
  const gciBootedRef = useRef(false);
  const gciToolsetEnabled = useEmifyStore((s) => s.gciToolsetEnabled);
  useEffect(() => {
    const canBoot =
      sessionStatus === "authenticated" || Boolean(serverConfig.localOnlyMode);
    if (gciBootedRef.current || !gciToolsetEnabled || !canBoot) {
      return;
    }
    gciBootedRef.current = true;
    void useEmifyStore.getState().setGciToolsetEnabled(true);
  }, [gciToolsetEnabled, sessionStatus, serverConfig.localOnlyMode]);

  // Automatic authenticated update check once per session via Gamify Connect
  const updateCheckedRef = useRef(false);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  useEffect(() => {
    if (
      updateCheckedRef.current ||
      sessionStatus !== "authenticated" ||
      !companionConnected ||
      !serverConfig.companionUrl?.trim()
    ) {
      return;
    }
    updateCheckedRef.current = true;
    const locLang = useEmifyStore.getState().localizationTargetLang || "en";
    void hydrateLocalizationCacheFromCompanion(
      serverConfig.companionUrl,
      locLang,
      companionAuthHeaders(serverConfig)
    );
    if (serverConfig.username && serverConfig.password) {
      void syncPlayHistoryWithCompanion(serverConfig.companionUrl, {
        "x-emify-user": serverConfig.username,
        "x-emify-pass": serverConfig.password,
      });
    }
    void checkForAppUpdate(serverConfig).then((res) => {
      if (!res.updateAvailable || !res.latestVersion) return;
      const asset = res.recommendedAsset;
      notify(`Gamify v${res.latestVersion} is available!`, {
        tone: "success",
        ...(asset
          ? {
              undoLabel: "Download",
              onUndo: () => {
                void downloadAuthenticatedUpdate(serverConfig, asset.filename).then((dl) => {
                  if (!dl.ok) notify(`Download failed: ${dl.error}`, { tone: "warning" });
                });
              },
            }
          : {}),
      });
    });
  }, [sessionStatus, companionConnected, serverConfig]);

  // Feishin-style Global Keyboard Shortcuts (active only in authenticated/demo workspace)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const store = useEmifyStore.getState();
      if (store.sessionStatus !== "authenticated" && store.sessionStatus !== "demo") {
        return;
      }

      const target = e.target as HTMLElement | null;
      const inInput =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT" ||
        target?.isContentEditable;

      if (e.key === "/" && !inInput) {
        e.preventDefault();
        document.getElementById("emify-global-search")?.focus();
        return;
      }
      if (inInput) return;

      if (
        e.code === "Space" &&
        target?.tagName !== "BUTTON" &&
        !document.querySelector('[role="dialog"][aria-label="Gamify Wrapped Story"]')
      ) {
        e.preventDefault();
        store.togglePlay();
      } else if (e.shiftKey && e.key === "ArrowRight") {
        e.preventDefault();
        store.nextTrack();
      } else if (e.shiftKey && e.key === "ArrowLeft") {
        e.preventDefault();
        store.prevTrack();
      } else if (e.key.toLowerCase() === "m") {
        store.setVolume(store.volume > 0 ? 0 : 0.8);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Sync Discord Now Playing (Desktop Electron/Tauri IPC + Web MediaSession) via store subscription
  // so App does not re-render 4x/sec on every currentTime tick.
  useEffect(() => {
    let lastBucket = -1;
    let lastKey = "";
    const sync = (s: ReturnType<typeof useEmifyStore.getState>) => {
      const bucket = Math.floor(s.currentTime / 2);
      const key = `${s.discordRpcConfig.enabled}|${s.discordRpcConfig.clientId}|${s.discordRpcConfig.showCoverArt}|${s.discordRpcConfig.clearOnPause}|${s.currentTrack?.id ?? ""}|${s.isPlaying}|${s.duration}`;
      if (key === lastKey && bucket === lastBucket) return;
      lastKey = key;
      lastBucket = bucket;
      void syncDiscordPresence({
        config: s.discordRpcConfig,
        track: s.currentTrack,
        isPlaying: s.isPlaying,
        positionSec: s.currentTime,
        durationSec: s.duration,
      });
    };
    sync(useEmifyStore.getState());
    const unsub = useEmifyStore.subscribe(sync);
    return () => {
      unsub();
      void clearDiscordPresence();
    };
  }, []);

  const transitionMode = useEmifyStore((s) => s.transitionMode);
  const autoMixDurationSec = useEmifyStore((s) => s.autoMixDurationSec);
  const smartSkipEnabled = useEmifyStore((s) => s.smartSkipEnabled);
  const dynamicSkipEnabled = useEmifyStore((s) => s.dynamicSkipEnabled);
  const dynamicSkipDurationSec = useEmifyStore((s) => s.dynamicSkipDurationSec);
  const queueClickMixEnabled = useEmifyStore((s) => s.queueClickMixEnabled);
  const multiSkipMixEnabled = useEmifyStore((s) => s.multiSkipMixEnabled);

  // Sync Navidrome credentials & playback preferences to Android app_data_dir only (for Android Auto)
  useEffect(() => {
    if (!isAndroidTauriRuntime()) return;
    if (sessionStatus !== "authenticated" || serverConfig.demoMode) return;
    if (typeof window === "undefined") return;
    const rawUrl = (serverConfig.navidromeUrl || "").trim();
    if (!rawUrl || rawUrl === "same-origin") return;
    const resolvedUrl = rawUrl;
    if (!resolvedUrl || !serverConfig.username || !serverConfig.password) return;
    const crossfadeSec = computeAndroidCrossfadeSec(transitionMode, autoMixDurationSec);
    void saveAutoConfig({
      navidromeUrl: resolvedUrl,
      username: serverConfig.username,
      password: serverConfig.password,
      streamingQuality,
      streamFormat,
      infiniteQueue,
      scrobbleEnabled,
      crossfadeSec,
    });
  }, [
    sessionStatus,
    serverConfig.demoMode,
    serverConfig.navidromeUrl,
    serverConfig.username,
    serverConfig.password,
    streamingQuality,
    streamFormat,
    infiniteQueue,
    scrobbleEnabled,
    transitionMode,
    autoMixDurationSec,
  ]);

  // Push live transition, Smart Skip, Queue-Click Mix & Multi-Skip settings to Android Media3
  useEffect(() => {
    if (!isAndroidTauriRuntime()) return;
    const crossfadeSec = computeAndroidCrossfadeSec(transitionMode, autoMixDurationSec);
    sendAutoMixConfig({
      crossfadeSec,
      infiniteQueue,
      smartSkipEnabled: smartSkipEnabled && dynamicSkipEnabled,
      dynamicSkipDurationSec,
      queueClickMixEnabled,
      multiSkipMixEnabled,
    });
  }, [
    transitionMode,
    autoMixDurationSec,
    infiniteQueue,
    smartSkipEnabled,
    dynamicSkipEnabled,
    dynamicSkipDurationSec,
    queueClickMixEnabled,
    multiSkipMixEnabled,
  ]);

  // Keep phone UI in sync with unified native Android Auto ExoPlayer service
  useEffect(() => {
    if (!isAndroidTauriRuntime()) return;
    let cancelled = false;
    const poll = async () => {
      const autoState = await fetchAndroidAutoState();
      if (cancelled || !autoState) return;
      const st = useEmifyStore.getState();
      // Do not overwrite an already-restored phone selection with a stale paused Auto snapshot from an earlier session
      const isStalePausedSnapshot =
        !autoState.isPlaying &&
        autoState.updatedAtMs > 0 &&
        Date.now() - autoState.updatedAtMs > 60_000;
      if (isStalePausedSnapshot && st.currentTrack && st.currentTrack.id !== autoState.trackId) {
        return;
      }
      const matched =
        st.tracks.find((t) => t.id === autoState.trackId) ??
        st.queue.find((t) => t.id === autoState.trackId);
      const baseTrack = matched ?? {
        id: autoState.trackId,
        title: autoState.title,
        artist: autoState.artist,
        album: autoState.album || "Gamify",
        durationSecs: autoState.durationSec || 0,
        coverArtUrl: autoState.coverUrl || undefined,
        palette: ["#7c3aed", "#4c1d95", "#0b0c12"] as [string, string, string],
        source: "navidrome" as const,
      };
      const nextTrack =
        Boolean(baseTrack.starred) !== autoState.isStarred
          ? { ...baseTrack, starred: autoState.isStarred }
          : baseTrack;
      const patch: Partial<typeof st> = {
        isPlaying: autoState.isPlaying,
        currentTime: autoState.positionSec,
        duration: autoState.durationSec > 0 ? autoState.durationSec : nextTrack.durationSecs,
        shuffle: autoState.shuffle,
        repeatMode: autoState.repeatMode,
      };
      const matchedQueueIndex = st.queue.findIndex((t) => t.id === autoState.trackId);
      if (matchedQueueIndex >= 0 && st.queueIndex !== matchedQueueIndex) {
        patch.queueIndex = matchedQueueIndex;
      }
      if (
        st.currentTrack?.id !== nextTrack.id ||
        Boolean(st.currentTrack?.starred) !== autoState.isStarred
      ) {
        patch.currentTrack = nextTrack;
      }
      if (matched && Boolean(matched.starred) !== autoState.isStarred) {
        const updateStar = (t: typeof matched) =>
          t.id === autoState.trackId ? { ...t, starred: autoState.isStarred } : t;
        patch.tracks = st.tracks.map(updateStar);
        patch.queue = st.queue.map(updateStar);
      }
      useEmifyStore.setState(patch);
    };
    const timer = window.setInterval(() => {
      void poll();
    }, 450);
    void poll();
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const publicShareId = (() => {
    if (typeof window === "undefined") return null;
    const match = window.location.pathname.match(/^\/share\/([^/?#]+)\/?$/i);
    if (!match?.[1]) return null;
    try {
      return decodeURIComponent(match[1]).trim() || null;
    } catch {
      return match[1].trim() || null;
    }
  })();

  if (publicShareId) {
    return (
      <>
        <PublicShareView shareId={publicShareId} />
        <ToastContainer />
      </>
    );
  }

  const content =
    sessionStatus === "guest_jam" ? (
      <JamGuestView />
    ) : hydratingSession && (sessionStatus === "unauthenticated" || sessionStatus === "authenticating") ? (
      <div className="flex h-full w-full flex-col items-center justify-center gap-4 bg-[#0a0b10]">
        <img
          src="/icons/iconlogo.svg"
          alt="Gamify"
          className="h-14 w-14 animate-pulse rounded-2xl shadow-2xl shadow-violet-950/60"
        />
        <div className="h-5 w-5 animate-spin rounded-full border-2 border-violet-500/30 border-t-violet-400" />
      </div>
    ) : sessionStatus === "unauthenticated" || sessionStatus === "authenticating" ? (
      <LoginPage />
    ) : (
      <div
        data-viewport-posture={viewport.posture}
        data-dual-pane={viewport.isDualPane ? "true" : "false"}
        data-right-pane-open={rightPaneOpen ? "true" : "false"}
        className="landscape-phone-app-shell relative isolate flex h-full w-full max-w-full flex-col overflow-hidden"
      >
      <AmbientMesh />

      {/* Far-left Icon-Only Nav Rail on horizontal phones (respecting camera cutouts) */}
      {isLandscapePhone && (
        <div
          aria-hidden={anyModalOpen || undefined}
          className={`landscape-phone-nav-wrap ${anyModalOpen ? "invisible pointer-events-none" : ""}`}
        >
          <LandscapeIconRail onOpenSearch={() => setCommandPaletteOpen(true)} />
        </div>
      )}

      {/* 3-Pane Glass Workspace (Desktop >= 1180px docked; Medium 740–1179px full-width + slide-over RightPane) */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {viewport.width >= 740 && !isLandscapePhone && <SidebarNav />}

          <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[#0b0c12]/30">
            <UpdateBanner />
            <IosInstallBanner />
            {/* Compact Mobile Header (hidden on landscape phones & unfolded foldables where the left Icon Rail handles navigation) */}
            {!isLandscapePhone && viewport.posture !== "foldable_unfolded" && (
            <header
              aria-hidden={anyModalOpen || undefined}
              className={`flex items-center justify-between gap-2 border-b border-white/[0.06] pb-2 pt-[max(0.5rem,env(safe-area-inset-top))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] md:hidden ${
                anyModalOpen ? "invisible pointer-events-none" : ""
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => useEmifyStore.getState().setActiveTab("home")}
                  aria-label="Gamify Home"
                  title="Gamify Home"
                  className="flex min-w-0 items-center rounded-lg transition hover:opacity-90"
                >
                  <img
                    src="/icons/Fulllogo.svg"
                    alt="Gamify"
                    draggable={false}
                    className="h-9 w-auto max-w-[132px] object-contain"
                  />
                </button>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setCommandPaletteOpen(true)}
                  aria-label="Search"
                  title="Search"
                  className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full bg-white/[0.06] text-zinc-200 transition hover:bg-white/[0.12] hover:text-white"
                >
                  <Search className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setSettingsModalOpen(true)}
                  aria-label="Settings"
                  title="Settings"
                  className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full bg-white/[0.06] text-zinc-300 transition hover:bg-white/[0.12] hover:text-white"
                >
                  <Settings className="h-4 w-4" />
                </button>
              </div>
            </header>
          )}

          {/* Scrollable Main Content (with mobile Pull-to-Refresh + view entrance transition) */}
          <div
            ref={mainScrollRef}
            onTouchStart={handleMainTouchStart}
            onTouchMove={handleMainTouchMove}
            onTouchEnd={handleMainTouchEnd}
            onTouchCancel={handleMainTouchEnd}
            className="landscape-phone-main-scroll relative flex-1 overflow-y-auto overflow-x-hidden pl-[max(0.875rem,env(safe-area-inset-left))] pr-[max(0.875rem,env(safe-area-inset-right))] pb-[calc(11rem+env(safe-area-inset-bottom))] pt-4 sm:px-5 md:px-6 md:pb-6 md:pt-5 lg:px-7"
          >
            {(pullDistance > 0 || pullRefreshing) && (
              <div
                aria-live="polite"
                style={{
                  height: `${pullDistance}px`,
                  opacity: Math.min(1, pullDistance / 36),
                }}
                className="flex items-center justify-center overflow-hidden transition-[height] duration-150 md:hidden"
              >
                <div className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-[#151624]/90 px-3.5 py-1.5 text-xs font-medium text-violet-200 shadow-lg">
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${pullRefreshing ? "animate-spin" : ""}`}
                    style={
                      !pullRefreshing
                        ? { transform: `rotate(${Math.min(360, pullDistance * 5)}deg)` }
                        : undefined
                    }
                  />
                  <span>
                    {pullRefreshing
                      ? "Refreshing…"
                      : pullDistance >= 56
                        ? "Release to refresh"
                        : "Pull to refresh"}
                  </span>
                </div>
              </div>
            )}
            <div key={activeTab} className="animate-view-enter">
              {activeTab === "home" && <HomeView />}
              {activeTab === "favorites" && <LibraryView mode="favorites" />}
              {activeTab === "stats" && <ListeningStatsView />}
              {activeTab === "albums" && <AlbumsView />}
              {activeTab === "tracks" && <LibraryView mode="tracks" />}
              {activeTab === "artists" && <ArtistsView />}
              {activeTab === "playlists" && <PlaylistsView />}
              {activeTab === "album_detail" && <AlbumDetailView />}
              {activeTab === "artist_detail" && <ArtistDetailView />}
              {activeTab === "playlist_detail" && <PlaylistDetailView />}
              {activeTab === "radio" && <RadioView />}
              {(activeTab as string) === DEV_INSPECTOR_NAV_TAB && devInspectorPluginEnabled && (
                <DevInspectorView />
              )}
              {activeTab === "tagger" &&
                (picardPluginEnabled ? (
                  <PicardTaggerView />
                ) : (
                  <div className="mx-auto my-8 flex max-w-lg flex-col items-center justify-center rounded-2xl border border-white/[0.08] bg-white/[0.03] px-6 py-12 text-center backdrop-blur-xl">
                    <h2 className="text-lg font-bold text-white">Tag Studio (Picard) is disabled</h2>
                    <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
                      Enable <span className="font-semibold text-zinc-200">Tag Studio (Picard)</span>{" "}
                      in <span className="font-semibold text-zinc-200">Settings &rarr; Plugins</span>.
                    </p>
                  </div>
                ))}
              {activeTab === "ingest" &&
                (yubalPluginEnabled ? (
                  <IngestView />
                ) : (
                  <div className="mx-auto my-8 flex max-w-lg flex-col items-center justify-center rounded-2xl border border-white/[0.08] bg-white/[0.03] px-6 py-12 text-center backdrop-blur-xl">
                    <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-violet-400/25 bg-violet-500/15 text-violet-300">
                      <Compass className="h-6 w-6" />
                    </div>
                    <h2 className="text-lg font-bold text-white">Yubal Music Ingest is disabled</h2>
                    <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
                      Enable the{" "}
                      <span className="font-semibold text-zinc-200">Yubal Music Ingest</span> plugin
                      in{" "}
                      <span className="font-semibold text-zinc-200">Settings &rarr; Plugins</span>{" "}
                      to download &amp; tag tracks or playlists from YouTube via Companion or
                      GCI-Toolset.
                    </p>
                    <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                      <button
                        type="button"
                        onClick={() => setSettingsModalOpen(true)}
                        className="inline-flex min-h-[40px] items-center gap-2 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-violet-600/20 transition hover:bg-violet-500"
                      >
                        <Settings className="h-3.5 w-3.5" />
                        Open Settings &rarr; Plugins
                      </button>
                      <button
                        type="button"
                        onClick={() => useEmifyStore.getState().setActiveTab("home")}
                        className="inline-flex min-h-[40px] items-center rounded-xl border border-white/10 bg-white/[0.05] px-4 py-2 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.1] hover:text-white"
                      >
                        Back to Home
                      </button>
                    </div>
                  </div>
                ))}
              {activeTab === "connect" && <ConnectJamView />}
            </div>
          </div>
          </main>
        </div>

        {isDesktopDocked && <RightPane />}
      </div>

      {/* Sleek Bottom Glass Player Bar (stays visible with slide-over Queue drawer) & Mobile Bottom Nav */}
      <div
        aria-hidden={anyModalOpen || undefined}
        className={`landscape-phone-player-wrap ${anyModalOpen ? "invisible pointer-events-none" : ""}`}
      >
        <PlayerBar />
      </div>
      <div
        aria-hidden={nonDrawerModalOpen || undefined}
        className={nonDrawerModalOpen ? "invisible pointer-events-none" : ""}
      >
        <MobileBottomNav
          mobileNavOpen={mobileNavOpen}
          onToggleMore={() => setMobileNavOpen((v) => !v)}
        />
      </div>

      {/* Mobile Bottom "More" Sheet & Medium-Viewport Slide-Over Queue/Lyrics Drawer */}
      <MobileNavDrawer open={mobileNavOpen} onClose={() => setMobileNavOpen(false)} />
      {isMediumViewport && <RightPane mobileSheet />}

      {/* Overlays & Modals */}
      <NowPlayingOverlay />
      <CarModeOverlay />
      <EqualizerModal />
      <ServerModal />
      <SettingsModal />
      <TrackInspectorModal />
      <ShareTrackModal />
      <CommandPalette open={commandPaletteOpen} onClose={() => setCommandPaletteOpen(false)} />
      <ToastContainer />
    </div>
  );

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-[#08090f]">
      <DesktopTitleBar />
      <div className="min-h-0 flex-1 overflow-hidden">{content}</div>
      <FirstBootSplash />
    </div>
  );
}

export default App;
