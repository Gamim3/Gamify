import { useState } from "react";
import { Check, ChevronDown, ChevronUp, Film, Palette, Sliders, Sparkles, Wand2, X } from "lucide-react";
import {
  applyExperiencePreset,
  NORMAL_TEMPLATE_FLAGS,
  SIMPLE_TEMPLATE_FLAGS,
  updateFeatureConfig,
  useFeatureConfig,
  type CustomFeatureSnapshot,
  type GamifyExperiencePreset,
  type MoreNavPinId,
} from "../lib/featurePacks";
import { gamifyPluginRegistry } from "../lib/pluginRegistry";
import {
  THEME_PRESET_LIST,
  loadBackdropPrefs,
  loadFullscreenBackdropPrefs,
  loadThemeMode,
  setAccentColor,
  setBackdropPrefs,
  setFullscreenBackdropPrefs,
  setThemeMode,
  type GamifyThemeMode,
} from "../lib/themeManager";

interface ConfigureGamifyModalProps {
  open: boolean;
  onClose: () => void;
  isFirstBoot?: boolean;
}

const METADATA_TOGGLES: Array<{
  key: "showTechMetadata" | "showSonicPills" | "showExtendedArtistSections";
  label: string;
  desc: string;
}> = [
  {
    key: "showTechMetadata",
    label: "Audio Format & Bitrate Details",
    desc: "Show codec, sample rate, and source columns on Songs, Search, and Album lists",
  },
  {
    key: "showSonicPills",
    label: "BPM, Key & Energy Pills",
    desc: "Show BPM, Camelot key, LUFS loudness, and sonic vibe badges on Track, Album, and Artist pages",
  },
  {
    key: "showExtendedArtistSections",
    label: "Extended Artist & Album Cards",
    desc: "Show Missing Releases, Appears On, and Ingest/Tagging cards on Artist & Album pages",
  },
];

const FEATURE_TOGGLES: Array<{
  key: "djMixing" | "libraryTools" | "socialLive" | "audiophileDsp" | "insightsRadio";
  label: string;
  desc: string;
}> = [
  {
    key: "djMixing",
    label: "DJ & Mixing (Myxer / AutoMix)",
    desc: "Beat-matched transitions, Deep Mixes, and smart crossfade controls",
  },
  {
    key: "libraryTools",
    label: "Library Tools (Tag Studio & Ingest)",
    desc: "Picard Tagger, Tag Editor, GCI Toolset, and external ingest plugins",
  },
  {
    key: "socialLive",
    label: "Social & Live (Jam, Link & Cast)",
    desc: "Synchronized Jam rooms, remote playback handoff, and TV/speaker casting",
  },
  {
    key: "audiophileDsp",
    label: "Audiophile DSP & Signal Path",
    desc: "Parametric EQ, per-output DAC profiles, and bit-perfect Signal Path inspector",
  },
  {
    key: "insightsRadio",
    label: "Insights & Internet Radio",
    desc: "Listening Stats, Lookback recaps, and Internet Radio stations",
  },
];

const PINNABLE_MORE_ITEMS: Array<{ id: MoreNavPinId; label: string }> = [
  { id: "tracks", label: "Tracks" },
  { id: "stats", label: "Stats" },
  { id: "radio", label: "Internet Radio" },
  { id: "connect", label: "Link & Rooms" },
  { id: "tagger", label: "Tag Studio" },
];

