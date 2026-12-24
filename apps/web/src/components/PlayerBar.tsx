import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Activity,
  Cast,
  ChevronRight,
  Disc3,
  Heart,
  ListPlus,
  Maximize2,
  Mic2,
  MoreHorizontal,
  PanelRight,
  Pause,
  Play,
  Radio,
  Repeat,
  Repeat1,
  Share2,
  Shuffle,
  SkipBack,
  SkipForward,
  Sliders,
  Speaker,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { useViewportProfile } from "../hooks/useViewportProfile";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { loadBackdropPrefs, subscribeBackdropPrefs } from "../lib/themeManager";
import { audioEngine } from "../lib/audioEngine";
import { emitPlayerSheetDrag } from "../lib/playerSheetDrag";
import { selectPrimaryRemoteSession } from "../store/slices/connectJamSlice";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import { AudioOutputPickerButton } from "./AudioOutputPopover";
import { ArtistLinks } from "./ArtistLinks";
import { ConnectJamPopover } from "./ConnectJamPopover";
import { LocalizedText } from "./LocalizedText";
import { ContextMenu, type ContextMenuState } from "./ContextMenu";
import { SignalPathPopover } from "./SignalPathPopover";
import type { Track, TransitionMode } from "../types/music";

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

const MODE_LABELS: Record<TransitionMode, string> = {
  off: "STANDARD",
  gapless: "GAPLESS",
  smart_crossfade: "SMART FADE",
  auto_mix: "AUTO MIX",
  myxer: "MYXER",
};

const MODE_ORDER: TransitionMode[] = IS_GAMIFY_LITE
  ? ["auto_mix", "smart_crossfade", "gapless", "off"]
  : ["myxer", "auto_mix", "smart_crossfade", "gapless", "off"];

