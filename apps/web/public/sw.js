const CACHE_NAME = "emify-shell-v46";
const SHELL_ASSETS = ["/", "/index.html", "/manifest.json"];
const BYPASS_PREFIXES = ["/rest/", "/api/", "/ws/"];
const MAX_CACHE_ENTRIES = 100;

function shouldBypassRequest(request, url) {
  if (request.method !== "GET") return true;
  if (url.protocol !== "http:" && url.protocol !== "https:") return true;
  if (url.origin !== self.location.origin) return true;
  if (request.headers && request.headers.has("range")) return true;
  if (url.pathname === "/sw.js" || url.pathname === "/health") return true;
  return BYPASS_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
}

function extractShellAssetUrls(html) {
  const urls = new Set();
  const attrRe = /(?:src|href)=["'](\/assets\/[^"'?#]+\.(?:js|css|woff2?|svg|png))(?:\?[^"']*)?["']/gi;
  let match;
  while ((match = attrRe.exec(html)) !== null) {
    if (match[1]) urls.add(match[1]);
  }
  return Array.from(urls);
}

async function putWithCap(cacheName, request, response) {
  const cache = await caches.open(cacheName);
  await cache.put(request, response);
  const keys = await cache.keys();
  if (keys.length > MAX_CACHE_ENTRIES) {
    const nonShell = keys.filter((k) => {
      const path = new URL(k.url).pathname;
      return !SHELL_ASSETS.includes(path) && !path.startsWith("/assets/");
    });
    const toDelete = nonShell.length > 0 ? nonShell : keys;
    const excess = keys.length - MAX_CACHE_ENTRIES;
    await Promise.all(toDelete.slice(0, excess).map((k) => cache.delete(k)));
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        await cache.addAll(SHELL_ASSETS);
        try {
          const res = await fetch("/index.html", { cache: "no-store" });
          if (res.ok) {
            const copy = res.clone();
            await cache.put("/index.html", copy);
            const html = await res.text();
            const assetUrls = extractShellAssetUrls(html);
            if (assetUrls.length > 0) {
              await Promise.allSettled(
                assetUrls.map(async (assetUrl) => {
                  const assetRes = await fetch(assetUrl, { cache: "no-store" });
                  if (assetRes.ok) {
                    await cache.put(assetUrl, assetRes);
                  }
                })
              );
            }
          }
        } catch {
          // Best-effort asset extraction during install
        }
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith("emify-") && k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (shouldBypassRequest(request, url)) return;

  // SPA navigation: network-first, fallback to cached index.html offline
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((res) => {
          const contentType = res.headers.get("content-type") || "";
          if (res.ok && res.type === "basic" && contentType.toLowerCase().includes("text/html")) {
            const copy = res.clone();
            putWithCap(CACHE_NAME, "/index.html", copy).catch(() => {});
          }
          return res;
        })
        .catch(() =>
          caches
            .match("/index.html", { ignoreVary: true })
            .then((hit) => hit || caches.match("/", { ignoreVary: true }))
            .then(
              (hit) =>
                hit ||
                new Response("Offline", {
                  status: 503,
                  headers: { "Content-Type": "text/plain" },
                })
            )
        )
    );
    return;
  }

  // Content-hashed Vite bundles: cache-first with Vary-insensitive lookup and safe offline fallback
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches
        .match(request, { ignoreVary: true })
        .then((cached) => cached || caches.match(url.pathname, { ignoreVary: true }))
        .then(
          (cached) =>
            cached ||
            fetch(request)
              .then((res) => {
                if (res.ok && res.type === "basic") {
                  const copy = res.clone();
                  putWithCap(CACHE_NAME, request, copy).catch(() => {});
                }
                return res;
              })
              .catch(() =>
                caches
                  .match(request, { ignoreVary: true })
                  .then((hit) => hit || caches.match(url.pathname, { ignoreVary: true }))
                  .then((hit) => hit || new Response("", { status: 503 }))
              )
        )
    );
    return;
  }

  // Other same-origin static files (manifest, icons, etc.): network-first with cache fallback
  event.respondWith(
    fetch(request)
      .then((res) => {
        if (res.ok && res.type === "basic") {
          const copy = res.clone();
          putWithCap(CACHE_NAME, request, copy).catch(() => {});
        }
        return res;
      })
      .catch(() =>
        caches
          .match(request, { ignoreVary: true })
          .then((hit) => hit || caches.match(url.pathname, { ignoreVary: true }))
          .then((hit) => hit || new Response("", { status: 503 }))
      )
  );
});
