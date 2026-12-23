import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Activity, Headphones, Mic2, Moon, Search, Sliders, Sparkles, Upload, X } from "lucide-react";
import {
  AUTOEQ_CATALOG_COUNT,
  searchAutoEqCatalog,
} from "../data/autoeqCatalog";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import {
  audioEngine,
  EQ_FREQUENCIES,
  EQ_PRESETS,
  type DspTelemetrySnapshot,
} from "../lib/audioEngine";
import {
  BUILTIN_AUTOEQ_PROFILES,
  DEFAULT_PARAMETRIC_BANDS,
  parseAutoEqText,
  type ParametricBand,
  type ParametricFilterType,
} from "../lib/parametricEq";
import {
  buildOutputDspProfileFromEq,
  getOutputDspProfilesVersion,
  loadOutputDspProfiles,
  removeOutputDspProfile,
  resolveActiveOutputDescriptor,
  saveOutputDspProfile,
  setActiveBoundOutputKey,
  subscribeOutputDspProfiles,
} from "../store/slices/audioSlice";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { ReplayGainMode, VocalPreset } from "../types/music";
import { InfiniteSleepSlider } from "./InfiniteSleepSlider";
import { ParametricEqGraph } from "./ParametricEqGraph";

const FREQ_LABELS = ["32", "64", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"];

const VOCAL_PRESET_OPTIONS: { id: VocalPreset; label: string }[] = [
  { id: "original", label: "Original" },
  { id: "lead_reduced", label: "Lead Reduced" },
  { id: "instrumental", label: "Instrumental" },
];

export function EqualizerModal() {
  const open = useEmifyStore((s) => s.eqModalOpen);
  const setOpen = useEmifyStore((s) => s.setEqModalOpen);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const eq = useEmifyStore((s) => s.eqSettings);
  const updateEq = useEmifyStore((s) => s.updateEqSettings);
  const selectPreset = useEmifyStore((s) => s.selectEqPreset);
  const sleepTimerEndsAt = useEmifyStore((s) => s.sleepTimerEndsAt);
  const sleepTimerMinutes = useEmifyStore((s) => s.sleepTimerMinutes);
  const sleepAfterTrack = useEmifyStore((s) => s.sleepAfterTrack);
  const setSleepTimer = useEmifyStore((s) => s.setSleepTimer);

  const autoMixDurationSec = useEmifyStore((s) => s.autoMixDurationSec);
  const setAutoMixDurationSec = useEmifyStore((s) => s.setAutoMixDurationSec);
  const karaokeEnabled = useEmifyStore((s) => s.karaokeEnabled);
  const vocalAttenuation = useEmifyStore((s) => s.vocalAttenuation);
  const vocalPreset = useEmifyStore((s) => s.vocalPreset);
  const setKaraokeEnabled = useEmifyStore((s) => s.setKaraokeEnabled);
  const setVocalAttenuation = useEmifyStore((s) => s.setVocalAttenuation);
  const setVocalPreset = useEmifyStore((s) => s.setVocalPreset);
  const audioOutputDeviceId = useEmifyStore((s) => s.audioOutputDeviceId);
  const activeCastTargetId = useEmifyStore((s) => s.activeCastTargetId);
  const castTargets = useEmifyStore((s) => s.castTargets);

  const [dspSnapshot, setDspSnapshot] = useState<DspTelemetrySnapshot>(() =>
    audioEngine.getDspSnapshot()
  );
  const [draftSpeed, setDraftSpeed] = useState<number | null>(null);
  const [autoEqPasteOpen, setAutoEqPasteOpen] = useState(false);
  const [autoEqText, setAutoEqText] = useState("");
  const [autoEqSearchQuery, setAutoEqSearchQuery] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  const outputProfilesVersion = useSyncExternalStore(
    subscribeOutputDspProfiles,
    getOutputDspProfilesVersion,
    getOutputDspProfilesVersion
  );
  const outputDspProfiles =
    !IS_GAMIFY_LITE && outputProfilesVersion >= 0 ? loadOutputDspProfiles() : {};
  const activeCastTarget = castTargets.find((t) => t.targetId === activeCastTargetId);
  const activeOutput = resolveActiveOutputDescriptor({
    sinkId: audioOutputDeviceId || "default",
    nativeOutputDeviceName: dspSnapshot.nativeOutputDeviceName,
    activeCastTargetId,
    activeCastTargetName: activeCastTarget?.name ?? null,
  });
  const boundOutputProfile = outputDspProfiles[activeOutput.key] ?? null;

  const autoEqSearchResults = useMemo(() => {
    if (IS_GAMIFY_LITE || !autoEqSearchQuery.trim()) return [];
    return searchAutoEqCatalog(autoEqSearchQuery, 12);
  }, [autoEqSearchQuery]);
  const displayedSpeed = draftSpeed ?? eq.playbackSpeed;
  const eqMode: "graphic" | "parametric" = eq.mode === "parametric" ? "parametric" : "graphic";
  const parametricBands: ParametricBand[] =
    Array.isArray(eq.parametricBands) && eq.parametricBands.length > 0
      ? eq.parametricBands
      : DEFAULT_PARAMETRIC_BANDS;
  const crossfeedPct = Math.round(Math.max(0, Math.min(1, Number(eq.crossfeed) || 0)) * 100);
  const balanceVal = Math.max(-1, Math.min(1, Number(eq.stereoBalance) || 0));
  const monoDownmix = Boolean(eq.monoDownmix);

  const commitSpeed = (nextSpeed?: number) => {
    const target = nextSpeed ?? draftSpeed;
    setDraftSpeed(null);
    if (typeof target === "number" && Math.abs(target - eq.playbackSpeed) > 1e-4) {
      updateEq({ playbackSpeed: target });
    }
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, setOpen]);

  useEffect(() => {
    if (!open) return;
    audioEngine.setKaraokeSettings({
      enabled: karaokeEnabled,
      attenuation: vocalAttenuation,
      preset: vocalPreset,
    });
  }, [open, karaokeEnabled, vocalAttenuation, vocalPreset]);

  useEffect(() => {
    if (!open) return;
    audioEngine.setAutoMixDurationSec(autoMixDurationSec);
  }, [open, autoMixDurationSec]);

  useEffect(() => {
    if (!open) return;
    setDspSnapshot(audioEngine.getDspSnapshot());
    return audioEngine.subscribeDsp(setDspSnapshot);
  }, [open]);

  // Keep bound per-output profile synchronized ONLY when EQ actually changes while bound on the same output
  // (never clobber a newly-detected output's saved profile simply because the modal opened).
  const lastSyncedStateRef = useRef<{ outputKey: string; eqRef: typeof eq } | null>(null);
  useEffect(() => {
    if (!open) {
      lastSyncedStateRef.current = null;
      return;
    }
    const prev = lastSyncedStateRef.current;
    lastSyncedStateRef.current = { outputKey: activeOutput.key, eqRef: eq };
    if (IS_GAMIFY_LITE || !boundOutputProfile) return;
    if (!prev || prev.outputKey !== activeOutput.key || prev.eqRef === eq) {
      return;
    }
    setActiveBoundOutputKey(activeOutput.key);
    saveOutputDspProfile(
      activeOutput.key,
      buildOutputDspProfileFromEq(activeOutput.key, activeOutput.label, eq)
    );
  }, [open, activeOutput.key, activeOutput.label, boundOutputProfile, eq]);

  if (!open) return null;

  const setBand = (idx: number, val: number) => {
    const bands = [...eq.bands];
    bands[idx] = val;
    updateEq({ enabled: true, mode: "graphic", preset: "Custom", bands });
  };

  const updateParametricBand = (idx: number, patch: Partial<ParametricBand>) => {
    const next = parametricBands.map((b, i) => (i === idx ? { ...b, ...patch } : b));
    updateEq({
      enabled: true,
      mode: "parametric",
      preset: "Parametric",
      parametricBands: next as typeof eq.parametricBands,
    });
  };

  const applyAutoEqProfile = (name: string, preampDb: number, bands: ParametricBand[]) => {
    updateEq({
      enabled: true,
      mode: "parametric",
      preset: name,
      preampDb,
      parametricBands: bands as typeof eq.parametricBands,
    });
    notify(`Applied AutoEQ profile: ${name} (${bands.length} bands)`, { tone: "success" });
  };

  const handleImportAutoEqText = (raw: string, fallbackName = "AutoEQ Import") => {
    const parsed = parseAutoEqText(raw, fallbackName);
    if (!parsed) {
      notify("Could not parse AutoEQ / Squiglink filters. Expected EqualizerAPO Filter lines.", {
        tone: "warning",
      });
      return;
    }
    applyAutoEqProfile(parsed.name, parsed.preampDb, parsed.bands);
    setAutoEqPasteOpen(false);
    setAutoEqText("");
  };

  const handleAutoMixDurationChange = (val: number) => {
    setAutoMixDurationSec(val);
    audioEngine.setAutoMixDurationSec(val);
  };

  const handleVocalSliderChange = (pct: number) => {
    const normalized = Math.max(0, Math.min(1, pct / 100));
    setVocalAttenuation(normalized);
    setKaraokeEnabled(normalized > 0.05);
  };

  const attenuationPct = Number.isFinite(vocalAttenuation)
    ? Math.round(Math.max(0, Math.min(1, vocalAttenuation)) * 100)
    : 0;

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          setOpen(false);
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] backdrop-blur-md sm:p-4"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="equalizer-modal-title"
        className="glass-panel max-h-[90dvh] w-full min-w-0 max-w-2xl overflow-y-auto rounded-2xl p-4 shadow-2xl sm:p-6"
      >
        {/* Header — Close button MUST remain first <button> inside .fixed.inset-0.z-50 */}
        <div className="mb-5 flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-violet-500/20 text-violet-400">
              <Sliders className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 id="equalizer-modal-title" className="truncate text-base font-bold text-white">
                Audio DSP &amp; Equalizer
              </h2>
              <p className="text-xs text-zinc-400">
                10-Band Graphic, Parametric AutoEQ, Spatial DSP &amp; Sleep Timer
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="Close equalizer"
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg p-2 text-zinc-400 transition hover:bg-white/10 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Master Equalizer Toggle + Mode Switcher + Reset Flat */}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/[0.08] bg-white/[0.025] px-3.5 py-2.5">
          <div className="flex items-center gap-3">
            <button
              type="button"
              role="switch"
              aria-checked={eq.enabled}
              aria-label="Enable Equalizer"
              data-testid="eq-master-toggle"
              onClick={() => updateEq({ enabled: !eq.enabled })}
              className={`relative inline-flex h-6 min-h-[44px] w-11 min-w-[44px] shrink-0 items-center justify-center rounded-full outline-none transition focus-visible:ring-2 focus-visible:ring-violet-400/50 xl:min-h-[32px] xl:min-w-[44px]`}
            >
              <span
                className={`relative inline-flex h-6 w-11 items-center rounded-full border transition ${
                  eq.enabled
                    ? "border-violet-400/50 bg-violet-500"
                    : "border-white/15 bg-white/15"
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition ${
                    eq.enabled ? "translate-x-6" : "translate-x-1"
                  }`}
                />
              </span>
            </button>
            <div className="min-w-0">
              <div className="text-xs font-semibold text-zinc-100">Enable Equalizer</div>
              <div className="text-[10px] text-zinc-400">
                Applies to both 10-Band Graphic &amp; Parametric / AutoEQ
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <div className="inline-flex rounded-xl border border-white/[0.08] bg-black/25 p-0.5">
              <button
                type="button"
                onClick={() => updateEq({ mode: "graphic" })}
                className={`min-h-[44px] min-w-[44px] rounded-lg px-3 py-1 text-[11px] font-semibold transition xl:min-h-[32px] ${
                  eqMode === "graphic"
                    ? "bg-violet-500/25 text-violet-100 ring-1 ring-violet-400/40"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                10-Band Graphic
              </button>
              <button
                type="button"
                onClick={() =>
                  updateEq({
                    mode: "parametric",
                    parametricBands: parametricBands as typeof eq.parametricBands,
                  })
                }
                className={`min-h-[44px] min-w-[44px] rounded-lg px-3 py-1 text-[11px] font-semibold transition xl:min-h-[32px] ${
                  eqMode === "parametric"
                    ? "bg-violet-500/25 text-violet-100 ring-1 ring-violet-400/40"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Parametric / AutoEQ
              </button>
            </div>
            <button
              type="button"
              data-testid="eq-reset-flat"
              title="Reset all bands and preamp to 0.0 dB"
              onClick={() => {
                if (eqMode === "graphic") {
                  updateEq({
                    preampDb: 0,
                    bands: EQ_FREQUENCIES.map(() => 0),
                    preset: "Flat",
                  });
                } else {
                  updateEq({
                    preampDb: 0,
                    preset: "Flat",
                    parametricBands: DEFAULT_PARAMETRIC_BANDS.map((b) => ({ ...b })) as typeof eq.parametricBands,
                  });
                }
              }}
              className="min-h-[44px] min-w-[44px] rounded-xl border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-zinc-300 transition hover:border-violet-400/35 hover:bg-white/[0.08] hover:text-white xl:min-h-[32px]"
            >
              Reset Flat
            </button>
          </div>
        </div>

        {/* Per-Output Auto-Switching DSP Profile Binding Bar (!IS_GAMIFY_LITE) */}
        {!IS_GAMIFY_LITE && (
          <div
            data-testid="eq-output-binding-bar"
            className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-white/[0.08] bg-white/[0.02] px-3.5 py-2 text-xs"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-full border border-violet-400/30 bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-violet-200">
                <Headphones className="h-3 w-3" />
                {activeOutput.kind === "dac"
                  ? "DAC"
                  : activeOutput.kind === "cast"
                    ? "Cast"
                    : "Output"}
              </span>
              <span className="truncate font-medium text-zinc-200" title={activeOutput.label}>
                {activeOutput.label}
              </span>
              {boundOutputProfile && (
                <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                  Auto-Switch Bound
                </span>
              )}
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(boundOutputProfile)}
              data-testid="eq-bind-output-toggle"
              onClick={() => {
                if (boundOutputProfile) {
                  removeOutputDspProfile(activeOutput.key);
                  notify(`Unbound DSP preset from ${activeOutput.label}`, { tone: "default" });
                } else {
                  const prof = buildOutputDspProfileFromEq(
                    activeOutput.key,
                    activeOutput.label,
                    eq
                  );
                  saveOutputDspProfile(activeOutput.key, prof);
                  setActiveBoundOutputKey(activeOutput.key);
                  notify(`Bound "${prof.preset}" to ${activeOutput.label}`, { tone: "success" });
                }
              }}
              className={`rounded-xl px-2.5 py-1 text-[11px] font-semibold transition ${
                boundOutputProfile
                  ? "bg-violet-500/25 text-violet-100 ring-1 ring-violet-400/40 hover:bg-violet-500/35"
                  : "border border-white/[0.08] bg-white/[0.05] text-zinc-300 hover:bg-white/[0.1] hover:text-white"
              }`}
            >
              {boundOutputProfile ? "Bound to Output ✓" : "Bind Preset to Current Output"}
            </button>
          </div>
        )}

        {eqMode === "graphic" ? (
          <>
            <div className="mb-3 flex flex-wrap gap-1.5">
              {Object.keys(EQ_PRESETS).map((name) => (
                <button
                  key={name}
                  type="button"
                  onClick={() => {
                    updateEq({ mode: "graphic" });
                    selectPreset(name);
                  }}
                  className={`min-h-[44px] min-w-[44px] rounded-lg px-3 py-1.5 text-[11px] font-medium transition xl:min-h-[34px] ${
                    eq.preset === name && eq.enabled
                      ? "bg-violet-500/25 text-violet-200 ring-1 ring-violet-500/40"
                      : "bg-white/[0.05] text-zinc-400 hover:bg-white/[0.1] hover:text-zinc-200"
                  }`}
                >
                  {name}
                </button>
              ))}
            </div>

            {/* 10-Band Vertical Sliders + Preamp */}
            <div className="glass-card mb-4 rounded-2xl border border-white/[0.08] bg-white/[0.025] p-4">
              <div className="mb-2 flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-300">
                  Preamp Gain{" "}
                  <span className="text-[10px] font-normal text-zinc-500">
                    (double-click sliders to reset)
                  </span>
                </span>
                <span className="font-mono text-violet-300">
                  {eq.preampDb > 0 ? `+${eq.preampDb.toFixed(1)}` : eq.preampDb.toFixed(1)} dB
                </span>
              </div>
              <input
                type="range"
                aria-label="Preamp Gain"
                title="Double-click to reset to 0.0 dB"
                min={-12}
                max={12}
                step={0.5}
                value={eq.preampDb}
                onChange={(e) => updateEq({ enabled: true, preampDb: Number(e.target.value) })}
                onDoubleClick={() => updateEq({ preampDb: 0 })}
                className="mb-5 h-1.5 w-full cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400"
              />

              <div className="grid grid-cols-5 gap-x-2 gap-y-4 sm:grid-cols-10 sm:gap-1.5">
                {EQ_FREQUENCIES.map((freq, idx) => (
                  <div key={freq} className="flex flex-col items-center gap-1.5">
                    <span className="font-mono text-[10px] tabular-nums text-zinc-400">
                      {(eq.bands[idx] ?? 0) > 0 ? `+${eq.bands[idx]}` : eq.bands[idx] ?? 0}
                    </span>
                    <input
                      type="range"
                      aria-label={`${FREQ_LABELS[idx]} Hz band`}
                      title={`Double-click to reset ${FREQ_LABELS[idx]} Hz to 0 dB`}
                      min={-12}
                      max={12}
                      step={0.5}
                      value={eq.bands[idx] ?? 0}
                      onChange={(e) => setBand(idx, Number(e.target.value))}
                      onDoubleClick={() => setBand(idx, 0)}
                      className="h-24 w-1.5 cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400 [writing-mode:vertical-lr] [direction:rtl]"
                    />
                    <span className="text-[10px] font-medium text-zinc-500">{FREQ_LABELS[idx]}</span>
                  </div>
                ))}
              </div>
            </div>
          </>
        ) : (
          <div className="glass-card mb-4 space-y-3 rounded-2xl border border-white/[0.08] bg-white/[0.025] p-4">
            {/* Compact 1-Bar AutoEQ Headphone Profile Dropdown + Import / Paste */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex min-w-[200px] flex-1 items-center gap-2 rounded-xl border border-white/[0.08] bg-black/30 px-2.5 py-1">
                <Headphones className="h-3.5 w-3.5 shrink-0 text-violet-300" />
                <select
                  aria-label="AutoEQ Headphone Profile"
                  data-testid="autoeq-profile-select"
                  value={
                    BUILTIN_AUTOEQ_PROFILES.some((p) => p.name === eq.preset) ? eq.preset : ""
                  }
                  onChange={(e) => {
                    const prof = BUILTIN_AUTOEQ_PROFILES.find((p) => p.name === e.target.value);
                    if (prof) {
                      applyAutoEqProfile(prof.name, prof.preampDb, prof.bands);
                    }
                  }}
                  className="min-h-[30px] w-full bg-transparent text-xs font-medium text-zinc-100 outline-none"
                >
                  <option value="" className="bg-[#151621] text-zinc-400">
                    AutoEQ / Headphone Profile…
                  </option>
                  {BUILTIN_AUTOEQ_PROFILES.map((prof) => (
                    <option key={prof.name} value={prof.name} className="bg-[#151621] text-zinc-100">
                      {prof.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".txt,.cfg,text/plain"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    void file.text().then((txt) => {
                      handleImportAutoEqText(txt, file.name.replace(/\.[^.]+$/, ""));
                    });
                    e.target.value = "";
                  }}
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center gap-1.5 rounded-xl bg-violet-500/20 px-3 py-1.5 text-[11px] font-semibold text-violet-200 ring-1 ring-violet-500/40 transition hover:bg-violet-500/30 xl:min-h-[32px]"
                >
                  <Upload className="h-3.5 w-3.5" />
                  Import .txt
                </button>
                <button
                  type="button"
                  onClick={() => setAutoEqPasteOpen((v) => !v)}
                  className="min-h-[44px] min-w-[44px] rounded-xl border border-white/[0.08] bg-white/[0.05] px-3 py-1.5 text-[11px] font-medium text-zinc-300 transition hover:bg-white/[0.1] hover:text-white xl:min-h-[32px]"
                >
                  Paste AutoEQ
                </button>
              </div>
            </div>

            {/* Offline Searchable AutoEQ Catalog (~500+ Headphone/IEM Models, !IS_GAMIFY_LITE) */}
            {!IS_GAMIFY_LITE && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-2 rounded-xl border border-white/[0.08] bg-black/30 px-2.5 py-1.5">
                  <Search className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                  <input
                    type="text"
                    value={autoEqSearchQuery}
                    onChange={(e) => setAutoEqSearchQuery(e.target.value)}
                    placeholder={`Search ${AUTOEQ_CATALOG_COUNT}+ offline AutoEQ headphones & IEMs (e.g. HD 650, Blessing 3, XM5)…`}
                    aria-label="Search offline AutoEQ catalog"
                    data-testid="autoeq-catalog-search"
                    className="w-full bg-transparent text-xs text-zinc-100 placeholder:text-zinc-500 outline-none"
                  />
                  {autoEqSearchQuery && (
                    <button
                      type="button"
                      onClick={() => setAutoEqSearchQuery("")}
                      className="rounded px-1.5 py-0.5 text-[10px] text-zinc-400 hover:bg-white/10 hover:text-white"
                    >
                      Clear
                    </button>
                  )}
                </div>
                {autoEqSearchResults.length > 0 && (
                  <div
                    data-testid="autoeq-catalog-results"
                    className="max-h-40 space-y-1 overflow-y-auto rounded-xl border border-white/[0.08] bg-black/45 p-1.5"
                  >
                    {autoEqSearchResults.map((entry) => (
                      <button
                        key={entry.id}
                        type="button"
                        onClick={() => {
                          applyAutoEqProfile(entry.name, entry.preampDb, entry.bands);
                          setAutoEqSearchQuery("");
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-zinc-200 transition hover:bg-violet-500/20 hover:text-white"
                      >
                        <span className="truncate font-medium">{entry.name}</span>
                        <span className="shrink-0 rounded bg-white/[0.07] px-1.5 py-0.5 text-[9.5px] uppercase text-zinc-400">
                          {entry.formFactor}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {autoEqPasteOpen && (
              <div className="space-y-2 rounded-xl border border-white/10 bg-black/30 p-3">
                <textarea
                  value={autoEqText}
                  onChange={(e) => setAutoEqText(e.target.value)}
                  rows={4}
                  placeholder={"Preamp: -5.2 dB\nFilter 1: ON PK Fc 105 Hz Gain -2.3 dB Q 0.71"}
                  className="w-full rounded-lg border border-white/10 bg-black/40 p-2 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-500 focus:border-violet-400 focus:outline-none"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setAutoEqPasteOpen(false)}
                    className="min-h-[44px] min-w-[44px] rounded-lg bg-white/[0.06] px-3 py-1 text-[11px] text-zinc-300 xl:min-h-[32px]"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => handleImportAutoEqText(autoEqText)}
                    className="min-h-[44px] min-w-[44px] rounded-lg bg-violet-500 px-3 py-1 text-[11px] font-semibold text-white xl:min-h-[32px]"
                  >
                    Apply Filters
                  </button>
                </div>
              </div>
            )}

            {/* Live FFT Spectrum + Interactive Parametric EQ Curve */}
            <ParametricEqGraph
              bands={parametricBands}
              preampDb={eq.preampDb}
              enabled={eq.enabled}
              isPlaying={isPlaying}
              onDragBand={(idx, frequency, gainDb) =>
                updateParametricBand(idx, { enabled: true, frequency, gainDb })
              }
              onResetBand={(idx) => updateParametricBand(idx, { gainDb: 0 })}
            />

            {/* Preamp Gain */}
            <div>
              <div className="mb-1 flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-300">
                  Preamp Gain{" "}
                  <span className="text-[10px] font-normal text-zinc-500">
                    (double-click to reset)
                  </span>
                </span>
                <span className="font-mono text-violet-300">
                  {eq.preampDb > 0 ? `+${eq.preampDb.toFixed(1)}` : eq.preampDb.toFixed(1)} dB
                </span>
              </div>
              <input
                type="range"
                aria-label="Preamp Gain"
                title="Double-click to reset to 0.0 dB"
                min={-12}
                max={12}
                step={0.1}
                value={eq.preampDb}
                onChange={(e) => updateEq({ enabled: true, preampDb: Number(e.target.value) })}
                onDoubleClick={() => updateEq({ preampDb: 0 })}
                className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400"
              />
            </div>

            {/* Parametric Band Rows */}
            <div className="space-y-1.5">
              {parametricBands.map((band, idx) => (
                <div
                  key={band.id}
                  className={`grid grid-cols-[auto_68px_1fr_1fr_72px] items-center gap-2 rounded-xl border px-2.5 py-1.5 text-[11px] transition ${
                    band.enabled
                      ? "border-white/[0.07] bg-white/[0.03]"
                      : "border-white/[0.04] bg-white/[0.015] opacity-60"
                  }`}
                >
                  <button
                    type="button"
                    role="switch"
                    aria-checked={band.enabled}
                    aria-label={`Enable band ${idx + 1}`}
                    onClick={() => updateParametricBand(idx, { enabled: !band.enabled })}
                    className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold uppercase transition ${
                      band.enabled
                        ? "bg-violet-500/25 text-violet-200 ring-1 ring-violet-400/40"
                        : "bg-white/[0.06] text-zinc-500 hover:text-zinc-300"
                    }`}
                  >
                    {band.enabled ? `B${idx + 1}` : "OFF"}
                  </button>
                  <select
                    aria-label={`Band ${idx + 1} type`}
                    value={band.type}
                    onChange={(e) =>
                      updateParametricBand(idx, { type: e.target.value as ParametricFilterType })
                    }
                    className="rounded-lg border border-white/10 bg-black/40 px-1.5 py-1 text-[10px] font-semibold text-zinc-200 outline-none focus:border-violet-400/50"
                  >
                    <option value="peaking">PK</option>
                    <option value="lowshelf">LS</option>
                    <option value="highshelf">HS</option>
                    {!IS_GAMIFY_LITE && (
                      <>
                        <option value="highpass">HP</option>
                        <option value="lowpass">LP</option>
                        <option value="notch">Notch</option>
                      </>
                    )}
                  </select>
                  <label className="flex items-center gap-1 text-zinc-400">
                    <span>Hz</span>
                    <input
                      type="number"
                      aria-label={`Band ${idx + 1} frequency`}
                      min={20}
                      max={20000}
                      step={10}
                      value={band.frequency}
                      onChange={(e) =>
                        updateParametricBand(idx, {
                          frequency: Math.max(20, Math.min(20000, Number(e.target.value) || 1000)),
                        })
                      }
                      className="w-full rounded-lg border border-white/10 bg-black/40 px-1.5 py-0.5 font-mono text-[11px] text-zinc-100 outline-none focus:border-violet-400/50"
                    />
                  </label>
                  <label className="flex items-center gap-1 text-zinc-400">
                    <span>dB</span>
                    <input
                      type="number"
                      aria-label={`Band ${idx + 1} gain`}
                      title={
                        band.type === "highpass" || band.type === "lowpass" || band.type === "notch"
                          ? "HP / LP / Notch filters do not use a dB gain parameter"
                          : "Double-click to reset to 0 dB"
                      }
                      min={-18}
                      max={18}
                      step={0.5}
                      disabled={
                        band.type === "highpass" || band.type === "lowpass" || band.type === "notch"
                      }
                      value={
                        band.type === "highpass" || band.type === "lowpass" || band.type === "notch"
                          ? 0
                          : band.gainDb
                      }
                      onChange={(e) =>
                        updateParametricBand(idx, {
                          gainDb: Math.max(-18, Math.min(18, Number(e.target.value) || 0)),
                        })
                      }
                      onDoubleClick={() => updateParametricBand(idx, { gainDb: 0 })}
                      className="w-full rounded-lg border border-white/10 bg-black/40 px-1.5 py-0.5 font-mono text-[11px] text-violet-200 outline-none focus:border-violet-400/50 disabled:cursor-not-allowed disabled:opacity-45"
                    />
                  </label>
                  <label className="flex items-center gap-1 text-zinc-400">
                    <span>Q</span>
                    <input
                      type="number"
                      aria-label={`Band ${idx + 1} Q`}
                      min={0.05}
                      max={18}
                      step={0.05}
                      value={band.q}
                      onChange={(e) =>
                        updateParametricBand(idx, {
                          q: Math.max(0.05, Math.min(18, Number(e.target.value) || 0.71)),
                        })
                      }
                      className="w-full rounded-lg border border-white/10 bg-black/40 px-1.5 py-0.5 font-mono text-[11px] text-zinc-100 outline-none focus:border-violet-400/50"
                    />
                  </label>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Stereo & Headphone DSP: Crossfeed, Balance & Mono Downmix */}
        <div className="glass-card mb-4 grid grid-cols-1 gap-3 rounded-xl p-4 sm:grid-cols-3">
          <div>
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="font-semibold text-zinc-200">Headphone Crossfeed</span>
              <span className="font-mono text-violet-300">
                {crossfeedPct === 0 ? "Off" : `${crossfeedPct}%`}
              </span>
            </div>
            <input
              type="range"
              aria-label="Headphone Crossfeed"
              title="Double-click to reset to Off"
              min={0}
              max={100}
              step={5}
              value={crossfeedPct}
              onChange={(e) => updateEq({ crossfeed: Number(e.target.value) / 100 })}
              onDoubleClick={() => updateEq({ crossfeed: 0 })}
              className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400"
            />
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="font-semibold text-zinc-200">Stereo Balance</span>
              <span className="font-mono text-violet-300">
                {Math.abs(balanceVal) < 0.03
                  ? "Center"
                  : balanceVal < 0
                    ? `L ${Math.round(Math.abs(balanceVal) * 100)}%`
                    : `R ${Math.round(balanceVal * 100)}%`}
              </span>
            </div>
            <input
              type="range"
              aria-label="Stereo Balance"
              title="Double-click to reset to Center"
              min={-100}
              max={100}
              step={5}
              value={Math.round(balanceVal * 100)}
              onChange={(e) => updateEq({ stereoBalance: Number(e.target.value) / 100 })}
              onDoubleClick={() => updateEq({ stereoBalance: 0 })}
              className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400"
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-zinc-200">Mono Downmix</div>
              <div className="text-[10px] text-zinc-400">Sum L+R equally</div>
            </div>
            <button
              type="button"
              onClick={() => updateEq({ monoDownmix: !monoDownmix })}
              aria-pressed={monoDownmix}
              className={`min-h-[44px] min-w-[44px] rounded-lg px-3 py-1.5 text-[11px] font-semibold transition xl:min-h-[32px] ${
                monoDownmix
                  ? "bg-violet-500/25 text-violet-200 ring-1 ring-violet-500/40"
                  : "bg-white/[0.05] text-zinc-400 hover:bg-white/[0.1] hover:text-zinc-200"
              }`}
            >
              {monoDownmix ? "Mono ON" : "Stereo"}
            </button>
          </div>
        </div>

        {/* ReplayGain + Playback Speed + AutoMix Duration + Sleep Timer */}
        <div className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="glass-card space-y-3.5 rounded-xl p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-zinc-200">ReplayGain</span>
              <div className="flex gap-1.5">
                {(["off", "track", "album"] as ReplayGainMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => updateEq({ replayGain: mode })}
                    className={`min-h-[44px] min-w-[44px] rounded-lg px-2.5 py-1 text-[11px] font-medium capitalize transition xl:min-h-[32px] ${
                      eq.replayGain === mode
                        ? "bg-violet-500/25 text-violet-200 ring-1 ring-violet-500/40"
                        : "bg-white/[0.05] text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {mode}
                  </button>
                ))}
              </div>
            </div>

            {!IS_GAMIFY_LITE && eq.replayGain !== "off" && (
              <div data-testid="loudness-offset-control">
                <div className="mb-1 flex items-center justify-between text-xs">
                  <span className="font-semibold text-zinc-200">
                    Loudness Target
                  </span>
                  <span className="font-mono tabular-nums text-violet-300">
                    {(() => {
                      const offset = dspSnapshot.loudnessOffsetDb ?? audioEngine.getLoudnessOffsetDb();
                      const target = -16 + offset;
                      const sign = offset > 0 ? "+" : "";
                      return `${sign}${offset.toFixed(1)} dB (${target.toFixed(1)} LUFS)`;
                    })()}
                  </span>
                </div>
                <input
                  type="range"
                  aria-label="Loudness Target Makeup Offset"
                  data-testid="loudness-offset-slider"
                  title="Adjust matched loudness target (-6 dB to +6 dB around -16 LUFS). Double-click to reset to 0 dB."
                  min={-6}
                  max={6}
                  step={0.5}
                  value={dspSnapshot.loudnessOffsetDb ?? audioEngine.getLoudnessOffsetDb()}
                  onChange={(e) => {
                    const nextVal = Number(e.target.value);
                    audioEngine.setLoudnessOffsetDb(nextVal);
                    setDspSnapshot(audioEngine.getDspSnapshot());
                  }}
                  onDoubleClick={() => {
                    audioEngine.setLoudnessOffsetDb(0);
                    setDspSnapshot(audioEngine.getDspSnapshot());
                  }}
                  className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400"
                />
              </div>
            )}

            <div>
              <div className="mb-1 flex items-center justify-between text-xs">
                <span className="font-semibold text-zinc-200">Playback Speed</span>
                <div className="flex items-center gap-2">
                  {Math.abs(displayedSpeed - 1.0) > 1e-3 && (
                    <button
                      type="button"
                      onClick={() => commitSpeed(1.0)}
                      className="rounded px-1.5 py-0.5 text-[10px] font-medium text-zinc-400 hover:bg-white/10 hover:text-zinc-200"
                    >
                      Reset
                    </button>
                  )}
                  <span className="font-mono tabular-nums text-violet-300">
                    {displayedSpeed.toFixed(2)}x
                  </span>
                </div>
              </div>
              <input
                type="range"
                aria-label="Playback Speed"
                min={0.75}
                max={1.5}
                step={0.05}
                value={displayedSpeed}
                onChange={(e) => setDraftSpeed(Number(e.target.value))}
                onPointerUp={() => commitSpeed()}
                onMouseUp={() => commitSpeed()}
                onTouchEnd={() => commitSpeed()}
                onKeyUp={() => commitSpeed()}
                onBlur={() => commitSpeed()}
                className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400"
              />
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between text-xs">
                <span className="flex items-center gap-1.5 font-semibold text-zinc-200">
                  <Sparkles className="h-3.5 w-3.5 text-violet-400" />
                  FlowMix Duration
                </span>
                <span className="font-mono tabular-nums text-violet-300">
                  {autoMixDurationSec}s
                </span>
              </div>
              <input
                type="range"
                aria-label="FlowMix crossfade duration"
                min={1}
                max={20}
                step={1}
                value={autoMixDurationSec}
                onChange={(e) => handleAutoMixDurationChange(Number(e.target.value))}
                className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400"
              />
            </div>
          </div>

          <div className="glass-card flex flex-col justify-between space-y-4 rounded-xl p-4">
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-zinc-200">
                <Moon className="h-3.5 w-3.5 text-violet-400" />
                <span>Sleep Timer</span>
                {sleepAfterTrack && (
                  <span className="text-[11px] text-violet-300">(After track)</span>
                )}
                {typeof sleepTimerEndsAt === "number" &&
                  Number.isFinite(sleepTimerEndsAt) &&
                  sleepTimerEndsAt > 0 && (
                    <span className="text-[11px] text-violet-300">
                      ({Math.max(1, Math.ceil((sleepTimerEndsAt - Date.now()) / 60000))}m left)
                    </span>
                  )}
              </div>
              <InfiniteSleepSlider
                minutes={sleepTimerEndsAt !== null && sleepTimerMinutes ? sleepTimerMinutes : 0}
                sleepAfterTrack={sleepAfterTrack}
                onChangeMinutes={(mins) => setSleepTimer(mins)}
                onSelectEndOfTrack={() => setSleepTimer("track")}
              />
            </div>

            {/* Karaoke Vocal Attenuation Mirror */}
            <div className="space-y-2 border-t border-white/[0.07] pt-3">
              <div className="flex items-center justify-between text-xs">
                <span className="flex items-center gap-1.5 font-semibold text-zinc-200">
                  <Mic2 className="h-3.5 w-3.5 text-violet-400" />
                  Vocal Attenuation
                </span>
                <span className="font-mono tabular-nums text-violet-300">{attenuationPct}%</span>
              </div>
              <input
                type="range"
                aria-label="Vocal attenuation"
                min={0}
                max={100}
                step={1}
                value={attenuationPct}
                onChange={(e) => handleVocalSliderChange(Number(e.target.value))}
                className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-white/15 accent-violet-400"
              />
              <div className="flex flex-wrap gap-1.5">
                {VOCAL_PRESET_OPTIONS.map((opt) => {
                  const active =
                    opt.id === "original"
                      ? !karaokeEnabled || vocalPreset === "original"
                      : karaokeEnabled && vocalPreset === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setVocalPreset(opt.id)}
                      className={`min-h-[44px] min-w-[44px] flex-1 rounded-md px-2 py-1 text-[11px] font-medium transition xl:min-h-[34px] ${
                        active
                          ? "bg-violet-500/25 text-violet-200 ring-1 ring-violet-500/40"
                          : "bg-white/[0.05] text-zinc-400 hover:bg-white/[0.1] hover:text-zinc-200"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* DSP Path Status Footer */}
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-[11px] ${
            dspSnapshot.corsBlocked
              ? "border-amber-400/25 bg-amber-400/10 text-amber-200"
              : "border-white/[0.07] bg-white/[0.03] text-zinc-300"
          }`}
        >
          <div className="flex items-center gap-2">
            <Activity className="h-3.5 w-3.5 shrink-0 text-violet-400" />
            <span className="font-semibold">
              {dspSnapshot.activePath === "native_rust_bit_perfect"
                ? "Native Rust Engine · Bit-Perfect Direct (DSP Bypassed)"
                : dspSnapshot.activePath === "native_rust_dsp"
                  ? `Native Rust DSP Active${dspSnapshot.nativeCodec ? ` · ${dspSnapshot.nativeCodec}` : ""}`
                  : dspSnapshot.activePath === "web_audio_dsp"
                    ? "Web Audio DSP Active"
                    : dspSnapshot.activePath === "demo_simulation"
                      ? "Demo Mode DSP Simulation"
                      : dspSnapshot.corsBlocked
                        ? "CORS Direct Playback Fallback (DSP Bypassed)"
                        : dspSnapshot.nativeAudioAvailable && dspSnapshot.nativeAudioEnabled
                          ? "Native Rust Audio Standby"
                          : "Web Audio DSP Standby"}
            </span>
          </div>
          <span className="font-mono text-[10px] text-zinc-400">
            {dspSnapshot.sampleRateHz ? `${dspSnapshot.sampleRateHz} Hz · ` : ""}
            RG {dspSnapshot.replayGainAppliedDb >= 0 ? "+" : ""}
            {dspSnapshot.replayGainAppliedDb.toFixed(1)} dB
          </span>
        </div>
      </div>
    </div>
  );
}