export function PlayerBar() {
  const localTrack = useEmifyStore((s) => s.currentTrack);
  const localIsPlaying = useEmifyStore((s) => s.isPlaying);
  const isTransitioning = useEmifyStore((s) => s.isTransitioning);
  const autoMixStatus = useEmifyStore((s) => s.autoMixStatus);
  const smartSkipTarget = useEmifyStore((s) => s.smartSkipTarget);
  const smartSkipInstantArmed = useEmifyStore((s) => s.smartSkipInstantArmed);
  const instantSkipNow = useEmifyStore((s) => s.instantSkipNow);
  const activeDeck = useEmifyStore((s) => s.activeDeck);
  const localCurrentTime = useEmifyStore((s) => s.currentTime);
  const localDuration = useEmifyStore((s) => s.duration);
  const localVolume = useEmifyStore((s) => s.volume);
  const repeatMode = useEmifyStore((s) => s.repeatMode);
  const shuffleMode = useEmifyStore(
    (s) => (s as { shuffleMode?: "off" | "smart" | "random" | string }).shuffleMode ?? "off"
  );
  const transitionMode = useEmifyStore((s) => s.transitionMode);
  const rightPaneOpen = useEmifyStore((s) => s.rightPaneOpen);
  const mobileQueueOpen = useEmifyStore((s) => s.mobileQueueOpen);
  const eqEnabled = useEmifyStore((s) => s.eqSettings.enabled);
  const karaokeEnabled = useEmifyStore((s) => s.karaokeEnabled);
  const sleepActive = useEmifyStore((s) => Boolean(s.sleepTimerEndsAt || s.sleepAfterTrack));

  // Connect multi-device sync state
  const wsStatus = useEmifyStore((s) => s.wsStatus);
  const localDeviceId = useEmifyStore((s) => s.localDeviceId);
  const connectIndependentMode = useEmifyStore((s) => s.connectIndependentMode);
  const connectDevices = useEmifyStore((s) => s.devices);
  const remotePlaybackState = useEmifyStore((s) => s.remotePlaybackState);
  const remoteDeviceSessions = useEmifyStore((s) => s.remoteDeviceSessions);
  const ignoredRemoteSessionKeys = useEmifyStore(
    (s) => s.ignoredRemoteSessionKeys
  );
  const clockOffsetMs = useEmifyStore((s) => s.clockOffsetMs);
  const allTracks = useEmifyStore((s) => s.tracks);
  const broadcastPlaybackState = useEmifyStore((s) => s.broadcastPlaybackState);
  const copyRemoteQueueHere = useEmifyStore((s) => s.copyRemoteQueueHere);
  const ignoreRemoteSession = useEmifyStore((s) => s.ignoreRemoteSession);
  const jamSession = useEmifyStore((s) => s.jamSession);
  const backdropMode = useSyncExternalStore(
    subscribeBackdropPrefs,
    loadBackdropPrefs,
    loadBackdropPrefs
  ).mode;
  const isFullBleedBackdrop =
    !IS_GAMIFY_LITE && backdropMode !== "off" && backdropMode !== "album-mesh";

  // First-playing priority remote device for the "Listening on ..." banner
  const primaryRemoteSession = useMemo(() => {
    if (wsStatus !== "connected" || jamSession) return null;
    return selectPrimaryRemoteSession(
      remoteDeviceSessions,
      ignoredRemoteSessionKeys,
      localDeviceId
    );
  }, [
    wsStatus,
    jamSession,
    remoteDeviceSessions,
    ignoredRemoteSessionKeys,
    localDeviceId,
  ]);

  const activeRemoteDevice = useMemo(() => {
    if (wsStatus !== "connected" || connectIndependentMode || jamSession) return null;
    const activeDev = connectDevices.find((d) => d.isActive ?? d.active);
    const activeId = activeDev
      ? (activeDev.deviceId ?? activeDev.id)
      : remotePlaybackState?.activeDeviceId;
    if (!activeId || activeId === localDeviceId) return null;
    return (
      activeDev ?? {
        deviceId: activeId,
        name: "Remote Device",
        platform: "Web" as const,
        isActive: true,
        volume: remotePlaybackState?.volume ?? 80,
        lastSeen: Date.now(),
        capabilities: [],
      }
    );
  }, [
    wsStatus,
    connectIndependentMode,
    jamSession,
    connectDevices,
    remotePlaybackState,
    localDeviceId,
  ]);

  const bannerRemoteDevice = useMemo(() => {
    if (wsStatus !== "connected" || jamSession) return null;
    if (primaryRemoteSession) {
      const dev = connectDevices.find(
        (d) => (d.deviceId ?? d.id) === primaryRemoteSession.deviceId
      );
      return {
        deviceId: primaryRemoteSession.deviceId,
        name: dev?.name || "Remote Device",
      };
    }
    if (activeRemoteDevice && remotePlaybackState?.isPlaying) {
      const devId = activeRemoteDevice.deviceId ?? activeRemoteDevice.id ?? "";
      if (devId && devId !== localDeviceId) {
        return {
          deviceId: devId,
          name: activeRemoteDevice.name || "Remote Device",
        };
      }
    }
    return null;
  }, [
    wsStatus,
    jamSession,
    primaryRemoteSession,
    connectDevices,
    activeRemoteDevice,
    remotePlaybackState,
    localDeviceId,
  ]);

  const isRemoteActive = Boolean(activeRemoteDevice && remotePlaybackState);
  const [remoteTick, setRemoteTick] = useState(0);

  // Smoothly interpolate remote progress bar while remote device is playing
  useEffect(() => {
    if (!isRemoteActive || !remotePlaybackState?.isPlaying) return;
    const id = window.setInterval(() => setRemoteTick((n) => n + 1), 500);
    return () => window.clearInterval(id);
  }, [isRemoteActive, remotePlaybackState?.isPlaying]);

  // Periodically broadcast active local playback state so other devices see presence & queue
  useEffect(() => {
    if (
      wsStatus !== "connected" ||
      (!connectIndependentMode && isRemoteActive) ||
      !localIsPlaying
    ) {
      return;
    }
    broadcastPlaybackState();
    const id = window.setInterval(() => broadcastPlaybackState(), 2000);
    return () => window.clearInterval(id);
  }, [
    wsStatus,
    connectIndependentMode,
    isRemoteActive,
    localIsPlaying,
    broadcastPlaybackState,
  ]);

  const track: Track | null = useMemo(() => {
    if (!isRemoteActive || !remotePlaybackState) return localTrack;
    if (remotePlaybackState.trackId) {
      const match = allTracks.find((t) => t.id === remotePlaybackState.trackId);
      if (match) return match;
    }
    if (!remotePlaybackState.title) return localTrack;
    return {
      id: remotePlaybackState.trackId || "remote-track",
      title: remotePlaybackState.title,
      artist: remotePlaybackState.artist || "Unknown Artist",
      album: remotePlaybackState.album || "",
      durationSecs: remotePlaybackState.durationSec || 0,
      palette: ["#10b981", "#065f46", "#0f1018"],
      source: "navidrome",
    };
  }, [isRemoteActive, remotePlaybackState, localTrack, allTracks]);

  const isPlaying = isRemoteActive && remotePlaybackState ? remotePlaybackState.isPlaying : localIsPlaying;
  const duration = isRemoteActive && remotePlaybackState
    ? remotePlaybackState.durationSec || track?.durationSecs || 0
    : localDuration;
  const currentTime = useMemo(() => {
    void remoteTick;
    if (!isRemoteActive || !remotePlaybackState) return localCurrentTime;
    const baseSec = (remotePlaybackState.positionMs || 0) / 1000;
    if (!remotePlaybackState.isPlaying || !remotePlaybackState.serverTsMs) {
      return baseSec;
    }
    const elapsedSec = Math.max(0, (Date.now() + clockOffsetMs - remotePlaybackState.serverTsMs) / 1000);
    return duration > 0 ? Math.min(duration, baseSec + elapsedSec) : baseSec + elapsedSec;
  }, [isRemoteActive, remotePlaybackState, localCurrentTime, clockOffsetMs, duration, remoteTick]);

  const volume =
    isRemoteActive && remotePlaybackState && typeof remotePlaybackState.volume === "number"
      ? Math.max(0, Math.min(1, remotePlaybackState.volume / 100))
      : localVolume;

  const togglePlay = useEmifyStore((s) => s.togglePlay);
  const nextTrack = useEmifyStore((s) => s.nextTrack);
  const prevTrack = useEmifyStore((s) => s.prevTrack);
  const seek = useEmifyStore((s) => s.seek);
  const setVolume = useEmifyStore((s) => s.setVolume);
  const cycleRepeatMode = useEmifyStore((s) => s.cycleRepeatMode);
  const setTransitionMode = useEmifyStore((s) => s.setTransitionMode);
  const toggleStar = useEmifyStore((s) => s.toggleStar);
  const setNowPlayingOpen = useEmifyStore((s) => s.setNowPlayingOpen);
  const setNowPlayingTab = useEmifyStore((s) => s.setNowPlayingTab);
  const setKaraokeEnabled = useEmifyStore((s) => s.setKaraokeEnabled);
  const setEqModalOpen = useEmifyStore((s) => s.setEqModalOpen);
  const toggleRightPane = useEmifyStore((s) => s.toggleRightPane);
  const setMobileQueueOpen = useEmifyStore((s) => s.setMobileQueueOpen);
  const setShuffleMode = useEmifyStore((s) => s.setShuffleMode);
  const shuffleUpcomingOnce = useEmifyStore((s) => s.shuffleUpcomingOnce);
  const openAlbum = useEmifyStore((s) => s.openAlbum);

  const viewport = useViewportProfile();
  const isLandscapePhone =
    viewport.width > viewport.height && viewport.height > 0 && viewport.height <= 540;
  const isDesktopDockedQueue = viewport.width >= 1024;
  const queueActive = isDesktopDockedQueue ? rightPaneOpen : mobileQueueOpen;
  const playerBarControls = useEmifyStore((s) => s.playerBarControls);
  const openShareModal = useEmifyStore((s) => s.openShareModal);

  const [dragVolume, setDragVolume] = useState<number | null>(null);
  const displayedVolume = dragVolume ?? volume;
  const lastNonZeroVolumeRef = useRef(volume > 0 ? volume : 0.8);
  if (displayedVolume > 0) {
    lastNonZeroVolumeRef.current = displayedVolume;
  }

  const handleVolumeDrag = (nextVol: number) => {
    const clamped = Math.max(0, Math.min(1, nextVol));
    setDragVolume(clamped);
    if (!isRemoteActive) {
      audioEngine.setVolume(clamped);
    }
  };

  const commitVolumeDrag = (nextVol?: number) => {
    const target = nextVol ?? dragVolume;
    setDragVolume(null);
    if (typeof target === "number" && Number.isFinite(target)) {
      setVolume(target);
    }
  };

  const [signalPathOpen, setSignalPathOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [showRemaining, setShowRemaining] = useState(false);
  const [hoverSeek, setHoverSeek] = useState<{ pct: number; sec: number } | null>(null);
  const touchStartRef = useRef<{
    x: number;
    y: number;
    lastY: number;
    lastTime: number;
    velY: number;
    axis: "x" | "y" | null;
  } | null>(null);
  const suppressFooterClickUntilRef = useRef(0);
  const hapticFiredRef = useRef(false);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number; active: boolean }>({
    x: 0,
    y: 0,
    active: false,
  });
  const [slideAnim, setSlideAnim] = useState<"next" | "prev" | null>(null);
  const [extendingFullscreen, setExtendingFullscreen] = useState(false);

  const SWIPE_X_THRESHOLD = 48;
  const SWIPE_UP_THRESHOLD = -36;
  const SWIPE_DOWN_THRESHOLD = 40;

  const progressPct = track && duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

  const cycleTransition = () => {
    const idx = MODE_ORDER.indexOf(transitionMode);
    setTransitionMode(MODE_ORDER[(idx + 1) % MODE_ORDER.length]);
  };

  const handleOpenAlbum = () => {
    if (!track) return;
    const state = useEmifyStore.getState();
    const normAlbum = (track.album || "").trim().toLowerCase();
    const match = state.albums.find(
      (a) =>
        (track.albumId && a.id === track.albumId) ||
        (normAlbum && a.name.trim().toLowerCase() === normAlbum)
    );
    if (match) {
      void openAlbum(match);
      return;
    }
    if (track.albumId) {
      void openAlbum({
        id: track.albumId,
        name: track.album || "Unknown Album",
        artist: track.albumArtist || track.artist || "Unknown Artist",
        artistId: track.artistId,
        year: track.year,
        genre: track.genre,
        songCount: 1,
        coverArtUrl: track.coverArtUrl,
        palette: track.palette,
      });
      return;
    }
    if (track.album) {
      state.setSearchQuery(track.album);
      state.setActiveTab("albums");
    }
  };

  const shuffleHoldTimerRef = useRef<number | null>(null);
  const shuffleHoldTriggeredRef = useRef(false);

  const clearShuffleHoldTimer = () => {
    if (shuffleHoldTimerRef.current !== null) {
      window.clearTimeout(shuffleHoldTimerRef.current);
      shuffleHoldTimerRef.current = null;
    }
  };

  const triggerSmartShuffle = () => {
    setShuffleMode("smart");
    const mode = useEmifyStore.getState().smartQueueMode;
    const modeLabel = mode.replace("_", " ");
    notify(`✦ Flow Shuffle (${modeLabel}) — harmonic, energy & vibe order`, {
      tone: "success",
    });
  };

  const handleShufflePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    shuffleHoldTriggeredRef.current = false;
    clearShuffleHoldTimer();
    shuffleHoldTimerRef.current = window.setTimeout(() => {
      shuffleHoldTriggeredRef.current = true;
      shuffleHoldTimerRef.current = null;
      triggerSmartShuffle();
    }, 450);
  };

  const handleShufflePointerUpOrCancel = () => {
    clearShuffleHoldTimer();
  };

  const handleShuffleClick = () => {
    if (shuffleHoldTriggeredRef.current) {
      shuffleHoldTriggeredRef.current = false;
      return;
    }
    const curMode = useEmifyStore.getState().shuffleMode;
    if (curMode === "smart") {
      setShuffleMode("off");
      notify("Flow Shuffle Off");
    } else {
      shuffleUpcomingOnce();
      notify("Shuffled upcoming tracks");
    }
  };

  const handleShuffleContextMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    clearShuffleHoldTimer();
    triggerSmartShuffle();
  };

  const handleOpenQueue = () => {
    if (isDesktopDockedQueue) {
      toggleRightPane();
    } else if (viewport.width < 740) {
      // On phones, Queue lives cleanly inside the fullscreen Now Playing sheet
      setNowPlayingTab("up_next");
      setNowPlayingOpen(true);
    } else {
      setMobileQueueOpen(!mobileQueueOpen);
    }
  };

  const handleOpenKaraoke = () => {
    if (!track) return;
    if (!karaokeEnabled) {
      setKaraokeEnabled(true);
    }
    setNowPlayingTab("lyrics");
    setNowPlayingOpen(true);
  };

  const handleStartRadio = () => {
    if (!track) return;
    useEmifyStore.getState().startRadio(track, "Blend");
  };

  const openTrackMenu = (x: number, y: number) => {
    if (!track) return;
    const allTracks = useEmifyStore.getState().tracks;
    setContextMenu({ x, y, tracks: [track], contextList: allTracks });
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    if (!t || !track) return;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    touchStartRef.current = {
      x: t.clientX,
      y: t.clientY,
      lastY: t.clientY,
      lastTime: now,
      velY: 0,
      axis: null,
    };
    hapticFiredRef.current = false;
    setDragOffset({ x: 0, y: 0, active: true });
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    const start = touchStartRef.current;
    const t = e.touches[0];
    if (!start || !t || !track) return;
    const rawDx = t.clientX - start.x;
    const rawDy = t.clientY - start.y;

    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const dt = Math.max(1, now - start.lastTime);
    const instantVelY = (t.clientY - start.lastY) / dt; // px/ms (negative = upward)
    start.velY = start.velY * 0.55 + instantVelY * 0.45;
    start.lastY = t.clientY;
    start.lastTime = now;

    if (!start.axis) {
      if (Math.abs(rawDx) > 8 || Math.abs(rawDy) > 8) {
        start.axis = Math.abs(rawDx) >= Math.abs(rawDy) ? "x" : "y";
      } else {
        return;
      }
    }

    if (start.axis === "x") {
      const dampedX = Math.max(-92, Math.min(92, rawDx * 0.72));
      if (!hapticFiredRef.current && Math.abs(dampedX) >= SWIPE_X_THRESHOLD) {
        hapticFiredRef.current = true;
        if (typeof navigator !== "undefined" && "vibrate" in navigator) {
          try {
            navigator.vibrate(10);
          } catch {
            // ignore unsupported vibration
          }
        }
      }
      setDragOffset({ x: dampedX, y: 0, active: true });
    } else if (rawDy < 0 && viewport.width < 768 && !isLandscapePhone) {
      // Continuous 1:1 upward drag with NO hard clamp — pull fullscreen Now Playing directly behind finger
      const vh = typeof window !== "undefined" ? window.innerHeight || 800 : 800;
      const translateY = Math.max(0, vh + rawDy);
      const progress = Math.max(0, Math.min(1, -rawDy / Math.max(240, vh * 0.72)));
      emitPlayerSheetDrag({ active: true, progress, translateY });
      if (!hapticFiredRef.current && -rawDy >= Math.max(90, vh * 0.22)) {
        hapticFiredRef.current = true;
        if (typeof navigator !== "undefined" && "vibrate" in navigator) {
          try {
            navigator.vibrate(10);
          } catch {
            // ignore unsupported vibration
          }
        }
      }
      setDragOffset({ x: 0, y: rawDy, active: true });
    } else {
      const dampedY = Math.max(-64, Math.min(54, rawDy * 0.65));
      if (
        !hapticFiredRef.current &&
        (dampedY <= SWIPE_UP_THRESHOLD || dampedY >= SWIPE_DOWN_THRESHOLD)
      ) {
        hapticFiredRef.current = true;
        if (typeof navigator !== "undefined" && "vibrate" in navigator) {
          try {
            navigator.vibrate(10);
          } catch {
            // ignore unsupported vibration
          }
        }
      }
      setDragOffset({ x: 0, y: dampedY, active: true });
    }
  };

  const handleTouchCancel = () => {
    touchStartRef.current = null;
    hapticFiredRef.current = false;
    emitPlayerSheetDrag({ active: false, progress: 0, translateY: 0 });
    setDragOffset({ x: 0, y: 0, active: false });
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    hapticFiredRef.current = false;
    const t = e.changedTouches[0];
    setDragOffset({ x: 0, y: 0, active: false });
    emitPlayerSheetDrag({ active: false, progress: 0, translateY: 0 });
    if (!start || !t || !track) return;

    const rawDx = t.clientX - start.x;
    const rawDy = t.clientY - start.y;
    const dx = rawDx * 0.72;
    const dy = rawDy * 0.65;

    if (start.axis === "y" && rawDy < 0 && viewport.width < 768 && !isLandscapePhone) {
      suppressFooterClickUntilRef.current = Date.now() + 350;
      const vh = typeof window !== "undefined" ? window.innerHeight || 800 : 800;
      const shouldOpen = -rawDy >= Math.max(85, vh * 0.2) || start.velY <= -0.42;
      if (shouldOpen) {
        setNowPlayingOpen(true);
      }
      return;
    }

    if (start.axis === "y" || (!start.axis && Math.abs(dy) > Math.abs(dx))) {
      if (dy <= SWIPE_UP_THRESHOLD) {
        suppressFooterClickUntilRef.current = Date.now() + 350;
        setNowPlayingOpen(true);
      } else if (dy >= SWIPE_DOWN_THRESHOLD) {
        suppressFooterClickUntilRef.current = Date.now() + 350;
        if (viewport.width < 768) {
          setNowPlayingTab("up_next");
          setNowPlayingOpen(true);
        } else {
          setMobileQueueOpen(true);
        }
      }
    } else if (start.axis === "x" || Math.abs(dx) >= SWIPE_X_THRESHOLD) {
      if (dx <= -SWIPE_X_THRESHOLD) {
        suppressFooterClickUntilRef.current = Date.now() + 350;
        setSlideAnim("next");
        nextTrack();
      } else if (dx >= SWIPE_X_THRESHOLD) {
        suppressFooterClickUntilRef.current = Date.now() + 350;
        setSlideAnim("prev");
        prevTrack();
      }
    }
  };

  if (isLandscapePhone) {
    const lsSwipeUp = dragOffset.y <= SWIPE_UP_THRESHOLD;
    const lsSwipeNext = dragOffset.x <= -SWIPE_X_THRESHOLD;
    const lsSwipePrev = dragOffset.x >= SWIPE_X_THRESHOLD;
    const lsHintOpacity = Math.min(1, Math.max(0, (Math.abs(dragOffset.x) - 10) / 34));

    return (
      <>
        <footer
          onContextMenu={(e) => {
            if (!track) return;
            e.preventDefault();
            openTrackMenu(e.clientX, e.clientY);
          }}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchCancel}
          className="relative isolate flex h-dvh w-[164px] shrink-0 touch-none flex-col items-center justify-between overflow-visible border-r border-white/[0.08] bg-[#101118] px-3.5 py-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))]"
        >
          {/* Atmospheric blurred cover-art glow smoothly fading into the main canvas */}
          {track?.coverArtUrl && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 -z-10 overflow-hidden"
              style={{
                maskImage: "linear-gradient(to right, black 0%, black 48%, transparent 100%)",
                WebkitMaskImage: "linear-gradient(to right, black 0%, black 48%, transparent 100%)",
              }}
            >
              <img
                src={track.coverArtUrl}
                alt=""
                className="h-full w-full scale-150 object-cover opacity-[0.26] blur-3xl saturate-150 transition-opacity duration-500"
              />
            </div>
          )}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 -z-10 w-10 bg-gradient-to-r from-transparent to-[#111219]"
          />

          {/* Outer right-side Extend-to-Fullscreen tab protruding from the bar */}
          <button
            type="button"
            disabled={!track}
            onClick={() => {
              if (!track || extendingFullscreen) return;
              setExtendingFullscreen(true);
              window.setTimeout(() => {
                setNowPlayingOpen(true);
                setExtendingFullscreen(false);
              }, 130);
            }}
            aria-label="Open Fullscreen Player"
            title="Extend to Fullscreen Player"
            className={`group/extend absolute left-full top-1/2 z-30 flex h-16 w-5 -translate-y-1/2 items-center justify-center rounded-r-xl border border-l-0 bg-[#12131e]/90 shadow-lg shadow-black/50 backdrop-blur-xl transition-all duration-200 disabled:opacity-30 ${
              extendingFullscreen
                ? "w-8 translate-x-1.5 border-violet-400/70 bg-violet-500/35 text-white shadow-violet-500/30"
                : lsSwipeUp
                  ? "w-6 border-violet-400/60 bg-violet-500/30 text-violet-200 shadow-violet-500/25"
                  : "border-white/[0.12] text-zinc-400 hover:w-6 hover:border-violet-400/40 hover:bg-violet-500/20 hover:text-white active:w-7 active:translate-x-1"
            }`}
          >
            <ChevronRight
              className={`h-4 w-4 transition-transform duration-200 ${
                extendingFullscreen ? "translate-x-1 scale-110" : "group-hover/extend:translate-x-0.5"
              }`}
            />
          </button>

          {/* Top spacer so album art & transport stay vertically centered */}
          <div className="h-2 shrink-0" aria-hidden="true" />

          {/* Center: Swipeable Fullscreen-style Album Art + Progress + Transport */}
          <div className="flex w-full flex-col items-center gap-3">
            {track ? (
              <div className="relative h-[124px] w-[124px] shrink-0">
                {/* Horizontal swipe directional hint badges */}
                {dragOffset.x < -10 && (
                  <div
                    aria-hidden="true"
                    style={{ opacity: lsHintOpacity }}
                    className={`pointer-events-none absolute -right-1 top-1/2 z-20 flex -translate-y-1/2 items-center gap-0.5 rounded-full bg-black/75 px-2 py-1 text-[10px] font-semibold backdrop-blur-md transition-transform ${
                      lsSwipeNext ? "scale-105 text-violet-300 ring-1 ring-violet-400/50" : "scale-95 text-zinc-300"
                    }`}
                  >
                    <span>Next</span>
                    <SkipForward className="h-3 w-3 fill-current" />
                  </div>
                )}
                {dragOffset.x > 10 && (
                  <div
                    aria-hidden="true"
                    style={{ opacity: lsHintOpacity }}
                    className={`pointer-events-none absolute -left-1 top-1/2 z-20 flex -translate-y-1/2 items-center gap-0.5 rounded-full bg-black/75 px-2 py-1 text-[10px] font-semibold backdrop-blur-md transition-transform ${
                      lsSwipePrev ? "scale-105 text-violet-300 ring-1 ring-violet-400/50" : "scale-95 text-zinc-300"
                    }`}
                  >
                    <SkipBack className="h-3 w-3 fill-current" />
                    <span>Prev</span>
                  </div>
                )}

                <div
                  key={`${track.id}-${slideAnim ?? "none"}`}
                  onAnimationEnd={() => {
                    if (slideAnim) setSlideAnim(null);
                  }}
                  style={{
                    transform:
                      dragOffset.x !== 0
                        ? `translate3d(${dragOffset.x * 0.65}px, 0, 0) rotate(${dragOffset.x / 18}deg)`
                        : dragOffset.y !== 0
                          ? `translate3d(0, ${dragOffset.y * 0.6}px, 0) scale(${dragOffset.y < 0 ? 1.04 : 0.96})`
                          : undefined,
                    opacity:
                      dragOffset.x !== 0
                        ? Math.max(0.4, 1 - Math.abs(dragOffset.x) / 145)
                        : undefined,
                    transition: dragOffset.active
                      ? "none"
                      : "transform 320ms cubic-bezier(0.22, 1, 0.36, 1), opacity 240ms ease",
                  }}
                  className={`relative h-full w-full ${
                    slideAnim === "next"
                      ? "animate-player-slide-next"
                      : slideAnim === "prev"
                        ? "animate-player-slide-prev"
                        : ""
                  }`}
                >
                  {track.coverArtUrl && (
                    <img
                      src={track.coverArtUrl}
                      alt=""
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-1 -z-10 h-full w-full scale-105 rounded-2xl object-cover opacity-55 blur-xl"
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => setNowPlayingOpen(true)}
                    aria-label={`Open Now Playing for ${track.title}`}
                    className={`relative block h-full w-full overflow-hidden rounded-2xl bg-zinc-900 shadow-xl shadow-black/70 ring-1 transition active:scale-95 ${
                      lsSwipeUp ? "ring-violet-400/70" : "ring-white/20"
                    }`}
                  >
                    <img
                      src={track.coverArtUrl}
                      alt={track.title}
                      className="h-full w-full object-cover"
                    />
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/45 to-transparent px-2 pb-1.5 pt-5 text-left">
                      <div className="truncate text-[10px] font-bold leading-tight text-white">
                        {track.title}
                      </div>
                      <div className="truncate text-[9px] text-zinc-300/90">{track.artist}</div>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleStar(track.id);
                    }}
                    aria-label="Toggle favorite"
                    className={`absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full border backdrop-blur-md transition active:scale-90 ${
                      track.starred
                        ? "border-violet-400/50 bg-black/55 text-violet-400"
                        : "border-white/15 bg-black/45 text-white/75"
                    }`}
                  >
                    <Heart
                      key={track.starred ? "ls-fav-on" : "ls-fav-off"}
                      className={`h-3 w-3 ${
                        track.starred ? "animate-heart-pop fill-violet-400 text-violet-400" : ""
                      }`}
                    />
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex h-[124px] w-[124px] flex-col items-center justify-center gap-1 rounded-2xl bg-white/[0.04] text-zinc-500 ring-1 ring-white/10">
                <Disc3 className="h-6 w-6" />
                <span className="text-[10px]">Idle</span>
              </div>
            )}

            {/* Slim progress bar */}
            <div className="h-1 w-full overflow-hidden rounded-full bg-white/15">
              <div
                className="h-full rounded-full bg-gradient-to-r from-violet-400 to-white transition-all"
                style={{ width: `${progressPct}%` }}
              />
            </div>

            {/* Minimal Transport */}
            <div className="flex items-center justify-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setSlideAnim("prev");
                  prevTrack();
                }}
                aria-label="Previous track"
                className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-300 transition hover:bg-white/10 hover:text-white active:scale-90"
              >
                <SkipBack className="h-4 w-4 fill-current" />
              </button>
              <button
                type="button"
                onClick={togglePlay}
                aria-label={isPlaying ? "Pause" : "Play"}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white text-black shadow-md shadow-black/40 ring-1 ring-white/15 transition hover:scale-105 active:scale-95"
              >
                {isPlaying ? (
                  <Pause className="h-4 w-4 fill-current" />
                ) : (
                  <Play className="ml-0.5 h-4 w-4 fill-current" />
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  setSlideAnim("next");
                  nextTrack();
                }}
                aria-label="Next track"
                className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-300 transition hover:bg-white/10 hover:text-white active:scale-90"
              >
                <SkipForward className="h-4 w-4 fill-current" />
              </button>
            </div>
          </div>

          {/* Bottom compact utility row (Cast/Connect · More) */}
          <div className="flex w-full items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={() => setConnectOpen((v) => !v)}
              aria-label="Cast and Connect devices"
              title="Cast / Link & Listening Rooms"
              className={`flex h-8 w-8 items-center justify-center rounded-full border transition active:scale-90 ${
                connectOpen || jamSession
                  ? "border-violet-400/45 bg-violet-500/20 text-violet-200"
                  : "border-white/[0.08] bg-white/[0.06] text-zinc-300 hover:bg-white/[0.14] hover:text-white"
              }`}
            >
              <Cast className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={!track}
              aria-label="Track actions menu"
              title="More actions"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                openTrackMenu(r.right + 8, r.top);
              }}
              className="flex h-8 w-8 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.06] text-zinc-300 transition hover:bg-white/[0.14] hover:text-white active:scale-90 disabled:opacity-35"
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
          </div>
        </footer>
        <SignalPathPopover open={signalPathOpen} onClose={() => setSignalPathOpen(false)} />
        <ConnectJamPopover
          open={connectOpen}
          onClose={() => setConnectOpen(false)}
          placement="top-center"
        />
        <ContextMenu state={contextMenu} onClose={() => setContextMenu(null)} />
      </>
    );
  }

  const isMobileFloating = viewport.width < 768;
  const swipeUpCommitted = dragOffset.y <= SWIPE_UP_THRESHOLD;
  const swipeDownCommitted = dragOffset.y >= SWIPE_DOWN_THRESHOLD;
  const swipeNextCommitted = dragOffset.x <= -SWIPE_X_THRESHOLD;
  const swipePrevCommitted = dragOffset.x >= SWIPE_X_THRESHOLD;
  const swipeHintOpacity = Math.min(1, Math.max(0, (Math.abs(dragOffset.x) - 12) / 36));

  return (
    <>
    <footer
      onClick={(e) => {
        if (!isMobileFloating || !track) return;
        if (Date.now() < suppressFooterClickUntilRef.current) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest("button, input, a, [data-no-expand='true']")) return;
        setNowPlayingOpen(true);
      }}
      onContextMenu={(e) => {
        if (!track) return;
        e.preventDefault();
        openTrackMenu(e.clientX, e.clientY);
      }}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchCancel}
      style={
        isMobileFloating
          ? {
              transform:
                dragOffset.y !== 0
                  ? `translate3d(0, ${dragOffset.y < 0 ? Math.max(-28, dragOffset.y * 0.14) : dragOffset.y}px, 0) scale(${dragOffset.y < 0 ? 1 - Math.min(0.03, Math.abs(dragOffset.y) / 3000) : 1 - Math.min(0.02, dragOffset.y / 2600)})`
                  : undefined,
              opacity:
                dragOffset.y < -20
                  ? Math.max(0.25, 1 - Math.abs(dragOffset.y) / 260)
                  : undefined,
              transition: dragOffset.active
                ? "border-color 150ms ease, box-shadow 150ms ease"
                : "transform 340ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease, border-color 200ms ease, box-shadow 200ms ease",
            }
          : undefined
      }
      className={`emify-shell-chrome emify-shell-bottom animate-mini-player-enter isolate fixed left-[max(0.5rem,env(safe-area-inset-left))] right-[max(0.5rem,env(safe-area-inset-right))] bottom-[calc(62px+env(safe-area-inset-bottom))] z-30 cursor-pointer touch-none overflow-hidden rounded-2xl border bg-[#12131e]/[0.96] px-2.5 pb-2 pt-2.5 shadow-2xl shadow-black/90 backdrop-blur-2xl md:relative md:static md:inset-x-auto md:bottom-auto md:animate-none md:cursor-default md:touch-auto md:overflow-hidden md:rounded-none md:border-x-0 md:border-b-0 md:px-4 md:py-2.5 lg:px-5 ${
        isFullBleedBackdrop
          ? "md:border-t md:border-white/[0.11] md:bg-[#0d0e16]/62 md:shadow-[0_-10px_28px_rgba(0,0,0,0.32)] md:backdrop-blur-xl"
          : "md:border-t md:border-white/[0.08] md:bg-[#0d0e16]/90 md:shadow-none md:backdrop-blur-2xl"
      } ${
        swipeUpCommitted
          ? "border-violet-400/60 shadow-violet-500/20"
          : swipeDownCommitted
            ? "border-sky-400/50"
            : "border-white/[0.11]"
      }`}
    >
      {/* Mobile subtle swipe grab handle at top of floating pill */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-1 flex justify-center md:hidden"
      >
        <div
          className={`h-[3px] rounded-full transition-all duration-200 ${
            swipeUpCommitted
              ? "w-11 bg-violet-400 shadow-[0_0_8px_rgba(167,139,250,0.7)]"
              : swipeDownCommitted
                ? "w-10 bg-sky-400"
                : "w-7 bg-white/20"
          }`}
        />
      </div>

      {/* Subtle atmospheric album-art ambient glow (mobile & desktop) */}
      {track?.coverArtUrl && (
        <div
          aria-hidden="true"
          className="emify-panel-album-tint pointer-events-none absolute inset-0 -z-10 overflow-hidden"
          style={{
            maskImage: "linear-gradient(to right, black 0%, black 30%, transparent 72%)",
            WebkitMaskImage: "linear-gradient(to right, black 0%, black 30%, transparent 72%)",
          }}
        >
          <img
            src={track.coverArtUrl}
            alt=""
            className="h-full w-full scale-150 object-cover opacity-[0.2] blur-3xl saturate-150 md:opacity-[0.18]"
          />
        </div>
      )}

      {/* Slim top-edge animated Smart Skip / AutoMix progress bar (mobile & desktop mini-player) */}
      {(isTransitioning || smartSkipTarget) && (
        <div
          data-testid="playerbar-smart-skip-progress"
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 z-30 h-[2.5px] overflow-hidden bg-white/10"
        >
          <div
            className={`h-full transition-all duration-200 ${
              smartSkipInstantArmed
                ? "bg-gradient-to-r from-amber-400 to-orange-400"
                : "bg-gradient-to-r from-violet-400 via-fuchsia-400 to-cyan-300"
            }`}
            style={{
              width: `${Math.max(15, Math.min(100, autoMixStatus?.progressPct ?? 35))}%`,
            }}
          />
        </div>
      )}

      {/* Mobile horizontal swipe directional feedback overlays */}
      {isMobileFloating && dragOffset.x < -12 && (
        <div
          aria-hidden="true"
          style={{ opacity: swipeHintOpacity }}
          className={`pointer-events-none absolute inset-y-0 right-2.5 z-20 flex items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold transition-transform md:hidden ${
            swipeNextCommitted ? "scale-105 text-violet-300" : "scale-95 text-zinc-400"
          }`}
        >
          <span>Next</span>
          <SkipForward className="h-4 w-4 fill-current" />
        </div>
      )}
      {isMobileFloating && dragOffset.x > 12 && (
        <div
          aria-hidden="true"
          style={{ opacity: swipeHintOpacity }}
          className={`pointer-events-none absolute inset-y-0 left-2.5 z-20 flex items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold transition-transform md:hidden ${
            swipePrevCommitted ? "scale-105 text-violet-300" : "scale-95 text-zinc-400"
          }`}
        >
          <SkipBack className="h-4 w-4 fill-current" />
          <span>Prev</span>
        </div>
      )}

      {/* Clean Always-Independent "Listening on ..." banner with Copy Queue Here & Ignore */}
      {bannerRemoteDevice && (
        <div
          data-testid="listening-on-banner"
          data-no-expand="true"
          className="mb-1.5 flex items-center justify-between gap-1.5 rounded-xl border border-emerald-400/25 bg-emerald-500/15 px-2.5 py-1 text-[11px] text-emerald-200 sm:gap-2 sm:px-3"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5 font-medium">
            <Speaker className="h-3.5 w-3.5 shrink-0 text-emerald-300" />
            <span className="min-w-0 truncate">
              Listening on{" "}
              <strong className="text-white">{bannerRemoteDevice.name}</strong>
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="copy-queue-here-button"
              onClick={(e) => {
                e.stopPropagation();
                void copyRemoteQueueHere(bannerRemoteDevice.deviceId).then(
                  (ok) => {
                    if (ok) {
                      notify(`Copied queue from ${bannerRemoteDevice.name}`, {
                        tone: "success",
                      });
                    }
                  }
                );
              }}
              className="shrink-0 whitespace-nowrap rounded-full bg-emerald-400/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-100 transition hover:bg-emerald-400/35 active:scale-95"
            >
              Copy Queue Here
            </button>
            <button
              type="button"
              data-testid="ignore-remote-banner-button"
              aria-label={`Ignore ${bannerRemoteDevice.name}`}
              title="Ignore"
              onClick={(e) => {
                e.stopPropagation();
                ignoreRemoteSession(bannerRemoteDevice.deviceId);
              }}
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white/[0.08] text-emerald-200/80 transition hover:bg-white/[0.18] hover:text-white active:scale-95"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </div>
      )}

      {/* Mobile mini progress line tucked cleanly at bottom edge of floating pill */}
      <div className="pointer-events-none absolute inset-x-3 bottom-0 h-[2px] overflow-hidden rounded-full bg-white/10 md:hidden">
        <div className="h-full bg-violet-400 transition-all" style={{ width: `${progressPct}%` }} />
      </div>

      <div
        style={
          isMobileFloating && dragOffset.x !== 0
            ? {
                transform: `translate3d(${dragOffset.x}px, 0, 0)`,
                opacity: Math.max(0.32, 1 - Math.abs(dragOffset.x) / 145),
                transition: dragOffset.active
                  ? "none"
                  : "transform 300ms cubic-bezier(0.22, 1, 0.36, 1), opacity 240ms ease",
              }
            : isMobileFloating
              ? {
                  transition:
                    "transform 300ms cubic-bezier(0.22, 1, 0.36, 1), opacity 240ms ease",
                }
              : undefined
        }
        className="flex items-center justify-between gap-2 lg:gap-4"
      >
        {/* Left: Cover & Track Metadata (animates on track change; right-click for actions) */}
        <div
          key={isMobileFloating ? `${track?.id ?? "idle"}-${slideAnim ?? "none"}` : "desktop-meta"}
          onAnimationEnd={() => {
            if (slideAnim) setSlideAnim(null);
          }}
          className={`flex min-w-0 flex-1 items-center gap-3 md:flex-initial md:w-[230px] lg:w-[270px] xl:w-[310px] ${
            isMobileFloating && slideAnim === "next"
              ? "animate-player-slide-next"
              : isMobileFloating && slideAnim === "prev"
                ? "animate-player-slide-prev"
                : ""
          }`}
        >
          {track ? (
            <>
              <div className="group relative h-10 w-10 shrink-0 md:h-11 md:w-11 xl:h-12 xl:w-12">
                <button
                  type="button"
                  onClick={() => setNowPlayingOpen(true)}
                  aria-label={`Open Now Playing for ${track.title}`}
                  className="block h-full w-full overflow-hidden rounded-lg shadow-lg shadow-black/50 ring-1 ring-white/15 transition hover:ring-white/30 focus-visible:outline-2 focus-visible:outline-violet-400 md:rounded-xl"
                >
                  <img
                    src={track.coverArtUrl}
                    alt={track.title}
                    className={`h-full w-full object-cover transition-all duration-300 ease-out ${
                      isMobileFloating && !isPlaying ? "scale-[0.94] opacity-90" : "scale-100 opacity-100"
                    }`}
                  />
                </button>
                {playerBarControls.favorite && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleStar(track.id);
                    }}
                    aria-label="Favorite"
                    title={track.starred ? "Remove from Favorites" : "Add to Favorites"}
                    className={`absolute -right-1 -top-1 hidden h-5 w-5 items-center justify-center rounded-full border backdrop-blur-md transition md:flex ${
                      track.starred
                        ? "border-violet-400/50 bg-[#12131e]/90 text-violet-400"
                        : "border-white/15 bg-[#12131e]/80 text-zinc-400 opacity-0 hover:text-white group-hover:opacity-100 focus:opacity-100"
                    }`}
                  >
                    <Heart
                      key={track.starred ? "pb-fav-on" : "pb-fav-off"}
                      className={`h-2.5 w-2.5 ${
                        track.starred ? "animate-heart-pop fill-violet-400 text-violet-400" : ""
                      }`}
                    />
                  </button>
                )}
              </div>

              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <button
                    type="button"
                    data-touch-target="inline"
                    onClick={() => setNowPlayingOpen(true)}
                    className="min-w-0 truncate text-left text-sm font-semibold text-white transition hover:text-violet-200"
                  >
                    <LocalizedText kind="track" text={track.title} artist={track.artist} />
                  </button>
                  {(isTransitioning || smartSkipTarget) && (
                    <button
                      type="button"
                      data-testid="playerbar-smart-skip-pill"
                      data-touch-target="inline"
                      onClick={(e) => {
                        e.stopPropagation();
                        instantSkipNow();
                      }}
                      title="Smart Skip in progress — click to Instant Skip now"
                      className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold transition active:scale-95 ${
                        smartSkipInstantArmed
                          ? "bg-amber-400/25 text-amber-200 ring-1 ring-amber-400/50"
                          : "bg-violet-500/20 text-violet-200 hover:bg-violet-500/35"
                      }`}
                    >
                      {smartSkipInstantArmed
                        ? "Skip Now"
                        : smartSkipTarget
                          ? autoMixStatus
                            ? `Smart Skip ${autoMixStatus.progressPct}%`
                            : "Smart Skipping…"
                          : autoMixStatus
                            ? `Mixing ${autoMixStatus.progressPct}%`
                            : "Mixing"}
                    </button>
                  )}
                  {playerBarControls.signalPath && (
                    <button
                      type="button"
                      data-touch-target="inline"
                      onClick={() => setSignalPathOpen(true)}
                      title="Inspect Audio Signal Path (Roon-style)"
                      className="hidden shrink-0 items-center gap-1 rounded-full border border-white/[0.08] bg-white/[0.05] px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase text-violet-300/90 transition hover:border-violet-400/40 hover:bg-violet-500/15 lg:inline-flex"
                    >
                      <Activity className="h-2.5 w-2.5" />
                      {track.suffix || "FLAC"}
                      {track.sampleRateHz ? ` · ${(track.sampleRateHz / 1000).toFixed(1)}k` : ""}
                    </button>
                  )}
                </div>

                <div className="truncate text-xs text-zinc-400 md:hidden">
                  <LocalizedText kind="artist" text={track.artist} />
                </div>

                <div className="hidden min-w-0 items-center gap-1 text-xs text-zinc-400 md:flex">
                  <ArtistLinks
                    track={track}
                    className="max-w-[55%] truncate"
                  />
                  {track.album && (
                    <>
                      <span className="hidden text-zinc-600 lg:inline">—</span>
                      <button
                        type="button"
                        data-touch-target="inline"
                        onClick={handleOpenAlbum}
                        className="hidden max-w-[45%] truncate text-left text-zinc-500 transition hover:text-zinc-300 hover:underline lg:inline"
                      >
                        <LocalizedText kind="album" text={track.album} artist={track.artist} />
                      </button>
                    </>
                  )}
                </div>
              </div>
            </>
          ) : (
            <div className="flex min-w-0 items-center gap-2.5 py-0.5">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-white/[0.05] text-zinc-500 ring-1 ring-white/10 xl:h-12 xl:w-12">
                <Disc3 className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <div className="truncate text-sm font-medium text-zinc-400">Nothing playing</div>
                <div className="truncate text-xs text-zinc-500">Pick a track to start listening</div>
              </div>
            </div>
          )}
        </div>

        {/* Center: Transport & Scrubber */}
        <div className="flex shrink-0 flex-col items-center gap-1 md:min-w-0 md:flex-1 md:max-w-md xl:max-w-xl">
          <div className="flex items-center gap-1 sm:gap-1.5 md:gap-2 xl:gap-2.5">
            <button
              type="button"
              onClick={handleShuffleClick}
              onPointerDown={handleShufflePointerDown}
              onPointerUp={handleShufflePointerUpOrCancel}
              onPointerLeave={handleShufflePointerUpOrCancel}
              onPointerCancel={handleShufflePointerUpOrCancel}
              onContextMenu={handleShuffleContextMenu}
              aria-label={shuffleMode === "smart" ? "Flow Shuffle" : "Shuffle Queue"}
              title={
                shuffleMode === "smart"
                  ? "Flow Shuffle ✦ ON — Click to turn off · Hold or Right-click to re-shuffle Flow"
                  : "Click to shuffle upcoming tracks · Hold or Right-click for Flow Shuffle ✦"
              }
              className={`relative hidden h-8 w-8 items-center justify-center rounded-full transition-colors duration-75 active:scale-90 md:inline-flex ${
                shuffleMode === "smart"
                  ? "bg-violet-500/25 text-violet-200 ring-1 ring-violet-400/50 hover:bg-violet-500/35 hover:text-white"
                  : "text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100"
              }`}
            >
              <Shuffle className="h-3.5 w-3.5" />
              {shuffleMode === "smart" && (
                <span
                  aria-hidden="true"
                  data-testid="smart-shuffle-sparkle"
                  className="pointer-events-none absolute -right-0.5 -top-0.5 text-[9px] leading-none text-violet-300 drop-shadow-[0_0_4px_rgba(167,139,250,0.85)]"
                >
                  ✦
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={prevTrack}
              aria-label="Previous track"
              title="Previous (Shift+Left)"
              className="hidden h-8 w-8 items-center justify-center rounded-full text-zinc-300 transition-colors duration-75 hover:bg-white/[0.08] hover:text-white active:scale-90 md:inline-flex"
            >
              <SkipBack className="h-4 w-4 fill-current" />
            </button>
            <button
              type="button"
              onClick={togglePlay}
              aria-label={isPlaying ? "Pause" : "Play"}
              title={isPlaying ? "Pause (Space)" : "Play (Space)"}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white text-black shadow-md shadow-black/40 ring-1 ring-white/15 transition-transform duration-75 hover:scale-105 active:scale-90 md:h-9 md:w-9"
            >
              {isPlaying ? <Pause className="h-4 w-4 fill-current" /> : <Play className="ml-0.5 h-4 w-4 fill-current" />}
            </button>
            <button
              type="button"
              onClick={nextTrack}
              aria-label="Next track"
              title="Next (Shift+Right)"
              className="flex h-11 w-11 items-center justify-center rounded-full text-zinc-200 transition-transform duration-100 hover:bg-white/[0.08] hover:text-white active:scale-90 md:h-8 md:w-8"
            >
              <SkipForward className="h-4 w-4 fill-current" />
            </button>
            <button
              type="button"
              onClick={cycleRepeatMode}
              aria-label={`Repeat: ${repeatMode}`}
              title={`Repeat: ${repeatMode}`}
              className={`hidden h-8 w-8 items-center justify-center rounded-full transition-colors duration-75 active:scale-90 md:inline-flex ${
                repeatMode !== "off"
                  ? "bg-violet-500/20 text-violet-300"
                  : "text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100"
              }`}
            >
              {repeatMode === "one" ? <Repeat1 className="h-3.5 w-3.5" /> : <Repeat className="h-3.5 w-3.5" />}
            </button>
          </div>

          <div className="hidden w-full items-center gap-2.5 md:flex">
            <span className="w-9 text-right text-[11px] font-medium tabular-nums text-zinc-400">
              {formatTime(currentTime)}
            </span>
            <div
              className="group relative flex flex-1 items-center py-1.5"
              onMouseMove={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                setHoverSeek({ pct: pct * 100, sec: pct * (duration || 0) });
              }}
              onMouseLeave={() => setHoverSeek(null)}
            >
              {hoverSeek && (
                <span
                  style={{ left: `${hoverSeek.pct}%` }}
                  className="pointer-events-none absolute -top-6 -translate-x-1/2 rounded-md border border-white/15 bg-[#151621]/95 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white shadow-lg backdrop-blur-md"
                >
                  {formatTime(hoverSeek.sec)}
                </span>
              )}
              <div className="pointer-events-none relative h-1 w-full rounded-full bg-white/15">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-violet-400 to-white transition-[width] duration-100"
                  style={{ width: `${progressPct}%` }}
                />
                <span
                  style={{ left: `${progressPct}%` }}
                  className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white opacity-0 shadow-md transition-opacity group-hover:opacity-100"
                />
              </div>
              <input
                type="range"
                aria-label="Seek"
                min={0}
                max={duration || 1}
                step={0.5}
                value={currentTime}
                onChange={(e) => seek(Number(e.target.value))}
                className="absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0"
              />
            </div>
            <button
              type="button"
              data-touch-target="inline"
              onClick={() => setShowRemaining((v) => !v)}
              title="Toggle remaining / total duration"
              className="w-10 text-left text-[11px] font-medium tabular-nums text-zinc-400 transition hover:text-zinc-200"
            >
              {showRemaining ? `-${formatTime(Math.max(0, duration - currentTime))}` : formatTime(duration)}
            </button>
          </div>
        </div>

        {/* Right: Understated Circular Glass Controls + Sleek Volume + Actions Menu */}
        <div className="hidden shrink-0 items-center justify-end gap-1 md:flex lg:gap-1.5">
          {track && playerBarControls.radio && (
            <button
              type="button"
              onClick={() => void handleStartRadio()}
              aria-label="Start Endless Queue"
              title="Start Endless Queue"
              className="hidden h-8 w-8 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/[0.08] hover:text-violet-300 lg:inline-flex"
            >
              <Radio className="h-3.5 w-3.5" />
            </button>
          )}

          {track && playerBarControls.addToPlaylist && (
            <button
              type="button"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                openTrackMenu(r.left, r.top - 8);
              }}
              aria-label="Add to Playlist"
              title="Add to Playlist / More Actions"
              className="hidden h-8 w-8 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/[0.08] hover:text-white lg:inline-flex"
            >
              <ListPlus className="h-3.5 w-3.5" />
            </button>
          )}

          {track && playerBarControls.share && (
            <button
              type="button"
              onClick={() => openShareModal(track)}
              aria-label="Share Track"
              title="Share Track & Create Card"
              className="hidden h-8 w-8 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/[0.08] hover:text-white lg:inline-flex"
            >
              <Share2 className="h-3.5 w-3.5" />
            </button>
          )}

          {playerBarControls.connectJam && (
            <button
              type="button"
              onClick={() => setConnectOpen(true)}
              aria-label="Connect and Jamify"
              title={jamSession ? `Jamify Live: ${jamSession.roomCode}` : "Connect Devices & Start Jamify"}
              className={`inline-flex h-8 items-center justify-center gap-1 rounded-full border px-2 transition ${
                jamSession
                  ? "border-violet-400/45 bg-violet-500/20 text-violet-200"
                  : "border-transparent text-zinc-400 hover:bg-white/[0.08] hover:text-white"
              }`}
            >
              <Cast className="h-3.5 w-3.5" />
              {jamSession && (
                <span className="hidden text-[10px] font-bold tracking-wide xl:inline">
                  JAM
                </span>
              )}
            </button>
          )}

          {playerBarControls.karaoke && (
            <button
              type="button"
              onClick={handleOpenKaraoke}
              aria-label="Karaoke Mode"
              title="Karaoke Mode & Lyrics"
              className={`flex h-8 w-8 items-center justify-center rounded-full border transition ${
                karaokeEnabled
                  ? "border-violet-400/40 bg-violet-500/15 text-violet-200"
                  : "border-transparent text-zinc-400 hover:bg-white/[0.08] hover:text-white"
              }`}
            >
              <Mic2 className="h-3.5 w-3.5" />
            </button>
          )}

          {playerBarControls.eq && (
            <button
              type="button"
              onClick={() => setEqModalOpen(true)}
              aria-label="Equalizer"
              title="10-Band Equalizer, ReplayGain & Sleep Timer"
              className={`flex h-8 w-8 items-center justify-center rounded-full border transition ${
                eqEnabled || sleepActive
                  ? "border-violet-400/40 bg-violet-500/15 text-violet-200"
                  : "border-transparent text-zinc-400 hover:bg-white/[0.08] hover:text-white"
              }`}
            >
              <Sliders className="h-3.5 w-3.5" />
            </button>
          )}

          {playerBarControls.autoMix && (
            <button
              type="button"
              onClick={cycleTransition}
              title={`Dual-Deck Engine (Deck ${activeDeck}) — Click to cycle transition mode`}
              className={`hidden h-7 items-center justify-center rounded-full border px-2.5 text-[10px] font-semibold tracking-wider transition lg:inline-flex ${
                transitionMode === "auto_mix" || transitionMode === "myxer"
                  ? "border-violet-400/35 bg-violet-500/15 text-violet-200 hover:bg-violet-500/25"
                  : "border-white/[0.08] bg-white/[0.04] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200"
              }`}
            >
              {MODE_LABELS[transitionMode]}
            </button>
          )}

          {playerBarControls.queueToggle && (
            <button
              type="button"
              onClick={handleOpenQueue}
              aria-label="Queue"
              title="Toggle Queue & Lyrics Split Pane"
              className={`flex h-8 w-8 items-center justify-center rounded-full border transition ${
                queueActive
                  ? "border-violet-400/40 bg-violet-500/15 text-violet-200"
                  : "border-transparent text-zinc-400 hover:bg-white/[0.08] hover:text-white"
              }`}
            >
              <PanelRight className="h-3.5 w-3.5" />
            </button>
          )}

          {playerBarControls.fullscreen && (
            <button
              type="button"
              onClick={() => setNowPlayingOpen(true)}
              aria-label="Fullscreen Now Playing"
              title="Fullscreen Now Playing"
              className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/[0.08] hover:text-white"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          )}

          <div
            onWheel={(e) => {
              e.preventDefault();
              const delta = e.deltaY < 0 ? 0.04 : -0.04;
              const nextVol = Math.max(0, Math.min(1, displayedVolume + delta));
              setDragVolume(null);
              setVolume(nextVol);
            }}
            title="Scroll wheel to adjust volume"
            className="flex items-center gap-1.5 pl-0.5"
          >
            <button
              type="button"
              onClick={() => {
                setDragVolume(null);
                setVolume(displayedVolume > 0 ? 0 : lastNonZeroVolumeRef.current);
              }}
              aria-label="Mute"
              title="Mute (M) · Scroll wheel for volume"
              className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-400 transition-colors duration-75 hover:bg-white/[0.08] hover:text-white active:scale-90"
            >
              {displayedVolume === 0 ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </button>
            <div className="group relative flex h-5 w-16 items-center lg:w-20">
              <div className="pointer-events-none relative h-1 w-full rounded-full bg-white/15">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-violet-400 to-white"
                  style={{ width: `${Math.round(displayedVolume * 100)}%` }}
                />
                <span
                  style={{ left: `${Math.round(displayedVolume * 100)}%` }}
                  className={`absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-md transition-opacity duration-75 ${
                    dragVolume !== null ? "opacity-100 scale-110" : "opacity-0 group-hover:opacity-100"
                  }`}
                />
              </div>
              <input
                type="range"
                aria-label="Volume"
                min={0}
                max={1}
                step={0.01}
                value={displayedVolume}
                onChange={(e) => handleVolumeDrag(Number(e.target.value))}
                onPointerUp={() => commitVolumeDrag()}
                onMouseUp={() => commitVolumeDrag()}
                onTouchEnd={() => commitVolumeDrag()}
                onKeyUp={() => commitVolumeDrag()}
                onBlur={() => commitVolumeDrag()}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
              />
            </div>
          </div>

          <AudioOutputPickerButton />

          <button
            type="button"
            disabled={!track}
            aria-label="Track actions menu"
            title="More actions (Endless Queue, Jamify, Share, Playlist…)"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              openTrackMenu(r.right, r.top - 8);
            }}
            className="flex h-8 w-8 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.04] text-zinc-300 transition hover:bg-white/[0.12] hover:text-white disabled:opacity-35"
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>
        </div>
      </div>
    </footer>
    <SignalPathPopover open={signalPathOpen} onClose={() => setSignalPathOpen(false)} />
    <ConnectJamPopover open={connectOpen} onClose={() => setConnectOpen(false)} />
    <ContextMenu state={contextMenu} onClose={() => setContextMenu(null)} />
    </>
  );
}
