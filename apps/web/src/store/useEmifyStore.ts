import { create } from "zustand";
import { audioEngine } from "../lib/audioEngine";
import { createAuthSlice } from "./slices/authSlice";
import { createCatalogSlice } from "./slices/catalogSlice";
import { createConnectJamSlice } from "./slices/connectJamSlice";
import { createOfflineSlice } from "./slices/offlineSlice";
import {
  createPlaybackSlice,
  isMultiSkipPending,
  maybeSubmitScrobble,
  persistActiveQueueState,
} from "./slices/playbackSlice";
import { createPreferencesSlice } from "./slices/preferencesSlice";
import type { RepeatMode } from "../types/music";
import type { EmifyStore } from "./types";

export type { EmifyStore };

export const useEmifyStore = create<EmifyStore>()((...a) => ({
  ...createAuthSlice(...a),
  ...createPlaybackSlice(...a),
  ...createCatalogSlice(...a),
  ...createOfflineSlice(...a),
  ...createConnectJamSlice(...a),
  ...createPreferencesSlice(...a),
}));

const initialState = useEmifyStore.getState();
audioEngine.setVolume(initialState.volume);
audioEngine.applyEqSettings(initialState.eqSettings);
(audioEngine as { setAutoMixDurationSec?: (s: number) => void }).setAutoMixDurationSec?.(
  initialState.autoMixDurationSec
);
(audioEngine as { setPlayPauseFade?: (e: boolean, ms: number) => void }).setPlayPauseFade?.(
  initialState.playPauseFadeEnabled,
  initialState.playPauseFadeMs
);
(audioEngine as { setDynamicSkip?: (e: boolean, sec: number) => void }).setDynamicSkip?.(
  initialState.dynamicSkipEnabled,
  initialState.dynamicSkipDurationSec
);
if (initialState.audioOutputDeviceId) {
  void (
    audioEngine as { setAudioOutputDevice?: (id: string) => Promise<unknown> }
  ).setAudioOutputDevice?.(initialState.audioOutputDeviceId);
}
(audioEngine as { setRepeatMode?: (m: RepeatMode) => void }).setRepeatMode?.(
  initialState.repeatMode
);
audioEngine.setKaraokeSettings({
  enabled: initialState.karaokeEnabled,
  attenuation: initialState.vocalAttenuation,
  preset: initialState.vocalPreset,
});

let lastPersistedTimeSec = -1;

useEmifyStore.subscribe((state, prev) => {
  if (state.repeatMode !== prev.repeatMode) {
    (audioEngine as { setRepeatMode?: (m: RepeatMode) => void }).setRepeatMode?.(
      state.repeatMode
    );
  }

  if (state.sessionStatus === "authenticated" && !state.serverConfig.demoMode) {
    const queueChanged =
      state.queue !== prev.queue ||
      state.queueIndex !== prev.queueIndex ||
      state.currentTrack?.id !== prev.currentTrack?.id ||
      state.shuffle !== prev.shuffle ||
      state.repeatMode !== prev.repeatMode;

    const timeMovedEnough =
      state.currentTrack !== null &&
      Math.abs(state.currentTime - lastPersistedTimeSec) >= 5;

    if (queueChanged || timeMovedEnough) {
      lastPersistedTimeSec = state.currentTime;
      persistActiveQueueState(state);
    }
  }
});

audioEngine.subscribe((eng) => {
  const prevState = useEmifyStore.getState();
  const clearFinishedSmartSkip =
    prevState.smartSkipTarget !== null &&
    !eng.isTransitioning &&
    !eng.isPreparingTransition &&
    !isMultiSkipPending() &&
    (prevState.isTransitioning || !eng.isPlaying || eng.currentTime > 0.05);
  useEmifyStore.setState({
    currentTime: eng.currentTime,
    duration: eng.duration,
    isPlaying: eng.isPlaying,
    isTransitioning: eng.isTransitioning,
    activeDeck: eng.activeDeck,
    autoMixStatus: eng.autoMixStatus,
    nextMyxerPreview: eng.nextMyxerPreview ?? null,
    ...(clearFinishedSmartSkip ? { smartSkipTarget: null, smartSkipInstantArmed: false } : {}),
  });
  maybeSubmitScrobble(
    useEmifyStore.getState,
    useEmifyStore.setState,
    eng.currentTime,
    eng.duration
  );

  // Proactively extend Infinite Queue when 3 or fewer tracks remain ahead of the current song
  // so Up Next always previews upcoming tracks and AutoMix / Gapless never hard-cuts.
  // Disabled while a Jamify session is active so auto-queue never fights the Jam queue.
  if (eng.isPlaying && eng.currentTime > 0) {
    const st = useEmifyStore.getState();
    const remainingAhead = st.queue.length - 1 - st.queueIndex;
    if (
      !st.jamSession &&
      st.infiniteQueue &&
      st.repeatMode === "off" &&
      st.queue.length > 0 &&
      remainingAhead <= 3
    ) {
      st.ensureInfiniteQueueAhead();
    }
  }
});

