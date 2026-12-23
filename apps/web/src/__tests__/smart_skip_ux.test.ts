import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useEmifyStore } from "../store/useEmifyStore";
import { useToastStore } from "../store/useToastStore";
import { audioEngine } from "../lib/audioEngine";
import { NowPlayingOverlay } from "../components/NowPlayingOverlay";
import { PlayerBar } from "../components/PlayerBar";

describe("Smart Skip 3-Tap Guard & Frosted Glass Overlays", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useEmifyStore.getState().enterDemoMode();
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("enforces 3-tap guard: Tap 1 starts Smart Skip, Tap 2 warns, Tap 3 instant-skips to target", () => {
    const tracks = useEmifyStore.getState().tracks;
    expect(tracks.length).toBeGreaterThanOrEqual(3);

    useEmifyStore.setState({
      queue: tracks.slice(0, 4),
      queueIndex: 0,
      currentTrack: tracks[0],
      isPlaying: true,
      isTransitioning: false,
      smartSkipEnabled: true,
      dynamicSkipEnabled: true,
      multiSkipMixEnabled: false,
      smartSkipTarget: null,
      smartSkipInstantArmed: false,
      jamSession: null,
    });

    const playTrackSpy = vi.spyOn(useEmifyStore.getState(), "playTrack");

    // Tap 1: starts Smart Skip toward tracks[1]
    useEmifyStore.getState().nextTrack();
    expect(useEmifyStore.getState().smartSkipTarget?.trackId).toBe(tracks[1].id);
    expect(useEmifyStore.getState().smartSkipInstantArmed).toBe(false);

    // Simulate active crossfade in progress
    useEmifyStore.setState({
      isTransitioning: true,
      autoMixStatus: {
        mode: "automix",
        progressPct: 38,
        outgoingBpm: 120,
        incomingBpm: 124,
        phase: "crossfade",
      } as never,
    });

    // Tap 2: warns without advancing to tracks[2]
    useEmifyStore.getState().nextTrack();
    expect(useEmifyStore.getState().smartSkipInstantArmed).toBe(true);
    expect(useEmifyStore.getState().smartSkipTarget?.trackId).toBe(tracks[1].id);
    expect(
      useToastStore
        .getState()
        .toasts.some((t) => /Smart Skip in progress — skip again to instant skip/i.test(t.message))
    ).toBe(true);

    // Tap 3: instant-skips straight into tracks[1] with useDynamicMix=false
    const cancelSpy = vi.spyOn(audioEngine, "cancelActiveTransition");
    useEmifyStore.getState().nextTrack();
    expect(cancelSpy).toHaveBeenCalled();
    expect(useEmifyStore.getState().smartSkipTarget).toBeNull();
    expect(useEmifyStore.getState().smartSkipInstantArmed).toBe(false);
    expect(playTrackSpy).toHaveBeenLastCalledWith(
      tracks[1],
      expect.any(Array),
      1,
      false,
      false
    );
  });

  it("renders frosted Smart Skip banner in NowPlayingOverlay and progress bar + pill in PlayerBar", () => {
    const tracks = useEmifyStore.getState().tracks;
    const instantSpy = vi.fn();

    useEmifyStore.setState({
      queue: tracks.slice(0, 3),
      queueIndex: 0,
      currentTrack: tracks[0],
      isPlaying: true,
      isTransitioning: true,
      nowPlayingOpen: true,
      smartSkipTarget: {
        trackId: tracks[1].id,
        title: tracks[1].title,
        artist: tracks[1].artist,
        coverArtUrl: tracks[1].coverArtUrl,
        queueIndex: 1,
      },
      smartSkipInstantArmed: false,
      autoMixStatus: {
        mode: "automix",
        progressPct: 52,
        outgoingBpm: 118,
        incomingBpm: 120,
        phase: "crossfade",
      } as never,
      instantSkipNow: instantSpy,
    });

    const { unmount: unmountOverlay } = render(createElement(NowPlayingOverlay));
    const banner = screen.getByTestId("nowplaying-smart-skip-banner");
    expect(banner).toBeInTheDocument();
    expect(banner.textContent).toContain(`Smart Skipping → ${tracks[1].title}`);

    fireEvent.click(screen.getByTestId("nowplaying-instant-skip-btn"));
    expect(instantSpy).toHaveBeenCalledTimes(1);
    unmountOverlay();

    const { unmount: unmountBar } = render(createElement(PlayerBar));
    expect(screen.getByTestId("playerbar-smart-skip-progress")).toBeInTheDocument();
    const pill = screen.getByTestId("playerbar-smart-skip-pill");
    expect(pill.textContent).toContain("Smart Skip 52%");
    fireEvent.click(pill);
    expect(instantSpy).toHaveBeenCalledTimes(2);
    unmountBar();
  });
});
