import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { audioEngine } from "../lib/audioEngine";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";

function makeTrack(id: string, title: string): Track {
  return {
    id,
    title,
    artist: "Test Artist",
    album: "Test Album",
    durationSecs: 210,
    streamUrl: `https://music.example.test/stream/${id}.opus`,
    coverArtUrl: "",
    bpm: 120,
    palette: ["#1e1b4b", "#312e81", "#4c1d95"],
    source: "navidrome",
  };
}

describe("Smart Skip stuck-pill & silent-skip recovery", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useEmifyStore.setState({
      smartSkipTarget: null,
      smartSkipInstantArmed: false,
      isTransitioning: false,
      autoMixStatus: null,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("clears smartSkipTarget when engine settles without ever entering isTransitioning=true", () => {
    const t2 = makeTrack("t2", "Track Two");
    useEmifyStore.setState({
      smartSkipTarget: {
        trackId: t2.id,
        title: t2.title,
        artist: t2.artist,
        coverArtUrl: "",
        queueIndex: 1,
      },
      isTransitioning: false,
    });

    // While crossfadeToTrack is buffering (isPreparingTransition=true), badge MUST remain visible
    const engAny = audioEngine as unknown as {
      transitioningIntoTrackId: string | null;
      isTransitioning: boolean;
      emit: () => void;
    };
    engAny.transitioningIntoTrackId = t2.id;
    engAny.isTransitioning = false;
    engAny.emit();
    expect(useEmifyStore.getState().smartSkipTarget?.trackId).toBe("t2");

    // Once fallback to loadAndPlay starts advancing playback (both transition flags false),
    // smartSkipTarget MUST clear immediately instead of staying stuck forever
    engAny.transitioningIntoTrackId = null;
    engAny.isTransitioning = false;
    (audioEngine as unknown as { demoCurrentTime: number; currentTrack: Track | null }).currentTrack =
      { ...t2, streamUrl: undefined };
    (audioEngine as unknown as { demoCurrentTime: number }).demoCurrentTime = 0.25;
    engAny.emit();
    expect(useEmifyStore.getState().smartSkipTarget).toBeNull();
  });

  it("loadAndPlay restores active deck crossfade gain to 1.0 so audio is never silent", async () => {
    const t1 = makeTrack("t1", "Track One");
    const engAny = audioEngine as unknown as {
      activeDeck: "A" | "B";
      setDeckCrossfadeGain: (deck: "A" | "B", gain: number) => void;
      getActiveDeckElement: () => HTMLAudioElement;
    };
    const gainSpy = vi.spyOn(engAny, "setDeckCrossfadeGain");
    const activeEl = engAny.getActiveDeckElement();
    vi.spyOn(activeEl, "play").mockResolvedValue(undefined);

    await audioEngine.loadAndPlay(t1, true, true, 0);

    expect(gainSpy).toHaveBeenCalledWith(engAny.activeDeck, 1.0);
  });

  it("crossfadeToTrack recovers via loadAndPlay when standby play() rejects with AbortError", async () => {
    const t1 = makeTrack("t1", "Track One");
    const t2 = makeTrack("t2", "Track Two");
    const engAny = audioEngine as unknown as {
      currentTrack: Track | null;
      isPlaying: boolean;
      usingNativeRust: boolean;
      usingFallbackDeck: boolean;
      transitionMode: string;
      dynamicSkipEnabled: boolean;
      smartSkipEnabled: boolean;
      getStandbyElement: () => HTMLAudioElement;
      getActiveDeckElement: () => HTMLAudioElement;
    };

    engAny.currentTrack = t1;
    engAny.isPlaying = true;
    engAny.usingNativeRust = false;
    engAny.usingFallbackDeck = false;
    engAny.transitionMode = "myxer";
    engAny.dynamicSkipEnabled = true;
    engAny.smartSkipEnabled = true;

    const abortErr = new Error("The play() request was interrupted");
    abortErr.name = "AbortError";
    const standbyEl = engAny.getStandbyElement();
    vi.spyOn(standbyEl, "play").mockRejectedValueOnce(abortErr);

    const loadSpy = vi.spyOn(audioEngine, "loadAndPlay").mockResolvedValue(undefined);

    await audioEngine.crossfadeToTrack(t2, true);

    expect(loadSpy).toHaveBeenCalledWith(t2, true, false, 0);
  });
});
