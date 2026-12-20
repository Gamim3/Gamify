import { createElement } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IosInstallBanner, PwaInstallBanner } from "../components/IosInstallBanner";
import { SettingsModal } from "../components/SettingsModal";
import {
  applyMediaSessionPositionState,
  buildMediaSessionPositionState,
  DualDeckAudioEngine,
  isIosDevice,
  isIosNonStandaloneSafari,
  isIosPwaOrSafari,
  isStandalonePwa,
  registerMediaSessionActionHandlers,
} from "../lib/audioEngine";
import type { Track } from "../types/music";

const IPHONE_SAFARI_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_SAFARI_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const IPOD_SAFARI_UA =
  "Mozilla/5.0 (iPod touch; CPU iPhone OS 15_8 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.8 Mobile/15E148 Safari/604.1";
const IOS_STANDALONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const IPHONE_CHROME_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.108 Mobile/15E148 Safari/604.1";
const MAC_DESKTOP_SAFARI_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const ANDROID_CHROME_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

function makeTrack(id: string, streamUrl?: string): Track {
  return {
    id,
    title: `Track ${id}`,
    artist: "iOS Test Artist",
    album: "Lock Screen Sessions",
    durationSecs: 210,
    coverArtUrl: `https://navidrome.example.com/rest/getCoverArt?id=${id}`,
    palette: ["#1e1b4b", "#312e81", "#0f172a"],
    source: "navidrome",
    streamUrl: streamUrl ?? `https://navidrome.example.com/rest/stream?id=${id}`,
  };
}

function stubNavigatorFields(fields: {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
}) {
  if (fields.userAgent !== undefined) {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: fields.userAgent,
    });
  }
  if (fields.platform !== undefined) {
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      value: fields.platform,
    });
  }
  if (fields.maxTouchPoints !== undefined) {
    Object.defineProperty(navigator, "maxTouchPoints", {
      configurable: true,
      value: fields.maxTouchPoints,
    });
  }
  Object.defineProperty(navigator, "standalone", {
    configurable: true,
    value: fields.standalone,
  });
}

describe("iOS PWA & Safari Lock-Screen Detection", () => {
  const originalUa = navigator.userAgent;
  const originalPlatform = navigator.platform;
  const originalTouch = navigator.maxTouchPoints;
  const originalStandalone = (navigator as Navigator & { standalone?: boolean }).standalone;

  afterEach(() => {
    stubNavigatorFields({
      userAgent: originalUa,
      platform: originalPlatform,
      maxTouchPoints: originalTouch,
      standalone: originalStandalone,
    });
  });

  it("detects iPhone, iPad, iPod Safari and iPadOS desktop-mode Safari", () => {
    expect(isIosDevice({ userAgent: IPHONE_SAFARI_UA })).toBe(true);
    expect(isIosPwaOrSafari({ userAgent: IPHONE_SAFARI_UA })).toBe(true);

    expect(isIosDevice({ userAgent: IPOD_SAFARI_UA })).toBe(true);
    expect(isIosPwaOrSafari({ userAgent: IPOD_SAFARI_UA })).toBe(true);

    expect(
      isIosPwaOrSafari({
        userAgent: IPAD_DESKTOP_SAFARI_UA,
        platform: "MacIntel",
        maxTouchPoints: 5,
      })
    ).toBe(true);
  });

  it("detects standalone PWA via navigator.standalone or display-mode match", () => {
    expect(isStandalonePwa({ standalone: true })).toBe(true);
    expect(isStandalonePwa({ displayModeStandalone: true })).toBe(true);
    expect(isStandalonePwa({ standalone: false, displayModeStandalone: false })).toBe(false);

    expect(
      isIosPwaOrSafari({
        userAgent: IOS_STANDALONE_UA,
        standalone: true,
      })
    ).toBe(true);
  });

  it("distinguishes iOS non-standalone Safari from standalone PWA, Chrome iOS, macOS, and Android", () => {
    expect(
      isIosNonStandaloneSafari({ userAgent: IPHONE_SAFARI_UA, standalone: false, displayModeStandalone: false })
    ).toBe(true);
    expect(
      isIosNonStandaloneSafari({
        userAgent: IPAD_DESKTOP_SAFARI_UA,
        platform: "MacIntel",
        maxTouchPoints: 5,
        standalone: false,
        displayModeStandalone: false,
      })
    ).toBe(true);
    expect(
      isIosNonStandaloneSafari({ userAgent: IOS_STANDALONE_UA, standalone: true })
    ).toBe(false);
    expect(
      isIosNonStandaloneSafari({ userAgent: IPHONE_SAFARI_UA, displayModeStandalone: true })
    ).toBe(false);
    expect(
      isIosNonStandaloneSafari({ userAgent: IPHONE_CHROME_UA, standalone: false, displayModeStandalone: false })
    ).toBe(false);

    expect(
      isIosPwaOrSafari({
        userAgent: MAC_DESKTOP_SAFARI_UA,
        platform: "MacIntel",
        maxTouchPoints: 0,
        standalone: false,
        displayModeStandalone: false,
      })
    ).toBe(false);
    expect(
      isIosPwaOrSafari({
        userAgent: ANDROID_CHROME_UA,
        platform: "Linux armv8l",
        maxTouchPoints: 5,
        standalone: false,
        displayModeStandalone: false,
      })
    ).toBe(false);
  });
});

