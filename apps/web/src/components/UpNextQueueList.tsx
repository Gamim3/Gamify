import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Compass,
  GripVertical,
  Infinity as InfinityIcon,
  Layers,
  ListPlus,
  ListStart,
  MoreHorizontal,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  ThumbsDown,
  Trash2,
} from "lucide-react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import {
  applyEnergyCurvePreset,
  ENERGY_CURVE_LABELS,
  ENERGY_CURVE_PRESETS,
  estimateTrackEnergy,
  evaluateEnergyCurveAtTime,
  getEnergyCurveProfile,
  getSessionFeedbackState,
  setEnergyCurveCycleDurationMinutes,
  setEnergyCurveProfile,
  SMART_QUEUE_MODES,
  subscribeAutoQueueFeedback,
  type EnergyCurvePresetId,
  type EnergyCurveProfile,
  type SessionFeedbackState,
} from "../lib/smartQueueEngine";
import {
  resetSessionEnergyAdaptation,
  subscribeEnergyMemory,
} from "../lib/energyMemoryStore";
import {
  getActiveFlowLenses,
  getFlowAnchorWeights,
  hasAnyFlowLensActive,
  loadFlowAnchorMode,
  loadQueueEngineMode,
  saveFlowAnchorMode,
  subscribeFlowEngine,
  toggleFlowLens,
  type FlowAnchorMode,
  type FlowLensId,
  type FlowLensState,
  type QueueEngineMode,
} from "../lib/smartQueueFlowEngine";
import { notify } from "../store/useToastStore";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";
import { PlayingEqBars } from "./PlayingEqBars";

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

interface UpNextQueueListProps {
  queue: Track[];
  activeIndex: number;
  activeTrackId: string | null;
  isPlaying: boolean;
  onPlayIndex: (track: Track, idx: number) => void;
  onReorder: (fromIndex: number, toIndex: number) => void;
  onRemove: (index: number) => void;
  onOpenContextMenu: (e: { x: number; y: number }, track: Track, idx: number) => void;
}

const SWIPE_THRESHOLD_PX = 72;
const SWIPE_MAX_PX = 128;

const CURVE_SVG_W = 280;
const CURVE_SVG_H = 88;
const CURVE_PAD_TOP = 14;
const CURVE_PAD_BOTTOM = 14;
const CURVE_X_POSITIONS = [28, 102, 178, 252] as const;

function energyToSvgY(energy: number): number {
  const clamped = Math.max(0, Math.min(100, energy));
  const usable = CURVE_SVG_H - CURVE_PAD_TOP - CURVE_PAD_BOTTOM;
  return CURVE_PAD_TOP + (1 - clamped / 100) * usable;
}

function clientYToEnergy(svg: SVGSVGElement, clientY: number): number {
  const rect = svg.getBoundingClientRect();
  if (rect.height <= 0) return 55;
  const localY = ((clientY - rect.top) / rect.height) * CURVE_SVG_H;
  const usable = CURVE_SVG_H - CURVE_PAD_TOP - CURVE_PAD_BOTTOM;
  const normalized = 1 - (localY - CURVE_PAD_TOP) / usable;
  return Math.max(0, Math.min(100, Math.round(normalized * 100)));
}

