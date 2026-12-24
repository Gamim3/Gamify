/**
 * Cohesive, average-anchored cover art palette extractor for Album Aurora & Fullscreen Backdrops.
 * - Anchors colors near the album cover's true dominant/average tones so backgrounds feel natural
 *   next to the artwork instead of pulling jarring neon outliers.
 * - Excludes white on dark backgrounds (only allowing one very diluted soft-white accent when
 *   the entire album cover is overwhelmingly white).
 */

export type AuroraPalette = [string, string, string];

const paletteCache = new Map<string, AuroraPalette>();

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
  else if (max === gn) h = ((bn - rn) / d + 2) * 60;
  else h = ((rn - gn) / d + 4) * 60;
  return [h, s, l];
}

function hslToCss(h: number, s: number, l: number): string {
  const hn = ((h % 360) + 360) % 360;
  const sn = Math.round(Math.min(1, Math.max(0, s)) * 100);
  const ln = Math.round(Math.min(1, Math.max(0, l)) * 100);
  return `hsl(${Math.round(hn)} ${sn}% ${ln}%)`;
}

function hueDistance(a: number, b: number): number {
  const diff = Math.abs((((a - b) % 360) + 360) % 360);
  return diff > 180 ? 360 - diff : diff;
}

/**
 * Gently lift very dark colors and tame harsh saturation/brightness so colors sit
 * cohesively next to the cover art without turning earthy/muted covers into neon.
 */
function balanceForBackdrop(h: number, s: number, l: number): [number, number, number] {
  const nextL = Math.min(0.58, Math.max(0.38, l < 0.30 ? 0.39 + l * 0.30 : l));
  const nextS = s < 0.10 ? 0.24 : Math.min(0.74, Math.max(0.28, s * 1.02));
  return [((h % 360) + 360) % 360, nextS, nextL];
}

