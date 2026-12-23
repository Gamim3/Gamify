import { Activity, Disc3, Mic2, Sliders, Sparkles, Speaker, X } from "lucide-react";
import { createPortal } from "react-dom";
import { useEmifyStore } from "../store/useEmifyStore";

/**
 * Roon-inspired Audio Signal Path popover showing the live DSP chain
 * from source codec through ReplayGain, 10-Band GEQ, Karaoke/AutoMix, to Output.
 */
export function SignalPathPopover({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const track = useEmifyStore((s) => s.currentTrack);
  const eq = useEmifyStore((s) => s.eqSettings);
  const transitionMode = useEmifyStore((s) => s.transitionMode);
  const karaokeEnabled = useEmifyStore((s) => s.karaokeEnabled);
  const vocalAttenuation = useEmifyStore((s) => s.vocalAttenuation);
  const activeDeck = useEmifyStore((s) => s.activeDeck);
  const setEqModalOpen = useEmifyStore((s) => s.setEqModalOpen);

  if (!open || !track) return null;

  const isLossless = (track.suffix || "").toLowerCase() === "flac" || (track.suffix || "").toLowerCase() === "wav";
  const qualityBadge = isLossless ? "Lossless" : "High Quality";

  const nodes = [
    {
      icon: Disc3,
      title: "Source",
      detail: `${(track.suffix || "AUDIO").toUpperCase()}${track.bitDepth ? ` · ${track.bitDepth}-bit` : ""}${track.sampleRateHz ? ` / ${(track.sampleRateHz / 1000).toFixed(1)} kHz` : ""}${track.bitrateKbps ? ` · ${track.bitrateKbps} kbps` : ""}`,
      status: track.source === "downloaded" ? "Offline Cache" : track.source === "local_private" ? "Local File" : "Navidrome Stream",
      active: true,
    },
    {
      icon: Activity,
      title: "ReplayGain Leveling",
      detail: eq.replayGain === "off" ? "Bypassed" : `${eq.replayGain.toUpperCase()} normalization`,
      status: eq.replayGain === "off" ? "Off" : "Active",
      active: eq.replayGain !== "off",
    },
    {
      icon: Sliders,
      title: "10-Band Graphic EQ & Preamp",
      detail: eq.enabled ? `Preset: ${eq.preset} (${eq.preampDb >= 0 ? "+" : ""}${eq.preampDb.toFixed(1)} dB)` : "Flat / Bypassed",
      status: eq.enabled ? "DSP Active" : "Bypass",
      active: eq.enabled,
    },
    {
      icon: Sparkles,
      title: "Dual-Deck Transition Engine",
      detail: `Deck ${activeDeck} · ${transitionMode.replace("_", " ").toUpperCase()}${track.bpm ? ` · ${track.bpm} BPM` : ""}`,
      status:
        transitionMode === "myxer"
          ? "Myxer"
          : transitionMode === "auto_mix"
            ? "AutoMix"
            : transitionMode === "gapless"
              ? "Gapless"
              : "Ready",
      active: transitionMode !== "off",
    },
    ...(karaokeEnabled
      ? [
          {
            icon: Mic2,
            title: "Karaoke Vocal Attenuation",
            detail: `Mid/Side center reduction at ${Math.round(vocalAttenuation * 100)}%`,
            status: "Active",
            active: true,
          },
        ]
      : []),
    {
      icon: Speaker,
      title: "Audio Output",
      detail: `Web Audio 32-bit Float Engine · ${eq.playbackSpeed.toFixed(2)}x speed`,
      status: "Live",
      active: true,
    },
  ];

  const modal = (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[9995] flex items-end justify-center bg-black/50 p-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] backdrop-blur-xs sm:p-4 md:items-center"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="max-h-[90dvh] w-full max-w-sm overflow-y-auto rounded-2xl border border-white/15 bg-[#141520] p-4 text-xs shadow-2xl shadow-black/80"
      >
        <div className="mb-3 flex items-center justify-between border-b border-white/[0.08] pb-2.5">
          <div className="flex items-center gap-2">
            <span className={`h-2.5 w-2.5 rounded-full ${isLossless ? "bg-violet-400 shadow-[0_0_8px_rgba(167,139,250,0.8)]" : "bg-sky-400"}`} />
            <div>
              <div className="font-bold text-white">Signal Path · {qualityBadge}</div>
              <div className="max-w-[220px] truncate text-[11px] text-zinc-400">{track.title}</div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="relative space-y-2.5 pl-2">
          <div className="absolute bottom-3 left-[17px] top-3 w-px bg-gradient-to-b from-violet-500/60 via-violet-400/30 to-emerald-400/50" />
          {nodes.map((node) => {
            const Icon = node.icon;
            return (
              <div key={node.title} className="relative flex items-start gap-3">
                <div
                  className={`relative z-10 flex h-5 w-5 shrink-0 items-center justify-center rounded-full ring-2 ring-[#141520] ${
                    node.active
                      ? "bg-violet-500/25 text-violet-300"
                      : "bg-white/[0.06] text-zinc-500"
                  }`}
                >
                  <Icon className="h-3 w-3" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-zinc-100">{node.title}</span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        node.active ? "bg-violet-500/15 text-violet-300" : "bg-white/[0.05] text-zinc-500"
                      }`}
                    >
                      {node.status}
                    </span>
                  </div>
                  <div className="text-[11px] text-zinc-400">{node.detail}</div>
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-4 flex justify-end border-t border-white/[0.08] pt-3">
          <button
            type="button"
            onClick={() => {
              onClose();
              setEqModalOpen(true);
            }}
            className="rounded-lg bg-violet-600/20 px-3 py-1.5 text-[11px] font-semibold text-violet-200 transition hover:bg-violet-600/35"
          >
            Open DSP &amp; Equalizer
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}