function buildSmoothCurvePath(pts: Array<{ x: number; y: number }>): string {
  if (pts.length === 0) return "";
  let d = `M ${pts[0].x} ${pts[0].y}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    const cx = (p0.x + p1.x) / 2;
    d += ` C ${cx} ${p0.y}, ${cx} ${p1.y}, ${p1.x} ${p1.y}`;
  }
  return d;
}

type EnergyCurveLoopMode = "wave" | "hold";
type EnergyCurveProfileWithLoop = EnergyCurveProfile & { loopMode?: EnergyCurveLoopMode };

const VIBE_DRIFT_OPTIONS: Array<{
  id: FlowAnchorMode;
  label: string;
  description: string;
}> = [
  {
    id: "lock_vibe",
    label: "Stay Close",
    description: "Stays tightly anchored to your starting mood",
  },
  {
    id: "balanced",
    label: "Adaptive",
    description: "Smooth evolution without losing the original vibe",
  },
  {
    id: "wander",
    label: "Wander",
    description: "Drifts organically with each new song",
  },
];

interface EnergyCurveSculptorProps {
  profile: EnergyCurveProfileWithLoop;
  loopMode: EnergyCurveLoopMode;
  sessionDepth: number;
  elapsedSessionMinutes: number;
  currentTrack: Track | null;
  isPlaying: boolean;
  onChangePoints: (points: [number, number, number, number], commit: boolean) => void;
  onSelectPreset: (presetId: Exclude<EnergyCurvePresetId, "custom">) => void;
  onToggleLoopMode: () => void;
  onCycleDuration: () => void;
  onResetAdaptation: () => void;
}

function EnergyCurveSculptor({
  profile,
  loopMode,
  sessionDepth,
  elapsedSessionMinutes,
  currentTrack,
  isPlaying,
  onChangePoints,
  onSelectPreset,
  onToggleLoopMode,
  onCycleDuration,
  onResetAdaptation,
}: EnergyCurveSculptorProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const draggingIdxRef = useRef<{ idx: number; pointerId: number } | null>(null);
  const [draggingIdx, setDraggingIdx] = useState<number | null>(null);

  const timeEval = evaluateEnergyCurveAtTime(profile, elapsedSessionMinutes, { sessionDepth });

  const svgPoints = timeEval.basePoints.map((energy, i) => ({
    x: CURVE_X_POSITIONS[i],
    y: energyToSvgY(energy),
    energy,
  }));
  const adaptedSvgPoints = timeEval.adaptedPoints.map((energy, i) => ({
    x: CURVE_X_POSITIONS[i],
    y: energyToSvgY(energy),
    energy,
  }));
  const linePath = buildSmoothCurvePath(svgPoints);
  const adaptedLinePath = buildSmoothCurvePath(adaptedSvgPoints);
  const baselineY = CURVE_SVG_H - CURVE_PAD_BOTTOM;
  const areaPath = `${linePath} L ${CURVE_X_POSITIONS[3]} ${baselineY} L ${CURVE_X_POSITIONS[0]} ${baselineY} Z`;

  const markerX =
    CURVE_X_POSITIONS[0] + timeEval.progress * (CURVE_X_POSITIONS[3] - CURVE_X_POSITIONS[0]);
  const targetMarkerY = energyToSvgY(timeEval.targetEnergy);
  const actualTrackEnergy = currentTrack ? estimateTrackEnergy(currentTrack) : null;
  const actualMarkerY =
    actualTrackEnergy !== null ? energyToSvgY(actualTrackEnergy) : targetMarkerY;
  const elapsedDisplayMin = Math.floor(
    loopMode === "wave"
      ? elapsedSessionMinutes % timeEval.cycleDurationMinutes
      : Math.min(elapsedSessionMinutes, timeEval.cycleDurationMinutes)
  );

  const handlePointPointerDown = (e: React.PointerEvent<SVGCircleElement>, idx: number) => {
    e.stopPropagation();
    e.preventDefault();
    draggingIdxRef.current = { idx, pointerId: e.pointerId };
    setDraggingIdx(idx);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore in synthetic environments
    }
  };

  const handlePointPointerMove = (e: React.PointerEvent<SVGCircleElement>) => {
    const drag = draggingIdxRef.current;
    const svg = svgRef.current;
    if (!drag || drag.pointerId !== e.pointerId || !svg) return;
    const nextVal = clientYToEnergy(svg, e.clientY);
    if (nextVal === profile.points[drag.idx]) return;
    const nextPts = [...profile.points] as [number, number, number, number];
    nextPts[drag.idx] = nextVal;
    onChangePoints(nextPts, false);
  };

  const handlePointPointerEnd = (e: React.PointerEvent<SVGCircleElement>) => {
    const drag = draggingIdxRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    draggingIdxRef.current = null;
    setDraggingIdx(null);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    onChangePoints([...profile.points] as [number, number, number, number], true);
  };

  const handleKeyDown = (e: React.KeyboardEvent<SVGCircleElement>, idx: number) => {
    const step = e.shiftKey ? 10 : 5;
    let nextVal = profile.points[idx];
    if (e.key === "ArrowUp" || e.key === "ArrowRight") nextVal = Math.min(100, nextVal + step);
    else if (e.key === "ArrowDown" || e.key === "ArrowLeft") nextVal = Math.max(0, nextVal - step);
    else if (e.key === "Home") nextVal = 0;
    else if (e.key === "End") nextVal = 100;
    else return;
    e.preventDefault();
    const nextPts = [...profile.points] as [number, number, number, number];
    nextPts[idx] = nextVal;
    onChangePoints(nextPts, true);
  };

  return (
    <div
      data-testid="energy-curve-sculptor"
      className="space-y-2 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3"
    >
      {/* Row 1: Title + Single-Line Mode Controls */}
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-300">
          Energy Curve
        </span>
        <div className="inline-flex items-center gap-1 rounded-full border border-white/[0.08] bg-black/25 p-0.5 text-[10px]">
          <button
            type="button"
            onClick={onCycleDuration}
            data-testid="energy-curve-duration-toggle"
            title="Wave cycle duration (click to cycle 30m · 60m · 90m)"
            className="rounded-full px-2 py-0.5 font-semibold tabular-nums text-zinc-300 transition hover:bg-white/[0.08] hover:text-white"
          >
            {timeEval.cycleDurationMinutes}m
          </button>
          <span className="h-2.5 w-px bg-white/[0.08]" aria-hidden="true" />
          <button
            type="button"
            onClick={onToggleLoopMode}
            data-testid="energy-curve-loop-toggle"
            aria-label={loopMode === "wave" ? "Curve loop mode: Wave Loop" : "Curve loop mode: Hold End"}
            title={
              loopMode === "wave"
                ? "Wave Loop: repeats curve smoothly across the session (click to switch to Hold End)"
                : "Hold End: stays at the final curve energy after reaching the end (click to switch to Wave Loop)"
            }
            className="rounded-full px-2 py-0.5 font-semibold text-zinc-200 transition hover:bg-violet-500/20 hover:text-violet-100"
          >
            {loopMode === "wave" ? "Wave Loop ↻" : "Hold End ⇥"}
          </button>
          {timeEval.hasAdaptation && (
            <>
              <span className="h-2.5 w-px bg-white/[0.08]" aria-hidden="true" />
              <button
                type="button"
                onClick={onResetAdaptation}
                data-testid="energy-curve-reset-adaptation"
                title="Reset live session self-learning adjustments back to your base preset"
                className="rounded-full bg-amber-500/20 px-2 py-0.5 font-semibold text-amber-200 transition hover:bg-amber-500/30"
              >
                Reset
              </button>
            </>
          )}
        </div>
      </div>

      {/* Row 2: Compact Live Telemetry Legend */}
      <div
        data-testid="energy-curve-live-readout"
        className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-xl border border-white/[0.05] bg-black/20 px-2.5 py-1.5 text-[10px] tabular-nums text-zinc-400"
      >
        <div className="flex items-center gap-2.5">
          {actualTrackEnergy !== null && (
            <span className="inline-flex items-center gap-1.5 font-medium text-zinc-200">
              <span
                className={`h-2 w-2 rounded-full bg-orange-400 ${
                  isPlaying ? "animate-pulse shadow-[0_0_6px_rgba(251,146,60,0.8)]" : "opacity-50"
                }`}
              />
              Now {actualTrackEnergy}%
            </span>
          )}
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full border border-violet-400 bg-slate-900" />
            Target {timeEval.targetEnergy}%
          </span>
        </div>
        <span className="text-zinc-400">
          ~{timeEval.targetBpm} BPM · {elapsedDisplayMin}m/{timeEval.cycleDurationMinutes}m
          {!isPlaying && currentTrack ? " · Paused" : ""}
        </span>
      </div>

      {/* Row 3: 5 Presets in a Single Clean Segmented Grid */}
      <div className="grid grid-cols-5 gap-1 rounded-xl border border-white/[0.06] bg-black/25 p-0.5">
        {ENERGY_CURVE_PRESETS.map((preset) => {
          const active = profile.presetId === preset.id;
          const shortLabel =
            preset.id === "build_up"
              ? "Build"
              : preset.id === "peak_cool"
                ? "Peak"
                : preset.id === "late_night"
                  ? "Chill"
                  : preset.label;
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() => onSelectPreset(preset.id)}
              title={preset.description}
              aria-label={preset.label}
              aria-pressed={active}
              className={`truncate rounded-lg px-1 py-1 text-center text-[10px] font-semibold transition ${
                active
                  ? "bg-violet-500/30 text-violet-100 shadow-sm ring-1 ring-violet-400/45"
                  : "text-zinc-400 hover:bg-white/[0.05] hover:text-white"
              }`}
            >
              {shortLabel}
            </button>
          );
        })}
      </div>

      {/* 4-Point Draggable SVG Curve Inset */}
      <div className="rounded-xl border border-white/[0.06] bg-black/25 px-1.5 pb-1 pt-2">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${CURVE_SVG_W} ${CURVE_SVG_H}`}
          className="h-[84px] w-full select-none overflow-visible"
          role="group"
          aria-label="Energy curve editor"
        >
          <defs>
            <linearGradient id="gamifyEnergyCurveFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--gamify-accent, #8b5cf6)" stopOpacity="0.38" />
              <stop offset="100%" stopColor="var(--gamify-accent, #8b5cf6)" stopOpacity="0.02" />
            </linearGradient>
          </defs>

          {/* Reference gridlines */}
          {[25, 50, 75].map((pct) => {
            const gy = energyToSvgY(pct);
            return (
              <line
                key={pct}
                x1={CURVE_X_POSITIONS[0] - 10}
                x2={CURVE_X_POSITIONS[3] + 10}
                y1={gy}
                y2={gy}
                stroke="currentColor"
                strokeOpacity="0.08"
                strokeDasharray="3 4"
              />
            );
          })}

          {/* Area & Base Curve Stroke */}
          <path d={areaPath} fill="url(#gamifyEnergyCurveFill)" />
          <path
            d={linePath}
            fill="none"
            stroke="var(--gamify-accent, #a78bfa)"
            strokeWidth="2.2"
            strokeLinecap="round"
          />

          {/* Dashed Adapted Ghost Curve (when self-learning has steered the session) */}
          {timeEval.hasAdaptation && (
            <path
              d={adaptedLinePath}
              data-testid="energy-curve-adapted-path"
              fill="none"
              stroke="#fbbf24"
              strokeOpacity="0.72"
              strokeWidth="1.6"
              strokeDasharray="4 3"
              strokeLinecap="round"
              className="pointer-events-none"
            />
          )}

          {/* Vertical Time Playhead Hairline */}
          <line
            x1={markerX}
            x2={markerX}
            y1={CURVE_PAD_TOP}
            y2={baselineY}
            data-testid="energy-curve-playhead-line"
            stroke="#fbbf24"
            strokeOpacity={isPlaying ? "0.35" : "0.18"}
            strokeWidth="1"
            strokeDasharray="2 3"
            className="pointer-events-none"
          />

          {/* 4 Draggable Anchor Handles (sleeker so live playhead stays clear) */}
          {svgPoints.map((pt, idx) => {
            const isDragging = draggingIdx === idx;
            return (
              <g key={ENERGY_CURVE_LABELS[idx]}>
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={isDragging ? 8 : 5.5}
                  fill="var(--gamify-accent, #8b5cf6)"
                  stroke="#ffffff"
                  strokeOpacity={isDragging ? 1 : 0.85}
                  strokeWidth={isDragging ? 2.2 : 1.5}
                  role="slider"
                  tabIndex={0}
                  aria-label={`${ENERGY_CURVE_LABELS[idx]} energy`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={pt.energy}
                  data-curve-point-idx={idx}
                  onPointerDown={(e) => handlePointPointerDown(e, idx)}
                  onPointerMove={handlePointPointerMove}
                  onPointerUp={handlePointPointerEnd}
                  onPointerCancel={handlePointPointerEnd}
                  onKeyDown={(e) => handleKeyDown(e, idx)}
                  className="cursor-ns-resize touch-none outline-none focus-visible:stroke-amber-300"
                />
              </g>
            );
          })}

          {/* Connector between Actual Track Energy & Target Curve (drawn on top) */}
          {actualTrackEnergy !== null && Math.abs(actualMarkerY - targetMarkerY) > 2 && (
            <line
              x1={markerX}
              x2={markerX}
              y1={targetMarkerY}
              y2={actualMarkerY}
              stroke="#fb923c"
              strokeOpacity="0.65"
              strokeWidth="1.25"
              className="pointer-events-none"
            />
          )}

          {/* Target Curve Ring */}
          <circle
            cx={markerX}
            cy={targetMarkerY}
            r={3}
            data-testid="energy-curve-target-ring"
            fill="rgba(15, 23, 42, 0.9)"
            stroke="#c4b5fd"
            strokeWidth="1.5"
            className="pointer-events-none"
          />

          {/* Glowing Orange Now-Playing Dot (always on top of handles) */}
          {isPlaying && currentTrack && (
            <circle
              cx={markerX}
              cy={actualMarkerY}
              r={8}
              fill="#fb923c"
              fillOpacity="0.28"
              className="pointer-events-none animate-pulse"
            />
          )}
          <circle
            cx={markerX}
            cy={actualMarkerY}
            r={4.2}
            data-testid="energy-curve-live-dot"
            data-playing={isPlaying ? "true" : "false"}
            data-actual-energy={actualTrackEnergy ?? ""}
            fill={isPlaying ? "#fb923c" : "#f59e0b"}
            fillOpacity={isPlaying ? 1 : 0.6}
            stroke="#0f172a"
            strokeWidth="1.3"
            className="pointer-events-none"
          />
        </svg>

        {/* Axis labels + live percentages */}
        <div className="mt-1 grid grid-cols-4 gap-1 text-center">
          {ENERGY_CURVE_LABELS.map((label, idx) => {
            const isPhase = timeEval.phaseIndex === idx;
            return (
              <div key={label} className="min-w-0 leading-tight">
                <div
                  className={`truncate text-[10px] font-medium ${
                    isPhase ? "text-violet-200" : "text-zinc-400"
                  }`}
                >
                  {label}
                </div>
                <div className="text-[9px] tabular-nums text-zinc-500">
                  {timeEval.adaptedPoints[idx]}%
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function AutoDjHeaderBar({ className = "" }: { className?: string }) {
  const infiniteQueue = useEmifyStore((s) => s.infiniteQueue);
  const toggleInfiniteQueue = useEmifyStore((s) => s.toggleInfiniteQueue);
  const smartQueueMode = useEmifyStore((s) => s.smartQueueMode);
  const refreshUpcomingWithSmartMode = useEmifyStore((s) => s.refreshUpcomingWithSmartMode);
  const rerankUpcomingAutoQueue = useEmifyStore((s) => s.rerankUpcomingAutoQueue);
  const resetAutoQueueSessionFeedback = useEmifyStore((s) => s.resetAutoQueueSessionFeedback);

  const [discoveryOpen, setDiscoveryOpen] = useState(false);
  const [tuneOpen, setTuneOpen] = useState(false);
  const discoveryMenuRef = useRef<HTMLDivElement | null>(null);

  const [curveProfile, setCurveProfile] = useState<EnergyCurveProfileWithLoop>(() =>
    getEnergyCurveProfile() as EnergyCurveProfileWithLoop
  );
  const [feedback, setFeedback] = useState<SessionFeedbackState>(() => getSessionFeedbackState());
  const [anchorMode, setAnchorMode] = useState<FlowAnchorMode>(() => loadFlowAnchorMode());
  const [engineMode, setEngineMode] = useState<QueueEngineMode>(() => loadQueueEngineMode());
  const [flowLenses, setFlowLenses] = useState<FlowLensState>(() => getActiveFlowLenses());
  const [lensFrozenCount, setLensFrozenCount] = useState<1 | 3>(1);
  const shuffleMode = useEmifyStore((s) => s.shuffleMode);
  const storeQueue = useEmifyStore((s) => s.queue);
  const storeQueueIndex = useEmifyStore((s) => s.queueIndex);
  const storeCurrentTrack = useEmifyStore((s) => s.currentTrack);
  const storeIsPlaying = useEmifyStore((s) => s.isPlaying);
  const currentTimeSec = useEmifyStore((s) => s.currentTime);
  const [, setEnergyMemTick] = useState(0);

  const currentTrack =
    storeCurrentTrack ??
    (storeQueueIndex >= 0 && storeQueueIndex < storeQueue.length
      ? storeQueue[storeQueueIndex]
      : null);

  const elapsedSessionMinutes = (() => {
    let priorSec = 0;
    const stopIdx = Math.max(0, Math.min(storeQueueIndex, storeQueue.length));
    for (let i = 0; i < stopIdx; i++) {
      const dur = storeQueue[i]?.durationSecs;
      priorSec += typeof dur === "number" && Number.isFinite(dur) && dur > 0 ? dur : 210;
    }
    const safeCur = Number.isFinite(currentTimeSec) && currentTimeSec > 0 ? currentTimeSec : 0;
    return (priorSec + safeCur) / 60;
  })();

  useEffect(() => {
    const unsubFeedback = subscribeAutoQueueFeedback(() => {
      setFeedback(getSessionFeedbackState());
      setCurveProfile((prev) => {
        const next = getEnergyCurveProfile() as EnergyCurveProfileWithLoop;
        return {
          ...next,
          loopMode: next.loopMode ?? prev.loopMode ?? "wave",
        };
      });
    });
    const unsubFlow = subscribeFlowEngine(() => {
      setAnchorMode(loadFlowAnchorMode());
      setEngineMode(loadQueueEngineMode());
      setFlowLenses(getActiveFlowLenses());
    });
    const unsubEnergyMem = subscribeEnergyMemory(() => {
      setEnergyMemTick((t) => t + 1);
    });
    return () => {
      unsubFeedback();
      unsubFlow();
      unsubEnergyMem();
    };
  }, []);

  useEffect(() => {
    if (!discoveryOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (discoveryMenuRef.current && !discoveryMenuRef.current.contains(e.target as Node)) {
        setDiscoveryOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDiscoveryOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [discoveryOpen]);

  const handleSelectAnchorMode = useCallback(
    (next: FlowAnchorMode) => {
      const saved = saveFlowAnchorMode(next);
      setAnchorMode(saved);
      if (infiniteQueue || shuffleMode === "smart") {
        rerankUpcomingAutoQueue();
      }
      const meta = VIBE_DRIFT_OPTIONS.find((o) => o.id === saved);
      const weights = getFlowAnchorWeights(saved, smartQueueMode);
      notify(
        `Vibe Drift: ${meta?.label ?? saved} (${Math.round(weights.seedWeight * 100)}/${Math.round(weights.liveWeight * 100)})`,
        { tone: "success" }
      );
    },
    [infiniteQueue, shuffleMode, smartQueueMode, rerankUpcomingAutoQueue]
  );

  const handleCurvePointsChange = useCallback(
    (points: [number, number, number, number], commit: boolean) => {
      const currentLoop: EnergyCurveLoopMode = curveProfile.loopMode ?? "wave";
      const updated = setEnergyCurveProfile({
        points,
        ...({ loopMode: currentLoop } as Partial<EnergyCurveProfile>),
      }) as EnergyCurveProfileWithLoop;
      setCurveProfile({ ...updated, loopMode: updated.loopMode ?? currentLoop });
      if (commit && infiniteQueue) {
        rerankUpcomingAutoQueue();
      }
    },
    [curveProfile.loopMode, infiniteQueue, rerankUpcomingAutoQueue]
  );

  const handleSelectCurvePreset = useCallback(
    (presetId: Exclude<EnergyCurvePresetId, "custom">) => {
      const currentLoop: EnergyCurveLoopMode = curveProfile.loopMode ?? "wave";
      const updated = applyEnergyCurvePreset(presetId) as EnergyCurveProfileWithLoop;
      setCurveProfile({ ...updated, loopMode: updated.loopMode ?? currentLoop });
      if (infiniteQueue) {
        rerankUpcomingAutoQueue();
      }
      const presetMeta = ENERGY_CURVE_PRESETS.find((p) => p.id === presetId);
      if (presetMeta) {
        notify(`Energy Curve: ${presetMeta.label}`, { tone: "success" });
      }
    },
    [curveProfile.loopMode, infiniteQueue, rerankUpcomingAutoQueue]
  );

  const handleToggleLoopMode = useCallback(() => {
    const currentLoop: EnergyCurveLoopMode = curveProfile.loopMode ?? "wave";
    const nextLoop: EnergyCurveLoopMode = currentLoop === "wave" ? "hold" : "wave";
    const updated = setEnergyCurveProfile({
      points: curveProfile.points,
      presetId: curveProfile.presetId,
      cycleLength: curveProfile.cycleLength,
      ...({ loopMode: nextLoop } as Partial<EnergyCurveProfile>),
    }) as EnergyCurveProfileWithLoop;
    setCurveProfile({ ...updated, loopMode: nextLoop });
    if (infiniteQueue) {
      rerankUpcomingAutoQueue();
    }
    notify(`Energy Curve Loop: ${nextLoop === "wave" ? "Wave Loop" : "Hold End"}`, {
      tone: "success",
    });
  }, [curveProfile, infiniteQueue, rerankUpcomingAutoQueue]);

  const activeDiscoveryMeta =
    SMART_QUEUE_MODES.find((m) => m.id === smartQueueMode) ?? SMART_QUEUE_MODES[0];
  const currentLoopMode: EnergyCurveLoopMode = curveProfile.loopMode ?? "wave";
  const anyLensActive = !IS_GAMIFY_LITE && hasAnyFlowLensActive(flowLenses);
  const hasActiveTuning =
    curveProfile.presetId !== "flat" ||
    anchorMode !== "balanced" ||
    feedback.earlySkipCount > 0 ||
    anyLensActive;

  const handleToggleFlowLens = useCallback(
    (lensId: FlowLensId) => {
      if (IS_GAMIFY_LITE) return;
      const st = useEmifyStore.getState();
      const res = toggleFlowLens(lensId, st.queue, st.queueIndex, {
        frozenBufferCount: lensFrozenCount,
      });
      setFlowLenses(res.lenses);
      useEmifyStore.setState({
        queue: res.queue,
        queueIndex: res.activeIndex,
        shuffleOrder: [],
        shuffleCursor: 0,
      });
      useEmifyStore.getState().syncUpcomingNextTrack({
        triggerPreCache: true,
        syncAndroid: true,
      });
      const label =
        lensId === "harmonic_reorder"
          ? "Harmonic Key Reorder"
          : lensId === "vibe_freeze"
            ? "Vibe Freeze"
            : "Twin Spin";
      notify(
        res.restored
          ? "Flow Lenses cleared — restored original queue order"
          : `${label} ${res.lenses[lensId] ? "enabled" : "disabled"}`,
        { tone: res.restored ? "default" : "success" }
      );
    },
    [lensFrozenCount]
  );

  return (
    <div
      data-testid="upnext-autodj-bar"
      className={`shrink-0 space-y-1.5 border-b border-white/[0.06] pb-1.5 ${className}`}
    >
      {/* Ultra-Clean 1-Row Auto-DJ Header: ∞ Autoplay · Discovery ▾ · Tune Auto-DJ ▾ */}
      <div className="flex flex-nowrap items-center gap-1 px-0.5">
        <button
          type="button"
          onClick={() => {
            const next = !infiniteQueue;
            toggleInfiniteQueue();
            notify(
              next
                ? "Always-On Autoplay enabled — extending queue seamlessly"
                : "Always-On Autoplay paused",
              { tone: next ? "success" : "default" }
            );
          }}
          aria-label="Toggle Always-On Autoplay"
          aria-pressed={infiniteQueue}
          data-testid="always-on-autoplay-toggle"
          className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-1 text-[11px] font-semibold transition ${
            infiniteQueue
              ? "border-violet-400/60 bg-violet-500/25 text-violet-100"
              : "border-white/[0.08] bg-white/[0.04] text-zinc-400 hover:border-violet-400/40 hover:text-white"
          }`}
        >
          <InfinityIcon className="h-3.5 w-3.5" />
          <span>Autoplay</span>
        </button>

        {/* Compact Discovery Dropdown: Balanced · Familiar · Discover · Deep Cuts */}
        <div ref={discoveryMenuRef} className="relative shrink-0">
          <button
            type="button"
            onClick={() => setDiscoveryOpen((v) => !v)}
            aria-expanded={discoveryOpen}
            aria-haspopup="listbox"
            aria-label={`Discovery mode: ${activeDiscoveryMeta.label}`}
            data-testid="discovery-mode-toggle"
            className={`inline-flex min-w-0 items-center gap-1 rounded-full border px-2 py-1 text-[11px] font-semibold transition ${
              discoveryOpen || smartQueueMode !== "balanced"
                ? "border-violet-400/50 bg-violet-500/15 text-violet-200"
                : "border-white/[0.08] bg-white/[0.04] text-zinc-300 hover:border-violet-400/40 hover:text-white"
            }`}
          >
            <span className="truncate">{activeDiscoveryMeta.label}</span>
            <ChevronDown className="h-3 w-3 shrink-0 opacity-75" />
          </button>

          {discoveryOpen && (
            <div
              role="listbox"
              aria-label="Discovery mode options"
              data-testid="discovery-mode-menu"
              className="absolute left-0 top-full z-40 mt-1.5 w-52 overflow-hidden rounded-xl border border-white/[0.12] bg-[#141522]/95 p-1 shadow-2xl backdrop-blur-xl"
            >
              {SMART_QUEUE_MODES.map((m) => {
                const active = smartQueueMode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onClick={() => {
                      const count = refreshUpcomingWithSmartMode(m.id);
                      setDiscoveryOpen(false);
                      notify(
                        count > 0
                          ? `Discovery: ${m.label} — refreshed ${count} upcoming tracks`
                          : `Discovery: ${m.label} — ${m.description}`,
                        { tone: "success" }
                      );
                    }}
                    className={`flex w-full flex-col rounded-lg px-2.5 py-1.5 text-left transition ${
                      active
                        ? "bg-violet-500/25 text-violet-100"
                        : "text-zinc-200 hover:bg-white/[0.08] hover:text-white"
                    }`}
                  >
                    <span className="text-xs font-semibold">{m.label}</span>
                    <span className="text-[10px] text-zinc-400">{m.description}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Single Collapsible Tune Auto-DJ Button */}
        <button
          type="button"
          onClick={() => setTuneOpen((prev) => !prev)}
          aria-expanded={tuneOpen}
          aria-label="Tune Auto-DJ"
          data-testid="tune-autodj-toggle"
          className={`ml-auto inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-1 text-[11px] font-semibold transition ${
            tuneOpen || hasActiveTuning
              ? "border-violet-400/50 bg-violet-500/15 text-violet-200"
              : "border-white/[0.08] bg-white/[0.04] text-zinc-400 hover:border-violet-400/40 hover:text-white"
          }`}
        >
          <SlidersHorizontal className="h-3 w-3 shrink-0" />
          <span>
            Tune<span className="sr-only"> Auto-DJ</span>
          </span>
          {tuneOpen ? (
            <ChevronUp className="h-3 w-3 shrink-0" />
          ) : (
            <ChevronDown className="h-3 w-3 shrink-0" />
          )}
        </button>
      </div>

      {/* Collapsible Tune Auto-DJ Panel: Vibe Drift · Energy Curve + Loop · Skip-Steering */}
      {tuneOpen && (
        <div
          data-testid="tune-autodj-panel"
          className="space-y-2 rounded-xl border border-white/[0.08] bg-white/[0.03] p-2.5"
        >
          {/* Vibe Drift: Stay Close · Adaptive · Wander */}
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[10px] text-zinc-400">
              <span className="inline-flex items-center gap-1 font-semibold uppercase tracking-wider text-zinc-300">
                <Compass className="h-3 w-3 text-violet-300" />
                <span>Vibe Drift</span>
              </span>
              <span className="text-zinc-400" data-testid="vibe-drift-ratio-label">
                {engineMode === "gamify_flow"
                  ? (() => {
                      const w = getFlowAnchorWeights(anchorMode, smartQueueMode);
                      const label =
                        VIBE_DRIFT_OPTIONS.find((o) => o.id === anchorMode)?.label ?? "Adaptive";
                      return `${label} · ${Math.round(w.seedWeight * 100)}/${Math.round(w.liveWeight * 100)}`;
                    })()
                  : "Flow engine only"}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-1" role="group" aria-label="Vibe Drift">
              {VIBE_DRIFT_OPTIONS.map((opt) => {
                const active = anchorMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    title={opt.description}
                    data-testid={`vibe-drift-${opt.id}`}
                    onClick={() => handleSelectAnchorMode(opt.id)}
                    className={`rounded-lg border px-2 py-1 text-[11px] font-semibold transition ${
                      active
                        ? "border-violet-400/60 bg-violet-500/25 text-violet-100"
                        : "border-white/[0.08] bg-white/[0.04] text-zinc-400 hover:border-violet-400/40 hover:text-white"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 4-Point Energy Curve Sculptor + Wave Loop / Hold End */}
          <EnergyCurveSculptor
            profile={curveProfile}
            loopMode={currentLoopMode}
            sessionDepth={feedback.sessionTrackDepth}
            elapsedSessionMinutes={elapsedSessionMinutes}
            currentTrack={currentTrack}
            isPlaying={storeIsPlaying}
            onChangePoints={handleCurvePointsChange}
            onSelectPreset={handleSelectCurvePreset}
            onToggleLoopMode={handleToggleLoopMode}
            onCycleDuration={() => {
              const cur = curveProfile.cycleDurationMinutes ?? 60;
              const next = cur <= 30 ? 60 : cur <= 60 ? 90 : 30;
              const updated = setEnergyCurveCycleDurationMinutes(next) as EnergyCurveProfileWithLoop;
              setCurveProfile(updated);
              notify(`Energy Curve cycle set to ${next} minutes`);
            }}
            onResetAdaptation={() => {
              resetSessionEnergyAdaptation();
              notify("Reset session energy adaptations to base curve");
            }}
          />

          {/* Non-Destructive Queue Flow Lenses (Gamify Full exclusive) */}
          {!IS_GAMIFY_LITE && (
            <div
              data-testid="flow-lenses-panel"
              className="space-y-1.5 rounded-xl border border-white/[0.08] bg-white/[0.025] p-2.5"
            >
              <div className="flex items-center justify-between text-[10px] text-zinc-400">
                <span className="inline-flex items-center gap-1 font-semibold uppercase tracking-wider text-zinc-300">
                  <Layers className="h-3 w-3 text-violet-300" />
                  <span>Flow Lenses</span>
                </span>
                <button
                  type="button"
                  onClick={() => setLensFrozenCount((c) => (c === 1 ? 3 : 1))}
                  title="Frozen upcoming tracks before lens reorder applies"
                  className="rounded-full border border-white/[0.08] bg-white/[0.04] px-2 py-0.5 text-[9px] font-semibold text-zinc-300 hover:bg-white/[0.1] hover:text-white"
                >
                  Lock Next-{lensFrozenCount}
                </button>
              </div>
              <div className="grid grid-cols-3 gap-1" role="group" aria-label="Queue Flow Lenses">
                {(
                  [
                    {
                      id: "harmonic_reorder" as const,
                      label: "Harmonic Key",
                      title: "Re-sequence tail along smooth Camelot wheel steps (0, ±1, A↔B)",
                    },
                    {
                      id: "vibe_freeze" as const,
                      label: "Vibe Freeze",
                      title: "Lock tail within ±5 BPM and ±12% MIR perceived energy of now playing",
                    },
                    {
                      id: "twin_spin" as const,
                      label: "Twin Spin",
                      title: "Group consecutive 2-track mini-sets per artist across the queue",
                    },
                  ] as const
                ).map((lens) => {
                  const active = flowLenses[lens.id];
                  return (
                    <button
                      key={lens.id}
                      type="button"
                      aria-pressed={active}
                      title={lens.title}
                      data-testid={`flow-lens-${lens.id}`}
                      onClick={() => handleToggleFlowLens(lens.id)}
                      className={`rounded-lg border px-1.5 py-1 text-[10px] font-semibold transition ${
                        active
                          ? "border-violet-400/60 bg-violet-500/25 text-violet-100"
                          : "border-white/[0.08] bg-white/[0.04] text-zinc-400 hover:border-violet-400/40 hover:text-white"
                      }`}
                    >
                      {lens.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Live Skip-Steering Status + Reset */}
          <div
            data-testid="skip-steering-badge"
            className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.07] bg-white/[0.03] px-2.5 py-1.5 text-[11px]"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <Sparkles
                className={`h-3.5 w-3.5 shrink-0 ${
                  feedback.earlySkipCount > 0 ? "text-amber-300" : "text-zinc-500"
                }`}
              />
              <span
                className={`truncate font-medium ${
                  feedback.earlySkipCount > 0 ? "text-amber-200" : "text-zinc-400"
                }`}
              >
                {feedback.earlySkipCount > 0
                  ? `Skip-Steering active · ${feedback.earlySkipCount} skip${feedback.earlySkipCount === 1 ? "" : "s"}`
                  : "Skip-Steering · Listening (0 skips)"}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                resetAutoQueueSessionFeedback();
                notify("Session skip-steering reset");
              }}
              disabled={feedback.earlySkipCount === 0}
              aria-label="Reset session skip-steering"
              title="Reset session skip-steering"
              data-testid="skip-steering-reset"
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-white/[0.08] bg-white/[0.05] px-2 py-0.5 text-[10px] font-semibold text-zinc-200 transition hover:bg-white/[0.12] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              <RotateCcw className="h-2.5 w-2.5" />
              <span>Reset</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function UpNextQueueList({
  queue,
  activeIndex,
  activeTrackId,
  isPlaying,
  onPlayIndex,
  onReorder,
  onRemove,
  onOpenContextMenu,
}: UpNextQueueListProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const shuffleMode = useEmifyStore((s) => s.shuffleMode);
  const smartQueueMode = useEmifyStore((s) => s.smartQueueMode);
  const setShuffleMode = useEmifyStore((s) => s.setShuffleMode);
  const transitionMode = useEmifyStore((s) => s.transitionMode);
  const nextMyxerPreview = useEmifyStore((s) => s.nextMyxerPreview);

  // Keep the currently playing track visible when opening the fullscreen queue sheet or advancing tracks
  useEffect(() => {
    const container = listRef.current;
    if (!container || activeIndex < 0) return;
    const row = container.querySelector<HTMLElement>(`[data-queue-row-idx="${activeIndex}"]`);
    if (row && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "center", behavior: "auto" });
    }
  }, [activeIndex, activeTrackId, queue.length]);

  // Pointer-based drag-to-reorder state (works on both mobile touch & desktop mouse)
  const [reorderFrom, setReorderFrom] = useState<number | null>(null);
  const [reorderOver, setReorderOver] = useState<number | null>(null);
  const reorderStateRef = useRef<{
    pointerId: number;
    fromIdx: number;
    overIdx: number;
  } | null>(null);

  // Horizontal swipe-to-action state (swipe right -> Play Next, swipe left -> Remove)
  const [swipingIdx, setSwipingIdx] = useState<number | null>(null);
  const [swipeDx, setSwipeDx] = useState(0);
  const swipeStateRef = useRef<{
    pointerId: number;
    idx: number;
    startX: number;
    startY: number;
    axis: "none" | "horizontal" | "vertical";
    dx: number;
  } | null>(null);
  const suppressClickUntilRef = useRef(0);
  const longPressTimerRef = useRef<number | null>(null);

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const moveTrackToPlayNext = (idx: number, item: Track) => {
    const targetIdx =
      idx < activeIndex ? activeIndex : Math.min(queue.length - 1, activeIndex + 1);
    if (idx !== targetIdx) {
      onReorder(idx, targetIdx);
    }
    notify(`Playing "${item.title}" next`);
  };

  // --- Reorder Handle Pointer Events ---
  const handleGripPointerDown = (e: React.PointerEvent<HTMLButtonElement>, idx: number) => {
    e.stopPropagation();
    e.preventDefault();
    reorderStateRef.current = { pointerId: e.pointerId, fromIdx: idx, overIdx: idx };
    setReorderFrom(idx);
    setReorderOver(idx);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore in synthetic environments
    }
  };

  const handleGripPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const st = reorderStateRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    const container = listRef.current;
    if (!container) return;

    // Auto-scroll gently near top/bottom edges of the list
    const rect = container.getBoundingClientRect();
    if (e.clientY < rect.top + 36) {
      container.scrollTop -= 10;
    } else if (e.clientY > rect.bottom - 36) {
      container.scrollTop += 10;
    }

    const rowEls = container.querySelectorAll<HTMLElement>("[data-queue-row-idx]");
    let foundIdx = st.overIdx;
    for (const el of rowEls) {
      const r = el.getBoundingClientRect();
      if (e.clientY >= r.top && e.clientY <= r.bottom) {
        const parsed = Number(el.dataset.queueRowIdx);
        if (Number.isInteger(parsed)) {
          foundIdx = parsed;
        }
        break;
      }
    }
    if (foundIdx !== st.overIdx) {
      st.overIdx = foundIdx;
      setReorderOver(foundIdx);
    }
  };

  const handleGripPointerEnd = (e: React.PointerEvent<HTMLButtonElement>) => {
    const st = reorderStateRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    reorderStateRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (st.fromIdx !== st.overIdx) {
      onReorder(st.fromIdx, st.overIdx);
    }
    setReorderFrom(null);
    setReorderOver(null);
  };

  // --- Row Horizontal Swipe + Long-Press Hold Events ---
  const handleRowPointerDown = (e: React.PointerEvent<HTMLDivElement>, idx: number, item: Track) => {
    if (reorderStateRef.current) return;
    if ((e.target as HTMLElement | null)?.closest("[data-reorder-handle='true']")) return;
    if ((e.target as HTMLElement | null)?.closest("[data-row-more='true']")) return;
    if ((e.target as HTMLElement | null)?.closest("[data-row-steer='true']")) return;
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const startX = e.clientX;
    const startY = e.clientY;
    swipeStateRef.current = {
      pointerId: e.pointerId,
      idx,
      startX,
      startY,
      axis: "none",
      dx: 0,
    };
    clearLongPress();
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      swipeStateRef.current = null;
      suppressClickUntilRef.current = performance.now() + 350;
      onOpenContextMenu({ x: startX, y: startY }, item, idx);
    }, 450);
  };

  const handleRowPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const sw = swipeStateRef.current;
    if (!sw || sw.pointerId !== e.pointerId) return;
    const dx = e.clientX - sw.startX;
    const dy = e.clientY - sw.startY;

    if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
      clearLongPress();
    }

    if (sw.axis === "none") {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.2) {
        sw.axis = "horizontal";
        setSwipingIdx(sw.idx);
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
      } else {
        sw.axis = "vertical";
        return;
      }
    }

    if (sw.axis !== "horizontal") return;
    const clamped = Math.max(-SWIPE_MAX_PX, Math.min(SWIPE_MAX_PX, dx));
    sw.dx = clamped;
    setSwipeDx(clamped);
  };

  const handleRowPointerEnd = (e: React.PointerEvent<HTMLDivElement>, item: Track) => {
    clearLongPress();
    const sw = swipeStateRef.current;
    if (!sw || sw.pointerId !== e.pointerId) return;
    swipeStateRef.current = null;
    try {
      if (sw.axis === "horizontal") {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    if (sw.axis === "horizontal") {
      suppressClickUntilRef.current = performance.now() + 220;
      if (sw.dx >= SWIPE_THRESHOLD_PX) {
        moveTrackToPlayNext(sw.idx, item);
      } else if (sw.dx <= -SWIPE_THRESHOLD_PX) {
        const removedIdx = sw.idx;
        onRemove(removedIdx);
        notify(`Removed "${item.title}" from queue`, {
          undoLabel: "Undo",
          onUndo: () => {
            const st = useEmifyStore.getState();
            const restored = [...st.queue];
            const insertAt = Math.max(0, Math.min(removedIdx, restored.length));
            restored.splice(insertAt, 0, item);
            useEmifyStore.setState({ queue: restored });
          },
        });
      }
    }

    setSwipingIdx(null);
    setSwipeDx(0);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <AutoDjHeaderBar className="mb-1" />

      {shuffleMode === "smart" && (
        <div
          data-testid="up-next-shuffle-banner"
          className="mx-1 mb-1 flex items-center justify-between gap-2 rounded-xl border border-violet-400/35 bg-violet-500/12 px-2.5 py-1.5 text-[11px] text-violet-100"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-violet-300" />
            <span className="truncate font-medium">
              Flow Shuffle · {smartQueueMode.replace("_", " ")} (adapts to skips)
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setShuffleMode("smart");
                notify(`✦ Re-shuffled Smart (${smartQueueMode.replace("_", " ")})`, {
                  tone: "success",
                });
              }}
              className="shrink-0 rounded-lg border border-violet-400/30 bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold text-violet-100 transition hover:bg-violet-500/25"
            >
              Re-Shuffle ✦
            </button>
            <button
              type="button"
              onClick={() => {
                setShuffleMode("off");
                notify("Flow Shuffle Off");
              }}
              className="shrink-0 rounded-lg border border-white/15 bg-white/[0.06] px-2 py-0.5 text-[10px] font-semibold text-zinc-200 transition hover:bg-white/[0.12] hover:text-white"
            >
              Off
            </button>
          </div>
        </div>
      )}

      {!IS_GAMIFY_LITE && transitionMode === "myxer" && nextMyxerPreview && (
        <div
          data-testid="queue-myxer-next-mix-pill"
          className="mb-1.5 flex items-center gap-1.5 rounded-xl border border-violet-400/20 bg-violet-500/[0.08] px-2.5 py-1.5 text-[11px] text-violet-200"
        >
          <Sparkles className="h-3 w-3 shrink-0 text-violet-400" />
          <span className="font-semibold text-violet-100">Next Mix:</span>
          <span className="min-w-0 truncate text-violet-200/90">{nextMyxerPreview.label}</span>
        </div>
      )}

      <div
        ref={listRef}
        className="flex-1 space-y-1 overflow-y-auto py-2 pr-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        style={{
          maskImage:
            "linear-gradient(to bottom, transparent 0%, black 3%, black 93%, transparent 100%)",
          WebkitMaskImage:
            "linear-gradient(to bottom, transparent 0%, black 3%, black 93%, transparent 100%)",
        }}
      >
      {queue.map((item, idx) => {
        const active = idx === activeIndex && item.id === activeTrackId;
        const isBeingReordered = reorderFrom === idx;
        const isDropTarget =
          reorderFrom !== null && reorderOver === idx && reorderFrom !== idx;
        const dropBelow = isDropTarget && reorderFrom !== null && reorderFrom < idx;
        const isSwiping = swipingIdx === idx;
        const dx = isSwiping ? swipeDx : 0;
        const swipeRightReady = dx >= SWIPE_THRESHOLD_PX;
        const swipeLeftReady = dx <= -SWIPE_THRESHOLD_PX;

        return (
          <div
            key={`${item.id}-${idx}`}
            data-queue-row-idx={idx}
            className={`relative overflow-hidden rounded-xl ${
              isDropTarget
                ? dropBelow
                  ? "border-b-2 border-violet-400"
                  : "border-t-2 border-violet-400"
                : ""
            }`}
          >
            {/* Swipe Reveal Action Backdrop */}
            {isSwiping && dx > 0 && (
              <div
                className={`pointer-events-none absolute inset-0 flex items-center justify-start gap-2 rounded-xl px-4 text-xs font-semibold transition-colors ${
                  swipeRightReady
                    ? "bg-violet-500/35 text-violet-100"
                    : "bg-violet-500/15 text-violet-300/80"
                }`}
              >
                <ListStart className="h-4 w-4 shrink-0" />
                <span>Play Next</span>
              </div>
            )}
            {isSwiping && dx < 0 && (
              <div
                className={`pointer-events-none absolute inset-0 flex items-center justify-end gap-2 rounded-xl px-4 text-xs font-semibold transition-colors ${
                  swipeLeftReady
                    ? "bg-rose-500/35 text-rose-100"
                    : "bg-rose-500/15 text-rose-300/80"
                }`}
              >
                <span>Remove</span>
                <Trash2 className="h-4 w-4 shrink-0" />
              </div>
            )}

            {/* Foreground Interactive Row */}
            <div
              onPointerDown={(e) => handleRowPointerDown(e, idx, item)}
              onPointerMove={handleRowPointerMove}
              onPointerUp={(e) => handleRowPointerEnd(e, item)}
              onPointerCancel={(e) => handleRowPointerEnd(e, item)}
              onContextMenu={(e) => {
                e.preventDefault();
                onOpenContextMenu({ x: e.clientX, y: e.clientY }, item, idx);
              }}
              style={{
                transform: dx !== 0 ? `translate3d(${dx}px, 0, 0)` : undefined,
              }}
              className={`group relative flex w-full min-w-0 touch-pan-y select-none items-center gap-2 rounded-xl px-1.5 py-1.5 ${
                isSwiping
                  ? "bg-[#0d0e17]/90 transition-none"
                  : "transition-[transform,background-color] duration-200 ease-out"
              } ${
                isBeingReordered
                  ? "scale-[1.01] bg-white/[0.12] shadow-lg ring-1 ring-violet-400/45 backdrop-blur-md"
                  : active
                    ? "bg-white/[0.09] ring-1 ring-white/[0.14] backdrop-blur-md"
                    : !isSwiping
                      ? "emify-queue-row cursor-pointer border border-white/[0.045] bg-white/[0.03] hover:border-white/[0.11] hover:bg-white/[0.08]"
                      : ""
              }`}
            >
              {/* Pointer-based Drag Handle (works on mobile touch & desktop mouse) */}
              <button
                type="button"
                data-reorder-handle="true"
                aria-label="Drag to reorder"
                title="Drag to reorder"
                onPointerDown={(e) => handleGripPointerDown(e, idx)}
                onPointerMove={handleGripPointerMove}
                onPointerUp={handleGripPointerEnd}
                onPointerCancel={handleGripPointerEnd}
                className="flex h-9 w-6 shrink-0 touch-none cursor-grab items-center justify-center rounded-md text-zinc-500 transition hover:bg-white/10 hover:text-zinc-200 active:cursor-grabbing active:text-violet-300"
              >
                <GripVertical className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={() => {
                  if (performance.now() < suppressClickUntilRef.current) return;
                  onPlayIndex(item, idx);
                }}
                className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
              >
                <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-lg">
                  <img
                    src={item.coverArtUrl}
                    alt={item.title}
                    loading="lazy"
                    decoding="async"
                    draggable={false}
                    className="h-full w-full object-cover"
                  />
                  {active && (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/45">
                      <PlayingEqBars playing={isPlaying} />
                    </div>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div
                    className={`truncate text-sm font-medium ${
                      active ? "text-violet-200" : "text-white"
                    }`}
                  >
                    {item.title}
                  </div>
                  <div className="truncate text-xs text-zinc-400">{item.artist}</div>
                </div>
              </button>

              {!IS_GAMIFY_LITE && idx > activeIndex && (
                <button
                  type="button"
                  data-row-steer="true"
                  data-testid={`queue-row-steer-less-${idx}`}
                  aria-label="Less like this"
                  title="Less like this"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    useEmifyStore.getState().quickSteerQueueTrack(item, "less");
                    notify(`Less like "${item.title}" — softly steered upcoming queue`);
                  }}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-500 opacity-55 transition hover:bg-amber-500/15 hover:text-amber-300 hover:opacity-100 group-hover:opacity-85"
                >
                  <ThumbsDown className="h-3.5 w-3.5" />
                </button>
              )}
              <div
                data-testid={`queue-row-bpm-slot-${idx}`}
                className="hidden shrink-0 items-center justify-end sm:flex sm:w-[62px]"
              >
                {typeof item.bpm === "number" && item.bpm > 0 && (
                  <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] tabular-nums text-zinc-300">
                    {item.bpm} BPM
                  </span>
                )}
              </div>
              <span
                data-testid={`queue-row-duration-${idx}`}
                className="w-9 shrink-0 text-right text-xs tabular-nums text-zinc-400"
              >
                {formatTime(item.durationSecs)}
              </span>
              <button
                type="button"
                data-row-more="true"
                aria-label="Queue item actions"
                title="Queue actions"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  const rect = e.currentTarget.getBoundingClientRect();
                  onOpenContextMenu({ x: rect.left, y: rect.bottom + 4 }, item, idx);
                }}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-500 opacity-75 transition hover:bg-white/10 hover:text-white group-hover:opacity-100"
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        );
      })}
      </div>
    </div>
  );
}

