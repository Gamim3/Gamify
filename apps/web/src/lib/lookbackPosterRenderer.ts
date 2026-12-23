/**
 * Gamify Lookback 2.0 — High-Res 1080×1920 (9:16) Poster PNG Studio & Per-Slide Renderer.
 *
 * 100% local HTML5 Canvas rendering with CORS-safe image loading and graceful
 * gradient fallbacks so canvas export never taints or throws SecurityError.
 */

export const POSTER_WIDTH = 1080;
export const POSTER_HEIGHT = 1920;

export type LookbackPosterThemeId = "editorial" | "vinyl" | "receipt" | "prismatic";

export interface LookbackPosterThemeMeta {
  id: LookbackPosterThemeId;
  label: string;
  description: string;
  previewGradient: string;
}

export const LOOKBACK_POSTER_THEMES: ReadonlyArray<LookbackPosterThemeMeta> = [
  {
    id: "editorial",
    label: "Editorial Glass",
    description: "Deep cover-tinted prism backdrop, frosted stat cards & Top 5",
    previewGradient: "linear-gradient(135deg, #1b1035 0%, #3b1d6a 48%, #0b1224 100%)",
  },
  {
    id: "vinyl",
    label: "Vinyl Sleeve",
    description: "Matte record jacket with grooved vinyl disc, specs & Side A/B",
    previewGradient: "linear-gradient(135deg, #27201a 0%, #141210 55%, #b45309 100%)",
  },
  {
    id: "receipt",
    label: "Track Receipt",
    description: "Crisp thermal paper receipt with monospace Top 10 & barcode",
    previewGradient: "linear-gradient(135deg, #f8f6f0 0%, #ebe5d8 55%, #d6cfc0 100%)",
  },
  {
    id: "prismatic",
    label: "Prismatic Gradient",
    description: "High-contrast vibrant gradient with oversized minutes & Audio DNA",
    previewGradient: "linear-gradient(135deg, #ff2e93 0%, #7c3aed 50%, #06b6d4 100%)",
  },
] as const;

export interface LookbackPosterData {
  periodLabel: string;
  seasonName: string;
  totalMinutes: number;
  totalHours: number;
  totalDays: number;
  totalPlays: number;
  uniqueArtists: number;
  streakDays: number;
  avgBpm: number;
  losslessPct: number;
  topCamelotKey?: string;
  personaTitle: string;
  personaTagline: string;
  topArtist?: { name: string; plays: number; minutes: number; coverArtUrl?: string };
  topArtists: Array<{ name: string; plays: number; minutes: number; coverArtUrl?: string }>;
  topTracks: Array<{ title: string; artist: string; plays: number; durationSecs: number; coverArtUrl?: string }>;
  topGenres: Array<{ genre: string; pct: number }>;
  peakBingeDay?: { dateIso: string; minutes: number; plays: number } | null;
  fullListenPct?: number | null;
  coverageNote?: string | null;
}

export interface LookbackSlideSnapshotData {
  slideTitle: string;
  eyebrow: string;
  heroValue: string;
  heroSublabel: string;
  highlights: string[];
  coverArtUrl?: string;
  accentHex?: string;
  periodLabel: string;
}

const FONT_SANS = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
const FONT_MONO = '"JetBrains Mono", "SFMono-Regular", Menlo, Monaco, Consolas, monospace';

// ============================================================================
// CORS-Safe Image Loader
// ============================================================================

/**
 * Loads an image with `crossOrigin = "anonymous"` and a timeout guard.
 * Always resolves to `HTMLImageElement | null` and never rejects, preventing
 * canvas taint / SecurityError during PNG export.
 */
export async function loadImageSafe(
  url?: string | null,
  timeoutMs = 4500
): Promise<HTMLImageElement | null> {
  if (!url || typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed || typeof Image === "undefined") return null;

  return new Promise<HTMLImageElement | null>((resolve) => {
    let settled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      resolve(result);
    };

    try {
      const img = new Image();
      img.crossOrigin = "anonymous";
      try {
        img.decoding = "async";
      } catch {
        // Ignore read-only / unsupported decoding property in older environments
      }

      img.onload = () => finish(img);
      img.onerror = () => finish(null);

      if (timeoutMs > 0) {
        timerId = setTimeout(() => {
          img.onload = null;
          img.onerror = null;
          finish(null);
        }, timeoutMs);
      }

      img.src = trimmed;
    } catch {
      finish(null);
    }
  });
}

// ============================================================================
// Shared Canvas Primitives & Formatters
// ============================================================================

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, w, h, rad);
    return;
  }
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

function fillRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fillStyle: string | CanvasGradient
): void {
  drawRoundedRectPath(ctx, x, y, w, h, r);
  ctx.fillStyle = fillStyle;
  ctx.fill();
}

function strokeRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  strokeStyle: string | CanvasGradient,
  lineWidth = 1.5
): void {
  drawRoundedRectPath(ctx, x, y, w, h, r);
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
}

