import { useEffect, useState } from "react";
import {
  AlertCircle,
  Cast,
  ChevronDown,
  Disc3,
  Eye,
  EyeOff,
  HardDrive,
  Headphones,
  Loader2,
  LogIn,
  Sparkles,
  Users,
  Waves,
} from "lucide-react";
import { isInsecureRemoteCompanionUrl } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { detectRuntimePlatform } from "../lib/nativeBridge";
import type { MusicProviderType } from "../types/music";

const PROVIDER_OPTIONS: Array<{
  type: MusicProviderType;
  label: string;
  shortLabel: string;
  urlLabel: string;
  urlPlaceholder: string;
}> = [
  {
    type: "subsonic",
    label: "Navidrome / OpenSubsonic",
    shortLabel: "Navidrome",
    urlLabel: "Navidrome Server URL",
    urlPlaceholder: "https://navidrome.yourdomain.com",
  },
  {
    type: "jellyfin",
    label: "Jellyfin",
    shortLabel: "Jellyfin",
    urlLabel: "Jellyfin Server URL",
    urlPlaceholder: "https://jellyfin.yourdomain.com",
  },
  {
    type: "plex",
    label: "Plex",
    shortLabel: "Plex",
    urlLabel: "Plex Server URL",
    urlPlaceholder: "http://192.168.1.10:32400",
  },
];

