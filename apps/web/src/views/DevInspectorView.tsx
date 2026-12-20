import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  BookOpen,
  Calendar,
  Check,
  Compass,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  FileText,
  Filter,
  GitBranch,
  History,
  Layers,
  Lock,
  RotateCcw,
  Sliders,
  Sparkles,
  Terminal,
} from "lucide-react";
import {
  estimatePerceivedEnergy,
  getMeasuredAcousticEnergy,
} from "../lib/acousticEnergy";
import { audioEngine } from "../lib/audioEngine";
import { getPlayHistory } from "../lib/playHistory";
import {
  clearDismissedRecapBanners,
  clearLookbackMixArchiveForTest,
  getActiveRecapWindow,
  getRecapDebugDateOverride,
  setRecapDebugDateOverride,
  subscribeRecapDebugDate,
} from "../lib/seasonalRecap";
import {
  AUTO_QUEUE_FROZEN_BUFFER,
  buildSanitizedDebugReport,
  getAutoQueuePipelineTrace,
  getLastQueueRejectionLog,
  resetSessionFeedback,
  subscribeAutoQueueFeedback,
  type AutoQueuePipelineStage,
  type QueueRejectionEntry,
  type QueueRejectionReasonCode,
} from "../lib/smartQueueEngine";
import {
  getFlowEngineDiagnostics,
  subscribeFlowEngine,
} from "../lib/smartQueueFlowEngine";
import {
  getSkipMemoryDiagnostics,
  resetSkipMemoryState,
  subscribeSkipMemory,
} from "../lib/skipMemoryStore";
import {
  buildDevDocUrl,
  loadDevDocsBaseUrl,
  saveDevDocsBaseUrl,
} from "../plugins/devInspectorPlugin";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";

interface PipelineStepMeta {
  id: string;
  label: string;
  shortDesc: string;
}

const PIPELINE_STEPS: PipelineStepMeta[] = [
  { id: "seed", label: "Seed & History", shortDesc: "Current track + play history" },
  { id: "pool", label: "Candidate Pool", shortDesc: "Catalog + MuseAI sonic links" },
  { id: "curve", label: "Energy Curve", shortDesc: "4-point depth & target BPM" },
  { id: "steering", label: "Metadata Skip-Steering", shortDesc: "Artist/genre/mood/era/lang/key" },
  { id: "frozen", label: "Frozen Next-3 Buffer", shortDesc: `Next ${AUTO_QUEUE_FROZEN_BUFFER} tracks locked` },
  { id: "rerank", label: "Tail Re-Rank", shortDesc: "Bounded O(1) #4+ tail sort" },
];

function getActivePipelineStepIndex(
  stage: AutoQueuePipelineStage,
  earlySkipCount: number
): number {
  switch (stage) {
    case "idle":
      return 0;
    case "refilling":
      return 1;
    case "scoring":
      return earlySkipCount > 0 ? 3 : 2;
    case "frozen_buffer":
      return 4;
    case "reranking":
      return 5;
    default:
      return 0;
  }
}

function formatSignedPoints(val: number): string {
  if (val > 0) return `+${val}`;
  return `${val}`;
}

function pointsToneClass(val: number): string {
  if (val > 0) return "text-emerald-400";
  if (val < 0) return "text-rose-400";
  return "text-zinc-400";
}

type RejectionFilterId = "all" | "cooldown" | "dont_recommend" | "decay_72h" | "below_cutoff";

const REJECTION_FILTER_PILLS: Array<{ id: RejectionFilterId; label: string }> = [
  { id: "all", label: "All" },
  { id: "cooldown", label: "Cooldown" },
  { id: "dont_recommend", label: "Don't Recommend" },
  { id: "decay_72h", label: "72h Decay" },
  { id: "below_cutoff", label: "Below Cutoff" },
];

function matchesRejectionFilter(
  reasonCode: QueueRejectionReasonCode,
  filter: RejectionFilterId
): boolean {
  if (filter === "all") return true;
  if (filter === "cooldown") {
    return reasonCode === "ARTIST_COOLDOWN" || reasonCode === "ALBUM_COOLDOWN";
  }
  if (filter === "dont_recommend") {
    return (
      reasonCode === "DONT_RECOMMEND_ARTIST" ||
      reasonCode === "DONT_RECOMMEND_TRACK" ||
      reasonCode === "DONT_RECOMMEND_ALBUM"
    );
  }
  if (filter === "decay_72h") {
    return reasonCode === "RECENT_72H_DECAY";
  }
  return (
    reasonCode === "BELOW_CUTOFF" ||
    reasonCode === "BPM_WHIPLASH" ||
    reasonCode === "DUPLICATE_IN_QUEUE"
  );
}

function rejectionBadgeClass(reasonCode: QueueRejectionReasonCode): string {
  if (reasonCode.startsWith("DONT_RECOMMEND")) {
    return "border-rose-500/35 bg-rose-500/15 text-rose-300";
  }
  if (reasonCode === "ARTIST_COOLDOWN" || reasonCode === "ALBUM_COOLDOWN") {
    return "border-amber-500/35 bg-amber-500/15 text-amber-300";
  }
  if (reasonCode === "RECENT_72H_DECAY") {
    return "border-sky-500/35 bg-sky-500/15 text-sky-300";
  }
  if (reasonCode === "BPM_WHIPLASH") {
    return "border-fuchsia-500/35 bg-fuchsia-500/15 text-fuchsia-300";
  }
  return "border-white/[0.12] bg-white/[0.06] text-zinc-300";
}