function measureWidth(ctx: CanvasRenderingContext2D, text: string): number {
  try {
    const m = ctx.measureText(text);
    if (m && typeof m.width === "number" && Number.isFinite(m.width)) {
      return m.width;
    }
  } catch {
    // Fallback below
  }
  return text.length * 14;
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  const clean = (text ?? "").trim();
  if (!clean) return "";
  if (measureWidth(ctx, clean) <= maxWidth) return clean;
  let out = clean;
  while (out.length > 1 && measureWidth(ctx, `${out}…`) > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines = 2
): string[] {
  const clean = (text ?? "").trim();
  if (!clean) return [];
  const words = clean.split(/\s+/);

  if (words.length === 1 && measureWidth(ctx, clean) > maxWidth) {
    const lines: string[] = [];
    let current = "";
    for (const ch of clean) {
      if (measureWidth(ctx, current + ch) > maxWidth && current) {
        lines.push(current);
        current = ch;
        if (lines.length >= maxLines) break;
      } else {
        current += ch;
      }
    }
    if (current && lines.length < maxLines) lines.push(current);
    return lines;
  }

  const lines: string[] = [];
  let line = "";
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const candidate = line ? `${line} ${word}` : word;
    if (measureWidth(ctx, candidate) > maxWidth && line) {
      if (lines.length + 1 >= maxLines) {
        lines.push(truncateText(ctx, `${line} ${word}`, maxWidth));
        return lines;
      }
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line && lines.length < maxLines) {
    lines.push(truncateText(ctx, line, maxWidth));
  }
  return lines;
}

function drawImageCover(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  x: number,
  y: number,
  w: number,
  h: number,
  radius = 0
): boolean {
  try {
    const iw = img.naturalWidth || img.width || w;
    const ih = img.naturalHeight || img.height || h;
    const scale = Math.max(w / Math.max(1, iw), h / Math.max(1, ih));
    const sw = w / scale;
    const sh = h / scale;
    const sx = Math.max(0, (iw - sw) / 2);
    const sy = Math.max(0, (ih - sh) / 2);

    ctx.save();
    if (radius > 0) {
      drawRoundedRectPath(ctx, x, y, w, h, radius);
      ctx.clip();
    } else {
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.clip();
    }
    ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
    ctx.restore();
    return true;
  } catch {
    try {
      ctx.restore();
    } catch {
      // ignore
    }
    return false;
  }
}

function drawFallbackCover(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  label: string,
  colorA: string,
  colorB: string
): void {
  const grad = ctx.createLinearGradient(x, y, x + w, y + h);
  grad.addColorStop(0, colorA);
  grad.addColorStop(1, colorB);
  fillRoundedRect(ctx, x, y, w, h, radius, grad);

  // Subtle diagonal highlight
  ctx.save();
  drawRoundedRectPath(ctx, x, y, w, h, radius);
  ctx.clip();
  ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
  ctx.beginPath();
  ctx.moveTo(x, y + h * 0.65);
  ctx.lineTo(x + w, y + h * 0.25);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x, y + h);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  const initial = (label.trim().charAt(0) || "♪").toUpperCase();
  ctx.save();
  ctx.fillStyle = "rgba(255, 255, 255, 0.9)";
  ctx.font = `800 ${Math.round(Math.min(w, h) * 0.42)}px ${FONT_SANS}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(initial, x + w / 2, y + h / 2 + 2);
  ctx.restore();
}

function formatNum(n: number): string {
  const safe = Number.isFinite(n) ? Math.round(n) : 0;
  return safe.toLocaleString("en-US");
}

function formatTrackDuration(secs: number): string {
  const safe = Number.isFinite(secs) && secs > 0 ? Math.round(secs) : 0;
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  return `${mins}:${rem.toString().padStart(2, "0")}`;
}

function extractYear(data: LookbackPosterData): string {
  const match = `${data.seasonName} ${data.periodLabel}`.match(/\b(20\d{2})\b/);
  return match ? match[1] : String(new Date().getFullYear());
}

function hexToRgba(hex: string | undefined, alpha: number): string {
  const clean = (hex ?? "#8b5cf6").replace("#", "").trim();
  let r = 139;
  let g = 92;
  let b = 246;
  if (clean.length === 3) {
    r = parseInt(clean[0] + clean[0], 16) || r;
    g = parseInt(clean[1] + clean[1], 16) || g;
    b = parseInt(clean[2] + clean[2], 16) || b;
  } else if (clean.length >= 6) {
    r = parseInt(clean.slice(0, 2), 16);
    g = parseInt(clean.slice(2, 4), 16);
    b = parseInt(clean.slice(4, 6), 16);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
      r = 139;
      g = 92;
      b = 246;
    }
  }
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function sanitizeFilename(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "lookback"
  );
}

// ============================================================================
// Theme 1: Editorial Glass
// ============================================================================

function renderEditorialPoster(
  ctx: CanvasRenderingContext2D,
  data: LookbackPosterData,
  artistImg: HTMLImageElement | null,
  trackImg: HTMLImageElement | null
): void {
  const W = POSTER_WIDTH;
  const H = POSTER_HEIGHT;

  // Deep obsidian-violet prism backdrop
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, "#0c071c");
  bg.addColorStop(0.45, "#140e2e");
  bg.addColorStop(1, "#070b16");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Soft cover bleed on upper canvas if available
  const ambientImg = artistImg ?? trackImg;
  if (ambientImg) {
    ctx.save();
    ctx.globalAlpha = 0.2;
    drawImageCover(ctx, ambientImg, 0, 0, W, 920, 0);
    ctx.restore();

    const veil = ctx.createLinearGradient(0, 0, 0, 960);
    veil.addColorStop(0, "rgba(12, 7, 28, 0.45)");
    veil.addColorStop(0.6, "rgba(14, 10, 34, 0.85)");
    veil.addColorStop(1, "rgba(14, 10, 34, 1)");
    ctx.fillStyle = veil;
    ctx.fillRect(0, 0, W, 960);
  }

  // Ambient prism glows
  const glowA = ctx.createRadialGradient(880, 200, 30, 880, 200, 560);
  glowA.addColorStop(0, "rgba(139, 92, 246, 0.42)");
  glowA.addColorStop(1, "rgba(139, 92, 246, 0)");
  ctx.fillStyle = glowA;
  ctx.fillRect(0, 0, W, H);

  const glowB = ctx.createRadialGradient(180, 1480, 40, 180, 1480, 520);
  glowB.addColorStop(0, "rgba(56, 189, 248, 0.25)");
  glowB.addColorStop(1, "rgba(56, 189, 248, 0)");
  ctx.fillStyle = glowB;
  ctx.fillRect(0, 0, W, H);

  // Top header pill & season label
  fillRoundedRect(ctx, 64, 68, 430, 52, 26, "rgba(255, 255, 255, 0.1)");
  strokeRoundedRect(ctx, 64, 68, 430, 52, 26, "rgba(255, 255, 255, 0.18)", 1.5);
  ctx.fillStyle = "#e9d5ff";
  ctx.font = `700 22px ${FONT_SANS}`;
  ctx.fillText(
    truncateText(ctx, `GAMIFY LOOKBACK · ${data.periodLabel.toUpperCase()}`, 388),
    88,
    102
  );

  ctx.save();
  ctx.textAlign = "right";
  ctx.fillStyle = "rgba(226, 232, 240, 0.72)";
  ctx.font = `600 24px ${FONT_SANS}`;
  ctx.fillText(truncateText(ctx, data.seasonName, 420), W - 64, 102);
  ctx.restore();

  // Persona Pill + Headline
  const personaGrad = ctx.createLinearGradient(64, 152, 560, 204);
  personaGrad.addColorStop(0, "rgba(167, 139, 250, 0.35)");
  personaGrad.addColorStop(1, "rgba(56, 189, 248, 0.25)");
  fillRoundedRect(ctx, 64, 154, 420, 46, 23, personaGrad);
  strokeRoundedRect(ctx, 64, 154, 420, 46, 23, "rgba(196, 181, 253, 0.45)", 1.5);
  ctx.fillStyle = "#f5f3ff";
  ctx.font = `700 20px ${FONT_SANS}`;
  ctx.fillText("✦ LISTENING PERSONA", 88, 184);

  ctx.fillStyle = "#ffffff";
  ctx.font = `800 66px ${FONT_SANS}`;
  ctx.fillText(truncateText(ctx, data.personaTitle || "Sonic Explorer", W - 128), 64, 276);

  ctx.fillStyle = "rgba(226, 232, 240, 0.78)";
  ctx.font = `500 28px ${FONT_SANS}`;
  const tagLines = wrapText(ctx, data.personaTagline || "Your personal soundscape, distilled.", W - 128, 2);
  tagLines.forEach((line, idx) => {
    ctx.fillText(line, 64, 326 + idx * 38);
  });

  // 3 Frosted Glass KPI Cards
  const kpiY = 420;
  const kpiW = 302;
  const kpiH = 176;
  const kpiGap = 23;
  const kpis = [
    {
      label: "MINUTES",
      value: formatNum(data.totalMinutes),
      sub: `${formatNum(data.totalHours)} hrs · ${data.totalDays.toFixed(1)}d`,
      accent: "#c4b5fd",
    },
    {
      label: "TOTAL PLAYS",
      value: formatNum(data.totalPlays),
      sub: `${formatNum(data.uniqueArtists)} artists`,
      accent: "#7dd3fc",
    },
    {
      label: "BEST STREAK",
      value: `${data.streakDays}d`,
      sub:
        data.fullListenPct != null
          ? `${Math.round(data.fullListenPct)}% full listens`
          : `${data.avgBpm} BPM avg`,
      accent: "#6ee7b7",
    },
  ];

  kpis.forEach((kpi, idx) => {
    const x = 64 + idx * (kpiW + kpiGap);
    fillRoundedRect(ctx, x, kpiY, kpiW, kpiH, 28, "rgba(255, 255, 255, 0.06)");
    strokeRoundedRect(ctx, x, kpiY, kpiW, kpiH, 28, "rgba(255, 255, 255, 0.14)", 1.5);

    ctx.fillStyle = kpi.accent;
    ctx.font = `700 20px ${FONT_SANS}`;
    ctx.fillText(kpi.label, x + 28, kpiY + 46);

    ctx.fillStyle = "#ffffff";
    ctx.font = `800 50px ${FONT_SANS}`;
    ctx.fillText(truncateText(ctx, kpi.value, kpiW - 56), x + 28, kpiY + 108);

    ctx.fillStyle = "rgba(203, 213, 225, 0.72)";
    ctx.font = `500 21px ${FONT_SANS}`;
    ctx.fillText(truncateText(ctx, kpi.sub, kpiW - 56), x + 28, kpiY + 148);
  });

  // #1 Artist & #1 Anthem Spotlight Card
  const spotY = 630;
  const spotH = 310;
  fillRoundedRect(ctx, 64, spotY, W - 128, spotH, 32, "rgba(255, 255, 255, 0.07)");
  strokeRoundedRect(ctx, 64, spotY, W - 128, spotH, 32, "rgba(255, 255, 255, 0.16)", 1.5);

  const heroArtist = data.topArtist ?? data.topArtists[0];
  const heroTrack = data.topTracks[0];
  const coverSize = 236;
  const coverX = 100;
  const coverY = spotY + 37;

  if (artistImg) {
    drawImageCover(ctx, artistImg, coverX, coverY, coverSize, coverSize, 24);
  } else if (trackImg) {
    drawImageCover(ctx, trackImg, coverX, coverY, coverSize, coverSize, 24);
  } else {
    drawFallbackCover(
      ctx,
      coverX,
      coverY,
      coverSize,
      coverSize,
      24,
      heroArtist?.name ?? heroTrack?.title ?? "G",
      "#7c3aed",
      "#2563eb"
    );
  }
  strokeRoundedRect(ctx, coverX, coverY, coverSize, coverSize, 24, "rgba(255,255,255,0.22)", 2);

  const infoX = coverX + coverSize + 36;
  const infoMaxW = W - 100 - infoX;

  ctx.fillStyle = "#c4b5fd";
  ctx.font = `700 20px ${FONT_SANS}`;
  ctx.fillText("#1 ARTIST", infoX, spotY + 74);

  ctx.fillStyle = "#ffffff";
  ctx.font = `800 44px ${FONT_SANS}`;
  ctx.fillText(truncateText(ctx, heroArtist?.name ?? "Your Sound", infoMaxW), infoX, spotY + 126);

  ctx.fillStyle = "rgba(226, 232, 240, 0.75)";
  ctx.font = `600 24px ${FONT_SANS}`;
  ctx.fillText(
    heroArtist
      ? `${formatNum(heroArtist.minutes)} min · ${formatNum(heroArtist.plays)} plays`
      : "Top rotation",
    infoX,
    spotY + 166
  );

  // Divider inside spotlight card
  ctx.fillStyle = "rgba(255, 255, 255, 0.12)";
  ctx.fillRect(infoX, spotY + 190, infoMaxW, 1.5);

  ctx.fillStyle = "#6ee7b7";
  ctx.font = `700 20px ${FONT_SANS}`;
  ctx.fillText("#1 ANTHEM", infoX, spotY + 226);

  ctx.fillStyle = "#ffffff";
  ctx.font = `700 30px ${FONT_SANS}`;
  ctx.fillText(truncateText(ctx, heroTrack?.title ?? "No tracks yet", infoMaxW), infoX, spotY + 264);

  ctx.fillStyle = "rgba(203, 213, 225, 0.72)";
  ctx.font = `500 22px ${FONT_SANS}`;
  ctx.fillText(
    heroTrack
      ? truncateText(ctx, `${heroTrack.artist} · ${formatNum(heroTrack.plays)} plays`, infoMaxW)
      : "",
    infoX,
    spotY + 294
  );

  // Top 5 Artists + Top 5 Tracks frosted panel
  const listY = 974;
  const listH = 630;
  fillRoundedRect(ctx, 64, listY, W - 128, listH, 32, "rgba(255, 255, 255, 0.055)");
  strokeRoundedRect(ctx, 64, listY, W - 128, listH, 32, "rgba(255, 255, 255, 0.13)", 1.5);

  const colLeftX = 100;
  const colRightX = 562;
  const colW = 418;

  ctx.fillStyle = "#a78bfa";
  ctx.font = `700 22px ${FONT_SANS}`;
  ctx.fillText("TOP 5 ARTISTS", colLeftX, listY + 56);

  ctx.fillStyle = "#7dd3fc";
  ctx.fillText("TOP 5 TRACKS", colRightX, listY + 56);

  const maxArtistPlays = Math.max(1, ...data.topArtists.slice(0, 5).map((a) => a.plays));
  data.topArtists.slice(0, 5).forEach((artist, idx) => {
    const rowY = listY + 116 + idx * 96;
    ctx.fillStyle = idx === 0 ? "#fbbf24" : "rgba(148, 163, 184, 0.85)";
    ctx.font = `800 26px ${FONT_MONO}`;
    ctx.fillText(`0${idx + 1}`, colLeftX, rowY);

    ctx.fillStyle = "#ffffff";
    ctx.font = `700 27px ${FONT_SANS}`;
    ctx.fillText(truncateText(ctx, artist.name, colW - 56), colLeftX + 52, rowY);

    ctx.fillStyle = "rgba(203, 213, 225, 0.65)";
    ctx.font = `500 20px ${FONT_SANS}`;
    ctx.fillText(
      `${formatNum(artist.plays)} plays · ${formatNum(artist.minutes)}m`,
      colLeftX + 52,
      rowY + 30
    );

    // Subtle progress bar
    const barW = colW - 52;
    fillRoundedRect(ctx, colLeftX + 52, rowY + 42, barW, 6, 3, "rgba(255, 255, 255, 0.08)");
    const fillW = Math.max(16, Math.round((artist.plays / maxArtistPlays) * barW));
    fillRoundedRect(ctx, colLeftX + 52, rowY + 42, fillW, 6, 3, "#a78bfa");
  });

  data.topTracks.slice(0, 5).forEach((track, idx) => {
    const rowY = listY + 116 + idx * 96;
    ctx.fillStyle = idx === 0 ? "#34d399" : "rgba(148, 163, 184, 0.85)";
    ctx.font = `800 26px ${FONT_MONO}`;
    ctx.fillText(`0${idx + 1}`, colRightX, rowY);

    ctx.fillStyle = "#ffffff";
    ctx.font = `700 26px ${FONT_SANS}`;
    ctx.fillText(truncateText(ctx, track.title, colW - 56), colRightX + 52, rowY);

    ctx.fillStyle = "rgba(203, 213, 225, 0.65)";
    ctx.font = `500 20px ${FONT_SANS}`;
    ctx.fillText(
      truncateText(ctx, `${track.artist} · ${formatNum(track.plays)} plays`, colW - 56),
      colRightX + 52,
      rowY + 30
    );
  });

  // Audio DNA + Genre Pills Strip
  const dnaY = 1638;
  fillRoundedRect(ctx, 64, dnaY, W - 128, 136, 26, "rgba(255, 255, 255, 0.05)");
  strokeRoundedRect(ctx, 64, dnaY, W - 128, 136, 26, "rgba(255, 255, 255, 0.12)", 1.5);

  const dnaItems = [
    `${data.avgBpm} BPM`,
    `${Math.round(data.losslessPct)}% LOSSLESS`,
    data.topCamelotKey ? `KEY ${data.topCamelotKey}` : null,
    data.topGenres[0] ? `${data.topGenres[0].genre.toUpperCase()} ${Math.round(data.topGenres[0].pct)}%` : null,
  ].filter((x): x is string => Boolean(x));

  ctx.fillStyle = "rgba(196, 181, 253, 0.85)";
  ctx.font = `700 18px ${FONT_SANS}`;
  ctx.fillText("AUDIO DNA & SIGNATURE", 96, dnaY + 42);

  let pillX = 96;
  ctx.font = `700 22px ${FONT_MONO}`;
  for (const label of dnaItems) {
    const pw = Math.min(280, Math.ceil(measureWidth(ctx, label)) + 36);
    if (pillX + pw > W - 90) break;
    fillRoundedRect(ctx, pillX, dnaY + 64, pw, 48, 24, "rgba(139, 92, 246, 0.2)");
    strokeRoundedRect(ctx, pillX, dnaY + 64, pw, 48, 24, "rgba(196, 181, 253, 0.35)", 1.5);
    ctx.fillStyle = "#f5f3ff";
    ctx.fillText(truncateText(ctx, label, pw - 28), pillX + 18, dnaY + 95);
    pillX += pw + 16;
  }

  // Footer
  ctx.fillStyle = "rgba(148, 163, 184, 0.72)";
  ctx.font = `600 22px ${FONT_SANS}`;
  ctx.fillText(
    data.coverageNote ? truncateText(ctx, data.coverageNote, 620) : "Generated locally by Gamify",
    64,
    H - 68
  );

  ctx.save();
  ctx.textAlign = "right";
  ctx.fillStyle = "rgba(196, 181, 253, 0.85)";
  ctx.font = `700 22px ${FONT_MONO}`;
  ctx.fillText("GAMIFY · LOOKBACK 2.0", W - 64, H - 68);
  ctx.restore();
}

// ============================================================================
// Theme 2: Vinyl Sleeve
// ============================================================================

function renderVinylPoster(
  ctx: CanvasRenderingContext2D,
  data: LookbackPosterData,
  artistImg: HTMLImageElement | null,
  trackImg: HTMLImageElement | null
): void {
  const W = POSTER_WIDTH;
  const H = POSTER_HEIGHT;
  const year = extractYear(data);
  const catalogNo = `GMF-${year}`;

  // Matte warm charcoal/espresso backdrop
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, "#1c1815");
  bg.addColorStop(0.5, "#12100e");
  bg.addColorStop(1, "#0b0a09");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Subtle warm studio spotlight
  const spot = ctx.createRadialGradient(540, 480, 60, 540, 480, 640);
  spot.addColorStop(0, "rgba(217, 119, 6, 0.16)");
  spot.addColorStop(1, "rgba(217, 119, 6, 0)");
  ctx.fillStyle = spot;
  ctx.fillRect(0, 0, W, H);

  // Top catalog header
  ctx.fillStyle = "#d6c7b2";
  ctx.font = `700 24px ${FONT_MONO}`;
  ctx.fillText("GAMIFY PRESSING CO.", 64, 96);

  ctx.save();
  ctx.textAlign = "right";
  ctx.fillStyle = "#f59e0b";
  ctx.font = `700 24px ${FONT_MONO}`;
  ctx.fillText(`${catalogNo} · 33⅓ RPM · STEREO`, W - 64, 96);
  ctx.restore();

  ctx.fillStyle = "rgba(214, 199, 178, 0.22)";
  ctx.fillRect(64, 120, W - 128, 2);

  // Peeking Grooved Vinyl Disc (right side behind jacket)
  const discCx = 716;
  const discCy = 474;
  const discR = 278;

  ctx.save();
  ctx.beginPath();
  ctx.arc(discCx, discCy, discR, 0, Math.PI * 2);
  ctx.fillStyle = "#0a0a0b";
  ctx.fill();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.12)";
  ctx.lineWidth = 3;
  ctx.stroke();

  // Concentric vinyl grooves
  for (let r = 124; r <= discR - 14; r += 10) {
    ctx.beginPath();
    ctx.arc(discCx, discCy, r, 0, Math.PI * 2);
    ctx.strokeStyle = r % 30 === 0 ? "rgba(255, 255, 255, 0.09)" : "rgba(255, 255, 255, 0.04)";
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }

  // Subtle light sheen arc on vinyl
  ctx.beginPath();
  ctx.arc(discCx, discCy, discR - 42, -0.8, 0.4);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
  ctx.lineWidth = 24;
  ctx.stroke();

  // Center record label with cover art
  const labelR = 98;
  const labelImg = trackImg ?? artistImg;
  if (labelImg) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(discCx, discCy, labelR, 0, Math.PI * 2);
    ctx.clip();
    drawImageCover(ctx, labelImg, discCx - labelR, discCy - labelR, labelR * 2, labelR * 2, 0);
    ctx.restore();
  } else {
    ctx.beginPath();
    ctx.arc(discCx, discCy, labelR, 0, Math.PI * 2);
    ctx.fillStyle = "#b45309";
    ctx.fill();
  }

  // Label ring + spindle hole
  ctx.beginPath();
  ctx.arc(discCx, discCy, labelR, 0, Math.PI * 2);
  ctx.strokeStyle = "#fde68a";
  ctx.lineWidth = 3;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(discCx, discCy, 14, 0, Math.PI * 2);
  ctx.fillStyle = "#12100e";
  ctx.fill();
  ctx.restore();

  // Matte Record Jacket Sleeve (left foreground)
  const jx = 72;
  const jy = 186;
  const jSize = 576;

  // Drop shadow behind jacket
  fillRoundedRect(ctx, jx + 14, jy + 18, jSize, jSize, 10, "rgba(0, 0, 0, 0.55)");

  const sleeveImg = artistImg ?? trackImg;
  if (sleeveImg) {
    drawImageCover(ctx, sleeveImg, jx, jy, jSize, jSize, 8);
  } else {
    drawFallbackCover(
      ctx,
      jx,
      jy,
      jSize,
      jSize,
      8,
      data.topArtist?.name ?? data.personaTitle,
      "#451a03",
      "#92400e"
    );
  }

  // Spine crease + matte border
  ctx.fillStyle = "rgba(255, 255, 255, 0.16)";
  ctx.fillRect(jx + 22, jy, 2, jSize);
  strokeRoundedRect(ctx, jx, jy, jSize, jSize, 8, "rgba(245, 238, 226, 0.28)", 2);

  // Embossed corner catalog stamp on sleeve
  fillRoundedRect(ctx, jx + 36, jy + 32, 168, 42, 6, "rgba(18, 16, 14, 0.78)");
  ctx.fillStyle = "#fde68a";
  ctx.font = `700 20px ${FONT_MONO}`;
  ctx.fillText(catalogNo, jx + 56, jy + 60);

  // Sleeve Title / Persona Liner Heading
  ctx.fillStyle = "#f5efe6";
  ctx.font = `800 56px ${FONT_SANS}`;
  ctx.fillText(truncateText(ctx, data.personaTitle || "Collector's Edition", W - 128), 64, 846);

  ctx.fillStyle = "#d6c7b2";
  ctx.font = `600 26px ${FONT_SANS}`;
  const topArtistName = data.topArtist?.name ?? data.topArtists[0]?.name ?? "Various Artists";
  ctx.fillText(
    truncateText(
      ctx,
      `${data.periodLabel.toUpperCase()} · FEAT. ${topArtistName.toUpperCase()} · ${formatNum(data.totalMinutes)} MIN`,
      W - 128
    ),
    64,
    892
  );

  // Mastering Specs Technical Strip
  const specY = 928;
  fillRoundedRect(ctx, 64, specY, W - 128, 108, 14, "rgba(245, 239, 230, 0.05)");
  strokeRoundedRect(ctx, 64, specY, W - 128, 108, 14, "rgba(245, 239, 230, 0.18)", 1.5);

  const specs = [
    { k: "AVG TEMPO", v: `${data.avgBpm} BPM` },
    { k: "LOSSLESS", v: `${Math.round(data.losslessPct)}%` },
    { k: "HARMONIC", v: data.topCamelotKey || "OPEN" },
    { k: "TOTAL PLAYS", v: formatNum(data.totalPlays) },
  ];
  const specColW = (W - 128) / specs.length;
  specs.forEach((sp, idx) => {
    const sx = 64 + idx * specColW;
    if (idx > 0) {
      ctx.fillStyle = "rgba(245, 239, 230, 0.14)";
      ctx.fillRect(sx, specY + 20, 1.5, 68);
    }
    ctx.fillStyle = "#a89882";
    ctx.font = `700 17px ${FONT_MONO}`;
    ctx.fillText(sp.k, sx + 24, specY + 42);
    ctx.fillStyle = "#fde68a";
    ctx.font = `700 28px ${FONT_MONO}`;
    ctx.fillText(truncateText(ctx, sp.v, specColW - 36), sx + 24, specY + 82);
  });

  // Side A / Side B Tracklist Liner Card
  const linerY = 1070;
  const linerH = 710;
  fillRoundedRect(ctx, 64, linerY, W - 128, linerH, 16, "rgba(245, 239, 230, 0.04)");
  strokeRoundedRect(ctx, 64, linerY, W - 128, linerH, 16, "rgba(245, 239, 230, 0.16)", 1.5);

  const sideA = data.topTracks.slice(0, 5);
  const sideB = data.topTracks.slice(5, 10);

  const drawSide = (
    title: string,
    prefix: string,
    tracks: LookbackPosterData["topTracks"],
    startY: number
  ) => {
    ctx.fillStyle = "#f59e0b";
    ctx.font = `700 22px ${FONT_MONO}`;
    ctx.fillText(title, 96, startY);

    ctx.fillStyle = "rgba(245, 239, 230, 0.16)";
    ctx.fillRect(96, startY + 14, W - 192, 1.5);

    if (tracks.length === 0) {
      ctx.fillStyle = "rgba(214, 199, 178, 0.5)";
      ctx.font = `500 22px ${FONT_MONO}`;
      ctx.fillText("— BONUS GROOVE —", 96, startY + 62);
      return;
    }

    tracks.forEach((tr, idx) => {
      const y = startY + 58 + idx * 54;
      ctx.fillStyle = "#a89882";
      ctx.font = `700 22px ${FONT_MONO}`;
      ctx.fillText(`${prefix}${idx + 1}`, 96, y);

      ctx.fillStyle = "#f5efe6";
      ctx.font = `600 24px ${FONT_SANS}`;
      ctx.fillText(truncateText(ctx, `${tr.title} — ${tr.artist}`, 680), 152, y);

      ctx.save();
      ctx.textAlign = "right";
      ctx.fillStyle = "#d6c7b2";
      ctx.font = `600 22px ${FONT_MONO}`;
      ctx.fillText(formatTrackDuration(tr.durationSecs), W - 96, y);
      ctx.restore();
    });
  };

  drawSide("SIDE A · HEAVY ROTATION", "A", sideA, linerY + 54);
  if (sideB.length > 0) {
    drawSide("SIDE B · DEEP CUTS", "B", sideB, linerY + 402);
  } else {
    // Fallback Side B to Top Artists when fewer than 6 tracks
    const startY = linerY + 402;
    ctx.fillStyle = "#f59e0b";
    ctx.font = `700 22px ${FONT_MONO}`;
    ctx.fillText("SIDE B · FEATURED ARTISTS", 96, startY);
    ctx.fillStyle = "rgba(245, 239, 230, 0.16)";
    ctx.fillRect(96, startY + 14, W - 192, 1.5);

    data.topArtists.slice(0, 5).forEach((ar, idx) => {
      const y = startY + 58 + idx * 54;
      ctx.fillStyle = "#a89882";
      ctx.font = `700 22px ${FONT_MONO}`;
      ctx.fillText(`B${idx + 1}`, 96, y);

      ctx.fillStyle = "#f5efe6";
      ctx.font = `600 24px ${FONT_SANS}`;
      ctx.fillText(truncateText(ctx, ar.name, 620), 152, y);

      ctx.save();
      ctx.textAlign = "right";
      ctx.fillStyle = "#d6c7b2";
      ctx.font = `600 22px ${FONT_MONO}`;
      ctx.fillText(`${formatNum(ar.plays)} plays`, W - 96, y);
      ctx.restore();
    });
  }

  // Footer
  ctx.fillStyle = "#a89882";
  ctx.font = `600 20px ${FONT_MONO}`;
  ctx.fillText(
    data.coverageNote
      ? truncateText(ctx, data.coverageNote.toUpperCase(), 620)
      : `MASTERED LOCALLY BY GAMIFY · ${data.seasonName.toUpperCase()}`,
    64,
    H - 64
  );
  ctx.save();
  ctx.textAlign = "right";
  ctx.fillStyle = "#fde68a";
  ctx.fillText(catalogNo, W - 64, H - 64);
  ctx.restore();
}

// ============================================================================
// Theme 3: Track Receipt (Receiptify-style)
// ============================================================================

function drawSerratedEdge(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  toothW: number,
  toothH: number,
  pointingUp: boolean
): void {
  ctx.beginPath();
  ctx.moveTo(x, y);
  const count = Math.floor(width / toothW);
  for (let i = 0; i < count; i++) {
    const midX = x + i * toothW + toothW / 2;
    const endX = x + (i + 1) * toothW;
    ctx.lineTo(midX, pointingUp ? y - toothH : y + toothH);
    ctx.lineTo(endX, y);
  }
  ctx.closePath();
  ctx.fill();
}

function renderReceiptPoster(
  ctx: CanvasRenderingContext2D,
  data: LookbackPosterData
): void {
  const W = POSTER_WIDTH;
  const H = POSTER_HEIGHT;

  // Dark neutral desk backdrop
  const desk = ctx.createLinearGradient(0, 0, W, H);
  desk.addColorStop(0, "#1c1b1a");
  desk.addColorStop(1, "#111010");
  ctx.fillStyle = desk;
  ctx.fillRect(0, 0, W, H);

  // Receipt paper geometry
  const rx = 86;
  const ry = 76;
  const rw = W - rx * 2; // 908
  const rh = H - 152; // 1768
  const paperColor = "#f7f4ec";
  const inkDark = "#1c1917";
  const inkMuted = "#57534e";

  // Subtle drop shadow
  ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
  ctx.fillRect(rx + 12, ry + 14, rw, rh);

  // Main thermal paper sheet + serrated top/bottom edges
  ctx.fillStyle = paperColor;
  ctx.fillRect(rx, ry, rw, rh);
  drawSerratedEdge(ctx, rx, ry, rw, 22, 14, true);
  drawSerratedEdge(ctx, rx, ry + rh, rw, 22, 14, false);

  const left = rx + 54;
  const right = rx + rw - 54;
  const centerX = W / 2;
  const dashed = "------------------------------------------------";

  // Header
  ctx.save();
  ctx.textAlign = "center";
  ctx.fillStyle = inkDark;
  ctx.font = `800 44px ${FONT_MONO}`;
  ctx.fillText("GAMIFY MUSIC CO.", centerX, ry + 96);

  ctx.fillStyle = inkMuted;
  ctx.font = `700 23px ${FONT_MONO}`;
  ctx.fillText(
    truncateText(ctx, `LOOKBACK RECEIPT · ${data.periodLabel.toUpperCase()}`, rw - 108),
    centerX,
    ry + 138
  );
  ctx.fillText(truncateText(ctx, data.seasonName.toUpperCase(), rw - 108), centerX, ry + 172);
  ctx.restore();

  // Order metadata
  const orderNum = String((data.totalPlays * 17 + data.totalMinutes) % 9999).padStart(4, "0");
  ctx.fillStyle = inkMuted;
  ctx.font = `600 21px ${FONT_MONO}`;
  ctx.fillText(dashed, left, ry + 216);

  ctx.fillStyle = inkDark;
  ctx.fillText(`ORDER #GMF-${orderNum}`, left, ry + 252);
  ctx.save();
  ctx.textAlign = "right";
  ctx.fillText(`STREAK: ${data.streakDays}D`, right, ry + 252);
  ctx.restore();

  ctx.fillText(
    truncateText(ctx, `PERSONA: ${data.personaTitle.toUpperCase()}`, rw - 108),
    left,
    ry + 288
  );
  ctx.fillText(
    `ARTISTS: ${formatNum(data.uniqueArtists)}   AVG BPM: ${data.avgBpm}   LOSSLESS: ${Math.round(data.losslessPct)}%`,
    left,
    ry + 324
  );

  ctx.fillStyle = inkMuted;
  ctx.fillText(dashed, left, ry + 362);

  // Table header
  ctx.fillStyle = inkDark;
  ctx.font = `700 22px ${FONT_MONO}`;
  ctx.fillText("QTY", left, ry + 398);
  ctx.fillText("ITEM", left + 86, ry + 398);
  ctx.save();
  ctx.textAlign = "right";
  ctx.fillText("AMT", right, ry + 398);
  ctx.restore();

  ctx.fillStyle = inkMuted;
  ctx.font = `600 21px ${FONT_MONO}`;
  ctx.fillText(dashed, left, ry + 430);

  // Itemized Top 10 Tracks
  const items = data.topTracks.slice(0, 10);
  let cursorY = ry + 474;

  if (items.length === 0) {
    ctx.fillStyle = inkMuted;
    ctx.font = `600 23px ${FONT_MONO}`;
    ctx.fillText("00   NO TRACKS RECORDED IN PERIOD", left, cursorY);
    cursorY += 74;
  } else {
    items.forEach((tr, idx) => {
      const qty = String(idx + 1).padStart(2, "0");
      ctx.fillStyle = inkMuted;
      ctx.font = `700 22px ${FONT_MONO}`;
      ctx.fillText(qty, left, cursorY);

      ctx.fillStyle = inkDark;
      ctx.font = `700 23px ${FONT_MONO}`;
      ctx.fillText(truncateText(ctx, tr.title.toUpperCase(), 580), left + 86, cursorY);

      ctx.save();
      ctx.textAlign = "right";
      ctx.fillStyle = inkDark;
      ctx.font = `700 22px ${FONT_MONO}`;
      ctx.fillText(formatTrackDuration(tr.durationSecs), right, cursorY);
      ctx.restore();

      ctx.fillStyle = inkMuted;
      ctx.font = `500 19px ${FONT_MONO}`;
      ctx.fillText(
        truncateText(ctx, `${tr.artist.toUpperCase()} · ${formatNum(tr.plays)} PLAYS`, 600),
        left + 86,
        cursorY + 28
      );

      cursorY += 74;
    });
  }

  // Totals section
  const totalsY = Math.max(cursorY + 12, ry + 1226);
  ctx.fillStyle = inkMuted;
  ctx.font = `600 21px ${FONT_MONO}`;
  ctx.fillText(dashed, left, totalsY);

  const drawTotalRow = (label: string, val: string, y: number, bold = false) => {
    ctx.fillStyle = inkDark;
    ctx.font = `${bold ? "800 27px" : "600 22px"} ${FONT_MONO}`;
    ctx.fillText(label, left, y);
    ctx.save();
    ctx.textAlign = "right";
    ctx.fillText(val, right, y);
    ctx.restore();
  };

  drawTotalRow("ITEM COUNT:", `${formatNum(data.totalPlays)} PLAYS`, totalsY + 42);
  drawTotalRow("SUBTOTAL:", `${formatNum(data.totalHours)} HRS (${data.totalDays.toFixed(1)} DAYS)`, totalsY + 80);
  drawTotalRow("TOTAL TIME:", `${formatNum(data.totalMinutes)} MIN`, totalsY + 126, true);

  let nextY = totalsY + 162;
  if (data.peakBingeDay) {
    drawTotalRow(
      "PEAK MARATHON:",
      `${data.peakBingeDay.dateIso} (${formatNum(data.peakBingeDay.minutes)}m)`,
      nextY
    );
    nextY += 36;
  }

  ctx.fillStyle = inkMuted;
  ctx.font = `600 21px ${FONT_MONO}`;
  ctx.fillText(dashed, left, nextY + 8);

  const cardholder = (data.topArtist?.name ?? data.topArtists[0]?.name ?? data.personaTitle).toUpperCase();
  ctx.fillStyle = inkDark;
  ctx.font = `600 20px ${FONT_MONO}`;
  ctx.fillText(truncateText(ctx, `CARDHOLDER: ${cardholder}`, rw - 108), left, nextY + 44);
  if (data.coverageNote) {
    ctx.fillStyle = inkMuted;
    ctx.font = `500 18px ${FONT_MONO}`;
    ctx.fillText(truncateText(ctx, `NOTE: ${data.coverageNote.toUpperCase()}`, rw - 108), left, nextY + 74);
  }

  // Decorative deterministic barcode footer
  const barcodeY = ry + rh - 186;
  const barcodeH = 92;
  const seedStr = `GMF${extractYear(data)}${data.totalPlays}${data.totalMinutes}${data.personaTitle}`;
  const barStartX = rx + 134;
  const barMaxX = rx + rw - 134;
  let bx = barStartX;
  let idx = 0;

  ctx.fillStyle = inkDark;
  while (bx < barMaxX - 10) {
    const code = seedStr.charCodeAt(idx % seedStr.length) + idx * 13;
    const barW = (code % 4) * 2 + 2; // 2, 4, 6, or 8px
    const gapW = ((code >> 2) % 3) * 2 + 3; // 3, 5, or 7px
    if (bx + barW > barMaxX) break;
    ctx.fillRect(bx, barcodeY, barW, barcodeH);
    bx += barW + gapW;
    idx++;
  }

  ctx.save();
  ctx.textAlign = "center";
  ctx.fillStyle = inkDark;
  ctx.font = `700 20px ${FONT_MONO}`;
  ctx.fillText(
    `GMF ${extractYear(data)}  ${orderNum}  ${formatNum(data.totalMinutes)}M`,
    centerX,
    barcodeY + barcodeH + 34
  );
  ctx.fillStyle = inkMuted;
  ctx.font = `600 18px ${FONT_MONO}`;
  ctx.fillText("THANK YOU FOR LISTENING · GAMIFY", centerX, barcodeY + barcodeH + 64);
  ctx.restore();
}

