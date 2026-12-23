import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Languages, Mic2, PictureInPicture2, RotateCcw, Sliders, Sparkles, Upload } from "lucide-react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { audioEngine, type DspTelemetrySnapshot } from "../lib/audioEngine";
import {
  cycleLyricsSourceForTrack,
  LYRICS_OFFSETS_STORAGE_KEY,
  LYRICS_SOURCE_LABELS,
  loadLyricOffsetSec,
  saveLyricOffsetSec,
  type LyricsSourceId,
} from "../lib/lyricsPlusClient";
import {
  hasNonLatinScript,
  parseLyricsAuto,
  romanizeLyricText,
  type ParsedLyricLine,
  type ParsedLyricWord,
} from "../lib/lyricsParser";
import {
  requestLyricsLocalization,
  type LocalizedLyricsPayload,
} from "../lib/localizationStore";
import {
  getDesktopShellState,
  getNativeBridge,
  subscribeDesktopShellState,
  type FloatingLyricFrame,
} from "../lib/nativeBridge";
import { saveCachedLyrics } from "../lib/offlineCache";
import { companionAuthHeaders, getActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { LyricLine, LyricsOverlayMode, Track, VocalPreset } from "../types/music";

export { LYRICS_OFFSETS_STORAGE_KEY, loadLyricOffsetSec, saveLyricOffsetSec };

export interface ParsedLyricsResult {
  mode: "synced" | "unsynced" | "empty";
  lines: LyricLine[];
  plainLines: string[];
}

export interface LyricTimingSnapshot {
  adjustedTimeSec: number;
  activeIndex: number;
  lineProgress: number; // 0..1 intra-line sweep
  interlude: { active: boolean; progress: number; countdownSec: number };
}

/** Parse `[mm:ss.xx]` LRC, Enhanced LRC (`<mm:ss.xx>`), or TTML timestamps. */
export function parseLrcText(raw: string): LyricLine[] {
  return parseLyricsAuto(raw);
}

/** Resolve active lyrics from store `activeLyrics`, track `syncedLyrics`, or `plainLyrics` (LRC or plain). */
export function resolveTrackLyrics(
  activeLyrics: LyricLine[],
  track: Track | null
): ParsedLyricsResult {
  if (activeLyrics.length > 0) {
    const maybeLrc =
      activeLyrics.length === 1 && /\[\d{1,3}:\d{2}/.test(activeLyrics[0].text)
        ? parseLrcText(activeLyrics[0].text)
        : [];
    if (maybeLrc.length > 0) {
      return { mode: "synced", lines: maybeLrc, plainLines: [] };
    }
    return { mode: "synced", lines: activeLyrics, plainLines: [] };
  }
  if (track?.syncedLyrics && track.syncedLyrics.length > 0) {
    return { mode: "synced", lines: track.syncedLyrics, plainLines: [] };
  }
  if (track?.plainLyrics?.trim()) {
    const parsedLrc = parseLrcText(track.plainLyrics);
    if (parsedLrc.length > 0) {
      return { mode: "synced", lines: parsedLrc, plainLines: [] };
    }
    const plainLines = track.plainLyrics
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (plainLines.length > 0) {
      return { mode: "unsynced", lines: [], plainLines };
    }
  }
  return { mode: "empty", lines: [], plainLines: [] };
}

export function computeLyricTiming(
  lines: LyricLine[],
  currentTimeSec: number,
  durationSec: number,
  offsetSec: number
): LyricTimingSnapshot {
  const safeTime = Number.isFinite(currentTimeSec) ? currentTimeSec : 0;
  const safeOffset = Number.isFinite(offsetSec) ? offsetSec : 0;
  const adjustedTimeSec = Math.max(0, safeTime + safeOffset);

  if (lines.length === 0) {
    return {
      adjustedTimeSec,
      activeIndex: -1,
      lineProgress: 0,
      interlude: { active: false, progress: 0, countdownSec: 0 },
    };
  }

  let activeIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    if (adjustedTimeSec >= lines[i].timeSec) {
      activeIndex = i;
    } else {
      break;
    }
  }

  if (activeIndex === -1) {
    const firstTime = lines[0].timeSec;
    const active = firstTime > 2.0 && adjustedTimeSec < firstTime;
    const progress =
      firstTime > 0 ? Math.min(1, Math.max(0, adjustedTimeSec / firstTime)) : 0;
    return {
      adjustedTimeSec,
      activeIndex: -1,
      lineProgress: 0,
      interlude: {
        active,
        progress,
        countdownSec: Math.max(0, firstTime - adjustedTimeSec),
      },
    };
  }

  const currentLine = lines[activeIndex];
  const nextLine = lines[activeIndex + 1];
  const lineEnd = nextLine
    ? nextLine.timeSec
    : Math.max(currentLine.timeSec + 4, durationSec || currentLine.timeSec + 6);
  const span = Math.max(0.5, lineEnd - currentLine.timeSec);
  const elapsed = Math.max(0, adjustedTimeSec - currentLine.timeSec);
  const lineProgress = Math.min(1, elapsed / span);

  const isMarker = currentLine.text === "♪" || currentLine.text === "...";
  const inGapTail =
    Boolean(nextLine) && span > 6.5 && elapsed > 4.2 && lineEnd - adjustedTimeSec > 0.6;
  const interludeActive = Boolean(isMarker || inGapTail);
  const gapStart = isMarker ? currentLine.timeSec : currentLine.timeSec + 4.2;
  const gapDuration = Math.max(0.5, lineEnd - gapStart);
  const interludeProgress = interludeActive
    ? Math.min(1, Math.max(0, (adjustedTimeSec - gapStart) / gapDuration))
    : 0;

  return {
    adjustedTimeSec,
    activeIndex,
    lineProgress,
    interlude: {
      active: interludeActive,
      progress: interludeProgress,
      countdownSec: Math.max(0, lineEnd - adjustedTimeSec),
    },
  };
}

let rootFloatingLyricControllerMounted = false;

export function setRootFloatingLyricControllerMounted(mounted: boolean): void {
  rootFloatingLyricControllerMounted = mounted;
}

export function buildFloatingLyricFrame(params: {
  lyricsResult: ParsedLyricsResult;
  timing: LyricTimingSnapshot;
  track: Track | null;
  isPlaying: boolean;
  showRomanization: boolean;
  showTranslation: boolean;
  remoteLocalization?: LocalizedLyricsPayload | null;
}): FloatingLyricFrame {
  const {
    lyricsResult,
    timing,
    track,
    isPlaying,
    showRomanization,
    showTranslation,
    remoteLocalization,
  } = params;

  const activeLine =
    lyricsResult.mode === "synced" && timing.activeIndex >= 0
      ? (lyricsResult.lines[timing.activeIndex] as ParsedLyricLine | undefined)
      : undefined;

  if (!activeLine) {
    return {
      trackTitle: track?.title,
      trackArtist: track?.artist,
      lineText: track ? `${track.title} — ${track.artist}` : "♪",
      isPlaying,
    };
  }

  const romajiText = showRomanization
    ? activeLine.romanization ??
      remoteLocalization?.romanizedLines[timing.activeIndex] ??
      romanizeLyricText(activeLine.text) ??
      undefined
    : undefined;
  const translationText = showTranslation
    ? activeLine.translation ??
      remoteLocalization?.translatedLines[timing.activeIndex] ??
      undefined
    : undefined;

  let activeWordIndex: number | undefined;
  const wordsPayload = activeLine.words?.map((word, wIdx) => {
    const nextWord = activeLine.words?.[wIdx + 1];
    const fallbackLineEnd =
      activeLine.endSec ??
      lyricsResult.lines[timing.activeIndex + 1]?.timeSec ??
      activeLine.timeSec + 4;
    const wStart = word.startTimeSec ?? word.timeSec;
    const wEnd = word.endSec ?? nextWord?.startTimeSec ?? nextWord?.timeSec ?? fallbackLineEnd;
    const span = Math.max(0.08, wEnd - wStart);
    const progress = Math.min(1, Math.max(0, (timing.adjustedTimeSec - wStart) / span));
    if (timing.adjustedTimeSec >= wStart) {
      activeWordIndex = wIdx;
    }
    return {
      text: word.text,
      progress,
      isBackground: word.isBackground,
    };
  });

  return {
    trackTitle: track?.title,
    trackArtist: track?.artist,
    lineText: activeLine.text,
    romajiText:
      romajiText && romajiText.trim().toLowerCase() !== activeLine.text.trim().toLowerCase()
        ? romajiText
        : undefined,
    translationText:
      translationText &&
      translationText.trim().toLowerCase() !== activeLine.text.trim().toLowerCase()
        ? translationText
        : undefined,
    activeWordIndex,
    words: wordsPayload,
    singer: activeLine.singer,
    isPlaying,
  };
}

function readActiveDeckTime(fallbackSec: number): number {
  const maybeGetCurrentTime = (audioEngine as unknown as { getCurrentTime?: () => number })
    .getCurrentTime;
  if (typeof maybeGetCurrentTime === "function") {
    try {
      const live = maybeGetCurrentTime.call(audioEngine);
      if (typeof live === "number" && Number.isFinite(live) && live >= 0) {
        return live;
      }
    } catch {
      // fall through to store time
    }
  }
  return Number.isFinite(fallbackSec) ? fallbackSec : 0;
}

const PRESET_CHIPS: { id: VocalPreset; label: string }[] = [
  { id: "original", label: "Original" },
  { id: "lead_reduced", label: "Lead Reduced" },
  { id: "instrumental", label: "Instrumental" },
];

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export interface KaraokeStageProps {
  compact?: boolean;
  immersive?: boolean;
  onOpenEqualizer?: () => void;
}

export function KaraokeStage({
  compact = false,
  immersive = false,
  onOpenEqualizer,
}: KaraokeStageProps) {
  const [controlsOpen, setControlsOpen] = useState(false);
  const track = useEmifyStore((s) => s.currentTrack);
  const activeLyrics = useEmifyStore((s) => s.activeLyrics);
  const activeLyricsSource = useEmifyStore((s) => s.activeLyricsSource);
  const currentTime = useEmifyStore((s) => s.currentTime);
  const duration = useEmifyStore((s) => s.duration);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const activeDeck = useEmifyStore((s) => s.activeDeck);
  const isTransitioning = useEmifyStore((s) => s.isTransitioning);
  const playbackSpeed = useEmifyStore((s) => s.eqSettings.playbackSpeed);
  const [switchingSource, setSwitchingSource] = useState(false);
  const karaokeEnabled = useEmifyStore((s) => s.karaokeEnabled);
  const vocalAttenuation = useEmifyStore((s) => s.vocalAttenuation);
  const vocalPreset = useEmifyStore((s) => s.vocalPreset);
  const rawLyricsOffsetSec = useEmifyStore((s) => s.lyricsOffsetSec);
  const lyricsOffsetSec = Number.isFinite(rawLyricsOffsetSec) ? rawLyricsOffsetSec : 0;
  const autoMixDurationSec = useEmifyStore((s) => s.autoMixDurationSec);

  const seek = useEmifyStore((s) => s.seek);
  const setKaraokeEnabled = useEmifyStore((s) => s.setKaraokeEnabled);
  const setVocalAttenuation = useEmifyStore((s) => s.setVocalAttenuation);
  const setVocalPreset = useEmifyStore((s) => s.setVocalPreset);
  const setLyricsOffsetSec = useEmifyStore((s) => s.setLyricsOffsetSec);
  const lyricsOverlayMode = useEmifyStore((s) => s.lyricsOverlayMode);
  const setLyricsOverlayMode = useEmifyStore((s) => s.setLyricsOverlayMode);
  const localizationTargetLang = useEmifyStore((s) => s.localizationTargetLang);
  const localizationProvider = useEmifyStore((s) => s.localizationProvider);
  const localizationCustomEndpoint = useEmifyStore((s) => s.localizationCustomEndpoint);
  const localizationCustomApiKey = useEmifyStore((s) => s.localizationCustomApiKey);
  const companionUrl = useEmifyStore((s) => s.serverConfig.companionUrl ?? "");

  const [manualScrollPaused, setManualScrollPaused] = useState(false);
  const showRomanization = lyricsOverlayMode === "romanized" || lyricsOverlayMode === "both";
  const showTranslation = lyricsOverlayMode === "translated" || lyricsOverlayMode === "both";
  const [remoteLocalization, setRemoteLocalization] = useState<LocalizedLyricsPayload | null>(null);
  const [localizingLyrics, setLocalizingLyrics] = useState(false);
  const floatingLyricOpen = useSyncExternalStore(
    subscribeDesktopShellState,
    () => getDesktopShellState().floatingLyricOpen,
    () => false
  );
  const lastFloatingFrameSentRef = useRef(0);
  const nativeBridge = useMemo(() => getNativeBridge(), []);
  const canUseFloatingLyrics = !IS_GAMIFY_LITE && nativeBridge.isDesktop;
  const lrcFileInputRef = useRef<HTMLInputElement | null>(null);
  const [dspSnapshot, setDspSnapshot] = useState<DspTelemetrySnapshot>(() =>
    audioEngine.getDspSnapshot()
  );
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  const [beatState, setBeatState] = useState<{ phase: number; index: number }>({
    phase: 0,
    index: 0,
  });

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<(HTMLElement | null)[]>([]);
  const programmaticScrollUntilRef = useRef(0);
  const lastScrolledLineRef = useRef<number>(-1);
  const [activeDeckTime, setActiveDeckTime] = useState<number>(() =>
    readActiveDeckTime(currentTime)
  );
  const baseTimeRef = useRef<{ timeSec: number; perfMs: number }>({
    timeSec: readActiveDeckTime(currentTime),
    perfMs: nowMs(),
  });

  // Resync clock immediately on store currentTime, track change, deck crossfade, or play-state flip
  useEffect(() => {
    const synced = readActiveDeckTime(currentTime);
    baseTimeRef.current = {
      timeSec: synced,
      perfMs: nowMs(),
    };
    setActiveDeckTime(synced);
  }, [currentTime, track?.id, activeDeck, isTransitioning, isPlaying]);

  // Direct subscription to DualDeckAudioEngine so active-deck swaps never freeze lyric clock
  useEffect(() => {
    return audioEngine.subscribe((snap) => {
      if (typeof snap.currentTime === "number" && Number.isFinite(snap.currentTime)) {
        baseTimeRef.current = {
          timeSec: snap.currentTime,
          perfMs: nowMs(),
        };
        setActiveDeckTime(snap.currentTime);
      }
    });
  }, []);

  // Listen for prefers-reduced-motion changes
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
    setPrefersReducedMotion(mql.matches);
    const handler = (e: MediaQueryListEvent) => setPrefersReducedMotion(e.matches);
    mql.addEventListener?.("change", handler);
    return () => mql.removeEventListener?.("change", handler);
  }, []);

  // Load saved per-track lyric offset when track changes
  useEffect(() => {
    setManualScrollPaused(false);
    programmaticScrollUntilRef.current = 0;
    lastScrolledLineRef.current = -1;
    const saved = loadLyricOffsetSec(track?.id);
    setLyricsOffsetSec(saved);
  }, [track?.id, setLyricsOffsetSec]);

  // Bridge Karaoke & AutoMix duration store state to DualDeckAudioEngine
  useEffect(() => {
    audioEngine.setKaraokeSettings({
      enabled: karaokeEnabled,
      attenuation: vocalAttenuation,
      preset: vocalPreset,
    });
  }, [karaokeEnabled, vocalAttenuation, vocalPreset]);

  useEffect(() => {
    audioEngine.setAutoMixDurationSec(autoMixDurationSec);
  }, [autoMixDurationSec]);

  // Subscribe to DSP telemetry updates
  useEffect(() => {
    setDspSnapshot(audioEngine.getDspSnapshot());
    return audioEngine.subscribeDsp(setDspSnapshot);
  }, []);

  // Static BPM beat update when paused or reduced-motion is active
  useEffect(() => {
    const bpm = track?.bpm;
    if (!bpm || bpm <= 0) {
      setBeatState({ phase: 0, index: 0 });
      return;
    }
    if (isPlaying && !prefersReducedMotion) {
      return;
    }
    const beatsPerSec = bpm / 60;
    const safeTime = Number.isFinite(currentTime) ? currentTime : 0;
    const totalBeats = Math.max(0, safeTime * beatsPerSec);
    setBeatState({
      phase: totalBeats % 1,
      index: Math.floor(totalBeats) % 4,
    });
  }, [track?.bpm, isPlaying, prefersReducedMotion, currentTime]);

  // Smooth rAF BPM beat-pulse clock (does not tear down on currentTime ticks)
  useEffect(() => {
    const bpm = track?.bpm;
    if (!bpm || bpm <= 0 || !isPlaying || prefersReducedMotion) {
      return;
    }
    const beatsPerSec = bpm / 60;
    let rafId = 0;
    const tick = (now: number) => {
      const dtSec = Math.max(0, (now - baseTimeRef.current.perfMs) / 1000) * (playbackSpeed || 1);
      const totalBeats = Math.max(0, (baseTimeRef.current.timeSec + dtSec) * beatsPerSec);
      setBeatState({
        phase: totalBeats % 1,
        index: Math.floor(totalBeats) % 4,
      });
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [track?.bpm, isPlaying, playbackSpeed, prefersReducedMotion]);

  const lyricsResult = useMemo(
    () => resolveTrackLyrics(activeLyrics, track),
    [activeLyrics, track]
  );

  useEffect(() => {
    const rawLines =
      lyricsResult.mode === "synced"
        ? lyricsResult.lines.map((l) => l.text)
        : lyricsResult.mode === "unsynced"
          ? lyricsResult.plainLines
          : [];
    if (!track?.id || rawLines.length === 0 || lyricsOverlayMode === "off" || !companionUrl) {
      setRemoteLocalization(null);
      setLocalizingLyrics(false);
      return;
    }
    const anyNonLatin = rawLines.some((line) => hasNonLatinScript(line));
    // Skip remote call when only romanization is requested for purely Latin lyrics
    if (lyricsOverlayMode === "romanized" && !anyNonLatin) {
      setRemoteLocalization(null);
      return;
    }
    let cancelled = false;
    setLocalizingLyrics(true);
    void requestLyricsLocalization(track.id, rawLines, {
      companionUrl,
      targetLang: localizationTargetLang,
      provider: localizationProvider,
      customEndpoint: localizationCustomEndpoint,
      customApiKey: localizationCustomApiKey,
      authHeaders: companionAuthHeaders(useEmifyStore.getState().serverConfig),
    }).then((payload) => {
      if (cancelled) return;
      setRemoteLocalization(payload);
      setLocalizingLyrics(false);
    });
    return () => {
      cancelled = true;
    };
  }, [
    track?.id,
    lyricsResult,
    lyricsOverlayMode,
    companionUrl,
    localizationTargetLang,
    localizationProvider,
    localizationCustomEndpoint,
    localizationCustomApiKey,
  ]);

  const hasWordSync = useMemo(
    () => lyricsResult.lines.some((l) => Boolean(l.words?.length)),
    [lyricsResult.lines]
  );

  const hasMultipleSingers = useMemo(() => {
    if (IS_GAMIFY_LITE) return false;
    const distinctSingers = new Set<string>();
    for (const rawLine of lyricsResult.lines) {
      const s = (rawLine as ParsedLyricLine).singer;
      if (!s) continue;
      if (s === "v2" || s === "duet") return true;
      distinctSingers.add(s);
      if (distinctSingers.size >= 2) return true;
    }
    return false;
  }, [lyricsResult.lines]);

  // Smooth 60fps time interpolation ONLY when real word-by-word lyrics are active
  const [smoothTimeSec, setSmoothTimeSec] = useState(activeDeckTime);
  useEffect(() => {
    setSmoothTimeSec(activeDeckTime);
  }, [activeDeckTime]);

  useEffect(() => {
    if (!hasWordSync || !isPlaying || prefersReducedMotion) return;
    let rafId = 0;
    const tick = (now: number) => {
      const dtSec = Math.max(0, (now - baseTimeRef.current.perfMs) / 1000) * (playbackSpeed || 1);
      setSmoothTimeSec(baseTimeRef.current.timeSec + dtSec);
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [hasWordSync, isPlaying, playbackSpeed, prefersReducedMotion, activeDeck]);

  const effectiveTimeSec =
    hasWordSync && isPlaying && !prefersReducedMotion ? smoothTimeSec : activeDeckTime;

  const timing = useMemo(
    () => computeLyricTiming(lyricsResult.lines, effectiveTimeSec, duration, lyricsOffsetSec),
    [lyricsResult.lines, effectiveTimeSec, duration, lyricsOffsetSec]
  );

  const scrollActiveLine = useCallback(
    (index: number) => {
      if (index < 0) return;
      const el = lineRefs.current[index];
      if (!el) return;
      const behavior: ScrollBehavior = prefersReducedMotion ? "auto" : "smooth";
      const container = scrollContainerRef.current;
      programmaticScrollUntilRef.current = nowMs() + (prefersReducedMotion ? 150 : 700);
      if (container && typeof container.scrollTo === "function") {
        const containerRect = container.getBoundingClientRect();
        const elRect = el.getBoundingClientRect();
        const rawTop =
          container.scrollTop +
          (elRect.top - containerRect.top) -
          (container.clientHeight - elRect.height) / 2;
        const top = Number.isFinite(rawTop) ? Math.max(0, rawTop) : 0;
        container.scrollTo({ top, behavior });
      } else {
        el.scrollIntoView?.({
          block: "center",
          behavior,
        });
      }
    },
    [prefersReducedMotion]
  );

  useEffect(() => {
    if (lyricsResult.mode !== "synced" || manualScrollPaused || timing.activeIndex < 0) {
      return;
    }
    if (lastScrolledLineRef.current !== timing.activeIndex) {
      lastScrolledLineRef.current = timing.activeIndex;
      scrollActiveLine(timing.activeIndex);
    }
  }, [lyricsResult.mode, manualScrollPaused, timing.activeIndex, scrollActiveLine]);

  const handleToggleKaraoke = () => {
    if (!karaokeEnabled) {
      setKaraokeEnabled(true);
      if (vocalAttenuation <= 0.05) {
        setVocalPreset("lead_reduced");
      }
    } else {
      setKaraokeEnabled(false);
    }
  };

  const handlePresetClick = (preset: VocalPreset) => {
    setVocalPreset(preset);
  };

  const handleSliderChange = (pct: number) => {
    const normalized = Math.max(0, Math.min(1, pct / 100));
    setVocalAttenuation(normalized);
    setKaraokeEnabled(normalized > 0.05);
  };

  const nudgeOffset = (deltaSec: number) => {
    const next = saveLyricOffsetSec(track?.id, lyricsOffsetSec + deltaSec);
    setLyricsOffsetSec(next);
  };

  const resetOffset = () => {
    const next = saveLyricOffsetSec(track?.id, 0);
    setLyricsOffsetSec(next);
  };

  const handleCycleLyricsSource = useCallback(async () => {
    if (!track || switchingSource) return;
    setSwitchingSource(true);
    try {
      const client = getActiveSubsonicClient();
      const result = await cycleLyricsSourceForTrack(
        track,
        (activeLyricsSource as LyricsSourceId | null) ?? null,
        client ? (id) => client.getLyrics(id) : undefined
      );
      if (useEmifyStore.getState().currentTrack?.id !== track.id) return;
      if (result && result.lines.length > 0) {
        useEmifyStore.setState({
          activeLyrics: result.lines,
          activeLyricsSource: result.source,
        });
        notify(`Switched lyrics source to ${LYRICS_SOURCE_LABELS[result.source]}`, {
          tone: "success",
        });
      } else {
        notify("No alternate lyrics source available for this track");
      }
    } finally {
      setSwitchingSource(false);
    }
  }, [track, activeLyricsSource, switchingSource]);

  const handleSeekLine = (lineTimeSec: number) => {
    setManualScrollPaused(false);
    seek(Math.max(0, lineTimeSec - lyricsOffsetSec));
  };

  const handleToggleFloatingLyrics = useCallback(async () => {
    if (!canUseFloatingLyrics || !nativeBridge.setFloatingLyricOpen) return;
    const nextOpen = !floatingLyricOpen;
    await nativeBridge.setFloatingLyricOpen(nextOpen, {
      clickThrough: getDesktopShellState().floatingLyricClickThrough,
    });
  }, [canUseFloatingLyrics, nativeBridge, floatingLyricOpen]);

  // Fallback frame streamer when KaraokeStage is mounted standalone (e.g. in unit tests);
  // when App.tsx root controller is mounted, App.tsx streams frames even after NowPlaying closes.
  useEffect(() => {
    if (
      rootFloatingLyricControllerMounted ||
      !canUseFloatingLyrics ||
      !floatingLyricOpen ||
      !nativeBridge.pushFloatingLyricFrame
    ) {
      return;
    }
    const now = nowMs();
    if (now - lastFloatingFrameSentRef.current < 50) return;
    lastFloatingFrameSentRef.current = now;

    void nativeBridge.pushFloatingLyricFrame(
      buildFloatingLyricFrame({
        lyricsResult,
        timing,
        track,
        isPlaying,
        showRomanization,
        showTranslation,
        remoteLocalization,
      })
    );
  }, [
    canUseFloatingLyrics,
    floatingLyricOpen,
    nativeBridge,
    lyricsResult,
    timing,
    track,
    isPlaying,
    showRomanization,
    showTranslation,
    remoteLocalization,
  ]);

  const handleResync = () => {
    setManualScrollPaused(false);
    if (timing.activeIndex >= 0) {
      lastScrolledLineRef.current = timing.activeIndex;
      scrollActiveLine(timing.activeIndex);
    }
  };

  const attenuationPct = Number.isFinite(vocalAttenuation) ? Math.round(vocalAttenuation * 100) : 0;

  const showControls = !immersive || controlsOpen;

  return (
    <div className="flex flex-1 flex-col min-h-0 overflow-hidden">
      {/* Row 1: Karaoke Mode Toggle + BPM Beat-Pulse Cue */}
      <div
        className={`flex flex-wrap items-center justify-between gap-2 ${
          immersive
            ? "px-1 pb-2 pt-1"
            : "border-b border-white/[0.07] px-3 py-2.5 sm:px-5"
        }`}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {immersive ? (
            <button
              type="button"
              aria-expanded={controlsOpen}
              onClick={() => setControlsOpen((v) => !v)}
              className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[11px] font-medium transition ${
                controlsOpen || karaokeEnabled || lyricsOffsetSec !== 0
                  ? "border-violet-400/45 bg-violet-500/20 text-violet-100"
                  : "border-white/[0.08] bg-white/[0.04] text-zinc-300 hover:bg-white/[0.09] hover:text-white"
              }`}
            >
              <Mic2 className="h-3 w-3 text-violet-300" />
              <span>Karaoke &amp; Sync</span>
              {karaokeEnabled && (
                <span className="rounded bg-violet-400/25 px-1 text-[10px] tabular-nums text-violet-200">
                  {attenuationPct}%
                </span>
              )}
              {lyricsOffsetSec !== 0 && (
                <span className="font-mono text-[10px] tabular-nums text-violet-200">
                  {lyricsOffsetSec >= 0 ? "+" : ""}
                  {lyricsOffsetSec.toFixed(1)}s
                </span>
              )}
            </button>
          ) : (
            <>
              <button
                type="button"
                aria-pressed={karaokeEnabled}
                onClick={handleToggleKaraoke}
                className={`inline-flex min-h-[44px] min-w-[44px] items-center gap-2 rounded-full px-4 py-2 text-xs font-semibold transition ${
                  karaokeEnabled
                    ? "bg-violet-500/25 text-violet-100 ring-1 ring-violet-400/50 shadow-sm shadow-violet-500/20"
                    : "bg-white/[0.07] text-zinc-200 hover:bg-white/[0.12]"
                }`}
              >
                <Mic2 className="h-4 w-4 text-violet-300" />
                <span>Karaoke Mode</span>
              </button>

              {onOpenEqualizer && (
                <button
                  type="button"
                  onClick={onOpenEqualizer}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center gap-1.5 rounded-full bg-white/[0.06] px-3 py-2 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.12] hover:text-white"
                  aria-label="Audio DSP settings"
                >
                  <Sliders className="h-3.5 w-3.5 text-violet-300" />
                  <span className="hidden sm:inline">DSP</span>
                </button>
              )}
            </>
          )}
          {activeLyrics.length > 0 && activeLyricsSource && (
            <button
              type="button"
              data-testid="lyrics-source-switcher"
              disabled={switchingSource}
              onClick={() => void handleCycleLyricsSource()}
              aria-label={`Switch lyrics source (current: ${LYRICS_SOURCE_LABELS[activeLyricsSource as LyricsSourceId] ?? activeLyricsSource})`}
              title="Click to cycle lyrics source (LyricsPlus · LRCLIB · Navidrome · Embedded)"
              className={`inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-semibold transition hover:brightness-110 active:scale-95 disabled:opacity-60 ${
                activeLyricsSource === "lyricsplus"
                  ? "bg-gradient-to-r from-amber-400/20 to-violet-500/25 text-amber-100 ring-1 ring-amber-300/35"
                  : activeLyricsSource === "lrclib"
                    ? "bg-violet-500/20 text-violet-200 ring-1 ring-violet-400/35"
                    : "bg-white/[0.08] text-zinc-300 hover:bg-white/[0.14]"
              }`}
            >
              <span>
                {switchingSource
                  ? "Switching…"
                  : activeLyricsSource === "lyricsplus"
                    ? "Lyrics: LyricsPlus"
                    : activeLyricsSource === "lrclib"
                      ? "Lyrics: LRCLIB"
                      : activeLyricsSource === "navidrome"
                        ? "Lyrics: Navidrome"
                        : "Lyrics: Embedded"}
                {!switchingSource && hasWordSync ? " · Word Sync" : ""}
              </span>
            </button>
          )}
          {immersive && lyricsResult.mode === "synced" && (
            <div
              className="inline-flex items-center gap-0.5 rounded-full border border-white/[0.08] bg-white/[0.04] p-0.5 font-mono text-[10px]"
              role="group"
              aria-label="Lyrics timing nudge"
            >
              <button
                type="button"
                onClick={() => nudgeOffset(-0.5)}
                aria-label="Delay lyrics -0.5s"
                className="rounded-full px-1.5 py-0.5 text-zinc-300 transition hover:bg-white/10 hover:text-white"
              >
                -0.5s
              </button>
              <button
                type="button"
                onClick={resetOffset}
                aria-label="Reset lyrics offset 0.0s"
                title="Reset lyric timing offset to 0.0s"
                className={`rounded-full px-1.5 py-0.5 tabular-nums transition ${
                  lyricsOffsetSec !== 0
                    ? "bg-violet-500/25 text-violet-200 hover:bg-violet-500/35"
                    : "text-zinc-400 hover:bg-white/10 hover:text-white"
                }`}
              >
                {lyricsOffsetSec >= 0 ? "+" : ""}
                {lyricsOffsetSec.toFixed(1)}s
              </button>
              <button
                type="button"
                onClick={() => nudgeOffset(0.5)}
                aria-label="Advance lyrics +0.5s"
                className="rounded-full px-1.5 py-0.5 text-zinc-300 transition hover:bg-white/10 hover:text-white"
              >
                +0.5s
              </button>
            </div>
          )}
        </div>

        {track && typeof track.bpm === "number" && track.bpm > 0 && (
          <div
            data-testid="karaoke-beat-pulse"
            aria-label={`Tempo ${track.bpm} BPM`}
            className={`flex items-center gap-2 rounded-full border border-violet-400/25 bg-violet-500/[0.09] text-violet-200 ${
              immersive ? "h-7 px-2.5 text-[11px]" : "min-h-[36px] px-3 py-1.5 text-xs"
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full bg-violet-400 ${
                isPlaying && !prefersReducedMotion ? "" : "opacity-65"
              }`}
              style={{
                transform:
                  isPlaying && !prefersReducedMotion
                    ? `scale(${1 + (1 - beatState.phase) * 0.45})`
                    : "scale(1)",
                boxShadow:
                  isPlaying && !prefersReducedMotion
                    ? `0 0 ${Math.round((1 - beatState.phase) * 12)}px rgba(167,139,250,0.85)`
                    : "none",
              }}
            />
            <span className="font-mono tabular-nums">{track.bpm} BPM</span>
            <div className="flex items-center gap-1" aria-hidden="true">
              {[0, 1, 2, 3].map((b) => (
                <span
                  key={b}
                  className={`h-1.5 w-1.5 rounded-full transition-opacity ${
                    isPlaying && beatState.index === b
                      ? "bg-violet-300 opacity-100"
                      : "bg-white/25 opacity-50"
                  }`}
                />
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Collapsible Karaoke + Sync Controls (always shown when !immersive; toggleable when immersive) */}
      {showControls && (
        <div
          className={
            immersive
              ? "mb-2 space-y-2.5 rounded-xl border border-white/[0.08] bg-[#13141f]/90 p-3 backdrop-blur-xl"
              : ""
          }
        >
          {immersive && (
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                aria-pressed={karaokeEnabled}
                onClick={handleToggleKaraoke}
                className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[11px] font-medium transition ${
                  karaokeEnabled
                    ? "border-violet-400/50 bg-violet-500/25 text-violet-100"
                    : "border-white/[0.08] bg-white/[0.05] text-zinc-200 hover:bg-white/[0.1]"
                }`}
              >
                <Mic2 className="h-3.5 w-3.5 text-violet-300" />
                <span>Karaoke Mode</span>
              </button>
              {onOpenEqualizer && (
                <button
                  type="button"
                  onClick={onOpenEqualizer}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-white/[0.08] bg-white/[0.05] px-2.5 text-[11px] font-medium text-zinc-300 transition hover:bg-white/[0.1] hover:text-white"
                  aria-label="Audio DSP settings"
                >
                  <Sliders className="h-3 w-3 text-violet-300" />
                  <span>DSP</span>
                </button>
              )}
            </div>
          )}

          {/* Row 2: Vocal Attenuation Slider + Presets */}
          <div className={immersive ? "" : "glass-card mx-3 mt-3 rounded-2xl p-3 sm:mx-5"}>
            <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
              <label
                htmlFor="karaoke-vocal-slider"
                className="flex items-center gap-1.5 font-semibold text-zinc-200"
              >
                <Sparkles className="h-3.5 w-3.5 text-violet-400" />
                <span>Vocal Attenuation</span>
              </label>
              <span className="font-mono font-semibold tabular-nums text-violet-300">
                {attenuationPct}%
              </span>
            </div>

            <input
              id="karaoke-vocal-slider"
              type="range"
              min={0}
              max={100}
              step={1}
              value={attenuationPct}
              onChange={(e) => handleSliderChange(Number(e.target.value))}
              aria-label="Vocal attenuation"
              className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400"
            />

            <div className="mt-2 flex flex-wrap gap-1.5">
              {PRESET_CHIPS.map((preset) => {
                const active =
                  preset.id === "original"
                    ? !karaokeEnabled || vocalPreset === "original"
                    : karaokeEnabled && vocalPreset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => handlePresetClick(preset.id)}
                    className={`${
                      immersive ? "h-7 rounded-md text-[11px]" : "min-h-[44px] min-w-[44px] rounded-xl py-2 text-xs"
                    } flex-1 px-2.5 font-semibold transition ${
                      active
                        ? "bg-violet-500/25 text-violet-100 ring-1 ring-violet-400/45"
                        : "bg-white/[0.06] text-zinc-300 hover:bg-white/[0.11] hover:text-white"
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            {dspSnapshot.corsBlocked && (
              <div className="mt-2 rounded-lg border border-amber-400/25 bg-amber-400/10 px-2.5 py-1.5 text-[11px] text-amber-200">
                Direct stream (CORS restricted) — Web Audio vocal DSP is bypassed for this server
                stream.
              </div>
            )}
          </div>

          {/* Row 3: Sync Offset Slider + Nudge Bar & Translation/Romanization Toggles */}
          {lyricsResult.mode === "synced" && (
            <div
              className={`space-y-2 ${
                immersive ? "pt-0.5" : "px-3 pt-2.5 sm:px-5"
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="karaoke-sync-ms-slider"
                  className="flex items-center gap-1.5 font-mono text-[11px] font-medium tabular-nums text-violet-200"
                >
                  <span>
                    Sync {lyricsOffsetSec >= 0 ? "+" : ""}
                    {lyricsOffsetSec.toFixed(1)}s
                  </span>
                  <span className="text-zinc-400">
                    ({lyricsOffsetSec >= 0 ? "+" : ""}
                    {Math.round(lyricsOffsetSec * 1000)} ms)
                  </span>
                </label>
                <div className="flex flex-wrap items-center gap-1">
                  {[
                    { delta: -0.5, label: "-0.5s", aria: "Delay lyrics -0.5s" },
                    { delta: -0.1, label: "-0.1s", aria: "Delay lyrics -0.1s" },
                    { delta: 0, label: "0ms", aria: "Reset lyrics offset 0.0s" },
                    { delta: 0.1, label: "+0.1s", aria: "Advance lyrics +0.1s" },
                    { delta: 0.5, label: "+0.5s", aria: "Advance lyrics +0.5s" },
                  ].map((btn) => (
                    <button
                      key={btn.label}
                      type="button"
                      aria-label={btn.aria}
                      onClick={() => (btn.delta === 0 ? resetOffset() : nudgeOffset(btn.delta))}
                      className={`${
                        immersive
                          ? "h-7 rounded-md px-2 text-[11px]"
                          : "min-h-[44px] min-w-[44px] rounded-xl px-2.5 text-xs"
                      } bg-white/[0.06] font-mono text-zinc-300 transition hover:bg-white/[0.12] hover:text-white`}
                    >
                      {btn.label}
                    </button>
                  ))}
                </div>
              </div>
              <input
                id="karaoke-sync-ms-slider"
                type="range"
                min={-15000}
                max={15000}
                step={50}
                value={Math.round(lyricsOffsetSec * 1000)}
                onChange={(e) => {
                  const next = saveLyricOffsetSec(track?.id, Math.round(Number(e.target.value)) / 1000);
                  setLyricsOffsetSec(next);
                }}
                aria-label="Lyrics sync offset in milliseconds"
                className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400"
              />
              <div className="flex flex-wrap items-center gap-1.5">
                <div
                  role="group"
                  aria-label="Lyrics romanization and translation mode"
                  data-testid="lyrics-overlay-mode-group"
                  className="inline-flex items-center rounded-full border border-white/[0.08] bg-white/[0.04] p-0.5"
                >
                  <span className="inline-flex items-center px-1.5 text-zinc-400" aria-hidden="true">
                    <Languages className="h-3 w-3" />
                  </span>
                  {(
                    [
                      { id: "off", label: "Off" },
                      { id: "romanized", label: "Romaji" },
                      { id: "translated", label: "Translate" },
                      { id: "both", label: "Both" },
                    ] as { id: LyricsOverlayMode; label: string }[]
                  ).map((opt) => {
                    const active = lyricsOverlayMode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setLyricsOverlayMode(opt.id)}
                        className={`rounded-full px-2 py-0.5 text-[10px] font-semibold transition ${
                          active
                            ? "bg-violet-500/30 text-violet-100 ring-1 ring-violet-400/50"
                            : "text-zinc-400 hover:text-white"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                {localizingLyrics && (
                  <span className="text-[10px] text-violet-300/80 animate-pulse">
                    Translating…
                  </span>
                )}
                {lyricsResult.lines.some((l) => Boolean(l.words?.length)) && (
                  <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 ring-1 ring-emerald-400/30">
                    Word-by-Word
                  </span>
                )}
                <input
                  ref={lrcFileInputRef}
                  type="file"
                  accept=".lrc,.elrc,.ttml,.xml,.txt"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (!file || !track) return;
                    void file.text().then(async (raw) => {
                      const parsed = parseLyricsAuto(raw);
                      if (parsed.length === 0) {
                        notify("No timed lyrics found in that LRC/ELRC/TTML file.", { tone: "warning" });
                        return;
                      }
                      const cacheKey = `${track.artist.toLowerCase()}::${track.title.toLowerCase()}`;
                      await saveCachedLyrics(cacheKey, parsed).catch(() => {});
                      useEmifyStore.setState({
                        activeLyrics: parsed,
                        activeLyricsSource: "embedded",
                      });
                      const hasWords = parsed.some((l) => Boolean(l.words?.length));
                      notify(
                        `Loaded ${parsed.length} ${hasWords ? "word-synced ELRC/TTML" : "synced"} lyric lines`,
                        { tone: "success" }
                      );
                    });
                    e.target.value = "";
                  }}
                />
                <button
                  type="button"
                  onClick={() => lrcFileInputRef.current?.click()}
                  title="Import custom ELRC (.lrc) or TTML (.ttml) synced lyrics for this track"
                  className="inline-flex items-center gap-1 rounded-full border border-white/[0.08] bg-white/[0.05] px-2.5 py-1 text-[11px] font-medium text-zinc-300 transition hover:bg-white/[0.1] hover:text-white"
                >
                  <Upload className="h-3 w-3" />
                  <span>Import ELRC/TTML</span>
                </button>
                {canUseFloatingLyrics && (
                  <button
                    type="button"
                    data-testid="floating-lyric-toggle"
                    aria-pressed={floatingLyricOpen}
                    onClick={() => void handleToggleFloatingLyrics()}
                    title="Toggle Always-on-Top Desktop Floating Lyric / Romaji Overlay Bar"
                    className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                      floatingLyricOpen
                        ? "border-sky-400/50 bg-sky-500/20 text-sky-100"
                        : "border-white/[0.08] bg-white/[0.05] text-zinc-300 hover:bg-white/[0.1] hover:text-white"
                    }`}
                  >
                    <PictureInPicture2 className="h-3 w-3" />
                    <span>{floatingLyricOpen ? "Overlay On" : "Floating Bar"}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Lyrics Performance Viewport */}
      <div
        ref={scrollContainerRef}
        data-testid="karaoke-lyrics-viewport"
        onWheel={() => {
          programmaticScrollUntilRef.current = 0;
          setManualScrollPaused(true);
        }}
        onTouchMove={() => {
          programmaticScrollUntilRef.current = 0;
          setManualScrollPaused(true);
        }}
        onKeyDown={(e) => {
          if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(e.key)) {
            programmaticScrollUntilRef.current = 0;
          }
        }}
        onScroll={(e) => {
          if (!e.nativeEvent.isTrusted || nowMs() > programmaticScrollUntilRef.current) {
            setManualScrollPaused(true);
          }
        }}
        className={`landscape-phone-lyrics-viewport relative flex-1 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${
          immersive
            ? "min-h-[240px] px-1 py-6 sm:px-2 sm:py-8 lg:min-h-0"
            : `min-h-[240px] max-h-[45dvh] px-4 lg:min-h-0 lg:max-h-none ${
                compact ? "py-4" : "py-6"
              } sm:px-6`
        }`}
        style={
          immersive
            ? {
                maskImage:
                  "linear-gradient(to bottom, transparent 0%, black 8%, black 88%, transparent 100%)",
                WebkitMaskImage:
                  "linear-gradient(to bottom, transparent 0%, black 8%, black 88%, transparent 100%)",
              }
            : undefined
        }
      >
        {lyricsResult.mode === "synced" && (
          <div className={immersive ? "space-y-4 pb-24" : "space-y-3 pb-10"}>
            {timing.activeIndex === -1 && timing.interlude.active && (
              <InterludePill
                progress={timing.interlude.progress}
                countdownSec={timing.interlude.countdownSec}
              />
            )}

            {lyricsResult.lines.map((rawLine, idx) => {
              const line = rawLine as ParsedLyricLine;
              const isCurrent = idx === timing.activeIndex;
              const isPast = timing.activeIndex >= 0 && idx < timing.activeIndex;
              const isNext = idx === timing.activeIndex + 1;
              const sweepPct = Math.round(timing.lineProgress * 100);
              const singer = !IS_GAMIFY_LITE ? line.singer : undefined;
              const effectiveSinger = singer ?? "v1";
              const isBgLine = !IS_GAMIFY_LITE && Boolean(line.isBackground);
              const showDuetStyle = hasMultipleSingers && !IS_GAMIFY_LITE;

              const singerAccentSweep = !showDuetStyle
                ? "rgba(196, 181, 253, 0.42)"
                : effectiveSinger === "v2"
                  ? "rgba(56, 189, 248, 0.48)"
                  : effectiveSinger === "duet"
                    ? "rgba(251, 191, 36, 0.42)"
                    : "rgba(196, 181, 253, 0.42)";
              const singerActiveColor = !showDuetStyle
                ? "#ffffff"
                : effectiveSinger === "v2"
                  ? "#7dd3fc"
                  : effectiveSinger === "duet"
                    ? "#fde68a"
                    : "#ffffff";
              const duetAccentBarClass = !showDuetStyle
                ? ""
                : effectiveSinger === "v2"
                  ? `border-l-2 pl-3 ${isCurrent ? "border-sky-300" : "border-sky-400/60"}`
                  : effectiveSinger === "duet"
                    ? `border-l-2 pl-3 ${isCurrent ? "border-amber-300/70" : "border-amber-400/45"}`
                    : `border-l-2 pl-3 ${isCurrent ? "border-violet-300" : "border-violet-400/50"}`;

              const renderInteractiveWords = (
                wordList: ParsedLyricWord[],
                isBackingRow = false
              ) => (
                <span className="inline-flex flex-wrap justify-start gap-x-0">
                  {wordList.map((word, wIdx) => {
                    const nextWord = wordList[wIdx + 1];
                    const fallbackLineEnd =
                      line.endSec ??
                      lyricsResult.lines[idx + 1]?.timeSec ??
                      line.timeSec + 4;
                    const wordStart = word.startTimeSec ?? word.timeSec;
                    const wordEnd =
                      word.endSec ?? nextWord?.startTimeSec ?? nextWord?.timeSec ?? fallbackLineEnd;
                    const wordSpan = Math.max(0.08, wordEnd - wordStart);
                    const wordPct = Math.round(
                      Math.min(1, Math.max(0, (timing.adjustedTimeSec - wordStart) / wordSpan)) *
                        100
                    );
                    const applyGradient = isCurrent && !prefersReducedMotion;
                    return (
                      <span
                        key={`${wordStart}-${wIdx}`}
                        role={!IS_GAMIFY_LITE ? "button" : undefined}
                        tabIndex={!IS_GAMIFY_LITE ? 0 : undefined}
                        data-testid={!IS_GAMIFY_LITE ? "lyric-word-seek" : undefined}
                        data-word-time={wordStart}
                        onClick={
                          !IS_GAMIFY_LITE
                            ? (e) => {
                                e.stopPropagation();
                                handleSeekLine(wordStart);
                              }
                            : undefined
                        }
                        onKeyDown={
                          !IS_GAMIFY_LITE
                            ? (e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  handleSeekLine(wordStart);
                                }
                              }
                            : undefined
                        }
                        onKeyUp={
                          !IS_GAMIFY_LITE
                            ? (e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  e.stopPropagation();
                                }
                              }
                            : undefined
                        }
                        className={`whitespace-pre-wrap rounded transition-colors ${
                          !IS_GAMIFY_LITE ? "cursor-pointer hover:bg-white/10" : ""
                        } ${isBackingRow ? "italic" : ""}`}
                        style={
                          applyGradient
                            ? {
                                backgroundImage: `linear-gradient(90deg, ${singerActiveColor} ${wordPct}%, ${singerAccentSweep} ${wordPct}%)`,
                                WebkitBackgroundClip: "text",
                                backgroundClip: "text",
                                color: "transparent",
                              }
                            : undefined
                        }
                      >
                        {word.text}
                      </span>
                    );
                  })}
                </span>
              );

              const hasInteractiveWords =
                !IS_GAMIFY_LITE &&
                Boolean(
                  (line.words && line.words.length > 0) ||
                    (line.backgroundWords && line.backgroundWords.length > 0)
                );
              const LineTag = hasInteractiveWords ? "div" : "button";

              return (
                <div key={`${line.timeSec}-${idx}`} className="space-y-2">
                  <LineTag
                    ref={(el: HTMLElement | null) => {
                      lineRefs.current[idx] = el;
                    }}
                    {...(hasInteractiveWords
                      ? { role: "button", tabIndex: 0 }
                      : { type: "button" as const })}
                    data-active={isCurrent ? "true" : "false"}
                    data-singer={effectiveSinger}
                    data-background={isBgLine ? "true" : "false"}
                    onClick={(e) => {
                      if (
                        (e.target as HTMLElement | null)?.closest?.(
                          '[data-testid="lyric-word-seek"]'
                        )
                      ) {
                        return;
                      }
                      handleSeekLine(line.timeSec);
                    }}
                    onKeyDown={
                      hasInteractiveWords
                        ? (e) => {
                            if (e.target !== e.currentTarget) return;
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              handleSeekLine(line.timeSec);
                            }
                          }
                        : undefined
                    }
                    className={`group block w-full cursor-pointer text-left transition-all duration-300 focus-visible:outline-none ${duetAccentBarClass} ${
                      isBgLine
                        ? isCurrent
                          ? "py-0.5 text-sm font-medium italic text-violet-200/80 sm:text-base"
                          : "py-0.5 text-xs font-medium italic text-white/35 hover:text-white/65 sm:text-sm"
                        : immersive
                          ? isCurrent
                            ? `py-1 text-2xl font-bold leading-snug tracking-tight ${
                                showDuetStyle && effectiveSinger === "v2"
                                  ? "text-sky-200 drop-shadow-[0_0_24px_rgba(56,189,248,0.48)]"
                                  : showDuetStyle && effectiveSinger === "duet"
                                    ? "text-amber-200 drop-shadow-[0_0_24px_rgba(251,191,36,0.42)]"
                                    : "text-white drop-shadow-[0_0_24px_rgba(196,181,253,0.42)]"
                              } sm:text-[28px]`
                            : isPast
                              ? `py-0.5 text-lg font-semibold leading-snug ${
                                  showDuetStyle && effectiveSinger === "v2"
                                    ? "text-sky-300/35 hover:text-sky-200/70"
                                    : showDuetStyle && effectiveSinger === "duet"
                                      ? "text-amber-200/35 hover:text-amber-100/70"
                                      : "text-white/25 hover:text-white/60"
                                } sm:text-xl`
                              : isNext
                                ? `py-0.5 text-xl font-semibold leading-snug ${
                                    showDuetStyle && effectiveSinger === "v2"
                                      ? "text-sky-200/55 hover:text-sky-100"
                                      : showDuetStyle && effectiveSinger === "duet"
                                        ? "text-amber-100/60 hover:text-amber-100"
                                        : "text-white/60 hover:text-white/90"
                                  } sm:text-2xl`
                                : `py-0.5 text-lg font-semibold leading-snug ${
                                    showDuetStyle && effectiveSinger === "v2"
                                      ? "text-sky-200/55 hover:text-sky-100"
                                      : showDuetStyle && effectiveSinger === "duet"
                                        ? "text-amber-100/60 hover:text-amber-100"
                                        : "text-white/40 hover:text-white/75"
                                  } sm:text-xl`
                          : `min-h-[44px] rounded-2xl px-3 py-2 focus-visible:outline-2 focus-visible:outline-violet-400 ${
                              isCurrent
                                ? `${
                                    showDuetStyle && effectiveSinger === "v2"
                                      ? "bg-sky-400/[0.08] text-sky-200"
                                      : showDuetStyle && effectiveSinger === "duet"
                                        ? "bg-amber-400/[0.08] text-amber-200"
                                        : "bg-white/[0.05] text-white"
                                  } text-2xl font-bold leading-snug tracking-tight sm:text-3xl`
                                : isPast
                                  ? `text-lg font-semibold leading-snug ${
                                      showDuetStyle && effectiveSinger === "v2"
                                        ? "text-sky-300/35 hover:bg-sky-400/[0.04] hover:text-sky-200/70"
                                        : showDuetStyle && effectiveSinger === "duet"
                                          ? "text-amber-200/35 hover:bg-amber-400/[0.04] hover:text-amber-100/70"
                                          : "text-white/35 hover:bg-white/[0.03] hover:text-white/65"
                                    } sm:text-2xl`
                                  : isNext
                                    ? `text-xl font-semibold leading-snug ${
                                        showDuetStyle && effectiveSinger === "v2"
                                          ? "text-sky-200/55 hover:bg-sky-400/[0.05] hover:text-sky-100"
                                          : showDuetStyle && effectiveSinger === "duet"
                                            ? "text-amber-100/60 hover:bg-amber-400/[0.05] hover:text-amber-100"
                                            : "text-white/70 hover:bg-white/[0.03] hover:text-white/90"
                                      } sm:text-2xl`
                                    : `text-xl font-semibold leading-snug ${
                                        showDuetStyle && effectiveSinger === "v2"
                                          ? "text-sky-200/55 hover:bg-sky-400/[0.05] hover:text-sky-100"
                                          : showDuetStyle && effectiveSinger === "duet"
                                            ? "text-amber-100/60 hover:bg-amber-400/[0.05] hover:text-amber-100"
                                            : "text-white/50 hover:bg-white/[0.03] hover:text-white/80"
                                      } sm:text-2xl`
                            }`
                    }`}
                  >
                    {line.words && line.words.length > 0 && (!IS_GAMIFY_LITE || (isCurrent && !prefersReducedMotion)) ? (
                      renderInteractiveWords(line.words, isBgLine)
                    ) : isCurrent && !immersive && !prefersReducedMotion ? (
                      <span
                        className="block"
                        style={{
                          backgroundImage: `linear-gradient(90deg, ${singerActiveColor} ${sweepPct}%, ${singerAccentSweep} ${sweepPct}%)`,
                          WebkitBackgroundClip: "text",
                          backgroundClip: "text",
                          color: "transparent",
                        }}
                      >
                        {line.text}
                      </span>
                    ) : (
                      <span
                        className={
                          isCurrent
                            ? showDuetStyle && effectiveSinger === "v2"
                              ? "text-sky-200"
                              : showDuetStyle && effectiveSinger === "duet"
                                ? "text-amber-200"
                                : "text-white"
                            : undefined
                        }
                      >
                        {line.text}
                      </span>
                    )}

                    {!IS_GAMIFY_LITE && line.backgroundText && (
                      <span
                        data-testid="lyric-backing-vocal"
                        className={`mt-0.5 block text-xs font-medium italic sm:text-sm ${
                          isCurrent ? "text-violet-200/75" : "text-white/35"
                        }`}
                      >
                        {line.backgroundWords && line.backgroundWords.length > 0
                          ? renderInteractiveWords(line.backgroundWords, true)
                          : `(${line.backgroundText})`}
                      </span>
                    )}

                    {showRomanization && (() => {
                      const rom =
                        line.romanization ??
                        remoteLocalization?.romanizedLines[idx] ??
                        romanizeLyricText(line.text);
                      if (!rom || rom.trim().toLowerCase() === line.text.trim().toLowerCase()) {
                        return null;
                      }
                      return (
                        <span
                          data-testid="lyric-line-romanization"
                          className="mt-0.5 block text-xs font-medium tracking-wide text-violet-200/80 sm:text-sm"
                        >
                          {rom}
                        </span>
                      );
                    })()}

                    {showTranslation && (() => {
                      const trans =
                        line.translation ?? remoteLocalization?.translatedLines[idx] ?? null;
                      if (!trans || trans.trim().toLowerCase() === line.text.trim().toLowerCase()) {
                        return null;
                      }
                      return (
                        <span
                          data-testid="lyric-line-translation"
                          className="mt-0.5 block text-xs font-normal text-zinc-300/85 sm:text-sm"
                        >
                          {trans}
                        </span>
                      );
                    })()}

                    {isCurrent && !immersive && (
                      <span className="mt-2 block h-0.5 w-full overflow-hidden rounded-full bg-white/10">
                        <span
                          className="block h-full rounded-full bg-gradient-to-r from-violet-400 to-sky-300 transition-[width] duration-150"
                          style={{ width: `${sweepPct}%` }}
                        />
                      </span>
                    )}
                  </LineTag>

                  {isCurrent && timing.interlude.active && (
                    <InterludePill
                      progress={timing.interlude.progress}
                      countdownSec={timing.interlude.countdownSec}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}

        {lyricsResult.mode === "unsynced" && (
          <div className="space-y-4">
            <div className="rounded-xl border border-violet-400/25 bg-violet-500/10 px-3 py-2 text-xs text-violet-200">
              Plain lyrics (unsynced — no timestamps). Seek-by-line is unavailable, while vocal
              attenuation remains active.
            </div>
            <div className="space-y-3 text-lg font-medium leading-relaxed text-zinc-200 sm:text-xl">
              {lyricsResult.plainLines.map((line, i) => {
                const rom = showRomanization
                  ? remoteLocalization?.romanizedLines[i] ?? romanizeLyricText(line)
                  : null;
                const trans = showTranslation
                  ? remoteLocalization?.translatedLines[i] ?? null
                  : null;
                return (
                  <div key={i}>
                    <p>{line}</p>
                    {rom && rom.trim().toLowerCase() !== line.trim().toLowerCase() && (
                      <p className="text-xs font-medium tracking-wide text-violet-200/80 sm:text-sm">
                        {rom}
                      </p>
                    )}
                    {trans && trans.trim().toLowerCase() !== line.trim().toLowerCase() && (
                      <p className="text-xs font-normal text-zinc-300/85 sm:text-sm">
                        {trans}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {lyricsResult.mode === "empty" && (
          <div className="flex h-full min-h-[220px] flex-col items-center justify-center px-4 py-10 text-center">
            <div className="glass-card max-w-sm space-y-2 rounded-2xl p-5">
              <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-violet-500/20 text-violet-300">
                <Mic2 className="h-5 w-5" />
              </div>
              <p className="text-sm font-semibold text-zinc-100">
                No synced `.lrc` lyrics found for this track yet.
              </p>
              <p className="text-xs text-zinc-400">
                Gamify Connect automatically fetches LRCLIB synced lyrics during local uploads.
                Vocal attenuation still works in real time above.
              </p>
            </div>
          </div>
        )}

        {manualScrollPaused && lyricsResult.mode === "synced" && (
          <div className="sticky bottom-2 flex justify-center pt-2">
            <button
              type="button"
              onClick={handleResync}
              className="inline-flex min-h-[44px] min-w-[44px] items-center gap-1.5 rounded-full bg-violet-600/90 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-violet-950/50 backdrop-blur-md transition hover:bg-violet-500"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Re-sync</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function InterludePill({ progress, countdownSec }: { progress: number; countdownSec: number }) {
  return (
    <div
      data-testid="karaoke-interlude"
      className="inline-flex items-center gap-2.5 rounded-full border border-violet-400/25 bg-violet-500/12 px-3.5 py-1.5 text-xs font-medium text-violet-200"
    >
      <div className="flex items-center gap-1.5" aria-hidden="true">
        {[0, 0.33, 0.66].map((threshold, idx) => {
          const lit = progress >= threshold;
          return (
            <span
              key={idx}
              className={`h-2 w-2 rounded-full transition-all duration-300 ${
                lit ? "scale-110 bg-violet-300 opacity-100" : "scale-90 bg-white/25 opacity-45"
              }`}
            />
          );
        })}
      </div>
      <span className="tabular-nums">Instrumental · {Math.ceil(countdownSec)}s</span>
    </div>
  );
}
