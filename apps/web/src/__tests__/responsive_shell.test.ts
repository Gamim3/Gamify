import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { ContextMenu } from "../components/ContextMenu";
import { MobileNavDrawer } from "../components/MobileNavDrawer";
import { NowPlayingOverlay } from "../components/NowPlayingOverlay";
import { PlayerBar } from "../components/PlayerBar";
import { RightPane } from "../components/RightPane";
import { ServerModal } from "../components/ServerModal";
import { readViewportProfile, useViewportProfile, type ViewportProfile } from "../hooks/useViewportProfile";
import { audioEngine } from "../lib/audioEngine";
import { DEMO_TRACKS } from "../lib/demoData";
import { realtimeClient } from "../lib/realtimeClient";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";

function setWindowDimensions(width: number, height: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: height,
  });
}

function makeLargeQueue(count: number): Track[] {
  const base = DEMO_TRACKS[0];
  return Array.from({ length: count }, (_, idx) => ({
    ...base,
    id: `q-trk-${idx + 1}`,
    title: `Queue Track ${idx + 1}`,
    artist: `Artist ${(idx % 25) + 1}`,
    coverArtUrl: `https://example.invalid/cover-${idx + 1}.jpg`,
    plays: idx,
  }));
}

function ViewportProbe({ onProfile }: { onProfile: (p: ViewportProfile) => void }) {
  const profile = useViewportProfile();
  onProfile(profile);
  return createElement("div", {
    "data-testid": "viewport-probe",
    "data-posture": profile.posture,
    "data-segments": String(profile.segmentsCount),
    "data-dual-pane": String(profile.isDualPane),
  });
}

