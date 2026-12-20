import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Globe,
  Image as ImageIcon,
  Link2,
  Loader2,
  Share2,
  X,
} from "lucide-react";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Track } from "../types/music";

const SHARE_DURATION_STORAGE_KEY = "gamify_share_duration_hours_v1";

const SHARE_DURATION_OPTIONS: Array<{ hours: number; label: string }> = [
  { hours: 1, label: "1 hour" },
  { hours: 6, label: "6 hours" },
  { hours: 24, label: "24 hours" },
  { hours: 24 * 7, label: "7 days" },
  { hours: 24 * 30, label: "30 days" },
  { hours: 24 * 90, label: "90 days" },
  { hours: 24 * 365, label: "1 year" },
];

function loadDefaultShareDurationHours(): number {
  if (typeof localStorage === "undefined") return 24 * 7;
  try {
    const raw = Number(localStorage.getItem(SHARE_DURATION_STORAGE_KEY));
    if (SHARE_DURATION_OPTIONS.some((o) => o.hours === raw)) return raw;
  } catch {
    // ignore
  }
  return 24 * 7;
}

function formatTimestamp(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem.toString().padStart(2, "0")}`;
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
    return true;
  } catch {
    return false;
  }
}

function isLocalhostOrigin(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (
      u.protocol === "tauri:" ||
      u.protocol === "file:" ||
      u.hostname === "localhost" ||
      u.hostname === "127.0.0.1" ||
      u.hostname === "::1" ||
      u.hostname === "tauri.localhost"
    );
  } catch {
    return true;
  }
}

function resolveCompanionBase(companionUrl?: string): string {
  const trimmed = companionUrl?.trim() ?? "";
  if (trimmed === "same-origin" || !trimmed) {
    return typeof window !== "undefined" ? window.location.origin.replace(/\/+$/, "") : "";
  }
  return trimmed.replace(/\/+$/, "");
}

function resolvePublicShareOrigin(companionUrl?: string): string {
  const winOrigin =
    typeof window !== "undefined" ? window.location.origin.replace(/\/+$/, "") : "";
  const trimmed = companionUrl?.trim() ?? "";
  const companionOrigin =
    trimmed && trimmed !== "same-origin" ? trimmed.replace(/\/+$/, "") : "";
  if (companionOrigin && (!winOrigin || isLocalhostOrigin(winOrigin))) {
    return companionOrigin;
  }
  return winOrigin || companionOrigin || "http://localhost:5173";
}

export function ShareTrackModal() {
  const shareTarget = useEmifyStore((s) => s.shareTarget);
  const closeShareModal = useEmifyStore((s) => s.closeShareModal);
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const currentTime = useEmifyStore((s) => s.currentTime);
  const activeLyrics = useEmifyStore((s) => s.activeLyrics);
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const serverConfig = useEmifyStore((s) => s.serverConfig);

  // Start time is OPT-IN (unchecked by default)
  const [includeTimestamp, setIncludeTimestamp] = useState(false);
  const [allowDownload, setAllowDownload] = useState(false);
  const [expiresInHours, setExpiresInHours] = useState<number>(() =>
    loadDefaultShareDurationHours()
  );
  const [shareExpiresAt, setShareExpiresAt] = useState<string | null>(null);
  const [selectedLyric, setSelectedLyric] = useState("");
  const [copiedDirect, setCopiedDirect] = useState(false);
  const [copiedPublic, setCopiedPublic] = useState(false);
  const [publicShareUrl, setPublicShareUrl] = useState<string | null>(null);
  const [creatingShare, setCreatingShare] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const [renderingCard, setRenderingCard] = useState(false);

  // Reset per-target modal state whenever a different target opens
  useEffect(() => {
    setIncludeTimestamp(false);
    setAllowDownload(false);
    setSelectedLyric("");
    setPublicShareUrl(null);
    setShareExpiresAt(null);
    setShareError(null);
    setCopiedDirect(false);
    setCopiedPublic(false);
  }, [shareTarget]);

  // Close modal on Escape (must stay above early return to satisfy Rules of Hooks)
  useEffect(() => {
    if (!shareTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeShareModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shareTarget, closeShareModal]);

  if (!shareTarget) return null;

  const track: Track | null = shareTarget.kind === "track" ? shareTarget.track : null;
  const targetTracks: Track[] =
    shareTarget.kind === "track" ? [shareTarget.track] : shareTarget.tracks;
  const headerTitle =
    shareTarget.kind === "track"
      ? "Share Track"
      : shareTarget.kind === "album"
        ? "Share Album"
        : "Share Playlist";
  const displayName =
    shareTarget.kind === "track"
      ? `${shareTarget.track.title} — ${shareTarget.track.artist}`
      : `${shareTarget.title}${shareTarget.subtitle ? ` — ${shareTarget.subtitle}` : ""}`;

  const isPlayingTrack = Boolean(track && currentTrack?.id === track.id);
  const origin = resolvePublicShareOrigin(serverConfig.companionUrl);
  const tsSec = Math.floor(currentTime);

  const directUrl = (() => {
    if (shareTarget.kind === "track") {
      const t = shareTarget.track;
      const basePath = t.albumId ? `/album/${encodeURIComponent(t.albumId)}` : "/library";
      return includeTimestamp && isPlayingTrack && tsSec > 0
        ? `${origin}${basePath}?track=${encodeURIComponent(t.id)}&t=${tsSec}`
        : `${origin}${basePath}?track=${encodeURIComponent(t.id)}`;
    }
    if (shareTarget.kind === "album") {
      return `${origin}/album/${encodeURIComponent(shareTarget.id)}`;
    }
    return `${origin}/playlist/${encodeURIComponent(shareTarget.id)}`;
  })();

  const lyrics = track ? (isPlayingTrack ? activeLyrics : track.syncedLyrics ?? []) : [];

  const handleCopyDirectLink = async () => {
    const ok = await copyTextSafe(directUrl);
    if (ok) {
      setCopiedDirect(true);
      notify("Copied Gamify link", { tone: "success" });
      window.setTimeout(() => setCopiedDirect(false), 2000);
    }
  };

  const handleCopyPublicLink = async () => {
    if (!publicShareUrl) return;
    const ok = await copyTextSafe(publicShareUrl);
    if (ok) {
      setCopiedPublic(true);
      notify("Copied public share link", { tone: "success" });
      window.setTimeout(() => setCopiedPublic(false), 2000);
    }
  };

  const handleCreatePublicShare = async () => {
    if (sessionStatus !== "authenticated") {
      setShareError("Sign in to your Navidrome server to create login-less public share links.");
      return;
    }
    const playableTracks = targetTracks.filter((t) => t.source !== "local_private");
    if (playableTracks.length === 0) {
      setShareError("No server tracks available to share.");
      return;
    }

    setCreatingShare(true);
    setShareError(null);
    try {
      const base = resolveCompanionBase(serverConfig.companionUrl);
      const res = await fetch(`${base}/api/v1/shares`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Emify-User": serverConfig.username,
          "X-Emify-Pass": serverConfig.password,
        },
        body: JSON.stringify({
          kind: shareTarget.kind,
          title: shareTarget.kind === "track" ? shareTarget.track.title : shareTarget.title,
          subtitle:
            shareTarget.kind === "track"
              ? `${shareTarget.track.artist}${shareTarget.track.album ? ` · ${shareTarget.track.album}` : ""}`
              : shareTarget.subtitle,
          allowDownload,
          expiresInHours,
          startTimeSec:
            shareTarget.kind === "track" && includeTimestamp && isPlayingTrack && tsSec > 0
              ? tsSec
              : 0,
          tracks: playableTracks.slice(0, 500).map((t) => ({
            id: t.id,
            title: t.title,
            artist: t.artist,
            album: t.album,
            durationSec: Math.max(0, Math.round(t.durationSecs || 0)),
            suffix: t.suffix ?? null,
            coverArtId: t.coverArtId ?? t.id,
          })),
        }),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(errText || `Failed to create share (${res.status})`);
      }

      const created = (await res.json()) as { id: string; expiresAt?: string | null };
      const url = `${origin}/share/${encodeURIComponent(created.id)}`;
      setPublicShareUrl(url);
      setShareExpiresAt(created.expiresAt ?? null);
      await copyTextSafe(url);
      setCopiedPublic(true);
      notify("Created & copied login-less share link", { tone: "success" });
      window.setTimeout(() => setCopiedPublic(false), 2000);
    } catch (err) {
      setShareError(err instanceof Error ? err.message : "Could not create public share link");
    } finally {
      setCreatingShare(false);
    }
  };

  const handleDownloadShareCard = async () => {
    if (!track) return;
    setRenderingCard(true);
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 760;
      canvas.height = selectedLyric ? 980 : 840;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const bg = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
      bg.addColorStop(0, "#19162b");
      bg.addColorStop(0.55, "#11121c");
      bg.addColorStop(1, "#0b0c12");
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const glow = ctx.createRadialGradient(200, 180, 20, 220, 220, 420);
      glow.addColorStop(0, "rgba(139, 92, 246, 0.34)");
      glow.addColorStop(1, "rgba(139, 92, 246, 0)");
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      ctx.fillStyle = "rgba(255,255,255,0.045)";
      ctx.strokeStyle = "rgba(255,255,255,0.12)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(44, 44, canvas.width - 88, canvas.height - 88, 32);
      ctx.fill();
      ctx.stroke();

      const artSize = 520;
      const artX = (canvas.width - artSize) / 2;
      const artY = 92;

      if (track.coverArtUrl) {
        await new Promise<void>((resolve) => {
          const img = new Image();
          img.crossOrigin = "anonymous";
          img.onload = () => {
            ctx.save();
            ctx.beginPath();
            ctx.roundRect(artX, artY, artSize, artSize, 24);
            ctx.clip();
            ctx.drawImage(img, artX, artY, artSize, artSize);
            ctx.restore();
            resolve();
          };
          img.onerror = () => resolve();
          img.src = track.coverArtUrl!;
        });
      }

      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 34px system-ui, -apple-system, sans-serif";
      ctx.fillText(track.title.slice(0, 32), 100, artY + artSize + 64);

      ctx.fillStyle = "#a1a1aa";
      ctx.font = "500 22px system-ui, -apple-system, sans-serif";
      ctx.fillText(`${track.artist} · ${track.album}`.slice(0, 46), 100, artY + artSize + 102);

      if (selectedLyric) {
        ctx.fillStyle = "rgba(167, 139, 250, 0.14)";
        ctx.beginPath();
        ctx.roundRect(96, artY + artSize + 130, canvas.width - 192, 92, 16);
        ctx.fill();

        ctx.fillStyle = "#e4e4e7";
        ctx.font = "italic 600 22px system-ui, -apple-system, sans-serif";
        ctx.fillText(`“${selectedLyric.slice(0, 44)}”`, 118, artY + artSize + 184);
      }

      ctx.fillStyle = "#a78bfa";
      ctx.font = "bold 18px system-ui, -apple-system, sans-serif";
      ctx.fillText("GAMIFY", 100, canvas.height - 76);

      ctx.fillStyle = "#71717a";
      ctx.font = "500 16px system-ui, -apple-system, sans-serif";
      ctx.fillText(
        `${(track.suffix || "FLAC").toUpperCase()}${track.bpm ? ` · ${track.bpm} BPM` : ""}`,
        canvas.width - 230,
        canvas.height - 76
      );

      const dataUrl = canvas.toDataURL("image/png");
      const a = document.createElement("a");
      a.href = dataUrl;
      a.download = `${track.artist} - ${track.title} (Gamify Card).png`;
      a.click();
      notify("Downloaded Share Card PNG", { tone: "success" });
    } finally {
      setRenderingCard(false);
    }
  };

  const modal = (
    <div
      onClick={closeShareModal}
      className="fixed inset-0 z-[9996] flex items-center justify-center bg-black/70 p-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] backdrop-blur-sm sm:p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="max-h-[90dvh] w-full max-w-md space-y-4 overflow-y-auto rounded-2xl border border-white/15 bg-[#141520] p-4 text-xs shadow-2xl shadow-black/85 sm:p-5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-violet-500/20 text-violet-300">
              <Share2 className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-sm font-bold text-white">{headerTitle}</h2>
              <p className="truncate text-[11px] text-zinc-400">
                {displayName}
                {shareTarget.kind !== "track" && ` · ${targetTracks.length} tracks`}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={closeShareModal}
            aria-label="Close share dialog"
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 1. Login-less Public Gamify Share Page */}
        <div className="space-y-2.5 rounded-xl border border-violet-500/25 bg-violet-500/[0.06] p-3.5">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 font-semibold text-white">
              <Globe className="h-3.5 w-3.5 text-violet-300" />
              Public Share Page (No Login)
            </span>
            <span className="rounded-full bg-violet-500/20 px-2 py-0.5 text-[10px] font-medium text-violet-200">
              {shareTarget.kind === "track"
                ? "Song"
                : shareTarget.kind === "album"
                  ? "Album"
                  : "Playlist"}
            </span>
          </div>
          <p className="text-[11px] text-zinc-400">
            Anyone with this link can listen directly in their browser without a Navidrome account.
          </p>

          {/* Max Share Duration selector (never permanent) */}
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <label htmlFor="share-max-duration" className="text-[11px] font-medium text-zinc-300">
              Expires after
            </label>
            <select
              id="share-max-duration"
              value={expiresInHours}
              onChange={(e) => {
                const next = Number(e.target.value);
                setExpiresInHours(next);
                setPublicShareUrl(null);
                setShareExpiresAt(null);
                try {
                  localStorage.setItem(SHARE_DURATION_STORAGE_KEY, String(next));
                } catch {
                  // ignore
                }
              }}
              className="rounded-lg border border-white/10 bg-black/40 px-2.5 py-1 text-[11px] text-zinc-100 outline-none focus:border-violet-400/60"
            >
              {SHARE_DURATION_OPTIONS.map((opt) => (
                <option key={opt.hours} value={opt.hours}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          {/* Share options: Allow Download + Opt-in Start Time */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-0.5">
            <label className="inline-flex cursor-pointer items-center gap-2 text-[11px] text-zinc-200 select-none">
              <input
                type="checkbox"
                checked={allowDownload}
                onChange={(e) => {
                  setAllowDownload(e.target.checked);
                  setPublicShareUrl(null);
                }}
                className="h-3.5 w-3.5 rounded accent-violet-500"
              />
              Allow audio downloads
            </label>

            {isPlayingTrack && tsSec > 0 && (
              <label className="inline-flex cursor-pointer items-center gap-2 text-[11px] text-zinc-200 select-none">
                <input
                  type="checkbox"
                  checked={includeTimestamp}
                  onChange={(e) => {
                    setIncludeTimestamp(e.target.checked);
                    setPublicShareUrl(null);
                  }}
                  className="h-3.5 w-3.5 rounded accent-violet-500"
                />
                Start at {formatTimestamp(tsSec)}
              </label>
            )}
          </div>

          {publicShareUrl ? (
            <div className="space-y-2 pt-1">
              <div className="flex gap-1.5">
                <input
                  type="text"
                  readOnly
                  value={publicShareUrl}
                  onFocus={(e) => e.currentTarget.select()}
                  className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/35 px-2.5 py-1.5 font-mono text-[11px] text-emerald-300 outline-none"
                />
                <button
                  type="button"
                  onClick={() => void handleCopyPublicLink()}
                  className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-3 py-1.5 font-semibold text-white transition hover:bg-violet-500"
                >
                  {copiedPublic ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedPublic ? "Copied" : "Copy"}
                </button>
                <a
                  href={publicShareUrl}
                  target="_blank"
                  rel="noreferrer"
                  title="Open share page"
                  className="inline-flex items-center justify-center rounded-lg border border-white/10 bg-white/[0.06] px-2.5 text-zinc-200 transition hover:bg-white/[0.12] hover:text-white"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              </div>
              <p className="text-[10px] text-zinc-400">
                {allowDownload ? "Downloads enabled" : "Stream-only (downloads disabled)"}
                {includeTimestamp && isPlayingTrack && tsSec > 0
                  ? ` · Starts at ${formatTimestamp(tsSec)}`
                  : " · Starts from beginning"}
                {shareExpiresAt
                  ? ` · Expires ${new Date(shareExpiresAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`
                  : ""}
              </p>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => void handleCreatePublicShare()}
              disabled={creatingShare}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-violet-600 px-3 py-2 font-semibold text-white transition hover:bg-violet-500 disabled:opacity-50"
            >
              {creatingShare ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Globe className="h-3.5 w-3.5" />
              )}
              {creatingShare ? "Creating public share link…" : "Create Public Share Link"}
            </button>
          )}
          {shareError && <p className="text-[11px] text-amber-300">{shareError}</p>}
        </div>

        {/* 2. Gamify Direct Link (for logged-in users) */}
        <div className="space-y-2 rounded-xl border border-white/[0.08] bg-white/[0.03] p-3.5">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 font-semibold text-zinc-200">
              <Link2 className="h-3.5 w-3.5 text-violet-400" />
              Direct Gamify Link
            </span>
            <span className="text-[10px] text-zinc-500">Requires login</span>
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              readOnly
              value={directUrl}
              onFocus={(e) => e.currentTarget.select()}
              className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 font-mono text-[11px] text-zinc-300 outline-none"
            />
            <button
              type="button"
              onClick={() => void handleCopyDirectLink()}
              className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-3 py-1.5 font-semibold text-zinc-100 transition hover:bg-white/20"
            >
              {copiedDirect ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedDirect ? "Copied" : "Copy"}
            </button>
          </div>
        </div>

        {/* 3. Share Card PNG (tracks only) */}
        {track && (
          <div className="space-y-2 rounded-xl border border-white/[0.08] bg-white/[0.03] p-3.5">
            <span className="inline-flex items-center gap-1.5 font-semibold text-zinc-200">
              <ImageIcon className="h-3.5 w-3.5 text-fuchsia-400" />
              Visual Share Card (PNG)
            </span>
            {lyrics.length > 0 && (
              <select
                value={selectedLyric}
                onChange={(e) => setSelectedLyric(e.target.value)}
                className="w-full rounded-lg border border-white/10 bg-black/40 px-2.5 py-1.5 text-[11px] text-zinc-200 outline-none"
              >
                <option value="">No lyric quote</option>
                {lyrics
                  .filter((l) => l.text.trim().length > 0)
                  .slice(0, 40)
                  .map((l, idx) => (
                    <option key={idx} value={l.text}>
                      “{l.text.slice(0, 65)}”
                    </option>
                  ))}
              </select>
            )}
            <button
              type="button"
              onClick={() => void handleDownloadShareCard()}
              disabled={renderingCard}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-white/10 px-3 py-2 font-semibold text-white transition hover:bg-white/15 disabled:opacity-50"
            >
              {renderingCard ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              {renderingCard ? "Rendering Share Card…" : "Download Share Card PNG"}
            </button>
          </div>
        )}
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}
