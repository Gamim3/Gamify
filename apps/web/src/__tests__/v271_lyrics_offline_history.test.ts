import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { KaraokeStage } from "../components/KaraokeStage";
import { audioEngine } from "../lib/audioEngine";
import { parseEnhancedLrc, parseLyricsAuto, parseTtmlLyrics } from "../lib/lyricsParser";
import { parseLyricsPlusResponse } from "../lib/lyricsPlusClient";
import {
  DEFAULT_GLOBAL_SHORTCUTS,
  getDesktopShellState,
  getNativeBridge,
  resetDesktopShellState,
  setDesktopShellState,
  type GamifyNativeBridge,
} from "../lib/nativeBridge";
import {
  clearOfflineCache,
  DEFAULT_AUTO_OFFLINE_CONFIG,
  evaluateAutoOfflineCandidates,
  listOfflineTracks,
  loadAutoOfflineConfig,
  saveAutoOfflineConfig,
} from "../lib/offlineCache";
import {
  clearPlayHistory,
  computeListeningDna,
  getPlayHistory,
  importExternalListeningHistory,
  parseLastFmCsv,
  parseSpotifyGdprJson,
  recordPlayEvent,
} from "../lib/playHistory";
import {
  copyLyricQuoteCardToClipboard,
  renderLyricQuoteCardDataUrl,
} from "../lib/recapCardExporter";
import { SubsonicClient } from "../lib/subsonic";
import { setActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";
import { SettingsView } from "../views/SettingsView";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: overrides.id ?? "tr-1",
    title: overrides.title ?? "Idol",
    artist: overrides.artist ?? "YOASOBI",
    album: overrides.album ?? "THE BOOK 3",
    durationSecs: overrides.durationSecs ?? 213,
    suffix: overrides.suffix ?? "flac",
    bpm: overrides.bpm ?? 166,
    genre: overrides.genre ?? "J-Pop",
    palette: overrides.palette ?? ["#4f46e5", "#1e1b4b", "#0b0c14"],
    source: overrides.source ?? "navidrome",
    ...overrides,
  };
}

