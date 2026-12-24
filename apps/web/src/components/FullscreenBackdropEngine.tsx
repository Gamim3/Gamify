import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { extractAlbumAuroraPalette, type AuroraPalette } from "../lib/albumColorExtractor";
import { audioEngine } from "../lib/audioEngine";
import { useMemorySaver } from "../lib/memorySaver";
import {
  getFullscreenBackdropCapabilities,
  loadBackdropPrefs,
  loadFullscreenBackdropPrefs,
  subscribeBackdropPrefs,
  subscribeFullscreenBackdropPrefs,
} from "../lib/themeManager";
import {
  extractAudioUniforms,
  initWebGL2ShaderRenderer,
  type WebGL2ShaderRenderer,
} from "../lib/webglShaders";
import type { Track } from "../types/music";
import {
  MyxerCassetteBackdrop,
  type BackdropAutoMixStatus,
} from "./MyxerCassetteBackdrop";

interface FullscreenBackdropEngineProps {
  track: Track;
  nextTrack: Track | null;
  activeDeck: "A" | "B";
  isPlaying: boolean;
  isTransitioning: boolean;
  autoMixStatus: BackdropAutoMixStatus | null;
  ultraBlurColors: [string, string];
  activeLyricText?: string | null;
}

export function FullscreenBackdropEngine({
  track,
  nextTrack,
  activeDeck,
  isPlaying,
  isTransitioning,
  autoMixStatus,
  ultraBlurColors,
  activeLyricText,
}: FullscreenBackdropEngineProps) {
  const prefs = useSyncExternalStore(
    subscribeFullscreenBackdropPrefs,
    loadFullscreenBackdropPrefs,
    loadFullscreenBackdropPrefs
  );
  const mainBackdrop = useSyncExternalStore(
    subscribeBackdropPrefs,
    loadBackdropPrefs,
    loadBackdropPrefs
  );
  const memorySaver = useMemorySaver();
  const paused = memorySaver.shouldPauseEffects;

  const [auroraPalette, setAuroraPalette] = useState<AuroraPalette | null>(null);
  const [nextPalette, setNextPalette] = useState<AuroraPalette | null>(null);
  const [webglUnavailable, setWebglUnavailable] = useState(false);

  const canvas2dRef = useRef<HTMLCanvasElement | null>(null);
  const shaderCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<WebGL2ShaderRenderer | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  // Extract balanced 3-color album palette for Aurora, Reactive, Songtext, and Myxer modes
  useEffect(() => {
    if (!track.coverArtUrl) return;
    let cancelled = false;
    void extractAlbumAuroraPalette(track.coverArtUrl).then((pal) => {
      if (!cancelled && pal) setAuroraPalette(pal);
    });
    return () => {
      cancelled = true;
    };
  }, [track.coverArtUrl]);

  useEffect(() => {
    if (prefs.mode !== "myxer" || !nextTrack?.coverArtUrl) return;
    let cancelled = false;
    void extractAlbumAuroraPalette(nextTrack.coverArtUrl).then((pal) => {
      if (!cancelled && pal) setNextPalette(pal);
    });
    return () => {
      cancelled = true;
    };
  }, [prefs.mode, nextTrack?.coverArtUrl]);

  // Pause/resume custom video background under Memory Saver
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (paused) {
      video.pause();
    } else {
      void video.play().catch(() => {});
    }
  }, [paused, prefs.mode, prefs.customShareMain, prefs.customMediaUrl, mainBackdrop.customMediaUrl]);

  const c1 = auroraPalette?.[0] || ultraBlurColors[0] || "hsl(265 72% 58%)";
  const c2 = auroraPalette?.[1] || ultraBlurColors[1] || "hsl(195 75% 56%)";
  const c3 = auroraPalette?.[2] || "hsl(330 74% 58%)";

  // Reactive WebGL2 MilkDrop shader loop
  const useWebglMilkdrop =
    prefs.mode === "reactive" && prefs.reactiveStyle === "milkdrop" && !webglUnavailable;

  useEffect(() => {
    if (!useWebglMilkdrop || paused) return;
    const canvas = shaderCanvasRef.current;
    if (!canvas) return;

    const isMobile = typeof window !== "undefined" && window.innerWidth < 768;
    const dpr = Math.min(window.devicePixelRatio || 1, isMobile ? 1.0 : 1.5);
    const resize = () => {
      canvas.width = Math.max(320, Math.floor(window.innerWidth * dpr * 0.65));
      canvas.height = Math.max(200, Math.floor(window.innerHeight * dpr * 0.65));
    };
    resize();
    window.addEventListener("resize", resize);

    const renderer = initWebGL2ShaderRenderer(canvas, prefs.shaderPreset);
    if (!renderer) {
      setWebglUnavailable(true);
      window.removeEventListener("resize", resize);
      return;
    }
    rendererRef.current = renderer;
    audioEngine.setVisualizerActive?.(true);

    let rafId = 0;
    let phase = 0;
    const startMs = performance.now();

    const frame = (nowMs: number) => {
      const freq = audioEngine.getFrequencyData?.();
      phase += isPlaying ? 0.045 : 0.008;
      const bands = extractAudioUniforms(freq, isPlaying, phase);
      renderer.render({
        time: (nowMs - startMs) / 1000,
        width: canvas.width,
        height: canvas.height,
        bass: bands.bass,
        mid: bands.mid,
        treble: bands.treble,
        energy: bands.energy,
      });
      rafId = window.requestAnimationFrame(frame);
    };

    rafId = window.requestAnimationFrame(frame);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", resize);
      renderer.dispose();
      rendererRef.current = null;
      audioEngine.setVisualizerActive?.(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useWebglMilkdrop, paused, isPlaying]);

  // Switch MilkDrop shader preset in-place without recreating the WebGL2 context
  useEffect(() => {
    if (useWebglMilkdrop && rendererRef.current) {
      rendererRef.current.setPreset(prefs.shaderPreset);
    }
  }, [useWebglMilkdrop, prefs.shaderPreset]);

  // Reactive 2D Canvas loop (beat-pulse, radial-halo, reactive-aurora, synthwave-grid, or milkdrop fallback)
  const useReactive2d =
    prefs.mode === "reactive" && (prefs.reactiveStyle !== "milkdrop" || webglUnavailable);

  useEffect(() => {
    if (!useReactive2d || paused) return;
    const canvas = canvas2dRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const isMobile = typeof window !== "undefined" && window.innerWidth < 768;
    const dpr = Math.min(window.devicePixelRatio || 1, isMobile ? 1.15 : 1.5);
    let width = 0;
    let height = 0;

    const resize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.max(320, Math.floor(width * dpr));
      canvas.height = Math.max(200, Math.floor(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);
    audioEngine.setVisualizerActive?.(true);

    // Floating beat particles for radial-halo & beat-pulse
    const particleCount = isMobile ? 36 : 72;
    const particles = Array.from({ length: particleCount }, () => ({
      angle: Math.random() * Math.PI * 2,
      dist: 0.14 + Math.random() * 0.42,
      speed: 0.002 + Math.random() * 0.006,
      size: 1.2 + Math.random() * 2.8,
    }));

    // Smoothed EQ bar heights + falling peak-hold caps
    const eqCount = isMobile ? 32 : 64;
    const eqSmooth = new Float32Array(eqCount);
    const eqPeaks = new Float32Array(eqCount);

    let rafId = 0;
    let phase = 0;
    let smoothBass = 0;
    let smoothEnergy = 0;

    const renderFrame = () => {
      const freq = audioEngine.getFrequencyData?.();
      phase += isPlaying ? 0.032 : 0.007;
      const bands = extractAudioUniforms(freq, isPlaying, phase);
      smoothBass += (bands.bass - smoothBass) * 0.22;
      smoothEnergy += (bands.energy - smoothEnergy) * 0.18;

      ctx.clearRect(0, 0, width, height);
      const style = prefs.reactiveStyle === "milkdrop" ? "beat-pulse" : prefs.reactiveStyle;
      const cx = width * 0.5;
      const cy = height * 0.5;
      const minDim = Math.min(width, height);

      if (style === "eq-bars" || style === "eq-mirror") {
        // Compute smoothed log-spaced EQ bands + gravity peak caps
        const usableBins = freq ? Math.min(freq.length, 128) : 64;
        for (let i = 0; i < eqCount; i++) {
          const norm = i / Math.max(1, eqCount - 1);
          const bin = Math.min(
            usableBins - 1,
            Math.floor(Math.pow(norm, 1.45) * (usableBins - 1))
          );
          const target =
            freq && isPlaying
              ? freq[bin] / 255
              : isPlaying
                ? 0.2 +
                  0.35 * Math.abs(Math.sin(phase * 1.9 + i * 0.28)) +
                  0.2 * Math.abs(Math.cos(phase * 1.1 - i * 0.14))
                : 0.06 + 0.04 * Math.sin(phase + i * 0.2);
          eqSmooth[i] += (target - eqSmooth[i]) * 0.28;
          if (eqSmooth[i] > eqPeaks[i]) {
            eqPeaks[i] = eqSmooth[i];
          } else {
            eqPeaks[i] = Math.max(eqSmooth[i], eqPeaks[i] - 0.008);
          }
        }

        const gap = isMobile ? 4 : 6;
        const totalPad = width * 0.06;
        const drawW = width - totalPad * 2;
        const barW = Math.max(3, (drawW - gap * (eqCount - 1)) / eqCount);
        const grad = ctx.createLinearGradient(0, height, 0, height * 0.18);
        grad.addColorStop(0, c2);
        grad.addColorStop(0.55, c1);
        grad.addColorStop(1, c3);

        ctx.save();
        if (style === "eq-bars") {
          const maxBarH = height * 0.68;
          const baseY = height * 0.94;
          for (let i = 0; i < eqCount; i++) {
            const x = totalPad + i * (barW + gap);
            const h = Math.max(4, eqSmooth[i] * maxBarH);
            const y = baseY - h;
            ctx.globalAlpha = (0.36 + eqSmooth[i] * 0.56) * prefs.intensity;
            ctx.fillStyle = grad;
            ctx.beginPath();
            ctx.roundRect(x, y, barW, h, [barW * 0.45, barW * 0.45, 2, 2]);
            ctx.fill();

            // Glowing falling peak-hold cap
            const peakY = baseY - Math.max(6, eqPeaks[i] * maxBarH) - 6;
            ctx.globalAlpha = (0.55 + eqPeaks[i] * 0.4) * prefs.intensity;
            ctx.fillStyle = c3;
            ctx.beginPath();
            ctx.roundRect(x, peakY, barW, 3.5, 2);
            ctx.fill();
          }
        } else {
          // Mirrored center-line EQ bars + glowing stereo frequency ribbon
          const maxHalfH = height * 0.34;
          for (let i = 0; i < eqCount; i++) {
            const x = totalPad + i * (barW + gap);
            const halfH = Math.max(3, eqSmooth[i] * maxHalfH);
            ctx.globalAlpha = (0.32 + eqSmooth[i] * 0.55) * prefs.intensity;
            ctx.fillStyle = grad;
            ctx.beginPath();
            ctx.roundRect(x, cy - halfH, barW, halfH * 2, barW * 0.45);
            ctx.fill();
          }
          // Glowing stereo crest ribbon
          ctx.beginPath();
          for (let i = 0; i < eqCount; i++) {
            const x = totalPad + i * (barW + gap) + barW * 0.5;
            const y = cy - eqSmooth[i] * maxHalfH - 12;
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.strokeStyle = c3;
          ctx.lineWidth = 2;
          ctx.globalAlpha = (0.45 + smoothEnergy * 0.45) * prefs.intensity;
          ctx.stroke();
        }
        ctx.restore();
      } else if (style === "beat-pulse") {
        // Breathing album-colored radial blooms + bass shockwave rings
        const r1 = minDim * (0.28 + smoothBass * 0.24);
        const g1 = ctx.createRadialGradient(cx, cy, r1 * 0.08, cx, cy, r1 * 1.45);
        g1.addColorStop(0, c1);
        g1.addColorStop(0.5, c2);
        g1.addColorStop(1, "transparent");
        ctx.save();
        ctx.globalAlpha = (0.34 + smoothEnergy * 0.4) * prefs.intensity;
        ctx.fillStyle = g1;
        ctx.fillRect(0, 0, width, height);

        // Concentric beat shockwave rings
        for (let i = 0; i < 4; i++) {
          const wave = ((phase * 0.45 + i * 0.25) % 1);
          const ringR = minDim * (0.12 + wave * 0.55 + smoothBass * 0.08);
          ctx.beginPath();
          ctx.arc(cx, cy, ringR, 0, Math.PI * 2);
          ctx.strokeStyle = i % 2 === 0 ? c1 : c3;
          ctx.lineWidth = 1.5 + smoothBass * 3;
          ctx.globalAlpha = (1 - wave) * (0.28 + smoothBass * 0.45) * prefs.intensity;
          ctx.stroke();
        }
        ctx.restore();
      } else if (style === "radial-halo") {
        const bars = isMobile ? 56 : 96;
        const baseR = minDim * (0.20 + smoothBass * 0.05);
        ctx.save();
        ctx.translate(cx, cy);
        for (let i = 0; i < bars; i++) {
          const angle = (i / bars) * Math.PI * 2 + phase * 0.18;
          const binIdx = freq ? Math.floor((i / bars) * Math.min(freq.length, 96)) : 0;
          const raw =
            freq && isPlaying
              ? freq[binIdx] / 255
              : 0.2 + 0.22 * Math.sin(phase * 2.4 + i * 0.35);
          const len = minDim * (0.04 + raw * 0.18 + smoothBass * 0.06);
          const x0 = Math.cos(angle) * baseR;
          const y0 = Math.sin(angle) * baseR;
          const x1 = Math.cos(angle) * (baseR + len);
          const y1 = Math.sin(angle) * (baseR + len);
          ctx.beginPath();
          ctx.moveTo(x0, y0);
          ctx.lineTo(x1, y1);
          ctx.strokeStyle = i % 3 === 0 ? c1 : i % 3 === 1 ? c2 : c3;
          ctx.lineWidth = isMobile ? 2 : 2.5;
          ctx.lineCap = "round";
          ctx.globalAlpha = (0.35 + raw * 0.6) * prefs.intensity;
          ctx.stroke();
        }

        // Orbiting beat particles
        for (const p of particles) {
          p.angle += p.speed * (1 + smoothEnergy * 2.5);
          const r = minDim * (p.dist + smoothBass * 0.06);
          ctx.beginPath();
          ctx.arc(Math.cos(p.angle) * r, Math.sin(p.angle) * r, p.size, 0, Math.PI * 2);
          ctx.fillStyle = c3;
          ctx.globalAlpha = (0.25 + smoothEnergy * 0.55) * prefs.intensity;
          ctx.fill();
        }
        ctx.restore();
      } else if (style === "reactive-aurora") {
        // Music-reactive flowing aurora ribbons
        ctx.save();
        const ribbonCount = 4;
        for (let r = 0; r < ribbonCount; r++) {
          ctx.beginPath();
          const baseY = height * (0.25 + r * 0.16);
          const amp = height * (0.06 + smoothBass * 0.11);
          for (let x = 0; x <= width; x += 24) {
            const nx = x / width;
            const y =
              baseY +
              Math.sin(nx * 4.5 + phase * (0.9 + r * 0.22) + r) * amp +
              Math.cos(nx * 2.2 - phase * 0.7) * (amp * 0.45);
            if (x === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.lineWidth = 55 + smoothEnergy * 65;
          ctx.strokeStyle = r === 0 ? c1 : r === 1 ? c2 : c3;
          ctx.globalAlpha = (0.22 + smoothEnergy * 0.28) * prefs.intensity;
          ctx.filter = "blur(28px)";
          ctx.stroke();
        }
        ctx.restore();
      } else if (style === "synthwave-grid") {
        const horizon = height * 0.54;
        ctx.save();
        // Beat-reactive retro sun
        const sunR = minDim * (0.14 + smoothBass * 0.045);
        const sunGrad = ctx.createLinearGradient(cx, horizon - sunR * 1.4, cx, horizon);
        sunGrad.addColorStop(0, c3);
        sunGrad.addColorStop(0.55, c1);
        sunGrad.addColorStop(1, c2);
        ctx.globalAlpha = (0.42 + smoothEnergy * 0.35) * prefs.intensity;
        ctx.fillStyle = sunGrad;
        ctx.beginPath();
        ctx.arc(cx, horizon - sunR * 0.35, sunR, Math.PI, 0);
        ctx.fill();

        // Perspective grid lines accelerating with energy
        ctx.globalAlpha = (0.34 + smoothBass * 0.32) * prefs.intensity;
        ctx.strokeStyle = c1;
        ctx.lineWidth = 1.25;
        const rows = 14;
        const offset = (phase * (0.85 + smoothEnergy * 1.4)) % 1;
        for (let i = 0; i <= rows; i++) {
          const p = (i + offset) / rows;
          const y = horizon + p * p * (height - horizon);
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(width, y);
          ctx.stroke();
        }
        const cols = 14;
        for (let i = -cols; i <= cols; i++) {
          ctx.beginPath();
          ctx.moveTo(cx + i * 26, horizon);
          ctx.lineTo(cx + i * 200, height);
          ctx.stroke();
        }
        ctx.restore();
      }

      rafId = window.requestAnimationFrame(renderFrame);
    };

    rafId = window.requestAnimationFrame(renderFrame);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", resize);
      audioEngine.setVisualizerActive?.(false);
    };
  }, [useReactive2d, paused, isPlaying, prefs.reactiveStyle, prefs.intensity, c1, c2, c3]);

  // Songtext diagonal bands
  const songtextBands = useMemo(() => {
    const title = (track.title || "GAMIFY").toUpperCase();
    const artist = (track.artist || "NOW PLAYING").toUpperCase();
    const album = (track.album || track.artist || "AUDIO").toUpperCase();
    const lyric =
      prefs.songtextIncludeLyrics && activeLyricText?.trim()
        ? activeLyricText.trim().toUpperCase()
        : null;

    return [
      { text: `${title}   •   ${artist}   •   `, outline: false, dir: "left", highlight: false },
      { text: `${album}   —   ${title}   —   `, outline: true, dir: "right", highlight: false },
      {
        text: lyric ? `${lyric}   ✦   ` : `${artist}   •   ${title}   •   `,
        outline: false,
        dir: "left",
        highlight: Boolean(lyric),
      },
      { text: `${title}   /   ${album}   /   `, outline: true, dir: "right", highlight: false },
      { text: `${artist}   •   ${album}   •   `, outline: false, dir: "left", highlight: false },
      { text: `${title}   —   ${artist}   —   `, outline: true, dir: "right", highlight: false },
    ];
  }, [track.title, track.artist, track.album, prefs.songtextIncludeLyrics, activeLyricText]);

  const caps = getFullscreenBackdropCapabilities(prefs);
  const filterParts: string[] = [];
  if (caps.brightness && prefs.brightness !== 1) {
    filterParts.push(`brightness(${prefs.brightness})`);
  }
  if (caps.blur && prefs.blur > 0) {
    filterParts.push(`blur(${prefs.blur}px)`);
  }
  const wrapperFilter = filterParts.length > 0 ? filterParts.join(" ") : undefined;
  const wrapperTransform =
    caps.blur && prefs.blur > 0 ? `scale(${(1 + prefs.blur * 0.003).toFixed(3)})` : undefined;

  const customUrl = prefs.customShareMain ? mainBackdrop.customMediaUrl : prefs.customMediaUrl;
  const customKind = prefs.customShareMain ? mainBackdrop.customMediaKind : prefs.customMediaKind;

  const fallbackToDefault = memorySaver.shouldFallbackToDefault && prefs.mode !== "default";

  return (
    <div
      aria-hidden="true"
      data-testid="fullscreen-backdrop-engine"
      data-fullscreen-backdrop-mode={fallbackToDefault ? "default-fallback" : prefs.mode}
      className="pointer-events-none absolute inset-0 overflow-clip"
    >
      {/* Lightweight Default glow layer for smooth crossfade in Heavy Memory Saver mode */}
      {prefs.mode !== "default" && (
        <div
          className={`absolute inset-0 transition-opacity duration-700 ease-out ${
            fallbackToDefault ? "opacity-100" : "opacity-0"
          }`}
        >
          <div
            className="pointer-events-none absolute left-0 top-0 h-[62vh] w-[62vw] rounded-full blur-[150px]"
            style={{
              opacity: 0.24,
              background: `radial-gradient(circle, ${ultraBlurColors[0]}, transparent 70%)`,
            }}
          />
          <div
            className="pointer-events-none absolute bottom-0 right-0 h-[62vh] w-[62vw] rounded-full blur-[150px]"
            style={{
              opacity: 0.18,
              background: `radial-gradient(circle, ${ultraBlurColors[1]}, transparent 70%)`,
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
        {/* 1. DEFAULT: Classic subtle UltraBlur album glow */}
        {prefs.mode === "default" && (
          <>
            {track.coverArtUrl && (
              <img
                src={track.coverArtUrl}
                alt=""
                style={{ opacity: 0.16 * prefs.intensity }}
                className="h-full w-full scale-110 object-cover blur-[90px] saturate-150 transition-opacity duration-1000"
              />
            )}
            <div
              className="animate-mesh-a pointer-events-none absolute left-0 top-0 h-[62vh] w-[62vw] rounded-full blur-[150px] transition-colors duration-1000"
              style={{
                opacity: 0.28 * prefs.intensity,
                background: `radial-gradient(circle, ${ultraBlurColors[0]}, transparent 70%)`,
              }}
            />
            <div
              className="animate-mesh-b pointer-events-none absolute bottom-0 right-0 h-[62vh] w-[62vw] rounded-full blur-[150px] transition-colors duration-1000"
              style={{
                opacity: 0.22 * prefs.intensity,
                background: `radial-gradient(circle, ${ultraBlurColors[1]}, transparent 70%)`,
              }}
            />
          </>
        )}

        {/* 2. ALBUM: Album Aurora / Album Mesh / Sharp Full Cover Art */}
        {prefs.mode === "album" && (
          <>
            {prefs.albumStyle === "cover-art" && track.coverArtUrl && (
              <img
                src={track.coverArtUrl}
                alt=""
                style={{ opacity: 0.85 * prefs.intensity }}
                className="h-full w-full object-cover transition-all duration-700"
              />
            )}
            {prefs.albumStyle === "album-mesh" && track.coverArtUrl && (
              <img
                src={track.coverArtUrl}
                alt=""
                style={{ opacity: 0.42 * prefs.intensity }}
                className="h-full w-full scale-125 object-cover blur-[105px] saturate-150 transition-all duration-700"
              />
            )}
            {prefs.albumStyle === "album-aurora" && (
              <>
                {track.coverArtUrl && (
                  <img
                    src={track.coverArtUrl}
                    alt=""
                    style={{ opacity: 0.16 * prefs.intensity }}
                    className="h-full w-full scale-125 object-cover blur-[120px] saturate-150 transition-all duration-1000"
                  />
                )}
                <div
                  className="gamify-aurora-blob-a absolute -left-[12%] -top-[22%] h-[74vh] w-[74vw] rounded-full blur-[115px] saturate-150 transition-all duration-1000"
                  style={{
                    opacity: 0.50 * prefs.intensity,
                    background: `radial-gradient(circle at 35% 35%, ${c1}, ${c2} 52%, transparent 74%)`,
                  }}
                />
                <div
                  className="gamify-aurora-blob-b absolute -bottom-[22%] -right-[12%] h-[72vh] w-[72vw] rounded-full blur-[125px] saturate-150 transition-all duration-1000"
                  style={{
                    opacity: 0.46 * prefs.intensity,
                    background: `radial-gradient(circle at 60% 60%, ${c2}, ${c3} 48%, transparent 74%)`,
                  }}
                />
                <div
                  className="gamify-aurora-ribbon-c absolute left-[6%] top-[10%] h-[46vh] w-[88vw] rounded-full blur-[90px] saturate-150 transition-all duration-1000"
                  style={{
                    opacity: 0.40 * prefs.intensity,
                    background: `linear-gradient(95deg, transparent 0%, ${c1} 28%, ${c3} 64%, transparent 100%)`,
                  }}
                />
                <div
                  className="gamify-aurora-ribbon-d absolute bottom-[12%] right-[6%] h-[42vh] w-[82vw] rounded-full blur-[95px] saturate-150 transition-all duration-1000"
                  style={{
                    opacity: 0.38 * prefs.intensity,
                    background: `linear-gradient(265deg, transparent 0%, ${c3} 32%, ${c2} 68%, transparent 100%)`,
                  }}
                />
              </>
            )}
          </>
        )}

        {/* 3. REACTIVE (Music-Synced) */}
        {prefs.mode === "reactive" && (
          <>
            {useWebglMilkdrop ? (
              <canvas
                key="fullscreen-webgl2-canvas"
                ref={shaderCanvasRef}
                style={{ opacity: 0.85 * prefs.intensity }}
                className="absolute inset-0 h-full w-full"
              />
            ) : (
              <canvas
                key="fullscreen-2d-canvas"
                ref={canvas2dRef}
                className="absolute inset-0 h-full w-full"
              />
            )}
          </>
        )}

        {/* 4. SONGTEXT (Diagonal Kinetic Typography) */}
        {prefs.mode === "songtext" && (
          <div
            data-testid="fullscreen-songtext-backdrop"
            style={{ opacity: 0.88 * prefs.intensity }}
            className="absolute inset-0 overflow-hidden"
          >
            <div
              className="absolute inset-0 opacity-30 blur-[110px]"
              style={{
                background: `radial-gradient(circle at 30% 30%, ${c1}, transparent 60%), radial-gradient(circle at 75% 70%, ${c2}, transparent 60%)`,
              }}
            />
            <div className="absolute -inset-[28%] flex -rotate-[14deg] flex-col justify-center gap-3 sm:gap-5">
              {songtextBands.map((band, idx) => (
                <div
                  key={idx}
                  className={`flex whitespace-nowrap font-black tracking-tight select-none ${
                    band.highlight
                      ? "text-4xl sm:text-6xl lg:text-7xl"
                      : "text-3xl sm:text-5xl lg:text-6xl"
                  } ${
                    !paused && isPlaying
                      ? band.dir === "left"
                        ? "gamify-songtext-left"
                        : "gamify-songtext-right"
                      : ""
                  }`}
                  style={{
                    color: band.outline ? "transparent" : band.highlight ? c3 : c1,
                    WebkitTextStroke: band.outline
                      ? `1.5px ${c2}`
                      : undefined,
                    opacity: band.highlight ? 0.55 : band.outline ? 0.34 : 0.24,
                    animationDuration: `${26 + idx * 4}s`,
                  }}
                >
                  <span>{band.text.repeat(5)}</span>
                  <span aria-hidden="true">{band.text.repeat(5)}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 5. MYXER (Dual Cassette Deck A & Deck B) */}
        {prefs.mode === "myxer" && (
          <MyxerCassetteBackdrop
            currentTrack={track}
            nextTrack={nextTrack}
            activeDeck={activeDeck}
            isPlaying={isPlaying}
            isTransitioning={isTransitioning}
            autoMixStatus={autoMixStatus}
            accentA={c1}
            accentB={nextPalette?.[0] || c2}
            opacity={0.95 * prefs.intensity}
            paused={paused}
          />
        )}

        {/* 6. COLOR (Solid or Dual-Color Gradient) */}
        {prefs.mode === "color" && (
          <div
            data-testid="fullscreen-color-backdrop"
            className="absolute inset-0 transition-all duration-500"
            style={{
              opacity: prefs.intensity,
              background: prefs.colorUseGradient
                ? `linear-gradient(135deg, ${prefs.colorPrimary} 0%, ${prefs.colorSecondary} 100%)`
                : prefs.colorPrimary,
            }}
          />
        )}

        {/* 7. CUSTOM MEDIA (Shared 40 MB Server Media or Fullscreen Override) */}
        {prefs.mode === "custom" && customUrl && (
          <>
            {customKind === "video" ? (
              <video
                ref={videoRef}
                src={customUrl}
                autoPlay={!paused}
                loop
                muted
                playsInline
                style={{ opacity: 0.88 * prefs.intensity }}
                className="h-full w-full object-cover"
              />
            ) : (
              <img
                src={customUrl}
                alt=""
                style={{ opacity: 0.88 * prefs.intensity }}
                className="h-full w-full object-cover"
              />
            )}
          </>
        )}
      </div>

      {/* Balanced readability scrim (lighter so bright/custom/myxer visuals shine cleanly) */}
      <div
        className={`absolute inset-0 ${
          prefs.mode === "default"
            ? "bg-gradient-to-b from-[#08090f]/55 via-[#08090f]/40 to-[#08090f]/82"
            : "bg-gradient-to-b from-[#08090f]/35 via-[#08090f]/20 to-[#08090f]/55"
        }`}
      />
    </div>
  );
}