describe("DualDeckAudioEngine iOS direct <audio> fallback", () => {
  const originalAudioContext = (window as unknown as { AudioContext?: unknown }).AudioContext;
  const originalWebkitAudioContext = (window as unknown as { webkitAudioContext?: unknown })
    .webkitAudioContext;
  const originalMediaSession = navigator.mediaSession;
  const originalMediaMetadata = globalThis.MediaMetadata;

  let setPositionState: ReturnType<typeof vi.fn>;
  let setActionHandler: ReturnType<typeof vi.fn>;
  let mediaSessionMock: {
    metadata: MediaMetadata | null;
    playbackState: MediaSessionPlaybackState;
    setPositionState: ReturnType<typeof vi.fn>;
    setActionHandler: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    setPositionState = vi.fn();
    setActionHandler = vi.fn();
    mediaSessionMock = {
      metadata: null,
      playbackState: "none",
      setPositionState,
      setActionHandler,
    };
    Object.defineProperty(navigator, "mediaSession", {
      configurable: true,
      value: mediaSessionMock,
    });
    class MockMediaMetadata {
      title: string;
      artist: string;
      album: string;
      artwork: MediaImage[];
      constructor(init: MediaMetadataInit = {}) {
        this.title = init.title ?? "";
        this.artist = init.artist ?? "";
        this.album = init.album ?? "";
        this.artwork = init.artwork ? [...init.artwork] : [];
      }
    }
    vi.stubGlobal("MediaMetadata", MockMediaMetadata);
  });

  afterEach(() => {
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      writable: true,
      value: originalAudioContext,
    });
    Object.defineProperty(window, "webkitAudioContext", {
      configurable: true,
      writable: true,
      value: originalWebkitAudioContext,
    });
    Object.defineProperty(navigator, "mediaSession", {
      configurable: true,
      value: originalMediaSession,
    });
    if (originalMediaMetadata) {
      vi.stubGlobal("MediaMetadata", originalMediaMetadata);
    }
  });

  it("bypasses AudioContext, preserves gapless pre-buffer, and updates MediaSession metadata/artwork/positionState", async () => {
    const audioCtxSpy = vi.fn(() => {
      throw new Error("AudioContext must NOT be created on iOS Safari / PWA");
    });
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      writable: true,
      value: audioCtxSpy,
    });
    Object.defineProperty(window, "webkitAudioContext", {
      configurable: true,
      writable: true,
      value: audioCtxSpy,
    });

    const engine = new DualDeckAudioEngine({ iosDirectAudio: true });
    expect(engine.isUsingIosDirectAudio()).toBe(true);

    // Core action handlers registered on initialization
    const registeredActions = setActionHandler.mock.calls.map((c) => c[0]);
    expect(registeredActions).toEqual(
      expect.arrayContaining(["play", "pause", "nexttrack", "previoustrack", "seekto"])
    );

    const track1 = makeTrack("ios-1");
    const track2 = makeTrack("ios-2");
    await engine.loadAndPlay(track1, true);

    expect(audioCtxSpy).not.toHaveBeenCalled();

    const snap = engine.getDspSnapshot();
    expect(snap.activePath).toBe("direct_html_audio");
    expect(snap.fallbackReason).toBe("ios_direct_audio");
    expect(snap.dspAvailable).toBe(false);
    expect(snap.audioContextState).toBe("unavailable");
    expect(snap.signalChain[0]).toContain("iOS Lock-Screen Mode");

    // Preload next track onto standby deck for gapless handoff
    engine.preloadNext(track2);
    const standby = (engine as unknown as { deckB: HTMLAudioElement }).deckB;
    const active = (engine as unknown as { deckA: HTMLAudioElement }).deckA;
    expect(active.getAttribute("crossorigin")).toBeNull();
    expect(standby.getAttribute("crossorigin")).toBeNull();
    expect(standby.getAttribute("src")).toBe(track2.streamUrl);
    expect(active.getAttribute("playsinline")).not.toBeNull();

    // MediaSession metadata & artwork & position state populated
    expect(mediaSessionMock.metadata).not.toBeNull();
    expect(mediaSessionMock.metadata?.title).toBe(track1.title);
    expect(mediaSessionMock.metadata?.artist).toBe(track1.artist);
    expect(mediaSessionMock.metadata?.album).toBe(track1.album);
    expect(mediaSessionMock.metadata?.artwork.length).toBeGreaterThan(0);
    expect(mediaSessionMock.metadata?.artwork[0].src).toBe(track1.coverArtUrl);
    expect(mediaSessionMock.playbackState).toBe("playing");
    expect(setPositionState).toHaveBeenCalledWith({
      duration: 210,
      playbackRate: 1,
      position: 0,
    });

    // Verify gapless handoff advances to track2 without invoking AudioContext
    const endedCb = vi.fn();
    engine.setOnTrackEnded(endedCb);
    active.dispatchEvent(new Event("ended"));
    expect(audioCtxSpy).not.toHaveBeenCalled();
    expect(endedCb).toHaveBeenCalledTimes(1);
    expect(engine.isHandedOffTrack(track2.id)).toBe(true);
    expect(mediaSessionMock.metadata?.title).toBe(track2.title);

    engine.stop();
  });
});

