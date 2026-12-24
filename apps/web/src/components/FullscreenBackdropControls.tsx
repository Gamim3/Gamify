import { useRef, useSyncExternalStore } from "react";
import { Check, Film, Leaf, Sun, Upload } from "lucide-react";
import { setMemorySaverMode, useMemorySaver, type MemorySaverMode } from "../lib/memorySaver";
import {
  getFullscreenBackdropCapabilities,
  loadBackdropPrefs,
  loadFullscreenBackdropPrefs,
  setFullscreenBackdropPrefs,
  subscribeBackdropPrefs,
  subscribeFullscreenBackdropPrefs,
  type FullscreenAlbumStyle,
  type FullscreenBackdropMode,
  type FullscreenReactiveStyle,
} from "../lib/themeManager";
import { SHADER_PRESETS } from "../lib/webglShaders";
import { companionAuthHeaders } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";

const FULLSCREEN_MODE_OPTIONS: Array<{
  id: FullscreenBackdropMode;
  label: string;
  animated: boolean;
}> = [
  { id: "default", label: "Default", animated: false },
  { id: "album", label: "Album", animated: true },
  { id: "reactive", label: "Reactive", animated: true },
  { id: "songtext", label: "Songtext", animated: true },
  { id: "myxer", label: "Myxer Decks", animated: true },
  { id: "color", label: "Color", animated: false },
  { id: "custom", label: "Custom", animated: false },
];

const ALBUM_STYLE_OPTIONS: Array<{
  id: FullscreenAlbumStyle;
  label: string;
  animated: boolean;
}> = [
  { id: "album-aurora", label: "Album Aurora", animated: true },
  { id: "album-mesh", label: "Album Mesh", animated: false },
  { id: "cover-art", label: "Full Cover Art", animated: false },
];

const REACTIVE_STYLE_OPTIONS: Array<{
  id: FullscreenReactiveStyle;
  label: string;
}> = [
  { id: "eq-bars", label: "EQ Bars" },
  { id: "eq-mirror", label: "EQ Mirror" },
  { id: "beat-pulse", label: "Beat Pulse" },
  { id: "milkdrop", label: "MilkDrop Shaders" },
  { id: "radial-halo", label: "Radial Halo" },
  { id: "reactive-aurora", label: "Reactive Aurora" },
  { id: "synthwave-grid", label: "Synthwave Grid" },
];