interface RelatedTracksListProps {
  tracks: Track[];
  onPlayTrack: (track: Track) => void;
  onPlayNext: (track: Track) => void;
  onAddToQueue: (track: Track) => void;
  onOpenContextMenu: (pos: { x: number; y: number }, track: Track) => void;
}

export function RelatedTracksList({
  tracks,
  onPlayTrack,
  onPlayNext,
  onAddToQueue,
  onOpenContextMenu,
}: RelatedTracksListProps) {
  const [swipingId, setSwipingId] = useState<string | null>(null);
  const [swipeDx, setSwipeDx] = useState(0);
  const swipeRef = useRef<{
    pointerId: number;
    id: string;
    startX: number;
    startY: number;
    axis: "none" | "horizontal" | "vertical";
    dx: number;
  } | null>(null);
  const suppressClickUntilRef = useRef(0);
  const longPressTimerRef = useRef<number | null>(null);

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>, item: Track) => {
    if ((e.target as HTMLElement | null)?.closest("[data-row-more='true']")) return;
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const startX = e.clientX;
    const startY = e.clientY;
    swipeRef.current = {
      pointerId: e.pointerId,
      id: item.id,
      startX,
      startY,
      axis: "none",
      dx: 0,
    };
    clearLongPress();
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      swipeRef.current = null;
      suppressClickUntilRef.current = performance.now() + 350;
      onOpenContextMenu({ x: startX, y: startY }, item);
    }, 450);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const sw = swipeRef.current;
    if (!sw || sw.pointerId !== e.pointerId) return;
    const dx = e.clientX - sw.startX;
    const dy = e.clientY - sw.startY;
    if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
      clearLongPress();
    }
    if (sw.axis === "none") {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.2) {
        sw.axis = "horizontal";
        setSwipingId(sw.id);
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
      } else {
        sw.axis = "vertical";
        return;
      }
    }
    if (sw.axis !== "horizontal") return;
    const clamped = Math.max(-SWIPE_MAX_PX, Math.min(SWIPE_MAX_PX, dx));
    sw.dx = clamped;
    setSwipeDx(clamped);
  };

  const handlePointerEnd = (e: React.PointerEvent<HTMLDivElement>, item: Track) => {
    clearLongPress();
    const sw = swipeRef.current;
    if (!sw || sw.pointerId !== e.pointerId) return;
    swipeRef.current = null;
    try {
      if (sw.axis === "horizontal") {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    if (sw.axis === "horizontal") {
      suppressClickUntilRef.current = performance.now() + 220;
      if (sw.dx >= SWIPE_THRESHOLD_PX) {
        onPlayNext(item);
        notify(`Playing "${item.title}" next`);
      } else if (sw.dx <= -SWIPE_THRESHOLD_PX) {
        onAddToQueue(item);
        notify(`Added "${item.title}" to queue`);
      }
    }
    setSwipingId(null);
    setSwipeDx(0);
  };

  return (
    <div
      className="flex-1 space-y-1 overflow-y-auto py-2 pr-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      style={{
        maskImage:
          "linear-gradient(to bottom, transparent 0%, black 3%, black 93%, transparent 100%)",
        WebkitMaskImage:
          "linear-gradient(to bottom, transparent 0%, black 3%, black 93%, transparent 100%)",
      }}
    >
      <p className="px-1.5 pb-1 text-[11px] text-zinc-400/80">
        Sonically matched tracks via Navidrome OpenSubsonic &amp; AudioMuse-AI embeddings:
      </p>
      {tracks.map((item) => {
        const isSwiping = swipingId === item.id;
        const dx = isSwiping ? swipeDx : 0;
        const rightReady = dx >= SWIPE_THRESHOLD_PX;
        const leftReady = dx <= -SWIPE_THRESHOLD_PX;

        return (
          <div key={item.id} className="relative overflow-hidden rounded-xl">
            {isSwiping && dx > 0 && (
              <div
                className={`pointer-events-none absolute inset-0 flex items-center justify-start gap-2 rounded-xl px-4 text-xs font-semibold transition-colors ${
                  rightReady
                    ? "bg-violet-500/35 text-violet-100"
                    : "bg-violet-500/15 text-violet-300/80"
                }`}
              >
                <ListStart className="h-4 w-4 shrink-0" />
                <span>Play Next</span>
              </div>
            )}
            {isSwiping && dx < 0 && (
              <div
                className={`pointer-events-none absolute inset-0 flex items-center justify-end gap-2 rounded-xl px-4 text-xs font-semibold transition-colors ${
                  leftReady
                    ? "bg-sky-500/35 text-sky-100"
                    : "bg-sky-500/15 text-sky-300/80"
                }`}
              >
                <span>Add to Queue</span>
                <ListPlus className="h-4 w-4 shrink-0" />
              </div>
            )}

            <div
              onPointerDown={(e) => handlePointerDown(e, item)}
              onPointerMove={handlePointerMove}
              onPointerUp={(e) => handlePointerEnd(e, item)}
              onPointerCancel={(e) => handlePointerEnd(e, item)}
              onContextMenu={(e) => {
                e.preventDefault();
                onOpenContextMenu({ x: e.clientX, y: e.clientY }, item);
              }}
              style={{
                transform: dx !== 0 ? `translate3d(${dx}px, 0, 0)` : undefined,
              }}
              className={`group relative flex w-full min-w-0 touch-pan-y select-none items-center gap-2.5 rounded-xl px-2 py-2 ${
                isSwiping
                  ? "bg-[#0d0e17]/90 transition-none"
                  : "emify-queue-row cursor-pointer border border-white/[0.045] bg-white/[0.03] transition-[transform,background-color,border-color] duration-200 ease-out hover:border-white/[0.11] hover:bg-white/[0.08]"
              }`}
            >
              <button
                type="button"
                onClick={() => {
                  if (performance.now() < suppressClickUntilRef.current) return;
                  onPlayTrack(item);
                }}
                className="flex min-w-0 flex-1 items-center gap-3 text-left"
              >
                <img
                  src={item.coverArtUrl}
                  alt={item.title}
                  loading="lazy"
                  draggable={false}
                  className="h-10 w-10 shrink-0 rounded-lg object-cover"
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-white">{item.title}</div>
                  <div className="truncate text-xs text-zinc-400">
                    {item.artist} · {item.album}
                  </div>
                </div>
              </button>
              <span className="shrink-0 rounded-full bg-violet-500/15 px-2.5 py-0.5 text-[10px] font-medium text-violet-300">
                Sonic Match
              </span>
              <button
                type="button"
                data-row-more="true"
                aria-label="Related track actions"
                title="Track actions"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  const rect = e.currentTarget.getBoundingClientRect();
                  onOpenContextMenu({ x: rect.left, y: rect.bottom + 4 }, item);
                }}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-500 opacity-75 transition hover:bg-white/10 hover:text-white group-hover:opacity-100"
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
