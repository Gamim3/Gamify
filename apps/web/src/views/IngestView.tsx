import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  CloudDownload,
  CloudUpload,
  Compass,
  ExternalLink,
  FileAudio,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  XCircle,
  Youtube,
} from "lucide-react";
import { DeepMixesPanel } from "../components/DeepMixesPanel";
import { DiscoverMixesSection } from "../components/DiscoverMixesSection";
import { DiscoverReleasesSection } from "../components/DiscoverReleasesSection";
import { SonicAdventureModal } from "../components/SonicAdventureModal";
import { searchSpotiDrome } from "../lib/spotidromeClient";
import { useEmifyStore } from "../store/useEmifyStore";

const FORMATS = ["opus", "flac", "mp3", "m4a"] as const;

interface YoutubeSearchItem {
  url: string;
  title: string;
  uploader?: string | null;
  durationSec?: number | null;
  thumbnail?: string | null;
  kind?: string;
}

function formatDurationSec(sec?: number | null): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return "";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export function IngestView() {
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const spotidromeConfig = useEmifyStore((s) => s.spotidromeConfig);
  const spotidromeActive = spotidromeConfig.enabled && Boolean(spotidromeConfig.url.trim());
  const ingestJobs = useEmifyStore((s) => s.ingestJobs);
  const subscriptions = useEmifyStore((s) => s.subscriptions);
  const queueYoutubeIngest = useEmifyStore((s) => s.queueYoutubeIngest);
  const uploadFileToCompanion = useEmifyStore((s) => s.uploadFileToCompanion);
  const refreshCompanionData = useEmifyStore((s) => s.refreshCompanionData);
  const deleteSubscription = useEmifyStore((s) => s.deleteSubscription);
  const cancelIngestJob = useEmifyStore((s) => s.cancelIngestJob);
  const cancelAllIngestJobs = useEmifyStore((s) => s.cancelAllIngestJobs);
  const setServerModalOpen = useEmifyStore((s) => s.setServerModalOpen);

  const [url, setUrl] = useState("");
  const [autoSync, setAutoSync] = useState(true);
  const [format, setFormat] = useState<(typeof FORMATS)[number]>("opus");
  const [isDragging, setIsDragging] = useState(false);
  const [submittingUrl, setSubmittingUrl] = useState(false);
  const [searchingYoutube, setSearchingYoutube] = useState(false);
  const [ytSearchKind, setYtSearchKind] = useState<"songs" | "albums">("songs");
  const [youtubeResults, setYoutubeResults] = useState<YoutubeSearchItem[]>([]);
  const [queuedResultUrls, setQueuedResultUrls] = useState<Record<string, "loading" | "done">>({});
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [ingestError, setIngestError] = useState<string | null>(null);
  const [ingestNotice, setIngestNotice] = useState<string | null>(null);
  const [jobFilter, setJobFilter] = useState<"all" | "active" | "completed" | "failed">("all");
  const [sectionTab, setSectionTab] = useState<"for_you" | "releases" | "sonic_lab" | "ingest">("for_you");
  const [adventureOpen, setAdventureOpen] = useState(false);
  const uploadInputRef = useRef<HTMLInputElement>(null);

  const isDirectUrl = /^https?:\/\//i.test(url.trim());

  // Handle Android Share Sheet / gamify://ingest?url=... deep-link prefill
  useEffect(() => {
    const applyPrefill = (prefillUrl?: string) => {
      const cleaned = prefillUrl?.trim();
      if (!cleaned) return;
      setUrl(cleaned);
      setSectionTab("ingest");
    };
    if (typeof window !== "undefined" && window.__GAMIFY_PENDING_INGEST_URL__) {
      applyPrefill(window.__GAMIFY_PENDING_INGEST_URL__);
      window.__GAMIFY_PENDING_INGEST_URL__ = undefined;
    }
    const onPrefill = (e: Event) => {
      const custom = e as CustomEvent<{ url?: string }>;
      applyPrefill(custom.detail?.url);
      if (typeof window !== "undefined") {
        window.__GAMIFY_PENDING_INGEST_URL__ = undefined;
      }
    };
    window.addEventListener("gamify:ingest-prefill", onPrefill);
    return () => window.removeEventListener("gamify:ingest-prefill", onPrefill);
  }, []);

  // Poll live Companion jobs every 4s while on the Ingest tab
  useEffect(() => {
    if (!companionConnected) return;
    refreshCompanionData();
    const id = window.setInterval(() => refreshCompanionData(), 4000);
    return () => window.clearInterval(id);
  }, [companionConnected, refreshCompanionData]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = url.trim();
    if (!trimmed) {
      setIngestError("Search for an artist, track, or album — or paste a YouTube URL.");
      return;
    }

    setIngestError(null);
    setIngestNotice(null);

    // Direct http(s) URL -> queue immediately via Yubal
    if (/^https?:\/\//i.test(trimmed)) {
      setSubmittingUrl(true);
      try {
        await queueYoutubeIngest(trimmed, autoSync, format);
        setUrl("");
        setIngestNotice(
          spotidromeActive
            ? "Queued download job on SpotiDrome."
            : companionConnected
              ? "Queued ingest job on Gamify Link."
              : "Added simulated preview job (Gamify Link offline)."
        );
      } catch (err) {
        setIngestError(err instanceof Error ? err.message : "Failed to queue ingest job.");
      } finally {
        setSubmittingUrl(false);
      }
      return;
    }

    // Optional SpotiDrome search backend (when enabled in Settings)
    if (spotidromeActive) {
      setSearchingYoutube(true);
      try {
        const res = await searchSpotiDrome(spotidromeConfig, trimmed, 12);
        const mapped: YoutubeSearchItem[] =
          ytSearchKind === "albums"
            ? (res.albums ?? []).map((a) => ({
                url:
                  a.url ||
                  (a.browseId || a.browse_id
                    ? `https://music.youtube.com/browse/${a.browseId || a.browse_id}`
                    : ""),
                title: a.title,
                uploader: a.artist || null,
                thumbnail: a.thumbnail || null,
                kind: "album",
              })).filter((x) => Boolean(x.url))
            : [...(res.songs ?? []), ...(res.videos ?? [])].map((s) => {
                const vid = s.videoId || s.video_id || "";
                return {
                  url: s.url || (vid ? `https://music.youtube.com/watch?v=${vid}` : ""),
                  title: s.title,
                  uploader: s.artist || s.artists || null,
                  durationSec: typeof s.duration_sec === "number" ? s.duration_sec : null,
                  thumbnail: s.thumbnail || null,
                  kind: "song",
                };
              }).filter((x) => Boolean(x.url));
        setYoutubeResults(mapped);
        if (!mapped.length) {
          setIngestNotice(`No SpotiDrome ${ytSearchKind} found for "${trimmed}".`);
        }
      } catch (err) {
        setIngestError(err instanceof Error ? err.message : "SpotiDrome search failed.");
      } finally {
        setSearchingYoutube(false);
      }
      return;
    }

    // Otherwise -> YouTube search via Gamify Connect
    setIngestError(
      "External media downloaders are disabled in public Gamify builds. Use Local Audio File Upload below for your own files."
    );
    return;
  };

  const handleDownloadSearchResult = async (item: YoutubeSearchItem) => {
    setQueuedResultUrls((prev) => ({ ...prev, [item.url]: "loading" }));
    setIngestError(null);
    try {
      await queueYoutubeIngest(item.url, false, format);
      setQueuedResultUrls((prev) => ({ ...prev, [item.url]: "done" }));
      setIngestNotice(
        spotidromeActive
          ? `Queued "${item.title}" on SpotiDrome.`
          : `Queued "${item.title}" via Yubal (${format.toUpperCase()}).`
      );
    } catch (err) {
      setIngestError(err instanceof Error ? err.message : "Failed to queue download.");
      setQueuedResultUrls((prev) => {
        const copy = { ...prev };
        delete copy[item.url];
        return copy;
      });
    }
  };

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
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-violet-500/20 text-violet-300 ring-1 ring-violet-400/30">
              <Compass className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg font-bold tracking-tight text-white">Discover</h1>
              <p className="truncate text-[11px] text-zinc-400">
                Flow-powered daily mixes, new releases, sonic adventures &amp; ingest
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
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${companionConnected ? "bg-emerald-400" : "bg-amber-400"}`} />
              <span className="truncate">{companionConnected ? "Connect Online" : "Configure Connect"}</span>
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
              ["ingest", "Ingest & Uploads"],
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
          format={format}
          onFormatChange={setFormat}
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
                    Chart a custom journey across your library with smooth BPM, energy, genre &amp; Camelot harmonic transitions between every stop.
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

      {/* Tab 4: Ingest & Uploads */}
      {sectionTab === "ingest" && (
        <div className="space-y-4">

          {!companionConnected && (
        <div className="rounded-xl border border-amber-400/20 bg-amber-500/[0.07] px-4 py-2.5 text-xs text-amber-200">
          Preview Mode: Gamify Link is not connected. Submissions simulate pipeline status locally until a Gamify Link URL is configured.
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

      {/* Top Grid: Yubal YouTube Downloader + Direct Audio Uploader */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <form onSubmit={handleSubmit} className="glass-panel min-w-0 space-y-4 rounded-2xl p-5 lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2 text-sm font-bold text-white">
              <Youtube className="h-4 w-4 shrink-0 text-rose-400" />
              <span className="truncate">YouTube Music Search &amp; Yubal</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="flex items-center rounded-lg bg-white/[0.05] p-0.5 text-[10px] font-semibold">
                {(["songs", "albums"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setYtSearchKind(k)}
                    className={`rounded px-2 py-0.5 capitalize transition ${
                      ytSearchKind === k
                        ? "bg-white text-black"
                        : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {k}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1 rounded-lg bg-white/[0.05] p-0.5">
                {FORMATS.map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    onClick={() => setFormat(fmt)}
                    className={`min-h-[44px] min-w-[44px] rounded px-2 py-0.5 font-mono text-[10px] uppercase transition xl:min-h-[26px] xl:min-w-0 ${
                      format === fmt ? "bg-violet-500/25 text-violet-200" : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {fmt}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-2.5 sm:flex-row">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
              <input
                type="text"
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder={`Search YouTube Music ${ytSearchKind} by artist or title — or paste a URL…`}
                aria-label="Search YouTube Music or paste URL"
                className="min-h-[44px] w-full min-w-0 rounded-xl border border-white/10 bg-white/5 py-2.5 pl-9 pr-3 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-500/60"
              />
            </div>
            <button
              type="submit"
              disabled={submittingUrl || searchingYoutube}
              className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-2 rounded-xl bg-violet-600 px-5 py-2.5 text-xs font-semibold text-white shadow-lg shadow-violet-600/20 transition hover:bg-violet-500 disabled:opacity-60"
            >
              {submittingUrl || searchingYoutube ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : isDirectUrl ? (
                <CloudUpload className="h-4 w-4" />
              ) : (
                <Search className="h-4 w-4" />
              )}
              {submittingUrl
                ? "Queuing…"
                : searchingYoutube
                  ? "Searching…"
                  : isDirectUrl
                    ? "Download & Tag"
                    : "Search YT Music"}
            </button>
          </div>

          {/* Inline YouTube Music Search Results */}
          {youtubeResults.length > 0 && (
            <div className="max-h-72 space-y-1.5 overflow-y-auto rounded-xl border border-white/[0.07] bg-black/25 p-2">
              <div className="flex items-center justify-between px-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                <span>YouTube Music Results ({youtubeResults.length})</span>
                <button
                  type="button"
                  onClick={() => setYoutubeResults([])}
                  className="text-zinc-500 hover:text-zinc-200"
                >
                  Clear
                </button>
              </div>
              {youtubeResults.map((item) => {
                const st = queuedResultUrls[item.url];
                return (
                  <div
                    key={item.url}
                    className="flex items-center gap-2.5 rounded-lg bg-white/[0.03] p-1.5 transition hover:bg-white/[0.07]"
                  >
                    {item.thumbnail ? (
                      <img
                        src={item.thumbnail}
                        alt=""
                        loading="lazy"
                        className="h-10 w-10 shrink-0 rounded-lg object-cover ring-1 ring-white/10"
                      />
                    ) : (
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-white/[0.06] text-zinc-500">
                        <Youtube className="h-4 w-4" />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-semibold text-white" title={item.title}>
                        {item.title}
                      </div>
                      <div className="flex items-center gap-2 truncate text-[10px] text-zinc-400">
                        {item.uploader && <span className="truncate">{item.uploader}</span>}
                        {item.durationSec ? (
                          <span className="shrink-0 font-mono text-zinc-500">
                            {formatDurationSec(item.durationSec)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <a
                      href={item.url}
                      target="_blank"
                      rel="noreferrer"
                      title="Open on YouTube"
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/[0.04] text-zinc-400 hover:bg-white/[0.1] hover:text-white"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </a>
                    <button
                      type="button"
                      disabled={st === "loading" || st === "done"}
                      onClick={() => void handleDownloadSearchResult(item)}
                      className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-3 text-[11px] font-semibold transition ${
                        st === "done"
                          ? "border border-emerald-500/35 bg-emerald-500/20 text-emerald-200"
                          : "bg-violet-500 text-white hover:bg-violet-400 disabled:opacity-60"
                      }`}
                    >
                      {st === "loading" ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : st === "done" ? (
                        <Check className="h-3 w-3" />
                      ) : (
                        <CloudDownload className="h-3 w-3" />
                      )}
                      {st === "done" ? "Queued" : "Download"}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
            <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={autoSync}
                onChange={(e) => setAutoSync(e.target.checked)}
                className="h-4 w-4 rounded accent-violet-500"
              />
              <span>Auto-sync playlist every 6h (Yubal mode)</span>
            </label>
            <span className="inline-flex items-center gap-1 text-[11px] text-zinc-500">
              <Sparkles className="h-3 w-3 text-violet-400" />
              <code>Artist/Year - Album/</code> + <code>.lrc</code>
            </span>
          </div>
        </form>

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
          className={`glass-panel flex cursor-pointer flex-col items-center justify-center rounded-2xl border-dashed p-5 text-center transition lg:col-span-5 ${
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
            {uploadingFiles ? "Uploading Audio…" : "Direct Upload to Navidrome"}
          </div>
          <p className="mt-1 text-xs text-zinc-400">
            Drop FLAC, Opus, MP3, or M4A files here — auto-organized &amp; scanned remotely
          </p>
        </div>
      </div>

      {/* Active Playlist Subscriptions */}
      {subscriptions.length > 0 && (
        <div className="space-y-2.5">
          <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-500">
            Auto-Synced Playlist Subscriptions ({subscriptions.length})
          </h2>
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            {subscriptions.map((sub) => (
              <div
                key={sub.id}
                className="glass-card flex items-center justify-between gap-3 rounded-xl px-4 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-semibold text-zinc-100">{sub.url}</div>
                  <div className="mt-0.5 text-[11px] text-zinc-500">
                    Format: <span className="uppercase text-zinc-300">{sub.format}</span> · Every{" "}
                    {Math.round(sub.intervalMins / 60)}h
                    {sub.lastSyncedAt ? ` · Last sync: ${sub.lastSyncedAt}` : ""}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => deleteSubscription(sub.id)}
                  title="Remove subscription"
                  className="rounded-lg p-1.5 text-zinc-500 hover:bg-white/10 hover:text-zinc-200"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Ingestion Queue */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-500">
            Ingestion Pipeline Activity ({visibleJobs.length})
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
                  {job.autoSync && (
                    <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-sky-300">
                      Auto-Sync
                    </span>
                  )}
                  <span className="truncate text-xs font-semibold text-white">{job.sourceLabel}</span>
                </div>
                <div className="mt-1 text-[11px] text-zinc-400">
                  {job.createdAt} · Status:{" "}
                  <span
                    className={`capitalize ${
                      job.status === "failed" ? "text-amber-300 font-semibold" : "text-zinc-200"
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
                          title="Cancel download"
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
              No ingest jobs in this view. Paste a YouTube Music URL or drop audio files above to start.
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
