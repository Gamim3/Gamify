import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  CheckCircle2,
  Download,
  ExternalLink,
  Laptop,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Terminal,
  X,
} from "lucide-react";
import { APP_VERSION } from "../lib/appFlavor";
import {
  fetchLocalUpdateManifest,
  resolveLocalCompanionUrl,
  syncLocalUpdatesFromGithub,
  type LocalUpdateArtifact,
  type LocalUpdateManifest,
} from "../lib/localUpdater";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";

const GITHUB_RELEASES_URL = "https://github.com/Gamim3/Gamify/releases";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function findArtifact(
  manifest: LocalUpdateManifest | null,
  matcher: (a: LocalUpdateArtifact) => boolean
): LocalUpdateArtifact | null {
  if (!manifest?.artifacts?.length) return null;
  return manifest.artifacts.find(matcher) ?? null;
}

export function DownloadGamifyModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const companionConnected = useEmifyStore((s) => s.companionConnected);

  const [manifest, setManifest] = useState<LocalUpdateManifest | null>(null);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const companionBase = resolveLocalCompanionUrl(serverConfig.companionUrl);

  const loadManifest = async () => {
    setLoading(true);
    try {
      const m = await fetchLocalUpdateManifest(companionBase);
      setManifest(m);
    } catch {
      setManifest(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    void loadManifest();
  }, [open, serverConfig.companionUrl]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const linuxFlatpak = findArtifact(
    manifest,
    (a) => a.platform === "linux" && a.filename.toLowerCase().endsWith(".flatpak")
  );
  const linuxDeb = findArtifact(
    manifest,
    (a) => a.platform === "linux" && a.filename.toLowerCase().endsWith(".deb")
  );
  const windowsExe = findArtifact(
    manifest,
    (a) => a.platform === "windows" && /\.(exe|msi)$/i.test(a.filename)
  );
  const androidApk = findArtifact(
    manifest,
    (a) => a.platform === "android" && a.filename.toLowerCase().endsWith(".apk")
  );

  const buildDownloadUrl = (artifact: LocalUpdateArtifact) =>
    artifact.downloadUrl ||
    `${companionBase}/api/v1/updates/download/${encodeURIComponent(artifact.filename)}`;

  const handleSyncGithub = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const result = await syncLocalUpdatesFromGithub(companionBase);
      if (result.ok && result.manifest) {
        setManifest(result.manifest);
        notify(`Synced Gamify v${result.manifest.version} installers to Gamify Connect`, {
          tone: "success",
        });
      } else {
        notify(result.error || "Could not sync releases to Gamify Connect", { tone: "warning" });
      }
    } catch {
      notify("Connect sync requires an authenticated Gamify Connect server", {
        tone: "warning",
      });
    } finally {
      setSyncing(false);
    }
  };

  const platforms = [
    {
      id: "linux",
      name: "Linux Desktop",
      subtitle: "Flatpak · .deb · Arch AUR",
      icon: Terminal,
      accent: "from-violet-500/20 to-fuchsia-500/10 border-violet-400/25",
      badgeColor: "text-violet-300",
      artifact: linuxFlatpak ?? linuxDeb,
      secondaryArtifact: linuxFlatpak && linuxDeb ? linuxDeb : null,
      perks: "Native Rust Audio Daemon, Zero-Copy Folders, GCI-Toolset v2, MPRIS2",
    },
    {
      id: "windows",
      name: "Windows Desktop",
      subtitle: "NSIS Installer (.exe) · Optional GCI",
      icon: Laptop,
      accent: "from-sky-500/20 to-indigo-500/10 border-sky-400/25",
      badgeColor: "text-sky-300",
      artifact: windowsExe,
      secondaryArtifact: null,
      perks: "Native Rust Audio, Windows SMTC, Optional GCI-Toolset & Clean Uninstaller",
    },
    {
      id: "android",
      name: "Android Mobile",
      subtitle: "ARM64 APK · Android Auto",
      icon: Smartphone,
      accent: "from-emerald-500/20 to-teal-500/10 border-emerald-400/25",
      badgeColor: "text-emerald-300",
      artifact: androidApk,
      secondaryArtifact: null,
      perks: "Native Media3 ExoPlayer, Android Auto, Offline Sync & Gesture Player",
    },
  ];

  const modal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Download Gamify Apps"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[9990] flex items-center justify-center bg-black/80 p-3 backdrop-blur-md"
    >
      <div className="relative flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl border border-white/12 bg-[#0e101a]/98 shadow-2xl shadow-black/90">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-white/[0.08] px-5 py-4">
          <div>
            <div className="flex items-center gap-2">
              <Download className="h-4 w-4 text-violet-400" />
              <h2 className="text-base font-bold tracking-tight text-white">Download Gamify</h2>
              <span className="rounded-full bg-violet-500/20 px-2 py-0.5 text-[10px] font-bold text-violet-200">
                v{manifest?.version || APP_VERSION}
              </span>
            </div>
            <p className="mt-1 text-xs text-zinc-400">
              Install the native Desktop or Android app for Native Rust Audio, Zero-Copy Local Libraries, GCI-Toolset v2, and OS media controls.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Download Gamify"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/[0.06] text-zinc-400 transition hover:bg-white/[0.14] hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-3 overflow-y-auto p-5">
          {/* Connect Local Cache Status Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-2.5 text-xs">
            <div className="flex items-center gap-2 text-zinc-300">
              {loading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-400" />
              ) : manifest?.artifacts?.length ? (
                <ShieldCheck className="h-4 w-4 text-emerald-400" />
              ) : (
                <CheckCircle2 className="h-4 w-4 text-zinc-400" />
              )}
              <span>
                {loading
                  ? "Checking Gamify Connect for local installers…"
                  : manifest?.artifacts?.length
                    ? `Gamify Connect has ${manifest.artifacts.length} SHA-256 verified local installer${manifest.artifacts.length === 1 ? "" : "s"} ready (v${manifest.version})`
                    : "No local installers cached on Gamify Connect yet — direct links point to GitHub Releases."}
              </span>
            </div>
            {companionConnected && (
              <button
                type="button"
                disabled={syncing}
                onClick={() => void handleSyncGithub()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.06] px-2.5 py-1 text-[11px] font-semibold text-zinc-200 transition hover:bg-white/[0.12] disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${syncing ? "animate-spin" : ""}`} />
                {syncing ? "Syncing…" : "Sync to Connect"}
              </button>
            )}
          </div>

          {/* Platform Cards */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {platforms.map((p) => {
              const Icon = p.icon;
              return (
                <div
                  key={p.id}
                  className={`flex flex-col justify-between rounded-2xl border bg-gradient-to-b p-4 ${p.accent}`}
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-black/30 ring-1 ring-white/10">
                        <Icon className={`h-4 w-4 ${p.badgeColor}`} />
                      </div>
                      <div className="min-w-0">
                        <div className="truncate text-sm font-bold text-white">{p.name}</div>
                        <div className="truncate text-[10px] text-zinc-400">{p.subtitle}</div>
                      </div>
                    </div>
                    <p className="mt-3 text-[11px] leading-relaxed text-zinc-300">{p.perks}</p>
                  </div>

                  <div className="mt-4 space-y-1.5">
                    {p.artifact ? (
                      <a
                        href={buildDownloadUrl(p.artifact)}
                        download={p.artifact.filename}
                        className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-white px-3 py-2 text-xs font-bold text-black shadow-md transition hover:bg-zinc-200"
                      >
                        <Download className="h-3.5 w-3.5" />
                        <span>
                          Download{" "}
                          {p.artifact.sizeBytes ? `(${formatBytes(p.artifact.sizeBytes)})` : ""}
                        </span>
                      </a>
                    ) : (
                      <a
                        href={GITHUB_RELEASES_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-white/15 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        <span>GitHub Releases</span>
                      </a>
                    )}

                    {p.secondaryArtifact && (
                      <a
                        href={buildDownloadUrl(p.secondaryArtifact)}
                        download={p.secondaryArtifact.filename}
                        className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 transition hover:bg-black/40 hover:text-white"
                      >
                        <Download className="h-3 w-3" />
                        <span className="truncate">{p.secondaryArtifact.filename}</span>
                      </a>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-black/25 px-3.5 py-2 text-[11px] text-zinc-400">
            <span>
              Linux Flatpak install:{" "}
              <code className="rounded bg-white/10 px-1.5 py-0.5 text-zinc-200">
                flatpak install --user Gamify-*.flatpak
              </code>
            </span>
            <a
              href={GITHUB_RELEASES_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-semibold text-violet-300 hover:text-violet-200"
            >
              All Releases <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modal, document.body);
  }
  return modal;
}
