import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Heart,
  Maximize2,
  Minus,
  Pause,
  PictureInPicture2,
  Pin,
  Play,
  RefreshCw,
  Search,
  Settings,
  SkipBack,
  SkipForward,
  X,
} from "lucide-react";
import { AmbientMesh } from "./components/AmbientMesh";
import {
  buildFloatingLyricFrame,
  computeLyricTiming,
  loadLyricOffsetSec,
  resolveTrackLyrics,
  setRootFloatingLyricControllerMounted,
} from "./components/KaraokeStage";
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
import { ConfigureGamifyModal } from "./components/ConfigureGamifyModal";
import { TrackInspectorModal } from "./components/TrackInspectorModal";
import { UpdateBanner } from "./components/UpdateBanner";
import { useViewportProfile } from "./hooks/useViewportProfile";
import { markOnboardingCompleted, useFeatureConfig } from "./lib/featurePacks";
import { getSyncedSort, getSyncedViewMode, syncUiLayoutPrefsWithServer } from "./lib/uiPrefsSync";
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
import { IS_GAMIFY_LITE } from "./lib/appFlavor";
import { audioEngine } from "./lib/audioEngine";
import { getMemorySaverSnapshot, useMemorySaver } from "./lib/memorySaver";
import { getLastBakedBackdropUrl, revokeStaticSongBackdrop } from "./lib/staticSongBackdrop";
import { applyThemePreferences } from "./lib/themeManager";
import {
  hydrateLocalizationCacheFromCompanion,
  requestLyricsLocalization,
  type LocalizedLyricsPayload,
} from "./lib/localizationStore";
import { fetchLyricsFromLrcLib } from "./lib/lrclibClient";
import { fetchLyricsFromLyricsPlus } from "./lib/lyricsPlusClient";
import { hasNonLatinScript } from "./lib/lyricsParser";
import {
  getDesktopShellState,
  getNativeBridge,
  loadSavedGlobalShortcuts,
  setDesktopShellState,
  subscribeDesktopShellState,
  type FloatingLyricFrame,
} from "./lib/nativeBridge";
import { syncPlayHistoryWithCompanion } from "./lib/playHistory";
import { checkForAppUpdate, downloadAuthenticatedUpdate } from "./lib/updateChecker";
import { registerPicardTaggerPlugin, PICARD_TAGGER_PLUGIN_ID } from "./plugins/picardTaggerPlugin";
import { resolveEffectiveCompanionBase } from "./lib/pluginSidecarClient";
import { setLyricsPlusSidecarContext } from "./lib/lyricsPlusClient";
import { companionAuthHeaders, getActiveSubsonicClient } from "./store/clientContext";
import { useEmifyStore } from "./store/useEmifyStore";
import { notify } from "./store/useToastStore";
import type { LyricLine, Track } from "./types/music";
import { SettingsWave4Portal } from "./views/SettingsView";
import { AlbumDetailView } from "./views/AlbumDetailView";
import { AlbumsView } from "./views/AlbumsView";
import { ArtistDetailView } from "./views/ArtistDetailView";
import { ArtistsView } from "./views/ArtistsView";
import { ConnectJamView } from "./views/ConnectJamView";
import { ExternalPluginView } from "./views/ExternalPluginView";
import { HomeView } from "./views/HomeView";
import { IngestView } from "./views/IngestView";
import { PicardTaggerView } from "./views/PicardTaggerView";
import { LibraryView } from "./views/LibraryView";
import { ListeningStatsView } from "./views/ListeningStatsView";
import { PlaylistDetailView } from "./views/PlaylistDetailView";
import { PlaylistsView } from "./views/PlaylistsView";
import { RadioView } from "./views/RadioView";

function matchesAcceleratorEvent(e: KeyboardEvent, accelerator: string | undefined): boolean {
  if (!accelerator) return false;
  const parts = accelerator
    .split("+")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return false;
  const keyToken = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));

  const wantCmdOrCtrl =
    mods.has("commandorcontrol") || mods.has("cmdorctrl") || mods.has("ctrl") || mods.has("control") || mods.has("meta") || mods.has("command") || mods.has("cmd");
  const wantAlt = mods.has("alt") || mods.has("option");
  const wantShift = mods.has("shift");

  if (wantCmdOrCtrl !== Boolean(e.ctrlKey || e.metaKey)) return false;
  if (wantAlt !== Boolean(e.altKey)) return false;
  if (wantShift !== Boolean(e.shiftKey)) return false;

  return e.key.toLowerCase() === keyToken;
}

function triggerGlobalStarActiveTrack(): void {
  if (IS_GAMIFY_LITE) return;
  const st = useEmifyStore.getState();
  const tr = st.currentTrack;
  if (!tr) return;
  const nextStarred = !Boolean(tr.starred);
  st.toggleStar(tr.id);
  const msg = nextStarred
    ? `★ Starred "${tr.title}" — ${tr.artist}`
    : `☆ Unstarred "${tr.title}" — ${tr.artist}`;
  notify(msg, { tone: "success" });
  void getNativeBridge().showOsNotification?.("Gamify", msg);
}

