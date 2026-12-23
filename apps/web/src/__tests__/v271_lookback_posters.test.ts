import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LOOKBACK_POSTER_THEMES,
  POSTER_HEIGHT,
  POSTER_WIDTH,
  downloadLookbackPosterPng,
  downloadLookbackSlidePng,
  loadImageSafe,
  renderLookbackPosterToCanvas,
  renderLookbackSlideToCanvas,
  type LookbackPosterData,
  type LookbackPosterThemeId,
  type LookbackSlideSnapshotData,
} from "../lib/lookbackPosterRenderer";

interface MockCtxRecord {
  ctx: CanvasRenderingContext2D;
  fillTexts: string[];
  drawImageCalls: number;
  fillRectCalls: number;
  arcCalls: number;
}

function createMockCanvasContext(): MockCtxRecord {
  const fillTexts: string[] = [];
  let drawImageCalls = 0;
  let fillRectCalls = 0;
  let arcCalls = 0;

  const makeGradient = () => ({
    addColorStop: vi.fn(),
  });

  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    globalAlpha: 1,
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    roundRect: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    arc: vi.fn(() => {
      arcCalls++;
    }),
    fillRect: vi.fn(() => {
      fillRectCalls++;
    }),
    fillText: vi.fn((text: string) => {
      fillTexts.push(String(text));
    }),
    drawImage: vi.fn(() => {
      drawImageCalls++;
    }),
    measureText: vi.fn((text: string) => ({
      width: String(text).length * 11,
    })),
    createLinearGradient: vi.fn(() => makeGradient()),
    createRadialGradient: vi.fn(() => makeGradient()),
  } as unknown as CanvasRenderingContext2D;

  return {
    ctx,
    fillTexts,
    get drawImageCalls() {
      return drawImageCalls;
    },
    get fillRectCalls() {
      return fillRectCalls;
    },
    get arcCalls() {
      return arcCalls;
    },
  };
}

function createMockCanvas(ctx: CanvasRenderingContext2D) {
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ctx),
    toBlob: vi.fn((cb: (blob: Blob | null) => void) => {
      cb(new Blob(["png-bytes"], { type: "image/png" }));
    }),
    toDataURL: vi.fn(() => "data:image/png;base64,iVBORw0KGgo="),
  } as unknown as HTMLCanvasElement;
  return canvas;
}

function makePosterData(overrides: Partial<LookbackPosterData> = {}): LookbackPosterData {
  return {
    periodLabel: "Last 30 Days",
    seasonName: "Winter 2026",
    totalMinutes: 1420,
    totalHours: 24,
    totalDays: 1.0,
    totalPlays: 382,
    uniqueArtists: 47,
    streakDays: 12,
    avgBpm: 126,
    losslessPct: 78,
    topCamelotKey: "8A",
    personaTitle: "Midnight Audiophile",
    personaTagline: "Late-night lossless sessions with high harmonic cohesion.",
    topArtist: {
      name: "Hatsune Miku",
      plays: 64,
      minutes: 248,
      coverArtUrl: "https://cdn.example.com/art/miku.jpg",
    },
    topArtists: [
      { name: "Hatsune Miku", plays: 64, minutes: 248, coverArtUrl: "https://cdn.example.com/art/miku.jpg" },
      { name: "YOASOBI", plays: 45, minutes: 170 },
      { name: "Daft Punk", plays: 38, minutes: 162 },
      { name: "Ado", plays: 31, minutes: 120 },
      { name: "Porter Robinson", plays: 24, minutes: 98 },
    ],
    topTracks: [
      { title: "Tell Your World", artist: "Hatsune Miku", plays: 22, durationSecs: 257, coverArtUrl: "https://cdn.example.com/art/tyw.jpg" },
      { title: "Idol", artist: "YOASOBI", plays: 19, durationSecs: 213 },
      { title: "Digital Love", artist: "Daft Punk", plays: 17, durationSecs: 298 },
      { title: "Usseewa", artist: "Ado", plays: 15, durationSecs: 206 },
      { title: "Shelter", artist: "Porter Robinson", plays: 14, durationSecs: 219 },
      { title: "Ghost Rule", artist: "Hatsune Miku", plays: 12, durationSecs: 210 },
      { title: "Racing Into The Night", artist: "YOASOBI", plays: 11, durationSecs: 261 },
      { title: "Instant Crush", artist: "Daft Punk", plays: 10, durationSecs: 337 },
      { title: "Show", artist: "Ado", plays: 9, durationSecs: 189 },
      { title: "Sad Machine", artist: "Porter Robinson", plays: 8, durationSecs: 350 },
    ],
    topGenres: [
      { genre: "Electronic", pct: 42 },
      { genre: "J-Pop", pct: 33 },
      { genre: "Synthwave", pct: 15 },
    ],
    peakBingeDay: { dateIso: "2026-12-14", minutes: 184, plays: 49 },
    fullListenPct: 89,
    coverageNote: "Based on 28 days of tracked history",
    ...overrides,
  };
}