describe("MediaSession helpers", () => {
  it("sanitizes position state values and guards invalid durations", () => {
    expect(buildMediaSessionPositionState({ duration: 0, position: 10 })).toBeNull();
    expect(buildMediaSessionPositionState({ duration: Number.NaN, position: 10 })).toBeNull();
    expect(buildMediaSessionPositionState({ duration: -5, position: 1 })).toBeNull();

    expect(
      buildMediaSessionPositionState({ duration: 180, position: 250, playbackRate: 1.25 })
    ).toEqual({
      duration: 180,
      playbackRate: 1.25,
      position: 180,
    });

    expect(
      buildMediaSessionPositionState({ duration: 180, position: -12, playbackRate: 0 })
    ).toEqual({
      duration: 180,
      playbackRate: 1,
      position: 0,
    });

    const mockSet = vi.fn();
    expect(
      applyMediaSessionPositionState(
        { duration: 200, position: 42, playbackRate: 1 },
        { setPositionState: mockSet }
      )
    ).toBe(true);
    expect(mockSet).toHaveBeenCalledWith({ duration: 200, position: 42, playbackRate: 1 });

    expect(
      applyMediaSessionPositionState({ duration: 0, position: 0 }, { setPositionState: mockSet })
    ).toBe(false);
    expect(mockSet).toHaveBeenCalledTimes(1);
  });

  it("registers all core MediaSession action handlers safely even when one throws", () => {
    const mockSet = vi.fn((action: MediaSessionAction) => {
      if (action === "seekto") {
        throw new Error("unsupported");
      }
    });
    const registered = registerMediaSessionActionHandlers(
      {
        play: vi.fn(),
        pause: vi.fn(),
        nexttrack: vi.fn(),
        previoustrack: vi.fn(),
        seekto: vi.fn(),
      },
      { setActionHandler: mockSet }
    );
    expect(registered).toEqual(["play", "pause", "nexttrack", "previoustrack"]);
    expect(mockSet).toHaveBeenCalledTimes(5);
  });
});