audioEngine.setOnTrackEnded(() => {
  const s = useEmifyStore.getState();
  if (!s.currentTrack || s.sessionStatus === "unauthenticated" || s.sessionStatus === "authenticating") {
    return;
  }
  if (s.jamSession) {
    if (s.jamRole === "host") {
      s.jamPlaybackCommand("next");
    } else {
      // If the listener's Myxer/AutoMix already handed off smoothly into the next Jam queue
      // track, let it keep playing smoothly until the host's jam_state_sync confirms position.
      const nextJamTrack = s.queue[1] ?? null;
      if (nextJamTrack && audioEngine.isHandedOffTrack(nextJamTrack.id)) {
        useEmifyStore.setState({
          currentTrack: nextJamTrack,
          queueIndex: 1,
          isPlaying: true,
        });
      } else {
        audioEngine.pause();
        useEmifyStore.setState({ isPlaying: false });
      }
    }
    return;
  }
  if (s.sleepAfterTrack && !s.sleepTimerEndsAt) {
    // End of Track sleep armed (either standalone or after countdown elapsed):
    // smoothly fade out / pause and clear sleep state.
    audioEngine.pause();
    useEmifyStore.setState({
      isPlaying: false,
      sleepAfterTrack: false,
      sleepTimerEndsAt: null,
      sleepTimerMinutes: null,
    });
    return;
  }
  if (s.repeatMode === "one" && s.currentTrack) {
    audioEngine.loadAndPlay(s.currentTrack, true);
    return;
  }
  s.nextTrack(true);
});

if (typeof navigator !== "undefined" && "mediaSession" in navigator && navigator.mediaSession) {
  const safeSetHandler = (
    action: MediaSessionAction,
    handler: MediaSessionActionHandler
  ) => {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      // ignore unsupported MediaSession actions
    }
  };

  safeSetHandler("play", () => {
    const s = useEmifyStore.getState();
    if (!s.isPlaying) s.togglePlay();
  });
  safeSetHandler("pause", () => {
    const s = useEmifyStore.getState();
    if (s.isPlaying) s.togglePlay();
  });
  safeSetHandler("stop", () => {
    const s = useEmifyStore.getState();
    if (s.isPlaying) s.togglePlay();
  });
  safeSetHandler("previoustrack", () => {
    useEmifyStore.getState().prevTrack();
  });
  safeSetHandler("nexttrack", () => {
    useEmifyStore.getState().nextTrack();
  });
  safeSetHandler("seekto", (details) => {
    if (typeof details.seekTime === "number" && Number.isFinite(details.seekTime)) {
      useEmifyStore.getState().seek(details.seekTime);
    }
  });
  safeSetHandler("seekbackward", (details) => {
    const s = useEmifyStore.getState();
    const offset = details.seekOffset ?? 10;
    s.seek(Math.max(0, s.currentTime - offset));
  });
  safeSetHandler("seekforward", (details) => {
    const s = useEmifyStore.getState();
    const offset = details.seekOffset ?? 10;
    s.seek(Math.min(s.duration || s.currentTime + offset, s.currentTime + offset));
  });
}

if (typeof window !== "undefined") {
  const flushPlaybackState = () => {
    const s = useEmifyStore.getState();
    if (s.sessionStatus === "authenticated" && !s.serverConfig.demoMode && s.queue.length > 0) {
      persistActiveQueueState(s);
    }
  };
  window.addEventListener("pagehide", flushPlaybackState);
  window.addEventListener("beforeunload", flushPlaybackState);

  // Auto-reconcile linked local folders when files are deleted, moved, or added on disk
  let lastLocalFocusRefreshAt = 0;
  const triggerLocalRefresh = () => {
    const s = useEmifyStore.getState();
    if (s.sessionStatus === "authenticated" || s.serverConfig.localOnlyMode) {
      void s.refreshLocalLibrary();
    }
  };
  try {
    const nativeLocalFolders = (
      window as unknown as {
        __GAMIFY_NATIVE__?: {
          localFolders?: {
            available?: boolean;
            onChanged?: (cb: () => void) => () => void;
          };
        };
      }
    ).__GAMIFY_NATIVE__?.localFolders;
    if (nativeLocalFolders?.available) {
      nativeLocalFolders.onChanged?.(() => {
        triggerLocalRefresh();
      });
      window.addEventListener("focus", () => {
        const now = Date.now();
        if (now - lastLocalFocusRefreshAt >= 10_000) {
          lastLocalFocusRefreshAt = now;
          triggerLocalRefresh();
        }
      });
    }
  } catch {
    // ignore in non-Electron environments
  }

  queueMicrotask(() => {
    void useEmifyStore.getState().hydrateSession();
    void useEmifyStore.getState().hydrateOffline();
  });
}
