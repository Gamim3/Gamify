import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderOpen,
  Info,
  Loader2,
  Power,
  RefreshCw,
  Terminal,
} from "lucide-react";
import {
  GCI_MODULES,
  GCI_SIDECAR_DEFAULT_URL,
  GCI_TOOLSET_LABEL,
  GCI_TOOLSET_TOOLTIP,
  isGciPlatformSupported,
  loadGciModules,
  loadGciUpdatesDir,
  persistGciUpdatesDir,
  probeGciHealth,
  setGciModuleEnabled,
  type GciHealthSnapshot,
  type GciModuleId,
  type GciModuleStates,
} from "../lib/gciToolset";
import { getNativeBridge } from "../lib/nativeBridge";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";

interface ExtendedSidecarStatus {
  installed?: boolean;
  running: boolean;
  url?: string;
  binaryPath?: string;
  defaultMusicDir?: string;
  defaultUpdatesDir?: string;
  error?: string;
}

interface ExtendedSidecarLogs {
  lines: string[];
  running?: boolean;
}

interface ExtendedCompanionSidecarApi {
  available: boolean;
  start?: (config?: {
    navidromeUrl?: string;
    musicDir?: string;
    updatesDir?: string;
  }) => Promise<{ installed?: boolean; running?: boolean; url: string; error?: string }>;
  stop?: () => Promise<void>;
  status?: () => Promise<ExtendedSidecarStatus>;
  logs?: () => Promise<ExtendedSidecarLogs>;
  pickMusicDir?: () => Promise<string | null>;
  pickUpdatesDir?: () => Promise<string | null>;
}

export interface GciToolsetPanelProps {
  active?: boolean;
}

async function fetchSidecarLogs(
  sidecar: ExtendedCompanionSidecarApi
): Promise<ExtendedSidecarLogs | null> {
  if (typeof sidecar.logs === "function") {
    return sidecar.logs().catch(() => null);
  }
  if (typeof window !== "undefined") {
    const tauriInvoke = (
      window as unknown as {
        __TAURI_INTERNALS__?: {
          invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
        };
      }
    ).__TAURI_INTERNALS__?.invoke;
    if (typeof tauriInvoke === "function") {
      return tauriInvoke<ExtendedSidecarLogs>("companion_sidecar_logs").catch(() => null);
    }
  }
  return null;
}

