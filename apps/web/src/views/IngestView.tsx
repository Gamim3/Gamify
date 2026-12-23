import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Compass,
  FileAudio,
  Loader2,
  RefreshCw,
  Sparkles,
  XCircle,
} from "lucide-react";
import { DeepMixesPanel } from "../components/DeepMixesPanel";
import { DiscoverMixesSection } from "../components/DiscoverMixesSection";
import { DiscoverReleasesSection } from "../components/DiscoverReleasesSection";
import { SonicAdventureModal } from "../components/SonicAdventureModal";
import { useEmifyStore } from "../store/useEmifyStore";

export function IngestView() {
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const ingestJobs = useEmifyStore((s) => s.ingestJobs);
  const uploadFileToCompanion = useEmifyStore((s) => s.uploadFileToCompanion);
  const refreshCompanionData = useEmifyStore((s) => s.refreshCompanionData);
  const cancelIngestJob = useEmifyStore((s) => s.cancelIngestJob);
  const cancelAllIngestJobs = useEmifyStore((s) => s.cancelAllIngestJobs);
  const setServerModalOpen = useEmifyStore((s) => s.setServerModalOpen);

  const [isDragging, setIsDragging] = useState(false);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [ingestError, setIngestError] = useState<string | null>(null);
  const [ingestNotice, setIngestNotice] = useState<string | null>(null);
  const [jobFilter, setJobFilter] = useState<"all" | "active" | "completed" | "failed">("all");
  const [sectionTab, setSectionTab] = useState<"for_you" | "releases" | "sonic_lab" | "ingest">(
    "for_you"
  );
  const [adventureOpen, setAdventureOpen] = useState(false);
  const uploadInputRef = useRef<HTMLInputElement>(null);

  // Poll live Companion jobs every 4s while connected
  useEffect(() => {
    if (!companionConnected) return;
    refreshCompanionData();
    const id = window.setInterval(() => refreshCompanionData(), 4000);
    return () => window.clearInterval(id);
  }, [companionConnected, refreshCompanionData]);

  const handleFilesUpload = async (files: FileList | null) => {
    if (!files?.length) return;
    setIngestError(null);
    setIngestNotice(null);
    setUploadingFiles(true);
    try {
      const list = Array.from(files);
      for (const file of list) {
        await uploadFileToCompanion(file);
      }
      setIngestNotice(`Uploaded ${list.length} file${list.length === 1 ? "" : "s"}.`);
    } catch (err) {
      setIngestError(err instanceof Error ? err.message : "Failed to upload audio file.");
    } finally {
      setUploadingFiles(false);
    }
  };

  const visibleJobs = useMemo(() => {
    if (jobFilter === "all") return ingestJobs;
    if (jobFilter === "completed") return ingestJobs.filter((j) => j.status === "completed");
    if (jobFilter === "failed") return ingestJobs.filter((j) => j.status === "failed");
    return ingestJobs.filter((j) => j.status !== "completed" && j.status !== "failed");
  }, [ingestJobs, jobFilter]);

  const hasFinishedJobs = ingestJobs.some(
    (j) => j.status === "completed" || j.status === "failed"
  );
  const hasActiveJobs = ingestJobs.some(
    (j) => j.status !== "completed" && j.status !== "failed"
  );

  const clearFinishedJobs = () => {
    useEmifyStore.setState((s) => ({
      ingestJobs: s.ingestJobs.filter(
        (j) => j.status !== "completed" && j.status !== "failed"
      ),
    }));
  };

  return (
    <div className="min-w-0 space-y-6 pb-8">
      {/* Clean 4-Tab Discover Header (scrolls naturally with content, no floating overlay) */}
      <div className="rounded-2xl border border-white/[0.07] bg-white/[0.03] px-3.5 py-3 backdrop-blur-xl sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-violet-500/20 text-violet-300 ring-1 ring-violet-400/30">
              <Compass className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg font-bold tracking-tight text-white">Discover</h1>
              <p className="truncate text-[11px] text-zinc-400">
                Flow-powered daily mixes, new releases, sonic adventures &amp; local upload
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {companionConnected && (
              <button
                type="button"
                onClick={() => refreshCompanionData()}
                className="flex h-8 w-8 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.05] text-zinc-300 transition hover:bg-white/[0.1]"
                title="Refresh Gamify Link jobs"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setServerModalOpen(true)}
              className={`inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[11px] font-semibold ${
                companionConnected
                  ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30"
                  : "bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  companionConnected ? "bg-emerald-400" : "bg-amber-400"
                }`}
              />
              <span className="truncate">
                {companionConnected ? "Connect Online" : "Configure Connect"}
              </span>
            </button>
          </div>
        </div>

        {/* 4-Tab Navigation Bar */}
        <div
          role="tablist"
          aria-label="Discover sections"
          className="mt-3 grid grid-cols-2 gap-1.5 rounded-xl border border-white/[0.07] bg-black/30 p-1 sm:grid-cols-4"
        >
          {(
            [
              ["for_you", "For You & Mixes"],
              ["releases", "New Releases"],
              ["sonic_lab", "Sonic Lab"],
              ["ingest", "Local Upload"],
            ] as const
          ).map(([id, label]) => {
            const active = sectionTab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`discover-tab-${id}`}
                onClick={() => setSectionTab(id)}
                className={`truncate rounded-lg px-2.5 py-1.5 text-xs font-semibold transition ${
                  active
                    ? "bg-violet-500/25 text-white ring-1 ring-violet-400/40"
                    : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Tab 1: For You & Daily Mixes */}
      {sectionTab === "for_you" && <DiscoverMixesSection />}

      {/* Tab 2: New Releases */}
      {sectionTab === "releases" && (
        <DiscoverReleasesSection
          expanded
          onOpenMore={() => setSectionTab("releases")}
          onBack={() => setSectionTab("for_you")}
        />
      )}

      {/* Tab 3: Sonic Lab (Multi-Stop Sonic Adventure + Custom Tunable Radio) */}
      {sectionTab === "sonic_lab" && (
        <div className="space-y-4">
          <section className="glass-panel relative overflow-hidden rounded-2xl border border-violet-400/25 bg-gradient-to-r from-violet-500/[0.12] via-fuchsia-500/[0.08] to-sky-500/[0.08] p-4">
            <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500/30 to-fuchsia-500/30 text-violet-200 shadow-inner">
                  <Compass className="h-5 w-5" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-bold text-white">Multi-Stop Bridge Path</h2>
                    <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/20 px-2 py-0.5 text-[10px] font-semibold text-violet-200">
                      <Sparkles className="h-2.5 w-2.5" />
                      2–4 Waypoints
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-zinc-300">
                    Chart a custom journey across your library with smooth BPM, energy, genre &amp;
                    Camelot harmonic transitions between every stop.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setAdventureOpen(true)}
                className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full bg-gradient-to-r from-violet-500 to-fuchsia-500 px-4 text-xs font-semibold text-white shadow-lg shadow-violet-500/25 transition hover:brightness-110"
              >
                <Compass className="h-3.5 w-3.5" />
                Plan Adventure
              </button>
            </div>
          </section>
          <DeepMixesPanel />
        </div>
      )}

      {/* Tab 4: Direct Local Upload */}
      {sectionTab === "ingest" && (
        <div className="space-y-4">
          {!companionConnected && (
            <div className="rounded-xl border border-amber-400/20 bg-amber-500/[0.07] px-4 py-2.5 text-xs text-amber-200">
              Preview Mode: Gamify Link is not connected. Submissions simulate pipeline status
              locally until a Gamify Link URL is configured.
            </div>
          )}

          {ingestError && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-xl border border-amber-400/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200"
            >
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-300" />
              <span>{ingestError}</span>
            </div>
          )}

          {ingestNotice && (
            <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
              {ingestNotice}
            </div>
          )}

          {/* Direct File Upload Dropzone */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              void handleFilesUpload(e.dataTransfer.files);
            }}
            onClick={() => uploadInputRef.current?.click()}
            className={`glass-panel flex cursor-pointer flex-col items-center justify-center rounded-2xl border-dashed p-6 text-center transition ${
              isDragging
                ? "border-violet-400 bg-violet-500/10"
                : "border-white/15 hover:border-violet-500/45 hover:bg-white/[0.04]"
            }`}
          >
            <input
              ref={uploadInputRef}
              type="file"
              multiple
              accept="audio/*,.flac,.opus,.mp3,.m4a,.ogg,.wav"
              className="hidden"
              onChange={(e) => {
                void handleFilesUpload(e.target.files);
                e.target.value = "";
              }}
            />
            <div className="mb-2 flex h-10 w-10 items-center justify-center rounded-xl bg-violet-500/15 text-violet-400">
              {uploadingFiles ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <FileAudio className="h-5 w-5" />
              )}
            </div>
            <div className="text-sm font-semibold text-white">
              {uploadingFiles ? "Uploading Audio…" : "Direct Local Upload to Navidrome"}
            </div>
            <p className="mt-1 text-xs text-zinc-400">
              Drop FLAC, Opus, MP3, or M4A files here — auto-organized &amp; scanned remotely
            </p>
          </div>

          {/* Upload Pipeline Queue */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-500">
                Upload Pipeline Activity ({visibleJobs.length})
              </h2>
              <div className="flex flex-wrap items-center gap-1.5">
                {(["all", "active", "completed", "failed"] as const).map((status) => (
                  <button
                    key={status}
                    type="button"
                    onClick={() => setJobFilter(status)}
                    className={`rounded-md px-2.5 py-1 text-[11px] font-medium capitalize transition ${
                      jobFilter === status
                        ? "border border-violet-500/45 bg-violet-500/20 text-violet-200"
                        : "border border-white/[0.06] bg-white/[0.04] text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {status}
                  </button>
                ))}
                {hasActiveJobs && (
                  <button
                    type="button"
                    onClick={() => void cancelAllIngestJobs()}
                    className="inline-flex items-center gap-1 rounded-md border border-rose-500/35 bg-rose-500/15 px-2.5 py-1 text-[11px] font-semibold text-rose-200 transition hover:bg-rose-500/25"
                  >
                    <XCircle className="h-3 w-3" />
                    Cancel All
                  </button>
                )}
                {hasFinishedJobs && (
                  <button
                    type="button"
                    onClick={clearFinishedJobs}
                    className="rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-zinc-300 hover:bg-white/[0.1]"
                  >
                    Clear Finished
                  </button>
                )}
              </div>
            </div>

            <div className="space-y-2">
              {visibleJobs.map((job) => (
                <div
                  key={job.id}
                  data-testid="ingest-job-row"
                  className="glass-card flex flex-col justify-between gap-3 rounded-xl px-4 py-3 sm:flex-row sm:items-center"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-bold uppercase text-zinc-200">
                        {job.kind}
                      </span>
                      <span className="truncate text-xs font-semibold text-white">
                        {job.sourceLabel}
                      </span>
                    </div>
                    <div className="mt-1 text-[11px] text-zinc-400">
                      {job.createdAt} · Status:{" "}
                      <span
                        className={`capitalize ${
                          job.status === "failed"
                            ? "font-semibold text-amber-300"
                            : "text-zinc-200"
                        }`}
                      >
                        {job.status}
                      </span>
                      {job.error && <span className="ml-2 text-amber-300">({job.error})</span>}
                    </div>
                  </div>

                  <div className="flex items-center gap-3">
                    {job.status === "failed" ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-300">
                        <AlertTriangle className="h-3.5 w-3.5" />
                        Failed
                      </span>
                    ) : (
                      <>
                        <div className="h-1.5 w-28 overflow-hidden rounded-full bg-white/10">
                          <div
                            className={`h-full rounded-full ${
                              job.status === "completed" ? "bg-emerald-400" : "bg-violet-500"
                            }`}
                            style={{ width: `${job.progressPct}%` }}
                          />
                        </div>
                        {job.status === "completed" ? (
                          <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                        ) : (
                          <>
                            <span className="w-8 text-right text-xs tabular-nums text-zinc-300">
                              {job.progressPct}%
                            </span>
                            <button
                              type="button"
                              onClick={() => void cancelIngestJob(job.id)}
                              title="Cancel upload"
                              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/15 px-2.5 py-1 text-[11px] font-semibold text-rose-200 transition hover:bg-rose-500/25"
                            >
                              <XCircle className="h-3 w-3" />
                              Cancel
                            </button>
                          </>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ))}

              {visibleJobs.length === 0 && (
                <div className="glass-panel rounded-xl px-6 py-10 text-center text-xs text-zinc-400">
                  No upload jobs in this view. Drop audio files above to upload to Navidrome.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      <SonicAdventureModal open={adventureOpen} onClose={() => setAdventureOpen(false)} />
    </div>
  );
}