export function LoginPage() {
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const authError = useEmifyStore((s) => s.authError);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const rememberSession = useEmifyStore((s) => s.rememberSession);
  const login = useEmifyStore((s) => s.login);
  const enterGuestJam = useEmifyStore((s) => s.enterGuestJam);
  const enterLocalLibraryMode = useEmifyStore((s) => s.enterLocalLibraryMode);

  const [providerType, setProviderType] = useState<MusicProviderType>(
    serverConfig.providerType ?? "subsonic"
  );
  const [navidromeUrl, setNavidromeUrl] = useState(serverConfig.navidromeUrl || "");
  const [username, setUsername] = useState(serverConfig.username || "");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [apiKey, setApiKey] = useState(serverConfig.apiKey || "");
  const [showApiKey, setShowApiKey] = useState(false);
  const [companionUrl, setCompanionUrl] = useState(serverConfig.companionUrl || "");
  const [showAdvanced, setShowAdvanced] = useState(Boolean(serverConfig.companionUrl));
  const [remember, setRemember] = useState(rememberSession);
  const [localError, setLocalError] = useState<string | null>(null);

  const [jamCode, setJamCode] = useState("");

  const activeProviderMeta =
    PROVIDER_OPTIONS.find((p) => p.type === providerType) ?? PROVIDER_OPTIONS[0];

  useEffect(() => {
    setProviderType((prev) =>
      prev === "subsonic" && serverConfig.providerType ? serverConfig.providerType : prev
    );
    setNavidromeUrl((prev) => prev || serverConfig.navidromeUrl || "");
    setUsername((prev) => prev || serverConfig.username || "");
    if (serverConfig.companionUrl) {
      setCompanionUrl((prev) => prev || serverConfig.companionUrl || "");
      setShowAdvanced(true);
    }
    setRemember(rememberSession);
  }, [
    serverConfig.providerType,
    serverConfig.navidromeUrl,
    serverConfig.username,
    serverConfig.companionUrl,
    rememberSession,
  ]);

  const isAuthenticating = sessionStatus === "authenticating";
  const displayError = localError ?? authError;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);

    const trimmedUrl = navidromeUrl.trim();
    const trimmedUser = username.trim();
    const trimmedKey = apiKey.trim();

    if (!trimmedUrl) {
      setLocalError(`Enter your ${activeProviderMeta.urlLabel}.`);
      return;
    }

    if (providerType === "subsonic") {
      if (!trimmedUser) {
        setLocalError("Enter your Navidrome username.");
        return;
      }
      if (!password) {
        setLocalError("Enter your Navidrome password.");
        return;
      }
    } else if (providerType === "jellyfin") {
      if (!trimmedKey && (!trimmedUser || !password)) {
        setLocalError("Enter your Jellyfin username and password, or provide an API key.");
        return;
      }
    } else if (providerType === "plex") {
      if (!trimmedKey) {
        setLocalError("Enter your X-Plex-Token.");
        return;
      }
    }

    await login(
      {
        providerType,
        navidromeUrl: trimmedUrl,
        username: trimmedUser,
        password,
        apiKey: trimmedKey || undefined,
        companionUrl: companionUrl.trim(),
        demoMode: false,
      },
      remember
    );
  };

  const handleJamJoin = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = jamCode.trim();
    if (!cleaned) {
      setLocalError("Enter a Jam room code to join as a guest.");
      return;
    }
    setLocalError(null);
    enterGuestJam(cleaned);
  };

  return (
    <div className="relative isolate h-dvh w-full overflow-y-auto overflow-x-hidden bg-[#08090f] text-zinc-100">
      {/* Fullscreen-Player Animated UltraBlur Backdrop */}
      <div className="pointer-events-none fixed inset-0 z-0 overflow-clip bg-[#08090f]" aria-hidden="true">
        <div
          className="animate-mesh-a absolute left-0 top-0 h-[62vh] w-[62vw] rounded-full opacity-30 blur-[150px]"
          style={{ background: "radial-gradient(circle, #6366f1, transparent 70%)" }}
        />
        <div
          className="animate-mesh-b absolute bottom-0 right-0 h-[62vh] w-[62vw] rounded-full opacity-25 blur-[150px]"
          style={{ background: "radial-gradient(circle, #4c1d95, transparent 70%)" }}
        />
        <div className="absolute inset-0 bg-gradient-to-b from-[#08090f]/45 via-transparent to-[#08090f]/80" />
      </div>

      <div className="relative z-10 mx-auto grid min-h-full w-full max-w-6xl grid-cols-1 items-center gap-8 px-5 py-8 pt-[max(2rem,env(safe-area-inset-top))] pb-[max(2rem,env(safe-area-inset-bottom))] pl-[max(1.25rem,env(safe-area-inset-left))] pr-[max(1.25rem,env(safe-area-inset-right))] sm:px-8 lg:grid-cols-12 lg:gap-12">
        {/* Left Atmospheric Stage (Desktop Showcase echoing Home & Fullscreen 3D CoverFlow) */}
        <section className="hidden flex-col items-start justify-center space-y-8 lg:col-span-7 lg:flex">
          <div className="space-y-4">
            <img
              src="/icons/Fulllogo.svg"
              alt="Gamify"
              draggable={false}
              className="h-20 w-auto max-w-[260px] object-contain drop-shadow-[0_0_32px_rgba(139,92,246,0.38)]"
            />
            <p className="max-w-md text-base leading-relaxed text-zinc-300/90">
              Your personal Navidrome, Jellyfin, or Plex library, reimagined with 3D cover shelves,
              dual-deck FlowMix, synced lyrics, and live Listening Rooms.
            </p>
          </div>

          {/* 3D Glass CoverFlow Accent Strip (echoes Home & Fullscreen 3D tiles) */}
          <div
            aria-hidden="true"
            className="relative flex h-44 w-full max-w-md items-center justify-start pl-4"
            style={{ perspective: "900px" }}
          >
            <div
              className="absolute left-0 flex h-36 w-36 flex-col justify-between rounded-2xl border border-white/[0.08] bg-gradient-to-br from-indigo-950/70 via-[#121320]/80 to-[#0a0b12]/90 p-3.5 shadow-2xl backdrop-blur-xl"
              style={{ transform: "translate3d(0px, 6px, -70px) rotateY(22deg) scale(0.9)" }}
            >
              <Waves className="h-5 w-5 text-sky-300/80" />
              <div>
                <div className="text-[11px] font-semibold text-white/90">AudioMuse-AI</div>
                <div className="text-[10px] text-zinc-400">Sonic radio &amp; matches</div>
              </div>
            </div>

            <div
              className="relative z-20 flex h-40 w-40 flex-col justify-between rounded-2xl border border-violet-400/30 bg-gradient-to-br from-violet-600/30 via-[#171828]/90 to-[#0c0d16]/95 p-4 shadow-2xl shadow-violet-950/50 backdrop-blur-2xl"
              style={{ transform: "translate3d(96px, 0px, 10px) rotateY(0deg)" }}
            >
              <div className="flex items-center justify-between">
                <Disc3 className="h-6 w-6 text-violet-300" />
                <span className="rounded-full bg-violet-500/25 px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-violet-200">
                  Lossless
                </span>
              </div>
              <div>
                <div className="text-xs font-bold text-white">Dual-Deck FlowMix</div>
                <div className="text-[10px] text-zinc-400">BPM-aware crossfades</div>
              </div>
            </div>

            <div
              className="absolute left-0 z-10 flex h-36 w-36 flex-col justify-between rounded-2xl border border-white/[0.08] bg-gradient-to-br from-purple-950/70 via-[#121320]/80 to-[#0a0b12]/90 p-3.5 shadow-2xl backdrop-blur-xl"
              style={{ transform: "translate3d(206px, 6px, -70px) rotateY(-22deg) scale(0.9)" }}
            >
              <Cast className="h-5 w-5 text-violet-300/80" />
              <div>
                <div className="text-[11px] font-semibold text-white/90">Jamify &amp; Connect</div>
                <div className="text-[10px] text-zinc-400">Listen together live</div>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-400">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.04] px-3 py-1">
              <Headphones className="h-3 w-3 text-violet-400" /> Navidrome · Jellyfin · Plex
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.04] px-3 py-1">
              <Sparkles className="h-3 w-3 text-violet-400" /> Offline Cache &amp; Synced Lyrics
            </span>
          </div>
        </section>

        {/* Right Borderless Auth Column (sits directly on the Fullscreen UltraBlur canvas) */}
        <main className="mx-auto w-full min-w-0 max-w-[400px] lg:col-span-5 lg:max-w-none lg:border-l lg:border-white/[0.07] lg:pl-12">
          {/* Mobile Brand Header (hidden on desktop where Left Stage shows the full logo) */}
          <div className="mb-6 flex flex-col items-center text-center lg:mb-5 lg:items-start lg:text-left">
            <img
              src="/icons/Fulllogo.svg"
              alt="Gamify"
              draggable={false}
              className="mb-2 h-14 w-auto max-w-[190px] object-contain drop-shadow-[0_0_24px_rgba(139,92,246,0.35)] lg:hidden"
            />
            <h1 className="text-xl font-bold tracking-tight text-white sm:text-2xl">
              Welcome back
            </h1>
            <p className="mt-0.5 text-xs text-zinc-400">
              Sign in to connect your {activeProviderMeta.label} server
            </p>
          </div>

          {/* Server Type Selector */}
          <div
            role="group"
            aria-label="Music server type"
            className="mb-4 grid grid-cols-3 gap-1.5 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-1"
          >
            {PROVIDER_OPTIONS.map((opt) => {
              const selected = providerType === opt.type;
              return (
                <button
                  key={opt.type}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => {
                    setProviderType(opt.type);
                    setLocalError(null);
                  }}
                  className={`min-h-[38px] rounded-xl px-2 py-1.5 text-[11px] font-semibold transition ${
                    selected
                      ? "bg-violet-500/25 text-white ring-1 ring-violet-400/45 shadow-sm"
                      : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
                  }`}
                >
                  <span className="hidden sm:inline">{opt.type === "subsonic" ? "Navidrome" : opt.label}</span>
                  <span className="sm:hidden">{opt.shortLabel}</span>
                </button>
              );
            })}
          </div>

          {/* Primary Server Auth Form */}
          <form onSubmit={handleSubmit} className="space-y-3.5" noValidate>
            <div>
              <label
                htmlFor="login-navidrome-url"
                className="mb-1.5 block text-[11px] font-medium text-zinc-400"
              >
                {activeProviderMeta.urlLabel}
              </label>
              <input
                id="login-navidrome-url"
                type="url"
                inputMode="url"
                autoComplete="url"
                required
                value={navidromeUrl}
                onChange={(e) => setNavidromeUrl(e.target.value)}
                placeholder={activeProviderMeta.urlPlaceholder}
                className="min-h-[44px] w-full min-w-0 rounded-2xl border border-white/[0.08] bg-white/[0.04] px-3.5 py-2.5 text-base text-white placeholder-zinc-500 outline-none transition focus:border-violet-400/55 focus:bg-white/[0.07] focus:ring-2 focus:ring-violet-500/15 sm:text-sm"
              />
            </div>

            {providerType !== "plex" && (
              <>
                <div>
                  <label
                    htmlFor="login-username"
                    className="mb-1.5 block text-[11px] font-medium text-zinc-400"
                  >
                    Username{providerType === "jellyfin" ? " (or use API key below)" : ""}
                  </label>
                  <input
                    id="login-username"
                    type="text"
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    required={providerType === "subsonic"}
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="admin"
                    className="min-h-[44px] w-full min-w-0 rounded-2xl border border-white/[0.08] bg-white/[0.04] px-3.5 py-2.5 text-base text-white placeholder-zinc-500 outline-none transition focus:border-violet-400/55 focus:bg-white/[0.07] focus:ring-2 focus:ring-violet-500/15 sm:text-sm"
                  />
                </div>

                <div>
                  <label
                    htmlFor="login-password"
                    className="mb-1.5 block text-[11px] font-medium text-zinc-400"
                  >
                    Password
                  </label>
                  <div className="relative flex items-center">
                    <input
                      id="login-password"
                      type={showPassword ? "text" : "password"}
                      autoComplete="current-password"
                      required={providerType === "subsonic"}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                      className="min-h-[44px] w-full min-w-0 rounded-2xl border border-white/[0.08] bg-white/[0.04] py-2.5 pl-3.5 pr-12 text-base text-white placeholder-zinc-500 outline-none transition focus:border-violet-400/55 focus:bg-white/[0.07] focus:ring-2 focus:ring-violet-500/15 sm:text-sm"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? "Hide password" : "Show password"}
                      className="absolute right-0.5 flex min-h-[44px] min-w-[44px] items-center justify-center rounded-2xl text-zinc-400 transition hover:text-zinc-200"
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
              </>
            )}

            {(providerType === "jellyfin" || providerType === "plex") && (
              <div>
                <label
                  htmlFor="login-api-key"
                  className="mb-1.5 block text-[11px] font-medium text-zinc-400"
                >
                  {providerType === "plex" ? "X-Plex-Token" : "Jellyfin API Key (Optional)"}
                </label>
                <div className="relative flex items-center">
                  <input
                    id="login-api-key"
                    type={showApiKey ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    required={providerType === "plex"}
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={
                      providerType === "plex"
                        ? "Enter your X-Plex-Token"
                        : "Optional API key (skips password login)"
                    }
                    className="min-h-[44px] w-full min-w-0 rounded-2xl border border-white/[0.08] bg-white/[0.04] py-2.5 pl-3.5 pr-12 text-base text-white placeholder-zinc-500 outline-none transition focus:border-violet-400/55 focus:bg-white/[0.07] focus:ring-2 focus:ring-violet-500/15 sm:text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => setShowApiKey((v) => !v)}
                    aria-label={showApiKey ? "Hide token" : "Show token"}
                    className="absolute right-0.5 flex min-h-[44px] min-w-[44px] items-center justify-center rounded-2xl text-zinc-400 transition hover:text-zinc-200"
                  >
                    {showApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
            )}

            {/* Collapsible Advanced Gamify Connect URL */}
            <div>
              <button
                type="button"
                aria-expanded={showAdvanced}
                onClick={() => setShowAdvanced((v) => !v)}
                className="flex min-h-[40px] w-full items-center justify-between rounded-xl px-1 text-[11px] font-medium text-zinc-400 transition hover:text-zinc-200"
              >
                <span>Gamify Link URL (Optional)</span>
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform duration-200 ${
                    showAdvanced ? "rotate-180" : ""
                  }`}
                />
              </button>

              {showAdvanced && (
                <div className="mt-1 space-y-1.5">
                  <input
                    id="login-companion-url"
                    type="url"
                    inputMode="url"
                    value={companionUrl}
                    onChange={(e) => setCompanionUrl(e.target.value)}
                    placeholder="http://localhost:4534"
                    aria-label="Gamify Link URL"
                    className="min-h-[44px] w-full min-w-0 rounded-2xl border border-white/[0.08] bg-white/[0.04] px-3.5 py-2.5 text-base text-white placeholder-zinc-500 outline-none transition focus:border-violet-400/55 focus:bg-white/[0.07] focus:ring-2 focus:ring-violet-500/15 sm:text-sm"
                  />
                  <p className="px-1 text-[11px] text-zinc-500">
                    Auto-detected when using a unified Gamify server URL. Only needed if Gamify Link runs on a separate address.
                  </p>
                  {isInsecureRemoteCompanionUrl(companionUrl) && (
                    <div
                      role="status"
                      data-testid="insecure-companion-url-warning"
                      className="flex items-start gap-2 rounded-xl border border-amber-400/25 bg-amber-500/[0.08] px-3 py-2 text-[11px] leading-relaxed text-amber-200"
                    >
                      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
                      <span>
                        Plain HTTP on a remote host sends session credentials unencrypted over the network.
                        Use <strong className="font-semibold text-amber-100">HTTPS</strong> behind a reverse proxy for non-local connections.
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Remember session */}
            <label
              htmlFor="login-remember"
              className="flex min-h-[40px] cursor-pointer items-center gap-2.5 px-1 select-none"
            >
              <input
                id="login-remember"
                type="checkbox"
                checked={remember}
                onChange={(e) => setRemember(e.target.checked)}
                className="h-4 w-4 rounded border-white/20 bg-white/5 accent-violet-400"
              />
              <span className="flex flex-col">
                <span className="text-xs font-medium text-zinc-200">Remember session</span>
                <span className="text-[11px] text-zinc-500">Stay signed in on this browser</span>
              </span>
            </label>

            {/* Inline Error Banner */}
            {displayError && (
              <div
                role="alert"
                aria-live="polite"
                className="flex items-start gap-2.5 rounded-2xl border border-amber-400/25 bg-amber-500/[0.08] px-3.5 py-2.5 text-xs text-amber-200"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
                <span>{displayError}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={isAuthenticating}
              className="mt-1 flex min-h-[44px] w-full items-center justify-center gap-2 rounded-full bg-white px-5 py-2.5 text-sm font-semibold text-black shadow-xl shadow-white/10 transition hover:scale-[1.01] hover:bg-zinc-100 active:scale-[0.99] disabled:opacity-60"
            >
              {isAuthenticating ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Signing in…
                </>
              ) : (
                <>
                  <LogIn className="h-4 w-4" />
                  Sign In
                </>
              )}
            </button>
          </form>

          {/* Prominent Jamify Guest Join Section */}
          <div className="my-5 flex items-center gap-3">
            <div className="h-px flex-1 bg-white/[0.08]" />
            <span className="text-[10px] font-medium uppercase tracking-widest text-zinc-400">
              or listen together
            </span>
            <div className="h-px flex-1 bg-white/[0.08]" />
          </div>

          <section
            aria-label="Join a Jamify Session"
            className="rounded-2xl border border-violet-400/25 bg-gradient-to-br from-violet-500/[0.12] via-white/[0.04] to-transparent p-4 shadow-lg shadow-violet-950/20 backdrop-blur-xl"
          >
            <div className="mb-3 flex items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-violet-500/20 text-violet-300 ring-1 ring-violet-400/30">
                <Users className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-white">Join a Jam</h2>
                <p className="text-[11px] text-zinc-400">
                  Enter a Jamify room code to listen live as a guest
                </p>
              </div>
            </div>

            <form onSubmit={handleJamJoin} className="flex gap-2">
              <input
                type="text"
                value={jamCode}
                onChange={(e) => setJamCode(e.target.value)}
                placeholder="GAMIFY-1A2B"
                aria-label="Jam room code"
                className="min-h-[42px] min-w-0 flex-1 rounded-full border border-white/[0.12] bg-black/30 px-4 py-2 text-base font-medium tracking-wider uppercase text-white placeholder-zinc-500 outline-none transition focus:border-violet-400/70 focus:bg-black/45 focus:ring-2 focus:ring-violet-500/20 sm:text-sm"
              />
              <button
                type="submit"
                className="min-h-[42px] shrink-0 rounded-full bg-violet-500 px-5 text-xs font-semibold text-white shadow-md shadow-violet-500/25 transition hover:bg-violet-400 active:scale-[0.98]"
              >
                Join Jam
              </button>
            </form>
          </section>

          {/* Local Library Only Mode (Desktop & Mobile apps only — never shown on Web) */}
          {detectRuntimePlatform() !== "web" && (
            <section
              aria-label="Local Library Only"
              className="mt-3 flex items-center justify-between gap-3 rounded-2xl border border-white/[0.08] bg-white/[0.03] px-4 py-3 backdrop-blur-xl transition hover:border-white/[0.14] hover:bg-white/[0.05]"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-white/[0.06] text-zinc-200 ring-1 ring-white/[0.1]">
                  <HardDrive className="h-4 w-4 text-violet-300" />
                </div>
                <div className="min-w-0">
                  <h2 className="text-xs font-semibold text-white">Local Library Only</h2>
                  <p className="truncate text-[11px] text-zinc-400">
                    Play files &amp; folders from this device — no server needed
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void enterLocalLibraryMode()}
                className="min-h-[36px] shrink-0 rounded-full border border-white/[0.12] bg-white/[0.06] px-3.5 text-[11px] font-semibold text-zinc-100 transition hover:bg-white/[0.14]"
              >
                Open Local
              </button>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
