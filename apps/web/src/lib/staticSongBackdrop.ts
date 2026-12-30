/**
 * "Lite Glass (Once-Per-Song)" pre-baked static backdrop generator.
 *
 * Renders the theme base, 3 soft palette/accent radial glows, and an optional
 * multi-pass blurred cover-art wash + readability vignette onto a single tiny
 * `192×120` offscreen `<canvas>` (92 KB RGBA), exports a compact Blob URL
 * (or data URL fallback in jsdom), immediately releases the canvas backing
 * store (`width = 0; height = 0`), and revokes any prior song's Blob URL.
 */

const BACKDROP_WIDTH = 192;
const BACKDROP_HEIGHT = 120;
const IMAGE_LOAD_TIMEOUT_MS = 2500;

let lastBakedBlobUrl: string | null = null;

export function getLastBakedBackdropUrl(): string | null {
  return lastBakedBlobUrl;
}

export function revokeStaticSongBackdrop(url?: string | null): void {
  if (!url) return;
  if (url.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
  if (url === lastBakedBlobUrl) {
    lastBakedBlobUrl = null;
  }
}

function buildFallbackSvgDataUrl(
  c1: string,
  c2: string,
  c3: string,
  isLight: boolean
): string {
  const base = isLight ? "#f8fafc" : "#0a0b10";
  const scrimTop = isLight ? "rgba(248,250,252,0.22)" : "rgba(10,11,16,0.28)";
  const scrimBot = isLight ? "rgba(248,250,252,0.52)" : "rgba(10,11,16,0.72)";
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${BACKDROP_WIDTH}" height="${BACKDROP_HEIGHT}" viewBox="0 0 ${BACKDROP_WIDTH} ${BACKDROP_HEIGHT}">`,
    `<defs>`,
    `<radialGradient id="g1" cx="22%" cy="24%" r="62%"><stop offset="0%" stop-color="${c1}" stop-opacity="${isLight ? "0.34" : "0.52"}"/><stop offset="100%" stop-color="${c1}" stop-opacity="0"/></radialGradient>`,
    `<radialGradient id="g2" cx="80%" cy="76%" r="64%"><stop offset="0%" stop-color="${c2}" stop-opacity="${isLight ? "0.28" : "0.46"}"/><stop offset="100%" stop-color="${c2}" stop-opacity="0"/></radialGradient>`,
    `<radialGradient id="g3" cx="55%" cy="38%" r="54%"><stop offset="0%" stop-color="${c3}" stop-opacity="${isLight ? "0.20" : "0.34"}"/><stop offset="100%" stop-color="${c3}" stop-opacity="0"/></radialGradient>`,
    `<linearGradient id="v" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${scrimTop}"/><stop offset="100%" stop-color="${scrimBot}"/></linearGradient>`,
    `</defs>`,
    `<rect width="100%" height="100%" fill="${base}"/>`,
    `<rect width="100%" height="100%" fill="url(#g1)"/>`,
    `<rect width="100%" height="100%" fill="url(#g2)"/>`,
    `<rect width="100%" height="100%" fill="url(#g3)"/>`,
    `<rect width="100%" height="100%" fill="url(#v)"/>`,
    `</svg>`,
  ].join("");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function loadCoverImage(url: string): Promise<HTMLImageElement | null> {
  if (typeof Image === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    let settled = false;
    const finish = (result: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      resolve(result);
    };
    const timer =
      typeof window !== "undefined"
        ? window.setTimeout(() => finish(null), IMAGE_LOAD_TIMEOUT_MS)
        : (setTimeout(() => finish(null), IMAGE_LOAD_TIMEOUT_MS) as unknown as number);

    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => {
      finish(img.naturalWidth > 0 && img.naturalHeight > 0 ? img : null);
    };
    img.onerror = () => finish(null);
    try {
      img.src = url;
    } catch {
      finish(null);
    }
  });
}

function drawRadialGlow(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  color: string,
  alpha: number
): void {
  ctx.save();
  ctx.globalAlpha = alpha;
  const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
  grad.addColorStop(0, color);
  grad.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, BACKDROP_WIDTH, BACKDROP_HEIGHT);
  ctx.restore();
}

