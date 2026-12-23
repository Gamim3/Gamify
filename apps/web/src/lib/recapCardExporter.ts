import type { PeriodRecapSummary } from "./playHistory";

function formatDuration(secs: number): string {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${Math.max(1, m)}m`;
}

/**
 * Renders a crisp 1080×1350 dark-glass Recap Card to an HTML5 canvas
 * and triggers a PNG download (100% local, zero external services).
 */
export function exportRecapCardPng(summary: PeriodRecapSummary): boolean {
  if (typeof document === "undefined") return false;
  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  canvas.height = 1350;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;

  // Background gradient
  const bg = ctx.createLinearGradient(0, 0, 1080, 1350);
  bg.addColorStop(0, "#120c24");
  bg.addColorStop(0.5, "#0b0d17");
  bg.addColorStop(1, "#1a0f2e");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 1080, 1350);

  // Ambient accent glow
  const glow = ctx.createRadialGradient(880, 220, 40, 880, 220, 520);
  glow.addColorStop(0, "rgba(139, 92, 246, 0.38)");
  glow.addColorStop(1, "rgba(139, 92, 246, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, 1080, 1350);

  // Header badge
  ctx.fillStyle = "rgba(139, 92, 246, 0.22)";
  ctx.beginPath();
  ctx.roundRect(72, 76, 320, 48, 24);
  ctx.fill();
  ctx.fillStyle = "#ddd6fe";
  ctx.font = "bold 22px system-ui, -apple-system, sans-serif";
  ctx.fillText(`GAMIFY · ${summary.title.toUpperCase()}`, 96, 108);

  // Persona Headline
  ctx.fillStyle = "#ffffff";
  ctx.font = "800 58px system-ui, -apple-system, sans-serif";
  ctx.fillText(summary.persona, 72, 210);

  // KPIs
  ctx.fillStyle = "#a1a1aa";
  ctx.font = "600 24px system-ui, -apple-system, sans-serif";
  ctx.fillText("LISTENING TIME", 72, 290);
  ctx.fillText("TOTAL PLAYS", 420, 290);
  ctx.fillText("TOP GENRE", 720, 290);

  ctx.fillStyle = "#ffffff";
  ctx.font = "800 46px system-ui, -apple-system, sans-serif";
  ctx.fillText(formatDuration(summary.totalSecs), 72, 348);
  ctx.fillText(summary.totalPlays.toLocaleString(), 420, 348);
  ctx.fillStyle = "#c4b5fd";
  ctx.fillText((summary.topGenre ?? "Mixed").slice(0, 14), 720, 348);

  // Top 5 Artists Card
  ctx.fillStyle = "rgba(255, 255, 255, 0.05)";
  ctx.beginPath();
  ctx.roundRect(72, 410, 936, 440, 28);
  ctx.fill();

  ctx.fillStyle = "#a78bfa";
  ctx.font = "700 22px system-ui, -apple-system, sans-serif";
  ctx.fillText("TOP ARTISTS", 110, 466);

  summary.topArtists.slice(0, 5).forEach((ar, idx) => {
    const y = 532 + idx * 66;
    ctx.fillStyle = idx === 0 ? "#fbbf24" : "#71717a";
    ctx.font = "800 28px system-ui, -apple-system, sans-serif";
    ctx.fillText(`#${idx + 1}`, 110, y);

    ctx.fillStyle = "#ffffff";
    ctx.font = "700 30px system-ui, -apple-system, sans-serif";
    ctx.fillText(ar.name.slice(0, 34), 185, y);

    ctx.fillStyle = "#c4b5fd";
    ctx.font = "600 24px monospace";
    ctx.fillText(`${ar.plays} plays`, 840, y);
  });

  // Top Track Card
  if (summary.topTrack) {
    ctx.fillStyle = "rgba(255, 255, 255, 0.05)";
    ctx.beginPath();
    ctx.roundRect(72, 890, 936, 220, 28);
    ctx.fill();

    ctx.fillStyle = "#34d399";
    ctx.font = "700 22px system-ui, -apple-system, sans-serif";
    ctx.fillText("MOST PLAYED TRACK", 110, 946);

    ctx.fillStyle = "#ffffff";
    ctx.font = "800 40px system-ui, -apple-system, sans-serif";
    ctx.fillText(summary.topTrack.title.slice(0, 34), 110, 1008);

    ctx.fillStyle = "#a1a1aa";
    ctx.font = "600 28px system-ui, -apple-system, sans-serif";
    ctx.fillText(
      `${summary.topTrack.artist.slice(0, 36)} · ${summary.topTrack.plays} plays`,
      110,
      1058
    );
  }

  // Footer
  ctx.fillStyle = "#71717a";
  ctx.font = "600 22px system-ui, -apple-system, sans-serif";
  ctx.fillText("Generated locally by Gamify", 72, 1278);

  try {
    const url = canvas.toDataURL("image/png");
    const a = document.createElement("a");
    a.href = url;
    a.download = `gamify-recap-${summary.range}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    return true;
  } catch {
    return false;
  }
}

// ============================================================================
// v2.7.1 (#17): Stylized Frosted-Glass Lyric Quote PNG Card Export (1080×1350)
// ============================================================================

export interface LyricQuoteLineInput {
  text: string;
  romanization?: string;
  translation?: string;
}

export interface LyricQuoteCardOptions {
  title: string;
  artist: string;
  album?: string;
  coverArtUrl?: string;
  palette?: [string, string, string];
  lines: LyricQuoteLineInput[];
  includeRomanization?: boolean;
  includeTranslation?: boolean;
  codecBadge?: string;
  bpm?: number;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  if (typeof ctx.roundRect === "function") {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    return;
  }
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines = 3
): string[] {
  const clean = text.trim();
  if (!clean) return [];
  const words = clean.split(/\s+/);
  // Handle CJK / spaceless strings by character wrapping when a single token exceeds maxWidth
  if (words.length === 1 && ctx.measureText(clean).width > maxWidth) {
    const out: string[] = [];
    let current = "";
    for (const ch of clean) {
      if (ctx.measureText(current + ch).width > maxWidth && current) {
        out.push(current);
        current = ch;
        if (out.length >= maxLines) break;
      } else {
        current += ch;
      }
    }
    if (current && out.length < maxLines) out.push(current);
    return out;
  }

  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = word;
      if (lines.length >= maxLines) break;
    } else {
      line = test;
    }
  }
  if (line && lines.length < maxLines) {
    lines.push(line);
  }
  return lines;
}

/**
 * Renders a 1080×1350 frosted-glass Lyric Quote Card onto an HTML5 Canvas
 * using extracted album-art AmbientMesh palette stops (100% local).
 */
export async function renderLyricQuoteCardCanvas(
  opts: LyricQuoteCardOptions
): Promise<HTMLCanvasElement | null> {
  if (typeof document === "undefined") return null;
  const selectedLines = opts.lines
    .filter((l) => l && typeof l.text === "string" && l.text.trim().length > 0)
    .slice(0, 4);
  if (selectedLines.length === 0) return null;

  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  canvas.height = 1350;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const [c0, c1, c2] = opts.palette ?? ["#4f46e5", "#1e1b4b", "#0b0c14"];

  // AmbientMesh multi-stop gradient backdrop
  const bg = ctx.createLinearGradient(0, 0, 1080, 1350);
  bg.addColorStop(0, c0);
  bg.addColorStop(0.52, c1);
  bg.addColorStop(1, c2);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 1080, 1350);

  // Darken slightly for crisp typography legibility
  ctx.fillStyle = "rgba(7, 8, 15, 0.54)";
  ctx.fillRect(0, 0, 1080, 1350);

  // Two ambient radial light blooms
  const bloom1 = ctx.createRadialGradient(200, 220, 40, 200, 220, 560);
  bloom1.addColorStop(0, "rgba(167, 139, 250, 0.34)");
  bloom1.addColorStop(1, "rgba(167, 139, 250, 0)");
  ctx.fillStyle = bloom1;
  ctx.fillRect(0, 0, 1080, 1350);

  const bloom2 = ctx.createRadialGradient(880, 1080, 40, 880, 1080, 520);
  bloom2.addColorStop(0, "rgba(56, 189, 248, 0.24)");
  bloom2.addColorStop(1, "rgba(56, 189, 248, 0)");
  ctx.fillStyle = bloom2;
  ctx.fillRect(0, 0, 1080, 1350);

  // Frosted-glass outer poster frame
  drawRoundedRectPath(ctx, 64, 64, 952, 1222, 44);
  ctx.fillStyle = "rgba(255, 255, 255, 0.065)";
  ctx.fill();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.18)";
  ctx.lineWidth = 2.5;
  ctx.stroke();

  // Opening stylized quote mark
  ctx.fillStyle = "rgba(196, 181, 253, 0.42)";
  ctx.font = "900 132px Georgia, serif";
  ctx.fillText("“", 112, 226);

  // Quote lines (1..4) with optional Romaji & Translation subtitles
  const contentX = 120;
  const maxTextWidth = 840;
  const baseFontSize = selectedLines.length <= 2 ? 52 : selectedLines.length === 3 ? 44 : 38;
  const lineStep = Math.round(baseFontSize * 1.28);
  let cursorY = 300;

  for (const item of selectedLines) {
    ctx.fillStyle = "#ffffff";
    ctx.font = `800 ${baseFontSize}px system-ui, -apple-system, sans-serif`;
    const wrapped = wrapCanvasText(ctx, item.text, maxTextWidth, 3);
    for (const wLine of wrapped) {
      if (cursorY > 920) break;
      ctx.fillText(wLine, contentX, cursorY);
      cursorY += lineStep;
    }

    if (opts.includeRomanization && item.romanization?.trim()) {
      ctx.fillStyle = "rgba(196, 181, 253, 0.9)";
      ctx.font = "600 24px system-ui, -apple-system, sans-serif";
      const romWrapped = wrapCanvasText(ctx, item.romanization, maxTextWidth, 2);
      for (const rLine of romWrapped) {
        if (cursorY > 945) break;
        ctx.fillText(rLine, contentX, cursorY - 6);
        cursorY += 32;
      }
    }

    if (opts.includeTranslation && item.translation?.trim()) {
      ctx.fillStyle = "rgba(228, 228, 231, 0.82)";
      ctx.font = "italic 500 23px system-ui, -apple-system, sans-serif";
      const trWrapped = wrapCanvasText(ctx, item.translation, maxTextWidth, 2);
      for (const tLine of trWrapped) {
        if (cursorY > 960) break;
        ctx.fillText(tLine, contentX, cursorY - 6);
        cursorY += 30;
      }
    }

    cursorY += 22;
  }

  // Divider line above track footer badge
  ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(116, 1004);
  ctx.lineTo(964, 1004);
  ctx.stroke();

  // Album cover art thumbnail (116×116) — probed on an offscreen scratch canvas first so
  // cross-origin / opaque CORS cover art NEVER taints the main 1080×1350 export canvas.
  const artX = 116;
  const artY = 1044;
  const artSize = 116;
  let drewCover = false;
  if (opts.coverArtUrl && typeof Image !== "undefined") {
    drewCover = await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 4000);
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        try {
          const scratch = document.createElement("canvas");
          scratch.width = artSize;
          scratch.height = artSize;
          const sCtx = scratch.getContext("2d");
          if (sCtx && scratch !== canvas) {
            sCtx.drawImage(img, 0, 0, artSize, artSize);
            // Verify scratch canvas is not tainted before touching the main poster canvas
            scratch.toDataURL("image/png");
          }
          ctx.save();
          drawRoundedRectPath(ctx, artX, artY, artSize, artSize, 20);
          ctx.clip();
          ctx.drawImage(img, artX, artY, artSize, artSize);
          ctx.restore();
          finish(true);
        } catch {
          finish(false);
        }
      };
      img.onerror = () => finish(false);
      img.src = opts.coverArtUrl!;
    });
  }
  if (!drewCover) {
    drawRoundedRectPath(ctx, artX, artY, artSize, artSize, 20);
    const thumbGrad = ctx.createLinearGradient(artX, artY, artX + artSize, artY + artSize);
    thumbGrad.addColorStop(0, c0);
    thumbGrad.addColorStop(1, c1);
    ctx.fillStyle = thumbGrad;
    ctx.fill();
    ctx.fillStyle = "rgba(255, 255, 255, 0.75)";
    ctx.font = "700 44px system-ui, sans-serif";
    ctx.fillText("♪", artX + 42, artY + 74);
  }

  // Track title & artist/album metadata
  const metaX = artX + artSize + 28;
  ctx.fillStyle = "#ffffff";
  ctx.font = "800 34px system-ui, -apple-system, sans-serif";
  ctx.fillText(opts.title.slice(0, 32), metaX, artY + 46);

  ctx.fillStyle = "rgba(212, 212, 216, 0.88)";
  ctx.font = "600 24px system-ui, -apple-system, sans-serif";
  const subMeta = opts.album ? `${opts.artist} · ${opts.album}` : opts.artist;
  ctx.fillText(subMeta.slice(0, 44), metaX, artY + 86);

  if (opts.codecBadge || opts.bpm) {
    ctx.fillStyle = "rgba(196, 181, 253, 0.85)";
    ctx.font = "600 18px monospace";
    const tech = [
      opts.codecBadge ? opts.codecBadge.toUpperCase() : null,
      opts.bpm && opts.bpm > 0 ? `${opts.bpm} BPM` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    if (tech) {
      ctx.fillText(tech, metaX, artY + 114);
    }
  }

  // Gamify signature footer
  ctx.fillStyle = "#c4b5fd";
  ctx.font = "800 20px system-ui, -apple-system, sans-serif";
  ctx.fillText("GAMIFY", 116, 1236);

  ctx.fillStyle = "rgba(161, 161, 170, 0.85)";
  ctx.font = "600 18px system-ui, -apple-system, sans-serif";
  ctx.fillText("LYRIC QUOTE CARD", 802, 1236);

  return canvas;
}

export async function renderLyricQuoteCardDataUrl(
  opts: LyricQuoteCardOptions
): Promise<string | null> {
  const canvas = await renderLyricQuoteCardCanvas(opts);
  if (!canvas) return null;
  try {
    return canvas.toDataURL("image/png");
  } catch {
    // Tainted-canvas fallback: re-render cleanly with AmbientMesh gradient poster (no external image)
    if (opts.coverArtUrl) {
      const untainted = await renderLyricQuoteCardCanvas({ ...opts, coverArtUrl: undefined });
      if (!untainted) return null;
      try {
        return untainted.toDataURL("image/png");
      } catch {
        return null;
      }
    }
    return null;
  }
}

export async function exportLyricQuoteCardPng(
  opts: LyricQuoteCardOptions
): Promise<boolean> {
  const dataUrl = await renderLyricQuoteCardDataUrl(opts);
  if (!dataUrl || typeof document === "undefined") return false;
  try {
    const a = document.createElement("a");
    a.href = dataUrl;
    const safeName = `${opts.artist} - ${opts.title} (Gamify Lyric Quote).png`.replace(
      /[\\/:*?"<>|]+/g,
      "_"
    );
    a.download = safeName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    return true;
  } catch {
    return false;
  }
}

async function canvasToPngBlobSafe(canvas: HTMLCanvasElement): Promise<Blob | null> {
  try {
    if (typeof canvas.toBlob === "function") {
      return await new Promise<Blob | null>((resolve) => {
        try {
          canvas.toBlob((b) => resolve(b), "image/png");
        } catch {
          resolve(null);
        }
      });
    }
    const dataUrl = canvas.toDataURL("image/png");
    const commaIdx = dataUrl.indexOf(",");
    if (commaIdx < 0) return null;
    const b64 = dataUrl.slice(commaIdx + 1);
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: "image/png" });
  } catch {
    return null;
  }
}

export async function copyLyricQuoteCardToClipboard(
  opts: LyricQuoteCardOptions
): Promise<boolean> {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard?.write ||
    typeof ClipboardItem === "undefined"
  ) {
    return false;
  }
  const canvas = await renderLyricQuoteCardCanvas(opts);
  if (!canvas) return false;
  try {
    let blob = await canvasToPngBlobSafe(canvas);
    if (!blob && opts.coverArtUrl) {
      const untainted = await renderLyricQuoteCardCanvas({ ...opts, coverArtUrl: undefined });
      if (untainted) {
        blob = await canvasToPngBlobSafe(untainted);
      }
    }
    if (!blob) return false;
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    return true;
  } catch {
    return false;
  }
}
