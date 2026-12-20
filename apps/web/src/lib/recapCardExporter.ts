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
