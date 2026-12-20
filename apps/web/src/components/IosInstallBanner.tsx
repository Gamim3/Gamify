import { useEffect, useState } from "react";
import { Download, Share, X } from "lucide-react";
import { isIosNonStandaloneSafari, isStandalonePwa } from "../lib/audioEngine";
import { detectRuntimePlatform } from "../lib/nativeBridge";

const DISMISS_STORAGE_KEY = "gamify_ios_install_banner_dismissed_v1";

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: string[];
  prompt: () => Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

function loadDismissed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(DISMISS_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function saveDismissed(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(DISMISS_STORAGE_KEY, "1");
  } catch {
    // ignore storage errors (e.g. private browsing restrictions)
  }
}

function isNativeAppShell(): boolean {
  return detectRuntimePlatform() !== "web";
}

export function PwaInstallBanner() {
  const [dismissed, setDismissed] = useState<boolean>(() => loadDismissed());
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installing, setInstalling] = useState(false);
  const [installed, setInstalled] = useState(false);

  const isNative = isNativeAppShell();
  const standalone = isStandalonePwa();
  const showIosSafari = !isNative && !standalone && isIosNonStandaloneSafari();

  useEffect(() => {
    if (typeof window === "undefined" || isNative || standalone) return;

    const handleBeforeInstallPrompt = (event: Event) => {
      const promptEvent = event as BeforeInstallPromptEvent;
      if (typeof promptEvent.prompt !== "function") return;
      promptEvent.preventDefault();
      setDeferredPrompt(promptEvent);
    };

    const handleAppInstalled = () => {
      setInstalled(true);
      setDeferredPrompt(null);
    };

    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    window.addEventListener("appinstalled", handleAppInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
      window.removeEventListener("appinstalled", handleAppInstalled);
    };
  }, [isNative, standalone]);

  if (dismissed || installed || isNative || standalone) {
    return null;
  }

  const handleDismiss = () => {
    setDismissed(true);
    saveDismissed();
  };

  const handleInstallClick = async () => {
    if (!deferredPrompt || installing) return;
    setInstalling(true);
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice?.outcome === "accepted") {
        setInstalled(true);
      }
      setDeferredPrompt(null);
    } catch {
      // ignore cancelled/failed prompt errors
    } finally {
      setInstalling(false);
    }
  };

  if (deferredPrompt) {
    return (
      <div
        role="status"
        aria-live="polite"
        aria-label="Install Gamify App"
        data-testid="pwa-install-banner"
        className="flex items-center justify-between gap-2.5 border-b border-violet-400/20 bg-gradient-to-r from-violet-950/80 via-[#15122b]/90 to-indigo-950/80 py-2 pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.5rem,env(safe-area-inset-right))] text-xs text-zinc-100 backdrop-blur-md sm:px-5"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-violet-400/30 bg-violet-500/20 text-violet-200">
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
          <div className="min-w-0 leading-snug">
            <span className="font-semibold text-white">Install Gamify App:</span>{" "}
            <span className="text-zinc-200">
              Add to your device for standalone window mode, faster launch &amp; persistent offline
              cache.
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="pwa-install-btn"
            disabled={installing}
            onClick={() => void handleInstallClick()}
            className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg bg-violet-500 px-3 py-1 text-xs font-semibold text-white shadow-sm transition hover:bg-violet-400 active:scale-95 disabled:opacity-60"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            {installing ? "Installing…" : "Install Gamify App"}
          </button>
          <button
            type="button"
            onClick={handleDismiss}
            aria-label="Dismiss install banner"
            className="inline-flex min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-white/[0.08] hover:text-white active:scale-95"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  if (!showIosSafari) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="Install Gamify on iOS"
      data-testid="ios-install-banner"
      className="flex items-center justify-between gap-2.5 border-b border-sky-400/20 bg-gradient-to-r from-sky-950/80 via-[#11172a]/90 to-indigo-950/80 py-2 pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.5rem,env(safe-area-inset-right))] text-xs text-zinc-100 backdrop-blur-md sm:px-5"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-sky-400/30 bg-sky-500/20 text-sky-200">
          <Share className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        <div className="min-w-0 leading-snug">
          <span className="font-semibold text-white">Install Gamify:</span>{" "}
          <span className="text-zinc-200">
            Tap <span className="font-semibold text-sky-200">Share &rarr; Add to Home Screen</span>{" "}
            for uninterrupted lock-screen playback &amp; persistent offline cache.
          </span>
        </div>
      </div>
      <button
        type="button"
        onClick={handleDismiss}
        aria-label="Dismiss iOS install banner"
        className="inline-flex min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-white/[0.08] hover:text-white active:scale-95"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}

export const IosInstallBanner = PwaInstallBanner;
