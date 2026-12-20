import { CheckCircle2, Database, Download, Loader2, Trash2 } from "lucide-react";
import { isAbortError } from "../store/slices/offlineSlice";
import { useEmifyStore } from "../store/useEmifyStore";
import type { Track } from "../types/music";

export interface OfflineStatusControlProps {
  track: Track;
  isOffline: boolean;
  isManual: boolean;
  isDownloading?: boolean;
  /** When true, stops click event propagation (useful inside clickable table rows). */
  stopPropagation?: boolean;
  /** Show an inline Pin-to-Download icon beside a Cached track on sm+ viewports. */
  showPinButtonWhenCached?: boolean;
  /** Optional custom tooltip title for the remote Download button. */
  downloadTitle?: string;
}

/**
 * Unified Cached vs. Downloaded status indicator + 1-click quick remove / download control.
 * - Downloaded (manual / pinned): Emerald CheckCircle2 -> swaps to Rose Trash2 on hover for 1-click removal.
 * - Cached (auto pre-cache): Sky Database -> swaps to Rose Trash2 on hover for 1-click cache removal,
 *   plus optional quick Pin-to-Downloaded button.
 * - Not offline: Zinc Download button -> pins as permanent Download.
 */
export function OfflineStatusControl({
  track,
  isOffline,
  isManual,
  isDownloading = false,
  stopPropagation = false,
  showPinButtonWhenCached = true,
  downloadTitle = "Download Offline",
}: OfflineStatusControlProps) {
  const downloadTrackOffline = useEmifyStore((s) => s.downloadTrackOffline);
  const removeOfflineDownload = useEmifyStore((s) => s.removeOfflineDownload);

  if (track.source === "local_private") {
    return null;
  }

  const maybeStop = (e: React.MouseEvent) => {
    if (stopPropagation) e.stopPropagation();
  };

  if (isOffline && isManual) {
    return (
      <button
        type="button"
        onClick={(e) => {
          maybeStop(e);
          void removeOfflineDownload(track.id).catch(() => {});
        }}
        aria-label={`Remove ${track.title} from Downloaded`}
        title="Downloaded (Pinned) — Click to remove from Downloads"
        data-offline-state="downloaded"
        className="group/offline rounded p-1 text-emerald-400 transition hover:bg-rose-500/15 hover:text-rose-300"
      >
        <CheckCircle2 className="h-3.5 w-3.5 group-hover/offline:hidden" />
        <Trash2 className="hidden h-3.5 w-3.5 group-hover/offline:block" />
      </button>
    );
  }

  if (isOffline && !isManual) {
    return (
      <span className="inline-flex items-center gap-0.5">
        <button
          type="button"
          onClick={(e) => {
            maybeStop(e);
            void removeOfflineDownload(track.id).catch(() => {});
          }}
          aria-label={`Remove ${track.title} from Cache`}
          title="Cached (Auto Pre-Cache) — Click to remove from cache"
          data-offline-state="cached"
          className="group/offline rounded p-1 text-sky-400 transition hover:bg-rose-500/15 hover:text-rose-300"
        >
          <Database className="h-3.5 w-3.5 group-hover/offline:hidden" />
          <Trash2 className="hidden h-3.5 w-3.5 group-hover/offline:block" />
        </button>
        {showPinButtonWhenCached && (
          <button
            type="button"
            onClick={(e) => {
              maybeStop(e);
              void downloadTrackOffline(track, undefined, { origin: "manual" }).catch((err) => {
                if (!isAbortError(err)) {
                  // handled via store
                }
              });
            }}
            disabled={isDownloading}
            aria-label={`Download and pin ${track.title}`}
            title="Pin as Permanent Download (exempt from cache auto-eviction)"
            className="hidden rounded p-1 text-zinc-400 transition hover:bg-white/10 hover:text-emerald-300 disabled:opacity-50 sm:inline-flex"
          >
            {isDownloading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-400" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
          </button>
        )}
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={(e) => {
        maybeStop(e);
        void downloadTrackOffline(track, undefined, { origin: "manual" }).catch((err) => {
          if (!isAbortError(err)) {
            // handled via store
          }
        });
      }}
      disabled={isDownloading}
      aria-label={`Download ${track.title} for offline playback`}
      title={downloadTitle}
      data-offline-state="remote"
      className="rounded p-1 text-zinc-400 transition hover:bg-white/10 hover:text-emerald-300 disabled:opacity-50"
    >
      {isDownloading ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-400" />
      ) : (
        <Download className="h-3.5 w-3.5" />
      )}
    </button>
  );
}