function makeSlideData(overrides: Partial<LookbackSlideSnapshotData> = {}): LookbackSlideSnapshotData {
  return {
    slideTitle: "Your #1 Artist",
    eyebrow: "Top Rotation",
    heroValue: "Hatsune Miku",
    heroSublabel: "248 minutes · 64 plays this month",
    highlights: [
      "Top Anthem: Tell Your World (22 plays)",
      "89% full-listen completion rate",
      "Peak Marathon Day: 2026-12-14 (184 min)",
    ],
    coverArtUrl: "https://cdn.example.com/art/miku.jpg",
    accentHex: "#8b5cf6",
    periodLabel: "Last 30 Days",
    ...overrides,
  };
}

function installMockImage(mode: "load" | "error" | "hang") {
  const created: Array<{ crossOrigin: string | null; src: string }> = [];

  class MockImage {
    crossOrigin: string | null = null;
    decoding = "auto";
    naturalWidth = 600;
    naturalHeight = 600;
    width = 600;
    height = 600;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private _src = "";

    get src() {
      return this._src;
    }

    set src(val: string) {
      this._src = val;
      created.push({ crossOrigin: this.crossOrigin, src: val });
      if (mode === "load") {
        queueMicrotask(() => this.onload?.());
      } else if (mode === "error") {
        queueMicrotask(() => this.onerror?.());
      }
    }
  }

  vi.stubGlobal("Image", MockImage);
  return created;
}

