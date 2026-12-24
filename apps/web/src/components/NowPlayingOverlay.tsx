import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Cast,
  ChevronDown,
  ChevronLeft,
  Download,
  Eye,
  EyeOff,
  Heart,
  Info,
  ListMusic,
  Mic2,
  Moon,
  MoreHorizontal,
  Palette,
  PanelRightClose,
  PanelRightOpen,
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
  Sparkles,
  Star,
  ThumbsDown,
  ThumbsUp,
  Volume2,
  VolumeX,
  Waves,
  X,
} from "lucide-react";
import { audioEngine } from "../lib/audioEngine";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { ArtistLinks } from "./ArtistLinks";
import { InfiniteSleepSlider } from "./InfiniteSleepSlider";
import { LocalizedText } from "./LocalizedText";
import { extractAlbumColors } from "../lib/colorExtract";
import { useFeatureConfig } from "../lib/featurePacks";
import {
  loadFullscreenBackdropPrefs,
  subscribeFullscreenBackdropPrefs,
} from "../lib/themeManager";
import { getNativeBridge } from "../lib/nativeBridge";
import {
  subscribePlayerSheetDrag,
  type SheetDragEventDetail,
} from "../lib/playerSheetDrag";
import { isTouchSheetViewport } from "../lib/viewportMenu";
import { useViewportProfile } from "../hooks/useViewportProfile";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Album, Track } from "../types/music";
import { AudioVisualizer, type VisualizerMode } from "./AudioVisualizer";
import { ConnectJamPopover } from "./ConnectJamPopover";
import { ContextMenu, type ContextMenuState } from "./ContextMenu";
import { FullscreenBackdropControls } from "./FullscreenBackdropControls";
import { FullscreenBackdropEngine } from "./FullscreenBackdropEngine";
import { KaraokeStage } from "./KaraokeStage";
import { QueueCoverFlow3D } from "./QueueCoverFlow3D";
import { RelatedTracksList, UpNextQueueList } from "./UpNextQueueList";
import { WaveformSeekbar } from "./WaveformSeekbar";

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export function NowPlayingOverlay() {
  const viewport = useViewportProfile();
  const featureConfig = useFeatureConfig();
  const isSimpleUi = featureConfig.preset === "simple";
  const fullscreenPrefs = useSyncExternalStore(
    subscribeFullscreenBackdropPrefs,
    loadFullscreenBackdropPrefs,
    loadFullscreenBackdropPrefs
  );
  const isLandscapePhone =
    viewport.width > viewport.height && viewport.height > 0 && viewport.height <= 540;
  const isFoldableDualPane =
    viewport.width >= 740 && viewport.width < 1024 && !isLandscapePhone;
  const open = useEmifyStore((s) => s.nowPlayingOpen);
  const setOpen = useEmifyStore((s) => s.setNowPlayingOpen);
  const tab = useEmifyStore((s) => s.nowPlayingTab);
  const setTab = useEmifyStore((s) => s.setNowPlayingTab);
  const localTrack = useEmifyStore((s) => s.currentTrack);
  const localQueue = useEmifyStore((s) => s.queue);
  const queueIndex = useEmifyStore((s) => s.queueIndex);
  const allTracks = useEmifyStore((s) => s.tracks);
  const albums = useEmifyStore((s) => s.albums);
  const relatedTracks = useEmifyStore((s) => s.relatedTracks);
  const localIsPlaying = useEmifyStore((s) => s.isPlaying);
  const wsStatus = useEmifyStore((s) => s.wsStatus);
  const localDeviceId = useEmifyStore((s) => s.localDeviceId);
  const connectIndependentMode = useEmifyStore((s) => s.connectIndependentMode);
  const connectDevices = useEmifyStore((s) => s.devices);
  const remotePlaybackState = useEmifyStore((s) => s.remotePlaybackState);
  const sendRemoteCommand = useEmifyStore((s) => s.sendRemoteCommand);
  const isTransitioning = useEmifyStore((s) => s.isTransitioning);
  const autoMixStatus = useEmifyStore((s) => s.autoMixStatus);
  const nextMyxerPreview = useEmifyStore((s) => s.nextMyxerPreview);
  const smartSkipTarget = useEmifyStore((s) => s.smartSkipTarget);
  const smartSkipInstantArmed = useEmifyStore((s) => s.smartSkipInstantArmed);
  const instantSkipNow = useEmifyStore((s) => s.instantSkipNow);
  const activeDeck = useEmifyStore((s) => s.activeDeck);
  const transitionMode = useEmifyStore((s) => s.transitionMode);
  const currentTime = useEmifyStore((s) => s.currentTime);
  const duration = useEmifyStore((s) => s.duration);
  const volume = useEmifyStore((s) => s.volume);
  const shuffleMode = useEmifyStore((s) => (s as { shuffleMode?: string }).shuffleMode);
  const repeatMode = useEmifyStore((s) => s.repeatMode);
  const eqSettings = useEmifyStore((s) => s.eqSettings);
  const karaokeEnabled = useEmifyStore((s) => s.karaokeEnabled);
  const vocalAttenuation = useEmifyStore((s) => s.vocalAttenuation);
  const vocalPreset = useEmifyStore((s) => s.vocalPreset);
  const autoMixDurationSec = useEmifyStore((s) => s.autoMixDurationSec);
  const quickSteerQueueTrack = useEmifyStore((s) => s.quickSteerQueueTrack);
  const jamSession = useEmifyStore((s) => s.jamSession);

  const togglePlay = useEmifyStore((s) => s.togglePlay);
  const nextTrack = useEmifyStore((s) => s.nextTrack);
  const prevTrack = useEmifyStore((s) => s.prevTrack);
  const seek = useEmifyStore((s) => s.seek);
  const setVolume = useEmifyStore((s) => s.setVolume);
  const setShuffleMode = useEmifyStore((s) => s.setShuffleMode);
  const shuffleUpcomingOnce = useEmifyStore((s) => s.shuffleUpcomingOnce);
  const sleepTimerMinutes = useEmifyStore((s) => s.sleepTimerMinutes);
  const sleepTimerEndsAt = useEmifyStore((s) => s.sleepTimerEndsAt);
  const sleepAfterTrack = useEmifyStore((s) => s.sleepAfterTrack);
  const setSleepTimer = useEmifyStore((s) => s.setSleepTimer);
  const cycleRepeatMode = useEmifyStore((s) => s.cycleRepeatMode);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const playNext = useEmifyStore((s) => s.playNext);
  const addToQueue = useEmifyStore((s) => s.addToQueue);
  const reorderQueue = useEmifyStore((s) => s.reorderQueue);
  const removeFromQueue = useEmifyStore((s) => s.removeFromQueue);
  const toggleStar = useEmifyStore((s) => s.toggleStar);
  const setTrackRating = useEmifyStore((s) => s.setTrackRating);
  const previewAutoMixNow = useEmifyStore((s) => s.previewAutoMixNow);
  const setEqModalOpen = useEmifyStore((s) => s.setEqModalOpen);
  const openAlbum = useEmifyStore((s) => s.openAlbum);
  const openShareModal = useEmifyStore((s) => s.openShareModal);
  const openTrackInspector = useEmifyStore((s) => s.openTrackInspector);
  const downloadTrackOffline = useEmifyStore((s) => s.downloadTrackOffline);

  const activeRemoteDevice = useMemo(() => {
    if (wsStatus !== "connected" || connectIndependentMode || jamSession) return null;
    const activeDev = connectDevices.find((d) => d.isActive ?? d.active);
    const activeId = activeDev
      ? (activeDev.deviceId ?? activeDev.id)
      : remotePlaybackState?.activeDeviceId;
    if (!activeId || activeId === localDeviceId) return null;
    return activeDev ?? { deviceId: activeId, id: activeId, name: "Remote Device" };
  }, [wsStatus, connectIndependentMode, jamSession, connectDevices, remotePlaybackState, localDeviceId]);

  const isRemoteActive = Boolean(activeRemoteDevice && remotePlaybackState);
  const isPlaying = isRemoteActive && remotePlaybackState ? remotePlaybackState.isPlaying : localIsPlaying;

  const track = useMemo(() => {
    if (!isRemoteActive || !remotePlaybackState) return localTrack;
    if (remotePlaybackState.trackId) {
      const match =
        allTracks.find((t) => t.id === remotePlaybackState.trackId) ??
        localQueue.find((t) => t.id === remotePlaybackState.trackId);
      if (match) return match;
    }
    if (!remotePlaybackState.title) return localTrack;
    return {
      id: remotePlaybackState.trackId || "remote-track",
      title: remotePlaybackState.title,
      artist: remotePlaybackState.artist || "Unknown Artist",
      album: remotePlaybackState.album || "",
      durationSecs: remotePlaybackState.durationSec || 0,
      source: "navidrome" as const,
      palette: ["#4c1d95", "#1e1b4b", "#090a12"] as [string, string, string],
    };
  }, [isRemoteActive, remotePlaybackState, localTrack, allTracks, localQueue]);

  const queue = useMemo(() => {
    if (!isRemoteActive || !remotePlaybackState) return localQueue;
    const ids = remotePlaybackState.queueTrackIds ?? [];
    if (ids.length === 0) return track ? [track] : localQueue;
    const byId = new Map<string, Track>();
    for (const t of allTracks) byId.set(t.id, t);
    for (const t of localQueue) if (!byId.has(t.id)) byId.set(t.id, t);
    if (track && !byId.has(track.id)) byId.set(track.id, track);
    const resolved: Track[] = [];
    for (const id of ids) {
      const found = byId.get(id);
      if (found) resolved.push(found);
    }
    if (track && !resolved.some((t) => t.id === track.id)) {
      resolved.unshift(track);
    }
    return resolved.length > 0 ? resolved : localQueue;
  }, [isRemoteActive, remotePlaybackState, localQueue, allTracks, track]);

  const [rightPaneCollapsed, setRightPaneCollapsed] = useState(() => isFoldableDualPane);
  const prevOpenRef = useRef(false);
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      // Medium viewports (foldables, tablets, narrow windows) open centered by default; desktop opens split
      setRightPaneCollapsed(isFoldableDualPane);
    }
    prevOpenRef.current = open;
  }, [open, isFoldableDualPane]);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [sheetDragY, setSheetDragY] = useState(0);
  const [sheetDragging, setSheetDragging] = useState(false);
  const [collapsingLandscape, setCollapsingLandscape] = useState(false);
  const [incomingDrag, setIncomingDrag] = useState<SheetDragEventDetail>({
    active: false,
    progress: 0,
    translateY: 0,
  });
  const [overlayDragY, setOverlayDragY] = useState(0);
  const [overlayDragging, setOverlayDragging] = useState(false);
  const [overlayDismissing, setOverlayDismissing] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [backdropMenuOpen, setBackdropMenuOpen] = useState(false);
  const [theaterMode, setTheaterMode] = useState(false);
  const [inlineSteerByTrack, setInlineSteerByTrack] = useState<Record<string, "more" | "less">>({});
  const [castOpen, setCastOpen] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [vizMode, setVizMode] = useState<VisualizerMode>("spectrum");
  const [ultraBlurColors, setUltraBlurColors] = useState<[string, string, string]>([
    "#6366f1",
    "#4c1d95",
    "#0b0c12",
  ]);
  const prevVolumeRef = useRef(0.82);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const backdropMenuRef = useRef<HTMLDivElement | null>(null);
  const overlayDragRef = useRef<{
    startX: number;
    startY: number;
    lastY: number;
    lastTime: number;
    velY: number;
    axis: "x" | "y" | null;
  } | null>(null);
  const sheetDragRef = useRef<{
    pointerId: number;
    startY: number;
    lastY: number;
    lastTime: number;
    velY: number;
    moved: boolean;
  } | null>(null);
  const bottomBarSwipeRef = useRef<{ pointerId: number; startY: number } | null>(null);

  useEffect(() => {
    return subscribePlayerSheetDrag((detail) => {
      setIncomingDrag(detail);
    });
  }, []);

  useEffect(() => {
    if (!open || !track) return;
    let cancelled = false;
    void extractAlbumColors(track.coverArtUrl, track.palette).then((colors) => {
      if (!cancelled) setUltraBlurColors(colors);
    });
    return () => {
      cancelled = true;
    };
  }, [open, track?.id, track?.coverArtUrl]);

  useEffect(() => {
    if (!open) {
      setMoreMenuOpen(false);
      setBackdropMenuOpen(false);
      setTheaterMode(false);
      setCastOpen(false);
      setMobileSheetOpen(false);
      setCollapsingLandscape(false);
      setOverlayDragY(0);
      setOverlayDragging(false);
      setOverlayDismissing(false);
    }
  }, [open]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [moreMenuOpen]);

  useEffect(() => {
    if (!backdropMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (backdropMenuRef.current && !backdropMenuRef.current.contains(e.target as Node)) {
        setBackdropMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [backdropMenuOpen]);

  useEffect(() => {
    if (!open || !track) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        const st = useEmifyStore.getState();
        if (st.eqModalOpen || st.settingsModalOpen || st.serverModalOpen || st.inspectedTrack) {
          return;
        }
        e.preventDefault();
        if (backdropMenuOpen) {
          setBackdropMenuOpen(false);
        } else if (theaterMode) {
          setTheaterMode(false);
        } else if (moreMenuOpen) {
          setMoreMenuOpen(false);
        } else if (mobileSheetOpen) {
          setMobileSheetOpen(false);
        } else {
          setOpen(false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, track, setOpen, moreMenuOpen, backdropMenuOpen, theaterMode, mobileSheetOpen]);

  useEffect(() => {
    audioEngine.setRepeatMode(repeatMode);
  }, [repeatMode]);

  useEffect(() => {
    if (!open) return;
    audioEngine.setKaraokeSettings({
      enabled: karaokeEnabled,
      attenuation: vocalAttenuation,
      preset: vocalPreset,
    });
  }, [open, karaokeEnabled, vocalAttenuation, vocalPreset]);

  useEffect(() => {
    if (!open) return;
    audioEngine.setAutoMixDurationSec(autoMixDurationSec);
  }, [open, autoMixDurationSec]);

  const coverFlowTracks = useMemo(() => {
    if (queue.length > 0) return queue;
    return track ? [track] : [];
  }, [queue, track]);

  const activeCoverIndex = useMemo(() => {
    if (!track) return 0;
    if (queue.length === 0) return 0;
    if (!isRemoteActive && queueIndex >= 0 && queueIndex < queue.length && queue[queueIndex]?.id === track.id) {
      return queueIndex;
    }
    const found = queue.findIndex((t) => t.id === track.id);
    return found >= 0 ? found : 0;
  }, [queue, queueIndex, track, isRemoteActive]);

  const isPreviewingDrag = !open && incomingDrag.active && Boolean(track);
  if ((!open && !isPreviewingDrag) || !track) return null;

  const dismissOverlayAnimated = () => {
    if (overlayDismissing) return;
    setOverlayDismissing(true);
    setOverlayDragging(false);
    const vh = typeof window !== "undefined" ? window.innerHeight || 800 : 800;
    setOverlayDragY(vh);
    window.setTimeout(() => {
      setOpen(false);
      setOverlayDismissing(false);
      setOverlayDragY(0);
    }, 240);
  };

  const handleOverlayTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!open || mobileSheetOpen || moreMenuOpen || castOpen || ctxMenu) return;
    const t = e.touches[0];
    if (!t) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("input, [role='slider'], [data-no-overlay-drag='true']")) return;
    // Don't hijack scroll if inside a scrollable container that isn't at scrollTop === 0
    let el = target;
    while (el && el !== e.currentTarget) {
      if (el.scrollHeight > el.clientHeight + 2 && el.scrollTop > 2) {
        return;
      }
      el = el.parentElement;
    }
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    overlayDragRef.current = {
      startX: t.clientX,
      startY: t.clientY,
      lastY: t.clientY,
      lastTime: now,
      velY: 0,
      axis: null,
    };
  };

  const handleOverlayTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const st = overlayDragRef.current;
    const t = e.touches[0];
    if (!st || !t) return;
    const rawDx = t.clientX - st.startX;
    const rawDy = t.clientY - st.startY;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const dt = Math.max(1, now - st.lastTime);
    const instantVelY = (t.clientY - st.lastY) / dt; // px/ms
    st.velY = st.velY * 0.55 + instantVelY * 0.45;
    st.lastY = t.clientY;
    st.lastTime = now;

    if (!st.axis) {
      if (Math.abs(rawDx) > 6 || Math.abs(rawDy) > 6) {
        st.axis = Math.abs(rawDy) >= Math.abs(rawDx) ? "y" : "x";
      } else {
        return;
      }
    }
    if (st.axis !== "y") return;
    if (rawDy > 0) {
      setOverlayDragging(true);
      setOverlayDragY(rawDy);
    } else if (overlayDragging) {
      setOverlayDragY(0);
    }
  };

  const handleOverlayTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    const st = overlayDragRef.current;
    overlayDragRef.current = null;
    if (!st) return;
    const t = e.changedTouches[0];
    const rawDy = t ? t.clientY - st.startY : overlayDragY;
    if (st.axis === "y" && rawDy > 0) {
      const vh = typeof window !== "undefined" ? window.innerHeight || 800 : 800;
      const shouldClose = rawDy >= Math.max(96, vh * 0.18) || (rawDy > 24 && st.velY >= 0.4);
      if (shouldClose) {
        dismissOverlayAnimated();
        return;
      }
    }
    setOverlayDragging(false);
    setOverlayDragY(0);
  };

  const handleStartRadio = () => {
    if (!track) return;
    useEmifyStore.getState().startRadio(track, "Blend");
  };

  const activeInlineSteer = inlineSteerByTrack[track.id] ?? null;

  const handleQuickSteer = (direction: "more" | "less") => {
    if (!track || IS_GAMIFY_LITE) return;
    quickSteerQueueTrack(track, direction);
    setInlineSteerByTrack((prev) => ({ ...prev, [track.id]: direction }));
    notify(
      direction === "more"
        ? `More like "${track.title}" — steered upcoming queue`
        : `Less like "${track.title}" — softly steered upcoming queue`,
      { tone: direction === "more" ? "success" : "default" }
    );
  };

  const handleToggleMute = () => {
    if (volume > 0) {
      prevVolumeRef.current = volume;
      setVolume(0);
    } else {
      setVolume(prevVolumeRef.current > 0 ? prevVolumeRef.current : 0.82);
    }
  };

  const handleNavigateAlbum = () => {
    setOpen(false);
    const matchedAlbum: Album =
      albums.find(
        (a) =>
          (track.albumId && a.id === track.albumId) ||
          (a.name.toLowerCase() === track.album.toLowerCase() &&
            a.artist.toLowerCase() === track.artist.toLowerCase())
      ) ?? {
        id: track.albumId || track.album,
        name: track.album,
        artist: track.artist,
        artistId: track.artistId,
        coverArtUrl: track.coverArtUrl,
        year: track.year,
        genre: track.genre,
        songCount: 0,
        palette: track.palette ?? ultraBlurColors,
      };
    void openAlbum(matchedAlbum);
  };

  const handleSelectQueueIndex = (idx: number) => {
    const target = coverFlowTracks[idx];
    if (!target) return;
    // Route forward adjacent CoverFlow swipe through nextTrack so Smart Skip / Myxer applies,
    // while clicking/swiping to a previous cover ALWAYS plays that track instead of restarting the current one at 0:00.
    if (idx === activeCoverIndex + 1) {
      nextTrack();
      return;
    }
    playTrack(target, coverFlowTracks, idx);
  };

  const handleMobileTabTap = (nextTab: "lyrics" | "up_next" | "related") => {
    setRightPaneCollapsed(false);
    setTab(nextTab);
    setSheetDragY(0);
    setSheetDragging(false);
    if (!isFoldableDualPane) {
      setMobileSheetOpen(true);
    }
  };

  const handleSheetPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement | null)?.closest("button[data-no-drag='true']")) return;
    sheetDragRef.current = {
      pointerId: e.pointerId,
      startY: e.clientY,
      lastY: e.clientY,
      lastTime: performance.now(),
      velY: 0,
      moved: false,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore in synthetic environments
    }
  };

  const handleSheetPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = sheetDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dy = e.clientY - drag.startY;
    if (Math.abs(dy) > 4) {
      drag.moved = true;
      setSheetDragging(true);
    }
    if (!drag.moved) return;
    const now = performance.now();
    const dt = Math.max(1, now - drag.lastTime);
    const instantVel = ((e.clientY - drag.lastY) / dt) * 1000;
    drag.velY = drag.velY * 0.55 + instantVel * 0.45;
    drag.lastY = e.clientY;
    drag.lastTime = now;
    // Allow dragging downward freely, rubber-band slightly if pulled upward
    setSheetDragY(dy >= 0 ? dy : dy * 0.15);
  };

  const handleSheetPointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = sheetDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    sheetDragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const dy = e.clientY - drag.startY;
    const shouldDismiss = dy > 95 || (dy > 30 && drag.velY > 420);
    setSheetDragging(false);
    setSheetDragY(0);
    if (shouldDismiss) {
      setMobileSheetOpen(false);
    }
  };

  const handleBottomBarPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    bottomBarSwipeRef.current = { pointerId: e.pointerId, startY: e.clientY };
  };

  const handleBottomBarPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const swipe = bottomBarSwipeRef.current;
    if (!swipe || swipe.pointerId !== e.pointerId) return;
    bottomBarSwipeRef.current = null;
    if (swipe.startY - e.clientY > 32) {
      setRightPaneCollapsed(false);
      setSheetDragY(0);
      setMobileSheetOpen(true);
    }
  };


  const autoMixLabel = autoMixStatus
    ? autoMixStatus.myxerLabel
      ? `Myxer ${autoMixStatus.progressPct}% · ${autoMixStatus.myxerLabel}`
      : `FlowMix ${autoMixStatus.progressPct}% · ${autoMixStatus.outgoingBpm ?? "—"}→${autoMixStatus.incomingBpm ?? "—"} BPM`
    : null;

  const TABS = [
    { id: "lyrics" as const, label: "Synced Lyrics", shortLabel: "Lyrics", mobileAria: "Open Lyrics panel", icon: Mic2 },
    { id: "up_next" as const, label: "Up Next", shortLabel: "Queue", mobileAria: "Open Queue panel", icon: ListMusic },
    { id: "related" as const, label: "AudioMuse-AI Related", shortLabel: "Related", mobileAria: "Open Related panel", icon: Waves },
  ];

  const activeTranslateY = isPreviewingDrag
    ? incomingDrag.translateY
    : overlayDragY;
  const isActivelyDragging = isPreviewingDrag || overlayDragging;
  const activeSheetStyle: React.CSSProperties = {
    transform:
      activeTranslateY > 0
        ? `translate3d(0, ${activeTranslateY}px, 0)`
        : "translate3d(0, 0, 0)",
    borderRadius: activeTranslateY > 12 ? "24px 24px 0 0" : undefined,
    transition: isActivelyDragging
      ? "none"
      : "transform 280ms cubic-bezier(0.22, 1, 0.36, 1), border-radius 220ms ease",
  };

  const isDesktopWindow = getNativeBridge().isDesktop;

  return (
    <div
      onTouchStart={handleOverlayTouchStart}
      onTouchMove={handleOverlayTouchMove}
      onTouchEnd={handleOverlayTouchEnd}
      onTouchCancel={handleOverlayTouchEnd}
      style={activeSheetStyle}
      className={`${
        collapsingLandscape
          ? "landscape-phone-overlay-collapse"
          : isPreviewingDrag || overlayDragging || overlayDismissing || overlayDragY > 0
            ? ""
            : "landscape-phone-overlay-extend animate-sheet-enter-up"
      } fixed inset-x-0 bottom-0 ${
        isDesktopWindow ? "top-8" : "top-0"
      } z-50 flex flex-col overflow-clip bg-[#08090f]/95 pt-[max(0.25rem,env(safe-area-inset-top))] pb-[max(0.25rem,env(safe-area-inset-bottom))] pl-[max(0.25rem,env(safe-area-inset-left))] pr-[max(0.25rem,env(safe-area-inset-right))] backdrop-blur-3xl will-change-transform`}
    >
      {/* Right-edge Collapse tab on horizontal phones (mirrors the side player's extend tab) */}
      <button
        type="button"
        onClick={() => {
          if (collapsingLandscape) return;
          setCollapsingLandscape(true);
          window.setTimeout(() => {
            setOpen(false);
            setCollapsingLandscape(false);
          }, 200);
        }}
        aria-label="Collapse Fullscreen Player"
        title="Collapse back to side player"
        className={`group/collapse hidden landscape-phone-show-flex absolute right-[env(safe-area-inset-right)] top-1/2 z-30 h-16 w-7 -translate-y-1/2 items-center justify-center rounded-l-xl border border-r-0 bg-[#12131e]/90 shadow-lg shadow-black/50 backdrop-blur-xl transition-all duration-200 ${
          collapsingLandscape
            ? "w-8 -translate-x-1.5 border-violet-400/70 bg-violet-500/35 text-white shadow-violet-500/30"
            : "border-white/[0.12] text-zinc-400 hover:w-6 hover:border-violet-400/40 hover:bg-violet-500/20 hover:text-white active:w-7 active:-translate-x-1"
        }`}
      >
        <ChevronLeft
          className={`h-4 w-4 transition-transform duration-200 ${
            collapsingLandscape ? "-translate-x-1 scale-110" : "group-hover/collapse:-translate-x-0.5"
          }`}
        />
      </button>
      {/* Modular Fullscreen Backdrop Engine (Default / Album / Reactive / Songtext / Myxer / Color / Custom) */}
      {(() => {
        const upcomingNextTrack =
          localQueue.length > 0 && queueIndex + 1 < localQueue.length
            ? localQueue[queueIndex + 1]
            : null;
        let activeLyricText: string | null = null;
        if (track.syncedLyrics && track.syncedLyrics.length > 0) {
          for (let i = track.syncedLyrics.length - 1; i >= 0; i--) {
            if (currentTime >= track.syncedLyrics[i].timeSec) {
              activeLyricText = track.syncedLyrics[i].text;
              break;
            }
          }
        }
        return (
          <FullscreenBackdropEngine
            track={track}
            nextTrack={upcomingNextTrack}
            activeDeck={activeDeck}
            isPlaying={isPlaying}
            isTransitioning={isTransitioning}
            autoMixStatus={autoMixStatus}
            ultraBlurColors={[ultraBlurColors[0], ultraBlurColors[1]]}
            activeLyricText={activeLyricText}
          />
        );
      })()}

      {/* Slim Top Bar with soft gradient fade so there's no hard cutoff against album glow */}
      <div
        className={`relative z-20 flex min-w-0 items-center justify-between gap-2 bg-gradient-to-b from-[#08090f]/80 via-[#08090f]/35 to-transparent px-3 pb-4 pt-2.5 transition-opacity duration-300 sm:px-6 sm:pb-5 sm:pt-3.5 ${
          theaterMode ? "pointer-events-none opacity-0" : "opacity-100"
        }`}
      >
        <button
          type="button"
          onClick={() => {
            if (isTouchSheetViewport()) {
              dismissOverlayAnimated();
            } else {
              setOpen(false);
            }
          }}
          aria-label="Minimize"
          className="landscape-phone-hide inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.06] px-3 text-xs font-medium text-zinc-200 backdrop-blur-md transition hover:bg-white/[0.12] hover:text-white"
        >
          <ChevronDown className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Minimize</span>
        </button>

        <div className="flex min-w-0 flex-1 items-center justify-center gap-1.5 overflow-hidden px-1 text-[11px] text-zinc-400">
          <Sparkles className="h-3 w-3 shrink-0 text-violet-400" />
          <span className="truncate font-medium capitalize text-zinc-300">
            {transitionMode === "myxer" ? "Gamify Myxer" : transitionMode.replace("_", " ")}
          </span>
          {!IS_GAMIFY_LITE && transitionMode === "myxer" && nextMyxerPreview && !autoMixStatus && (
            <>
              <span className="text-zinc-600">·</span>
              <span
                data-testid="now-playing-myxer-pill"
                className="truncate rounded-full border border-violet-400/25 bg-violet-500/15 px-2 py-0.5 text-[10px] font-medium text-violet-200"
              >
                Next Mix: {nextMyxerPreview.label}
              </span>
            </>
          )}
          <span className="hidden text-zinc-600 sm:inline">·</span>
          <span className="hidden shrink-0 text-zinc-400 sm:inline">Deck {activeDeck}</span>
          {typeof track.bpm === "number" && track.bpm > 0 && (
            <>
              <span className="hidden text-zinc-600 sm:inline">·</span>
              <span className="hidden shrink-0 tabular-nums text-zinc-400 sm:inline">
                {track.bpm} BPM
              </span>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {/* Optional Opt-In Fullscreen Backdrop & Visual Style Popover (hidden in Simple UI) */}
          {!isSimpleUi && fullscreenPrefs.showTopBarBackdropButton && (
          <div ref={backdropMenuRef} className="relative">
            <button
              type="button"
              data-testid="fullscreen-backdrop-btn"
              onClick={() => setBackdropMenuOpen((v) => !v)}
              aria-label="Fullscreen Background & Effects"
              aria-expanded={backdropMenuOpen}
              title="Fullscreen Background & Effects"
              className={`inline-flex h-8 w-8 items-center justify-center rounded-full border transition ${
                backdropMenuOpen
                  ? "border-violet-400/50 bg-violet-500/20 text-violet-200"
                  : "border-white/[0.08] bg-white/[0.05] text-zinc-300 hover:bg-white/[0.12] hover:text-white"
              }`}
            >
              <Palette className="h-3.5 w-3.5" />
            </button>

            {backdropMenuOpen && (
              <div
                className={
                  isTouchSheetViewport()
                    ? "fixed inset-0 z-[100] flex items-end justify-center bg-black/60 backdrop-blur-sm"
                    : "absolute right-0 top-full z-40 mt-2"
                }
                onClick={isTouchSheetViewport() ? () => setBackdropMenuOpen(false) : undefined}
              >
                <div
                  onClick={(e) => e.stopPropagation()}
                  className={
                    isTouchSheetViewport()
                      ? "animate-sheet-enter-up max-h-[78dvh] w-full max-w-lg overflow-y-auto rounded-t-3xl border border-white/15 bg-[#12131f]/98 p-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-2xl"
                      : "max-h-[78vh] w-[420px] max-w-[92vw] overflow-y-auto rounded-2xl border border-white/15 bg-[#12131f]/95 p-3.5 shadow-2xl backdrop-blur-2xl"
                  }
                >
                  <div className="mb-3 flex items-center justify-between">
                    <span className="text-xs font-bold tracking-wide text-white">
                      Fullscreen Background
                    </span>
                    <button
                      type="button"
                      onClick={() => setBackdropMenuOpen(false)}
                      aria-label="Close background options"
                      className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-white/[0.07] text-zinc-400 hover:bg-white/[0.15] hover:text-white"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <FullscreenBackdropControls compact />
                </div>
              </div>
            )}
          </div>
          )}

          {/* Theater Mode (Hide UI to admire visualizers / Myxer / Songtext) */}
          <button
            type="button"
            data-testid="fullscreen-theater-btn"
            onClick={() => {
              setBackdropMenuOpen(false);
              setMoreMenuOpen(false);
              setTheaterMode(true);
            }}
            aria-label="Theater Mode (Hide UI)"
            title="Theater Mode — hide UI to enjoy full-screen visuals"
            className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.05] text-zinc-300 transition hover:bg-white/[0.12] hover:text-white"
          >
            <EyeOff className="h-3.5 w-3.5" />
          </button>

          {!isSimpleUi && fullscreenPrefs.showTopBarVisualizerButton && (
          <button
            type="button"
            onClick={() =>
              setVizMode((m) => (m === "spectrum" ? "wave" : m === "wave" ? "off" : "spectrum"))
            }
            aria-label={`Visualizer mode: ${vizMode}`}
            title={`Audio Visualizer (${vizMode}) — click to cycle`}
            className={`hidden h-8 w-8 items-center justify-center rounded-full border transition sm:inline-flex ${
              vizMode !== "off"
                ? "border-violet-400/40 bg-violet-500/15 text-violet-200"
                : "border-white/[0.08] bg-white/[0.05] text-zinc-300 hover:bg-white/[0.12] hover:text-white"
            }`}
          >
            <Waves className="h-3.5 w-3.5" />
          </button>
          )}

          <button
            type="button"
            onClick={() => void handleStartRadio()}
            aria-label="Start Endless Queue"
            title="Start Endless Queue"
            className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.05] text-violet-300 transition hover:border-violet-400/40 hover:bg-violet-500/20 hover:text-white active:scale-90"
          >
            <Radio className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setCastOpen((v) => !v)}
            aria-label="Cast and Connect devices"
            title="Cast / Link & Listening Rooms"
            className={`inline-flex h-8 w-8 items-center justify-center rounded-full border transition ${
              castOpen || jamSession
                ? "border-violet-400/40 bg-violet-500/15 text-violet-200"
                : "border-white/[0.08] bg-white/[0.05] text-zinc-300 hover:bg-white/[0.12] hover:text-white"
            }`}
          >
            <Cast className="h-3.5 w-3.5" />
          </button>

          {!isSimpleUi && featureConfig.audiophileDsp && (
          <button
            type="button"
            onClick={() => setEqModalOpen(true)}
            aria-label="Equalizer & DSP"
            title="Equalizer & DSP"
            className={`inline-flex h-8 w-8 items-center justify-center rounded-full border transition ${
              eqSettings.enabled || karaokeEnabled
                ? "border-violet-400/40 bg-violet-500/15 text-violet-200"
                : "border-white/[0.08] bg-white/[0.05] text-zinc-300 hover:bg-white/[0.12] hover:text-white"
            }`}
          >
            <Sliders className="h-3.5 w-3.5" />
          </button>
          )}

          <button
            type="button"
            onClick={() => setRightPaneCollapsed((v) => !v)}
            aria-label={
              rightPaneCollapsed ? "Show lyrics and queue pane" : "Expand full-width 3D CoverFlow"
            }
            title={
              rightPaneCollapsed ? "Show Lyrics & Queue" : "Full-Width 3D CoverFlow"
            }
            className={`${
              isFoldableDualPane ? "inline-flex" : "hidden lg:inline-flex"
            } h-8 w-8 items-center justify-center rounded-full border transition ${
              rightPaneCollapsed
                ? "border-violet-400/40 bg-violet-500/15 text-violet-200"
                : "border-white/[0.08] bg-white/[0.05] text-zinc-300 hover:bg-white/[0.12] hover:text-white"
            }`}
          >
            {rightPaneCollapsed ? (
              <PanelRightOpen className="h-3.5 w-3.5" />
            ) : (
              <PanelRightClose className="h-3.5 w-3.5" />
            )}
          </button>

          {/* Sleek '...' Submenu (Rating, AutoMix Preview, Share, Download, Signal Path) */}
          <div ref={moreMenuRef} className="relative">
            <button
              type="button"
              onClick={() => setMoreMenuOpen((v) => !v)}
              aria-label="More track actions"
              aria-expanded={moreMenuOpen}
              title="Rating, Share, Download & Info"
              className={`inline-flex h-8 w-8 items-center justify-center rounded-full border transition ${
                moreMenuOpen
                  ? "border-violet-400/40 bg-violet-500/15 text-violet-200"
                  : "border-white/[0.08] bg-white/[0.05] text-zinc-300 hover:bg-white/[0.12] hover:text-white"
              }`}
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>

            {moreMenuOpen && (
              <div
                className={
                  isTouchSheetViewport()
                    ? "fixed inset-0 z-[100] flex items-end justify-center bg-black/60 backdrop-blur-sm"
                    : "absolute right-0 top-full z-40 mt-2"
                }
                onClick={isTouchSheetViewport() ? () => setMoreMenuOpen(false) : undefined}
              >
                <div
                  onClick={(e) => e.stopPropagation()}
                  className={
                    isTouchSheetViewport()
                      ? "animate-sheet-enter-up w-full max-w-md overflow-hidden rounded-t-3xl border border-white/15 bg-[#141521]/98 p-2 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-2xl"
                      : "w-60 overflow-hidden rounded-2xl border border-white/10 bg-[#141521]/95 p-1.5 shadow-2xl backdrop-blur-xl"
                  }
                >
                  {isTouchSheetViewport() && (
                    <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-white/20" />
                  )}
                  {/* Inline 5-Star Rating inside submenu */}
                  <div className="px-2.5 py-2">
                  <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    Track Rating
                  </div>
                  <div
                    className="flex items-center justify-between gap-1"
                    role="group"
                    aria-label="Track rating"
                  >
                    {[1, 2, 3, 4, 5].map((star) => {
                      const filled = (track.rating ?? 0) >= star;
                      return (
                        <button
                          key={star}
                          type="button"
                          onClick={() => setTrackRating(track.id, star)}
                          aria-label={`Rate ${star} star${star > 1 ? "s" : ""}`}
                          className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-white/10 hover:text-violet-300"
                        >
                          <Star
                            className={`h-4 w-4 ${
                              filled ? "fill-violet-400 text-violet-400" : "text-zinc-500"
                            }`}
                          />
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="my-1 border-t border-white/[0.07]" />

                <button
                  type="button"
                  onClick={() => {
                    previewAutoMixNow();
                    setMoreMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] hover:text-white"
                >
                  <Sparkles className="h-3.5 w-3.5 text-violet-400" />
                  <span>Preview FlowMix Transition</span>
                </button>

                {!IS_GAMIFY_LITE && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        handleQuickSteer("more");
                        setMoreMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-emerald-200 transition hover:bg-emerald-500/15 hover:text-white"
                    >
                      <ThumbsUp className="h-3.5 w-3.5 text-emerald-300" />
                      <span>More like this</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        handleQuickSteer("less");
                        setMoreMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-amber-200 transition hover:bg-amber-500/15 hover:text-white"
                    >
                      <ThumbsDown className="h-3.5 w-3.5 text-amber-300" />
                      <span>Less like this</span>
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => {
                    openShareModal(track);
                    setMoreMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] hover:text-white"
                >
                  <Share2 className="h-3.5 w-3.5 text-zinc-400" />
                  <span>Share Track</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    void downloadTrackOffline(track);
                    setMoreMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] hover:text-white"
                >
                  <Download className="h-3.5 w-3.5 text-zinc-400" />
                  <span>Download Offline</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    openTrackInspector(track);
                    setMoreMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] hover:text-white"
                >
                  <Info className="h-3.5 w-3.5 text-zinc-400" />
                  <span>Track Info &amp; Signal Path</span>
                </button>

                <div className="my-2 border-t border-white/[0.07]" />

                {/* Sleep Timer (Infinite Velocity Slider) */}
                <div className="space-y-2 px-2 pb-1.5" data-testid="nowplaying-more-sleep-timer">
                  <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    <span className="inline-flex items-center gap-1.5 text-zinc-300">
                      <Moon className="h-3.5 w-3.5 text-violet-400" />
                      <span>Sleep Timer</span>
                    </span>
                    {sleepAfterTrack ? (
                      <span className="font-mono text-violet-300">After track</span>
                    ) : typeof sleepTimerEndsAt === "number" &&
                      Number.isFinite(sleepTimerEndsAt) &&
                      sleepTimerEndsAt > 0 ? (
                      <span className="font-mono text-violet-300">
                        {Math.max(1, Math.ceil((sleepTimerEndsAt - Date.now()) / 60000))}m left
                      </span>
                    ) : null}
                  </div>
                  <InfiniteSleepSlider
                    minutes={sleepTimerEndsAt !== null && sleepTimerMinutes ? sleepTimerMinutes : 0}
                    sleepAfterTrack={sleepAfterTrack}
                    onChangeMinutes={(mins) => setSleepTimer(mins)}
                    onSelectEndOfTrack={() => setSleepTimer("track")}
                  />
                </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Theater Mode: Phone-inspired Frosted Glass Floating Media Card */}
      {theaterMode && (
        <div
          data-testid="fullscreen-theater-hud"
          className="fixed inset-x-0 bottom-[max(1.25rem,env(safe-area-inset-bottom))] z-40 flex justify-center px-3 sm:px-6"
        >
          <div className="relative w-full max-w-[560px] overflow-hidden rounded-3xl border border-white/[0.16] bg-[#0d0f1a]/68 p-3.5 text-white shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-2xl transition-all duration-300 sm:p-4">
            {/* Subtle album-art ambient glow inside the card */}
            {track.coverArtUrl && (
              <img
                src={track.coverArtUrl}
                alt=""
                aria-hidden="true"
                className="pointer-events-none absolute -left-8 -top-8 -z-10 h-44 w-44 rounded-full object-cover opacity-35 blur-3xl saturate-150"
              />
            )}

            {/* Top Row: Album Art + Track Info + Actions */}
            <div className="flex items-center gap-3.5">
              <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-2xl shadow-lg shadow-black/60 ring-1 ring-white/20 sm:h-16 sm:w-16">
                {track.coverArtUrl ? (
                  <img
                    src={track.coverArtUrl}
                    alt={track.title}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <div className="h-full w-full bg-white/10" />
                )}
              </div>

              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-bold tracking-tight text-white sm:text-base">
                  <LocalizedText kind="track" text={track.title} artist={track.artist} />
                </div>
                <div className="truncate text-xs font-medium text-zinc-300/90 sm:text-sm">
                  {track.artist}
                  {track.album ? (
                    <span className="text-zinc-400"> · {track.album}</span>
                  ) : null}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => toggleStar(track.id)}
                  aria-label={track.starred ? "Remove from Favorites" : "Add to Favorites"}
                  className={`inline-flex h-9 w-9 items-center justify-center rounded-full border transition active:scale-90 ${
                    track.starred
                      ? "border-violet-400/50 bg-violet-500/20 text-violet-300"
                      : "border-white/10 bg-white/[0.06] text-zinc-300 hover:bg-white/[0.14] hover:text-white"
                  }`}
                >
                  <Heart className={`h-4 w-4 ${track.starred ? "fill-violet-400 text-violet-400" : ""}`} />
                </button>
                <button
                  type="button"
                  onClick={() => setBackdropMenuOpen((v) => !v)}
                  aria-label="Fullscreen Background & Effects"
                  title="Change Background / Visualizer"
                  className={`inline-flex h-9 w-9 items-center justify-center rounded-full border transition active:scale-90 ${
                    backdropMenuOpen
                      ? "border-violet-400/50 bg-violet-500/25 text-violet-200"
                      : "border-white/10 bg-white/[0.06] text-zinc-300 hover:bg-white/[0.14] hover:text-white"
                  }`}
                >
                  <Palette className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setTheaterMode(false)}
                  aria-label="Exit Theater Mode"
                  className="inline-flex h-9 items-center gap-1.5 rounded-full border border-white/15 bg-white/[0.09] px-3 text-xs font-semibold text-white transition hover:bg-white/[0.18] active:scale-95"
                >
                  <Eye className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Show UI</span>
                </button>
              </div>
            </div>

            {/* Interactive Progress Scrubber */}
            <div className="mt-3 space-y-1">
              <input
                type="range"
                aria-label="Seek track"
                min={0}
                max={duration > 0 ? duration : 1}
                step={0.5}
                value={Math.min(currentTime, duration > 0 ? duration : 1)}
                onChange={(e) => seek(Number(e.target.value))}
                className="h-1.5 w-full cursor-pointer accent-violet-400"
              />
              <div className="flex items-center justify-between text-[10px] font-medium tabular-nums text-zinc-400">
                <span>{formatTime(currentTime)}</span>
                <span>{formatTime(duration)}</span>
              </div>
            </div>

            {/* Bottom Transport Row */}
            <div className="mt-1 flex items-center justify-center gap-5">
              <button
                type="button"
                onClick={prevTrack}
                aria-label="Previous track"
                className="inline-flex h-10 w-10 items-center justify-center rounded-full text-zinc-200 transition hover:bg-white/12 hover:text-white active:scale-90"
              >
                <SkipBack className="h-5 w-5 fill-current" />
              </button>
              <button
                type="button"
                onClick={togglePlay}
                aria-label={isPlaying ? "Pause" : "Play"}
                className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-white text-black shadow-xl shadow-white/20 transition hover:scale-105 active:scale-95"
              >
                {isPlaying ? (
                  <Pause className="h-5 w-5 fill-current" />
                ) : (
                  <Play className="ml-0.5 h-5 w-5 fill-current" />
                )}
              </button>
              <button
                type="button"
                onClick={nextTrack}
                aria-label="Next track"
                className="inline-flex h-10 w-10 items-center justify-center rounded-full text-zinc-200 transition hover:bg-white/12 hover:text-white active:scale-90"
              >
                <SkipForward className="h-5 w-5 fill-current" />
              </button>
            </div>
          </div>

          {/* Allow switching backgrounds right inside Theater Mode */}
          {backdropMenuOpen && (
            <div
              onClick={() => setBackdropMenuOpen(false)}
              className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-3 pb-6 backdrop-blur-sm sm:items-center"
            >
              <div
                onClick={(e) => e.stopPropagation()}
                className="max-h-[78dvh] w-full max-w-md overflow-y-auto rounded-3xl border border-white/15 bg-[#12131f]/96 p-4 shadow-2xl backdrop-blur-2xl"
              >
                <div className="mb-3 flex items-center justify-between">
                  <span className="text-xs font-bold tracking-wide text-white">
                    Fullscreen Background
                  </span>
                  <button
                    type="button"
                    onClick={() => setBackdropMenuOpen(false)}
                    aria-label="Close background options"
                    className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-white/[0.07] text-zinc-400 hover:bg-white/[0.15] hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <FullscreenBackdropControls compact />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Main Stage: Desktop Side-by-Side Split / Foldable Hinge Split / Mobile Full-Viewport 3D Player */}
      <div
        data-foldable-split={isFoldableDualPane && !rightPaneCollapsed ? "true" : "false"}
        className={`foldable-dual-grid relative mx-auto grid min-h-0 w-full max-w-7xl flex-1 grid-cols-1 gap-4 overflow-visible px-3 pb-2 pt-0 transition-opacity duration-300 sm:px-6 lg:z-10 lg:grid-cols-12 lg:gap-10 lg:pb-6 ${
          mobileSheetOpen ? "z-30" : "z-10"
        } ${theaterMode ? "pointer-events-none opacity-0" : "opacity-100"}`}
      >
        {/* Left: Draggable 3D CoverFlow Queue + Clean Metadata + Transport */}
        <div
          className={`landscape-phone-center flex min-h-0 min-w-0 flex-col items-center justify-between gap-2 py-1 lg:justify-center lg:gap-4 ${
            rightPaneCollapsed ? "lg:col-span-12" : "lg:col-span-7"
          }`}
        >
          {/* Draggable 3D CoverFlow Queue Centerpiece */}
          <div className="flex w-full flex-1 items-center justify-center lg:flex-initial">
            <QueueCoverFlow3D
              tracks={coverFlowTracks}
              activeIndex={activeCoverIndex}
              isPlaying={isPlaying}
              isTransitioning={isTransitioning}
              autoMixLabel={autoMixLabel}
              expanded={rightPaneCollapsed}
              onSelectIndex={handleSelectQueueIndex}
              onToggleStar={toggleStar}
              onTogglePlay={togglePlay}
              onSwipeUp={() => setCastOpen(true)}
            />
          </div>

          {/* Subtle Visualizer */}
          {vizMode !== "off" && (
            <div className="landscape-phone-visualizer hidden w-full max-w-[360px] justify-center sm:flex">
              <AudioVisualizer
                mode={vizMode}
                isPlaying={isPlaying}
                accentColor={ultraBlurColors[0]}
              />
            </div>
          )}

          {/* Track Metadata, Scrubber, Transport & Minimal Volume */}
          <div className="landscape-phone-hide w-full max-w-[420px] min-w-0 space-y-3.5 px-1">
            {/* Title, Clickable Artist & Album, Slim Audio Specs */}
            <div className="min-w-0 text-center">
              <h2 className="truncate text-xl font-bold tracking-tight text-white sm:text-2xl">
                <LocalizedText kind="track" text={track.title} artist={track.artist} variant="stacked" />
              </h2>
              <div className="mt-0.5 flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-sm text-zinc-300">
                <ArtistLinks
                  track={track}
                  className="max-w-[48%] truncate font-medium text-zinc-200"
                  onNavigate={() => setOpen(false)}
                />
                <span className="text-zinc-500">—</span>
                <button
                  type="button"
                  onClick={handleNavigateAlbum}
                  className="max-w-[48%] truncate text-zinc-400 transition hover:text-violet-300 hover:underline"
                >
                  <LocalizedText kind="album" text={track.album} artist={track.artist} />
                </button>
              </div>

              <div className="mt-2 flex flex-wrap items-center justify-center gap-1.5 text-[11px] text-zinc-400">
                {track.suffix && (
                  <span className="rounded bg-white/[0.08] px-1.5 py-0.5 font-semibold uppercase tracking-wide text-zinc-200">
                    {track.suffix}
                  </span>
                )}
                {typeof track.bitrateKbps === "number" && track.bitrateKbps > 0 && (
                  <span className="tabular-nums">{track.bitrateKbps} kbps</span>
                )}
                {!IS_GAMIFY_LITE && (
                  <div
                    role="group"
                    aria-label="Steer upcoming queue"
                    data-testid="nowplaying-inline-steer-group"
                    className="ml-1 inline-flex shrink-0 items-center overflow-hidden rounded-full border border-white/[0.1] bg-white/[0.05] backdrop-blur-md"
                  >
                    <button
                      type="button"
                      data-testid="nowplaying-inline-steer-more"
                      aria-label="More like this"
                      aria-pressed={activeInlineSteer === "more"}
                      title="More like this"
                      onClick={() => handleQuickSteer("more")}
                      className={`flex h-6 w-7 items-center justify-center transition ${
                        activeInlineSteer === "more"
                          ? "bg-emerald-500/20 text-emerald-300"
                          : "text-zinc-300 hover:bg-emerald-500/15 hover:text-emerald-200"
                      }`}
                    >
                      <ThumbsUp className="h-3 w-3" />
                    </button>
                    <span className="h-3 w-px bg-white/[0.1]" aria-hidden="true" />
                    <button
                      type="button"
                      data-testid="nowplaying-inline-steer-less"
                      aria-label="Less like this"
                      aria-pressed={activeInlineSteer === "less"}
                      title="Less like this"
                      onClick={() => handleQuickSteer("less")}
                      className={`flex h-6 w-7 items-center justify-center transition ${
                        activeInlineSteer === "less"
                          ? "bg-amber-500/20 text-amber-300"
                          : "text-zinc-300 hover:bg-amber-500/15 hover:text-amber-200"
                      }`}
                    >
                      <ThumbsDown className="h-3 w-3" />
                    </button>
                  </div>
                )}
                {typeof track.bitDepth === "number" &&
                  track.bitDepth > 0 &&
                  typeof track.sampleRateHz === "number" &&
                  track.sampleRateHz > 0 && (
                    <span className="tabular-nums">
                      · {track.bitDepth}-bit/{Math.round(track.sampleRateHz / 1000)}kHz
                    </span>
                  )}
                {track.genre && <span>· {track.genre}</span>}
                {karaokeEnabled && (
                  <span className="rounded-full bg-violet-500/20 px-2 py-0.5 font-medium text-violet-200">
                    Vocal DSP
                  </span>
                )}
                {eqSettings.enabled && (
                  <span className="rounded-full bg-white/10 px-2 py-0.5 font-medium text-zinc-200">
                    EQ: {eqSettings.preset}
                  </span>
                )}
              </div>
            </div>

            {/* Frosted-Glass Smart Skip / FlowMix Transition Overlay Banner */}
            {(isTransitioning || smartSkipTarget) && (
              <div
                data-testid="nowplaying-smart-skip-banner"
                role="status"
                aria-live="polite"
                className={`relative overflow-hidden rounded-2xl border px-3.5 py-2.5 backdrop-blur-xl shadow-lg transition-colors ${
                  smartSkipInstantArmed
                    ? "border-amber-400/50 bg-amber-500/15"
                    : "border-violet-400/35 bg-black/55"
                }`}
              >
                <div className="flex items-center justify-between gap-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <Sparkles
                      className={`h-4 w-4 shrink-0 animate-pulse ${
                        smartSkipInstantArmed ? "text-amber-300" : "text-violet-300"
                      }`}
                    />
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-white">
                        {smartSkipInstantArmed
                          ? "Smart Skip in progress — skip again to instant skip"
                          : smartSkipTarget
                            ? `Smart Skipping → ${smartSkipTarget.title}`
                            : autoMixStatus
                              ? `FlowMix ${autoMixStatus.progressPct}%`
                              : "Smart Skipping…"}
                      </div>
                      <div className="truncate text-[10px] text-zinc-300/85">
                        {smartSkipTarget
                          ? `${smartSkipTarget.artist}${autoMixStatus ? ` · ${autoMixStatus.progressPct}%` : ""}`
                          : autoMixLabel || "Seamless transition active"}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="nowplaying-instant-skip-btn"
                    onClick={instantSkipNow}
                    className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-semibold transition active:scale-95 ${
                      smartSkipInstantArmed
                        ? "bg-amber-400 text-black hover:bg-amber-300"
                        : "border border-white/15 bg-white/10 text-white hover:bg-white/20"
                    }`}
                  >
                    Instant Skip
                  </button>
                </div>
                <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-white/10">
                  <div
                    className={`h-full rounded-full transition-all duration-200 ${
                      smartSkipInstantArmed
                        ? "bg-gradient-to-r from-amber-400 to-orange-400"
                        : "bg-gradient-to-r from-violet-400 via-fuchsia-400 to-cyan-300"
                    }`}
                    style={{
                      width: `${Math.max(12, Math.min(100, autoMixStatus?.progressPct ?? 35))}%`,
                    }}
                  />
                </div>
              </div>
            )}

            {/* Sleek Scrubber */}
            <div className="space-y-1.5">
              <div className="relative flex h-4 items-center">
                <WaveformSeekbar
                  track={track}
                  currentTime={currentTime}
                  duration={duration || 1}
                  onSeek={seek}
                  barCount={72}
                  heightClass="h-4"
                />
                <input
                  type="range"
                  aria-label="Seek"
                  min={0}
                  max={duration || 1}
                  step={0.5}
                  value={currentTime}
                  onChange={(e) => seek(Number(e.target.value))}
                  className="sr-only"
                />
              </div>
              <div className="flex justify-between text-[11px] font-medium tabular-nums text-zinc-400">
                <span>{formatTime(currentTime)}</span>
                <span>{formatTime(duration)}</span>
              </div>
            </div>

            {/* Transport Controls */}
            <div className="flex items-center justify-center gap-3 sm:gap-4">
              <button
                type="button"
                onClick={() => {
                  if (shuffleMode === "smart") setShuffleMode("off");
                  else shuffleUpcomingOnce();
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setShuffleMode("smart");
                }}
                aria-label={shuffleMode === "smart" ? "Flow Shuffle" : "Shuffle"}
                aria-pressed={shuffleMode === "smart"}
                title={
                  shuffleMode === "smart"
                    ? "Flow Shuffle ✦ ON — Click to turn off · Right-click to re-shuffle Flow"
                    : "Click to shuffle upcoming tracks · Right-click for Flow Shuffle ✦"
                }
                className={`relative flex h-10 w-10 items-center justify-center rounded-full transition ${
                  shuffleMode === "smart"
                    ? "bg-violet-500/20 text-violet-300 ring-1 ring-violet-400/45"
                    : "text-zinc-400 hover:bg-white/10 hover:text-zinc-200"
                }`}
              >
                <Shuffle className="h-4 w-4" />
                {shuffleMode === "smart" && (
                  <span
                    aria-hidden="true"
                    data-testid="nowplaying-smart-shuffle-badge"
                    className="pointer-events-none absolute right-1 top-1 text-[10px] leading-none text-violet-300"
                  >
                    ✦
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={prevTrack}
                aria-label="Previous track"
                className="flex h-11 w-11 items-center justify-center rounded-full text-zinc-200 transition hover:bg-white/10 hover:text-white"
              >
                <SkipBack className="h-6 w-6 fill-current" />
              </button>

              <button
                type="button"
                onClick={togglePlay}
                aria-label={isPlaying ? "Pause" : "Play"}
                className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-white text-black shadow-xl shadow-white/15 transition hover:scale-105 active:scale-95"
              >
                {isPlaying ? (
                  <Pause className="h-6 w-6 fill-current" />
                ) : (
                  <Play className="ml-0.5 h-6 w-6 fill-current" />
                )}
              </button>

              <button
                type="button"
                onClick={nextTrack}
                aria-label="Next track"
                className="flex h-11 w-11 items-center justify-center rounded-full text-zinc-200 transition hover:bg-white/10 hover:text-white"
              >
                <SkipForward className="h-6 w-6 fill-current" />
              </button>

              <button
                type="button"
                onClick={cycleRepeatMode}
                aria-label={`Repeat ${repeatMode}`}
                className={`flex h-10 w-10 items-center justify-center rounded-full transition ${
                  repeatMode !== "off"
                    ? "bg-violet-500/20 text-violet-300"
                    : "text-zinc-400 hover:bg-white/10 hover:text-zinc-200"
                }`}
              >
                {repeatMode === "one" ? (
                  <Repeat1 className="h-4 w-4" />
                ) : (
                  <Repeat className="h-4 w-4" />
                )}
              </button>
            </div>

            {/* Minimal Centered Volume Row */}
            <div className="mx-auto flex max-w-[260px] items-center gap-2">
              <button
                type="button"
                onClick={handleToggleMute}
                aria-label={volume === 0 ? "Unmute" : "Mute"}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/10 hover:text-zinc-200"
              >
                {volume === 0 ? (
                  <VolumeX className="h-4 w-4" />
                ) : (
                  <Volume2 className="h-4 w-4" />
                )}
              </button>
              <input
                type="range"
                aria-label="Volume"
                min={0}
                max={1}
                step={0.02}
                value={volume}
                onChange={(e) => setVolume(Number(e.target.value))}
                className="h-1 w-full cursor-pointer appearance-none rounded-full bg-white/20 accent-violet-400"
              />
            </div>
          </div>

          {/* Mobile / Medium Bottom Quick-Tab Bar (centered default stage -> tap to open side-by-side split on medium or sheet on phone) */}
          {(!isFoldableDualPane || rightPaneCollapsed) && (
            <div
              onPointerDown={handleBottomBarPointerDown}
              onPointerUp={handleBottomBarPointerUp}
              onPointerCancel={() => {
                bottomBarSwipeRef.current = null;
              }}
              className={`landscape-phone-hide flex w-full max-w-[440px] touch-none items-center justify-center gap-1.5 border-t border-white/[0.06] pt-2.5 ${
                isFoldableDualPane ? "" : "lg:hidden"
              }`}
            >
              {TABS.map(({ id, shortLabel, mobileAria, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  aria-label={mobileAria}
                  onClick={() => handleMobileTabTap(id)}
                  className={`inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-full border px-3 text-[11px] font-semibold transition-all duration-150 active:scale-95 ${
                    mobileSheetOpen && tab === id
                      ? "border-violet-400/45 bg-violet-500/20 text-violet-100"
                      : "border-white/[0.08] bg-white/[0.05] text-zinc-300 hover:bg-white/[0.1] hover:text-white"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{shortLabel}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Mobile Sheet Backdrop Scrim (phones only, never on foldable side-by-side split) */}
        {!isFoldableDualPane && (
          <div
            aria-hidden="true"
            onClick={() => setMobileSheetOpen(false)}
            className={`fixed inset-0 z-30 bg-black/60 backdrop-blur-sm transition-opacity duration-300 ease-out lg:hidden ${
              mobileSheetOpen ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0"
            }`}
          />
        )}

        {/* Right: Borderless Floating Lyrics / Up Next / Related (Desktop Split + Foldable Hinge Split + Mobile Sheet) */}
        {!rightPaneCollapsed && (
          <div
            data-testid="now-playing-right-pane"
            style={
              !isFoldableDualPane && mobileSheetOpen && sheetDragY !== 0
                ? { transform: `translate3d(0, ${sheetDragY}px, 0)` }
                : undefined
            }
            className={
              isFoldableDualPane
                ? "flex min-h-0 min-w-0 flex-col overflow-hidden bg-transparent px-2 pb-4 pt-1"
                : `landscape-phone-sheet fixed inset-x-0 bottom-0 top-[max(1.25rem,env(safe-area-inset-top))] z-40 flex min-h-0 min-w-0 flex-col overflow-hidden rounded-t-3xl border-t border-white/10 bg-[#0b0c14]/96 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-2.5 shadow-2xl shadow-black/80 backdrop-blur-2xl will-change-transform lg:static lg:inset-auto lg:z-auto lg:col-span-5 lg:translate-y-0 lg:!transform-none lg:rounded-none lg:border-0 lg:bg-transparent lg:p-0 lg:shadow-none lg:backdrop-blur-none lg:pointer-events-auto lg:transition-none ${
                    sheetDragging
                      ? "transition-none"
                      : "transition-transform duration-[380ms] ease-[cubic-bezier(0.22,1,0.36,1)]"
                  } ${
                    mobileSheetOpen
                      ? `${sheetDragY === 0 ? "landscape-phone-sheet-open" : ""} pointer-events-auto translate-y-0`
                      : "landscape-phone-sheet-closed max-lg:pointer-events-none max-lg:translate-y-[105%]"
                  }`
            }
          >
            {/* Mobile Sheet Swipeable Handle + Mini-Player Header (phones only) */}
            {!isFoldableDualPane && (
            <div
              onPointerDown={handleSheetPointerDown}
              onPointerMove={handleSheetPointerMove}
              onPointerUp={handleSheetPointerEnd}
              onPointerCancel={handleSheetPointerEnd}
              className="landscape-phone-sheet-header mb-3 shrink-0 touch-none select-none lg:hidden"
            >
              <button
                type="button"
                onClick={() => setMobileSheetOpen(false)}
                aria-label="Collapse panel"
                className="mx-auto mb-2.5 flex h-5 w-20 cursor-grab items-center justify-center active:cursor-grabbing"
              >
                <span className="h-1.5 w-11 rounded-full bg-white/30" />
              </button>
              <div className="flex items-center justify-between gap-2.5 border-b border-white/[0.08] pb-2.5">
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  {track.coverArtUrl && (
                    <img
                      src={track.coverArtUrl}
                      alt={track.title}
                      draggable={false}
                      className="h-9 w-9 shrink-0 rounded-lg object-cover"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-semibold text-white">{track.title}</div>
                    <div className="truncate text-[11px] text-zinc-400">{track.artist}</div>
                  </div>
                </div>
                <button
                  type="button"
                  data-no-drag="true"
                  onClick={togglePlay}
                  aria-label={isPlaying ? "Pause playback" : "Resume playback"}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white text-black"
                >
                  {isPlaying ? (
                    <Pause className="h-3.5 w-3.5 fill-current" />
                  ) : (
                    <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
                  )}
                </button>
                <button
                  type="button"
                  data-no-drag="true"
                  onClick={() => setMobileSheetOpen(false)}
                  aria-label="Close panel"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/[0.06] text-zinc-300"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            )}

            {/* Slim Underline / Glass Tab Bar */}
            <div className="mb-1 flex items-center gap-1 border-b border-white/[0.07] pb-2">
              {TABS.map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setTab(id)}
                  className={`flex h-8 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-semibold transition focus:outline-none focus-visible:ring-1 focus-visible:ring-violet-400/50 ${
                    tab === id
                      ? "bg-white/[0.1] text-white"
                      : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{label}</span>
                </button>
              ))}
            </div>

            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {tab === "lyrics" && (
                <KaraokeStage compact immersive onOpenEqualizer={() => setEqModalOpen(true)} />
              )}

              {tab === "up_next" && (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <UpNextQueueList
                    queue={queue}
                    activeIndex={activeCoverIndex}
                    activeTrackId={track.id}
                    isPlaying={isPlaying}
                    onPlayIndex={(item, idx) => {
                      if (isRemoteActive && activeRemoteDevice) {
                        const targetId = activeRemoteDevice.deviceId ?? activeRemoteDevice.id;
                        if (targetId) {
                          sendRemoteCommand({
                            targetDeviceId: targetId,
                            command: "play_track",
                            trackId: item.id,
                          });
                          return;
                        }
                      }
                      playTrack(item, queue, idx);
                    }}
                    onReorder={reorderQueue}
                    onRemove={removeFromQueue}
                    onOpenContextMenu={(pos, item, idx) =>
                      setCtxMenu({
                        x: pos.x,
                        y: pos.y,
                        tracks: [item],
                        contextList: queue,
                        queueIndex: idx,
                        fromQueue: true,
                        onNavigate: () => setOpen(false),
                      })
                    }
                  />
                </div>
              )}

              {tab === "related" && (
                <RelatedTracksList
                  tracks={relatedTracks.filter(
                    (r, i, arr) =>
                      r.id !== track?.id && arr.findIndex((x) => x.id === r.id) === i
                  )}
                  onPlayTrack={(item) =>
                    playTrack(item, [item, ...relatedTracks.filter((r) => r.id !== item.id)])
                  }
                  onPlayNext={playNext}
                  onAddToQueue={addToQueue}
                  onOpenContextMenu={(pos, item) =>
                    setCtxMenu({
                      x: pos.x,
                      y: pos.y,
                      tracks: [item],
                      contextList: relatedTracks,
                      onNavigate: () => setOpen(false),
                    })
                  }
                />
              )}
            </div>
          </div>
        )}
      </div>

      {/* Landscape-phone floating Queue button in the bottom-right corner */}
      {!mobileSheetOpen && (
        <button
          type="button"
          onClick={() => handleMobileTabTap("up_next")}
          aria-label="Open queue drawer"
          className="landscape-phone-queue-btn fixed bottom-[max(0.875rem,env(safe-area-inset-bottom))] right-[max(1rem,env(safe-area-inset-right))] z-30 hidden h-9 items-center gap-1.5 rounded-full border border-white/[0.12] bg-[#12131e]/85 px-3.5 text-xs font-semibold text-zinc-100 shadow-xl shadow-black/70 backdrop-blur-xl transition hover:border-violet-400/45 hover:bg-violet-500/20 hover:text-white active:scale-95"
        >
          <ListMusic className="h-3.5 w-3.5 text-violet-300" />
          <span>Queue</span>
        </button>
      )}

      <ContextMenu state={ctxMenu} onClose={() => setCtxMenu(null)} />
      <ConnectJamPopover open={castOpen} onClose={() => setCastOpen(false)} placement="top-center" />
    </div>
  );
}