// ============================================================================
// Theme 4: Prismatic Gradient
// ============================================================================

function renderPrismaticPoster(
  ctx: CanvasRenderingContext2D,
  data: LookbackPosterData,
  artistImg: HTMLImageElement | null,
  trackImg: HTMLImageElement | null
): void {
  const W = POSTER_WIDTH;
  const H = POSTER_HEIGHT;

  // High-contrast vibrant diagonal prism gradient
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, "#ff1e7a");
  bg.addColorStop(0.38, "#7c3aed");
  bg.addColorStop(0.72, "#2563eb");
  bg.addColorStop(1, "#06b6d4");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Luminous radial prism orbs
  const orb1 = ctx.createRadialGradient(920, 260, 20, 920, 260, 480);
  orb1.addColorStop(0, "rgba(253, 224, 71, 0.55)");
  orb1.addColorStop(1, "rgba(253, 224, 71, 0)");
  ctx.fillStyle = orb1;
  ctx.fillRect(0, 0, W, H);

  const orb2 = ctx.createRadialGradient(140, 1580, 20, 140, 1580, 540);
  orb2.addColorStop(0, "rgba(34, 211, 238, 0.55)");
  orb2.addColorStop(1, "rgba(34, 211, 238, 0)");
  ctx.fillStyle = orb2;
  ctx.fillRect(0, 0, W, H);

  // Subtle geometric prism lines
  ctx.save();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.12)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, 560);
  ctx.lineTo(W, 240);
  ctx.moveTo(0, 1420);
  ctx.lineTo(W, 1140);
  ctx.stroke();
  ctx.restore();

  // Top contrast pill
  fillRoundedRect(ctx, 64, 68, 440, 54, 27, "rgba(9, 9, 15, 0.72)");
  ctx.fillStyle = "#ffffff";
  ctx.font = `800 22px ${FONT_SANS}`;
  ctx.fillText(
    truncateText(ctx, `GAMIFY · ${data.periodLabel.toUpperCase()}`, 396),
    90,
    103
  );

  ctx.save();
  ctx.textAlign = "right";
  ctx.fillStyle = "#ffffff";
  ctx.font = `800 24px ${FONT_SANS}`;
  ctx.fillText(truncateText(ctx, data.seasonName.toUpperCase(), 420), W - 64, 103);
  ctx.restore();

  // Oversized Display Minutes Hero
  const minsStr = formatNum(data.totalMinutes);
  const heroFontSize = minsStr.length > 7 ? 120 : minsStr.length > 5 ? 148 : 168;

  ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
  ctx.font = `800 26px ${FONT_SANS}`;
  ctx.fillText("MINUTES IN MOTION", 68, 214);

  ctx.fillStyle = "#ffffff";
  ctx.font = `900 ${heroFontSize}px ${FONT_SANS}`;
  ctx.fillText(minsStr, 62, 224 + heroFontSize * 0.92);

  const subY = 256 + heroFontSize;
  ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
  ctx.font = `700 30px ${FONT_SANS}`;
  ctx.fillText(
    `${formatNum(data.totalHours)} HOURS · ${formatNum(data.totalPlays)} PLAYS · ${formatNum(data.uniqueArtists)} ARTISTS`,
    68,
    subY
  );

  // High-contrast dark prism card for #1 Artist & #1 Anthem
  const cardY = 490;
  const cardH = 440;
  fillRoundedRect(ctx, 64, cardY, W - 128, cardH, 36, "rgba(10, 10, 22, 0.78)");
  strokeRoundedRect(ctx, 64, cardY, W - 128, cardH, 36, "rgba(255, 255, 255, 0.28)", 2);

  const heroArtist = data.topArtist ?? data.topArtists[0];
  const heroTrack = data.topTracks[0];

  const artX = 104;
  const artY = cardY + 52;
  const artSize = 336;
  const img = artistImg ?? trackImg;
  if (img) {
    drawImageCover(ctx, img, artX, artY, artSize, artSize, 26);
  } else {
    drawFallbackCover(
      ctx,
      artX,
      artY,
      artSize,
      artSize,
      26,
      heroArtist?.name ?? heroTrack?.title ?? "P",
      "#ec4899",
      "#6366f1"
    );
  }
  strokeRoundedRect(ctx, artX, artY, artSize, artSize, 26, "rgba(255, 255, 255, 0.45)", 2.5);

  const tx = artX + artSize + 38;
  const tMaxW = W - 104 - tx;

  ctx.fillStyle = "#fde047";
  ctx.font = `800 22px ${FONT_SANS}`;
  ctx.fillText("★ #1 ARTIST", tx, cardY + 96);

  ctx.fillStyle = "#ffffff";
  ctx.font = `900 46px ${FONT_SANS}`;
  const artistLines = wrapText(ctx, heroArtist?.name ?? "Your Favorite", tMaxW, 2);
  artistLines.forEach((line, i) => {
    ctx.fillText(line, tx, cardY + 150 + i * 54);
  });

  ctx.fillStyle = "rgba(226, 232, 240, 0.8)";
  ctx.font = `600 24px ${FONT_SANS}`;
  ctx.fillText(
    heroArtist ? `${formatNum(heroArtist.minutes)} min · ${formatNum(heroArtist.plays)} plays` : "",
    tx,
    cardY + 256
  );

  ctx.fillStyle = "#38bdf8";
  ctx.font = `800 22px ${FONT_SANS}`;
  ctx.fillText("♫ #1 ANTHEM", tx, cardY + 314);

  ctx.fillStyle = "#ffffff";
  ctx.font = `800 32px ${FONT_SANS}`;
  ctx.fillText(truncateText(ctx, heroTrack?.title ?? "On Repeat", tMaxW), tx, cardY + 356);

  ctx.fillStyle = "rgba(226, 232, 240, 0.78)";
  ctx.font = `600 22px ${FONT_SANS}`;
  ctx.fillText(
    heroTrack ? truncateText(ctx, `${heroTrack.artist} · ${formatNum(heroTrack.plays)} plays`, tMaxW) : "",
    tx,
    cardY + 392
  );

  // Persona Banner
  const persY = 968;
  fillRoundedRect(ctx, 64, persY, W - 128, 224, 32, "rgba(10, 10, 22, 0.72)");
  strokeRoundedRect(ctx, 64, persY, W - 128, 224, 32, "rgba(255, 255, 255, 0.24)", 2);

  ctx.fillStyle = "#f472b6";
  ctx.font = `800 22px ${FONT_SANS}`;
  ctx.fillText("YOUR LISTENING PERSONA", 104, persY + 58);

  ctx.fillStyle = "#ffffff";
  ctx.font = `900 54px ${FONT_SANS}`;
  ctx.fillText(truncateText(ctx, data.personaTitle || "Sonic Architect", W - 208), 104, persY + 124);

  ctx.fillStyle = "rgba(241, 245, 249, 0.85)";
  ctx.font = `600 26px ${FONT_SANS}`;
  ctx.fillText(truncateText(ctx, data.personaTagline || "", W - 208), 104, persY + 176);

  // Glowing Audio DNA Pills Grid
  const dnaY = 1232;
  ctx.fillStyle = "#ffffff";
  ctx.font = `800 24px ${FONT_SANS}`;
  ctx.fillText("AUDIO DNA", 68, dnaY);

  const pills: Array<{ label: string; value: string; glow: string }> = [
    { label: "AVG TEMPO", value: `${data.avgBpm} BPM`, glow: "#fde047" },
    { label: "LOSSLESS", value: `${Math.round(data.losslessPct)}%`, glow: "#34d399" },
    { label: "HARMONIC KEY", value: data.topCamelotKey || "MIXED", glow: "#38bdf8" },
    { label: "STREAK", value: `${data.streakDays} DAYS`, glow: "#f472b6" },
  ];

  const pillW = 462;
  const pillH = 128;
  pills.forEach((p, idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    const px = 64 + col * (pillW + 28);
    const py = dnaY + 26 + row * (pillH + 24);

    fillRoundedRect(ctx, px, py, pillW, pillH, 28, "rgba(10, 10, 22, 0.76)");
    strokeRoundedRect(ctx, px, py, pillW, pillH, 28, p.glow, 2.5);

    ctx.fillStyle = p.glow;
    ctx.font = `800 20px ${FONT_MONO}`;
    ctx.fillText(p.label, px + 32, py + 48);

    ctx.fillStyle = "#ffffff";
    ctx.font = `900 44px ${FONT_SANS}`;
    ctx.fillText(truncateText(ctx, p.value, pillW - 64), px + 32, py + 102);
  });

  // Top Genres / Artists ribbon
  const ribY = 1572;
  fillRoundedRect(ctx, 64, ribY, W - 128, 194, 30, "rgba(10, 10, 22, 0.68)");
  strokeRoundedRect(ctx, 64, ribY, W - 128, 194, 30, "rgba(255, 255, 255, 0.22)", 1.5);

  ctx.fillStyle = "#fde047";
  ctx.font = `800 20px ${FONT_SANS}`;
  ctx.fillText("TOP GENRES", 100, ribY + 48);

  const genres = data.topGenres.slice(0, 3);
  ctx.fillStyle = "#ffffff";
  ctx.font = `700 28px ${FONT_SANS}`;
  ctx.fillText(
    genres.length > 0
      ? truncateText(
          ctx,
          genres.map((g) => `${g.genre} ${Math.round(g.pct)}%`).join("  ·  "),
          W - 200
        )
      : "Eclectic Mix",
    100,
    ribY + 94
  );

  ctx.fillStyle = "#38bdf8";
  ctx.font = `800 20px ${FONT_SANS}`;
  ctx.fillText("TOP ROTATION", 100, ribY + 136);
  ctx.fillStyle = "rgba(241, 245, 249, 0.9)";
  ctx.font = `600 24px ${FONT_SANS}`;
  ctx.fillText(
    truncateText(
      ctx,
      data.topArtists
        .slice(0, 4)
        .map((a, i) => `#${i + 1} ${a.name}`)
        .join("  ·  ") || "Your Library",
      W - 200
    ),
    100,
    ribY + 172
  );

  // Footer
  ctx.fillStyle = "rgba(255, 255, 255, 0.9)";
  ctx.font = `700 22px ${FONT_SANS}`;
  ctx.fillText(
    data.coverageNote ? truncateText(ctx, data.coverageNote, 620) : "GAMIFY LOOKBACK 2.0",
    68,
    H - 68
  );

  ctx.save();
  ctx.textAlign = "right";
  ctx.font = `800 22px ${FONT_MONO}`;
  ctx.fillText("LOCAL HI-RES POSTER", W - 68, H - 68);
  ctx.restore();
}