/**
 * Lightweight root controller that streams word-synced lyric + Romaji / translation frames
 * to the Desktop Floating Lyric Bar even when NowPlayingOverlay / KaraokeStage is closed!
 * Zero intervals or subscriptions when `floatingLyricOpen` is false.
 */
function RootFloatingLyricsController() {
  const floatingLyricOpen = useSyncExternalStore(
    subscribeDesktopShellState,
    () => getDesktopShellState().floatingLyricOpen,
    () => false
  );
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const activeLyrics = useEmifyStore((s) => s.activeLyrics);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const duration = useEmifyStore((s) => s.duration);
  const rawLyricsOffsetSec = useEmifyStore((s) => s.lyricsOffsetSec);
  const lyricsOverlayMode = useEmifyStore((s) => s.lyricsOverlayMode);
  const localizationTargetLang = useEmifyStore((s) => s.localizationTargetLang);
  const localizationProvider = useEmifyStore((s) => s.localizationProvider);
  const localizationCustomEndpoint = useEmifyStore((s) => s.localizationCustomEndpoint);
  const localizationCustomApiKey = useEmifyStore((s) => s.localizationCustomApiKey);
  const companionUrl = useEmifyStore((s) => s.serverConfig.companionUrl ?? "");
  const playbackSpeed = useEmifyStore((s) => s.eqSettings.playbackSpeed);

  const bridge = useMemo(() => getNativeBridge(), []);
  const active = !IS_GAMIFY_LITE && bridge.isDesktop && floatingLyricOpen;
  const [remoteLocalization, setRemoteLocalization] = useState<LocalizedLyricsPayload | null>(null);
  const fetchedForTrackRef = useRef<string | null>(null);

  useEffect(() => {
    setRootFloatingLyricControllerMounted(true);
    return () => {
      setRootFloatingLyricControllerMounted(false);
    };
  }, []);

  // Ensure synced lyrics are fetched for the active track even if KaraokeStage was never opened
  useEffect(() => {
    if (!active || !currentTrack?.id) return;
    if (
      activeLyrics.length > 0 ||
      (currentTrack.syncedLyrics && currentTrack.syncedLyrics.length > 0) ||
      fetchedForTrackRef.current === currentTrack.id
    ) {
      return;
    }
    fetchedForTrackRef.current = currentTrack.id;
    let cancelled = false;
    const trackSnap = currentTrack;
    void (async () => {
      const client = getActiveSubsonicClient();
      const [navLines, plusLines, lrcLines] = await Promise.all([
        client && trackSnap.source !== "local_private"
          ? client.getLyrics(trackSnap.id).catch(() => [] as LyricLine[])
          : Promise.resolve([] as LyricLine[]),
        fetchLyricsFromLyricsPlus(trackSnap).catch(() => [] as LyricLine[]),
        fetchLyricsFromLrcLib(trackSnap).catch(() => [] as LyricLine[]),
      ]);
      if (cancelled || useEmifyStore.getState().currentTrack?.id !== trackSnap.id) return;
      if (useEmifyStore.getState().activeLyrics.length > 0) return;

      const navHasWords = navLines.some((l) => Boolean(l.words?.length));
      const plusHasWords = plusLines.some((l) => Boolean(l.words?.length));
      const lrcHasWords = lrcLines.some((l) => Boolean(l.words?.length));
      if (navHasWords) {
        useEmifyStore.setState({ activeLyrics: navLines, activeLyricsSource: "navidrome" });
      } else if (plusHasWords) {
        useEmifyStore.setState({ activeLyrics: plusLines, activeLyricsSource: "lyricsplus" });
      } else if (lrcHasWords) {
        useEmifyStore.setState({ activeLyrics: lrcLines, activeLyricsSource: "lrclib" });
      } else if (lrcLines.length > 0) {
        useEmifyStore.setState({ activeLyrics: lrcLines, activeLyricsSource: "lrclib" });
      } else if (plusLines.length > 0) {
        useEmifyStore.setState({ activeLyrics: plusLines, activeLyricsSource: "lyricsplus" });
      } else if (navLines.length > 0) {
        useEmifyStore.setState({ activeLyrics: navLines, activeLyricsSource: "navidrome" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [active, currentTrack, activeLyrics.length]);

  const lyricsResult = useMemo(
    () => (active ? resolveTrackLyrics(activeLyrics, currentTrack) : { mode: "empty" as const, lines: [], plainLines: [] }),
    [active, activeLyrics, currentTrack]
  );

  // Fetch remote CJK/non-Latin romanization & translation when overlay is open and KaraokeStage is closed
  useEffect(() => {
    if (!active || !currentTrack?.id || lyricsResult.mode !== "synced" || lyricsResult.lines.length === 0 || lyricsOverlayMode === "off" || !companionUrl) {
      setRemoteLocalization(null);
      return;
    }
    const rawLines = lyricsResult.lines.map((l) => l.text);
    if (lyricsOverlayMode === "romanized" && !rawLines.some((l) => hasNonLatinScript(l))) {
      setRemoteLocalization(null);
      return;
    }
    let cancelled = false;
    void requestLyricsLocalization(currentTrack.id, rawLines, {
      companionUrl,
      targetLang: localizationTargetLang,
      provider: localizationProvider,
      customEndpoint: localizationCustomEndpoint,
      customApiKey: localizationCustomApiKey,
      authHeaders: companionAuthHeaders(useEmifyStore.getState().serverConfig),
    }).then((payload) => {
      if (!cancelled) setRemoteLocalization(payload);
    });
    return () => {
      cancelled = true;
    };
  }, [
    active,
    currentTrack?.id,
    lyricsResult,
    lyricsOverlayMode,
    companionUrl,
    localizationTargetLang,
    localizationProvider,
    localizationCustomEndpoint,
    localizationCustomApiKey,
  ]);

  // Stream ~20fps (50ms) lyric frames via IPC whenever Floating Lyric Bar is open
  useEffect(() => {
    if (!active || !bridge.pushFloatingLyricFrame) return;

    const nowMs = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
    const readEngineTime = () => {
      const fn = (audioEngine as unknown as { getCurrentTime?: () => number }).getCurrentTime;
      if (typeof fn === "function") {
        try {
          const t = fn.call(audioEngine);
          if (typeof t === "number" && Number.isFinite(t) && t >= 0) return t;
        } catch {
          // fallback to store time
        }
      }
      const stTime = useEmifyStore.getState().currentTime;
      return Number.isFinite(stTime) ? stTime : 0;
    };

    let baseTime = { timeSec: readEngineTime(), perfMs: nowMs() };
    const showRomanization = lyricsOverlayMode === "romanized" || lyricsOverlayMode === "both";
    const showTranslation = lyricsOverlayMode === "translated" || lyricsOverlayMode === "both";
    const effectiveOffset = Number.isFinite(rawLyricsOffsetSec)
      ? rawLyricsOffsetSec
      : loadLyricOffsetSec(currentTrack?.id);

    const pushCurrentFrame = () => {
      const dtSec = isPlaying
        ? Math.max(0, (nowMs() - baseTime.perfMs) / 1000) * (playbackSpeed || 1)
        : 0;
      const liveTimeSec = baseTime.timeSec + dtSec;
      const timing = computeLyricTiming(
        lyricsResult.lines,
        liveTimeSec,
        duration || currentTrack?.durationSecs || 0,
        effectiveOffset
      );
      const frame = buildFloatingLyricFrame({
        lyricsResult,
        timing,
        track: currentTrack,
        isPlaying,
        showRomanization,
        showTranslation,
        remoteLocalization,
      });
      void bridge.pushFloatingLyricFrame!(frame);
    };

    pushCurrentFrame();

    const unsubAudio = audioEngine.subscribe((snap) => {
      if (typeof snap.currentTime === "number" && Number.isFinite(snap.currentTime)) {
        baseTime = { timeSec: snap.currentTime, perfMs: nowMs() };
      }
    });
    const unsubStoreTime = useEmifyStore.subscribe((st, prev) => {
      if (st.currentTime !== prev.currentTime) {
        baseTime = { timeSec: readEngineTime(), perfMs: nowMs() };
        if (!st.isPlaying) pushCurrentFrame();
      }
    });

    const intervalId = isPlaying ? window.setInterval(pushCurrentFrame, 50) : null;
    return () => {
      unsubAudio();
      unsubStoreTime();
      if (intervalId !== null) window.clearInterval(intervalId);
    };
  }, [
    active,
    bridge,
    lyricsResult,
    currentTrack,
    isPlaying,
    duration,
    rawLyricsOffsetSec,
    lyricsOverlayMode,
    playbackSpeed,
    remoteLocalization,
  ]);

  return null;
}

/**
 * Background watcher that triggers `runSmartAutoOfflineSync()` on Wi-Fi whenever
 * Smart Auto-Offline rules (Starred tracks + Smart Playlists) are enabled.
 */
function RootAutoOfflineController() {
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const autoOfflineConfig = useEmifyStore((s) => s.autoOfflineConfig);
  const tracksCount = useEmifyStore((s) => s.tracks.length);
  const starredCount = useEmifyStore((s) => {
    let n = 0;
    for (let i = 0; i < s.tracks.length; i++) {
      if (s.tracks[i].starred) n += 1;
    }
    return n;
  });

  const rulesKey = `${autoOfflineConfig?.autoSyncStarred ?? false}|${(
    autoOfflineConfig?.autoSyncSmartPlaylistIds ?? []
  ).join(",")}|${autoOfflineConfig?.cacheFormat ?? "original"}|${
    autoOfflineConfig?.wifiOnly ?? true
  }|${autoOfflineConfig?.maxAutoOfflineGb ?? 4}`;

  useEffect(() => {
    if (IS_GAMIFY_LITE || sessionStatus !== "authenticated") return;
    const hasRules =
      Boolean(autoOfflineConfig?.autoSyncStarred) ||
      (autoOfflineConfig?.autoSyncSmartPlaylistIds?.length ?? 0) > 0;
    if (!hasRules) return;

    const timer = window.setTimeout(() => {
      void useEmifyStore.getState().runSmartAutoOfflineSync();
    }, 800);

    const onNetworkChange = () => {
      void useEmifyStore.getState().runSmartAutoOfflineSync();
    };
    window.addEventListener("online", onNetworkChange);
    const conn = (
      navigator as Navigator & {
        connection?: {
          addEventListener?: (type: string, fn: () => void) => void;
          removeEventListener?: (type: string, fn: () => void) => void;
        };
      }
    ).connection;
    conn?.addEventListener?.("change", onNetworkChange);

    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("online", onNetworkChange);
      conn?.removeEventListener?.("change", onNetworkChange);
    };
  }, [sessionStatus, rulesKey, tracksCount, starredCount, autoOfflineConfig]);

  return null;
}

/**
 * Transparent Floating Lyric / Romaji overlay surface rendered inside Tauri Desktop's
 * secondary `index.html?floatingLyric=1` child window.
 */
function FloatingLyricStandaloneOverlay() {
  const [frame, setFrame] = useState<FloatingLyricFrame>({
    lineText: "♪ Gamify Floating Lyrics",
    isPlaying: false,
  });

  useEffect(() => {
    const w = window as unknown as {
      __updateLyricFrame?: (f: FloatingLyricFrame) => void;
      __TAURI__?: {
        event?: {
          listen?: (
            ev: string,
            cb: (e: { payload?: FloatingLyricFrame }) => void
          ) => Promise<() => void>;
        };
      };
    };
    w.__updateLyricFrame = (next) => {
      if (next && typeof next === "object") setFrame(next);
    };
    let disposed = false;
    let unlisten: (() => void) | null = null;
    if (w.__TAURI__?.event?.listen) {
      void w.__TAURI__.event
        .listen("floating-lyric-frame", (ev) => {
          if (!disposed && ev?.payload) setFrame(ev.payload);
        })
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    }
    return () => {
      disposed = true;
      unlisten?.();
      delete w.__updateLyricFrame;
    };
  }, []);

  const activeColor = frame.singer === "v2" ? "#e0f2fe" : "#ffffff";
  const dimColor =
    frame.singer === "v2" ? "rgba(56, 189, 248, 0.45)" : "rgba(196, 181, 253, 0.42)";
  const subText = [frame.romajiText, frame.translationText].filter(Boolean).join(" · ");

  return (
    <div
      data-testid="floating-lyric-window-surface"
      style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
      className="flex h-dvh w-full select-none flex-col items-center justify-center overflow-hidden rounded-[22px] border border-white/15 bg-[#0e0f18]/80 px-5 py-2 text-center shadow-2xl backdrop-blur-xl"
    >
      <div
        className={`w-full truncate text-[20px] font-bold leading-tight drop-shadow ${
          frame.singer === "v2" ? "text-sky-100" : "text-white"
        }`}
      >
        {frame.words && frame.words.length > 0
          ? frame.words.map((w, idx) => {
              const pct = Math.round(Math.max(0, Math.min(1, Number(w.progress) || 0)) * 100);
              return (
                <span
                  key={idx}
                  className="whitespace-pre"
                  style={{
                    backgroundImage: `linear-gradient(90deg, ${activeColor} ${pct}%, ${dimColor} ${pct}%)`,
                    WebkitBackgroundClip: "text",
                    backgroundClip: "text",
                    color: "transparent",
                  }}
                >
                  {w.text}
                </span>
              );
            })
          : frame.lineText || "♪"}
      </div>
      {subText && (
        <div className="mt-0.5 w-full truncate text-[12.5px] font-medium text-violet-200/90">
          {subText}
        </div>
      )}
    </div>
  );
}

function formatMiniTime(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * Dedicated compact `380×156` Desktop Mini-Player UI rendered when `miniPlayerMode` is active.
 */
function DesktopMiniPlayerShell() {
  const bridge = getNativeBridge();
  const shellState = useSyncExternalStore(
    subscribeDesktopShellState,
    getDesktopShellState,
    getDesktopShellState
  );
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const currentTime = useEmifyStore((s) => s.currentTime);
  const duration = useEmifyStore((s) => s.duration);
  const togglePlay = useEmifyStore((s) => s.togglePlay);
  const prevTrack = useEmifyStore((s) => s.prevTrack);
  const nextTrack = useEmifyStore((s) => s.nextTrack);
  const seek = useEmifyStore((s) => s.seek);
  const toggleStar = useEmifyStore((s) => s.toggleStar);

  const effDuration = duration > 0 ? duration : currentTrack?.durationSecs ?? 0;
  const clampedTime = Math.max(0, Math.min(effDuration || 0, currentTime || 0));

  return (
    <div
      data-testid="desktop-mini-player"
      className="flex h-dvh w-full select-none flex-col justify-between overflow-hidden bg-[#0c0d16] text-white"
      style={{
        backgroundImage: currentTrack?.palette
          ? `linear-gradient(135deg, ${currentTrack.palette[0]}33 0%, #0c0d16 62%, ${currentTrack.palette[1]}33 100%)`
          : undefined,
      }}
    >
      {/* Top 24px Drag Strip + Mini Window Controls */}
      <div
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          if ((e.target as HTMLElement).closest("button")) return;
          void bridge.window.startDragging();
        }}
        style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
        className="flex h-6 shrink-0 items-center justify-between border-b border-white/[0.07] bg-black/30 pl-2.5 pr-1 text-[10px] text-zinc-400"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <img
            src="/icons/iconlogo.svg"
            alt=""
            draggable={false}
            className="h-3.5 w-3.5 rounded-full object-contain invert opacity-90"
          />
          <span className="font-semibold tracking-tight text-zinc-300">Gamify Mini</span>
          {currentTrack?.suffix && (
            <span className="rounded bg-violet-500/20 px-1 py-0.2 font-mono text-[9px] uppercase text-violet-200">
              {currentTrack.suffix}
            </span>
          )}
        </div>
        <div
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
          className="flex items-center gap-0.5"
        >
          <button
            type="button"
            data-testid="mini-player-lyrics-btn"
            aria-label="Toggle Floating Lyrics"
            title="Toggle Floating Lyric / Romaji Bar"
            onClick={() =>
              void bridge.setFloatingLyricOpen?.(!shellState.floatingLyricOpen, {
                clickThrough: shellState.floatingLyricClickThrough,
              })
            }
            className={`flex h-5 w-6 items-center justify-center rounded transition ${
              shellState.floatingLyricOpen
                ? "bg-sky-500/25 text-sky-200"
                : "text-zinc-400 hover:bg-white/10 hover:text-white"
            }`}
          >
            <PictureInPicture2 className="h-3 w-3" />
          </button>
          <button
            type="button"
            data-testid="mini-player-pin-btn"
            aria-label="Toggle Always on Top"
            title={shellState.miniPlayerAlwaysOnTop ? "Pinned Always on Top" : "Pin Always on Top"}
            onClick={() =>
              void bridge.setMiniPlayerMode?.(true, {
                alwaysOnTop: !shellState.miniPlayerAlwaysOnTop,
              })
            }
            className={`flex h-5 w-6 items-center justify-center rounded transition ${
              shellState.miniPlayerAlwaysOnTop
                ? "bg-violet-500/25 text-violet-200"
                : "text-zinc-400 hover:bg-white/10 hover:text-white"
            }`}
          >
            <Pin className="h-3 w-3" />
          </button>
          <button
            type="button"
            data-testid="mini-player-expand-btn"
            aria-label="Expand to full player"
            title="Expand to full window"
            onClick={() => void bridge.setMiniPlayerMode?.(false)}
            className="flex h-5 w-6 items-center justify-center rounded text-zinc-300 transition hover:bg-violet-500/25 hover:text-white"
          >
            <Maximize2 className="h-3 w-3" />
          </button>
          <button
            type="button"
            aria-label="Minimize window"
            onClick={() => void bridge.window.minimize()}
            className="flex h-5 w-6 items-center justify-center rounded text-zinc-400 transition hover:bg-white/10 hover:text-white"
          >
            <Minus className="h-3 w-3" />
          </button>
          <button
            type="button"
            aria-label="Close window"
            onClick={() => void bridge.window.close()}
            className="flex h-5 w-6 items-center justify-center rounded text-zinc-400 transition hover:bg-rose-600 hover:text-white"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      </div>

      {/* Middle Track Metadata + Cover Art + Star */}
      <div className="flex min-h-0 flex-1 items-center gap-2.5 px-3 pt-1.5">
        {currentTrack?.coverArtUrl ? (
          <img
            src={currentTrack.coverArtUrl}
            alt=""
            draggable={false}
            className="h-12 w-12 shrink-0 rounded-xl border border-white/10 object-cover shadow-md"
          />
        ) : (
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-violet-500/20 text-base font-bold text-violet-200">
            ♪
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-bold text-white">
            {currentTrack ? currentTrack.title : "No track playing"}
          </div>
          <div className="truncate text-[11px] text-zinc-400">
            {currentTrack
              ? `${currentTrack.artist}${currentTrack.album ? ` · ${currentTrack.album}` : ""}`
              : "Select a song to start playback"}
          </div>
        </div>
        <button
          type="button"
          data-testid="mini-player-star-btn"
          disabled={!currentTrack}
          aria-label={currentTrack?.starred ? "Unstar track" : "Star track"}
          aria-pressed={Boolean(currentTrack?.starred)}
          onClick={() => {
            if (currentTrack) toggleStar(currentTrack.id);
          }}
          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full border transition disabled:opacity-40 ${
            currentTrack?.starred
              ? "border-rose-400/50 bg-rose-500/20 text-rose-300"
              : "border-white/10 bg-white/[0.05] text-zinc-300 hover:bg-white/[0.12] hover:text-white"
          }`}
        >
          <Heart className={`h-3.5 w-3.5 ${currentTrack?.starred ? "fill-current" : ""}`} />
        </button>
      </div>

      {/* Bottom Compact Scrub Bar + Transport Controls */}
      <div className="space-y-1 px-3 pb-2 pt-1">
        <div className="flex items-center gap-2">
          <span className="w-8 font-mono text-[9.5px] tabular-nums text-zinc-400">
            {formatMiniTime(clampedTime)}
          </span>
          <input
            type="range"
            aria-label="Mini-player seek"
            min={0}
            max={Math.max(1, effDuration)}
            step={0.5}
            value={clampedTime}
            disabled={!currentTrack}
            onChange={(e) => seek(Number(e.target.value))}
            className="h-1 flex-1 cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400 disabled:opacity-40"
          />
          <span className="w-8 text-right font-mono text-[9.5px] tabular-nums text-zinc-400">
            {formatMiniTime(effDuration)}
          </span>
        </div>

        <div className="flex items-center justify-center gap-3">
          <button
            type="button"
            aria-label="Previous track"
            disabled={!currentTrack}
            onClick={prevTrack}
            className="flex h-7 w-7 items-center justify-center rounded-full text-zinc-300 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
          >
            <SkipBack className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            data-testid="mini-player-play-btn"
            aria-label={isPlaying ? "Pause" : "Play"}
            disabled={!currentTrack}
            onClick={togglePlay}
            className="flex h-8 w-8 items-center justify-center rounded-full bg-violet-500 text-white shadow-md shadow-violet-950/50 transition hover:bg-violet-400 disabled:opacity-40"
          >
            {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4 pl-0.5" />}
          </button>
          <button
            type="button"
            aria-label="Next track"
            disabled={!currentTrack}
            onClick={nextTrack}
            className="flex h-7 w-7 items-center justify-center rounded-full text-zinc-300 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
          >
            <SkipForward className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}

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
  const [shellMinimizedParked, setShellMinimizedParked] = useState(false);
  const memorySaver = useMemorySaver();
  const featureConfig = useFeatureConfig();

  // Tier 1A — Wayland Unfocused / Covered (15s timer, window stays visually intact!):
  // Pauses heavy visual effects & purges Blink/V8 caches after 15s unfocused (repeating every 60s)
  // WITHOUT setting shellMinimizedParked so a visible window on a second monitor never turns black.
  useEffect(() => {
    const isUnfocusedVisible =
      memorySaver.enabled &&
      memorySaver.unfocused &&
      !memorySaver.minimizedHidden &&
      !memorySaver.hidden;
    if (!isUnfocusedVisible) {
      return;
    }
    let repeatTimer: number | null = null;
    let pausedByTimer = false;
    const initialTimer = window.setTimeout(() => {
      pausedByTimer = true;
      if (typeof document !== "undefined") {
        document.documentElement.dataset.effectsPaused = "true";
      }
      try {
        void getNativeBridge().desktop?.purgeRendererMemory?.();
      } catch {
        // ignore
      }
      repeatTimer = window.setInterval(() => {
        try {
          void getNativeBridge().desktop?.purgeRendererMemory?.();
        } catch {
          // ignore
        }
      }, 60_000);
    }, 15_000);
    return () => {
      window.clearTimeout(initialTimer);
      if (repeatTimer !== null) window.clearInterval(repeatTimer);
      if (
        pausedByTimer &&
        typeof document !== "undefined" &&
        !getMemorySaverSnapshot().shouldPauseEffects
      ) {
        delete document.documentElement.dataset.effectsPaused;
      }
    };
  }, [
    memorySaver.enabled,
    memorySaver.unfocused,
    memorySaver.minimizedHidden,
    memorySaver.hidden,
  ]);

  // Tier 1B — Myxer-Safe Minimize (1.5s timer): after 1500ms minimized/hidden, unmount heavy React
  // shell views and purge Chromium/WebKit image caches + V8 heap WITHOUT navigating to about:blank
  // or touching DualDeckAudioEngine, so live WebAudio Myxer v3 DJ mixes stay uninterrupted.
  useEffect(() => {
    const isHiddenForMinimize =
      memorySaver.minimizedHidden || (memorySaver.hidden && memorySaver.enabled);
    if (!isHiddenForMinimize) {
      setShellMinimizedParked(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setShellMinimizedParked(true);
      revokeStaticSongBackdrop(getLastBakedBackdropUrl());
      try {
        void getNativeBridge().desktop?.purgeRendererMemory?.();
      } catch {
        // ignore
      }
    }, 1500);
    return () => {
      window.clearTimeout(timer);
    };
  }, [memorySaver.minimizedHidden, memorySaver.hidden, memorySaver.enabled]);

  // Tier 2 — Electron True Tray Destroy Snapshot Handoff:
  // Serializes live playback/queue/Myxer state and pauses WebAudio right as main process hands off
  // to headless emify-audio-daemon so there is zero double audio.
  useEffect(() => {
    const desktop = getNativeBridge().desktop;
    if (!desktop?.onPrepareTrayHandoff) return;
    return desktop.onPrepareTrayHandoff((reqId) => {
      const st = useEmifyStore.getState();
      const engineTime = audioEngine.getCurrentTime();
      const positionSecs =
        Number.isFinite(engineTime) && engineTime >= 0 ? engineTime : st.currentTime || 0;
      const nativeAudioAlreadyActive = audioEngine.isUsingNativeRust();
      const snapshot: Record<string, unknown> = {
        currentTrack: st.currentTrack,
        queue: st.queue,
        queueIndex: st.queueIndex,
        positionSecs,
        isPlaying: st.isPlaying,
        nativeAudioAlreadyActive,
        volume: st.volume,
        muted: st.volume <= 0,
        playbackSpeed: st.eqSettings.playbackSpeed,
        eqSettings: st.eqSettings,
        replayGainMode: st.eqSettings.replayGain,
        karaokeSettings: {
          enabled: st.karaokeEnabled,
          attenuation: st.vocalAttenuation,
        },
        transitionMode: st.transitionMode,
        myxerPreset: st.myxerPreset,
        myxerTuning: st.myxerTuning,
        infiniteQueue: st.infiniteQueue,
        smartQueueMode: st.smartQueueMode,
        repeatMode: st.repeatMode,
        shuffle: st.shuffle,
        serverKey: st.getCatalogServerKey?.() ?? "",
      };
      if (!nativeAudioAlreadyActive) {
        audioEngine.pause();
      }
      desktop.sendTrayHandoffSnapshot?.(reqId, snapshot);
    });
  }, []);

  // Zero-Blip Reopen From Tray: once authenticated, check if emify-audio-daemon is actively playing
  // a headless tray session and attach DualDeckAudioEngine to it with 0ms audio interruption.
  const traySessionConsumedRef = useRef(false);
  useEffect(() => {
    if (traySessionConsumedRef.current) return;
    if (sessionStatus !== "authenticated" && sessionStatus !== "demo") return;
    const consumeTraySession = getNativeBridge().desktop?.consumeTraySession;
    if (!consumeTraySession) return;
    traySessionConsumedRef.current = true;
    void consumeTraySession()
      .then((session) => {
        if (!session || !session.active || !session.currentTrack) return;
        const track = session.currentTrack as Track;
        const queue =
          Array.isArray(session.queue) && session.queue.length > 0
            ? (session.queue as Track[])
            : [track];
        const queueIndex =
          typeof session.queueIndex === "number" &&
          session.queueIndex >= 0 &&
          session.queueIndex < queue.length
            ? session.queueIndex
            : Math.max(0, queue.findIndex((t) => t.id === track.id));
        const positionSecs =
          typeof session.positionSecs === "number" &&
          Number.isFinite(session.positionSecs) &&
          session.positionSecs >= 0
            ? session.positionSecs
            : 0;
        const playing = Boolean(session.isPlaying);
        useEmifyStore.setState({
          queue,
          queueIndex,
          currentTrack: track,
          isPlaying: playing,
          currentTime: positionSecs,
          duration: track.durationSecs || 0,
        });
        if (
          typeof session.volume === "number" &&
          Number.isFinite(session.volume) &&
          Math.abs(session.volume - useEmifyStore.getState().volume) > 0.005
        ) {
          useEmifyStore.getState().setVolume(Math.max(0, Math.min(1, session.volume)));
        }
        audioEngine.attachToLiveNativeTrayPlayback(track, positionSecs, playing);
      })
      .catch(() => {
        // ignore tray session consumption errors
      });
  }, [sessionStatus]);

  useEffect(() => {
    if (sessionStatus !== "authenticated") return;
    void syncUiLayoutPrefsWithServer(serverConfig).then(() => {
      const st = useEmifyStore.getState();
      const syncedLibSort = getSyncedSort<string>("library", "");
      if (syncedLibSort && syncedLibSort.includes(":")) {
        const [field, direction] = syncedLibSort.split(":");
        if (field && (direction === "asc" || direction === "desc")) {
          st.setLibrarySort({
            field: field as typeof st.librarySort.field,
            direction,
          });
        }
      }
      (["tracks", "albums", "artists", "playlists"] as const).forEach((pageKey) => {
        const syncedView = getSyncedViewMode(pageKey, "");
        if (syncedView && syncedView !== st.pageLayouts[pageKey]) {
          st.setPageLayout(pageKey, syncedView as never);
        }
      });
    });
  }, [sessionStatus, serverConfig]);
  const miniPlayerMode = useSyncExternalStore(
    subscribeDesktopShellState,
    () => getDesktopShellState().miniPlayerMode,
    () => false
  );
  useSyncExternalStore(
    (cb) => gamifyPluginRegistry.subscribe(cb),
    () => gamifyPluginRegistry.getSnapshotVersion()
  );
  const picardPluginEnabled = gamifyPluginRegistry.isPluginEnabled(PICARD_TAGGER_PLUGIN_ID);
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

  // Apply saved theme (Dark / OLED / Light + Accent) & Custom CSS, and wire Desktop Global OS Media Keys / Tray / Star Hotkey
  useEffect(() => {
    applyThemePreferences();
    applyCustomCss();
    const bridge = getNativeBridge();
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
              open?: boolean;
              clickThrough?: boolean;
              enabled?: boolean;
              alwaysOnTop?: boolean;
            }) => void
          ) => () => void;
        };
      };
    };

    // Register saved global OS shortcuts on Desktop startup (Gamify Full only)
    if (!IS_GAMIFY_LITE && bridge.isDesktop) {
      const savedShortcuts = loadSavedGlobalShortcuts();
      void bridge.updateGlobalShortcuts?.(savedShortcuts);
    }

    const subscribeMediaCmd =
      win.__GAMIFY_NATIVE__?.desktop?.onMediaCommand ?? bridge.desktop?.onMediaCommand;

    const unsubMedia = subscribeMediaCmd?.((payload) => {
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
      } else if (!IS_GAMIFY_LITE && payload.action === "star_current_track") {
        triggerGlobalStarActiveTrack();
      } else if (!IS_GAMIFY_LITE && payload.action === "floating_lyric_changed") {
        setDesktopShellState({
          floatingLyricOpen: Boolean(payload.open),
          ...(typeof payload.clickThrough === "boolean"
            ? { floatingLyricClickThrough: payload.clickThrough }
            : {}),
        });
      } else if (!IS_GAMIFY_LITE && payload.action === "mini_player_changed") {
        setDesktopShellState({
          miniPlayerMode: Boolean(payload.enabled),
          ...(typeof payload.alwaysOnTop === "boolean"
            ? { miniPlayerAlwaysOnTop: payload.alwaysOnTop }
            : {}),
        });
      }
    });

    // In-window shortcut fallback on non-Electron Desktop (e.g. Tauri Desktop)
    const onDesktopShortcutFallback = (e: KeyboardEvent) => {
      if (IS_GAMIFY_LITE || !bridge.isDesktop || bridge.platform === "electron") return;
      const bindings = loadSavedGlobalShortcuts();
      if (matchesAcceleratorEvent(e, bindings.starTrack)) {
        e.preventDefault();
        triggerGlobalStarActiveTrack();
      } else if (matchesAcceleratorEvent(e, bindings.toggleFloatingLyrics)) {
        e.preventDefault();
        const cur = getDesktopShellState();
        void bridge.setFloatingLyricOpen?.(!cur.floatingLyricOpen, {
          clickThrough: cur.floatingLyricClickThrough,
        });
      }
    };
    window.addEventListener("keydown", onDesktopShortcutFallback);

    let lastMprisPush = 0;
    let lastMprisKey = "";
    const pushMprisSnapshot = (st: ReturnType<typeof useEmifyStore.getState>, force = false) => {
      const push =
        win.__GAMIFY_NATIVE__?.desktop?.updateMprisState ?? bridge.desktop?.updateMprisState;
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
      window.removeEventListener("keydown", onDesktopShortcutFallback);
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

  // Auto-discover server-installed Gamify API v2 plugins on boot / reconnect (works on same-origin & GCI!)
  useEffect(() => {
    setLyricsPlusSidecarContext(() => {
      const st = useEmifyStore.getState();
      return st.companionConnected
        ? { serverConfig: st.serverConfig, gciToolsetEnabled: st.gciToolsetEnabled }
        : null;
    });
    if (sessionStatus !== "authenticated" || !companionConnected) return;
    const base = resolveEffectiveCompanionBase(serverConfig.companionUrl, gciToolsetEnabled);
    if (!base) return;
    void gamifyPluginRegistry.discoverCompanionPlugins(base, {
      headers: companionAuthHeaders(serverConfig),
    });
  }, [
    sessionStatus,
    companionConnected,
    serverConfig.companionUrl,
    serverConfig.username,
    serverConfig.password,
    gciToolsetEnabled,
  ]);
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

  const isFloatingLyricChildWindow = (() => {
    if (IS_GAMIFY_LITE || typeof window === "undefined") return false;
    try {
      return new URLSearchParams(window.location.search).get("floatingLyric") === "1";
    } catch {
      return false;
    }
  })();

  if (isFloatingLyricChildWindow) {
    return <FloatingLyricStandaloneOverlay />;
  }

  if (publicShareId) {
    return (
      <>
        <PublicShareView shareId={publicShareId} />
        <ToastContainer />
      </>
    );
  }

  if (
    !IS_GAMIFY_LITE &&
    miniPlayerMode &&
    (sessionStatus === "authenticated" || sessionStatus === "demo")
  ) {
    return (
      <>
        <RootFloatingLyricsController />
        <RootAutoOfflineController />
        <DesktopMiniPlayerShell />
        <ToastContainer />
      </>
    );
  }

  if (
    shellMinimizedParked &&
    (sessionStatus === "authenticated" || sessionStatus === "demo")
  ) {
    return (
      <div
        data-minimized-parked="true"
        className="flex h-dvh w-full flex-col overflow-hidden bg-[#08090f]"
      >
        <RootFloatingLyricsController />
        <RootAutoOfflineController />
      </div>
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

          <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-transparent">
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
              {activeTab === "ingest" && !IS_GAMIFY_LITE && <IngestView />}
              {activeTab === "connect" && <ConnectJamView />}
              {activeTab.startsWith("plugin:") && (() => {
                const pid = activeTab.slice("plugin:".length);
                const plugin = gamifyPluginRegistry
                  .getEnabledUiViewPlugins()
                  .find((p) => p.id === pid);
                return plugin ? <ExternalPluginView plugin={plugin} /> : null;
              })()}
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
      <RootFloatingLyricsController />
      <RootAutoOfflineController />
      <NowPlayingOverlay />
      <CarModeOverlay />
      <EqualizerModal />
      <ServerModal />
      <SettingsModal />
      <ConfigureGamifyModal
        open={!featureConfig.hasCompletedOnboarding && sessionStatus === "authenticated"}
        isFirstBoot
        onClose={() => {
          markOnboardingCompleted();
        }}
      />
      <SettingsWave4Portal />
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