describe("M6 Responsive Shell, Foldable Posture, MobileNavDrawer, Virtualized RightPane & PopState", () => {
  const origInnerWidth = window.innerWidth;
  const origInnerHeight = window.innerHeight;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    setWindowDimensions(1440, 900);
    Object.defineProperty(window, "viewport", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    useEmifyStore.getState().logout();
  });

  afterEach(() => {
    setWindowDimensions(origInnerWidth, origInnerHeight);
    window.matchMedia = origMatchMedia;
    Object.defineProperty(window, "viewport", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    vi.restoreAllMocks();
  });

  it("1. useViewportProfile resolves all 5 postures, Window Segments foldable API, and reacts to resize", () => {
    // 1) Foldable Cover (344x882)
    setWindowDimensions(344, 882);
    const cover = readViewportProfile(window);
    expect(cover.posture).toBe("cover");
    expect(cover.isCompact).toBe(true);
    expect(cover.isFoldable).toBe(true);
    expect(cover.isDualPane).toBe(false);
    expect(cover.isTouch).toBe(true);

    // 2) Phone (390x844)
    setWindowDimensions(390, 844);
    const phone = readViewportProfile(window);
    expect(phone.posture).toBe("phone");
    expect(phone.isCompact).toBe(true);
    expect(phone.isDualPane).toBe(false);
    expect(phone.isTouch).toBe(true);

    // 3) Foldable Unfolded (768x840 & 840x900)
    setWindowDimensions(768, 840);
    const unfolded = readViewportProfile(window);
    expect(unfolded.posture).toBe("foldable_unfolded");
    expect(unfolded.isFoldable).toBe(true);
    expect(unfolded.isDualPane).toBe(true);
    expect(unfolded.isCompact).toBe(false);

    setWindowDimensions(840, 900);
    expect(readViewportProfile(window).posture).toBe("foldable_unfolded");

    // 4) Tablet (1024x768)
    setWindowDimensions(1024, 768);
    const tablet = readViewportProfile(window);
    expect(tablet.posture).toBe("tablet");
    expect(tablet.isDualPane).toBe(true);
    expect(tablet.isTouch).toBe(true);

    // 5) Desktop (1440x900)
    setWindowDimensions(1440, 900);
    const desktop = readViewportProfile(window);
    expect(desktop.posture).toBe("desktop");
    expect(desktop.isDualPane).toBe(true);
    expect(desktop.isCompact).toBe(false);

    // 6) Foldable Window Segments API (window.viewport.segments with 2 segments)
    setWindowDimensions(1100, 900);
    Object.defineProperty(window, "viewport", {
      configurable: true,
      writable: true,
      value: {
        segments: [
          { x: 0, y: 0, width: 540, height: 900 },
          { x: 560, y: 0, width: 540, height: 900 },
        ],
      },
    });
    const segmented = readViewportProfile(window);
    expect(segmented.segmentsCount).toBe(2);
    expect(segmented.posture).toBe("foldable_unfolded");
    expect(segmented.isFoldable).toBe(true);
    expect(segmented.isDualPane).toBe(true);

    // 7) Reactive resize inside React component
    Object.defineProperty(window, "viewport", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    setWindowDimensions(344, 882);
    let latest: ViewportProfile | null = null;
    render(createElement(ViewportProbe, { onProfile: (p) => { latest = p; } }));
    expect(latest!.posture).toBe("cover");

    act(() => {
      setWindowDimensions(840, 900);
      fireEvent(window, new Event("resize"));
    });
    expect(latest!.posture).toBe("foldable_unfolded");
    expect(screen.getByTestId("viewport-probe").getAttribute("data-dual-pane")).toBe("true");
  });

  it("2. MobileNavDrawer navigates, searches, triggers shortcuts, closes on Escape, and signs out", async () => {
    const user = userEvent.setup();
    useEmifyStore.getState().enterDemoMode();
    const onClose = vi.fn();

    render(createElement(MobileNavDrawer, { open: true, onClose }));
    const dialog = screen.getByRole("dialog", { name: /Navigation menu/i });
    expect(dialog).toBeInTheDocument();

    // Verify >=44px touch targets on drawer buttons
    const settingsBtn = screen.getByRole("button", { name: /^Settings$/i });
    expect(settingsBtn.className).toContain("min-h-[44px]");
    expect(settingsBtn.className).toContain("min-w-[44px]");

    // Quick search navigates to tracks & closes drawer
    const searchInput = screen.getByPlaceholderText(/Search/i);
    await user.type(searchInput, "Midnight");
    await user.click(screen.getByRole("button", { name: /Go to search results/i }));
    expect(useEmifyStore.getState().searchQuery).toBe("Midnight");
    expect(useEmifyStore.getState().activeTab).toBe("tracks");
    expect(onClose).toHaveBeenCalledTimes(1);

    // Expand "More" dropdown and navigate to Link & Rooms
    await user.click(screen.getByTestId("mobile-drawer-more-toggle"));
    await user.click(screen.getByRole("button", { name: /Link & Rooms/i }));
    expect(useEmifyStore.getState().activeTab).toBe("connect");

    // Escape key closes drawer
    onClose.mockClear();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Sign Out requires 2-tap confirmation to prevent accidental taps on mobile
    await user.click(screen.getByRole("button", { name: /Sign Out/i }));
    expect(useEmifyStore.getState().sessionStatus).not.toBe("unauthenticated");
    await user.click(screen.getByRole("button", { name: /Confirm Sign Out/i }));
    expect(useEmifyStore.getState().sessionStatus).toBe("unauthenticated");
  });

  it("3. RightPane windows 1,250-track queue (<80 rendered rows), uses loading='lazy', and shifts on scroll", () => {
    useEmifyStore.getState().enterDemoMode();
    const bigQueue = makeLargeQueue(1250);
    useEmifyStore.setState({
      queue: bigQueue,
      currentTrack: bigQueue[0],
      rightPaneOpen: true,
    });

    render(createElement(RightPane));
    const initialRows = screen.getAllByTestId("rightpane-queue-row");
    expect(initialRows.length).toBeGreaterThan(0);
    expect(initialRows.length).toBeLessThan(80);
    expect(screen.getByText("Queue Track 1")).toBeInTheDocument();
    expect(screen.queryByText("Queue Track 900")).not.toBeInTheDocument();

    // Every rendered cover image uses loading="lazy"
    const imgs = document.querySelectorAll("img");
    expect(imgs.length).toBeGreaterThan(0);
    imgs.forEach((img) => {
      expect(img.getAttribute("loading")).toBe("lazy");
    });

    // Scroll down near track 600 and confirm window shifts while staying <80 rows
    const scroller = screen.getByTestId("rightpane-queue-scroller");
    fireEvent.scroll(scroller, { target: { scrollTop: 600 * 48 } });
    const scrolledRows = screen.getAllByTestId("rightpane-queue-row");
    expect(scrolledRows.length).toBeLessThan(80);
    expect(screen.getByText("Queue Track 601")).toBeInTheDocument();
    expect(screen.queryByText("Queue Track 1")).not.toBeInTheDocument();
  });

  it("4. PlayerBar exposes non-nested, unoccluded primary button roles with interactive store actions", async () => {
    const user = userEvent.setup();
    setWindowDimensions(768, 840);
    useEmifyStore.getState().enterDemoMode();
    useEmifyStore.setState({ isPlaying: false });

    render(createElement(PlayerBar));

    // Confirm no button is nested inside another button or clickable div
    const buttons = screen.getAllByRole("button");
    expect(buttons.length).toBeGreaterThanOrEqual(8);
    for (const btn of buttons) {
      expect(btn.parentElement?.closest("button")).toBeNull();
    }

    // Play/Pause toggles state
    const playBtn = screen.getByRole("button", { name: /^Play$/i });
    await user.click(playBtn);
    expect(useEmifyStore.getState().isPlaying).toBe(true);

    // Queue button on medium viewport (768x840) opens slide-over mobileQueueOpen drawer
    await user.click(screen.getByRole("button", { name: /^Queue$/i }));
    expect(useEmifyStore.getState().mobileQueueOpen).toBe(true);

    // Equalizer button opens EQ modal
    await user.click(screen.getByRole("button", { name: /^Equalizer$/i }));
    expect(useEmifyStore.getState().eqModalOpen).toBe(true);

    // Karaoke button enables karaoke & opens Now Playing
    await user.click(screen.getByRole("button", { name: /^Karaoke Mode$/i }));
    expect(useEmifyStore.getState().karaokeEnabled).toBe(true);
    expect(useEmifyStore.getState().nowPlayingOpen).toBe(true);
  });

  it("5. Browser popstate from guest_jam (/jam/:code) to '/' cleanly tears down audio, WS, and Jam state", () => {
    const stopSpy = vi.spyOn(audioEngine, "stop").mockImplementation(() => {});
    const disconnectSpy = vi.spyOn(realtimeClient, "disconnect").mockImplementation(() => {});

    const cleanup = useEmifyStore.getState().initRouter();
    useEmifyStore.getState().enterGuestJam("ROOM-BACK", "tok-back");
    expect(useEmifyStore.getState().sessionStatus).toBe("guest_jam");
    expect(useEmifyStore.getState().guestJamCode).toBe("ROOM-BACK");
    expect(window.location.pathname).toBe("/jam/ROOM-BACK");

    stopSpy.mockClear();
    disconnectSpy.mockClear();

    window.history.replaceState(null, "", "/");
    fireEvent(window, new PopStateEvent("popstate"));

    const state = useEmifyStore.getState();
    expect(state.sessionStatus).toBe("unauthenticated");
    expect(state.guestJamCode).toBeNull();
    expect(state.guestJamToken).toBeNull();
    expect(state.jamSession).toBeNull();
    expect(state.jamRole).toBe("none");
    expect(state.activeTab).toBe("home");
    expect(stopSpy).toHaveBeenCalled();
    expect(disconnectSpy).toHaveBeenCalled();

    cleanup();
  });

  it("6. Fold/unfold resize (390x844 -> 768x840) and tablet->desktop (1024x768 -> 1440x900) close drawers and keep PlayerBar visible", async () => {
    const user = userEvent.setup();
    setWindowDimensions(390, 844);
    useEmifyStore.getState().enterDemoMode();

    render(createElement(App));

    const getFooterWrapper = () => {
      const footer = document.querySelector("footer");
      expect(footer).not.toBeNull();
      return footer!.parentElement!;
    };

    // Open MobileNavDrawer on 390x844 phone
    await user.click(screen.getByRole("button", { name: /Open navigation menu/i }));
    expect(screen.getByRole("dialog", { name: /Navigation menu/i })).toBeInTheDocument();
    expect(getFooterWrapper().getAttribute("aria-hidden")).toBe("true");
    expect(getFooterWrapper().className).toContain("invisible");

    // Unfold to 768x840 -> MobileNavDrawer closes and PlayerBar is visible & unoccluded
    act(() => {
      setWindowDimensions(768, 840);
      fireEvent(window, new Event("resize"));
    });
    expect(screen.queryByRole("dialog", { name: /Navigation menu/i })).not.toBeInTheDocument();
    expect(getFooterWrapper().getAttribute("aria-hidden")).toBeNull();
    expect(getFooterWrapper().className).not.toContain("invisible");

    // Resize to 980x768 medium viewport (740–1179px): Queue opens slide-over drawer while PlayerBar stays visible
    act(() => {
      setWindowDimensions(980, 768);
      fireEvent(window, new Event("resize"));
    });
    await user.click(screen.getByRole("button", { name: /^Queue$/i }));
    expect(useEmifyStore.getState().mobileQueueOpen).toBe(true);
    expect(getFooterWrapper().getAttribute("aria-hidden")).toBeNull();
    expect(getFooterWrapper().className).not.toContain("invisible");

    // Widen to 1280x800 full desktop (>=1180px) -> persistent RightPane docks, mobileQueueOpen clears, PlayerBar stays visible
    act(() => {
      setWindowDimensions(1280, 800);
      fireEvent(window, new Event("resize"));
    });
    expect(useEmifyStore.getState().mobileQueueOpen).toBe(false);
    expect(getFooterWrapper().getAttribute("aria-hidden")).toBeNull();
    expect(getFooterWrapper().className).not.toContain("invisible");
  });

  it("7. ServerModal closes on Escape key", () => {
    useEmifyStore.getState().enterDemoMode();
    useEmifyStore.getState().setServerModalOpen(true);

    render(createElement(ServerModal));
    expect(screen.getByRole("dialog", { name: /Navidrome Server/i })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(useEmifyStore.getState().serverModalOpen).toBe(false);
    expect(screen.queryByRole("dialog", { name: /Navidrome Server/i })).not.toBeInTheDocument();
  });

  it("8. ContextMenu menu items and rating stars preserve >=44px touch classes below xl (no sm:min-h-[34px]/[28px])", () => {
    setWindowDimensions(768, 840);
    useEmifyStore.getState().enterDemoMode();

    render(
      createElement(ContextMenu, {
        state: { x: 40, y: 40, tracks: [DEMO_TRACKS[0]] },
        onClose: vi.fn(),
      })
    );

    const menuItems = screen.getAllByRole("menuitem");
    expect(menuItems.length).toBeGreaterThanOrEqual(5);
    for (const item of menuItems) {
      expect(item.className).toContain("min-h-[44px]");
      expect(item.className).toContain("xl:min-h-[34px]");
      expect(item.className).not.toContain("sm:min-h-[34px]");
    }

    for (const star of [1, 2, 3, 4, 5]) {
      const starBtn = screen.getByRole("button", { name: `Rate ${star} stars` });
      expect(starBtn.className).toContain("min-h-[44px]");
      expect(starBtn.className).toContain("min-w-[44px]");
      expect(starBtn.className).toContain("xl:min-h-[28px]");
      expect(starBtn.className).toContain("xl:min-w-[28px]");
      expect(starBtn.className).not.toContain("sm:min-h-[28px]");
      expect(starBtn.className).not.toContain("sm:min-w-[28px]");
    }
  });

  it("9. Medium viewport (foldable/iPad Mini/narrow browser) uses slide-over Queue above PlayerBar and centered-by-default NowPlayingOverlay", () => {
    setWindowDimensions(820, 900);
    useEmifyStore.getState().enterDemoMode();
    useEmifyStore.setState({
      currentTrack: DEMO_TRACKS[0],
      queue: DEMO_TRACKS.slice(0, 5),
      mobileQueueOpen: false,
      rightPaneOpen: true,
    });

    const { unmount } = render(createElement(App));
    // Slide-over Queue drawer starts closed so library gets 100% width
    expect(screen.queryByRole("dialog", { name: /Queue and Lyrics/i })).toBeNull();

    // Clicking Queue opens the slide-over drawer docked above PlayerBar (no duplicate transport)
    fireEvent.click(screen.getByRole("button", { name: /^Queue$/i }));
    expect(useEmifyStore.getState().mobileQueueOpen).toBe(true);
    expect(screen.getByRole("dialog", { name: /Queue and Lyrics/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Open Fullscreen Now Playing/i })).toBeNull();

    // Closing via the drawer's Close button closes cleanly
    fireEvent.click(screen.getByRole("button", { name: /^Close queue$/i }));
    expect(useEmifyStore.getState().mobileQueueOpen).toBe(false);
    expect(screen.queryByRole("dialog", { name: /Queue and Lyrics/i })).toBeNull();
    unmount();

    // NowPlayingOverlay on medium viewport opens centered by default, then splits 50/50 on demand
    useEmifyStore.setState({ nowPlayingOpen: true });
    const { container: npContainer, unmount: unmountNp } = render(createElement(NowPlayingOverlay));
    const dualGrid = npContainer.querySelector(".foldable-dual-grid");
    expect(dualGrid?.getAttribute("data-foldable-split")).toBe("false");
    expect(screen.queryByTestId("now-playing-right-pane")).toBeNull();

    // Tapping Lyrics opens the clean static side-by-side split column
    fireEvent.click(screen.getByRole("button", { name: /Open Lyrics/i }));
    expect(dualGrid?.getAttribute("data-foldable-split")).toBe("true");
    const rightPane = screen.getByTestId("now-playing-right-pane");
    expect(rightPane.className).not.toContain("fixed");

    // Collapsing returns to centered full-width CoverFlow
    fireEvent.click(screen.getByRole("button", { name: /Expand full-width 3D CoverFlow/i }));
    expect(dualGrid?.getAttribute("data-foldable-split")).toBe("false");
    expect(screen.queryByTestId("now-playing-right-pane")).toBeNull();
    unmountNp();
  });
});