// ============================================================================
// Public Poster & Slide Renderers
// ============================================================================

/**
 * Renders a crisp 1080×1920 (9:16) Lookback Poster onto the supplied canvas
 * for any of the 4 supported themes.
 */
export async function renderLookbackPosterToCanvas(
  canvas: HTMLCanvasElement,
  data: LookbackPosterData,
  theme: LookbackPosterThemeId
): Promise<void> {
  canvas.width = POSTER_WIDTH;
  canvas.height = POSTER_HEIGHT;

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const artistUrl = data.topArtist?.coverArtUrl ?? data.topArtists[0]?.coverArtUrl;
  const trackUrl = data.topTracks[0]?.coverArtUrl;

  let artistImg: HTMLImageElement | null = null;
  let trackImg: HTMLImageElement | null = null;

  // Receipt theme is pure typographic thermal paper; skip remote cover fetch
  if (theme !== "receipt") {
    if (artistUrl && trackUrl && artistUrl === trackUrl) {
      const shared = await loadImageSafe(artistUrl);
      artistImg = shared;
      trackImg = shared;
    } else {
      [artistImg, trackImg] = await Promise.all([
        loadImageSafe(artistUrl),
        loadImageSafe(trackUrl),
      ]);
    }
  }

  switch (theme) {
    case "editorial":
      renderEditorialPoster(ctx, data, artistImg, trackImg);
      break;
    case "vinyl":
      renderVinylPoster(ctx, data, artistImg, trackImg);
      break;
    case "receipt":
      renderReceiptPoster(ctx, data);
      break;
    case "prismatic":
      renderPrismaticPoster(ctx, data, artistImg, trackImg);
      break;
    default: {
      const _exhaustive: never = theme;
      void _exhaustive;
      renderEditorialPoster(ctx, data, artistImg, trackImg);
      break;
    }
  }
}

