import { useCallback, useEffect, useRef, useState } from "react";

export const FIRST_BOOT_SEEN_KEY = "gamify_splash_seen_v2";

function shouldPlaySplash(): boolean {
  if (typeof window === "undefined") return false;
  // Never block automated jsdom/Vitest runs
  if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) {
    return false;
  }
  try {
    if (window.sessionStorage.getItem(FIRST_BOOT_SEEN_KEY) === "1") {
      return false;
    }
  } catch {
    return false;
  }
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    try {
      window.sessionStorage.setItem(FIRST_BOOT_SEEN_KEY, "1");
    } catch {
      // ignore storage errors
    }
    return false;
  }
  return true;
}

export function FirstBootSplash() {
  const [visible, setVisible] = useState<boolean>(() => shouldPlaySplash());
  const [phase, setPhase] = useState<"enter" | "hold" | "exit">("enter");
  const dismissedRef = useRef(false);

  const dismiss = useCallback(() => {
    if (dismissedRef.current) return;
    dismissedRef.current = true;
    try {
      window.sessionStorage.setItem(FIRST_BOOT_SEEN_KEY, "1");
    } catch {
      // ignore storage errors
    }
    setPhase("exit");
    window.setTimeout(() => {
      setVisible(false);
    }, 750);
  }, []);

  useEffect(() => {
    if (!visible) return;

    // Trigger smooth fade-in on next animation frame
    const raf = window.requestAnimationFrame(() => {
      setPhase("hold");
    });

    // Hold logo briefly, then fade out (total duration ~2.8s, well under 5s)
    const exitTimer = window.setTimeout(() => {
      dismiss();
    }, 2050);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === " " || e.key === "Enter") {
        e.preventDefault();
        dismiss();
      }
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(exitTimer);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [visible, dismiss]);

  if (!visible) return null;

  return (
    <div
      role="presentation"
      aria-label="Gamify splash"
      onClick={dismiss}
      className={`fixed inset-0 z-[200] flex items-center justify-center bg-[#08090f] transition-opacity duration-700 ease-out ${
        phase === "exit" ? "pointer-events-none opacity-0" : "opacity-100"
      }`}
    >
      {/* Subtle ambient violet glow behind the logo */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute h-[48vh] w-[48vw] max-w-[640px] rounded-full blur-[140px] transition-opacity duration-1000 ${
          phase === "hold" ? "opacity-35" : "opacity-0"
        }`}
        style={{ background: "radial-gradient(circle, #7c3aed, transparent 70%)" }}
      />

      <img
        src="/icons/Fulllogo.svg"
        alt="Gamify"
        draggable={false}
        className={`relative z-10 w-[72vw] max-w-[560px] select-none object-contain drop-shadow-[0_0_48px_rgba(139,92,246,0.45)] transition-all duration-[900ms] ease-out ${
          phase === "hold"
            ? "scale-100 opacity-100"
            : phase === "exit"
              ? "scale-105 opacity-0"
              : "scale-95 opacity-0"
        }`}
      />
    </div>
  );
}
