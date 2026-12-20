import { useEffect, useRef, useState } from "react";
import { audioEngine } from "../lib/audioEngine";
import {
  extractAudioUniforms,
  initWebGL2ShaderRenderer,
  loadSavedShaderPreset,
  saveShaderPreset,
  SHADER_PRESETS,
  type ShaderPresetId,
  type WebGL2ShaderRenderer,
} from "../lib/webglShaders";

export type VisualizerMode = "off" | "spectrum" | "wave" | "shader";

/**
 * Subtle Plexamp-inspired real-time Web Audio visualizer for Now Playing.
 * Supports 2D spectrum bars, ambient wave, and GPU-accelerated WebGL2 MilkDrop-style shaders
 * with graceful fallback to 2D canvas if WebGL2 is unavailable.
 */
export function AudioVisualizer({
  mode,
  isPlaying,
  accentColor = "#a78bfa",
  shaderPreset: controlledShaderPreset,
  onShaderPresetChange,
}: {
  mode: VisualizerMode;
  isPlaying: boolean;
  accentColor?: string;
  shaderPreset?: ShaderPresetId;
  onShaderPresetChange?: (preset: ShaderPresetId) => void;
}) {
  const canvas2dRef = useRef<HTMLCanvasElement>(null);
  const shaderCanvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<WebGL2ShaderRenderer | null>(null);

  const [internalPreset, setInternalPreset] = useState<ShaderPresetId>(() =>
    loadSavedShaderPreset()
  );
  const activeShaderPreset = controlledShaderPreset ?? internalPreset;
  const [webglUnavailable, setWebglUnavailable] = useState(false);

  const handleSelectShaderPreset = (presetId: ShaderPresetId) => {
    setInternalPreset(presetId);
    saveShaderPreset(presetId);
    onShaderPresetChange?.(presetId);
    rendererRef.current?.setPreset(presetId);
  };

  // WebGL2 shader loop
  useEffect(() => {
    if (mode !== "shader" || webglUnavailable) return;

    const canvas = shaderCanvasRef.current;
    if (!canvas) return;

    const renderer = initWebGL2ShaderRenderer(canvas, activeShaderPreset);
    if (!renderer) {
      setWebglUnavailable(true);
      return;
    }

    rendererRef.current = renderer;
    audioEngine.setVisualizerActive?.(true);

    let rafId = 0;
    let phase = 0;
    const startMs = performance.now();

    const renderShader = (nowMs: number) => {
      const freqData = audioEngine.getFrequencyData?.();
      const fftSource = audioEngine.getFftSource?.() ?? "synthetic";
      if (canvas.dataset.fftSource !== fftSource) {
        canvas.dataset.fftSource = fftSource;
      }

      phase += isPlaying ? 0.045 : 0.008;
      const bands = extractAudioUniforms(freqData, isPlaying, phase);

      renderer.render({
        time: (nowMs - startMs) / 1000,
        width: canvas.width,
        height: canvas.height,
        bass: bands.bass,
        mid: bands.mid,
        treble: bands.treble,
        energy: bands.energy,
      });

      rafId = window.requestAnimationFrame(renderShader);
    };

    rafId = window.requestAnimationFrame(renderShader);
    return () => {
      window.cancelAnimationFrame(rafId);
      renderer.dispose();
      rendererRef.current = null;
      audioEngine.setVisualizerActive?.(false);
    };
  }, [mode, isPlaying, webglUnavailable]);

  // Switch preset cleanly on active WebGL2 renderer without recreating context
  useEffect(() => {
    if (mode === "shader" && rendererRef.current) {
      rendererRef.current.setPreset(activeShaderPreset);
    }
  }, [mode, activeShaderPreset]);

  // 2D canvas loop (used for spectrum, wave, and graceful fallback when WebGL2 is unavailable)
  const use2dCanvas = mode === "spectrum" || mode === "wave" || (mode === "shader" && webglUnavailable);
  useEffect(() => {
    if (!use2dCanvas) return;
    audioEngine.setVisualizerActive?.(true);
    let rafId = 0;
    let phase = 0;

    const render = () => {
      const canvas = canvas2dRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      const freqData = audioEngine.getFrequencyData?.();
      const fftSource = audioEngine.getFftSource?.() ?? "synthetic";
      if (canvas.dataset.fftSource !== fftSource) {
        canvas.dataset.fftSource = fftSource;
      }
      const hasLiveSignal =
        isPlaying && freqData && freqData.some((v) => v > 2);
      // Native Rust / Android FFT frames are already logarithmically mapped across 32 bands;
      // linear Web Audio AnalyserNode buffers concentrate musical energy in the lower 65%.
      const usableRatio = freqData && freqData.length <= 40 ? 1.0 : 0.65;

      phase += isPlaying ? 0.045 : 0.008;

      if (mode === "spectrum" || mode === "shader") {
        const barCount = 36;
        const gap = 4;
        const barW = Math.max(2, (w - gap * (barCount - 1)) / barCount);

        for (let i = 0; i < barCount; i++) {
          let norm = 0.08;
          if (hasLiveSignal && freqData) {
            const bin = Math.min(
              freqData.length - 1,
              Math.floor((i / barCount) * (freqData.length * usableRatio))
            );
            norm = Math.max(0.06, freqData[bin] / 255);
          } else if (isPlaying) {
            norm =
              0.18 +
              0.38 *
                Math.abs(
                  Math.sin(phase * 1.4 + i * 0.32) * Math.cos(phase * 0.7 - i * 0.19)
                );
          }
          const barH = Math.max(3, norm * (h - 6));
          const x = i * (barW + gap);
          const y = h - barH;

          const grad = ctx.createLinearGradient(0, y, 0, h);
          grad.addColorStop(0, `${accentColor}dd`);
          grad.addColorStop(1, `${accentColor}22`);
          ctx.fillStyle = grad;
          ctx.beginPath();
          if (typeof ctx.roundRect === "function") {
            ctx.roundRect(x, y, barW, barH, 3);
          } else {
            ctx.rect(x, y, barW, barH);
          }
          ctx.fill();
        }
      } else {
        // Smooth ambient waveform
        ctx.beginPath();
        const points = 64;
        for (let i = 0; i <= points; i++) {
          const x = (i / points) * w;
          let amp = 0.06;
          if (hasLiveSignal && freqData) {
            const bin = Math.min(
              freqData.length - 1,
              Math.floor((i / points) * (freqData.length * (usableRatio * 0.85)))
            );
            amp = (freqData[bin] / 255) * 0.42;
          } else if (isPlaying) {
            amp = 0.22;
          }
          const envelope = Math.sin((i / points) * Math.PI);
          const y = h / 2 + Math.sin(phase * 2 + i * 0.28) * h * amp * envelope;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = `${accentColor}bb`;
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      rafId = window.requestAnimationFrame(render);
    };

    rafId = window.requestAnimationFrame(render);
    return () => {
      window.cancelAnimationFrame(rafId);
      audioEngine.setVisualizerActive?.(false);
    };
  }, [use2dCanvas, mode, isPlaying, accentColor]);

  if (mode === "off") return null;

  if (mode === "shader") {
    return (
      <div
        className="flex w-full max-w-[360px] flex-col items-center gap-1.5"
        data-visualizer-mode="shader"
        data-visualizer-fallback={webglUnavailable ? "2d" : "webgl2"}
      >
        {webglUnavailable ? (
          <canvas
            key="shader-2d-fallback"
            ref={canvas2dRef}
            width={360}
            height={72}
            aria-hidden="true"
            className="h-[72px] w-full max-w-[360px] rounded-xl bg-black/25 opacity-90"
          />
        ) : (
          <canvas
            key="shader-webgl2"
            ref={shaderCanvasRef}
            width={360}
            height={72}
            aria-hidden="true"
            className="h-[72px] w-full max-w-[360px] rounded-xl border border-white/10 bg-black/40 shadow-inner"
          />
        )}
        <div
          className="flex w-full flex-wrap items-center justify-center gap-1"
          role="group"
          aria-label="Shader visualizer presets"
        >
          {SHADER_PRESETS.map((preset) => {
            const active = activeShaderPreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => handleSelectShaderPreset(preset.id)}
                aria-pressed={active}
                title={preset.description}
                className={`rounded-full px-2 py-0.5 text-[10px] font-semibold transition ${
                  active
                    ? "bg-violet-500/30 text-white ring-1 ring-violet-400/60"
                    : "bg-white/[0.06] text-zinc-400 hover:bg-white/[0.12] hover:text-zinc-200"
                }`}
              >
                {preset.shortName}
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <canvas
      key="2d-visualizer"
      ref={canvas2dRef}
      width={360}
      height={54}
      aria-hidden="true"
      className="h-[54px] w-full max-w-[360px] opacity-85"
    />
  );
}