/**
 * Renders a crisp 1080×1920 (9:16) snapshot PNG of an individual Lookback story slide.
 */
export async function renderLookbackSlideToCanvas(
  canvas: HTMLCanvasElement,
  slide: LookbackSlideSnapshotData
): Promise<void> {
  canvas.width = POSTER_WIDTH;
  canvas.height = POSTER_HEIGHT;

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const W = POSTER_WIDTH;
  const H = POSTER_HEIGHT;
  const accent = slide.accentHex || "#8b5cf6";

  const coverImg = await loadImageSafe(slide.coverArtUrl);

  // Base dark editorial backdrop
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, "#0b0918");
  bg.addColorStop(0.5, "#110d24");
  bg.addColorStop(1, "#060812");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Soft ambient cover bleed
  if (coverImg) {
    ctx.save();
    ctx.globalAlpha = 0.22;
    drawImageCover(ctx, coverImg, 0, 0, W, 1020, 0);
    ctx.restore();

    const veil = ctx.createLinearGradient(0, 0, 0, 1040);
    veil.addColorStop(0, "rgba(11, 9, 24, 0.42)");
    veil.addColorStop(0.7, "rgba(17, 13, 36, 0.92)");
    veil.addColorStop(1, "rgba(17, 13, 36, 1)");
    ctx.fillStyle = veil;
    ctx.fillRect(0, 0, W, 1040);
  }

  // Accent radial glows
  const glowTop = ctx.createRadialGradient(540, 380, 40, 540, 380, 560);
  glowTop.addColorStop(0, hexToRgba(accent, 0.36));
  glowTop.addColorStop(1, hexToRgba(accent, 0));
  ctx.fillStyle = glowTop;
  ctx.fillRect(0, 0, W, H);

  const glowBot = ctx.createRadialGradient(200, 1620, 40, 200, 1620, 460);
  glowBot.addColorStop(0, hexToRgba(accent, 0.2));
  glowBot.addColorStop(1, hexToRgba(accent, 0));
  ctx.fillStyle = glowBot;
  ctx.fillRect(0, 0, W, H);

  // Top bar
  fillRoundedRect(ctx, 64, 72, 340, 50, 25, "rgba(255, 255, 255, 0.09)");
  strokeRoundedRect(ctx, 64, 72, 340, 50, 25, "rgba(255, 255, 255, 0.16)", 1.5);
  ctx.fillStyle = "#ffffff";
  ctx.font = `700 21px ${FONT_SANS}`;
  ctx.fillText("GAMIFY LOOKBACK", 92, 105);

  ctx.save();
  ctx.textAlign = "right";
  ctx.fillStyle = "rgba(226, 232, 240, 0.78)";
  ctx.font = `700 22px ${FONT_MONO}`;
  ctx.fillText(truncateText(ctx, slide.periodLabel.toUpperCase(), 420), W - 64, 105);
  ctx.restore();

  // Centered Artwork or Geometric Accent Emblem
  const artSize = 420;
  const artX = (W - artSize) / 2;
  const artY = 200;

  if (coverImg) {
    drawImageCover(ctx, coverImg, artX, artY, artSize, artSize, 36);
    strokeRoundedRect(ctx, artX, artY, artSize, artSize, 36, hexToRgba(accent, 0.6), 3);
  } else {
    drawFallbackCover(
      ctx,
      artX,
      artY,
      artSize,
      artSize,
      36,
      slide.slideTitle || "G",
      accent,
      "#1e1b4b"
    );
    strokeRoundedRect(ctx, artX, artY, artSize, artSize, 36, "rgba(255, 255, 255, 0.22)", 2);
  }

  // Eyebrow Pill
  const eyebrowText = (slide.eyebrow || "HIGHLIGHT").toUpperCase();
  ctx.font = `700 22px ${FONT_MONO}`;
  const pillW = Math.min(W - 160, Math.ceil(measureWidth(ctx, eyebrowText)) + 56);
  const pillX = (W - pillW) / 2;
  fillRoundedRect(ctx, pillX, 684, pillW, 48, 24, hexToRgba(accent, 0.24));
  strokeRoundedRect(ctx, pillX, 684, pillW, 48, 24, hexToRgba(accent, 0.55), 1.5);

  ctx.save();
  ctx.textAlign = "center";
  ctx.fillStyle = "#f8fafc";
  ctx.fillText(truncateText(ctx, eyebrowText, pillW - 36), W / 2, 716);

  // Slide Title
  ctx.fillStyle = "rgba(226, 232, 240, 0.85)";
  ctx.font = `700 38px ${FONT_SANS}`;
  ctx.fillText(truncateText(ctx, slide.slideTitle, W - 128), W / 2, 800);

  // Hero Value (auto-scaled for long strings)
  const heroText = slide.heroValue || "—";
  const heroFont = heroText.length > 16 ? 74 : heroText.length > 10 ? 96 : 124;
  ctx.fillStyle = "#ffffff";
  ctx.font = `900 ${heroFont}px ${FONT_SANS}`;
  ctx.fillText(truncateText(ctx, heroText, W - 120), W / 2, 932);

  // Hero Sublabel
  ctx.fillStyle = "rgba(203, 213, 225, 0.82)";
  ctx.font = `600 30px ${FONT_SANS}`;
  const subLines = wrapText(ctx, slide.heroSublabel || "", W - 160, 2);
  subLines.forEach((line, idx) => {
    ctx.fillText(line, W / 2, 1002 + idx * 42);
  });
  ctx.restore();

  // Highlights Frosted Glass Stack
  const listStartY = 1134;
  const highlights = (slide.highlights ?? []).filter((h) => h && h.trim().length > 0).slice(0, 5);

  highlights.forEach((item, idx) => {
    const y = listStartY + idx * 116;
    fillRoundedRect(ctx, 84, y, W - 168, 92, 24, "rgba(255, 255, 255, 0.065)");
    strokeRoundedRect(ctx, 84, y, W - 168, 92, 24, "rgba(255, 255, 255, 0.14)", 1.5);

    // Accent dot
    ctx.beginPath();
    ctx.arc(124, y + 46, 8, 0, Math.PI * 2);
    ctx.fillStyle = accent;
    ctx.fill();

    ctx.fillStyle = "#f8fafc";
    ctx.font = `600 28px ${FONT_SANS}`;
    ctx.fillText(truncateText(ctx, item, W - 260), 152, y + 56);
  });

  // Footer
  ctx.save();
  ctx.textAlign = "center";
  ctx.fillStyle = "rgba(148, 163, 184, 0.72)";
  ctx.font = `600 22px ${FONT_MONO}`;
  ctx.fillText("GAMIFY LOOKBACK 2.0 · LOCAL SLIDE SNAPSHOT", W / 2, H - 72);
  ctx.restore();
}

