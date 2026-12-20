import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Activity, AlertTriangle, Check, Image, Loader2, Save, Tag, X } from "lucide-react";
import { writeTrackTagsRemote } from "../lib/libraryTools";
import { companionAuthHeaders, getActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Track } from "../types/music";

async function waitForNavidromeScanAndResync(
  resyncLibrary: (opts?: { fullScan?: boolean; triggerServerScan?: boolean }) => Promise<void>,
  maxWaitMs = 12_000,
  onStage?: (stage: "scanning" | "done") => void
): Promise<void> {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  onStage?.("scanning");
  const deadline = Date.now() + maxWaitMs;
  await sleep(Math.min(600, maxWaitMs));
  const client = getActiveSubsonicClient();
  if (client) {
    while (true) {
      try {
        const status = await client.getScanStatus();
        if (!status.scanning) break;
      } catch {
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(800, remaining));
    }
  }
  await resyncLibrary({ triggerServerScan: false });
  onStage?.("done");
}

interface CoverCandidate {
  mbid: string;
  title: string;
  artist: string;
  imageUrl: string;
}

interface ReplayGainResult {
  path: string;
  integratedLufs?: number;
  gainDb?: number;
  error?: string;
}

export interface TagEditorModalProps {
  tracks: Track[] | null;
  onClose: () => void;
}

