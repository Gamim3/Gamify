import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";
import { APP_DISPLAY_NAME, IS_GAMIFY_LITE } from "./lib/appFlavor";

export interface RegisterSwOptions {
  enabled?: boolean;
  swUrl?: string;
}

export async function registerServiceWorker(
  options: RegisterSwOptions = {}
): Promise<ServiceWorkerRegistration | null> {
  const isProd = Boolean((import.meta as unknown as { env?: { PROD?: boolean } }).env?.PROD);
  const enabled = options.enabled ?? isProd;
  const swUrl = options.swUrl ?? "/sw.js";

  if (!enabled) return null;
  if (typeof window === "undefined" || typeof navigator === "undefined") return null;
  if ("__TAURI_INTERNALS__" in window) return null;
  if (!("serviceWorker" in navigator) || !navigator.serviceWorker?.register) return null;

  try {
    return await navigator.serviceWorker.register(swUrl, { scope: "/" });
  } catch {
    return null;
  }
}

const rootEl = typeof document !== "undefined" ? document.getElementById("root") : null;
if (typeof document !== "undefined" && typeof navigator !== "undefined") {
  const ua = navigator.userAgent || "";
  const isWebKitGtk =
    /Linux/i.test(ua) && /AppleWebKit/i.test(ua) && !/Chrome|Chromium|Android/i.test(ua);
  if (isWebKitGtk) {
    document.documentElement.dataset.webkitGtk = "true";
  }
  if (IS_GAMIFY_LITE) {
    document.documentElement.dataset.gamifyFlavor = "lite";
    document.title = APP_DISPLAY_NAME;
  }
}
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>
  );

  if (typeof window !== "undefined") {
    if (document.readyState === "complete") {
      void registerServiceWorker();
    } else {
      window.addEventListener(
        "load",
        () => {
          void registerServiceWorker();
        },
        { once: true }
      );
    }
  }
}
