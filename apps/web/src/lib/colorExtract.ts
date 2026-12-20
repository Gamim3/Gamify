/**
 * Real album-art dominant color extraction for Now Playing UltraBlur.
 * Samples a downscaled 24x24 canvas to extract two rich, non-muddy dominant colors
 * with an in-memory cache and graceful fallback when cover art blocks CORS.
 */

const colorCache = new Map<string, [string, string, string]>();

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return `#${[clamp(r), clamp(g), clamp(b)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

function saturationScore(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const luma = (max + min) / 2;
  if (luma < 28 || luma > 235) return 0; // ignore near-black and near-white
  const sat = max === 0 ? 0 : (max - min) / max;
  return sat * (1 - Math.abs(luma - 128) / 140);
}

export async function extractAlbumColors(
  imageUrl?: string,
  fallback: [string, string, string] = ["#6366f1", "#4c1d95", "#0e0f15"]
): Promise<[string, string, string]> {
  if (!imageUrl || typeof document === "undefined") return fallback;
  const cached = colorCache.get(imageUrl);
  if (cached) return cached;

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    const finish = (palette: [string, string, string]) => {
      colorCache.set(imageUrl, palette);
      if (colorCache.size > 120) {
        const firstKey = colorCache.keys().next().value;
        if (firstKey) colorCache.delete(firstKey);
      }
      resolve(palette);
    };

    img.onload = () => {
      try {
        const size = 24;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) {
          finish(fallback);
          return;
        }
        ctx.drawImage(img, 0, 0, size, size);
        const { data } = ctx.getImageData(0, 0, size, size);

        // Quantize pixels into coarse buckets and rank by vibrancy * frequency
        const buckets = new Map<string, { r: number; g: number; b: number; count: number; score: number }>();
        for (let i = 0; i < data.length; i += 4) {
          const a = data[i + 3];
          if (a < 180) continue;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const s = saturationScore(r, g, b);
          if (s <= 0.04) continue;
          const key = `${r >> 5}-${g >> 5}-${b >> 5}`;
          const existing = buckets.get(key);
          if (existing) {
            existing.r += r;
            existing.g += g;
            existing.b += b;
            existing.count += 1;
            existing.score += s;
          } else {
            buckets.set(key, { r, g, b, count: 1, score: s });
          }
        }

        const ranked = Array.from(buckets.values()).sort((a, b) => b.score - a.score);
        if (ranked.length === 0) {
          finish(fallback);
          return;
        }

        const primary = ranked[0];
        const pR = primary.r / primary.count;
        const pG = primary.g / primary.count;
        const pB = primary.b / primary.count;

        // Pick a secondary bucket that is perceptually distinct from primary
        const secondary =
          ranked.find((cand) => {
            const cR = cand.r / cand.count;
            const cG = cand.g / cand.count;
            const cB = cand.b / cand.count;
            return Math.hypot(cR - pR, cG - pG, cB - pB) > 55;
          }) ?? ranked[1] ?? primary;

        const sR = secondary.r / secondary.count;
        const sG = secondary.g / secondary.count;
        const sB = secondary.b / secondary.count;

        finish([rgbToHex(pR, pG, pB), rgbToHex(sR, sG, sB), "#0b0c12"]);
      } catch {
        finish(fallback);
      }
    };

    img.onerror = () => finish(fallback);
    img.src = imageUrl;
  });
}