describe("IosInstallBanner", () => {
  const originalUa = navigator.userAgent;
  const originalPlatform = navigator.platform;
  const originalTouch = navigator.maxTouchPoints;
  const originalStandalone = (navigator as Navigator & { standalone?: boolean }).standalone;

  afterEach(() => {
    stubNavigatorFields({
      userAgent: originalUa,
      platform: originalPlatform,
      maxTouchPoints: originalTouch,
      standalone: originalStandalone,
    });
  });

  it("renders on iOS Safari non-standalone and persists dismissal in localStorage", () => {
    stubNavigatorFields({
      userAgent: IPHONE_SAFARI_UA,
      platform: "iPhone",
      maxTouchPoints: 5,
      standalone: false,
    });

    const { unmount } = render(createElement(IosInstallBanner));
    const banner = screen.getByTestId("ios-install-banner");
    expect(banner).toBeInTheDocument();
    expect(banner.textContent).toContain("Share → Add to Home Screen");

    fireEvent.click(screen.getByRole("button", { name: /dismiss ios install banner/i }));
    expect(screen.queryByTestId("ios-install-banner")).not.toBeInTheDocument();
    unmount();

    // Remains dismissed after remount because of localStorage persistence
    render(createElement(IosInstallBanner));
    expect(screen.queryByTestId("ios-install-banner")).not.toBeInTheDocument();
  });

  it("stays hidden in standalone PWA mode and on non-iOS browsers", () => {
    stubNavigatorFields({
      userAgent: IOS_STANDALONE_UA,
      platform: "iPhone",
      maxTouchPoints: 5,
      standalone: true,
    });
    const { rerender } = render(createElement(IosInstallBanner));
    expect(screen.queryByTestId("ios-install-banner")).not.toBeInTheDocument();

    stubNavigatorFields({
      userAgent: ANDROID_CHROME_UA,
      platform: "Linux armv8l",
      maxTouchPoints: 5,
      standalone: false,
    });
    rerender(createElement(IosInstallBanner));
    expect(screen.queryByTestId("ios-install-banner")).not.toBeInTheDocument();
  });

  it("captures beforeinstallprompt on Windows/Android Chrome and invokes deferred prompt on click", async () => {
    window.localStorage.removeItem("gamify_ios_install_banner_dismissed_v1");
    stubNavigatorFields({
      userAgent: ANDROID_CHROME_UA,
      platform: "Linux armv8l",
      maxTouchPoints: 5,
      standalone: false,
    });

    expect(IosInstallBanner).toBe(PwaInstallBanner);
    render(createElement(PwaInstallBanner));
    expect(screen.queryByTestId("pwa-install-banner")).not.toBeInTheDocument();

    const promptMock = vi.fn().mockResolvedValue(undefined);
    const event = new Event("beforeinstallprompt", { cancelable: true }) as Event & {
      prompt: () => Promise<void>;
      userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
    };
    event.prompt = promptMock;
    event.userChoice = Promise.resolve({ outcome: "accepted", platform: "web" });

    act(() => {
      window.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(screen.getByTestId("pwa-install-banner")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("pwa-install-btn"));
    await waitFor(() => {
      expect(promptMock).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("pwa-install-banner")).not.toBeInTheDocument();
    });
  });

  it("stays hidden inside Electron/Tauri native app shells even when beforeinstallprompt fires", () => {
    window.localStorage.removeItem("gamify_ios_install_banner_dismissed_v1");
    const win = window as unknown as { __EMIFY_ELECTRON__?: boolean };
    const prevElectron = win.__EMIFY_ELECTRON__;
    win.__EMIFY_ELECTRON__ = true;

    try {
      stubNavigatorFields({
        userAgent: ANDROID_CHROME_UA,
        platform: "Win32",
        maxTouchPoints: 0,
        standalone: false,
      });

      render(createElement(PwaInstallBanner));
      const event = new Event("beforeinstallprompt", { cancelable: true }) as Event & {
        prompt: () => Promise<void>;
        userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
      };
      event.prompt = vi.fn().mockResolvedValue(undefined);
      event.userChoice = Promise.resolve({ outcome: "dismissed", platform: "web" });

      act(() => {
        window.dispatchEvent(event);
      });

      expect(screen.queryByTestId("pwa-install-banner")).not.toBeInTheDocument();
      expect(screen.queryByTestId("ios-install-banner")).not.toBeInTheDocument();
    } finally {
      if (prevElectron === undefined) {
        delete win.__EMIFY_ELECTRON__;
      } else {
        win.__EMIFY_ELECTRON__ = prevElectron;
      }
    }
  });
});

describe("SettingsModal Cross-Platform Persistent Storage Guard", () => {
  const originalStorage = navigator.storage;
  const originalUa = navigator.userAgent;
  const originalPlatform = navigator.platform;
  const originalTouch = navigator.maxTouchPoints;
  const originalStandalone = (navigator as Navigator & { standalone?: boolean }).standalone;

  afterEach(() => {
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: originalStorage,
    });
    stubNavigatorFields({
      userAgent: originalUa,
      platform: originalPlatform,
      maxTouchPoints: originalTouch,
      standalone: originalStandalone,
    });
  });

  it("displays persistent storage badge and requests persistence on click across non-iOS browsers", async () => {
    stubNavigatorFields({
      userAgent: ANDROID_CHROME_UA,
      platform: "Win32",
      maxTouchPoints: 0,
      standalone: false,
    });

    const persistedMock = vi.fn().mockResolvedValue(false);
    const persistMock = vi.fn().mockResolvedValue(true);
    const estimateMock = vi.fn().mockResolvedValue({ usage: 1024 * 1024, quota: 100 * 1024 * 1024 });

    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: {
        persisted: persistedMock,
        persist: persistMock,
        estimate: estimateMock,
      },
    });

    render(createElement(SettingsModal, { open: true, onClose: vi.fn() }));

    await waitFor(() => {
      expect(screen.getByTestId("persistent-storage-row")).toBeInTheDocument();
    });
    expect(screen.getByTestId("persistent-storage-badge").textContent).toContain("Best-Effort");
    expect(screen.queryByTestId("safari-eviction-warning")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("request-persistent-storage-btn"));
    await waitFor(() => {
      expect(persistMock).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.getByTestId("persistent-storage-badge").textContent).toContain("Persistent");
    });
    expect(screen.queryByTestId("request-persistent-storage-btn")).not.toBeInTheDocument();
  });
});
