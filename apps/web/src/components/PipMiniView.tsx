import { Music } from "lucide-react";
import { useEmifyStore } from "../store/useEmifyStore";

/**
 * Full-bleed compact Picture-in-Picture view displayed when Android enters PiP mode.
 * Transport controls (Prev / Play-Pause / Next) are rendered natively by Android
 * via PictureInPictureParams RemoteActions wired directly to GamifyMediaLibraryService.
 */
export function PipMiniView() {
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const isPlaying = useEmifyStore((s) => s.isPlaying);

  return (
    <div
      data-testid="pip-mini-view"
      className="fixed inset-0 z-[9999] flex items-center gap-3 overflow-hidden bg-slate-950 p-3 text-slate-50 select-none"
    >
      <div className="relative h-16 w-16 shrink-0 overflow-hidden rounded-xl bg-slate-800 shadow-lg">
        {currentTrack?.coverArtUrl ? (
          <img
            src={currentTrack.coverArtUrl}
            alt={currentTrack.title}
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-violet-400">
            <Music className="h-7 w-7" />
          </div>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold leading-tight">
          {currentTrack?.title ?? "Gamify"}
        </p>
        <p className="mt-0.5 truncate text-xs text-slate-400">
          {currentTrack?.artist ?? "Paused"}
        </p>
        <div className="mt-1.5 flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wider text-violet-300">
          <span
            className={`inline-block h-1.5 w-1.5 rounded-full ${
              isPlaying ? "animate-pulse bg-violet-400" : "bg-slate-500"
            }`}
          />
          {isPlaying ? "Playing" : "Paused"}
        </div>
      </div>
    </div>
  );
}