describe("Wave 4 — Upgrade #14: Duet alignment, backing vocals & word tap-to-seek", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("parses TTML ttm:agent (v1/v2/duet/v1000), role='x-bg' backing vocals, inter-span spaces, and word startTimeSec", () => {
    const ttml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata">
  <head>
    <metadata>
      <ttm:agent xml:id="v1" type="person"/>
      <ttm:agent xml:id="v2" type="person"/>
      <ttm:agent xml:id="v3" type="group"/>
    </metadata>
  </head>
  <body>
    <div>
      <p begin="00:00:05.000" end="00:00:09.000" ttm:agent="v1">
        <span begin="00:00:05.000" end="00:00:06.200">Hello </span>
        <span begin="00:00:06.200" end="00:00:07.800">world</span>
        <span ttm:role="x-bg">
          <span begin="00:00:07.900" end="00:00:08.900">(ooh yeah)</span>
        </span>
      </p>
      <p begin="00:00:10.000" end="00:00:13.000" agent="v2">
        <span begin="00:00:10.000" end="00:00:11.500">Reply</span>
        <span begin="00:00:11.500" end="00:00:13.000">back</span>
      </p>
      <p begin="00:00:14.000" end="00:00:17.000" ttm:agent="v1000">Together chorus</p>
      <p begin="00:00:18.000" end="00:00:20.000" role="x-bg">Soft echo</p>
    </div>
  </body>
</tt>`;

    const lines = parseTtmlLyrics(ttml);
    expect(lines).toHaveLength(4);

    expect(lines[0].singer).toBe("v1");
    expect(lines[0].text).toBe("Hello world");
    expect(lines[0].words).toHaveLength(2);
    expect(lines[0].words?.[0].timeSec).toBeCloseTo(5.0, 2);
    expect(lines[0].words?.[0].startTimeSec).toBeCloseTo(5.0, 2);
    expect(lines[0].words?.[1].timeSec).toBeCloseTo(6.2, 2);
    expect(lines[0].words?.[1].startTimeSec).toBeCloseTo(6.2, 2);
    expect(lines[0].backgroundText).toBe("ooh yeah");
    expect(lines[0].backgroundWords?.[0].isBackground).toBe(true);
    expect(lines[0].backgroundWords?.[0].timeSec).toBeCloseTo(7.9, 2);
    expect(lines[0].backgroundWords?.[0].startTimeSec).toBeCloseTo(7.9, 2);

    // Inter-span DOM whitespace between <span>Reply</span> and <span>back</span> preserved
    expect(lines[1].singer).toBe("v2");
    expect(lines[1].text).toBe("Reply back");

    // Apple Music / KPoe standard v1000 chorus/ensemble agent maps to "duet" (not "v1")
    expect(lines[2].singer).toBe("duet");
    expect(lines[2].text).toBe("Together chorus");

    expect(lines[3].isBackground).toBe(true);
    expect(lines[3].text).toBe("Soft echo");

    // Fragment TTML without xmlns:ttm declaration also parses cleanly without parsererror
    const fragment = `<tt><body<div></div></body></tt>`;
    expect(parseTtmlLyrics(fragment)).toEqual([]);
    const nsStripped = `<tt><body><div><p begin="1.0s" end="3.0s" ttm:agent="v1000" ttm:role="x-bg">Chorus bg</p></div></body></tt>`;
    const nsParsed = parseTtmlLyrics(nsStripped);
    expect(nsParsed).toHaveLength(1);
    expect(nsParsed[0].singer).toBe("duet");
    expect(nsParsed[0].isBackground).toBe(true);
  });

  it("parses LRC v1:/v2:/duet: prefixes and backing cues without misclassifying titles/sections/repeats", () => {
    const lrc = [
      "[00:00.20]Idol (TV Size)",
      "[00:00.50](Instrumental)",
      "[00:00.80]Song Title (feat. Hatsune Miku)",
      "[00:01.00]v1: <00:01.00>Night <00:01.50>falls (fade away)",
      "[00:04.00]v2: Hold on tight (x2)",
      "[00:07.00]duet: We shine bright",
      "[00:10.00](whispering echoes)",
      "[00:14.00](Guitar Solo)",
    ].join("\n");

    const lines = parseEnhancedLrc(lrc);
    expect(lines).toHaveLength(8);

    // Title edition, section cues, feat. credits, and (x2) repeats are NOT misclassified as backing vocals
    expect(lines[0].text).toBe("Idol (TV Size)");
    expect(lines[0].backgroundText).toBeUndefined();
    expect(lines[0].isBackground).toBeUndefined();

    expect(lines[1].text).toBe("(Instrumental)");
    expect(lines[1].isBackground).toBeUndefined();

    expect(lines[2].text).toBe("Song Title (feat. Hatsune Miku)");
    expect(lines[2].backgroundText).toBeUndefined();

    // Genuine backing vocal phrase IS extracted cleanly
    expect(lines[3].singer).toBe("v1");
    expect(lines[3].text).toBe("Night falls");
    expect(lines[3].backgroundText).toBe("fade away");
    expect(lines[3].words?.[0].timeSec).toBeCloseTo(1.0, 2);
    expect(lines[3].words?.[1].timeSec).toBeCloseTo(1.5, 2);

    expect(lines[4].singer).toBe("v2");
    expect(lines[4].text).toBe("Hold on tight (x2)");
    expect(lines[4].backgroundText).toBeUndefined();

    expect(lines[5].singer).toBe("duet");
    expect(lines[6].isBackground).toBe(true);

    expect(lines[7].text).toBe("(Guitar Solo)");
    expect(lines[7].isBackground).toBeUndefined();
    expect(parseLyricsAuto(lrc)).toHaveLength(8);
  });

  it("maps KPoe / LyricsPlus JSON element.singer (v1/v2/v1000) and syllabus[].isBackground to singer and backgroundText", () => {
    const lines = parseLyricsPlusResponse({
      type: "Word",
      metadata: { source: "Apple", duration: 210 },
      lyrics: [
        {
          time: 10000,
          duration: 4000,
          text: "Police have got the choke hold (Oh-oh-oh)",
          element: { key: "L1", singer: "v1" },
          syllabus: [
            { time: 10000, duration: 500, text: "Police " },
            { time: 10500, duration: 500, text: "have " },
            { time: 11000, duration: 500, text: "got " },
            { time: 11500, duration: 500, text: "the " },
            { time: 12000, duration: 500, text: "choke " },
            { time: 12500, duration: 500, text: "hold " },
            { time: 13000, duration: 300, text: "(Oh-", isBackground: true },
            { time: 13300, duration: 300, text: "oh-", isBackground: true },
            { time: 13600, duration: 400, text: "oh)", isBackground: true },
          ],
        },
        {
          time: 15000,
          duration: 3000,
          text: "Reply right back",
          element: { key: "L2", singer: "v2" },
          syllabus: [
            { time: 15000, duration: 900, text: "Reply " },
            { time: 15900, duration: 900, text: "right " },
            { time: 16800, duration: 1200, text: "back" },
          ],
        },
        {
          time: 19000,
          duration: 3000,
          text: "We built this city",
          element: { key: "L3", singer: "v1000" },
          syllabus: [
            { time: 19000, duration: 700, text: "We " },
            { time: 19700, duration: 700, text: "built " },
            { time: 20400, duration: 700, text: "this " },
            { time: 21100, duration: 900, text: "city" },
          ],
        },
        {
          time: 23000,
          duration: 2000,
          text: "(Ooh yeah)",
          element: { key: "L4", singer: "v2" },
          syllabus: [
            { time: 23000, duration: 1000, text: "(Ooh ", isBackground: true },
            { time: 24000, duration: 1000, text: "yeah)", isBackground: true },
          ],
        },
      ],
    });

    expect(lines).toHaveLength(4);

    // Line 1: v1 lead + backing syllables extracted into backgroundText without duplicating in lead text
    expect(lines[0].singer).toBe("v1");
    expect(lines[0].text).toBe("Police have got the choke hold");
    expect(lines[0].words).toHaveLength(6);
    expect(lines[0].backgroundText).toBe("Oh-oh-oh");
    expect(lines[0].backgroundWords).toHaveLength(3);
    expect(lines[0].backgroundWords?.[0].isBackground).toBe(true);
    expect(lines[0].isBackground).toBeUndefined();

    // Line 2: v2 duet alignment
    expect(lines[1].singer).toBe("v2");
    expect(lines[1].text).toBe("Reply right back");

    // Line 3: v1000 chorus/ensemble maps to "duet"
    expect(lines[2].singer).toBe("duet");
    expect(lines[2].text).toBe("We built this city");

    // Line 4: whole-line background vocal
    expect(lines[3].singer).toBe("v2");
    expect(lines[3].isBackground).toBe(true);
    expect(lines[3].text).toBe("Ooh yeah");
    expect(lines[3].words).toHaveLength(2);
    expect(lines[3].words?.[0].isBackground).toBe(true);
  });

  it("word tap-to-seek stops propagation so parent line onClick/onKeyUp never overwrites seek to line start", () => {
    const seekSpy = vi.spyOn(audioEngine, "seek").mockImplementation(() => {});
    const track = makeTrack({ id: "tr-word-seek", durationSecs: 180 });
    const parsed = parseEnhancedLrc(
      "[00:10.00]<00:10.00>First <00:11.80>Second <00:13.40>Third"
    );

    useEmifyStore.setState({
      currentTrack: track,
      activeLyrics: parsed,
      currentTime: 10.2,
      duration: 180,
      lyricsOffsetSec: 0,
    });

    render(createElement(KaraokeStage));

    const wordSpans = screen.getAllByTestId("lyric-word-seek");
    expect(wordSpans).toHaveLength(3);

    // Click second word (11.8s): must seek ONLY to 11.8s, NOT bubble to line start (10.0s)
    fireEvent.click(wordSpans[1]);
    expect(seekSpy).toHaveBeenCalledTimes(1);
    expect(seekSpy).toHaveBeenLastCalledWith(11.8);

    // Keyboard Space keydown + keyup on third word (13.4s): must seek ONLY to 13.4s
    seekSpy.mockClear();
    fireEvent.keyDown(wordSpans[2], { key: " " });
    fireEvent.keyUp(wordSpans[2], { key: " " });
    expect(seekSpy).toHaveBeenCalledTimes(1);
    expect(seekSpy).toHaveBeenLastCalledWith(13.4);
  });

  it("renders duet lyrics with unified left alignment and distinct color-coded vocalist accent bars, while solo songs stay classic white with no border", () => {
    const track = makeTrack({ id: "tr-duet-ui", durationSecs: 180 });
    const duetLines = parseEnhancedLrc(
      [
        "[00:05.00]v1: First singer active line",
        "[00:10.00]v2: Second singer reply",
        "[00:15.00]duet: Singing together chorus",
      ].join("\n")
    );

    useEmifyStore.setState({
      currentTrack: track,
      activeLyrics: duetLines,
      currentTime: 6.0,
      duration: 180,
      lyricsOffsetSec: 0,
    });

    const { container, unmount } = render(createElement(KaraokeStage));

    const v1El = container.querySelector('[data-singer="v1"]') as HTMLElement | null;
    const v2El = container.querySelector('[data-singer="v2"]') as HTMLElement | null;
    const duetEl = container.querySelector('[data-singer="duet"]') as HTMLElement | null;

    expect(v1El).not.toBeNull();
    expect(v2El).not.toBeNull();
    expect(duetEl).not.toBeNull();

    // All lines stay cleanly left-aligned (no right/center jumping)
    for (const el of [v1El!, v2El!, duetEl!]) {
      expect(el.className).toContain("text-left");
      expect(el.className).not.toContain("text-right");
      expect(el.className).not.toContain("text-center");
      expect(el.className).not.toContain("justify-end");
      expect(el.className).not.toContain("justify-center");
      expect(el.className).toContain("border-l-2");
      expect(el.className).toContain("pl-3");
    }

    // Distinct color-coded vocalist styling
    expect(v1El!.className).toContain("border-violet-300");
    expect(v2El!.className).toContain("border-sky-400/60");
    expect(v2El!.className).toContain("text-sky-200/55");
    expect(duetEl!.className).toContain("border-amber-400/45");
    expect(duetEl!.className).toContain("text-amber-100/60");

    unmount();

    // Solo song: pure classic white with zero extra left accent bar
    const soloLines = parseEnhancedLrc(
      ["[00:05.00]Solo line one", "[00:10.00]Solo line two"].join("\n")
    );
    useEmifyStore.setState({
      currentTrack: track,
      activeLyrics: soloLines,
      currentTime: 6.0,
      duration: 180,
      lyricsOffsetSec: 0,
    });

    const { container: soloContainer } = render(createElement(KaraokeStage));
    const soloLine = soloContainer.querySelector('[data-singer="v1"]') as HTMLElement | null;
    expect(soloLine).not.toBeNull();
    expect(soloLine!.className).toContain("text-left");
    expect(soloLine!.className).not.toContain("border-l-2");
  });
});

describe("Wave 4 — Upgrades #15 & #16: Desktop Mini-Player, Global Star Hotkey & Root Floating Lyric Bar", () => {
  const win = window as unknown as {
    __GAMIFY_NATIVE__?: GamifyNativeBridge;
    __TAURI_INTERNALS__?: { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
  };

  afterEach(() => {
    cleanup();
    resetDesktopShellState();
    delete win.__GAMIFY_NATIVE__;
    delete win.__TAURI_INTERNALS__;
    vi.restoreAllMocks();
  });

  it("exposes CommandOrControl+Alt+S default hotkey and routes Tauri desktop IPC commands", async () => {
    expect(DEFAULT_GLOBAL_SHORTCUTS.starTrack).toBe("CommandOrControl+Alt+S");

    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "desktop_set_mini_player") {
        return { enabled: Boolean(args?.enabled), alwaysOnTop: true };
      }
      if (cmd === "desktop_update_global_shortcuts") {
        return { ok: true, registered: { starTrack: true } };
      }
      if (cmd === "floating_lyric_set_open") {
        return { open: Boolean(args?.open), clickThrough: Boolean(args?.clickThrough) };
      }
      if (cmd === "floating_lyric_push_frame") {
        return undefined;
      }
      return null;
    });

    win.__TAURI_INTERNALS__ = { invoke: invokeMock };
    const bridge = getNativeBridge();
    expect(bridge.isDesktop).toBe(true);

    const miniRes = await bridge.setMiniPlayerMode?.(true, { alwaysOnTop: true });
    expect(miniRes).toEqual({ enabled: true, alwaysOnTop: true });
    expect(getDesktopShellState().miniPlayerMode).toBe(true);

    const shortcutRes = await bridge.updateGlobalShortcuts?.({
      starTrack: "CommandOrControl+Alt+S",
    });
    expect(shortcutRes?.ok).toBe(true);

    const floatRes = await bridge.setFloatingLyricOpen?.(true, { clickThrough: false });
    expect(floatRes).toEqual({ open: true, clickThrough: false });
    expect(getDesktopShellState().floatingLyricOpen).toBe(true);

    await bridge.pushFloatingLyricFrame?.({
      lineText: "夜に駆ける",
      romajiText: "yoru ni kakeru",
      isPlaying: true,
    });
    expect(invokeMock).toHaveBeenCalledWith(
      "floating_lyric_push_frame",
      expect.objectContaining({
        frame: expect.objectContaining({
          lineText: "夜に駆ける",
          romajiText: "yoru ni kakeru",
        }),
      })
    );
  });

  it("streams floating lyrics from App root when NowPlayingOverlay is closed, handles Global Star IPC, and renders 380×156 Mini-Player", async () => {
    let mediaCmdCallback: ((payload: { action: string; [k: string]: unknown }) => void) | null =
      null;
    const pushFrameMock = vi.fn(async () => {});
    const showNotifMock = vi.fn(async () => {});
    const setMiniMock = vi.fn(async (enabled: boolean) => ({ enabled, alwaysOnTop: true }));

    win.__GAMIFY_NATIVE__ = {
      platform: "electron",
      isDesktop: true,
      window: {
        minimize: vi.fn(async () => {}),
        toggleMaximize: vi.fn(async () => false),
        close: vi.fn(async () => {}),
        startDragging: vi.fn(async () => {}),
        setTitle: vi.fn(async () => {}),
      },
      discordRpc: {
        update: vi.fn(async () => ({ mode: "tauri_ipc" as const, connected: false })),
        clear: vi.fn(async () => {}),
        status: vi.fn(async () => ({ mode: "tauri_ipc" as const, connected: false })),
      },
      offlineFs: { available: false },
      companionSidecar: { available: false },
      desktop: {
        onMediaCommand: (cb) => {
          mediaCmdCallback = cb;
          return () => {
            mediaCmdCallback = null;
          };
        },
        setMiniPlayerMode: setMiniMock,
        pushFloatingLyricFrame: pushFrameMock,
        showOsNotification: showNotifMock,
        setFloatingLyricOpen: vi.fn(async (open: boolean) => ({ open, clickThrough: false })),
        updateGlobalShortcuts: vi.fn(async () => ({ ok: true, registered: { starTrack: true } })),
      },
    };

    const track = makeTrack({
      id: "root-star-track",
      title: "よるに",
      artist: "YOASOBI",
      starred: false,
    });

    useEmifyStore.setState({
      sessionStatus: "demo",
      hydratingSession: false,
      nowPlayingOpen: false, // NowPlayingOverlay & KaraokeStage are CLOSED!
      currentTrack: track,
      tracks: [track],
      queue: [track],
      queueIndex: 0,
      activeLyrics: [{ timeSec: 2, text: "よるに" }],
      lyricsOverlayMode: "romanized",
      currentTime: 3,
      duration: 180,
      isPlaying: false,
    });

    setDesktopShellState({ floatingLyricOpen: true });

    render(createElement(App));

    // 1. Even with NowPlayingOverlay closed, App root pushes synced lyric + offline Romaji frame!
    await waitFor(() => {
      expect(pushFrameMock).toHaveBeenCalledWith(
        expect.objectContaining({
          lineText: "よるに",
          romajiText: "yoruni",
        })
      );
    });

    // 2. Global Star Hotkey IPC ("star_current_track") toggles star on active track from root!
    expect(mediaCmdCallback).not.toBeNull();
    act(() => {
      mediaCmdCallback?.({ action: "star_current_track" });
    });
    expect(useEmifyStore.getState().currentTrack?.starred).toBe(true);
    expect(showNotifMock).toHaveBeenCalledWith("Gamify", expect.stringContaining("Starred"));

    // 3. Activating miniPlayerMode renders dedicated 380×156 Mini-Player shell in App.tsx
    act(() => {
      mediaCmdCallback?.({ action: "mini_player_changed", enabled: true });
    });
    const miniShell = await screen.findByTestId("desktop-mini-player");
    expect(miniShell).toBeInTheDocument();
    expect(miniShell.textContent).toContain("よるに");

    // Expand button restores normal mode
    fireEvent.click(screen.getByTestId("mini-player-expand-btn"));
    await waitFor(() => {
      expect(setMiniMock).toHaveBeenCalledWith(false, undefined);
    });
  });

  it("exposes Desktop Mini-Player, Floating Lyrics, Global Star Hotkey, and Auto-Offline controls in SettingsView", () => {
    render(createElement(SettingsView, { forceDesktop: true }));
    expect(screen.getByTestId("settings-smart-auto-offline")).toBeInTheDocument();
    expect(screen.getByTestId("auto-offline-opus-toggle")).toBeInTheDocument();
    expect(screen.getByTestId("settings-desktop-shell")).toBeInTheDocument();
    const starInput = screen.getByTestId("settings-global-star-hotkey") as HTMLInputElement;
    expect(starInput.value).toBe("CommandOrControl+Alt+S");
  });
});

describe("Wave 4 — Upgrade #17: Frosted-Glass Lyric Quote PNG Card Export (1080×1350 + Tainted Canvas Guard)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders a 1080×1350 PNG data URI with quote lines, Romaji, and translation", async () => {
    const fakeCtx = {
      createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      fillRect: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn((txt: string) => ({ width: txt.length * 20 })),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      closePath: vi.fn(),
      roundRect: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn(),
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      font: "",
    };

    const origCreate = document.createElement.bind(document);
    let capturedWidth = 0;
    let capturedHeight = 0;
    const createSpy = vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") {
        const fakeCanvas = {
          _w: 0,
          _h: 0,
          get width() {
            return this._w;
          },
          set width(v: number) {
            this._w = v;
            capturedWidth = v;
          },
          get height() {
            return this._h;
          },
          set height(v: number) {
            this._h = v;
            capturedHeight = v;
          },
          getContext: () => fakeCtx,
          toDataURL: () => "data:image/png;base64,FAKE_QUOTE_PNG",
        };
        return fakeCanvas as unknown as HTMLCanvasElement;
      }
      return origCreate(tag);
    }) as typeof document.createElement);

    const dataUrl = await renderLyricQuoteCardDataUrl({
      title: "夜に駆ける",
      artist: "YOASOBI",
      album: "THE BOOK",
      palette: ["#7c3aed", "#1e1b4b", "#090a12"],
      lines: [
        {
          text: "沈むように溶けてゆくように",
          romanization: "shizumu you ni tokete yuku you ni",
          translation: "As if sinking, as if melting away",
        },
        {
          text: "二人だけの空が広がる夜に",
          romanization: "futari dake no sora ga hirogaru yoru ni",
        },
      ],
      includeRomanization: true,
      includeTranslation: true,
      codecBadge: "flac",
      bpm: 130,
    });

    expect(dataUrl).toBe("data:image/png;base64,FAKE_QUOTE_PNG");
    expect(capturedWidth).toBe(1080);
    expect(capturedHeight).toBe(1350);
    expect(fakeCtx.fillText).toHaveBeenCalledWith("GAMIFY", 116, 1236);
    expect(fakeCtx.fillText).toHaveBeenCalledWith("LYRIC QUOTE CARD", 802, 1236);
    createSpy.mockRestore();
  });

  it("falls back cleanly to AmbientMesh gradient poster when cross-origin cover art taints canvas (never throws SecurityError)", async () => {
    const origImage = globalThis.Image;
    class TaintingMockImage {
      crossOrigin: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_val: string) {
        setTimeout(() => this.onload?.(), 0);
      }
    }
    globalThis.Image = TaintingMockImage as unknown as typeof Image;

    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") {
        let tainted = false;
        const ctx = {
          createLinearGradient: () => ({ addColorStop: () => {} }),
          createRadialGradient: () => ({ addColorStop: () => {} }),
          fillRect: () => {},
          fillText: () => {},
          measureText: (txt: string) => ({ width: txt.length * 16 }),
          beginPath: () => {},
          moveTo: () => {},
          lineTo: () => {},
          quadraticCurveTo: () => {},
          closePath: () => {},
          roundRect: () => {},
          fill: () => {},
          stroke: () => {},
          save: () => {},
          restore: () => {},
          clip: () => {},
          drawImage: () => {
            tainted = true;
          },
          fillStyle: "",
          strokeStyle: "",
          lineWidth: 1,
          font: "",
        };
        return {
          width: 0,
          height: 0,
          getContext: () => ctx,
          toDataURL: () => {
            if (tainted) {
              throw new DOMException("Tainted canvases may not be exported.", "SecurityError");
            }
            return "data:image/png;base64,UNTAINTED_MESH_FALLBACK";
          },
          toBlob: (cb: (b: Blob | null) => void) => {
            if (tainted) {
              throw new DOMException("Tainted canvases may not be exported.", "SecurityError");
            }
            cb(new Blob(["png"], { type: "image/png" }));
          },
        } as unknown as HTMLCanvasElement;
      }
      return origCreate(tag);
    }) as typeof document.createElement);

    try {
      const dataUrl = await renderLyricQuoteCardDataUrl({
        title: "Idol",
        artist: "YOASOBI",
        coverArtUrl: "https://cdn-without-cors.example.com/cover.jpg",
        palette: ["#7c3aed", "#1e1b4b", "#090a12"],
        lines: [{ text: "無敵の笑顔で荒らすメディア" }],
      });
      expect(dataUrl).toBe("data:image/png;base64,UNTAINTED_MESH_FALLBACK");

      // Clipboard export also recovers cleanly without throwing SecurityError
      const writeMock = vi.fn(async () => {});
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { write: writeMock },
      });
      (globalThis as unknown as { ClipboardItem?: unknown }).ClipboardItem = class {
        constructor(public items: Record<string, Blob>) {}
      };

      const copied = await copyLyricQuoteCardToClipboard({
        title: "Idol",
        artist: "YOASOBI",
        coverArtUrl: "https://cdn-without-cors.example.com/cover.jpg",
        lines: [{ text: "無敵の笑顔で荒らすメディア" }],
      });
      expect(copied).toBe(true);
      expect(writeMock).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.Image = origImage;
    }
  });
});

describe("Wave 4 — Upgrade #18: Smart Auto-Offline Rules & Opus 160 kbps Store Sync Wiring", () => {
  beforeEach(async () => {
    localStorage.clear();
    await clearOfflineCache();
  });

  afterEach(() => {
    setActiveSubsonicClient(null);
    vi.restoreAllMocks();
  });

  it("builds format=opus&maxBitRate=160 for opus_160 offline cache and download.view for original", () => {
    const client = new SubsonicClient({
      navidromeUrl: "https://music.example.com",
      username: "demo",
      password: "secret",
    });

    const opusUrl = client.getOfflineCacheUrl("song-42", "opus_160");
    expect(opusUrl).toContain("/rest/stream.view?");
    expect(opusUrl).toContain("id=song-42");
    expect(opusUrl).toContain("format=opus");
    expect(opusUrl).toContain("maxBitRate=160");

    const origUrl = client.getOfflineCacheUrl("song-42", "original");
    expect(origUrl).toContain("/rest/download.view?");
    expect(origUrl).toContain("id=song-42");
  });

  it("evaluates starred + smart playlist rules, blocks cellular when wifiOnly, and respects budget", () => {
    const saved = saveAutoOfflineConfig({
      autoSyncStarred: true,
      autoSyncSmartPlaylistIds: ["sp-chill"],
      wifiOnly: true,
      cacheFormat: "opus_160",
      maxAutoOfflineGb: 1,
    });
    expect(loadAutoOfflineConfig()).toEqual(saved);

    const t1 = makeTrack({ id: "t1", starred: true, durationSecs: 200 });
    const t2 = makeTrack({ id: "t2", starred: false, durationSecs: 200 });
    const t3 = makeTrack({ id: "t3", starred: true, durationSecs: 200 });

    const cellularBlocked = evaluateAutoOfflineCandidates({
      config: saved,
      allTracks: [t1, t2, t3],
      smartPlaylistTracksById: { "sp-chill": [t2] },
      cachedTrackIds: new Set(["t3"]),
      currentOfflineBytes: 0,
      isWifi: false,
    });
    expect(cellularBlocked.allowed).toBe(false);
    expect(cellularBlocked.reason).toBe("cellular_blocked");

    const wifiAllowed = evaluateAutoOfflineCandidates({
      config: saved,
      allTracks: [t1, t2, t3],
      smartPlaylistTracksById: { "sp-chill": [t2] },
      cachedTrackIds: new Set(["t3"]),
      currentOfflineBytes: 0,
      isWifi: true,
    });
    expect(wifiAllowed.allowed).toBe(true);
    expect(wifiAllowed.cachedCodec).toBe("opus");
    expect(wifiAllowed.candidates.map((t) => t.id)).toEqual(["t1", "t2"]);

    expect(DEFAULT_AUTO_OFFLINE_CONFIG.wifiOnly).toBe(true);
  });

  it("wires updateAutoOfflineConfig & runSmartAutoOfflineSync in offlineSlice to fetch Opus 160k streams", async () => {
    const client = new SubsonicClient({
      navidromeUrl: "https://music.example.com",
      username: "demo",
      password: "secret",
    });
    setActiveSubsonicClient(client);

    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      if (url.includes("getStarred2.view")) {
        return new Response(
          JSON.stringify({ "subsonic-response": { status: "ok", starred2: { song: [] } } }),
          { status: 200 }
        );
      }
      return new Response(new Blob(["opus-audio-bytes"], { type: "audio/ogg" }), { status: 200 });
    });

    const starredTrack = makeTrack({
      id: "auto-opus-1",
      title: "Racing Into The Night",
      starred: true,
      source: "navidrome",
    });
    const unstarredTrack = makeTrack({
      id: "auto-opus-2",
      title: "Unstarred",
      starred: false,
      source: "navidrome",
    });

    useEmifyStore.setState({
      sessionStatus: "authenticated",
      serverConfig: {
        navidromeUrl: "https://music.example.com",
        username: "demo",
        password: "secret",
        demoMode: false,
      },
      tracks: [starredTrack, unstarredTrack],
      offlineTrackIds: [],
      downloadingIds: {},
    });

    await useEmifyStore.getState().updateAutoOfflineConfig({
      autoSyncStarred: true,
      cacheFormat: "opus_160",
      wifiOnly: false,
      maxAutoOfflineGb: 2,
    });

    const streamFetch = requestedUrls.find((u) => u.includes("id=auto-opus-1"));
    expect(streamFetch).toBeDefined();
    expect(streamFetch).toContain("/rest/stream.view?");
    expect(streamFetch).toContain("format=opus");
    expect(streamFetch).toContain("maxBitRate=160");
    expect(requestedUrls.some((u) => u.includes("id=auto-opus-2"))).toBe(false);

    expect(useEmifyStore.getState().offlineTrackIds).toContain("auto-opus-1");
    const cached = await listOfflineTracks();
    const savedTrack = cached.tracks.find((t) => t.id === "auto-opus-1") as
      | (Track & { cachedCodec?: string })
      | undefined;
    expect(savedTrack?.cachedCodec).toBe("opus");
  });
});

describe("Wave 4 — Upgrade #19: Spotify GDPR JSON & Last.fm CSV History Importer (O(1) High-Speed)", () => {
  beforeEach(() => {
    localStorage.clear();
    clearPlayHistory();
  });

  it("parses Spotify GDPR JSON (>=30s), Last.fm CSV, matches cross-script aliases, and dedupes ±10s", async () => {
    const catalog: Track[] = [
      makeTrack({
        id: "cat-yoasobi-idol",
        title: "Idol",
        artist: "YOASOBI",
        album: "THE BOOK 3",
        bpm: 166,
        genre: "J-Pop",
        suffix: "flac",
      }),
      makeTrack({
        id: "cat-daft-one-more-time",
        title: "One More Time",
        artist: "Daft Punk",
        album: "Discovery",
        bpm: 123,
        genre: "Electronic",
        suffix: "flac",
      }),
    ];

    // Pre-existing play at 2025-05-01T12:00:00Z for Daft Punk (within ±10s of Spotify row below)
    const existingTs = Date.parse("2025-05-01T12:00:00Z");
    recordPlayEvent(catalog[1], existingTs);

    const spotifyJson = JSON.stringify([
      // Cross-script artist alias: ヨアソビ -> YOASOBI
      {
        ts: "2025-05-01T10:15:00Z",
        ms_played: 213000,
        master_metadata_track_name: "Idol",
        master_metadata_album_artist_name: "ヨアソビ",
        master_metadata_album_album_name: "THE BOOK 3",
      },
      // Short skip (<30s) should be filtered
      {
        ts: "2025-05-01T10:20:00Z",
        ms_played: 12000,
        master_metadata_track_name: "Idol",
        master_metadata_album_artist_name: "YOASOBI",
        master_metadata_album_album_name: "THE BOOK 3",
      },
      // Duplicate within ±10s of existingTs (+5s) -> should be deduped
      {
        ts: "2025-05-01T12:00:05Z",
        ms_played: 320000,
        master_metadata_track_name: "One More Time",
        master_metadata_album_artist_name: "Daft Punk",
        master_metadata_album_album_name: "Discovery",
      },
      // Historical unmatched track (still preserved for DNA/Lookbacks)
      {
        ts: "2025-05-01T23:30:00Z",
        ms_played: 245000,
        master_metadata_track_name: "Midnight Mirage",
        master_metadata_album_artist_name: "Archive Synth",
        master_metadata_album_album_name: "Neon Tape",
      },
    ]);

    const lastFmCsv = [
      "uts,utc_time,artist,album,track",
      `1746187200,"02 May 2025, 12:00","Daft Punk","Discovery","One More Time"`,
    ].join("\n");

    expect(parseSpotifyGdprJson(spotifyJson).filteredShortPlays).toBe(1);
    expect(parseLastFmCsv(lastFmCsv).plays).toHaveLength(1);

    const summary = await importExternalListeningHistory(
      [
        { name: "Streaming_History_Audio_2025.json", content: spotifyJson },
        { name: "lastfm_export.csv", content: lastFmCsv },
      ],
      catalog
    );

    expect(summary.totalParsed).toBe(4);
    expect(summary.filteredShortPlays).toBe(1);
    expect(summary.dedupedSkippedCount).toBe(1);
    expect(summary.matchedCatalogCount).toBe(2); // YOASOBI (via ヨアソビ) + Daft Punk (Last.fm)
    expect(summary.unmatchedHistoricalCount).toBe(1);
    expect(summary.importedCount).toBe(3);
    expect(summary.sources).toEqual(["spotify_gdpr", "lastfm_csv"]);

    const history = getPlayHistory();
    expect(history).toHaveLength(4); // 1 existing + 3 imported
    expect(history.some((e) => e.trackId === "cat-yoasobi-idol" && e.bpm === 166)).toBe(true);

    const dna = computeListeningDna(history);
    expect(dna.totalPlays).toBe(4);
    expect(dna.bpmSweetSpot).not.toBeNull();
  });

  it("imports 10,000 Spotify GDPR rows against a 2,000-track catalog in < 300 ms via O(1) indexing & bucket dedupe", async () => {
    const catalog: Track[] = Array.from({ length: 2000 }, (_, i) =>
      makeTrack({
        id: `cat-${i}`,
        title: `Catalog Song ${i}`,
        artist: `Artist ${i % 250}`,
        album: `Album ${i % 400}`,
        bpm: 110 + (i % 50),
      })
    );

    const baseMs = Date.parse("2024-01-01T00:00:00Z");
    const rows = Array.from({ length: 10_000 }, (_, i) => {
      // Every 10th row is a ±5s duplicate of the previous row to stress-test O(1) bucket dedupe
      const isDup = i > 0 && i % 10 === 0;
      const effectiveIdx = isDup ? i - 1 : i;
      const tsIso = new Date(baseMs + effectiveIdx * 180_000 + (isDup ? 5_000 : 0)).toISOString();
      const inCatalog = effectiveIdx % 2 === 0;
      const trackNum = effectiveIdx % 2000;
      return {
        ts: tsIso,
        ms_played: 195_000,
        master_metadata_track_name: inCatalog
          ? `Catalog Song ${trackNum}`
          : `Archive Song ${effectiveIdx % 500}`,
        master_metadata_album_artist_name: inCatalog
          ? `Artist ${trackNum % 250}`
          : `External Artist ${effectiveIdx % 120}`,
        master_metadata_album_album_name: "History Album",
      };
    });
    const rawJson = JSON.stringify(rows);

    const t0 = performance.now();
    const summary = await importExternalListeningHistory(
      [{ name: "Streaming_History_Audio_10k.json", content: rawJson }],
      catalog
    );
    const elapsedMs = performance.now() - t0;

    expect(summary.totalParsed).toBe(10_000);
    expect(summary.dedupedSkippedCount).toBe(999);
    expect(summary.importedCount).toBe(9_001);
    expect(summary.matchedCatalogCount).toBeGreaterThan(4_000);
    expect(elapsedMs).toBeLessThan(300);
  });
});
