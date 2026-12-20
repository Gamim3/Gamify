import { useEffect, useRef, useState } from "react";
import { audioEngine } from "../lib/audioEngine";
import type { ParametricBand } from "../lib/parametricEq";

const MIN_FREQ = 20;
const MAX_FREQ = 20_000;
const MIN_DB = -15;
const MAX_DB = 15;
const SAMPLE_RATE = 48_000;
const GRID_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const GRID_LABELS = ["32", "64", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"];
const GRID_DBS = [-12, -6, 0, 6, 12];

function freqToX(freq: number, width: number): number {
  const clamped = Math.max(MIN_FREQ, Math.min(MAX_FREQ, freq));
  const norm = Math.log10(clamped / MIN_FREQ) / Math.log10(MAX_FREQ / MIN_FREQ);
  return norm * width;
}

function xToFreq(x: number, width: number): number {
  const norm = Math.max(0, Math.min(1, x / Math.max(1, width)));
  return Math.round(MIN_FREQ * Math.pow(MAX_FREQ / MIN_FREQ, norm));
}

function dbToY(db: number, height: number): number {
  const clamped = Math.max(MIN_DB, Math.min(MAX_DB, db));
  const norm = (MAX_DB - clamped) / (MAX_DB - MIN_DB);
  return norm * height;
}

function yToDb(y: number, height: number): number {
  const norm = Math.max(0, Math.min(1, y / Math.max(1, height)));
  const db = MAX_DB - norm * (MAX_DB - MIN_DB);
  return Math.round(db * 2) / 2;
}

/**
 * Computes exact digital biquad magnitude response (in dB) at frequency `f` Hz
 * using the RBJ Audio EQ Cookbook coefficients.
 */
function biquadGainDbAtFreq(band: ParametricBand, f: number): number {
  if (!band.enabled || Math.abs(band.gainDb) < 1e-3) return 0;

  const w0 = (2 * Math.PI * Math.max(20, Math.min(20000, band.frequency))) / SAMPLE_RATE;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const A = Math.pow(10, band.gainDb / 40);
  const q = Math.max(0.1, Math.min(18, band.q));
  const alpha = sinW0 / (2 * q);

  let b0 = 1;
  let b1 = 0;
  let b2 = 0;
  let a0 = 1;
  let a1 = 0;
  let a2 = 0;

  if (band.type === "peaking") {
    b0 = 1 + alpha * A;
    b1 = -2 * cosW0;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cosW0;
    a2 = 1 - alpha / A;
  } else if (band.type === "lowshelf") {
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha);
    b1 = 2 * A * (A - 1 - (A + 1) * cosW0);
    b2 = A * (A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha);
    a0 = A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha;
    a1 = -2 * (A - 1 + (A + 1) * cosW0);
    a2 = A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha;
  } else {
    // highshelf
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha);
    b1 = -2 * A * (A - 1 + (A + 1) * cosW0);
    b2 = A * (A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha);
    a0 = A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha;
    a1 = 2 * (A - 1 - (A + 1) * cosW0);
    a2 = A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha;
  }

  // Evaluate |H(e^jw)|^2 at query frequency f
  const w = (2 * Math.PI * f) / SAMPLE_RATE;
  const cw = Math.cos(w);
  const sw = Math.sin(w);
  const c2w = Math.cos(2 * w);
  const s2w = Math.sin(2 * w);

  const numRe = b0 + b1 * cw + b2 * c2w;
  const numIm = -(b1 * sw + b2 * s2w);
  const denRe = a0 + a1 * cw + a2 * c2w;
  const denIm = -(a1 * sw + a2 * s2w);

  const numSq = numRe * numRe + numIm * numIm;
  const denSq = Math.max(1e-12, denRe * denRe + denIm * denIm);
  return 10 * Math.log10(Math.max(1e-9, numSq / denSq));
}