export function ConfigureGamifyModal({
  open,
  onClose,
  isFirstBoot = false,
}: ConfigureGamifyModalProps) {
  const saved = useFeatureConfig();
  const [selectedPreset, setSelectedPreset] = useState<GamifyExperiencePreset>(saved.preset);
  const [selectedTheme, setSelectedTheme] = useState<GamifyThemeMode>(() => loadThemeMode());
  const [showAllThemes, setShowAllThemes] = useState(false);
  const [selectedBg, setSelectedBg] = useState<"default" | "aurora">(() =>
    loadBackdropPrefs().mode === "album-aurora" ? "aurora" : "default"
  );
  const [selectedFullscreen, setSelectedFullscreen] = useState<"default" | "songtext">(() =>
    loadFullscreenBackdropPrefs().mode === "songtext" ? "songtext" : "default"
  );
  const [draft, setDraft] = useState<CustomFeatureSnapshot>(() =>
    saved.savedCustomSnapshot
      ? {
          ...saved.savedCustomSnapshot,
          pinnedMoreNavIds: [...saved.savedCustomSnapshot.pinnedMoreNavIds],
          customEnabledPluginIds: [...saved.savedCustomSnapshot.customEnabledPluginIds],
        }
      : {
          pinnedMoreNavIds: [...saved.pinnedMoreNavIds],
          showTechMetadata: saved.showTechMetadata,
          showSonicPills: saved.showSonicPills,
          showExtendedArtistSections: saved.showExtendedArtistSections,
          djMixing: saved.djMixing,
          libraryTools: saved.libraryTools,
          socialLive: saved.socialLive,
          audiophileDsp: saved.audiophileDsp,
          insightsRadio: saved.insightsRadio,
          customEnabledPluginIds: [...saved.customEnabledPluginIds],
        }
  );
  const [hasCustomizedDraft, setHasCustomizedDraft] = useState<boolean>(
    Boolean(saved.savedCustomSnapshot)
  );

  if (!open) return null;

  const customOnlyPlugins = gamifyPluginRegistry
    .listPlugins()
    .filter(
      (p) =>
        Array.isArray(p.uiTiers) &&
        p.uiTiers.length === 1 &&
        p.uiTiers[0] === "custom"
    );

  const handleSelectPreset = (preset: GamifyExperiencePreset) => {
    const prevPreset = selectedPreset;
    setSelectedPreset(preset);
    if (preset === "simple") {
      if (!hasCustomizedDraft) {
        setDraft({ ...SIMPLE_TEMPLATE_FLAGS, pinnedMoreNavIds: [], customEnabledPluginIds: [] });
      }
    } else if (preset === "normal") {
      if (!hasCustomizedDraft) {
        setDraft({
          ...NORMAL_TEMPLATE_FLAGS,
          pinnedMoreNavIds: [...draft.pinnedMoreNavIds],
          customEnabledPluginIds: [],
        });
      }
    } else {
      // Custom:
      // 1) If user has already configured Custom before, preserve their saved custom settings!
      // 2) Otherwise, copy from whichever preset they came from (Simple → Simple, Normal → Normal).
      if (hasCustomizedDraft || saved.savedCustomSnapshot) {
        if (saved.savedCustomSnapshot && !hasCustomizedDraft) {
          setDraft({
            ...saved.savedCustomSnapshot,
            pinnedMoreNavIds: [...saved.savedCustomSnapshot.pinnedMoreNavIds],
            customEnabledPluginIds: [...saved.savedCustomSnapshot.customEnabledPluginIds],
          });
        }
      } else if (prevPreset === "simple") {
        setDraft({ ...SIMPLE_TEMPLATE_FLAGS, pinnedMoreNavIds: [], customEnabledPluginIds: [] });
      } else {
        setDraft({ ...NORMAL_TEMPLATE_FLAGS, pinnedMoreNavIds: [], customEnabledPluginIds: [] });
      }
    }
  };

  const handleSelectTheme = (mode: GamifyThemeMode) => {
    setSelectedTheme(mode);
    setThemeMode(mode);
    const meta = THEME_PRESET_LIST.find((t) => t.id === mode);
    if (meta && mode !== "dark" && mode !== "oled" && mode !== "light") {
      setAccentColor(meta.defaultAccent);
    }
  };

  const applyVisualChoices = (bg: "default" | "aurora", fs: "default" | "songtext") => {
    setBackdropPrefs({ mode: bg === "aurora" ? "album-aurora" : "album-mesh" });
    if (fs === "songtext") {
      setFullscreenBackdropPrefs({ mode: "songtext" });
    } else if (bg === "aurora") {
      setFullscreenBackdropPrefs({ mode: "album", albumStyle: "album-aurora" });
    } else {
      setFullscreenBackdropPrefs({ mode: "default" });
    }
  };

  const handleSave = () => {
    setThemeMode(selectedTheme);
    applyVisualChoices(selectedBg, selectedFullscreen);
    if (selectedPreset === "simple") {
      applyExperiencePreset("simple", true);
    } else if (selectedPreset === "normal") {
      applyExperiencePreset("normal", true);
    } else {
      updateFeatureConfig({
        ...draft,
        preset: "custom",
        hasCompletedOnboarding: true,
      });
    }
    onClose();
  };

  const togglePin = (id: MoreNavPinId) => {
    setSelectedPreset("custom");
    setHasCustomizedDraft(true);
    setDraft((prev) => ({
      ...prev,
      pinnedMoreNavIds: prev.pinnedMoreNavIds.includes(id)
        ? prev.pinnedMoreNavIds.filter((x) => x !== id)
        : [...prev.pinnedMoreNavIds, id],
    }));
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-md"
      role="dialog"
      aria-modal="true"
      aria-label="Configure Gamify"
      data-testid="configure-gamify-modal"
    >
      <div className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-white/[0.12] bg-[#12131c]/95 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-white/[0.08] px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 shrink-0 text-violet-400" />
              <h2 className="truncate text-base font-bold text-white">Configure Gamify</h2>
            </div>
            <p className="mt-0.5 text-xs text-zinc-400">
              Choose how simple or detailed you want Gamify to feel. You can change this anytime in Settings.
            </p>
          </div>
          {!isFirstBoot && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Configure Gamify"
              className="ui-pressable flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-white/[0.08] bg-white/[0.04] text-zinc-400 hover:bg-white/[0.1] hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {/* 3 Fast Presets */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {(
              [
                {
                  id: "simple" as const,
                  title: "Simple",
                  badge: "Minimal",
                  icon: Wand2,
                  desc: "Removes extra technical data from Search, Artist, Album & Track pages and hides complex features.",
                },
                {
                  id: "normal" as const,
                  title: "Normal",
                  badge: "Default",
                  icon: Sparkles,
                  desc: "Balanced everyday Gamify experience with Home, core Library, Discover, and a tidy More dropdown.",
                },
                {
                  id: "custom" as const,
                  title: "Custom",
                  badge: "Your Way",
                  icon: Sliders,
                  desc: "Starts from your current preset (and remembers your custom choices if you switch back and forth).",
                },
              ] as const
            ).map((preset) => {
              const Icon = preset.icon;
              const active = selectedPreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`configure-preset-${preset.id}`}
                  onClick={() => handleSelectPreset(preset.id)}
                  className={`ui-pressable flex min-w-0 flex-col rounded-xl border p-3.5 text-left ${
                    active
                      ? "border-violet-400/60 bg-violet-500/15 ring-1 ring-violet-400/35"
                      : "border-white/[0.08] bg-white/[0.03] hover:border-white/[0.18] hover:bg-white/[0.05]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <Icon className={`h-4 w-4 shrink-0 ${active ? "text-violet-300" : "text-zinc-400"}`} />
                      <span className="text-sm font-bold text-white">{preset.title}</span>
                    </div>
                    <span
                      className={`ui-pill-single rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                        active
                          ? "bg-violet-500/30 text-violet-100"
                          : "bg-white/[0.06] text-zinc-400"
                      }`}
                    >
                      {preset.badge}
                    </span>
                  </div>
                  <p className="mt-2 text-[11px] leading-relaxed text-zinc-400">{preset.desc}</p>
                </button>
              );
            })}
          </div>

          {/* Look & Feel: Theme Mode, Background & Fullscreen Player */}
          <div className="space-y-4 rounded-xl border border-white/[0.08] bg-white/[0.025] p-4">
            <div className="flex items-center gap-2">
              <Palette className="h-4 w-4 shrink-0 text-violet-400" />
              <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-200">
                Look &amp; Feel
              </h3>
            </div>

            {/* Theme Mode: Default (Dark Glass), Dark (OLED), Light, or Show All */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-300">Theme Mode</span>
                <button
                  type="button"
                  onClick={() => setShowAllThemes((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-0.5 text-[11px] font-semibold text-zinc-300 transition hover:bg-white/[0.1] hover:text-white"
                >
                  <span>{showAllThemes ? "Show Less" : "More / Show All"}</span>
                  {showAllThemes ? (
                    <ChevronUp className="h-3 w-3" />
                  ) : (
                    <ChevronDown className="h-3 w-3" />
                  )}
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {(showAllThemes
                  ? THEME_PRESET_LIST.map((t) => ({
                      id: t.id,
                      label:
                        t.id === "dark"
                          ? "Default (Dark Glass)"
                          : t.id === "oled"
                            ? "Dark (OLED)"
                            : t.id === "light"
                              ? "Light"
                              : t.label,
                      swatches: t.swatches,
                    }))
                  : [
                      {
                        id: "dark" as GamifyThemeMode,
                        label: "Default (Dark Glass)",
                        swatches: ["#0a0b10", "#151621", "#8b5cf6"] as [string, string, string],
                      },
                      {
                        id: "oled" as GamifyThemeMode,
                        label: "Dark (OLED)",
                        swatches: ["#000000", "#08080c", "#8b5cf6"] as [string, string, string],
                      },
                      {
                        id: "light" as GamifyThemeMode,
                        label: "Light",
                        swatches: ["#f8fafc", "#ffffff", "#7c3aed"] as [string, string, string],
                      },
                    ]
                ).map((opt) => {
                  const active = selectedTheme === opt.id;
                  const [bgHex, cardHex, accentHex] = opt.swatches;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => handleSelectTheme(opt.id)}
                      className={`ui-pressable flex flex-col gap-1.5 rounded-xl border p-2 text-left transition ${
                        active
                          ? "border-violet-400/70 bg-violet-500/15 ring-1 ring-violet-400/40"
                          : "border-white/10 bg-white/[0.025] hover:border-white/20 hover:bg-white/[0.06]"
                      }`}
                    >
                      <div
                        className="flex h-8 w-full flex-col justify-between rounded-lg border border-white/10 p-1"
                        style={{ backgroundColor: bgHex }}
                      >
                        <span
                          className="h-1.5 w-6 rounded-full"
                          style={{ backgroundColor: accentHex }}
                        />
                        <div
                          className="h-2.5 w-full rounded border border-white/10"
                          style={{ backgroundColor: cardHex }}
                        />
                      </div>
                      <div className="flex items-center justify-between gap-1 px-0.5">
                        <span
                          className={`truncate text-[11px] font-semibold ${
                            active ? "text-violet-200" : "text-zinc-200"
                          }`}
                        >
                          {opt.label}
                        </span>
                        {active && <Check className="h-3 w-3 shrink-0 text-violet-300" />}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Background & Fullscreen Player Quick Pickers */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <div className="text-xs font-semibold text-zinc-300">Background</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {(
                    [
                      { id: "default", label: "Default", sub: "Album Mesh", animated: false },
                      { id: "aurora", label: "Aurora", sub: "Album Aurora", animated: true },
                    ] as const
                  ).map((opt) => {
                    const active = selectedBg === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setSelectedBg(opt.id);
                          applyVisualChoices(opt.id, selectedFullscreen);
                        }}
                        className={`ui-pressable flex flex-col rounded-xl border px-3 py-2 text-left transition ${
                          active
                            ? "border-violet-400/70 bg-violet-500/20 text-violet-100"
                            : "border-white/10 bg-white/[0.03] text-zinc-300 hover:bg-white/[0.08]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-xs font-semibold">{opt.label}</span>
                          {opt.animated && (
                            <Film className="h-3 w-3 shrink-0 text-violet-300 opacity-80" />
                          )}
                        </div>
                        <span className="text-[10px] text-zinc-400">{opt.sub}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="text-xs font-semibold text-zinc-300">Fullscreen Player</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {(
                    [
                      {
                        id: "default",
                        label: "Default",
                        sub: selectedBg === "aurora" ? "Matches Aurora" : "Album Glow",
                        animated: selectedBg === "aurora",
                      },
                      { id: "songtext", label: "Songtext", sub: "Diagonal Titles", animated: true },
                    ] as const
                  ).map((opt) => {
                    const active = selectedFullscreen === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setSelectedFullscreen(opt.id);
                          applyVisualChoices(selectedBg, opt.id);
                        }}
                        className={`ui-pressable flex flex-col rounded-xl border px-3 py-2 text-left transition ${
                          active
                            ? "border-violet-400/70 bg-violet-500/20 text-violet-100"
                            : "border-white/10 bg-white/[0.03] text-zinc-300 hover:bg-white/[0.08]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-xs font-semibold">{opt.label}</span>
                          {opt.animated && (
                            <Film className="h-3 w-3 shrink-0 text-violet-300 opacity-80" />
                          )}
                        </div>
                        <span className="text-[10px] text-zinc-400">{opt.sub}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* Custom Fine-Tuning Controls (uses Normal as template) */}
          {selectedPreset === "custom" && (
            <div className="space-y-4 rounded-xl border border-white/[0.08] bg-white/[0.02] p-4">
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-300">
                  Metadata on Search, Artist, Album &amp; Track Pages
                </h3>
                <div className="mt-2.5 space-y-2">
                  {METADATA_TOGGLES.map((item) => {
                    const checked = draft[item.key];
                    return (
                      <label
                        key={item.key}
                        className="flex cursor-pointer items-start justify-between gap-3 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2 hover:bg-white/[0.04]"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-zinc-100">{item.label}</div>
                          <div className="text-[11px] text-zinc-400">{item.desc}</div>
                        </div>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setHasCustomizedDraft(true);
                            setDraft((prev) => ({ ...prev, [item.key]: e.target.checked }));
                          }}
                          className="mt-1 h-4 w-4 shrink-0 accent-violet-500"
                        />
                      </label>
                    );
                  })}
                </div>
              </div>

              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-300">
                  Features &amp; Tools Visibility
                </h3>
                <div className="mt-2.5 space-y-2">
                  {FEATURE_TOGGLES.map((item) => {
                    const checked = draft[item.key];
                    return (
                      <label
                        key={item.key}
                        className="flex cursor-pointer items-start justify-between gap-3 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2 hover:bg-white/[0.04]"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-zinc-100">{item.label}</div>
                          <div className="text-[11px] text-zinc-400">{item.desc}</div>
                        </div>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setHasCustomizedDraft(true);
                            setDraft((prev) => ({ ...prev, [item.key]: e.target.checked }));
                          }}
                          className="mt-1 h-4 w-4 shrink-0 accent-violet-500"
                        />
                      </label>
                    );
                  })}
                </div>
              </div>

              {customOnlyPlugins.length > 0 && (
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-300">
                    Custom-Only Plugins (Gamify API v2)
                  </h3>
                  <div className="mt-2 space-y-1.5">
                    {customOnlyPlugins.map((plugin) => {
                      const enabled = draft.customEnabledPluginIds.includes(plugin.id);
                      return (
                        <label
                          key={plugin.id}
                          className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2 hover:bg-white/[0.04]"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-zinc-100">{plugin.name}</div>
                            {plugin.description && (
                              <div className="truncate text-[11px] text-zinc-400">
                                {plugin.description}
                              </div>
                            )}
                          </div>
                          <input
                            type="checkbox"
                            checked={enabled}
                            onChange={(e) => {
                              setHasCustomizedDraft(true);
                              setDraft((prev) => ({
                                ...prev,
                                customEnabledPluginIds: e.target.checked
                                  ? [...prev.customEnabledPluginIds, plugin.id]
                                  : prev.customEnabledPluginIds.filter((id) => id !== plugin.id),
                              }));
                            }}
                            className="h-4 w-4 shrink-0 accent-violet-500"
                          />
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-300">
                  Pin Optional Items Above &ldquo;More&rdquo; Dropdown
                </h3>
                <div className="mt-2 flex flex-wrap gap-2">
                  {PINNABLE_MORE_ITEMS.map((item) => {
                    const pinned = draft.pinnedMoreNavIds.includes(item.id);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => togglePin(item.id)}
                        className={`ui-pressable inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold ${
                          pinned
                            ? "border-violet-400/50 bg-violet-500/20 text-violet-100"
                            : "border-white/[0.1] bg-white/[0.04] text-zinc-300 hover:bg-white/[0.08]"
                        }`}
                      >
                        {pinned && <Check className="h-3 w-3" />}
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-white/[0.08] px-5 py-3.5">
          <span className="text-[11px] text-zinc-400">
            Active preset: <strong className="capitalize text-zinc-200">{selectedPreset}</strong>
          </span>
          <div className="flex items-center gap-2">
            {!isFirstBoot && (
              <button
                type="button"
                onClick={onClose}
                className="ui-pressable rounded-full border border-white/[0.1] bg-white/[0.04] px-4 py-1.5 text-xs font-semibold text-zinc-300 hover:bg-white/[0.08] hover:text-white"
              >
                Cancel
              </button>
            )}
            <button
              type="button"
              data-testid="configure-gamify-save"
              onClick={handleSave}
              className="ui-pressable rounded-full bg-violet-500 px-5 py-1.5 text-xs font-semibold text-white shadow-lg shadow-violet-950/50 hover:bg-violet-400"
            >
              {isFirstBoot ? "Start Listening" : "Save Configuration"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