export function GciToolsetPanel({ active = true }: GciToolsetPanelProps) {
  const nativeBridge = getNativeBridge();
  const sidecar = nativeBridge.companionSidecar as ExtendedCompanionSidecarApi;
  const supported = isGciPlatformSupported(nativeBridge.platform);

  const gciToolsetEnabled = useEmifyStore((s) => s.gciToolsetEnabled);
  const setGciToolsetEnabled = useEmifyStore((s) => s.setGciToolsetEnabled);
  const gciMusicDir = useEmifyStore((s) => s.gciMusicDir);
  const setGciMusicDir = useEmifyStore((s) => s.setGciMusicDir);

  const [musicDirDraft, setMusicDirDraft] = useState(gciMusicDir);
  const [updatesDir, setUpdatesDir] = useState(() => loadGciUpdatesDir());
  const [updatesDirDraft, setUpdatesDirDraft] = useState(() => loadGciUpdatesDir());
  const [modules, setModules] = useState<GciModuleStates>(() => loadGciModules());

  const [gciState, setGciState] = useState<{
    installed: boolean;
    running: boolean;
    busy: boolean;
    url: string;
    binaryPath?: string;
    defaultMusicDir?: string;
    defaultUpdatesDir?: string;
    error?: string;
  }>({
    installed: false,
    running: false,
    busy: false,
    url: GCI_SIDECAR_DEFAULT_URL,
  });

  const [health, setHealth] = useState<GciHealthSnapshot | null>(null);
  const [probingHealth, setProbingHealth] = useState(false);

  const [logsOpen, setLogsOpen] = useState(false);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const logContainerRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    setMusicDirDraft(gciMusicDir);
  }, [gciMusicDir]);

  const refreshStatusAndHealth = useCallback(async () => {
    if (!supported) return;
    setProbingHealth(true);
    try {
      const st = sidecar.status ? await sidecar.status().catch(() => null) : null;
      const resolvedUrl = st?.url || GCI_SIDECAR_DEFAULT_URL;
      if (st) {
        setGciState((prev) => ({
          ...prev,
          installed: st.installed ?? st.running,
          running: st.running,
          url: resolvedUrl,
          binaryPath: st.binaryPath,
          defaultMusicDir: st.defaultMusicDir,
          defaultUpdatesDir: st.defaultUpdatesDir,
          error: st.error,
        }));
      }
      if (st?.running || gciToolsetEnabled) {
        const snap = await probeGciHealth(resolvedUrl);
        setHealth(snap);
      } else {
        setHealth({ ok: false, statusText: "Stopped" });
      }
    } finally {
      setProbingHealth(false);
    }
  }, [supported, sidecar, gciToolsetEnabled]);

  useEffect(() => {
    if (!active || !supported) return;
    void refreshStatusAndHealth();
    const interval = window.setInterval(() => {
      if (gciState.running || gciToolsetEnabled) {
        void probeGciHealth(gciState.url).then(setHealth);
      }
    }, 5000);
    return () => window.clearInterval(interval);
  }, [active, supported, gciState.running, gciState.url, gciToolsetEnabled, refreshStatusAndHealth]);

  const refreshLogs = useCallback(async () => {
    if (!supported) return;
    setLoadingLogs(true);
    try {
      const res = await fetchSidecarLogs(sidecar);
      if (res && Array.isArray(res.lines)) {
        setLogLines(res.lines);
      }
    } finally {
      setLoadingLogs(false);
    }
  }, [supported, sidecar]);

  useEffect(() => {
    if (!active || !supported || !logsOpen) return;
    void refreshLogs();
    const interval = window.setInterval(() => {
      void refreshLogs();
    }, 2500);
    return () => window.clearInterval(interval);
  }, [active, supported, logsOpen, refreshLogs]);

  useEffect(() => {
    if (logsOpen && logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [logLines, logsOpen]);

  if (!supported) return null;

  const isRunning = Boolean(gciState.running || gciToolsetEnabled);
  const isHealthy = Boolean(health?.ok);

  const handleToggleDaemon = async () => {
    const next = !gciToolsetEnabled;
    setGciState((s) => ({ ...s, busy: true, error: undefined }));
    const res = await setGciToolsetEnabled(next);
    const st = sidecar.status ? await sidecar.status().catch(() => null) : null;
    const nextUrl = st?.url ?? res.url ?? gciState.url;
    setGciState((prev) => ({
      ...prev,
      installed: st?.installed ?? prev.installed,
      running: Boolean(st?.running ?? (next && res.ok)),
      busy: false,
      url: nextUrl,
      binaryPath: st?.binaryPath ?? prev.binaryPath,
      defaultMusicDir: st?.defaultMusicDir ?? prev.defaultMusicDir,
      defaultUpdatesDir: st?.defaultUpdatesDir ?? prev.defaultUpdatesDir,
      error: res.ok ? undefined : res.error || st?.error,
    }));
    if (next && res.ok) {
      const snap = await probeGciHealth(nextUrl);
      setHealth(snap);
    } else if (!next) {
      setHealth({ ok: false, statusText: "Stopped" });
    }
    if (logsOpen) {
      void refreshLogs();
    }
    if (res.ok) {
      notify(
        next
          ? "Gamify Link Toolset started locally"
          : "Gamify Link Toolset stopped",
        { tone: next ? "success" : "default" }
      );
    } else {
      notify(res.error || "Could not toggle Link Toolset", { tone: "warning" });
    }
  };

  const handleToggleModule = (id: GciModuleId) => {
    const nextVal = !modules[id];
    const updated = setGciModuleEnabled(id, nextVal);
    setModules(updated);
  };

  const handleSaveUpdatesDir = (nextDir: string) => {
    const cleaned = nextDir.trim();
    persistGciUpdatesDir(cleaned);
    setUpdatesDir(cleaned);
    setUpdatesDirDraft(cleaned);
    notify(
      cleaned
        ? `Local updates folder set to ${cleaned}`
        : "Reset local updates folder to default",
      { tone: "success" }
    );
  };

  return (
    <div className="gamify-settings-inset space-y-3.5 rounded-xl p-3.5">
      {/* Header + Daemon Start/Stop */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-white">
            <span>{GCI_TOOLSET_LABEL}</span>
            <span
              title={GCI_TOOLSET_TOOLTIP}
              aria-label={GCI_TOOLSET_TOOLTIP}
              className="inline-flex h-4 w-4 cursor-help items-center justify-center rounded-full bg-white/[0.08] text-zinc-300 transition hover:bg-violet-500/25 hover:text-violet-200"
            >
              <Info className="h-3 w-3" />
            </span>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                !gciState.installed
                  ? "bg-amber-500/15 text-amber-200 ring-1 ring-amber-400/30"
                  : isRunning && isHealthy
                    ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/25"
                    : isRunning
                      ? "bg-amber-500/15 text-amber-200 ring-1 ring-amber-400/30"
                      : "bg-white/[0.06] text-zinc-400"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  !gciState.installed
                    ? "bg-amber-400"
                    : isRunning && isHealthy
                      ? "bg-emerald-400"
                      : isRunning
                        ? "animate-pulse bg-amber-400"
                        : "bg-zinc-500"
                }`}
              />
              {!gciState.installed
                ? "Desktop Add-on · Not Installed"
                : isRunning && isHealthy
                  ? `Healthy · 127.0.0.1:4534${health?.latencyMs !== undefined ? ` (${health.latencyMs}ms)` : ""}`
                  : isRunning
                    ? `Starting · ${health?.statusText || "127.0.0.1:4534"}`
                    : "Installed · Stopped"}
            </span>
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-zinc-400">{GCI_TOOLSET_TOOLTIP}</p>
          {gciState.error && (
            <div className="mt-1.5 text-[11px] font-medium text-rose-300">{gciState.error}</div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => void refreshStatusAndHealth()}
            disabled={probingHealth}
            title="Check GCI daemon health"
            aria-label="Check GCI daemon health"
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-white/10 bg-white/[0.04] text-zinc-300 transition hover:bg-white/[0.1] hover:text-white disabled:opacity-45"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${probingHealth ? "animate-spin" : ""}`} />
          </button>

          <button
            type="button"
            role="switch"
            aria-checked={Boolean(gciToolsetEnabled && gciState.installed)}
            aria-label={GCI_TOOLSET_LABEL}
            title={gciToolsetEnabled ? "Stop GCI daemon" : "Start GCI daemon"}
            disabled={gciState.busy || !gciState.installed}
            onClick={() => void handleToggleDaemon()}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition disabled:cursor-not-allowed disabled:opacity-45 ${
              gciToolsetEnabled && gciState.installed
                ? "border-violet-400/50 bg-violet-500"
                : "border-white/15 bg-white/15"
            }`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${
                gciToolsetEnabled && gciState.installed ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>
      </div>

      {/* Live Health Telemetry Strip */}
      {gciState.installed && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-[11px]">
          <div className="flex items-center gap-2 text-zinc-300">
            <Activity className={`h-3.5 w-3.5 ${isHealthy ? "text-emerald-400" : "text-zinc-500"}`} />
            <span>
              Daemon:{" "}
              <strong className={isHealthy ? "text-emerald-300" : "text-zinc-200"}>
                {isHealthy ? "Online" : isRunning ? "Booting / Unreachable" : "Stopped"}
              </strong>
            </span>
            <span className="font-mono text-[10px] text-zinc-500">{gciState.url}/health</span>
            {health?.version && (
              <span className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                v{health.version}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={gciState.busy}
            onClick={() => void handleToggleDaemon()}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition disabled:opacity-45 ${
              gciToolsetEnabled
                ? "border-rose-400/30 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20"
                : "border-emerald-400/30 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20"
            }`}
          >
            {gciState.busy ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Power className="h-3 w-3" />
            )}
            {gciToolsetEnabled ? "Stop Sidecar" : "Start Sidecar"}
          </button>
        </div>
      )}

      {/* Modular Per-Feature Toggles */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-semibold text-zinc-200">GCI Modules</div>
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          {GCI_MODULES.map((mod) => {
            const enabled = modules[mod.id];
            return (
              <label
                key={mod.id}
                className="flex cursor-pointer items-center justify-between gap-2.5 rounded-lg border border-white/[0.06] bg-white/[0.025] px-2.5 py-2 transition hover:border-white/15"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[11px] font-semibold text-zinc-100">{mod.label}</div>
                  <div className="mt-0.5 text-[10px] leading-snug text-zinc-400">
                    {mod.description}
                  </div>
                </div>
                <span className="relative inline-flex shrink-0 items-center">
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={() => handleToggleModule(mod.id)}
                    aria-label={mod.label}
                    className="peer sr-only"
                  />
                  <span
                    aria-hidden="true"
                    className={`inline-flex h-5 w-9 items-center rounded-full border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-violet-400/70 ${
                      enabled
                        ? "border-violet-400/50 bg-violet-500"
                        : "border-white/15 bg-white/15"
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-sm transition-transform ${
                        enabled ? "translate-x-4" : "translate-x-0.5"
                      }`}
                    />
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      </div>

      {/* Folder Pickers: Music & Updates */}
      {gciState.installed && (
        <div className="space-y-3 rounded-lg border border-white/[0.07] bg-white/[0.02] p-3">
          {/* Music Folder */}
          <div className="space-y-1.5">
            <div>
              <label
                htmlFor="gci-music-dir-input"
                className="block text-[11px] font-semibold text-zinc-200"
              >
                Local Library &amp; Download Folder
              </label>
              <p className="mt-0.5 text-[10px] text-zinc-400">
                Yubal Music Ingest downloads and On-Disk Library Tools read &amp; save tracks here.
              </p>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id="gci-music-dir-input"
                type="text"
                value={musicDirDraft}
                onChange={(e) => setMusicDirDraft(e.target.value)}
                placeholder={gciState.defaultMusicDir || "Default: ~/Music/Gamify"}
                className="gamify-settings-input min-h-[36px] flex-1 rounded-xl px-3 font-mono text-[11px] outline-none placeholder:text-zinc-500"
              />
              <div className="flex shrink-0 items-center gap-1.5">
                {sidecar.pickMusicDir && (
                  <button
                    type="button"
                    onClick={async () => {
                      const picked = await sidecar.pickMusicDir?.();
                      if (picked) {
                        setMusicDirDraft(picked);
                        const res = await setGciMusicDir(picked);
                        notify(
                          res.ok
                            ? `GCI music folder set to ${picked}`
                            : res.error || "Could not update GCI folder",
                          { tone: res.ok ? "success" : "warning" }
                        );
                      }
                    }}
                    className="inline-flex min-h-[36px] items-center gap-1 rounded-xl border border-white/10 bg-white/[0.06] px-2.5 text-xs font-semibold text-zinc-200 transition hover:bg-white/[0.12]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    Browse…
                  </button>
                )}
                <button
                  type="button"
                  disabled={musicDirDraft.trim() === gciMusicDir}
                  onClick={async () => {
                    const res = await setGciMusicDir(musicDirDraft);
                    notify(
                      res.ok
                        ? "Updated GCI music & download folder"
                        : res.error || "Could not update GCI folder",
                      { tone: res.ok ? "success" : "warning" }
                    );
                  }}
                  className="inline-flex min-h-[36px] items-center rounded-xl bg-violet-600 px-3 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:opacity-40"
                >
                  Save
                </button>
              </div>
            </div>
          </div>

          {/* Updates Folder */}
          <div className="space-y-1.5 border-t border-white/[0.06] pt-2.5">
            <div>
              <label
                htmlFor="gci-updates-dir-input"
                className="block text-[11px] font-semibold text-zinc-200"
              >
                Local LAN Updates Folder
              </label>
              <p className="mt-0.5 text-[10px] text-zinc-400">
                Directory scanned by the Local LAN Update Server for verified installer artifacts.
              </p>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id="gci-updates-dir-input"
                type="text"
                value={updatesDirDraft}
                onChange={(e) => setUpdatesDirDraft(e.target.value)}
                placeholder={gciState.defaultUpdatesDir || "Default: <userData>/gci-data/updates"}
                className="gamify-settings-input min-h-[36px] flex-1 rounded-xl px-3 font-mono text-[11px] outline-none placeholder:text-zinc-500"
              />
              <div className="flex shrink-0 items-center gap-1.5">
                {sidecar.pickUpdatesDir && (
                  <button
                    type="button"
                    onClick={async () => {
                      const picked = await sidecar.pickUpdatesDir?.();
                      if (picked) {
                        handleSaveUpdatesDir(picked);
                      }
                    }}
                    className="inline-flex min-h-[36px] items-center gap-1 rounded-xl border border-white/10 bg-white/[0.06] px-2.5 text-xs font-semibold text-zinc-200 transition hover:bg-white/[0.12]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    Browse…
                  </button>
                )}
                <button
                  type="button"
                  disabled={updatesDirDraft.trim() === updatesDir}
                  onClick={() => handleSaveUpdatesDir(updatesDirDraft)}
                  className="inline-flex min-h-[36px] items-center rounded-xl bg-violet-600 px-3 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:opacity-40"
                >
                  Save
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Expandable Live Log Viewer */}
      {gciState.installed && (
        <div className="overflow-hidden rounded-lg border border-white/[0.07] bg-black/25">
          <div className="flex items-center justify-between gap-2 px-3 py-2">
            <button
              type="button"
              onClick={() => setLogsOpen((prev) => !prev)}
              aria-expanded={logsOpen}
              className="flex flex-1 items-center gap-2 text-left text-[11px] font-semibold text-zinc-200 hover:text-white"
            >
              {logsOpen ? (
                <ChevronDown className="h-3.5 w-3.5 text-zinc-400" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-zinc-400" />
              )}
              <Terminal className="h-3.5 w-3.5 text-violet-300" />
              <span>Sidecar Live Logs</span>
              <span className="font-mono text-[10px] font-normal text-zinc-500">
                ({logLines.length} / 80 lines)
              </span>
            </button>

            {logsOpen && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void refreshLogs()}
                  disabled={loadingLogs}
                  title="Refresh logs"
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2 text-[10px] font-medium text-zinc-300 hover:bg-white/[0.1] hover:text-white disabled:opacity-45"
                >
                  <RefreshCw className={`h-3 w-3 ${loadingLogs ? "animate-spin" : ""}`} />
                  Refresh
                </button>
                <button
                  type="button"
                  disabled={logLines.length === 0}
                  onClick={() => {
                    void navigator.clipboard?.writeText(logLines.join("\n"));
                    notify("Copied GCI sidecar logs", { tone: "success" });
                  }}
                  title="Copy logs"
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2 text-[10px] font-medium text-zinc-300 hover:bg-white/[0.1] hover:text-white disabled:opacity-40"
                >
                  <Copy className="h-3 w-3" />
                  Copy
                </button>
              </div>
            )}
          </div>

          {logsOpen && (
            <pre
              ref={logContainerRef}
              className="max-h-52 overflow-auto border-t border-white/[0.06] bg-black/50 p-3 font-mono text-[10px] leading-relaxed text-zinc-300"
            >
              {logLines.length > 0
                ? logLines.join("\n")
                : "No sidecar output captured yet. Start Link Toolset to view live stdout/stderr logs."}
            </pre>
          )}
        </div>
      )}

      {/* Not-installed instructions */}
      {!gciState.installed && (
        <div className="rounded-lg border border-white/[0.07] bg-white/[0.02] px-3 py-2 text-[11px] text-zinc-400">
          <span className="font-semibold text-zinc-200">Optional Desktop Add-on:</span> Link Toolset
          is not installed by default. Check{" "}
          <span className="font-semibold text-zinc-200">Link Toolset</span> during the Windows
          installer, install{" "}
          <span className="font-mono text-zinc-200">gamify-connect-integrated</span> on Arch, or run{" "}
          <code className="rounded bg-white/[0.07] px-1.5 py-0.5 font-mono text-[10px] text-violet-200">
            ./deploy/install-gci-toolset.sh
          </code>{" "}
          to install it alongside Gamify Desktop.
        </div>
      )}
    </div>
  );
}