export function ParametricEqGraph({
  bands,
  preampDb,
  enabled,
  isPlaying,
  onDragBand,
  onResetBand,
}: {
  bands: ParametricBand[];
  preampDb: number;
  enabled: boolean;
  isPlaying: boolean;
  onDragBand: (idx: number, frequency: number, gainDb: number) => void;
  onResetBand?: (idx: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [draggingIdx, setDraggingIdx] = useState<number | null>(null);
  const bandsRef = useRef(bands);
  bandsRef.current = bands;

  useEffect(() => {
    audioEngine.setVisualizerActive?.(true);
    let rafId = 0;

    const draw = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const w = canvas.width;
      const h = canvas.height;
      const padBottom = 18;
      const plotH = h - padBottom;

      ctx.clearRect(0, 0, w, h);

      // Subtle background
      ctx.fillStyle = "rgba(7, 8, 14, 0.72)";
      ctx.fillRect(0, 0, w, h);

      // Horizontal dB gridlines
      ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
      for (const db of GRID_DBS) {
        const y = dbToY(db, plotH);
        ctx.strokeStyle = db === 0 ? "rgba(255,255,255,0.18)" : "rgba(255,255,255,0.06)";
        ctx.lineWidth = db === 0 ? 1.2 : 1;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();

        ctx.fillStyle = "rgba(161,161,170,0.6)";
        ctx.fillText(db > 0 ? `+${db}` : `${db}`, 4, Math.max(10, y - 3));
      }

      // Vertical log-frequency gridlines
      for (let i = 0; i < GRID_FREQS.length; i++) {
        const x = freqToX(GRID_FREQS[i], w);
        ctx.strokeStyle = "rgba(255,255,255,0.06)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, plotH);
        ctx.stroke();

        ctx.fillStyle = "rgba(161,161,170,0.7)";
        const label = GRID_LABELS[i];
        const tw = ctx.measureText(label).width;
        ctx.fillText(label, Math.max(2, Math.min(w - tw - 2, x - tw / 2)), h - 5);
      }

      // Live real-time FFT spectrum backdrop
      const freqData = audioEngine.getFrequencyData?.();
      if (isPlaying && freqData && freqData.length > 0 && freqData.some((v) => v > 2)) {
        const barCount = Math.min(48, freqData.length);
        const usableRatio = freqData.length <= 40 ? 1.0 : 0.68;
        const barW = w / barCount;
        const specGrad = ctx.createLinearGradient(0, 0, 0, plotH);
        specGrad.addColorStop(0, "rgba(167, 139, 250, 0.34)");
        specGrad.addColorStop(1, "rgba(139, 92, 246, 0.04)");
        ctx.fillStyle = specGrad;
        for (let i = 0; i < barCount; i++) {
          const bin = Math.min(
            freqData.length - 1,
            Math.floor((i / barCount) * (freqData.length * usableRatio))
          );
          const norm = freqData[bin] / 255;
          const barH = norm * (plotH * 0.82);
          ctx.fillRect(i * barW + 1, plotH - barH, Math.max(1.5, barW - 2), barH);
        }
      }

      // Compute summed parametric EQ frequency response curve
      const curBands = bandsRef.current;
      const samples = 140;
      const zeroY = dbToY(0, plotH);

      ctx.beginPath();
      for (let i = 0; i <= samples; i++) {
        const x = (i / samples) * w;
        const f = xToFreq(x, w);
        let totalDb = enabled ? preampDb : 0;
        if (enabled) {
          for (const b of curBands) {
            totalDb += biquadGainDbAtFreq(b, f);
          }
        }
        const y = dbToY(totalDb, plotH);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }

      // Curve stroke + soft fill toward 0 dB
      ctx.strokeStyle = enabled ? "#a78bfa" : "rgba(161,161,170,0.45)";
      ctx.lineWidth = enabled ? 2.2 : 1.5;
      ctx.stroke();

      ctx.lineTo(w, zeroY);
      ctx.lineTo(0, zeroY);
      ctx.closePath();
      const fillGrad = ctx.createLinearGradient(0, 0, 0, plotH);
      fillGrad.addColorStop(0, enabled ? "rgba(139, 92, 246, 0.28)" : "rgba(161,161,170,0.06)");
      fillGrad.addColorStop(0.5, enabled ? "rgba(139, 92, 246, 0.08)" : "rgba(161,161,170,0.02)");
      fillGrad.addColorStop(1, enabled ? "rgba(139, 92, 246, 0.22)" : "rgba(161,161,170,0.06)");
      ctx.fillStyle = fillGrad;
      ctx.fill();

      // Band control nodes
      curBands.forEach((b, idx) => {
        const bx = freqToX(b.frequency, w);
        const by = dbToY(b.enabled ? b.gainDb : 0, plotH);
        const isDragging = draggingIdx === idx;
        ctx.beginPath();
        ctx.arc(bx, by, isDragging ? 7 : 5.5, 0, Math.PI * 2);
        ctx.fillStyle = b.enabled && enabled ? "#c4b5fd" : "rgba(161,161,170,0.4)";
        ctx.fill();
        ctx.strokeStyle = isDragging ? "#ffffff" : "#18181b";
        ctx.lineWidth = 1.6;
        ctx.stroke();

        ctx.fillStyle = "#09090b";
        ctx.font = "bold 8px ui-sans-serif, system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(idx + 1), bx, by + 0.5);
        ctx.textAlign = "start";
        ctx.textBaseline = "alphabetic";
      });

      rafId = window.requestAnimationFrame(draw);
    };

    rafId = window.requestAnimationFrame(draw);
    return () => {
      window.cancelAnimationFrame(rafId);
      audioEngine.setVisualizerActive?.(false);
    };
  }, [preampDb, enabled, isPlaying, draggingIdx]);

  const getLocalCoords = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
      w: canvas.width,
      plotH: canvas.height - 18,
    };
  };

  const findClosestNode = (pt: { x: number; y: number; w: number; plotH: number }) => {
    let closest = -1;
    let bestDist = 24;
    bands.forEach((b, idx) => {
      const bx = freqToX(b.frequency, pt.w);
      const by = dbToY(b.enabled ? b.gainDb : 0, pt.plotH);
      const dist = Math.hypot(pt.x - bx, pt.y - by);
      if (dist < bestDist) {
        bestDist = dist;
        closest = idx;
      }
    });
    return closest;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const pt = getLocalCoords(e);
    if (!pt) return;
    const closest = findClosestNode(pt);
    if (closest >= 0) {
      setDraggingIdx(closest);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore in jsdom
      }
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const pt = getLocalCoords(e);
    if (!pt) return;
    const closest = findClosestNode(pt);
    if (closest >= 0) {
      if (onResetBand) {
        onResetBand(closest);
      } else {
        onDragBand(closest, bands[closest].frequency, 0);
      }
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (draggingIdx === null) return;
    const pt = getLocalCoords(e);
    if (!pt) return;
    const freq = Math.max(20, Math.min(20_000, xToFreq(pt.x, pt.w)));
    const gainDb = Math.max(-15, Math.min(15, yToDb(pt.y, pt.plotH)));
    onDragBand(draggingIdx, freq, gainDb);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (draggingIdx === null) return;
    setDraggingIdx(null);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  return (
    <div className="overflow-hidden rounded-xl border border-white/10 bg-black/40">
      <div className="flex items-center justify-between border-b border-white/[0.06] px-3 py-1.5 text-[10px] text-zinc-400">
        <span className="font-semibold text-zinc-300">
          Live Spectrum &amp; EQ Curve
        </span>
        <span>Drag nodes · Double-click node to reset</span>
      </div>
      <canvas
        ref={canvasRef}
        width={600}
        height={160}
        aria-label="Parametric EQ frequency response and live spectrum visualizer"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={handleDoubleClick}
        className="block h-[150px] w-full cursor-crosshair touch-none"
      />
    </div>
  );
}
