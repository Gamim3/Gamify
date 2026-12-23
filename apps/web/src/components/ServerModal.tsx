import { useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, HardDrive, Loader2, LogOut, Plus, Server, Trash2, X } from "lucide-react";
import { isInsecureRemoteCompanionUrl } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { detectRuntimePlatform } from "../lib/nativeBridge";
import type { MusicProviderType } from "../types/music";

const PROVIDER_OPTIONS: Array<{
  type: MusicProviderType;
  label: string;
  urlLabel: string;
  urlPlaceholder: string;
}> = [
  {
    type: "subsonic",
    label: "Navidrome / OpenSubsonic",
    urlLabel: "Navidrome Server URL",
    urlPlaceholder: "https://navidrome.yourdomain.com",
  },
  {
    type: "jellyfin",
    label: "Jellyfin",
    urlLabel: "Jellyfin Server URL",
    urlPlaceholder: "https://jellyfin.yourdomain.com",
  },
  {
    type: "plex",
    label: "Plex",
    urlLabel: "Plex Server URL",
    urlPlaceholder: "http://192.168.1.10:32400",
  },
];

export function ServerModal() {
  const open = useEmifyStore((s) => s.serverModalOpen);
  const setOpen = useEmifyStore((s) => s.setServerModalOpen);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const rememberSession = useEmifyStore((s) => s.rememberSession);
  const connectionStatus = useEmifyStore((s) => s.connectionStatus);
  const authError = useEmifyStore((s) => s.authError);
  const savedServers = useEmifyStore((s) => s.savedServers);
  const activeServerId = useEmifyStore((s) => s.activeServerId);
  const login = useEmifyStore((s) => s.login);
  const switchServer = useEmifyStore((s) => s.switchServer);
  const removeServerProfile = useEmifyStore((s) => s.removeServerProfile);
  const logout = useEmifyStore((s) => s.logout);
  const enterLocalLibraryMode = useEmifyStore((s) => s.enterLocalLibraryMode);

  const [providerType, setProviderType] = useState<MusicProviderType>(
    serverConfig.providerType ?? "subsonic"
  );
  const [navidromeUrl, setNavidromeUrl] = useState(serverConfig.navidromeUrl || "");
  const [username, setUsername] = useState(serverConfig.username || "");
  const [password, setPassword] = useState("");
  const [apiKey, setApiKey] = useState(serverConfig.apiKey || "");
  const [companionUrl, setCompanionUrl] = useState(serverConfig.companionUrl || "");
  const [remember, setRemember] = useState(rememberSession);
  const [addingNew, setAddingNew] = useState(false);
  const urlInputRef = useRef<HTMLInputElement>(null);

  const activeProviderMeta =
    PROVIDER_OPTIONS.find((p) => p.type === providerType) ?? PROVIDER_OPTIONS[0];

  useEffect(() => {
    if (open) {
      setAddingNew(false);
      setProviderType(serverConfig.providerType ?? "subsonic");
      setNavidromeUrl(serverConfig.navidromeUrl || "");
      setUsername(serverConfig.username || "");
      setPassword("");
      setApiKey(serverConfig.apiKey || "");
      setCompanionUrl(serverConfig.companionUrl || "");
      setRemember(rememberSession);
    }
  }, [
    open,
    serverConfig.providerType,
    serverConfig.navidromeUrl,
    serverConfig.username,
    serverConfig.apiKey,
    serverConfig.companionUrl,
    rememberSession,
  ]);

  const handleStartAddServer = () => {
    setAddingNew(true);
    setProviderType("subsonic");
    setNavidromeUrl("");
    setUsername("");
    setPassword("");
    setApiKey("");
    setCompanionUrl("");
    setRemember(true);
    setTimeout(() => urlInputRef.current?.focus(), 0);
  };

  const handleCancelAddServer = () => {
    setAddingNew(false);
    setProviderType(serverConfig.providerType ?? "subsonic");
    setNavidromeUrl(serverConfig.navidromeUrl || "");
    setUsername(serverConfig.username || "");
    setPassword("");
    setApiKey(serverConfig.apiKey || "");
    setCompanionUrl(serverConfig.companionUrl || "");
    setRemember(rememberSession);
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, setOpen]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await login(
      {
        providerType,
        navidromeUrl,
        username,
        password,
        apiKey: apiKey.trim() || undefined,
        companionUrl,
        demoMode: false,
      },
      remember
    );
  };

  const handleSignOut = () => {
    setOpen(false);
    logout();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="server-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] backdrop-blur-md sm:p-4"
    >
      <div className="max-h-[90dvh] w-full min-w-0 max-w-lg overflow-y-auto rounded-3xl border border-white/[0.11] bg-[#0f1018]/97 p-5 shadow-2xl shadow-black/90 backdrop-blur-3xl sm:p-6">
        <div className="mb-5 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-violet-500/20 text-violet-400">
              <Server className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h2 id="server-modal-title" className="truncate text-lg font-bold text-white">
                {providerType === "jellyfin"
                  ? "Jellyfin Server"
                  : providerType === "plex"
                    ? "Plex Server"
                    : "Navidrome Server"}
              </h2>
              <p className="text-xs text-zinc-400">
                Navidrome / OpenSubsonic · Jellyfin · Plex + optional Gamify Link
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="Close server settings"
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl p-2 text-zinc-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mb-5 space-y-2 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3">
          <div className="flex items-center justify-between gap-2 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            <div className="flex items-center gap-2">
              <span>Multi-Server Profiles ({savedServers.length})</span>
              <span className="hidden text-[10px] font-normal normal-case text-zinc-500 sm:inline">
                · Isolated offline caches
              </span>
            </div>
            {addingNew ? (
              <button
                type="button"
                onClick={handleCancelAddServer}
                className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] font-semibold normal-case text-zinc-300 transition hover:bg-white/10 hover:text-white"
              >
                Cancel
              </button>
            ) : (
              <button
                type="button"
                onClick={handleStartAddServer}
                className="inline-flex items-center gap-1 rounded-full border border-violet-400/35 bg-violet-500/20 px-2.5 py-1 text-[11px] font-semibold normal-case text-violet-100 transition hover:bg-violet-500/30"
              >
                <Plus className="h-3 w-3" />
                Add Server
              </button>
            )}
          </div>
          {savedServers.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/[0.08] bg-black/20 px-3 py-2.5 text-[11px] text-zinc-400">
              Sign in with <strong>Remember Session</strong> enabled to save multiple Navidrome servers here and switch between them with isolated offline caches.
            </div>
          ) : (
            <div className="space-y-1.5">
              {savedServers.map((srv) => {
                const isActive = srv.serverId === activeServerId;
                return (
                  <div
                    key={srv.serverId}
                    className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs transition ${
                      isActive
                        ? "border-violet-400/40 bg-violet-500/15 text-white"
                        : "border-white/[0.06] bg-white/[0.02] text-zinc-300 hover:bg-white/[0.06]"
                    }`}
                  >
                    <button
                      type="button"
                      disabled={isActive || connectionStatus === "connecting"}
                      onClick={() => {
                        void switchServer(srv.serverId).then((ok) => {
                          if (ok) setOpen(false);
                        });
                      }}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="flex items-center gap-1.5 font-semibold">
                        <span className="truncate">{srv.label}</span>
                        {isActive && (
                          <span className="shrink-0 rounded-full bg-emerald-500/20 px-1.5 py-0.5 text-[10px] text-emerald-300">
                            Active
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[11px] text-zinc-500">{srv.navidromeUrl}</div>
                    </button>
                    <button
                      type="button"
                      onClick={() => void removeServerProfile(srv.serverId)}
                      aria-label={`Remove ${srv.label}`}
                      title="Remove saved server & its offline cache"
                      className="rounded-lg p-1.5 text-zinc-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {addingNew && (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-violet-400/30 bg-violet-500/10 px-3 py-2 text-xs text-violet-100">
              <span>Adding a new {activeProviderMeta.label} server — your existing profiles stay saved.</span>
            </div>
          )}

          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-300">Server Type</label>
            <div
              role="group"
              aria-label="Music server type"
              className="grid grid-cols-3 gap-1.5 rounded-xl border border-white/10 bg-white/[0.03] p-1"
            >
              {PROVIDER_OPTIONS.map((opt) => {
                const selected = providerType === opt.type;
                return (
                  <button
                    key={opt.type}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setProviderType(opt.type)}
                    className={`min-h-[36px] rounded-lg px-2 py-1.5 text-xs font-semibold transition ${
                      selected
                        ? "bg-violet-500/25 text-white ring-1 ring-violet-400/45"
                        : "text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200"
                    }`}
                  >
                    {opt.type === "subsonic" ? "Navidrome" : opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-300">
              {activeProviderMeta.urlLabel}
            </label>
            <input
              ref={urlInputRef}
              type="url"
              required
              value={navidromeUrl}
              onChange={(e) => setNavidromeUrl(e.target.value)}
              placeholder={activeProviderMeta.urlPlaceholder}
              className="min-h-[44px] w-full rounded-xl border border-white/10 bg-white/5 px-3.5 py-2.5 text-base text-white placeholder-zinc-500 outline-none focus:border-violet-500/60 sm:text-sm"
            />
          </div>

          {providerType !== "plex" && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-zinc-300">
                  Username{providerType === "jellyfin" ? " (optional w/ key)" : ""}
                </label>
                <input
                  type="text"
                  required={providerType === "subsonic"}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="admin"
                  className="min-h-[44px] w-full rounded-xl border border-white/10 bg-white/5 px-3.5 py-2.5 text-base text-white placeholder-zinc-500 outline-none focus:border-violet-500/60 sm:text-sm"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-zinc-300">Password</label>
                <input
                  type="password"
                  required={providerType === "subsonic"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={addingNew ? "Enter server password" : "Enter password to reconnect"}
                  className="min-h-[44px] w-full rounded-xl border border-white/10 bg-white/5 px-3.5 py-2.5 text-base text-white placeholder-zinc-500 outline-none focus:border-violet-500/60 sm:text-sm"
                />
              </div>
            </div>
          )}

          {(providerType === "jellyfin" || providerType === "plex") && (
            <div>
              <label className="mb-1.5 block text-xs font-medium text-zinc-300">
                {providerType === "plex" ? "X-Plex-Token" : "Jellyfin API Key (Optional)"}
              </label>
              <input
                type="password"
                required={providerType === "plex"}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={
                  providerType === "plex"
                    ? "Enter your X-Plex-Token"
                    : "Optional API key (skips password login)"
                }
                className="min-h-[44px] w-full rounded-xl border border-white/10 bg-white/5 px-3.5 py-2.5 text-base text-white placeholder-zinc-500 outline-none focus:border-violet-500/60 sm:text-sm"
              />
            </div>
          )}

          <div>
            <label className="mb-1.5 flex items-center justify-between text-xs font-medium text-zinc-300">
              <span>Gamify Link URL (Optional)</span>
              <span className="text-[11px] text-zinc-500">Unlocks Uploads, Connect &amp; Jam</span>
            </label>
            <input
              type="url"
              value={companionUrl}
              onChange={(e) => setCompanionUrl(e.target.value)}
              placeholder="http://localhost:4534"
              className="min-h-[44px] w-full rounded-xl border border-white/10 bg-white/5 px-3.5 py-2.5 text-base text-white placeholder-zinc-500 outline-none focus:border-violet-500/60 sm:text-sm"
            />
            {isInsecureRemoteCompanionUrl(companionUrl) && (
              <div
                role="status"
                data-testid="insecure-companion-url-warning"
                className="mt-2 flex items-start gap-2 rounded-xl border border-amber-400/25 bg-amber-500/[0.08] px-3 py-2 text-[11px] leading-relaxed text-amber-200"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
                <span>
                  Plain HTTP on a remote host sends session credentials unencrypted over the network.
                  Use <strong className="font-semibold text-amber-100">HTTPS</strong> behind a reverse proxy (e.g. nginx or Caddy) for non-local connections.
                </span>
              </div>
            )}
          </div>

          <label className="flex min-h-[44px] cursor-pointer items-center gap-2.5 select-none">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
              className="h-4 w-4 rounded border-white/20 bg-white/5 accent-violet-500"
            />
            <span className="text-xs font-medium text-zinc-300">Remember session on this browser</span>
          </label>

          {authError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-amber-400/25 bg-amber-500/[0.08] px-3.5 py-2.5 text-xs text-amber-200"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
              <span>{authError}</span>
            </div>
          )}

          <div className="flex flex-col-reverse gap-2.5 pt-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleSignOut}
                className="flex min-h-[42px] items-center justify-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-3.5 py-2 text-xs font-semibold text-zinc-300 transition hover:bg-white/10 hover:text-white"
              >
                <LogOut className="h-3.5 w-3.5" />
                Sign Out
              </button>
              {detectRuntimePlatform() !== "web" && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    void enterLocalLibraryMode();
                  }}
                  className="flex min-h-[42px] items-center justify-center gap-1.5 rounded-full border border-violet-400/25 bg-violet-500/10 px-3.5 py-2 text-xs font-semibold text-violet-200 transition hover:bg-violet-500/20"
                >
                  <HardDrive className="h-3.5 w-3.5" />
                  Local Only
                </button>
              )}
            </div>

            <button
              type="submit"
              disabled={connectionStatus === "connecting"}
              className="flex min-h-[42px] items-center justify-center gap-2 rounded-full bg-violet-600 px-5 py-2.5 text-sm font-semibold text-white shadow-lg shadow-violet-600/20 transition hover:bg-violet-500 disabled:opacity-60"
            >
              {connectionStatus === "connecting" ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <CheckCircle2 className="h-4 w-4" />
              )}
              {addingNew ? "Add & Connect" : "Test & Connect"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
