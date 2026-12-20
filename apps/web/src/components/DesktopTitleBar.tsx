import { useEffect, useState } from "react";
import { Copy, Minus, Square, X } from "lucide-react";
import { getNativeBridge } from "../lib/nativeBridge";
import { useEmifyStore } from "../store/useEmifyStore";

export function DesktopTitleBar() {
  const bridge = getNativeBridge();
  const isDesktop = bridge.isDesktop;
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const queue = useEmifyStore((s) => s.queue);
  const queueIndex = useEmifyStore((s) => s.queueIndex);
  const [maximized, setMaximized] = useState(false);

  const titleText = currentTrack
    ? `${isPlaying ? "(Playing)" : "(Paused)"}${
        queue.length > 0 && queueIndex >= 0 ? ` (${queueIndex + 1} / ${queue.length})` : ""
      } ${currentTrack.title} — ${currentTrack.artist} — Gamify`
    : "Gamify";

  useEffect(() => {
    if (!isDesktop) return;
    void bridge.window.setTitle(titleText);
  }, [bridge, isDesktop, titleText]);

  if (!isDesktop) return null;

  const handleDragMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    if (e.detail === 2) {
      void bridge.window.toggleMaximize().then((next) => setMaximized(next));
      return;
    }
    void bridge.window.startDragging();
  };

  return (
    <div
      onMouseDown={handleDragMouseDown}
      style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
      className="z-[90] flex h-8 w-full shrink-0 select-none items-center justify-between border-b border-white/[0.06] bg-[#0a0b11] pl-2.5 text-[11px] text-zinc-300"
    >
      {/* Left: Gamify mini disc icon + Feishin-style live track status */}
      <div className="flex min-w-0 flex-1 items-center gap-2 pr-3">
        <img
          src="/icons/iconlogo.svg"
          alt=""
          draggable={false}
          className="h-4 w-4 shrink-0 rounded-full object-contain invert opacity-90"
        />
        <span className="truncate font-medium tracking-tight text-zinc-300/95">
          {titleText}
        </span>
      </div>

      {/* Right: Clean slim window controls */}
      <div
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        className="flex h-full shrink-0 items-center"
      >
        <button
          type="button"
          aria-label="Minimize window"
          onClick={() => void bridge.window.minimize()}
          className="flex h-full w-10 items-center justify-center text-zinc-400 transition hover:bg-white/[0.08] hover:text-white"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          aria-label={maximized ? "Restore window" : "Maximize window"}
          onClick={() => {
            void bridge.window.toggleMaximize().then((next) => setMaximized(next));
          }}
          className="flex h-full w-10 items-center justify-center text-zinc-400 transition hover:bg-white/[0.08] hover:text-white"
        >
          {maximized ? <Copy className="h-3 w-3" /> : <Square className="h-3 w-3" />}
        </button>
        <button
          type="button"
          aria-label="Close window"
          onClick={() => void bridge.window.close()}
          className="flex h-full w-11 items-center justify-center text-zinc-400 transition hover:bg-rose-600 hover:text-white"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