export function TagEditorModal({ tracks, onClose }: TagEditorModalProps) {
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const resyncLibrary = useEmifyStore((s) => s.resyncLibrary);

  const isBatch = (tracks?.length ?? 0) > 1;
  const first = tracks?.[0] ?? null;

  const [title, setTitle] = useState("");
  const [artist, setArtist] = useState("");
  const [album, setAlbum] = useState("");
  const [albumArtist, setAlbumArtist] = useState("");
  const [year, setYear] = useState("");
  const [genre, setGenre] = useState("");
  const [bpm, setBpm] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveStage, setSaveStage] = useState<"idle" | "writing" | "scanning" | "done">("idle");
  const [tagErrors, setTagErrors] = useState<string[]>([]);

  const [covers, setCovers] = useState<CoverCandidate[]>([]);
  const [lookingUpCover, setLookingUpCover] = useState(false);
  const [embeddingCover, setEmbeddingCover] = useState<string | null>(null);
  const [scanningRg, setScanningRg] = useState(false);
  const [rgResults, setRgResults] = useState<ReplayGainResult[]>([]);

  useEffect(() => {
    if (!tracks || tracks.length === 0) return;
    const t = tracks[0];
    setTitle(tracks.length === 1 ? t.title : "");
    setArtist(t.artist ?? "");
    setAlbum(t.album ?? "");
    setAlbumArtist(t.albumArtist ?? t.artist ?? "");
    setYear(t.year ? String(t.year) : "");
    setGenre(t.genre ?? "");
    setBpm(t.bpm ? String(Math.round(t.bpm)) : "");
    setCovers([]);
    setRgResults([]);
    setSaveStage("idle");
    setTagErrors([]);
  }, [tracks]);

  useEffect(() => {
    if (!tracks || tracks.length === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tracks, onClose]);

  if (!tracks || tracks.length === 0 || !first) return null;

  const base = serverConfig.companionUrl?.trim().replace(/\/+$/, "");
  const trackPaths = tracks.map((t) => t.path).filter((p): p is string => Boolean(p));

  const handleSaveTags = async () => {
    if (!companionConnected || trackPaths.length === 0) {
      notify("Connect Gamify Companion to write tags to server files", { tone: "warning" });
      return;
    }
    setSaving(true);
    setTagErrors([]);
    setSaveStage("writing");
    try {
      const parsedBpm = bpm.trim() ? Number.parseInt(bpm.trim(), 10) : undefined;
      const parsedYear = year.trim() ? Number.parseInt(year.trim(), 10) : undefined;
      const validBpm = Number.isFinite(parsedBpm) ? parsedBpm : undefined;
      const validYear = Number.isFinite(parsedYear) ? parsedYear : undefined;
      const nextTitle = isBatch ? undefined : title.trim() || undefined;
      const nextArtist = artist.trim() || undefined;
      const nextAlbum = album.trim() || undefined;
      const nextAlbumArtist = albumArtist.trim() || undefined;
      const nextGenre = genre.trim() || undefined;

      const updates = tracks
        .filter((t) => Boolean(t.path))
        .map((t) => ({
          path: t.path!,
          title: nextTitle,
          artist: nextArtist,
          album: nextAlbum,
          albumArtist: nextAlbumArtist,
          genre: nextGenre,
          bpm: validBpm,
          year: validYear,
        }));
      const res = await writeTrackTagsRemote(serverConfig, updates);
      if (res.errors.length > 0) {
        setTagErrors(res.errors);
      }
      notify(
        res.updated > 0
          ? `Wrote tags to ${res.updated} track${res.updated === 1 ? "" : "s"} & scanning Navidrome`
          : res.errors[0] || "No tag changes written",
        { tone: res.updated > 0 ? "success" : "warning" }
      );
      if (res.updated > 0) {
        const updatedPaths = new Set(updates.map((u) => u.path.trim()));
        const updatedAlbumIds = new Set(
          tracks.map((t) => t.albumId).filter((id): id is string => Boolean(id))
        );
        useEmifyStore.setState((s) => ({
          tracks: s.tracks.map((t) =>
            t.path && updatedPaths.has(t.path.trim())
              ? {
                  ...t,
                  title: nextTitle ?? t.title,
                  artist: nextArtist ?? t.artist,
                  album: nextAlbum ?? t.album,
                  albumArtist: nextAlbumArtist ?? t.albumArtist,
                  genre: nextGenre ?? t.genre,
                  bpm: validBpm ?? t.bpm,
                  year: validYear ?? t.year,
                }
              : t
          ),
          albums: s.albums.map((alb) =>
            updatedAlbumIds.has(alb.id)
              ? {
                  ...alb,
                  name: nextAlbum ?? alb.name,
                  artist: nextAlbumArtist ?? alb.artist,
                  genre: nextGenre ?? alb.genre,
                  year: validYear ?? alb.year,
                }
              : alb
          ),
        }));
        await waitForNavidromeScanAndResync(resyncLibrary, 12_000, (st) => setSaveStage(st));
        if (res.errors.length === 0) onClose();
      } else {
        setSaveStage("idle");
      }
    } catch (err) {
      setSaveStage("idle");
      const msg = err instanceof Error ? err.message : "Failed to save tags";
      setTagErrors([msg]);
      notify(msg, { tone: "warning" });
    } finally {
      setSaving(false);
    }
  };

  const handleLookupCover = async () => {
    if (!base || !companionConnected) {
      notify("Companion required for MusicBrainz cover lookup", { tone: "warning" });
      return;
    }
    setLookingUpCover(true);
    try {
      const res = await fetch(`${base}/api/v1/library/cover-lookup`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...companionAuthHeaders(serverConfig),
        },
        body: JSON.stringify({ artist: artist || first.artist, album: album || first.album }),
      });
      if (!res.ok) throw new Error("Cover lookup failed");
      const list = (await res.json()) as CoverCandidate[];
      setCovers(Array.isArray(list) ? list : []);
      if (list.length === 0) {
        notify("No cover art matches found on MusicBrainz", { tone: "default" });
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : "Cover lookup failed", { tone: "warning" });
    } finally {
      setLookingUpCover(false);
    }
  };

  const handleEmbedCover = async (imageUrl: string) => {
    if (!base || trackPaths.length === 0) return;
    setEmbeddingCover(imageUrl);
    try {
      const res = await fetch(`${base}/api/v1/library/embed-cover`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...companionAuthHeaders(serverConfig),
        },
        body: JSON.stringify({ imageUrl, trackPaths }),
      });
      if (!res.ok) throw new Error("Cover embed failed");
      const data = (await res.json()) as { updated: number };
      notify(`Embedded cover art for ${data.updated} track(s) & triggered rescan`, { tone: "success" });
    } catch (err) {
      notify(err instanceof Error ? err.message : "Cover embed failed", { tone: "warning" });
    } finally {
      setEmbeddingCover(null);
    }
  };

  const handleScanReplayGain = async () => {
    if (!base || !companionConnected || trackPaths.length === 0) {
      notify("Companion required for ReplayGain loudness scan", { tone: "warning" });
      return;
    }
    setScanningRg(true);
    try {
      const res = await fetch(`${base}/api/v1/library/scan-replaygain`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...companionAuthHeaders(serverConfig),
        },
        body: JSON.stringify({ trackPaths }),
      });
      if (!res.ok) throw new Error("ReplayGain scan failed");
      const data = (await res.json()) as ReplayGainResult[];
      setRgResults(Array.isArray(data) ? data : []);
      notify(`Scanned loudness on ${data.length} track(s)`, { tone: "success" });
    } catch (err) {
      notify(err instanceof Error ? err.message : "ReplayGain scan failed", { tone: "warning" });
    } finally {
      setScanningRg(false);
    }
  };

  const modal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Tag and Metadata Editor"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[9990] flex items-center justify-center bg-black/75 p-3 backdrop-blur-md"
    >
      <div className="max-h-[90dvh] w-full max-w-2xl overflow-y-auto rounded-3xl border border-white/[0.12] bg-[#0f101a]/98 p-5 shadow-2xl shadow-black/90">
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-violet-500/20 text-violet-300">
              <Tag className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white">
                Tag &amp; Metadata Editor {isBatch ? `(${tracks.length} tracks)` : ""}
              </h2>
              <p className="truncate text-xs text-zinc-400">
                {isBatch ? "Leave any field blank to preserve existing values" : first.title}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Tag Editor"
            className="flex h-9 w-9 items-center justify-center rounded-full text-zinc-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          {!isBatch && (
            <div className="sm:col-span-2">
              <label className="mb-1 block text-[11px] text-zinc-400">Title</label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white"
              />
            </div>
          )}
          <div>
            <label className="mb-1 block text-[11px] text-zinc-400">Artist</label>
            <input
              type="text"
              value={artist}
              onChange={(e) => setArtist(e.target.value)}
              className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-zinc-400">Album Artist</label>
            <input
              type="text"
              value={albumArtist}
              onChange={(e) => setAlbumArtist(e.target.value)}
              className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-zinc-400">Album</label>
            <input
              type="text"
              value={album}
              onChange={(e) => setAlbum(e.target.value)}
              className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-zinc-400">Genre</label>
            <input
              type="text"
              value={genre}
              onChange={(e) => setGenre(e.target.value)}
              className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-zinc-400">Year</label>
            <input
              type="number"
              value={year}
              onChange={(e) => setYear(e.target.value)}
              className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-zinc-400">BPM</label>
            <input
              type="number"
              value={bpm}
              onChange={(e) => setBpm(e.target.value)}
              className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white"
            />
          </div>
        </div>

        {/* Cover Art & ReplayGain Tools */}
        <div className="mb-4 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={lookingUpCover}
            onClick={() => void handleLookupCover()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 disabled:opacity-40"
          >
            {lookingUpCover ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Image className="h-3.5 w-3.5 text-violet-300" />}
            Fetch MusicBrainz Cover Art
          </button>
          <button
            type="button"
            disabled={scanningRg}
            onClick={() => void handleScanReplayGain()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 disabled:opacity-40"
          >
            {scanningRg ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Activity className="h-3.5 w-3.5 text-emerald-300" />}
            Scan ReplayGain (LUFS)
          </button>
        </div>

        {covers.length > 0 && (
          <div className="mb-4 grid grid-cols-3 gap-2 sm:grid-cols-6">
            {covers.map((c) => (
              <button
                key={c.mbid}
                type="button"
                disabled={embeddingCover === c.imageUrl}
                onClick={() => void handleEmbedCover(c.imageUrl)}
                className="group relative aspect-square overflow-hidden rounded-xl border border-white/10 bg-black/40"
                title={`Embed cover: ${c.title} (${c.artist})`}
              >
                <img src={c.imageUrl} alt={c.title} className="h-full w-full object-cover transition group-hover:scale-105" />
                <span className="absolute inset-x-0 bottom-0 bg-black/75 py-0.5 text-[9px] font-semibold text-white">
                  {embeddingCover === c.imageUrl ? "Saving…" : "Embed"}
                </span>
              </button>
            ))}
          </div>
        )}

        {rgResults.length > 0 && (
          <div className="mb-4 space-y-1 rounded-xl border border-emerald-400/20 bg-emerald-500/[0.07] p-3 text-xs">
            <div className="font-semibold text-emerald-200">ReplayGain Loudness Results</div>
            {rgResults.map((r) => (
              <div key={r.path} className="flex items-center justify-between gap-2 text-[11px] text-zinc-300">
                <span className="truncate">{r.path.split("/").pop()}</span>
                <span className="shrink-0 font-mono text-emerald-300">
                  {r.error
                    ? r.error
                    : `${r.integratedLufs?.toFixed(1)} LUFS · ${r.gainDb && r.gainDb > 0 ? "+" : ""}${r.gainDb?.toFixed(2)} dB`}
                </span>
              </div>
            ))}
          </div>
        )}

        {saveStage !== "idle" && (
          <div
            role="status"
            aria-live="polite"
            className="mb-3 flex items-center gap-2 rounded-xl border border-violet-500/30 bg-violet-500/10 px-3 py-2 text-xs"
          >
            {saveStage === "done" ? (
              <Check className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-300" />
            )}
            <span className={saveStage === "writing" ? "font-semibold text-white" : "text-emerald-300"}>
              Writing tags
            </span>
            <span className="text-zinc-500">&rarr;</span>
            <span
              className={
                saveStage === "scanning"
                  ? "font-semibold text-white"
                  : saveStage === "done"
                    ? "text-emerald-300"
                    : "text-zinc-400"
              }
            >
              Scanning Navidrome
            </span>
            <span className="text-zinc-500">&rarr;</span>
            <span className={saveStage === "done" ? "font-semibold text-emerald-300" : "text-zinc-400"}>
              Done
            </span>
          </div>
        )}

        {tagErrors.length > 0 && (
          <div
            role="alert"
            className="mb-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-100"
          >
            <div className="flex items-center gap-1.5 font-semibold text-amber-200">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>
                {tagErrors.length} file error{tagErrors.length === 1 ? "" : "s"}
              </span>
            </div>
            <ul className="mt-1 max-h-24 list-disc space-y-0.5 overflow-y-auto pl-5 text-[11px] text-amber-100/90">
              {tagErrors.map((err, i) => (
                <li key={`${i}-${err}`} className="break-all">
                  {err}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-white/10 bg-white/[0.04] px-4 py-2 text-xs text-zinc-300 hover:bg-white/10"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSaveTags()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-40"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            Save Tags &amp; Rescan
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modal, document.body);
  }
  return modal;
}