export function DevInspectorView() {
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const queue = useEmifyStore((s) => s.queue);
  const queueIndex = useEmifyStore((s) => s.queueIndex);
  const tracks = useEmifyStore((s) => s.tracks);
  const artists = useEmifyStore((s) => s.artists);
  const smartQueueMode = useEmifyStore((s) => s.smartQueueMode);
  const shuffleMode = useEmifyStore((s) => s.shuffleMode);
  const relatedTracks = useEmifyStore((s) => s.relatedTracks);
  const isTransitioning = useEmifyStore((s) => s.isTransitioning);
  const transitionMode = useEmifyStore((s) => s.transitionMode);
  const clockOffsetMs = useEmifyStore((s) => s.clockOffsetMs);
  const wsStatus = useEmifyStore((s) => s.wsStatus);

  const [feedbackTick, setFeedbackTick] = useState(0);
  const [devDocsBaseUrl, setDevDocsBaseUrl] = useState<string>(() => loadDevDocsBaseUrl());
  const [copiedSnapshot, setCopiedSnapshot] = useState(false);
  const [copiedMarkdown, setCopiedMarkdown] = useState(false);
  const [rejectionFilter, setRejectionFilter] = useState<RejectionFilterId>("all");

  useEffect(() => {
    const unsub = subscribeAutoQueueFeedback(() => {
      setFeedbackTick((t) => t + 1);
    });
    const unsubFlow = subscribeFlowEngine(() => {
      setFeedbackTick((t) => t + 1);
    });
    const unsubSkipMem = subscribeSkipMemory(() => {
      setFeedbackTick((t) => t + 1);
    });
    const timer = window.setInterval(() => {
      setFeedbackTick((t) => t + 1);
    }, 2000);
    return () => {
      unsub();
      unsubFlow();
      unsubSkipMem();
      window.clearInterval(timer);
    };
  }, []);

  const trace = useMemo(
    () =>
      getAutoQueuePipelineTrace(queue, queueIndex, {
        mode: smartQueueMode,
        relatedTracks,
      }),
    [queue, queueIndex, smartQueueMode, relatedTracks, feedbackTick]
  );

  const flowDiagnostics = useMemo(
    () => getFlowEngineDiagnostics(queue, queueIndex, tracks, artists, smartQueueMode),
    [queue, queueIndex, tracks, artists, smartQueueMode, feedbackTick]
  );

  const dspSnapshot = useMemo(() => audioEngine.getDspSnapshot(), [feedbackTick, isTransitioning]);
  const skipMemoryDiag = useMemo(() => getSkipMemoryDiagnostics(), [feedbackTick]);
  const playHistoryCount = useMemo(() => getPlayHistory().length, [feedbackTick, queueIndex]);
  const rejectionLog: QueueRejectionEntry[] = useMemo(
    () => getLastQueueRejectionLog(),
    [queue, queueIndex, feedbackTick]
  );
  const filteredRejections = useMemo(
    () => rejectionLog.filter((item) => matchesRejectionFilter(item.reasonCode, rejectionFilter)),
    [rejectionLog, rejectionFilter]
  );

  const activeStepIdx = getActivePipelineStepIndex(
    trace.stage,
    trace.steering.earlySkipCount
  );

  const handleBaseUrlChange = (nextVal: string) => {
    setDevDocsBaseUrl(nextVal);
    saveDevDocsBaseUrl(nextVal);
  };

  const handleResetSteering = () => {
    resetSessionFeedback();
    notify("Session skip-steering reset", { tone: "default" });
  };

  const buildCurrentDebugSnapshot = () => ({
    generatedAt: new Date().toISOString(),
    shuffleMode,
    trace,
    flowDiagnostics,
    rejections: rejectionLog,
    telemetry: {
      audioPath: dspSnapshot.activePath,
      fallbackReason: dspSnapshot.fallbackReason,
      sampleRateHz: dspSnapshot.sampleRateHz,
      isTransitioning: isTransitioning || dspSnapshot.isTransitioning,
      transitionMode,
      shuffleMode,
      energyCurveLoopMode: trace.energyCurve.loopMode ?? "wave",
      wsStatus,
      clockOffsetMs,
      playHistoryCount,
    },
  });

  const handleCopySnapshot = async () => {
    const report = buildSanitizedDebugReport(buildCurrentDebugSnapshot());
    const json = JSON.stringify(report.json, null, 2);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(json);
      }
      setCopiedSnapshot(true);
      notify("Copied sanitized Auto-Queue JSON snapshot", { tone: "success" });
      window.setTimeout(() => setCopiedSnapshot(false), 2000);
    } catch {
      notify("Clipboard copy unavailable in this environment", { tone: "warning" });
    }
  };

  const handleCopyMarkdownReport = async () => {
    const report = buildSanitizedDebugReport(buildCurrentDebugSnapshot());
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(report.markdown);
      }
      setCopiedMarkdown(true);
      notify("Copied sanitized Debug Report (Markdown)", { tone: "success" });
      window.setTimeout(() => setCopiedMarkdown(false), 2000);
    } catch {
      notify("Clipboard copy unavailable in this environment", { tone: "warning" });
    }
  };

  const handleDownloadJsonReport = () => {
    const report = buildSanitizedDebugReport(buildCurrentDebugSnapshot());
    const jsonText = JSON.stringify(report.json, null, 2);
    try {
      const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `gamify-debug-report-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      notify("Downloaded sanitized Debug Report (.json)", { tone: "success" });
    } catch {
      notify("Download unavailable in this environment", { tone: "warning" });
    }
  };

  const devManualUrl = buildDevDocUrl(devDocsBaseUrl, "dev.html");
  const roadmapUrl = buildDevDocUrl(devDocsBaseUrl, "roadmap.html");
  const wikiUrl = buildDevDocUrl(devDocsBaseUrl, "wiki.html");

  const avoidanceGroups: Array<{ label: string; items: string[]; chipClass: string }> = [
    {
      label: "Artists (-28)",
      items: trace.steering.avoidedArtists,
      chipClass: "border-rose-500/30 bg-rose-500/15 text-rose-300",
    },
    {
      label: "Genres (-16)",
      items: trace.steering.avoidedGenres,
      chipClass: "border-amber-500/30 bg-amber-500/15 text-amber-300",
    },
    {
      label: "Moods (-16)",
      items: trace.steering.avoidedMoods,
      chipClass: "border-fuchsia-500/30 bg-fuchsia-500/15 text-fuchsia-300",
    },
    {
      label: "Eras (-10)",
      items: trace.steering.avoidedEras,
      chipClass: "border-sky-500/30 bg-sky-500/15 text-sky-300",
    },
    {
      label: "Languages (-10)",
      items: trace.steering.avoidedLanguages,
      chipClass: "border-indigo-500/30 bg-indigo-500/15 text-indigo-300",
    },
    {
      label: "BPM Clusters (-12)",
      items: trace.steering.avoidedBpmClusters.map((b) => `${b} BPM`),
      chipClass: "border-teal-500/30 bg-teal-500/15 text-teal-300",
    },
    {
      label: "Keys (-8)",
      items: trace.steering.avoidedKeys,
      chipClass: "border-violet-500/30 bg-violet-500/15 text-violet-300",
    },
  ];

  const hasAnyAvoidance = avoidanceGroups.some((g) => g.items.length > 0);
  const [recapLieDate, setRecapLieDate] = useState<string>(() => getRecapDebugDateOverride() ?? "");
  useEffect(
    () => subscribeRecapDebugDate(() => setRecapLieDate(getRecapDebugDateOverride() ?? "")),
    []
  );
  const simulatedRecapWindow = useMemo(() => getActiveRecapWindow(), [recapLieDate]);
  const setActiveTab = useEmifyStore((s) => s.setActiveTab);

  return (
    <div
      data-testid="dev-inspector-view"
      className="mx-auto flex w-full max-w-7xl flex-col gap-6 px-4 py-6 sm:px-6"
    >
      {/* Header */}
      <header className="flex flex-col gap-3 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-5 backdrop-blur-xl sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-violet-400/25 bg-violet-500/15 text-violet-300">
            <Terminal className="h-5 w-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-bold tracking-tight text-white">
                Gamify Dev Inspector
              </h1>
              <span className="rounded-full border border-violet-400/30 bg-violet-500/15 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-violet-300">
                Opt-In Plugin
              </span>
              <span
                data-testid="dev-inspector-stage-badge"
                className="rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-emerald-300"
              >
                Stage: {trace.stage}
              </span>
            </div>
            <p className="mt-1 text-xs text-zinc-400">
              Live Auto-Queue pipeline diagnostics, metadata skip-steering weights, frozen Next-3
              buffer inspection, and runtime telemetry.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleResetSteering}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reset Steering
          </button>
          <button
            type="button"
            data-testid="copy-debug-report-md-btn"
            onClick={() => void handleCopyMarkdownReport()}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-violet-400/35 bg-violet-500/15 px-3 py-1.5 text-xs font-semibold text-violet-200 transition hover:bg-violet-500/25"
          >
            {copiedMarkdown ? (
              <>
                <Check className="h-3.5 w-3.5" />
                Copied Markdown
              </>
            ) : (
              <>
                <FileText className="h-3.5 w-3.5" />
                Copy Debug Report (Markdown)
              </>
            )}
          </button>
          <button
            type="button"
            data-testid="download-debug-report-json-btn"
            onClick={handleDownloadJsonReport}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-emerald-400/30 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
          >
            <Download className="h-3.5 w-3.5" />
            Download Debug Report (.json)
          </button>
          <button
            type="button"
            data-testid="copy-autoqueue-snapshot-btn"
            onClick={() => void handleCopySnapshot()}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-lg shadow-violet-600/20 transition hover:bg-violet-500"
          >
            {copiedSnapshot ? (
              <>
                <Check className="h-3.5 w-3.5" />
                Copied JSON
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                Copy Live Auto-Queue JSON Snapshot
              </>
            )}
          </button>
        </div>
      </header>

      {/* Live Auto-Queue Pipeline Stepper */}
      <section
        data-testid="dev-inspector-pipeline-stepper"
        className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-5 backdrop-blur-xl"
      >
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sliders className="h-4 w-4 text-violet-400" />
            <h2 className="text-sm font-semibold text-white">Live Auto-Queue Pipeline Stepper</h2>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-300">
            <span className="rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1">
              Mode: <strong className="text-white">{trace.mode}</strong>
            </span>
            <span
              data-testid="dev-inspector-shuffle-mode"
              className={`rounded-lg border px-2.5 py-1 ${
                shuffleMode === "smart"
                  ? "border-violet-400/40 bg-violet-500/15 text-violet-100"
                  : shuffleMode === "random"
                    ? "border-emerald-400/35 bg-emerald-500/15 text-emerald-100"
                    : "border-white/[0.08] bg-white/[0.04]"
              }`}
            >
              Shuffle:{" "}
              <strong className="text-white">
                {shuffleMode === "smart"
                  ? "smart ✦ (Flow + Curve)"
                  : shuffleMode === "random"
                    ? "random 🔀 (Fisher-Yates)"
                    : "off"}
              </strong>
            </span>
            <span className="rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1">
              Curve: <strong className="text-white">{trace.energyCurve.presetId}</strong> (
              {trace.energyCurve.phaseLabel})
            </span>
            <span
              data-testid="dev-inspector-curve-loop-mode"
              className="rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1"
            >
              Loop: <strong className="text-white">{trace.energyCurve.loopMode ?? "wave"}</strong>
            </span>
            <span className="rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1">
              Target: <strong className="text-white">{trace.energyCurve.targetEnergy}%</strong>{" "}
              perceived energy
            </span>
            <span className="rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1">
              Depth: <strong className="text-white">{trace.energyCurve.sessionDepth}</strong>
            </span>
          </div>
        </div>

        <ol className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-6">
          {PIPELINE_STEPS.map((step, idx) => {
            const isActive = idx === activeStepIdx;
            const isCompleted = idx < activeStepIdx;
            return (
              <li
                key={step.id}
                data-active={isActive ? "true" : "false"}
                className={`rounded-xl border p-3 transition ${
                  isActive
                    ? "border-violet-400/60 bg-violet-500/15 shadow-sm shadow-violet-500/20"
                    : isCompleted
                      ? "border-emerald-500/25 bg-emerald-500/[0.07]"
                      : "border-white/[0.07] bg-white/[0.02]"
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span
                    className={`text-[10px] font-bold uppercase tracking-wider ${
                      isActive
                        ? "text-violet-300"
                        : isCompleted
                          ? "text-emerald-300"
                          : "text-zinc-500"
                    }`}
                  >
                    Step {idx + 1}
                  </span>
                  {isActive && (
                    <span className="h-2 w-2 rounded-full bg-violet-400" aria-hidden="true" />
                  )}
                </div>
                <div className="mt-1 text-xs font-semibold text-white">{step.label}</div>
                <div className="mt-0.5 text-[11px] text-zinc-400">{step.shortDesc}</div>
              </li>
            );
          })}
        </ol>

        {/* Active Queue Engine Subsystem & Flow Diagnostics */}
        <div
          data-testid="dev-inspector-flow-subsystem"
          className="mt-4 grid grid-cols-1 gap-3 rounded-xl border border-violet-400/20 bg-violet-500/[0.06] p-3.5 sm:grid-cols-2 lg:grid-cols-4"
        >
          <div>
            <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-violet-300">
              <Cpu className="h-3 w-3" /> Queue Engine Subsystem
            </div>
            <div className="mt-1 text-xs font-bold text-white">{flowDiagnostics.engineLabel}</div>
            <div className="mt-0.5 text-[11px] text-zinc-400">
              ID: <span className="font-mono text-zinc-300">{flowDiagnostics.engineMode}</span>
            </div>
          </div>

          <div>
            <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-sky-300">
              <Compass className="h-3 w-3" /> Dual-Anchor Weights
            </div>
            {flowDiagnostics.dualAnchorActive ? (
              <>
                <div className="mt-1 text-xs font-bold text-white" data-testid="dev-inspector-dual-anchor-value">
                  {flowDiagnostics.anchorLabel}
                  {flowDiagnostics.anchorMode === "balanced"
                    ? ` · ${flowDiagnostics.discoveryMode.replace("_", " ")}`
                    : ""}{" "}
                  ({Math.round(flowDiagnostics.seedWeight * 100)}/
                  {Math.round(flowDiagnostics.liveWeight * 100)})
                </div>
                <div className="mt-0.5 truncate text-[11px] text-zinc-400">
                  {flowDiagnostics.originalSeed
                    ? `Seed: ${flowDiagnostics.originalSeed.title}`
                    : "Seed: current track"}
                </div>
              </>
            ) : (
              <>
                <div
                  className="mt-1 text-xs font-semibold text-zinc-400"
                  data-testid="dev-inspector-dual-anchor-value"
                >
                  Inactive (Gamify Flow only)
                </div>
                <div className="mt-0.5 truncate text-[11px] text-zinc-500">
                  Bypassed in {flowDiagnostics.engineLabel}
                </div>
              </>
            )}
          </div>

          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
              Adaptive Artist Cooldowns
            </div>
            {flowDiagnostics.adaptiveCooldowns.length === 0 ? (
              <div className="mt-1 text-[11px] text-zinc-500">No active queue artists</div>
            ) : (
              <div className="mt-1 flex flex-wrap gap-1">
                {flowDiagnostics.adaptiveCooldowns.slice(0, 4).map((item) => (
                  <span
                    key={item.artist}
                    className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${
                      item.relaxed
                        ? "border-emerald-400/35 bg-emerald-500/15 text-emerald-200"
                        : "border-white/[0.1] bg-white/[0.05] text-zinc-300"
                    }`}
                  >
                    {item.artist}: {item.cooldown}t
                  </span>
                ))}
              </div>
            )}
          </div>

          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-amber-300">
              Staircase BPM Step Delta
            </div>
            <div className="mt-1 font-mono text-xs font-bold text-white">
              {flowDiagnostics.avgBpmDelta !== null
                ? `Avg Δ${flowDiagnostics.avgBpmDelta} BPM · Max Δ${flowDiagnostics.maxBpmDelta} BPM`
                : "No BPM metadata"}
            </div>
            <div className="mt-0.5 text-[11px] text-zinc-400">
              Smooth &le;12 BPM · Whiplash &gt;25 BPM
            </div>
            <div className="mt-1.5 flex items-center gap-1.5" data-testid="dev-inspector-context-window">
              <span
                className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${
                  flowDiagnostics.contextWindow.isOutlier
                    ? "border-amber-400/40 bg-amber-500/15 text-amber-200"
                    : "border-emerald-400/30 bg-emerald-500/10 text-emerald-200"
                }`}
                title={
                  flowDiagnostics.contextWindow.reason ??
                  `Fit ${flowDiagnostics.contextWindow.currentFit} / Cohesion ${flowDiagnostics.contextWindow.neighborCohesion}`
                }
              >
                {flowDiagnostics.contextWindow.isOutlier
                  ? "Context ±2: Outlier Dampened"
                  : `Context ±2: Cohesive (${flowDiagnostics.contextWindow.lookbackCount}← · →${flowDiagnostics.contextWindow.lookaheadCount})`}
              </span>
            </div>
          </div>
        </div>

        {/* Persistent Skip Memory & Gradual Redemption */}
        <div
          data-testid="dev-inspector-skip-memory"
          className="mt-4 rounded-xl border border-white/[0.07] bg-black/20 p-3.5"
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-zinc-200">
              Persistent Skip Memory (30-Day Decay) &amp; Redemptions
            </span>
            <button
              type="button"
              onClick={() => {
                resetSkipMemoryState();
                notify("Cleared persistent skip memory", { tone: "default" });
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] font-medium text-zinc-300 transition hover:bg-white/10 hover:text-white"
            >
              <RotateCcw className="h-3 w-3" />
              Clear Memory
            </button>
          </div>

          {skipMemoryDiag.penalizedArtists.length === 0 &&
          skipMemoryDiag.penalizedTracks.length === 0 &&
          skipMemoryDiag.recentRedemptions.length === 0 ? (
            <p className="text-xs text-zinc-500">
              No persistent skip penalties recorded yet. Repeat skips escalate penalties across
              sessions; listening &ge;80% halves them and manual plays forgive them immediately.
            </p>
          ) : (
            <div className="space-y-2.5 text-[11px]">
              {skipMemoryDiag.penalizedArtists.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-zinc-400">Penalized Artists:</span>
                  {skipMemoryDiag.penalizedArtists.map((a) => (
                    <span
                      key={a.key}
                      className="rounded-md border border-rose-400/35 bg-rose-500/15 px-2 py-0.5 font-medium text-rose-200"
                    >
                      {a.label} · {a.strikes}x ({a.penalty} pts)
                    </span>
                  ))}
                </div>
              )}
              {skipMemoryDiag.recentRedemptions.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-zinc-400">Redeemed / Forgiven:</span>
                  {skipMemoryDiag.recentRedemptions.slice(0, 6).map((r, i) => (
                    <span
                      key={`${r.kind}-${r.label}-${r.at}-${i}`}
                      className="rounded-md border border-emerald-400/35 bg-emerald-500/15 px-2 py-0.5 font-medium text-emerald-200"
                    >
                      {r.label} ({r.previousPenalty} → {r.newPenalty} · {r.reason.replace("_", " ")})
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Active Steering Avoidance Tags */}
        <div className="mt-4 rounded-xl border border-white/[0.07] bg-black/20 p-3.5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-zinc-200">
              Active Metadata Skip-Steering Avoidance
            </span>
            <span className="text-zinc-400">
              Early Skips: <strong className="text-white">{trace.steering.earlySkipCount}</strong>{" "}
              &middot; Completions:{" "}
              <strong className="text-white">{trace.steering.completionCount}</strong>
            </span>
          </div>

          {!hasAnyAvoidance ? (
            <p className="text-xs text-zinc-500">
              No active skip-steering penalties yet. Early skips (&ge;2s, &lt;20% &amp; &lt;30s)
              populate artist, genre, mood, era, language, BPM cluster, and Camelot key avoidance
              tags here.
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {avoidanceGroups
                .filter((g) => g.items.length > 0)
                .map((group) => (
                  <div key={group.label} className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-medium text-zinc-400">{group.label}:</span>
                    {group.items.map((item) => (
                      <span
                        key={`${group.label}-${item}`}
                        className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${group.chipClass}`}
                      >
                        {item}
                      </span>
                    ))}
                  </div>
                ))}
            </div>
          )}
        </div>
      </section>

      {/* Per-Track Score Breakdown Table */}
      <section
        data-testid="dev-inspector-score-table"
        className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-5 backdrop-blur-xl"
      >
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-violet-400" />
            <h2 className="text-sm font-semibold text-white">
              Per-Track Score Breakdown (Next {trace.upcomingScores.length} Upcoming)
            </h2>
          </div>
          <div className="flex items-center gap-2 text-[11px] text-zinc-400">
            <span className="inline-flex items-center gap-1 rounded-md border border-amber-400/30 bg-amber-500/15 px-2 py-0.5 font-medium text-amber-300">
              <Lock className="h-3 w-3" /> Frozen (Next 3)
            </span>
            <span className="inline-flex items-center gap-1 rounded-md border border-violet-400/30 bg-violet-500/15 px-2 py-0.5 font-medium text-violet-300">
              <Sparkles className="h-3 w-3" /> Steerable (#4+)
            </span>
          </div>
        </div>

        {trace.upcomingScores.length === 0 ? (
          <div className="rounded-xl border border-white/[0.06] bg-black/20 px-4 py-8 text-center text-xs text-zinc-400">
            No upcoming tracks in the queue. Start playback or enable Autoplay to inspect live
            per-track scoring.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[740px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-white/[0.08] text-[11px] uppercase tracking-wider text-zinc-400">
                  <th className="py-2 pr-3">#</th>
                  <th className="py-2 pr-3">Zone</th>
                  <th className="py-2 pr-3">Track</th>
                  <th className="py-2 pr-3">BPM / Key</th>
                  <th className="py-2 pr-3 text-right">Flow</th>
                  <th className="py-2 pr-3 text-right">MuseAI</th>
                  <th className="py-2 pr-3 text-right">Curve</th>
                  <th className="py-2 pr-3 text-right">Steering</th>
                  <th className="py-2 text-right">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05]">
                {trace.upcomingScores.map((row, offset) => (
                  <tr key={`${row.trackId}-${row.index}`} className="hover:bg-white/[0.02]">
                    <td className="py-2.5 pr-3 font-mono text-zinc-400">+{offset + 1}</td>
                    <td className="py-2.5 pr-3">
                      {row.frozen ? (
                        <span className="inline-flex items-center gap-1 rounded-md border border-amber-400/30 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                          Frozen (Next 3)
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-md border border-violet-400/30 bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold text-violet-300">
                          Steerable (#{offset + 1})
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 pr-3">
                      <div className="font-medium text-white">{row.title}</div>
                      <div className="text-[11px] text-zinc-400">
                        {row.artist}
                        {row.genres.length > 0 ? ` · ${row.genres.slice(0, 2).join(", ")}` : ""}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-[11px] text-zinc-300">
                      {row.bpm ? `${Math.round(row.bpm)} BPM` : "—"} · {row.key}
                    </td>
                    <td className={`py-2.5 pr-3 text-right font-mono ${pointsToneClass(row.flow)}`}>
                      {formatSignedPoints(row.flow)}
                    </td>
                    <td
                      className={`py-2.5 pr-3 text-right font-mono ${pointsToneClass(row.sonic)}`}
                    >
                      {formatSignedPoints(row.sonic)}
                    </td>
                    <td
                      className={`py-2.5 pr-3 text-right font-mono ${pointsToneClass(row.curvePts)}`}
                    >
                      {formatSignedPoints(row.curvePts)}
                    </td>
                    <td
                      className={`py-2.5 pr-3 text-right font-mono font-semibold ${pointsToneClass(row.steeringPts)}`}
                    >
                      {formatSignedPoints(row.steeringPts)}
                    </td>
                    <td className="py-2.5 text-right font-mono font-bold text-white">
                      {row.total}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Rejected & Filtered Candidates Panel */}
      <section
        data-testid="dev-inspector-rejected-panel"
        className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-5 backdrop-blur-xl"
      >
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Filter className="h-4 w-4 text-rose-400" />
            <h2 className="text-sm font-semibold text-white">
              Rejected &amp; Filtered Candidates ({filteredRejections.length} / {rejectionLog.length})
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter rejected candidates">
            {REJECTION_FILTER_PILLS.map((pill) => {
              const active = rejectionFilter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  data-testid={`rejected-filter-${pill.id}`}
                  aria-pressed={active}
                  onClick={() => setRejectionFilter(pill.id)}
                  className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                    active
                      ? "border-violet-400/60 bg-violet-500/20 text-white"
                      : "border-white/[0.08] bg-white/[0.03] text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-200"
                  }`}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>
        </div>

        {filteredRejections.length === 0 ? (
          <div className="rounded-xl border border-white/[0.06] bg-black/20 px-4 py-6 text-center text-xs text-zinc-400">
            {rejectionLog.length === 0
              ? "No rejected candidates recorded yet. Trigger an Auto-Queue refill or Flow batch to inspect filtered tracks."
              : "No rejected candidates match the selected filter."}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-white/[0.08] text-[11px] uppercase tracking-wider text-zinc-400">
                  <th className="py-2 pr-3">Candidate</th>
                  <th className="py-2 pr-3">BPM / Key</th>
                  <th className="py-2 pr-3 text-right">Score</th>
                  <th className="py-2 pr-3">Reason</th>
                  <th className="py-2">Detail</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05]">
                {filteredRejections.map((item) => (
                  <tr key={`${item.trackId}-${item.reasonCode}`} className="hover:bg-white/[0.02]">
                    <td className="py-2 pr-3">
                      <div className="font-medium text-white">{item.title}</div>
                      <div className="text-[11px] text-zinc-400">{item.artist}</div>
                    </td>
                    <td className="py-2 pr-3 font-mono text-[11px] text-zinc-300">
                      {item.bpm ? `${Math.round(item.bpm)} BPM` : "—"} · {item.key}
                    </td>
                    <td className={`py-2 pr-3 text-right font-mono ${pointsToneClass(item.score)}`}>
                      {item.score}
                    </td>
                    <td className="py-2 pr-3">
                      <span
                        className={`inline-flex rounded-md border px-2 py-0.5 font-mono text-[10px] font-semibold ${rejectionBadgeClass(item.reasonCode)}`}
                      >
                        {item.reasonCode}
                      </span>
                    </td>
                    <td className="py-2 text-[11px] text-zinc-300">{item.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Recap Time Machine ("Lie Date") for testing Q1/Q2/Q3 & Yearly Wrapped Home Banners */}
      <section
        data-testid="dev-inspector-recap-lie-date"
        className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-5 backdrop-blur-xl"
      >
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Calendar className="h-4 w-4 text-fuchsia-400" />
            <h2 className="text-sm font-semibold text-white">Recap Time Machine (Lie Date)</h2>
          </div>
          <span
            className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
              simulatedRecapWindow
                ? "border-fuchsia-400/40 bg-fuchsia-500/15 text-fuchsia-200"
                : "border-white/10 bg-white/[0.04] text-zinc-400"
            }`}
          >
            {simulatedRecapWindow ? `Active: ${simulatedRecapWindow.badge}` : "No active recap window"}
          </span>
        </div>

        <p className="mb-3 text-xs text-zinc-400">
          Spoof the app date to preview seasonal &amp; yearly Gamify Lookback banners (Apr 1–7 Q1, Jul 1–7 Q2,
          Oct 1–7 Q3, Dec 1–14 Yearly Lookback) without changing your system clock.
        </p>

        <div className="flex flex-wrap items-center gap-2">
          {[
            { label: "Live Date", iso: "" },
            { label: "Q1 Lookback (Apr 2)", iso: `${new Date().getFullYear()}-04-02` },
            { label: "Q2 Lookback (Jul 2)", iso: `${new Date().getFullYear()}-07-02` },
            { label: "Q3 Lookback (Oct 2)", iso: `${new Date().getFullYear()}-10-02` },
            { label: "Yearly Lookback (Dec 10)", iso: `${new Date().getFullYear()}-12-10` },
          ].map((preset) => {
            const active = recapLieDate === preset.iso;
            return (
              <button
                key={preset.label}
                type="button"
                onClick={() => {
                  setRecapDebugDateOverride(preset.iso || null);
                  if (preset.iso) clearDismissedRecapBanners();
                  notify(
                    preset.iso
                      ? `Recap Lie Date set to ${preset.iso}`
                      : "Recap Lie Date reset to live system clock",
                    { tone: "success" }
                  );
                }}
                className={`rounded-xl border px-3 py-1.5 text-xs font-semibold transition ${
                  active
                    ? "border-fuchsia-400/50 bg-fuchsia-500/20 text-white"
                    : "border-white/[0.08] bg-white/[0.04] text-zinc-300 hover:bg-white/[0.09] hover:text-white"
                }`}
              >
                {preset.label}
              </button>
            );
          })}

          <input
            type="date"
            aria-label="Custom Recap Lie Date"
            value={recapLieDate}
            onChange={(e) => {
              const v = e.target.value;
              setRecapDebugDateOverride(v || null);
              if (v) clearDismissedRecapBanners();
            }}
            className="h-8 rounded-xl border border-white/[0.1] bg-black/30 px-2.5 text-xs text-white outline-none focus:border-fuchsia-400/60"
          />

          <button
            type="button"
            onClick={() => {
              clearDismissedRecapBanners();
              notify("Cleared dismissed Lookback banners", { tone: "default" });
            }}
            className="rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.09] hover:text-white"
          >
            Reset Dismissed
          </button>

          <button
            type="button"
            onClick={() => {
              clearLookbackMixArchiveForTest();
              setRecapDebugDateOverride(recapLieDate || null);
              notify("Cleared frozen Lookback Mix archive for re-testing", { tone: "default" });
            }}
            className="rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.09] hover:text-white"
          >
            Reset Frozen Mixes
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("home")}
            className="ml-auto rounded-xl bg-violet-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-violet-500"
          >
            Preview on Home →
          </button>
        </div>
      </section>

      {/* Bottom 2-Column Grid: Runtime Telemetry + Dev Pages Quick-Links */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Live Runtime Telemetry */}
        <section
          data-testid="dev-inspector-telemetry"
          className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-5 backdrop-blur-xl"
        >
          <div className="mb-3 flex items-center gap-2">
            <Activity className="h-4 w-4 text-violet-400" />
            <h2 className="text-sm font-semibold text-white">Live Runtime Telemetry</h2>
          </div>

          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="rounded-xl border border-white/[0.07] bg-black/20 p-3">
              <dt className="text-[11px] uppercase tracking-wider text-zinc-400">Audio Path</dt>
              <dd className="mt-1 font-mono text-xs font-semibold text-white">
                {dspSnapshot.activePath}
              </dd>
              <div className="mt-0.5 text-[11px] text-zinc-400">
                {dspSnapshot.sampleRateHz ? `${dspSnapshot.sampleRateHz} Hz` : "No AudioContext"} ·{" "}
                {dspSnapshot.fallbackReason}
              </div>
            </div>

            <div className="rounded-xl border border-white/[0.07] bg-black/20 p-3">
              <dt className="text-[11px] uppercase tracking-wider text-zinc-400">
                Transition / FlowMix
              </dt>
              <dd className="mt-1 font-mono text-xs font-semibold text-white">
                {isTransitioning || dspSnapshot.isTransitioning ? "isTransitioning: true" : "isTransitioning: false"}
              </dd>
              <div className="mt-0.5 text-[11px] text-zinc-400">
                Mode: {transitionMode} · Deck {dspSnapshot.activeDeck}
              </div>
            </div>

            {/* Live MIR Perceived Energy (BPM-decoupled) */}
            {(() => {
              const energyPct = currentTrack ? estimatePerceivedEnergy(currentTrack) : null;
              const measured = currentTrack ? getMeasuredAcousticEnergy(currentTrack.id) : null;
              const lufs =
                typeof currentTrack?.replayGainTrackDb === "number" &&
                Number.isFinite(currentTrack.replayGainTrackDb)
                  ? (-18 - currentTrack.replayGainTrackDb).toFixed(1)
                  : null;
              const crest =
                lufs !== null &&
                typeof currentTrack?.replayGainTrackPeak === "number" &&
                currentTrack.replayGainTrackPeak > 0.01
                  ? (20 * Math.log10(currentTrack.replayGainTrackPeak) - Number(lufs)).toFixed(1)
                  : null;
              return (
                <div
                  data-testid="dev-inspector-mir-energy"
                  className="rounded-xl border border-white/[0.07] bg-black/20 p-3 sm:col-span-2"
                >
                  <dt className="flex items-center justify-between text-[11px] uppercase tracking-wider text-zinc-400">
                    <span>MIR Perceived Energy (BPM-Decoupled)</span>
                    <span className="font-mono text-[10px] text-violet-300">
                      {measured ? `FFT Measured (${measured.samples} frames)` : "Metadata + ReplayGain"}
                    </span>
                  </dt>
                  <dd className="mt-1 font-mono text-xs font-semibold text-white">
                    {energyPct !== null ? `${energyPct}% perceived energy` : "No active track"}
                    {lufs ? ` · ${lufs} LUFS` : ""}
                    {crest ? ` · ${crest} dB crest` : ""}
                  </dd>
                  <div className="mt-0.5 text-[11px] text-zinc-400">
                    {measured
                      ? `Loudness ${Math.round(measured.loudness * 100)}% · Centroid ${Math.round(measured.centroid * 100)}% · Flux ${Math.round(measured.flux * 100)}%`
                      : "Play track >5s to sample live FFT Loudness, Spectral Centroid & Spectral Flux"}
                  </div>
                </div>
              );
            })()}

            <div className="rounded-xl border border-white/[0.07] bg-black/20 p-3 sm:col-span-2">
              <dt className="flex items-center gap-1 text-[11px] uppercase tracking-wider text-zinc-400">
                <History className="h-3 w-3" /> Play History &amp; WS
              </dt>
              <dd className="mt-1 font-mono text-xs font-semibold text-white">
                {playHistoryCount} recorded plays
              </dd>
              <div className="mt-0.5 text-[11px] text-zinc-400">
                Realtime WS: {wsStatus} · Clock Offset: {clockOffsetMs} ms · Frozen IDs:{" "}
                {trace.frozenTrackIds.length}
              </div>
            </div>
          </dl>
        </section>

        {/* Dev Pages Quick-Links */}
        <section
          data-testid="dev-inspector-doc-links"
          className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-5 backdrop-blur-xl"
        >
          <div className="mb-3 flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-violet-400" />
            <h2 className="text-sm font-semibold text-white">Dev Pages Quick-Links</h2>
          </div>

          <div className="mb-3">
            <label
              htmlFor="dev-docs-base-url"
              className="mb-1 block text-[11px] font-medium text-zinc-400"
            >
              Dev Docs Base URL (saved in localStorage; leave blank for relative paths)
            </label>
            <input
              id="dev-docs-base-url"
              type="url"
              value={devDocsBaseUrl}
              onChange={(e) => handleBaseUrlChange(e.target.value)}
              placeholder="https://docs.gamify.local"
              className="w-full rounded-xl border border-white/[0.1] bg-black/30 px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:border-violet-400/60 focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <a
              href={devManualUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex flex-col justify-between rounded-xl border border-white/[0.08] bg-white/[0.03] p-3 transition hover:border-violet-400/40 hover:bg-violet-500/10"
            >
              <div className="flex items-center justify-between text-violet-300">
                <Terminal className="h-4 w-4" />
                <ExternalLink className="h-3.5 w-3.5" />
              </div>
              <div className="mt-2">
                <div className="text-xs font-semibold text-white">dev.html</div>
                <div className="text-[11px] text-zinc-400">
                  Developer Manual &amp; Auto-Queue Visualizer
                </div>
              </div>
            </a>

            <a
              href={roadmapUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex flex-col justify-between rounded-xl border border-white/[0.08] bg-white/[0.03] p-3 transition hover:border-violet-400/40 hover:bg-violet-500/10"
            >
              <div className="flex items-center justify-between text-emerald-300">
                <GitBranch className="h-4 w-4" />
                <ExternalLink className="h-3.5 w-3.5" />
              </div>
              <div className="mt-2">
                <div className="text-xs font-semibold text-white">roadmap.html</div>
                <div className="text-[11px] text-zinc-400">
                  Release Roadmap &amp; Milestone Tracker
                </div>
              </div>
            </a>

            <a
              href={wikiUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex flex-col justify-between rounded-xl border border-white/[0.08] bg-white/[0.03] p-3 transition hover:border-violet-400/40 hover:bg-violet-500/10"
            >
              <div className="flex items-center justify-between text-sky-300">
                <BookOpen className="h-4 w-4" />
                <ExternalLink className="h-3.5 w-3.5" />
              </div>
              <div className="mt-2">
                <div className="text-xs font-semibold text-white">wiki.html</div>
                <div className="text-[11px] text-zinc-400">
                  Architecture &amp; Plugin Wiki
                </div>
              </div>
            </a>
          </div>
        </section>
      </div>
    </div>
  );
}
