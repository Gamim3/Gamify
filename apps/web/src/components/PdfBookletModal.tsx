import { useEffect, useState } from "react";
import { AlertTriangle, BookOpen, Download, ExternalLink, Loader2, RefreshCw, X } from "lucide-react";

export interface PdfBookletModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  pdfUrl: string | null;
  fetchHeaders?: Record<string, string>;
  filename?: string;
}

export function PdfBookletModal({
  open,
  onClose,
  title,
  subtitle,
  pdfUrl,
  fetchHeaders,
  filename = "liner-notes.pdf",
}: PdfBookletModalProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);

  // Clean Escape key close
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  // Fetch PDF into a Blob URL so auth headers & sandboxed iframe rendering work cleanly
  useEffect(() => {
    if (!open || !pdfUrl) {
      setBlobUrl(null);
      setError(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    let createdUrl: string | null = null;
    let active = true;

    setLoading(true);
    setError(null);
    setBlobUrl(null);

    void fetch(pdfUrl, {
      method: "GET",
      headers: fetchHeaders,
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`Could not load liner notes (HTTP ${res.status})`);
        }
        const rawBlob = await res.blob();
        const pdfBlob =
          rawBlob.type === "application/pdf"
            ? rawBlob
            : new Blob([rawBlob], { type: "application/pdf" });
        createdUrl = URL.createObjectURL(pdfBlob);
        if (active) {
          setBlobUrl(createdUrl);
        } else {
          URL.revokeObjectURL(createdUrl);
          createdUrl = null;
        }
      })
      .catch((err: unknown) => {
        if (!active || controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Failed to load PDF booklet");
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [open, pdfUrl, fetchHeaders, reloadSeq]);

  if (!open || !pdfUrl) return null;

  const downloadHref = blobUrl ?? pdfUrl;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="pdf-booklet-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] backdrop-blur-md sm:p-5"
    >
      <div className="flex h-[90dvh] w-full max-w-5xl flex-col overflow-hidden rounded-3xl border border-white/[0.11] bg-[#0f1018]/97 shadow-2xl shadow-black/90 backdrop-blur-3xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-white/[0.08] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-violet-500/20 text-violet-300 ring-1 ring-violet-400/25">
              <BookOpen className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 id="pdf-booklet-title" className="truncate text-sm font-bold text-white sm:text-base">
                {title}
              </h2>
              {subtitle && <p className="truncate text-xs text-zinc-400">{subtitle}</p>}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <a
              href={downloadHref}
              download={filename}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.05] px-3 text-xs font-semibold text-zinc-200 transition hover:bg-white/[0.12] hover:text-white"
            >
              <Download className="h-3.5 w-3.5 text-violet-300" />
              <span className="hidden sm:inline">Download PDF</span>
            </a>
            {blobUrl && (
              <a
                href={blobUrl}
                target="_blank"
                rel="noopener noreferrer"
                title="Open PDF in new tab"
                className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.05] px-3 text-xs font-semibold text-zinc-200 transition hover:bg-white/[0.12] hover:text-white"
              >
                <ExternalLink className="h-3.5 w-3.5 text-zinc-300" />
                <span className="hidden sm:inline">Open</span>
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close liner notes booklet"
              className="flex h-9 w-9 items-center justify-center rounded-xl text-zinc-400 transition hover:bg-white/10 hover:text-white"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* Viewer Body */}
        <div className="relative flex-1 bg-zinc-950/90">
          {loading && (
            <div className="flex h-full flex-col items-center justify-center gap-2.5 text-xs text-zinc-400">
              <Loader2 className="h-6 w-6 animate-spin text-violet-400" />
              <span>Loading liner notes PDF…</span>
            </div>
          )}

          {!loading && error && (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/30">
                <AlertTriangle className="h-6 w-6" />
              </div>
              <div className="max-w-md space-y-1">
                <p className="text-sm font-semibold text-white">Unable to preview PDF inline</p>
                <p className="text-xs text-zinc-400">{error}</p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setReloadSeq((n) => n + 1)}
                  className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.06] px-3.5 text-xs font-semibold text-zinc-200 transition hover:bg-white/[0.12]"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Retry
                </button>
                <a
                  href={pdfUrl}
                  download={filename}
                  className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-violet-600 px-4 text-xs font-semibold text-white transition hover:bg-violet-500"
                >
                  <Download className="h-3.5 w-3.5" />
                  Download Fallback
                </a>
              </div>
            </div>
          )}

          {!loading && !error && blobUrl && (
            <iframe
              src={blobUrl}
              sandbox="allow-same-origin"
              title={title}
              className="h-full w-full border-0 bg-white"
            />
          )}
        </div>

        {/* Footer fallback bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.08] bg-black/30 px-5 py-2.5 text-[11px] text-zinc-400">
          <span>Press Esc to close · If your browser blocks inline PDF preview, use Download PDF.</span>
          <a
            href={downloadHref}
            download={filename}
            className="font-semibold text-violet-300 hover:text-violet-200 hover:underline"
          >
            Download {filename}
          </a>
        </div>
      </div>
    </div>
  );
}
