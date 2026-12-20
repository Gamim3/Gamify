import { useCallback, useEffect, useState } from "react";
import { ArrowDownToLine, CloudDownload, RefreshCw, Sparkles, X } from "lucide-react";
import { APP_VERSION } from "../lib/appFlavor";
import {
  detectLocalUpdatePlatform,
  fetchLocalUpdateManifest,
  isVersionNewer,
  pickArtifactForPlatform,
  syncLocalUpdatesFromGithub,
  type LocalUpdateManifest,
} from "../lib/localUpdater";
import { detectRuntimePlatform } from "../lib/nativeBridge";
import { companionAuthHeaders } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";

const DISMISSED_VERSION_KEY = "gamify_local_update_dismissed_v1";

function loadDismissedVersion(): string {
  if (typeof sessionStorage === "undefined") return "";
  try {
    return sessionStorage.getItem(DISMISSED_VERSION_KEY) ?? "";
  } catch {
    return "";
  }
}

function saveDismissedVersion(version: string): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.setItem(DISMISSED_VERSION_KEY, version);
  } catch {
    // ignore storage errors
  }
}

interface NativeUpdaterInvoke {
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
}

export function UpdateBanner() {
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const serverConfig = useEmifyStore((s) => s.serverConfig);

  const [manifest, setManifest] = useState<LocalUpdateManifest | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<string>(() => loadDismissedVersion());
  const [updating, setUpdating] = useState(false);
  const [syncingGithub, setSyncingGithub] = useState(false);

  const companionUrl = (serverConfig.companionUrl || "").trim();

  const refreshManifest = useCallback(async () => {
    if (!companionUrl || !companionConnected) return;
    const headers = companionAuthHeaders(serverConfig);
    const next = await fetchLocalUpdateManifest(companionUrl, headers);
    if (next && isVersionNewer(next.version, APP_VERSION)) {
      setManifest(next);
    } else {
      setManifest(null);
    }
  }, [companionConnected, companionUrl, serverConfig]);

  useEffect(() => {
    if (sessionStatus !== "authenticated" || !companionConnected || !companionUrl) {
      setManifest(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const headers = companionAuthHeaders(serverConfig);
      const next = await fetchLocalUpdateManifest(companionUrl, headers);
      if (cancelled) return;
      if (next && isVersionNewer(next.version, APP_VERSION)) {
        setManifest(next);
      } else {
        setManifest(null);
      }
    })();

    const onUpdateEvent = () => {
      void refreshManifest();
    };
    window.addEventListener("gamify:local-update-available", onUpdateEvent);
    return () => {
      cancelled = true;
      window.removeEventListener("gamify:local-update-available", onUpdateEvent);
    };
  }, [sessionStatus, companionConnected, companionUrl, serverConfig, refreshManifest]);

  if (!manifest || !isVersionNewer(manifest.version, APP_VERSION)) {
    return null;
  }
  if (dismissedVersion === manifest.version) {
    return null;
  }

  const runtime = detectRuntimePlatform();
  const updatePlatform = detectLocalUpdatePlatform(runtime);
  const artifact = pickArtifactForPlatform(manifest, updatePlatform);

  const handleDismiss = () => {
    setDismissedVersion(manifest.version);
    saveDismissedVersion(manifest.version);
  };

  const handleUpdateNow = async () => {
    if (updating) return;
    setUpdating(true);
    try {
      if (runtime === "web") {
        notify(`Reloading to Gamify v${manifest.version}…`, { tone: "success" });
        window.location.reload();
        return;
      }

      if (!artifact) {
        notify(`No installer artifact found for ${updatePlatform} in local Connect cache`, {
          tone: "warning",
        });
        return;
      }

      if (runtime === "electron") {
        const tauriShim = (
          window as Window & { __TAURI_INTERNALS__?: NativeUpdaterInvoke }
        ).__TAURI_INTERNALS__;
        if (tauriShim?.invoke) {
          await tauriShim.invoke("local_update_download_and_install", {
            url: artifact.downloadUrl,
            sha256: artifact.sha256,
            filename: artifact.filename,
          });
          notify(`Verified & launched ${artifact.filename}`, { tone: "success" });
          return;
        }
      }

      // Android / Tauri / fallback: trigger direct download from local Connect URL
      const link = document.createElement("a");
      link.href = artifact.downloadUrl;
      link.download = artifact.filename;
      link.rel = "noopener noreferrer";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      notify(`Downloading ${artifact.filename} from local Connect…`, { tone: "success" });
    } catch (err) {
      notify(
        `Update failed: ${err instanceof Error ? err.message : "Could not install update"}`,
        { tone: "warning" }
      );
    } finally {
      setUpdating(false);
    }
  };

  const handleSyncGithub = async () => {
    if (syncingGithub || !companionUrl) return;
    setSyncingGithub(true);
    try {
      const headers = companionAuthHeaders(serverConfig);
      const res = await syncLocalUpdatesFromGithub(companionUrl, headers);
      if (!res.ok) {
        notify(`GitHub sync failed: ${res.error || "Unknown error"}`, { tone: "warning" });
        return;
      }
      if (res.manifest && isVersionNewer(res.manifest.version, APP_VERSION)) {
        setManifest(res.manifest);
      } else {
        await refreshManifest();
      }
      notify("Synced latest release from GitHub into Gamify Connect", { tone: "success" });
    } finally {
      setSyncingGithub(false);
    }
  };

  const actionLabel =
    runtime === "web"
      ? "Reload to Update"
      : updating
        ? "Verifying…"
        : "Update Now";

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="local-update-banner"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-violet-400/20 bg-gradient-to-r from-violet-950/80 via-[#17132b]/90 to-indigo-950/80 px-3 py-2 text-xs text-zinc-100 backdrop-blur-md sm:px-5"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-violet-400/30 bg-violet-500/20 text-violet-200">
          <Sparkles className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 truncate">
          <span className="font-semibold text-white">
            Gamify v{manifest.version} available
          </span>
          <span className="ml-1.5 hidden text-zinc-300 sm:inline">
            via local Gamify Connect
            {manifest.notes ? ` — ${manifest.notes.slice(0, 72)}` : ""}
          </span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => void handleSyncGithub()}
          disabled={syncingGithub}
          title="Pull latest GitHub Release into your local Gamify Connect cache"
          className="inline-flex min-h-[30px] items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.06] px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:bg-white/[0.12] hover:text-white disabled:opacity-50"
        >
          {syncingGithub ? (
            <RefreshCw className="h-3 w-3 animate-spin" />
          ) : (
            <CloudDownload className="h-3 w-3" />
          )}
          <span className="hidden md:inline">Sync from GitHub to Connect</span>
          <span className="md:hidden">Sync GitHub</span>
        </button>

        <button
          type="button"
          onClick={() => void handleUpdateNow()}
          disabled={updating || (runtime !== "web" && !artifact)}
          className="inline-flex min-h-[30px] items-center gap-1.5 rounded-lg bg-violet-500 px-3 py-1 text-[11px] font-semibold text-white shadow-sm shadow-violet-900/40 transition hover:bg-violet-400 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {updating ? (
            <RefreshCw className="h-3 w-3 animate-spin" />
          ) : (
            <ArrowDownToLine className="h-3 w-3" />
          )}
          <span>{actionLabel}</span>
        </button>

        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Dismiss update banner"
          title="Dismiss"
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-white/[0.08] hover:text-white"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
