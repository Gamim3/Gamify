import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyMaterialYouTheme,
  consumePendingAndroidDeepLink,
  parseGamifyDeepLink,
  registerAndroidBackHandler,
  setAndroidSystemBarAppearance,
  shareNativeContent,
  subscribeAndroidDeepLinks,
  subscribeAndroidPip,
} from "../lib/androidSystemBridge";

describe("androidSystemBridge", () => {
  beforeEach(() => {
    window.GamifyAndroidSystem = undefined;
    window.__GAMIFY_PENDING_DEEP_LINK__ = undefined;
    window.__GAMIFY_HANDLE_BACK__ = undefined;
    document.documentElement.removeAttribute("data-gamify-material-you");
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses supported gamify:// deep links and rejects invalid schemes", () => {
    expect(parseGamifyDeepLink("gamify://now-playing")).toEqual({ type: "now-playing" });
    expect(parseGamifyDeepLink("gamify://search")).toEqual({ type: "search" });
    expect(parseGamifyDeepLink("gamify://favorites")).toEqual({ type: "favorites" });
    expect(parseGamifyDeepLink("gamify://album/alb-123")).toEqual({
      type: "album",
      id: "alb-123",
    });
    expect(parseGamifyDeepLink("gamify://artist/Daft%20Punk")).toEqual({
      type: "artist",
      id: "Daft Punk",
    });
    expect(parseGamifyDeepLink("gamify://playlist/pl-42")).toEqual({
      type: "playlist",
      id: "pl-42",
    });
    expect(
      parseGamifyDeepLink("gamify://ingest?url=https%3A%2F%2Fyoutu.be%2Fabc")
    ).toEqual({
      type: "ingest",
      url: "https://youtu.be/abc",
    });
    expect(parseGamifyDeepLink("https://example.com")).toBeNull();
    expect(parseGamifyDeepLink("")).toBeNull();
  });

  it("consumes cold-start deep links and delivers live gamify:deeplink events", () => {
    window.GamifyAndroidSystem = {
      consumePendingDeepLink: () => "gamify://favorites",
    };
    const received: unknown[] = [];
    const unsub = subscribeAndroidDeepLinks((link) => received.push(link));

    expect(received).toEqual([{ type: "favorites" }]);

    window.dispatchEvent(
      new CustomEvent("gamify:deeplink", { detail: { route: "gamify://search" } })
    );
    expect(received).toEqual([{ type: "favorites" }, { type: "search" }]);
    unsub();
  });

  it("consumes fallback window pending deep link when native interface is absent", () => {
    window.__GAMIFY_PENDING_DEEP_LINK__ = "gamify://queue";
    expect(consumePendingAndroidDeepLink()).toEqual({ type: "queue" });
    expect(window.__GAMIFY_PENDING_DEEP_LINK__).toBeUndefined();
  });

  it("applies and clears Material You CSS tokens cleanly", () => {
    window.GamifyAndroidSystem = {
      getMaterialYouTokens: () =>
        JSON.stringify({
          supported: true,
          primary: "#D0BCFF",
          surface: "#141218",
          onSurface: "#E6E1E5",
        }),
    };

    expect(applyMaterialYouTheme(true)).toBe(true);
    expect(document.documentElement.getAttribute("data-gamify-material-you")).toBe("true");
    expect(document.documentElement.style.getPropertyValue("--gamify-mu-primary")).toBe("#D0BCFF");

    expect(applyMaterialYouTheme(false)).toBe(false);
    expect(document.documentElement.getAttribute("data-gamify-material-you")).toBeNull();
    expect(document.documentElement.style.getPropertyValue("--gamify-mu-primary")).toBe("");
  });

  it("delegates shareNativeContent and setAndroidSystemBarAppearance to Android bridge when available", async () => {
    const shareSpy = vi.fn();
    const barSpy = vi.fn();
    window.GamifyAndroidSystem = { shareContent: shareSpy, setSystemBarAppearance: barSpy };
    const ok = await shareNativeContent({
      title: "Midnight City",
      text: "Listen on Gamify",
      url: "https://emify.dev/share/1",
    });
    expect(ok).toBe(true);
    expect(shareSpy).toHaveBeenCalledWith(
      "Midnight City",
      "Listen on Gamify",
      "https://emify.dev/share/1"
    );
    setAndroidSystemBarAppearance(true);
    expect(barSpy).toHaveBeenCalledWith(true);
  });

  it("tracks PiP mode changes and registers Predictive Back handler", () => {
    const states: boolean[] = [];
    const unsubPip = subscribeAndroidPip((active) => states.push(active));
    window.dispatchEvent(new CustomEvent("gamify:pip", { detail: { active: true } }));
    window.dispatchEvent(new CustomEvent("gamify:pip", { detail: { active: false } }));
    expect(states).toEqual([true, false]);
    unsubPip();

    const unsubBack = registerAndroidBackHandler(() => true);
    expect(window.__GAMIFY_HANDLE_BACK__?.()).toBe(true);
    unsubBack();
    expect(window.__GAMIFY_HANDLE_BACK__).toBeUndefined();
  });
});