function exportCanvasToUrl(canvas: HTMLCanvasElement): Promise<string | null> {
  const isWebkitGtk =
    typeof document !== "undefined" && document.documentElement.dataset.webkitGtk === "true";
  const canCreateBlobUrl =
    typeof canvas.toBlob === "function" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function";

  if (canCreateBlobUrl) {
    return new Promise((resolve) => {
      const tryFormat = (mime: string, quality?: number, fallback?: () => void) => {
        try {
          canvas.toBlob(
            (blob) => {
              if (blob && blob.size > 0) {
                try {
                  resolve(URL.createObjectURL(blob));
                  return;
                } catch {
                  // fall through
                }
              }
              if (fallback) {
                fallback();
              } else {
                resolve(null);
              }
            },
            mime,
            quality
          );
        } catch {
          if (fallback) fallback();
          else resolve(null);
        }
      };

      const pngFallback = () => {
        tryFormat("image/png", undefined, () => {
          try {
            const dataUrl = canvas.toDataURL("image/png");
            resolve(dataUrl && dataUrl.startsWith("data:") ? dataUrl : null);
          } catch {
            resolve(null);
          }
        });
      };

      if (isWebkitGtk) {
        // WebKitGTK lacks a built-in WebP canvas encoder; go straight to PNG.
        pngFallback();
      } else {
        tryFormat("image/webp", 0.78, pngFallback);
      }
    });
  }

  try {
    const dataUrl = canvas.toDataURL("image/png");
    return Promise.resolve(dataUrl && dataUrl.startsWith("data:") ? dataUrl : null);
  } catch {
    return Promise.resolve(null);
  }
}

/**
 * Bakes a single `192×120` static blurred backdrop for the current song & theme.
 * Immediately frees the temporary offscreen canvas and revokes any prior song's Blob URL.
 */
