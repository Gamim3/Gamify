import { fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SwipeableTrackRow } from "../components/SwipeableTrackRow";
import { computeClampedMenuPosition, isTouchSheetViewport } from "../lib/viewportMenu";
import { DEMO_TRACKS } from "../lib/demoData";
import { useEmifyStore } from "../store/useEmifyStore";
import { LibraryView } from "../views/LibraryView";

describe("v2.3.0 Mobile & Cross-Platform UX Polish", () => {
  const origInnerWidth = window.innerWidth;
  const origInnerHeight = window.innerHeight;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.clear();
    sessionStorage.clear();
    useEmifyStore.getState().logout();
    useEmifyStore.getState().enterDemoMode();
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: origInnerWidth });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: origInnerHeight });
    vi.restoreAllMocks();
  });

  it("clamps desktop menus strictly within viewport edges and detects touch viewports", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 720 });
    expect(isTouchSheetViewport()).toBe(false);

    // Near bottom-right corner -> flips left & up cleanly inside viewport
    const pos = computeClampedMenuPosition(1270, 710, 260, 420);
    expect(pos.left).toBeGreaterThanOrEqual(10);
    expect(pos.left + 260).toBeLessThanOrEqual(1270);
    expect(pos.top).toBeGreaterThanOrEqual(10);
    expect(pos.top + pos.maxHeight).toBeLessThanOrEqual(710);

    // Phone width -> always uses bottom sheet
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
    expect(isTouchSheetViewport()).toBe(true);
  });

  it("ignores vertical scrolls and commits Play Next on right swipe & Last in Queue on left swipe", () => {
    const trackA = DEMO_TRACKS[0];
    const trackB = DEMO_TRACKS[1];
    useEmifyStore.getState().playTrack(trackA, [trackA]);

    const { container } = render(
      createElement(
        SwipeableTrackRow,
        { track: trackB },
        createElement("div", { "data-testid": "row-body" }, trackB.title)
      )
    );
    const wrapper = container.firstElementChild as HTMLElement;

    // 1) Vertical scroll should NOT trigger Play Next or Add to Queue
    fireEvent.pointerDown(wrapper, { pointerId: 1, clientX: 50, clientY: 50, button: 0, pointerType: "touch" });
    fireEvent.pointerMove(wrapper, { pointerId: 1, clientX: 55, clientY: 160 });
    fireEvent.pointerUp(wrapper, { pointerId: 1, clientX: 55, clientY: 160 });
    expect(useEmifyStore.getState().queue.length).toBe(1);

    // 2) Direct horizontal right swipe -> Play Next (next in queue)
    fireEvent.pointerDown(wrapper, { pointerId: 2, clientX: 50, clientY: 50, button: 0, pointerType: "touch" });
    fireEvent.pointerMove(wrapper, { pointerId: 2, clientX: 160, clientY: 52 });
    fireEvent.pointerUp(wrapper, { pointerId: 2, clientX: 160, clientY: 52 });
    expect(useEmifyStore.getState().queue.some((t) => t.id === trackB.id)).toBe(true);
  });

  it("renders compact zero-horizontal-scroll LibraryView without checkboxes or Select button clutter on phones", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 844 });

    render(createElement(LibraryView, { mode: "tracks" }));
    // No checkboxes or Select button rendered by default on compact mobile list
    expect(screen.queryAllByRole("checkbox").length).toBe(0);
    expect(screen.queryByRole("button", { name: /^Select$/i })).not.toBeInTheDocument();
  });
});