export function FullscreenBackdropControls({ compact = false }: { compact?: boolean }) {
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
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const caps = getFullscreenBackdropCapabilities(prefs);

  const handleUploadCustomMedia = async (file: File) => {
    if (file.size > 40 * 1024 * 1024) {
      notify("Background file must be 40 MB or smaller", { tone: "warning" });
      return;
    }

    const rawComp = (serverConfig.companionUrl ?? "").trim().replace(/\/+$/, "");
    const compBase =
      rawComp === "same-origin" && typeof window !== "undefined"
        ? window.location.origin
        : rawComp ||
          (typeof window !== "undefined" &&
          serverConfig.navidromeUrl?.trim().replace(/\/+$/, "") === window.location.origin
            ? window.location.origin
            : "");

    if (compBase && companionConnected) {
      notify(`Uploading & optimizing "${file.name}" to 1080p web format…`, { tone: "default" });
      try {
        const form = new FormData();
        form.append("file", file);
        const res = await fetch(`${compBase}/api/v1/preferences/backdrop-media`, {
          method: "POST",
          headers: companionAuthHeaders(serverConfig),
          body: form,
        });
        if (!res.ok) {
          const errTxt = (await res.text().catch(() => "")).trim();
          throw new Error(errTxt || `Upload failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          url: string;
          kind: "image" | "video";
          originalBytes: number;
          optimizedBytes: number;
        };
        const resolvedUrl = data.url.startsWith("http") ? data.url : `${compBase}${data.url}`;
        setFullscreenBackdropPrefs({
          customShareMain: false,
          customMediaUrl: resolvedUrl,
          customMediaKind: data.kind === "video" ? "video" : "image",
        });
        const origMb = (data.originalBytes / (1024 * 1024)).toFixed(1);
        const optMb = (data.optimizedBytes / (1024 * 1024)).toFixed(2);
        notify(
          `Optimized fullscreen background (${origMb} MB → ${optMb} MB 1080p ${
            data.kind === "video" ? "MP4" : "WebP"
          })`,
          { tone: "success" }
        );
      } catch (err) {
        notify(err instanceof Error ? err.message : "Failed to optimize background", {
          tone: "warning",
        });
      }
      return;
    }

    if (file.size > 4 * 1024 * 1024) {
      notify(
        "Connect Companion for 40 MB server-side 1080p optimization (offline local limit is 4 MB)",
        { tone: "warning" }
      );
      return;
    }
    const kind = file.type.startsWith("video/") ? "video" : "image";
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setFullscreenBackdropPrefs({
          customShareMain: false,
          customMediaUrl: reader.result,
          customMediaKind: kind,
        });
        notify(`Applied custom fullscreen ${kind}`, { tone: "success" });
      }
    };
    reader.readAsDataURL(file);
  };

  return (
    <div className="space-y-3" data-testid="fullscreen-backdrop-controls">
      {/* Mode selector grid */}
      <div className={`grid gap-1.5 ${compact ? "grid-cols-2 sm:grid-cols-3" : "grid-cols-2 sm:grid-cols-4"}`}>
        {FULLSCREEN_MODE_OPTIONS.map((opt) => {
          const active = prefs.mode === opt.id;
          const isAnimated =
            opt.id === "album"
              ? prefs.albumStyle === "album-aurora"
              : opt.id === "custom"
                ? (prefs.customShareMain
                    ? mainBackdrop.customMediaKind
                    : prefs.customMediaKind) === "video"
                : opt.animated;
          return (
            <button
              key={opt.id}
              type="button"
              aria-pressed={active}
              onClick={() => setFullscreenBackdropPrefs({ mode: opt.id })}
              className={`ui-pressable flex items-center justify-between gap-1.5 rounded-xl border px-2.5 py-2 text-xs font-semibold transition ${
                active
                  ? "border-violet-400/70 bg-violet-500/20 text-violet-100"
                  : "border-white/10 bg-white/[0.03] text-zinc-300 hover:bg-white/[0.08]"
              }`}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate">{opt.label}</span>
                {isAnimated && (
                  <span
                    title="Animated"
                    aria-label="Animated"
                    className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-md ${
                      active ? "bg-violet-400/25 text-violet-200" : "bg-white/[0.07] text-zinc-400"
                    }`}
                  >
                    <Film className="h-2.5 w-2.5" />
                  </span>
                )}
              </span>
              {active && <Check className="h-3.5 w-3.5 shrink-0 text-violet-300" />}
            </button>
          );
        })}
      </div>

      {/* Contextual sub-options */}
      {prefs.mode === "album" && (
        <div className="flex flex-wrap gap-1.5 rounded-xl border border-white/10 bg-white/[0.025] p-2.5">
          {ALBUM_STYLE_OPTIONS.map((st) => {
            const active = prefs.albumStyle === st.id;
            return (
              <button
                key={st.id}
                type="button"
                aria-pressed={active}
                onClick={() => setFullscreenBackdropPrefs({ albumStyle: st.id })}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition ${
                  active
                    ? "border-violet-400/60 bg-violet-500/25 text-violet-100"
                    : "border-white/10 bg-white/[0.03] text-zinc-300 hover:bg-white/[0.08]"
                }`}
              >
                <span>{st.label}</span>
                {st.animated && <Film className="h-2.5 w-2.5 opacity-75" />}
              </button>
            );
          })}
        </div>
      )}

      {prefs.mode === "reactive" && (
        <div className="space-y-2 rounded-xl border border-white/10 bg-white/[0.025] p-2.5">
          <div className="flex flex-wrap gap-1.5">
            {REACTIVE_STYLE_OPTIONS.map((st) => {
              const active = prefs.reactiveStyle === st.id;
              return (
                <button
                  key={st.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFullscreenBackdropPrefs({ reactiveStyle: st.id })}
                  className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition ${
                    active
                      ? "border-violet-400/60 bg-violet-500/25 text-violet-100"
                      : "border-white/10 bg-white/[0.03] text-zinc-300 hover:bg-white/[0.08]"
                  }`}
                >
                  {st.label}
                </button>
              );
            })}
          </div>
          {prefs.reactiveStyle === "milkdrop" && (
            <div className="flex flex-wrap gap-1.5 border-t border-white/10 pt-2">
              {SHADER_PRESETS.map((sp) => {
                const active = prefs.shaderPreset === sp.id;
                return (
                  <button
                    key={sp.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFullscreenBackdropPrefs({ shaderPreset: sp.id })}
                    className={`rounded-full border px-2.5 py-1 text-[10px] font-semibold transition ${
                      active
                        ? "border-violet-400/60 bg-violet-500/25 text-violet-100"
                        : "border-white/10 bg-black/25 text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {sp.shortName}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {prefs.mode === "songtext" && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/[0.025] px-3 py-2">
          <div>
            <div className="text-xs font-semibold text-zinc-200">Weave Live Synced Lyric</div>
            <div className="text-[11px] text-zinc-400">
              Highlights the active lyric line in the center diagonal band
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={prefs.songtextIncludeLyrics}
            onClick={() =>
              setFullscreenBackdropPrefs({ songtextIncludeLyrics: !prefs.songtextIncludeLyrics })
            }
            className={`relative h-5 w-9 shrink-0 rounded-full transition ${
              prefs.songtextIncludeLyrics ? "bg-violet-500" : "bg-white/15"
            }`}
          >
            <span
              className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition ${
                prefs.songtextIncludeLyrics ? "left-[18px]" : "left-0.5"
              }`}
            />
          </button>
        </div>
      )}

      {prefs.mode === "myxer" && (
        <div className="rounded-xl border border-white/10 bg-white/[0.025] px-3 py-2 text-[11px] text-zinc-300">
          Displays dual animated cassette decks (<strong className="text-white">Deck A</strong>{" "}
          left, <strong className="text-white">Deck B</strong> right) with live album covers,
          BPM-synced reels, and an active crossfade bridge during Myxer / AutoMix transitions.
        </div>
      )}

      {prefs.mode === "color" && (
        <div className="space-y-2 rounded-xl border border-white/10 bg-white/[0.025] p-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-zinc-300">Dual-Color Gradient</span>
            <button
              type="button"
              role="switch"
              aria-checked={prefs.colorUseGradient}
              onClick={() =>
                setFullscreenBackdropPrefs({ colorUseGradient: !prefs.colorUseGradient })
              }
              className={`relative h-5 w-9 shrink-0 rounded-full transition ${
                prefs.colorUseGradient ? "bg-violet-500" : "bg-white/15"
              }`}
            >
              <span
                className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition ${
                  prefs.colorUseGradient ? "left-[18px]" : "left-0.5"
                }`}
              />
            </button>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 text-xs">
              <span className="text-zinc-300">Primary</span>
              <span className="flex items-center gap-2">
                <span className="font-mono text-[10px] uppercase text-zinc-400">
                  {prefs.colorPrimary}
                </span>
                <input
                  type="color"
                  aria-label="Fullscreen primary color"
                  value={prefs.colorPrimary}
                  onChange={(e) => setFullscreenBackdropPrefs({ colorPrimary: e.target.value })}
                  className="h-6 w-7 cursor-pointer rounded border border-white/15 bg-transparent p-0"
                />
              </span>
            </label>
            {prefs.colorUseGradient && (
              <label className="flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 text-xs">
                <span className="text-zinc-300">Secondary</span>
                <span className="flex items-center gap-2">
                  <span className="font-mono text-[10px] uppercase text-zinc-400">
                    {prefs.colorSecondary}
                  </span>
                  <input
                    type="color"
                    aria-label="Fullscreen secondary color"
                    value={prefs.colorSecondary}
                    onChange={(e) =>
                      setFullscreenBackdropPrefs({ colorSecondary: e.target.value })
                    }
                    className="h-6 w-7 cursor-pointer rounded border border-white/15 bg-transparent p-0"
                  />
                </span>
              </label>
            )}
          </div>
        </div>
      )}

      {prefs.mode === "custom" && (
        <div className="space-y-2 rounded-xl border border-white/10 bg-white/[0.025] p-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-zinc-300">Use Main App Background</span>
            <button
              type="button"
              role="switch"
              aria-checked={prefs.customShareMain}
              onClick={() =>
                setFullscreenBackdropPrefs({ customShareMain: !prefs.customShareMain })
              }
              className={`relative h-5 w-9 shrink-0 rounded-full transition ${
                prefs.customShareMain ? "bg-violet-500" : "bg-white/15"
              }`}
            >
              <span
                className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition ${
                  prefs.customShareMain ? "left-[18px]" : "left-0.5"
                }`}
              />
            </button>
          </div>
          {!prefs.customShareMain && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*,video/mp4,video/webm,video/quicktime,.gif,.mkv,.mov"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void handleUploadCustomMedia(file);
                }}
              />
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="url"
                  value={prefs.customMediaUrl.startsWith("data:") ? "" : prefs.customMediaUrl}
                  onChange={(e) =>
                    setFullscreenBackdropPrefs({
                      customMediaUrl: e.target.value.trim(),
                      customMediaKind: /\.(mp4|webm|mov)(\?|$)/i.test(e.target.value)
                        ? "video"
                        : "image",
                    })
                  }
                  placeholder="Paste image/GIF/video URL…"
                  className="min-w-[140px] flex-1 rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-xs text-white placeholder:text-zinc-500 focus:border-violet-400/50 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.06] px-2.5 py-1.5 text-xs font-semibold text-zinc-200 hover:bg-white/[0.12]"
                >
                  <Upload className="h-3.5 w-3.5" />
                  Upload (40 MB)
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Sliders: Brightness, Transparency, Glass Blur (auto-greyed when unsupported) */}
      <div className="grid grid-cols-1 gap-3 rounded-xl border border-white/10 bg-white/[0.025] p-3 sm:grid-cols-3">
        <div
          className={`space-y-1.5 transition-opacity ${caps.brightness ? "" : "opacity-40"}`}
          title={caps.brightness ? undefined : "Brightness is not available for this mode"}
        >
          <div className="flex items-center justify-between text-[11px] font-medium text-zinc-300">
            <span className="inline-flex items-center gap-1.5">
              <Sun className="h-3 w-3 text-zinc-400" />
              Brightness
            </span>
            <span className="tabular-nums text-zinc-400">
              {caps.brightness ? `${Math.round(prefs.brightness * 100)}%` : "N/A"}
            </span>
          </div>
          <input
            type="range"
            aria-label="Fullscreen background brightness"
            disabled={!caps.brightness}
            min={30}
            max={180}
            step={5}
            value={Math.round(prefs.brightness * 100)}
            onChange={(e) =>
              setFullscreenBackdropPrefs({ brightness: Number(e.target.value) / 100 })
            }
            className={`w-full accent-violet-500 ${
              caps.brightness ? "cursor-pointer" : "cursor-not-allowed grayscale"
            }`}
          />
        </div>

        <div
          className={`space-y-1.5 transition-opacity ${caps.transparency ? "" : "opacity-40"}`}
          title={caps.transparency ? undefined : "Transparency is not available for this mode"}
        >
          <div className="flex items-center justify-between text-[11px] font-medium text-zinc-300">
            <span>Transparency</span>
            <span className="tabular-nums text-zinc-400">
              {caps.transparency ? `${Math.round((1 - prefs.intensity) * 100)}%` : "N/A"}
            </span>
          </div>
          <input
            type="range"
            aria-label="Fullscreen background transparency"
            disabled={!caps.transparency}
            min={0}
            max={85}
            step={5}
            value={Math.round((1 - prefs.intensity) * 100)}
            onChange={(e) =>
              setFullscreenBackdropPrefs({ intensity: 1 - Number(e.target.value) / 100 })
            }
            className={`w-full accent-violet-500 ${
              caps.transparency ? "cursor-pointer" : "cursor-not-allowed grayscale"
            }`}
          />
        </div>

        <div
          className={`space-y-1.5 transition-opacity ${caps.blur ? "" : "opacity-40"}`}
          title={caps.blur ? undefined : "Glass Blur is not available for this mode"}
        >
          <div className="flex items-center justify-between text-[11px] font-medium text-zinc-300">
            <span>Glass Blur</span>
            <span className="tabular-nums text-zinc-400">
              {caps.blur ? `${Math.round(prefs.blur)}px` : "N/A"}
            </span>
          </div>
          <input
            type="range"
            aria-label="Fullscreen background glass blur"
            disabled={!caps.blur}
            min={0}
            max={40}
            step={2}
            value={Math.round(prefs.blur)}
            onChange={(e) => setFullscreenBackdropPrefs({ blur: Number(e.target.value) })}
            className={`w-full accent-violet-500 ${
              caps.blur ? "cursor-pointer" : "cursor-not-allowed grayscale"
            }`}
          />
        </div>
      </div>

      {/* 3-Stage Memory & Battery Saver */}
      <div className="space-y-2 rounded-xl border border-white/10 bg-white/[0.025] px-3 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Leaf className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            <span className="text-xs font-semibold text-zinc-200">Memory Saver</span>
          </div>
          <div
            role="radiogroup"
            aria-label="Memory Saver mode"
            className="inline-flex rounded-lg border border-white/10 bg-black/30 p-0.5"
          >
            {(
              [
                { id: "off", label: "Off" },
                { id: "normal", label: "Normal" },
                { id: "heavy", label: "Heavy" },
              ] as Array<{ id: MemorySaverMode; label: string }>
            ).map((opt) => {
              const active = memorySaver.mode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setMemorySaverMode(opt.id)}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition ${
                    active
                      ? opt.id === "off"
                        ? "bg-white/15 text-white"
                        : opt.id === "heavy"
                          ? "bg-emerald-500/30 text-emerald-200"
                          : "bg-violet-500/30 text-violet-100"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
        <div className="text-[11px] text-zinc-400">
          {memorySaver.mode === "off"
            ? "Always keeps background visuals running at full speed."
            : memorySaver.mode === "normal"
              ? "Keeps playing whenever visible on screen (even on a second monitor); pauses when minimized or tab hidden."
              : "Smoothly fades to the lightweight Default background & pauses effects whenever you click off Gamify."}
        </div>
      </div>

      {/* Optional Fullscreen Top-Bar Quick Buttons (opt-in to keep the player bar clean) */}
      {!compact && (
        <div className="space-y-2 rounded-xl border border-white/10 bg-white/[0.025] px-3 py-2.5">
          <div className="text-[11px] font-semibold text-zinc-200">
            Fullscreen Top-Bar Shortcuts (Optional)
          </div>
          <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-zinc-300">
            <span>Show Background / Theme button in Fullscreen top bar</span>
            <input
              type="checkbox"
              checked={prefs.showTopBarBackdropButton}
              onChange={(e) =>
                setFullscreenBackdropPrefs({ showTopBarBackdropButton: e.target.checked })
              }
              className="h-4 w-4 accent-violet-500"
            />
          </label>
          <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-zinc-300">
            <span>Show Visualizer (Waves) button in Fullscreen top bar</span>
            <input
              type="checkbox"
              checked={prefs.showTopBarVisualizerButton}
              onChange={(e) =>
                setFullscreenBackdropPrefs({ showTopBarVisualizerButton: e.target.checked })
              }
              className="h-4 w-4 accent-violet-500"
            />
          </label>
        </div>
      )}
    </div>
  );
}
