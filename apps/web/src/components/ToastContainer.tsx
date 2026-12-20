import { CheckCircle2, Info, RotateCcw, X } from "lucide-react";
import { useToastStore } from "../store/useToastStore";

export function ToastContainer() {
  const toasts = useToastStore((s) => s.toasts);
  const dismissToast = useToastStore((s) => s.dismissToast);

  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed bottom-24 right-4 z-[9990] flex w-full max-w-xs flex-col gap-2 md:bottom-20"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className="pointer-events-auto flex items-center gap-2.5 rounded-xl border border-white/12 bg-[#161722]/95 px-3.5 py-2.5 text-xs text-zinc-100 shadow-2xl shadow-black/70 backdrop-blur-xl animate-[toastIn_180ms_ease-out]"
        >
          {toast.tone === "success" ? (
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
          ) : (
            <Info className="h-4 w-4 shrink-0 text-violet-400" />
          )}

          <div className="min-w-0 flex-1">
            <div className="truncate font-medium text-white">{toast.message}</div>
            {toast.detail && <div className="truncate text-[11px] text-zinc-400">{toast.detail}</div>}
          </div>

          {toast.onUndo && (
            <button
              type="button"
              onClick={() => {
                toast.onUndo?.();
                dismissToast(toast.id);
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-violet-500/20 px-2 py-1 text-[11px] font-semibold text-violet-200 transition hover:bg-violet-500/35"
            >
              <RotateCcw className="h-3 w-3" />
              {toast.undoLabel || "Undo"}
            </button>
          )}

          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => dismissToast(toast.id)}
            className="rounded p-0.5 text-zinc-500 hover:bg-white/10 hover:text-zinc-200"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}
