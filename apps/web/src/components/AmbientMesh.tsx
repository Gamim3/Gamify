import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { extractAlbumAuroraPalette, type AuroraPalette } from "../lib/albumColorExtractor";
import { useMemorySaver } from "../lib/memorySaver";
import {
  getBackdropCapabilities,
  loadBackdropPrefs,
  subscribeBackdropPrefs,
} from "../lib/themeManager";
import { useEmifyStore } from "../store/useEmifyStore";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Dynamic ambient backdrop for the main workspace.
 * Supports 6 modes: off, album-mesh, aurora, starfield, wave-grid, and custom-media (image/GIF/video).
 * Automatically pauses canvas animations when the tab is hidden or prefers-reduced-motion is enabled.
 */
export function AmbientMesh() {
  const coverArtUrl = useEmifyStore((s) => s.currentTrack?.coverArtUrl ?? null);
  const trackPalette = useEmifyStore((s) => s.currentTrack?.palette ?? null);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const backdrop = useSyncExternalStore(subscribeBackdropPrefs, loadBackdropPrefs, loadBackdropPrefs);
  const memorySaver = useMemorySaver();
  const paused = memorySaver.shouldPauseEffects;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [extractedAurora, setExtractedAurora] = useState<AuroraPalette | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (paused) {
      video.pause();
    } else {
      void video.play().catch(() => {});
    }
  }, [paused, backdrop.mode, backdrop.customMediaUrl]);

  useEffect(() => {
    if (IS_GAMIFY_LITE || backdrop.mode !== "album-aurora" || !coverArtUrl) {
      return;
    }
    let cancelled = false;
    void extractAlbumAuroraPalette(coverArtUrl).then((pal) => {
      if (!cancelled && pal) setExtractedAurora(pal);
    });
    return () => {
      cancelled = true;
    };
  }, [backdrop.mode, coverArtUrl]);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.backdrop = IS_GAMIFY_LITE ? "off" : backdrop.mode;
    }
  }, [backdrop.mode]);

  // Canvas animation for starfield, starfield-mesh & wave-grid modes
  useEffect(() => {
    if (IS_GAMIFY_LITE || paused) return;
    if (
      backdrop.mode !== "starfield" &&
      backdrop.mode !== "starfield-mesh" &&
      backdrop.mode !== "wave-grid"
    ) {
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reduced = prefersReducedMotion();
    let rafId = 0;
    let width = (canvas.width = window.innerWidth);
    let height = (canvas.height = window.innerHeight);

    const onResize = () => {
      if (!canvas) return;
      width = canvas.width = window.innerWidth;
      height = canvas.height = window.innerHeight;
    };
    window.addEventListener("resize", onResize);

    // Starfield particles
    const stars = Array.from({ length: 110 }, () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      r: 0.6 + Math.random() * 1.8,
      speed: 0.15 + Math.random() * 0.55,
      alpha: 0.25 + Math.random() * 0.65,
      twinkle: Math.random() * Math.PI * 2,
    }));

    let t = 0;
    const renderFrame = () => {
      if (document.visibilityState === "hidden") {
        rafId = window.requestAnimationFrame(renderFrame);
        return;
      }

      const accent =
        getComputedStyle(document.documentElement).getPropertyValue("--gamify-accent").trim() ||
        "#8b5cf6";
      ctx.clearRect(0, 0, width, height);
      const speedMult = reduced ? 0 : isPlaying ? 1.45 : 0.65;
      t += 0.012 * speedMult;

      if (backdrop.mode === "starfield" || backdrop.mode === "starfield-mesh") {
        for (const s of stars) {
          s.y -= s.speed * speedMult;
          if (s.y < -4) {
            s.y = height + 4;
            s.x = Math.random() * width;
          }
          const a = s.alpha * (0.65 + 0.35 * Math.sin(t * 2 + s.twinkle)) * backdrop.intensity;
          ctx.fillStyle = `rgba(226, 232, 240, ${a.toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
          ctx.fill();
        }
        if (backdrop.mode === "starfield") {
          // Subtle nebula glow when not layered over album art
          const grad = ctx.createRadialGradient(
            width * 0.72,
            height * 0.25,
            20,
            width * 0.72,
            height * 0.25,
            Math.max(width, height) * 0.55
          );
          grad.addColorStop(0, `${accent}26`);
          grad.addColorStop(1, "transparent");
          ctx.fillStyle = grad;
          ctx.fillRect(0, 0, width, height);
        }
      } else if (backdrop.mode === "wave-grid") {
        const horizon = height * 0.54;
        ctx.save();
        ctx.globalAlpha = 0.28 * backdrop.intensity;
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1;

        // Perspective horizontal lines scrolling toward viewer
        const rows = 14;
        const offset = (t * 0.9) % 1;
        for (let i = 0; i <= rows; i++) {
          const p = (i + offset) / rows;
          const y = horizon + p * p * (height - horizon);
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(width, y);
          ctx.stroke();
        }
        // Perspective converging vertical lines
        const cols = 14;
        const cx = width * 0.5;
        for (let i = -cols; i <= cols; i++) {
          ctx.beginPath();
          ctx.moveTo(cx + i * 26, horizon);
          ctx.lineTo(cx + i * 190, height);
          ctx.stroke();
        }
        // Horizon glow band
        const hGrad = ctx.createLinearGradient(0, horizon - 110, 0, horizon + 80);
        hGrad.addColorStop(0, "transparent");
        hGrad.addColorStop(0.55, `${accent}44`);
        hGrad.addColorStop(1, "transparent");
        ctx.fillStyle = hGrad;
        ctx.fillRect(0, horizon - 110, width, 190);
        ctx.restore();
      }

      if (!reduced) {
        rafId = window.requestAnimationFrame(renderFrame);
      }
    };

    renderFrame();
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", onResize);
    };
  }, [backdrop.mode, backdrop.intensity, isPlaying, paused]);

  if (IS_GAMIFY_LITE || backdrop.mode === "off") {
    return (
      <div
        aria-hidden="true"
        className="emify-ambient-root pointer-events-none fixed inset-0 -z-10 bg-[#0b0c12]"
      />
    );
  }

  const caps = getBackdropCapabilities(backdrop.mode);
  const filterParts: string[] = [];
  if (caps.brightness && backdrop.brightness !== 1) {
    filterParts.push(`brightness(${backdrop.brightness})`);
  }
  if (caps.blur && (backdrop.blur ?? 0) > 0) {
    filterParts.push(`blur(${backdrop.blur}px)`);
  }
  const wrapperFilter = filterParts.length > 0 ? filterParts.join(" ") : undefined;
  const wrapperTransform =
    caps.blur && (backdrop.blur ?? 0) > 0
      ? `scale(${(1 + backdrop.blur * 0.003).toFixed(3)})`
      : undefined;

  const fallbackToDefault =
    memorySaver.shouldFallbackToDefault && backdrop.mode !== "album-mesh";

  return (
    <div
      aria-hidden="true"
      data-backdrop-mode={fallbackToDefault ? "default-fallback" : backdrop.mode}
      className="emify-ambient-root pointer-events-none fixed inset-0 -z-10 overflow-hidden bg-[#0a0b10]"
    >
      {backdrop.mode !== "album-mesh" && (
        <div
          className={`absolute inset-0 transition-opacity duration-700 ease-out ${
            fallbackToDefault ? "opacity-100" : "opacity-0"
          }`}
        >
          <div
            className="emify-ambient-orb absolute -left-[14%] -top-[20%] h-[58vh] w-[58vw] rounded-full blur-[155px]"
            style={{
              opacity: 0.16,
              background: "radial-gradient(circle, var(--gamify-accent, #6d28d9), transparent 70%)",
            }}
          />
        </div>
      )}
      <div
        className={`absolute inset-0 transition-[filter,transform,opacity] duration-700 ease-out ${
          fallbackToDefault ? "opacity-0" : "opacity-100"
        }`}
        style={{
          filter: wrapperFilter,
          transform: wrapperTransform,
        }}
      >
      {(backdrop.mode === "album-mesh" || backdrop.mode === "starfield-mesh") &&
        (coverArtUrl ? (
          <>
            <img
              src={coverArtUrl}
              alt=""
              loading="lazy"
              decoding="async"
              style={{ opacity: (backdrop.mode === "starfield-mesh" ? 0.28 : 0.22) * backdrop.intensity }}
              className="emify-ambient-img h-full w-full scale-125 object-cover blur-[110px] saturate-150 transition-all duration-700"
            />
            <div className="emify-ambient-scrim absolute inset-0 bg-gradient-to-b from-[#0a0b10]/20 via-[#0a0b10]/35 to-[#0a0b10]/60" />
          </>
        ) : (
          <>
            <div
              className="emify-ambient-orb absolute -left-[14%] -top-[20%] h-[58vh] w-[58vw] rounded-full blur-[155px]"
              style={{
                opacity: 0.18 * backdrop.intensity,
                background: "radial-gradient(circle, var(--gamify-accent, #6d28d9), transparent 70%)",
              }}
            />
            <div
              className="emify-ambient-orb absolute -bottom-[24%] -right-[12%] h-[56vh] w-[56vw] rounded-full blur-[155px]"
              style={{
                opacity: 0.15 * backdrop.intensity,
                background: "radial-gradient(circle, var(--gamify-accent, #4338ca), transparent 70%)",
              }}
            />
          </>
        ))}

      {backdrop.mode === "aurora" && (
        <>
          <div
            className="emify-ambient-orb gamify-aurora-blob-a absolute -left-[12%] -top-[22%] h-[70vh] w-[70vw] rounded-full blur-[120px]"
            style={{
              opacity: 0.34 * backdrop.intensity,
              background:
                "radial-gradient(circle at 35% 35%, var(--gamify-accent, #8b5cf6), rgba(56, 189, 248, 0.45) 52%, transparent 74%)",
            }}
          />
          <div
            className="emify-ambient-orb gamify-aurora-blob-b absolute -bottom-[22%] -right-[12%] h-[68vh] w-[68vw] rounded-full blur-[130px]"
            style={{
              opacity: 0.30 * backdrop.intensity,
              background:
                "radial-gradient(circle at 60% 60%, rgba(236, 72, 153, 0.62), var(--gamify-accent, #6d28d9) 46%, transparent 74%)",
            }}
          />
          <div
            className="emify-ambient-orb gamify-aurora-ribbon-c absolute left-[8%] top-[12%] h-[42vh] w-[84vw] rounded-full blur-[95px]"
            style={{
              opacity: 0.26 * backdrop.intensity,
              background:
                "linear-gradient(95deg, transparent 0%, rgba(52, 211, 153, 0.55) 30%, rgba(56, 189, 248, 0.6) 60%, transparent 100%)",
            }}
          />
          <div
            className="emify-ambient-orb gamify-aurora-ribbon-d absolute bottom-[14%] right-[6%] h-[38vh] w-[78vw] rounded-full blur-[100px]"
            style={{
              opacity: 0.24 * backdrop.intensity,
              background:
                "linear-gradient(265deg, transparent 0%, rgba(168, 85, 247, 0.6) 35%, rgba(244, 63, 94, 0.5) 68%, transparent 100%)",
            }}
          />
        </>
      )}

      {backdrop.mode === "album-aurora" && (() => {
        const c1 = extractedAurora?.[0] || trackPalette?.[0] || "hsl(265 72% 58%)";
        const c2 = extractedAurora?.[1] || trackPalette?.[1] || "hsl(195 75% 56%)";
        const c3 = extractedAurora?.[2] || trackPalette?.[2] || "hsl(330 74% 58%)";
        return (
          <>
            {coverArtUrl && (
              <img
                src={coverArtUrl}
                alt=""
                loading="lazy"
                decoding="async"
                style={{ opacity: 0.14 * backdrop.intensity }}
                className="emify-ambient-img h-full w-full scale-125 object-cover blur-[125px] saturate-150 transition-all duration-1000"
              />
            )}
            <div
              className="emify-ambient-orb gamify-aurora-blob-a absolute -left-[12%] -top-[22%] h-[74vh] w-[74vw] rounded-full blur-[115px] saturate-150 transition-all duration-1000"
              style={{
                opacity: 0.46 * backdrop.intensity,
                background: `radial-gradient(circle at 35% 35%, ${c1}, ${c2} 52%, transparent 74%)`,
              }}
            />
            <div
              className="emify-ambient-orb gamify-aurora-blob-b absolute -bottom-[22%] -right-[12%] h-[72vh] w-[72vw] rounded-full blur-[125px] saturate-150 transition-all duration-1000"
              style={{
                opacity: 0.42 * backdrop.intensity,
                background: `radial-gradient(circle at 60% 60%, ${c2}, ${c3} 48%, transparent 74%)`,
              }}
            />
            <div
              className="emify-ambient-orb gamify-aurora-ribbon-c absolute left-[6%] top-[10%] h-[46vh] w-[88vw] rounded-full blur-[90px] saturate-150 transition-all duration-1000"
              style={{
                opacity: 0.36 * backdrop.intensity,
                background: `linear-gradient(95deg, transparent 0%, ${c1} 28%, ${c3} 64%, transparent 100%)`,
              }}
            />
            <div
              className="emify-ambient-orb gamify-aurora-ribbon-d absolute bottom-[12%] right-[6%] h-[42vh] w-[82vw] rounded-full blur-[95px] saturate-150 transition-all duration-1000"
              style={{
                opacity: 0.34 * backdrop.intensity,
                background: `linear-gradient(265deg, transparent 0%, ${c3} 32%, ${c2} 68%, transparent 100%)`,
              }}
            />
          </>
        );
      })()}

      {(backdrop.mode === "starfield" ||
        backdrop.mode === "starfield-mesh" ||
        backdrop.mode === "wave-grid") && (
        <canvas ref={canvasRef} className="absolute inset-0 h-full w-full" />
      )}

      {backdrop.mode === "custom-media" && backdrop.customMediaUrl && (
        <>
          {backdrop.customMediaKind === "video" ? (
            <video
              ref={videoRef}
              src={backdrop.customMediaUrl}
              autoPlay={!paused}
              loop
              muted
              playsInline
              style={{ opacity: 0.85 * backdrop.intensity }}
              className="h-full w-full object-cover"
            />
          ) : (
            <img
              src={backdrop.customMediaUrl}
              alt=""
              style={{ opacity: 0.85 * backdrop.intensity }}
              className="h-full w-full object-cover"
            />
          )}
          <div className="emify-ambient-scrim absolute inset-0 bg-gradient-to-b from-black/25 via-black/35 to-black/55" />
        </>
      )}
      </div>
    </div>
  );
}