// ============================================================================
// Convenience Download Helpers (toBlob + toDataURL fallback)
// ============================================================================

async function triggerCanvasDownload(canvas: HTMLCanvasElement, filename: string): Promise<boolean> {
  if (typeof document === "undefined") return false;

  const clickDownload = (href: string, revokeAfter = false): boolean => {
    try {
      const a = document.createElement("a");
      a.href = href;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      if (revokeAfter && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        setTimeout(() => {
          try {
            URL.revokeObjectURL(href);
          } catch {
            // ignore
          }
        }, 1000);
      }
      return true;
    } catch {
      return false;
    }
  };

  // Prefer canvas.toBlob when available
  if (typeof canvas.toBlob === "function" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    try {
      const blob = await new Promise<Blob | null>((resolve) => {
        try {
          canvas.toBlob((b) => resolve(b), "image/png");
        } catch {
          resolve(null);
        }
      });
      if (blob) {
        const objectUrl = URL.createObjectURL(blob);
        if (clickDownload(objectUrl, true)) return true;
      }
    } catch {
      // Fall through to toDataURL fallback
    }
  }

  // Fallback to canvas.toDataURL
  try {
    const dataUrl = canvas.toDataURL("image/png");
    if (dataUrl) {
      return clickDownload(dataUrl, false);
    }
  } catch {
    // Tainted canvas or unsupported environment
  }

  return false;
}

/**
 * Renders a 1080×1920 Lookback Poster in the chosen theme and triggers a PNG download.
 */
export async function downloadLookbackPosterPng(
  data: LookbackPosterData,
  theme: LookbackPosterThemeId,
  filename?: string
): Promise<boolean> {
  if (typeof document === "undefined") return false;
  try {
    const canvas = document.createElement("canvas");
    await renderLookbackPosterToCanvas(canvas, data, theme);
    const outName =
      filename ||
      `gamify-lookback-${sanitizeFilename(data.periodLabel)}-${theme}.png`;
    return await triggerCanvasDownload(canvas, outName);
  } catch {
    return false;
  }
}

/**
 * Renders a 1080×1920 snapshot of the current Lookback slide and triggers a PNG download.
 */
export async function downloadLookbackSlidePng(
  slide: LookbackSlideSnapshotData,
  filename?: string
): Promise<boolean> {
  if (typeof document === "undefined") return false;
  try {
    const canvas = document.createElement("canvas");
    await renderLookbackSlideToCanvas(canvas, slide);
    const outName =
      filename ||
      `gamify-lookback-slide-${sanitizeFilename(slide.slideTitle)}.png`;
    return await triggerCanvasDownload(canvas, outName);
  } catch {
    return false;
  }
}