export async function bakeStaticSongBackdrop(
  coverArtUrl?: string | null,
  palette?: [string, string, string] | null,
  accentHex = "#8b5cf6",
  isLight = false
): Promise<string> {
  const c1 = palette?.[0] || accentHex || "#8b5cf6";
  const c2 = palette?.[1] || "#38bdf8";
  const c3 = palette?.[2] || (isLight ? "#c4b5fd" : "#4c1d95");

  const priorBlobUrl = lastBakedBlobUrl;

  if (typeof document === "undefined") {
    revokeStaticSongBackdrop(priorBlobUrl);
    return buildFallbackSvgDataUrl(c1, c2, c3, isLight);
  }

  const canvas = document.createElement("canvas");
  canvas.width = BACKDROP_WIDTH;
  canvas.height = BACKDROP_HEIGHT;

  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext("2d");
  } catch {
    ctx = null;
  }

  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    revokeStaticSongBackdrop(priorBlobUrl);
    return buildFallbackSvgDataUrl(c1, c2, c3, isLight);
  }

  try {
    // 1. Theme base fill
    ctx.fillStyle = isLight ? "#f8fafc" : "#0a0b10";
    ctx.fillRect(0, 0, BACKDROP_WIDTH, BACKDROP_HEIGHT);

    // 2. Three soft palette / accent radial glows
    drawRadialGlow(
      ctx,
      BACKDROP_WIDTH * 0.2,
      BACKDROP_HEIGHT * 0.22,
      BACKDROP_WIDTH * 0.72,
      c1,
      isLight ? 0.34 : 0.52
    );
    drawRadialGlow(
      ctx,
      BACKDROP_WIDTH * 0.82,
      BACKDROP_HEIGHT * 0.78,
      BACKDROP_WIDTH * 0.74,
      c2,
      isLight ? 0.28 : 0.44
    );
    drawRadialGlow(
      ctx,
      BACKDROP_WIDTH * 0.52,
      BACKDROP_HEIGHT * 0.36,
      BACKDROP_WIDTH * 0.56,
      c3,
      isLight ? 0.22 : 0.34
    );

    // 3. Optional soft multi-pass blurred cover-art wash
    if (coverArtUrl) {
      const img = await loadCoverImage(coverArtUrl);
      if (img) {
        try {
          ctx.save();
          // Cover-fit with slight overscan so blurred edges never show hard borders
          const overscan = 1.24;
          const imgRatio = img.naturalWidth / Math.max(1, img.naturalHeight);
          const canvasRatio = BACKDROP_WIDTH / BACKDROP_HEIGHT;
          let drawW = BACKDROP_WIDTH * overscan;
          let drawH = BACKDROP_HEIGHT * overscan;
          if (imgRatio > canvasRatio) {
            drawW = drawH * imgRatio;
          } else {
            drawH = drawW / imgRatio;
          }
          const dx = (BACKDROP_WIDTH - drawW) / 2;
          const dy = (BACKDROP_HEIGHT - drawH) / 2;

          // Universal bilinear downscale->upscale soft blur (works identically on WebKitGTK,
          // Safari, Chromium, and Android WebView even when Canvas 2D `ctx.filter` is ignored).
          const isWebkitGtk =
            typeof document !== "undefined" &&
            document.documentElement.dataset.webkitGtk === "true";
          const scratch = document.createElement("canvas");
          scratch.width = 24;
          scratch.height = 15;
          const sctx = scratch.getContext("2d");
          if (sctx) {
            sctx.imageSmoothingEnabled = true;
            if ("imageSmoothingQuality" in sctx) sctx.imageSmoothingQuality = "high";
            sctx.drawImage(img, 0, 0, scratch.width, scratch.height);

            ctx.imageSmoothingEnabled = true;
            if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";
            // Pass 1: wide atmospheric wash
            if (!isWebkitGtk && "filter" in ctx) {
              ctx.filter = "blur(14px) saturate(1.4)";
            }
            ctx.globalAlpha = isLight ? 0.28 : 0.46;
            ctx.drawImage(scratch, dx, dy, drawW, drawH);

            // Pass 2: soft center bloom for richer album color bleed
            if (!isWebkitGtk && "filter" in ctx) {
              ctx.filter = "blur(8px) saturate(1.25)";
            }
            ctx.globalAlpha = isLight ? 0.14 : 0.24;
            ctx.drawImage(scratch, dx * 0.85, dy * 0.85, drawW * 0.92, drawH * 0.92);

            scratch.width = 0;
            scratch.height = 0;
          } else {
            if (!isWebkitGtk && "filter" in ctx) {
              ctx.filter = "blur(18px) saturate(1.4)";
            }
            ctx.globalAlpha = isLight ? 0.26 : 0.42;
            ctx.drawImage(img, dx, dy, drawW, drawH);
          }
          ctx.restore();
        } catch {
          // Ignore tainted canvas / CORS draw failures; palette glows remain intact
        }
      }
    }

    // 4. Readability vignette scrim
    const vignette = ctx.createLinearGradient(0, 0, 0, BACKDROP_HEIGHT);
    if (isLight) {
      vignette.addColorStop(0, "rgba(248, 250, 252, 0.22)");
      vignette.addColorStop(0.5, "rgba(248, 250, 252, 0.34)");
      vignette.addColorStop(1, "rgba(248, 250, 252, 0.54)");
    } else {
      vignette.addColorStop(0, "rgba(10, 11, 16, 0.24)");
      vignette.addColorStop(0.55, "rgba(10, 11, 16, 0.42)");
      vignette.addColorStop(1, "rgba(10, 11, 16, 0.72)");
    }
    ctx.fillStyle = vignette;
    ctx.fillRect(0, 0, BACKDROP_WIDTH, BACKDROP_HEIGHT);

    const exported = await exportCanvasToUrl(canvas);
    const finalUrl = exported || buildFallbackSvgDataUrl(c1, c2, c3, isLight);

    if (priorBlobUrl && priorBlobUrl !== finalUrl) {
      revokeStaticSongBackdrop(priorBlobUrl);
    }
    lastBakedBlobUrl = finalUrl.startsWith("blob:") ? finalUrl : null;
    return finalUrl;
  } finally {
    // Immediately release offscreen canvas backing store
    canvas.width = 0;
    canvas.height = 0;
  }
}