function extractFromImage(img: HTMLImageElement): AuroraPalette | null {
  try {
    const size = 48;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);

    // 18 hue bins (20 deg each) weighted primarily by real pixel area (not tiny neon outliers)
    const bins = Array.from({ length: 18 }, () => ({
      weight: 0,
      hSin: 0,
      hCos: 0,
      sSum: 0,
      lSum: 0,
    }));

    let totalOpaque = 0;
    let whitePixels = 0;
    let avgSin = 0;
    let avgCos = 0;
    let avgWeight = 0;

    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 180) continue;
      totalOpaque++;
      const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);

      // Track mostly-white pixels separately and exclude white from normal dark-backdrop bins
      if (l > 0.80 && s < 0.22) {
        whitePixels++;
        continue;
      }
      // Exclude near-pure black pixels
      if (l < 0.06) continue;

      // Area-first weighting with only a mild saturation preference (avoids tiny garish specks)
      const lWeight = 1 - Math.abs(l - 0.48) * 0.9;
      const w = Math.max(0.15, (0.65 + Math.min(s, 0.75) * 0.75) * Math.max(0.25, lWeight));
      const binIdx = Math.min(17, Math.floor((((h % 360) + 360) % 360) / 20));
      const rad = (h * Math.PI) / 180;
      const bin = bins[binIdx];
      bin.weight += w;
      bin.hSin += Math.sin(rad) * w;
      bin.hCos += Math.cos(rad) * w;
      bin.sSum += s * w;
      bin.lSum += l * w;

      avgSin += Math.sin(rad) * w;
      avgCos += Math.cos(rad) * w;
      avgWeight += w;
    }

    const whiteRatio = totalOpaque > 0 ? whitePixels / totalOpaque : 0;
    const isMostlyWhiteAlbum = whiteRatio >= 0.65;

    const ranked = bins
      .filter((b) => b.weight > 1.0)
      .map((b) => {
        const avgH = ((Math.atan2(b.hSin, b.hCos) * 180) / Math.PI + 360) % 360;
        const avgS = b.sSum / b.weight;
        const avgL = b.lSum / b.weight;
        // Favor dominant area first, with mild preference for non-grey tones
        const score = b.weight * (0.78 + Math.min(avgS, 0.65) * 0.65);
        return { h: avgH, s: avgS, l: avgL, weight: b.weight, score };
      })
      .sort((a, b) => b.score - a.score);

    // Handle an almost completely white cover (e.g. Beatles White Album)
    if (ranked.length === 0) {
      if (isMostlyWhiteAlbum) {
        return ["hsl(220 14% 46%)", "hsl(235 16% 52%)", "hsl(215 10% 66%)"];
      }
      return null;
    }

    // Blend top bin slightly toward the cover's overall average hue for true visual cohesion
    const overallAvgH =
      avgWeight > 0 ? ((Math.atan2(avgSin, avgCos) * 180) / Math.PI + 360) % 360 : ranked[0].h;
    const primaryRaw = ranked[0];
    const p1 = balanceForBackdrop(primaryRaw.h, primaryRaw.s, primaryRaw.l);
    const minCompanionWeight = primaryRaw.weight * 0.09;

    // Pick secondary from real album colors close to the average/dominant family (18°..75° away)
    const cand2 =
      ranked.find(
        (c) =>
          c.weight >= minCompanionWeight &&
          hueDistance(c.h, p1[0]) >= 18 &&
          hueDistance(c.h, p1[0]) <= 78
      ) ??
      ranked.find((c) => c.weight >= minCompanionWeight && hueDistance(c.h, p1[0]) >= 18);

    const p2: [number, number, number] = cand2
      ? balanceForBackdrop(cand2.h, cand2.s, cand2.l)
      : // Gentle analogous companion (+28 deg, slightly lifted)
        [(p1[0] + 28) % 360, Math.min(0.68, p1[1] * 0.96), Math.min(0.58, p1[2] + 0.06)];

    // Pick tertiary: if the WHOLE album is mostly white, allow one very diluted soft-white accent;
    // otherwise pick another real harmonious color near the album's average family.
    let p3: [number, number, number];
    if (isMostlyWhiteAlbum) {
      p3 = [overallAvgH, 0.12, 0.68];
    } else {
      const cand3 =
        ranked.find(
          (c) =>
            c.weight >= minCompanionWeight &&
            hueDistance(c.h, p1[0]) >= 18 &&
            hueDistance(c.h, p2[0]) >= 18 &&
            hueDistance(c.h, overallAvgH) <= 95
        ) ??
        ranked.find(
          (c) =>
            c.weight >= minCompanionWeight * 0.7 &&
            hueDistance(c.h, p1[0]) >= 22 &&
            hueDistance(c.h, p2[0]) >= 22
        );
      p3 = cand3
        ? balanceForBackdrop(cand3.h, cand3.s, cand3.l)
        : // Subtle analogous counterpart on the opposite side (-26 deg)
          [(p1[0] + 334) % 360, Math.min(0.66, p1[1] * 0.92), Math.max(0.38, p1[2] - 0.04)];
    }

    return [
      hslToCss(p1[0], p1[1], p1[2]),
      hslToCss(p2[0], p2[1], p2[2]),
      hslToCss(p3[0], p3[1], p3[2]),
    ];
  } catch {
    return null;
  }
}

export function extractAlbumAuroraPalette(coverArtUrl: string): Promise<AuroraPalette | null> {
  if (!coverArtUrl || typeof window === "undefined" || typeof document === "undefined") {
    return Promise.resolve(null);
  }
  const cached = paletteCache.get(coverArtUrl);
  if (cached) return Promise.resolve(cached);

  return new Promise((resolve) => {
    const img = new window.Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const extracted = extractFromImage(img);
      if (extracted) {
        if (paletteCache.size > 120) {
          const oldest = paletteCache.keys().next().value;
          if (oldest) paletteCache.delete(oldest);
        }
        paletteCache.set(coverArtUrl, extracted);
      }
      resolve(extracted);
    };
    img.onerror = () => resolve(null);
    img.src = coverArtUrl;
  });
}