describe("v2.7.1 Lookback 2.0 High-Res Poster PNG Templates & Slide Snapshot Renderer", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("exports all 4 poster theme definitions with labels, descriptions, and preview gradients", () => {
    const ids = LOOKBACK_POSTER_THEMES.map((t) => t.id);
    expect(ids).toEqual(["editorial", "vinyl", "receipt", "prismatic"]);
    for (const theme of LOOKBACK_POSTER_THEMES) {
      expect(theme.label.length).toBeGreaterThan(0);
      expect(theme.description.length).toBeGreaterThan(0);
      expect(theme.previewGradient).toContain("linear-gradient");
    }
  });

  it("loadImageSafe enforces crossOrigin='anonymous', resolves loaded image, and falls back to null on CORS/error or timeout", async () => {
    expect(await loadImageSafe(undefined)).toBeNull();
    expect(await loadImageSafe("")).toBeNull();

    // Success path
    const loadedTracker = installMockImage("load");
    const img = await loadImageSafe("https://cdn.example.com/cover.jpg");
    expect(img).not.toBeNull();
    expect(loadedTracker[0]).toEqual({
      crossOrigin: "anonymous",
      src: "https://cdn.example.com/cover.jpg",
    });

    // CORS / error path — must resolve null and never reject
    installMockImage("error");
    const failedImg = await loadImageSafe("https://blocked.example.com/cover.jpg");
    expect(failedImg).toBeNull();

    // Timeout guard path
    vi.useFakeTimers();
    installMockImage("hang");
    const pending = loadImageSafe("https://slow.example.com/cover.jpg", 120);
    await vi.advanceTimersByTimeAsync(150);
    expect(await pending).toBeNull();
  });

  it.each<LookbackPosterThemeId>(["editorial", "vinyl", "receipt", "prismatic"])(
    "renders %s poster theme at 1080×1920 cleanly when cover images load",
    async (theme) => {
      installMockImage("load");
      const rec = createMockCanvasContext();
      const canvas = createMockCanvas(rec.ctx);
      const data = makePosterData();

      await renderLookbackPosterToCanvas(canvas, data, theme);

      expect(canvas.width).toBe(POSTER_WIDTH);
      expect(canvas.height).toBe(POSTER_HEIGHT);
      expect(rec.fillTexts.length).toBeGreaterThan(10);

      if (theme === "receipt") {
        expect(rec.fillTexts.some((t) => t.includes("GAMIFY MUSIC CO."))).toBe(true);
        expect(rec.fillTexts.some((t) => t.includes("TELL YOUR WORLD"))).toBe(true);
        expect(rec.fillTexts.some((t) => t.includes("1,420 MIN"))).toBe(true);
        // Receipt draws thermal paper + decorative barcode bars via fillRect
        expect(rec.fillRectCalls).toBeGreaterThan(25);
      } else {
        expect(rec.drawImageCalls).toBeGreaterThan(0);
      }

      if (theme === "vinyl") {
        expect(rec.fillTexts.some((t) => t.includes("GMF-2026"))).toBe(true);
        expect(rec.fillTexts.some((t) => t.includes("SIDE A"))).toBe(true);
        expect(rec.fillTexts.some((t) => t.includes("SIDE B"))).toBe(true);
        // Vinyl disc + concentric grooves + spindle hole drawn with arc
        expect(rec.arcCalls).toBeGreaterThan(10);
      }

      if (theme === "editorial") {
        expect(rec.fillTexts.some((t) => t.includes("Midnight Audiophile"))).toBe(true);
        expect(rec.fillTexts.some((t) => t.includes("TOP 5 ARTISTS"))).toBe(true);
      }

      if (theme === "prismatic") {
        expect(rec.fillTexts.some((t) => t.includes("1,420"))).toBe(true);
        expect(rec.fillTexts.some((t) => t.includes("AUDIO DNA"))).toBe(true);
      }
    }
  );

  it.each<LookbackPosterThemeId>(["editorial", "vinyl", "receipt", "prismatic"])(
    "renders %s poster theme cleanly with graceful fallback when cover art fails / CORS rejects",
    async (theme) => {
      installMockImage("error");
      const rec = createMockCanvasContext();
      const canvas = createMockCanvas(rec.ctx);
      const data = makePosterData();

      await expect(renderLookbackPosterToCanvas(canvas, data, theme)).resolves.toBeUndefined();
      expect(canvas.width).toBe(POSTER_WIDTH);
      expect(canvas.height).toBe(POSTER_HEIGHT);
      expect(rec.drawImageCalls).toBe(0);
      expect(rec.fillTexts.length).toBeGreaterThan(10);
    }
  );

  it("handles sparse/empty lists without throwing across all 4 themes", async () => {
    installMockImage("error");
    const sparse = makePosterData({
      topArtist: undefined,
      topArtists: [],
      topTracks: [],
      topGenres: [],
      peakBingeDay: null,
      fullListenPct: null,
      coverageNote: null,
    });

    for (const theme of LOOKBACK_POSTER_THEMES) {
      const rec = createMockCanvasContext();
      const canvas = createMockCanvas(rec.ctx);
      await expect(renderLookbackPosterToCanvas(canvas, sparse, theme.id)).resolves.toBeUndefined();
      expect(canvas.width).toBe(1080);
      expect(canvas.height).toBe(1920);
    }
  });

  it("renders per-slide 1080×1920 snapshot with loaded artwork and with CORS-failed artwork", async () => {
    // Loaded artwork
    installMockImage("load");
    const recOk = createMockCanvasContext();
    const canvasOk = createMockCanvas(recOk.ctx);
    const slide = makeSlideData();

    await renderLookbackSlideToCanvas(canvasOk, slide);
    expect(canvasOk.width).toBe(1080);
    expect(canvasOk.height).toBe(1920);
    expect(recOk.drawImageCalls).toBeGreaterThan(0);
    expect(recOk.fillTexts.some((t) => t.includes("Your #1 Artist"))).toBe(true);
    expect(recOk.fillTexts.some((t) => t.includes("Hatsune Miku"))).toBe(true);
    expect(recOk.fillTexts.some((t) => t.includes("Tell Your World"))).toBe(true);

    // Failed artwork fallback
    installMockImage("error");
    const recFail = createMockCanvasContext();
    const canvasFail = createMockCanvas(recFail.ctx);
    await expect(renderLookbackSlideToCanvas(canvasFail, slide)).resolves.toBeUndefined();
    expect(recFail.drawImageCalls).toBe(0);
    expect(recFail.fillTexts.some((t) => t.includes("Hatsune Miku"))).toBe(true);
  });

  it("downloadLookbackPosterPng and downloadLookbackSlidePng export via toBlob and fall back cleanly to toDataURL", async () => {
    installMockImage("load");
    const rec = createMockCanvasContext();

    const origCreateElement = document.createElement.bind(document);
    const clickSpy = vi.fn();
    let mockCanvas = createMockCanvas(rec.ctx);

    vi.spyOn(document, "createElement").mockImplementation((tagName: string) => {
      if (tagName.toLowerCase() === "canvas") {
        return mockCanvas;
      }
      if (tagName.toLowerCase() === "a") {
        const a = origCreateElement("a");
        a.click = clickSpy;
        return a;
      }
      return origCreateElement(tagName);
    });

    const createObjectUrlSpy = vi.fn(() => "blob:gamify-poster");
    const revokeObjectUrlSpy = vi.fn();
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: createObjectUrlSpy,
      revokeObjectURL: revokeObjectUrlSpy,
    });

    // Primary toBlob path
    const okPoster = await downloadLookbackPosterPng(makePosterData(), "editorial");
    expect(okPoster).toBe(true);
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);

    // Fallback toDataURL path when toBlob returns null
    mockCanvas = createMockCanvas(rec.ctx);
    (mockCanvas as unknown as { toBlob: ReturnType<typeof vi.fn> }).toBlob = vi.fn(
      (cb: (b: Blob | null) => void) => cb(null)
    );
    const okSlide = await downloadLookbackSlidePng(makeSlideData(), "custom-slide.png");
    expect(okSlide).toBe(true);
    expect(mockCanvas.toDataURL).toHaveBeenCalledWith("image/png");
    expect(clickSpy).toHaveBeenCalledTimes(2);

    // Graceful false if both toBlob and toDataURL throw SecurityError
    mockCanvas = createMockCanvas(rec.ctx);
    (mockCanvas as unknown as { toBlob: ReturnType<typeof vi.fn> }).toBlob = vi.fn(() => {
      throw new Error("SecurityError: tainted canvas");
    });
    (mockCanvas as unknown as { toDataURL: ReturnType<typeof vi.fn> }).toDataURL = vi.fn(() => {
      throw new Error("SecurityError: tainted canvas");
    });
    const failedExport = await downloadLookbackPosterPng(makePosterData(), "prismatic");
    expect(failedExport).toBe(false);
  });
});
