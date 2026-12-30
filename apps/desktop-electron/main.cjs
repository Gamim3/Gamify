const { app, BrowserWindow, ipcMain, shell, Tray, Menu, globalShortcut, nativeImage, dialog, session, Notification, net } = require("electron");
const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { spawn } = require("node:child_process");
const { DiscordRpcClient } = require("./discordRpc.cjs");
const { NativeAudioDaemonClient } = require("./audioDaemon.cjs");
const { TrayAudioController } = require("./trayAudioController.cjs");
const { scanLocalLanCastTargets } = require("./castDiscovery.cjs");
const { readAudioFileMetadata, readAudioEmbeddedCover } = require("./localTagReader.cjs");

// Allow renderer audio (including Native Rust MPRIS2/SMTC keepalive & remote/tray auto-advance)
// to start without requiring a fresh renderer user gesture.
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

// Enable native Wayland/X11 Ozone GPU flags strictly on Linux
if (process.platform === "linux") {
  app.commandLine.appendSwitch("ozone-platform-hint", "auto");
  app.commandLine.appendSwitch(
    "enable-features",
    "UseOzonePlatform,WaylandWindowDecorations"
  );
  app.commandLine.appendSwitch("enable-gpu-rasterization");
  app.commandLine.appendSwitch("enable-zero-copy");
  app.commandLine.appendSwitch("ignore-gpu-blocklist");
} else if (process.platform === "win32") {
  app.commandLine.appendSwitch("enable-gpu-rasterization");
}

// Chromium memory-diet switches: cap V8 heap & expose gc() for Stage 1 purge,
// auto-quit idle Chromium AudioService, and disable unused browser services.
app.commandLine.appendSwitch("js-flags", "--max-old-space-size=256 --expose-gc");
app.commandLine.appendSwitch("audio-service-quit-timeout-ms", "3000");
const DISABLED_CHROMIUM_FEATURES = [
  ...(process.platform === "linux" ? ["HardwareMediaKeyHandling", "MediaSessionService"] : []),
  "Translate",
  "Spellcheck",
  "AutofillServerCommunication",
  "MediaRouter",
  "OptimizationHints",
];
app.commandLine.appendSwitch("disable-features", DISABLED_CHROMIUM_FEATURES.join(","));

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

function resolveWebDistDir() {
  const packaged = path.join(__dirname, "web-dist");
  if (fs.existsSync(path.join(packaged, "index.html"))) {
    return packaged;
  }
  return path.resolve(__dirname, "../web/dist");
}

let activeServerPort = 45399;
const localIpcToken = crypto.randomBytes(32).toString("hex");

const ALLOWED_COVER_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const MAX_OFFLINE_SAVE_BYTES = 256 * 1024 * 1024; // 256 MiB cap
const ELECTRON_HTML_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; media-src 'self' blob: https: http:; connect-src 'self' https: http: ws: wss:; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
const SANDBOX_ASSET_CSP = "default-src 'none'; sandbox";
const ALLOWED_PERMISSIONS = new Set([
  "notifications",
  "fullscreen",
  "mediaKeySystem",
  "speaker-selection",
  "clipboard-sanitized-write",
]);

function getAppOrigin() {
  return `http://127.0.0.1:${activeServerPort}`;
}

function isAppOriginUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  try {
    return new URL(rawUrl).origin === getAppOrigin();
  } catch {
    return false;
  }
}

function safeOpenExternal(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      void shell.openExternal(parsed.href);
    }
  } catch {
    // ignore invalid URLs
  }
}

function assertTrustedIpcSender(event) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    throw new Error("IPC rejected: main window unavailable");
  }
  if (!event || event.sender !== mainWindow.webContents) {
    throw new Error("IPC rejected: untrusted sender");
  }
  const frameUrl = event.senderFrame?.url || event.sender?.getURL?.() || "";
  if (!isAppOriginUrl(frameUrl)) {
    throw new Error("IPC rejected: untrusted sender origin");
  }
}

function handleTrustedIpc(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedIpcSender(event);
    return handler(event, ...args);
  });
}

const LINKED_AUDIO_MIMES = {
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".opus": "audio/opus",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
  ".aiff": "audio/aiff",
  ".wma": "audio/x-ms-wma",
};

const LINKED_ASSET_MIMES = {
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

const LINKED_COVER_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp"]);

const linkedFilesMap = new Map();
const linkedAssetsMap = new Map();
const linkedFolderWatchers = new Map();
let linkedFoldersRescanTimer = null;

function notifyLinkedFoldersChanged(count) {
  try {
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.webContents &&
      !mainWindow.webContents.isDestroyed()
    ) {
      mainWindow.webContents.send("emify-local-folders-changed", { count });
    }
  } catch {
    // ignore if window is closing
  }
}

function scheduleLinkedFoldersRescan() {
  if (linkedFoldersRescanTimer) {
    clearTimeout(linkedFoldersRescanTimer);
  }
  linkedFoldersRescanTimer = setTimeout(() => {
    linkedFoldersRescanTimer = null;
    try {
      const res = scanLinkedFoldersSync();
      notifyLinkedFoldersChanged(res.tracks.length);
    } catch {
      // ignore transient filesystem errors during move/delete
    }
  }, 600);
}

function syncLinkedFolderWatchers(folders) {
  const desired = new Set();
  const collectDirs = (dir, depth) => {
    if (depth > 3 || desired.size >= 120) return;
    desired.add(dir);
    if (process.platform !== "linux") return; // macOS/Windows support recursive: true natively
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
      collectDirs(path.join(dir, entry.name), depth + 1);
    }
  };

  for (const folder of folders) {
    if (fs.existsSync(folder)) {
      collectDirs(folder, 0);
    }
  }

  for (const [watchedDir, watcher] of linkedFolderWatchers.entries()) {
    if (!desired.has(watchedDir)) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
      linkedFolderWatchers.delete(watchedDir);
    }
  }

  for (const dir of desired) {
    if (linkedFolderWatchers.has(dir)) continue;
    try {
      const watcher = fs.watch(
        dir,
        { recursive: process.platform !== "linux" },
        () => {
          scheduleLinkedFoldersRescan();
        }
      );
      watcher.on("error", () => {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        linkedFolderWatchers.delete(dir);
        scheduleLinkedFoldersRescan();
      });
      linkedFolderWatchers.set(dir, watcher);
    } catch {
      // ignore unwatched directories (e.g., permission or SMB quirks; window focus still reconciles)
    }
  }
}

function getLinkedMetaCachePath() {
  return path.join(app.getPath("userData"), "linked-meta-cache.json");
}

function loadLinkedMetaCache() {
  try {
    const raw = fs.readFileSync(getLinkedMetaCachePath(), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === "object") {
      return parsed.entries;
    }
  } catch {
    // cache not created yet
  }
  return {};
}

function saveLinkedMetaCache(entries) {
  try {
    fs.writeFileSync(
      getLinkedMetaCachePath(),
      JSON.stringify({ version: 1, entries }, null, 0),
      "utf8"
    );
  } catch {
    // ignore cache write errors
  }
}

function getLinkedFoldersPath() {
  return path.join(app.getPath("userData"), "linked-folders.json");
}

function loadLinkedFolders() {
  try {
    const raw = fs.readFileSync(getLinkedFoldersPath(), "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((p) => typeof p === "string" && p.trim() && fs.existsSync(p));
    }
  } catch {
    // none yet
  }
  return [];
}

function saveLinkedFolders(folders) {
  try {
    fs.writeFileSync(getLinkedFoldersPath(), JSON.stringify(folders, null, 2), "utf8");
  } catch {
    // ignore
  }
}

function scanLinkedFoldersSync() {
  const folders = loadLinkedFolders();
  linkedFilesMap.clear();
  linkedAssetsMap.clear();
  const tracks = [];
  const booklets = [];
  const seenPaths = new Set();
  const dirBooklets = new Map();
  const metaCache = loadLinkedMetaCache();
  let metaCacheDirty = false;

  const pickDirBooklet = (dir, entries) => {
    const pdfs = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".") || !entry.isFile()) continue;
      if (path.extname(entry.name).toLowerCase() !== ".pdf") continue;
      const fullPath = path.join(dir, entry.name);
      const lower = entry.name.toLowerCase();
      const priority = /booklet|liner|notes|digital/.test(lower) ? 0 : 1;
      pdfs.push({ priority, lower, name: entry.name, fullPath });
    }
    if (pdfs.length === 0) return null;
    pdfs.sort((a, b) => a.priority - b.priority || a.lower.localeCompare(b.lower));
    const chosen = pdfs[0];
    const hash = crypto.createHash("sha1").update(chosen.fullPath).digest("hex").slice(0, 16);
    const id = `asset-${hash}`;
    linkedAssetsMap.set(id, chosen.fullPath);
    const url = `http://127.0.0.1:${activeServerPort}/__local-linked-asset/${id}`;
    const record = { id, name: chosen.name, url, dir };
    dirBooklets.set(dir, record);
    booklets.push({ id, name: chosen.name, url, dir });
    return record;
  };

  const pickDirCover = (dir, entries) => {
    const images = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".") || !entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!LINKED_COVER_EXTS.has(ext)) continue;
      const fullPath = path.join(dir, entry.name);
      const lower = entry.name.toLowerCase();
      const priority = /^(cover|folder|front|album|artwork|thumb)\b/.test(lower)
        ? 0
        : /cover|front|folder|album|art/.test(lower)
          ? 1
          : 2;
      images.push({ priority, lower, name: entry.name, fullPath });
    }
    if (images.length === 0) return null;
    images.sort((a, b) => a.priority - b.priority || a.lower.localeCompare(b.lower));
    const chosen = images[0];
    const hash = crypto.createHash("sha1").update(chosen.fullPath).digest("hex").slice(0, 16);
    const id = `asset-${hash}`;
    linkedAssetsMap.set(id, chosen.fullPath);
    const url = `http://127.0.0.1:${activeServerPort}/__local-linked-asset/${id}`;
    return { id, name: chosen.name, url, dir };
  };

  const walk = (dir, rootFolder, depth, parentBooklet, parentCover) => {
    if (depth > 8) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const currentBooklet = pickDirBooklet(dir, entries) || parentBooklet || null;
    const currentCover = pickDirCover(dir, entries) || parentCover || null;
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, rootFolder, depth + 1, currentBooklet, currentCover);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!LINKED_AUDIO_MIMES[ext]) continue;
        if (seenPaths.has(fullPath)) continue;
        seenPaths.add(fullPath);

        const hash = crypto.createHash("sha1").update(fullPath).digest("hex").slice(0, 16);
        const id = `linked-${hash}`;
        linkedFilesMap.set(id, fullPath);

        const rel = path.relative(rootFolder, fullPath);
        const parts = rel.split(path.sep).filter(Boolean);
        const fileName = parts[parts.length - 1] || entry.name;
        const stem = fileName.slice(0, fileName.length - ext.length).replace(/^\d+\s*[-._]\s*/, "");
        const fallbackAlbum =
          parts.length >= 2 ? parts[parts.length - 2] : path.basename(rootFolder) || "Local Library";
        let fallbackArtist = parts.length >= 3 ? parts[parts.length - 3] : "Local Artist";
        let fallbackTitle = stem || fileName;
        if (stem.includes(" - ")) {
          const split = stem.split(" - ");
          fallbackArtist = split[0].trim() || fallbackArtist;
          fallbackTitle = split.slice(1).join(" - ").trim() || fallbackTitle;
        }

        let embedded = {};
        try {
          const stat = fs.statSync(fullPath);
          const cached = metaCache[fullPath];
          if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.meta) {
            embedded = cached.meta;
          } else {
            embedded = readAudioFileMetadata(fullPath) || {};
            metaCache[fullPath] = { mtimeMs: stat.mtimeMs, size: stat.size, meta: embedded };
            metaCacheDirty = true;
          }
        } catch {
          embedded = {};
        }

        const title = embedded.title || fallbackTitle;
        const artist = embedded.artist || embedded.albumArtist || fallbackArtist;
        const album = embedded.album || fallbackAlbum;
        const suffix = ext.slice(1);
        const trackRecord = {
          id,
          title,
          artist,
          album,
          durationSecs: embedded.durationSecs || 0,
          suffix,
          path: fullPath,
          source: "local_private",
          streamUrl: `http://127.0.0.1:${activeServerPort}/__local-linked/${id}`,
          palette: ["#4f46e5", "#11121c", "#7c3aed"],
        };
        if (embedded.trackNumber) trackRecord.trackNumber = embedded.trackNumber;
        if (embedded.discNumber) trackRecord.discNumber = embedded.discNumber;
        if (embedded.year) trackRecord.year = embedded.year;
        if (embedded.genre) trackRecord.genre = embedded.genre;
        if (embedded.bpm) trackRecord.bpm = embedded.bpm;
        if (Array.isArray(embedded.breaksSec) && embedded.breaksSec.length > 0) {
          trackRecord.breaksSec = embedded.breaksSec;
        }
        if (embedded.hasEmbeddedCover) {
          trackRecord.coverArtUrl = `http://127.0.0.1:${activeServerPort}/__local-linked-cover/${id}`;
        } else if (currentCover) {
          trackRecord.coverArtUrl = currentCover.url;
        }
        if (currentBooklet) {
          trackRecord.bookletUrl = currentBooklet.url;
          trackRecord.bookletName = currentBooklet.name;
        }
        tracks.push(trackRecord);
      }
    }
  };

  for (const folder of folders) {
    walk(folder, folder, 0, null, null);
  }

  // Prune stale metadata cache entries for files that were deleted or moved on disk
  for (const cachedPath of Object.keys(metaCache)) {
    if (!seenPaths.has(cachedPath)) {
      delete metaCache[cachedPath];
      metaCacheDirty = true;
    }
  }

  if (metaCacheDirty) {
    saveLinkedMetaCache(metaCache);
  }

  syncLinkedFolderWatchers(folders);

  return { folders, tracks, booklets };
}

function getOfflineCacheDir() {
  const dir = path.join(app.getPath("userData"), "offline-cache");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function safeOfflineKey(trackId) {
  return String(trackId || "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 120);
}

function startStaticServer(distDir) {
  const indexHtml = path.join(distDir, "index.html");
  let boundPort = 45399;
  const server = http.createServer((req, res) => {
    const rawHost = String(req.headers.host || "").trim().toLowerCase();
    const expectedHosts = new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`]);
    if (!expectedHosts.has(rawHost)) {
      res.writeHead(403, {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      });
      res.end("Forbidden: invalid Host header");
      return;
    }

    const rawUrl = (req.url || "/").split("?")[0];

    // Never serve index.html for /api/* routes: proxy to local GCI - Toolset if running, else return JSON 503
    if (rawUrl.startsWith("/api/")) {
      const originHeader = String(req.headers.origin || "").trim().toLowerCase();
      const allowedOrigins = new Set([`http://127.0.0.1:${boundPort}`, `http://localhost:${boundPort}`]);
      if (originHeader && !allowedOrigins.has(originHeader)) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Forbidden: cross-origin API request rejected" }));
        return;
      }
      const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
      if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Forbidden: cross-site API request rejected" }));
        return;
      }
      if (companionProc && !companionProc.killed) {
        const proxyReq = http.request(
          {
            hostname: "127.0.0.1",
            port: 4534,
            path: req.url,
            method: req.method,
            headers: {
              ...req.headers,
              host: "127.0.0.1:4534",
              "x-emify-ipc-token": localIpcToken,
            },
          },
          (proxyRes) => {
            res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
            proxyRes.pipe(res);
          }
        );
        proxyReq.on("error", () => {
          if (!res.headersSent) {
            res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "Gamify Connect Integrated (GCI - Toolset) is not reachable on 127.0.0.1:4534." }));
          }
        });
        req.pipe(proxyReq);
        return;
      }
      res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Gamify Connect / GCI - Toolset is not running. Enable GCI - Toolset in Settings → Account & Server." }));
      return;
    }

    // Zero-copy streaming of user-linked local music folders with full HTTP Range support
    if (rawUrl.startsWith("/__local-linked/")) {
      const trackId = rawUrl.slice("/__local-linked/".length);
      let filePath = linkedFilesMap.get(trackId);
      if (!filePath) {
        scanLinkedFoldersSync();
        filePath = linkedFilesMap.get(trackId);
      }
      if (!filePath || !fs.existsSync(filePath)) {
        // File was deleted or moved on disk: trigger immediate background rescan so UI prunes it
        scheduleLinkedFoldersRescan();
        res.writeHead(404, { "X-Content-Type-Options": "nosniff" });
        res.end("Not found");
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const mimeType = LINKED_AUDIO_MIMES[ext] || "audio/mpeg";
      const stat = fs.statSync(filePath);
      const total = stat.size;
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
        if (m) {
          const start = m[1] ? parseInt(m[1], 10) : 0;
          const end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
          if (start >= 0 && start <= end && end < total) {
            res.writeHead(206, {
              "Content-Type": mimeType,
              "Content-Length": end - start + 1,
              "Content-Range": `bytes ${start}-${end}/${total}`,
              "Accept-Ranges": "bytes",
              "Cache-Control": "no-store",
              "Content-Security-Policy": SANDBOX_ASSET_CSP,
              "X-Frame-Options": "DENY",
              "X-Content-Type-Options": "nosniff",
            });
            fs.createReadStream(filePath, { start, end }).pipe(res);
            return;
          }
        }
      }
      res.writeHead(200, {
        "Content-Type": mimeType,
        "Content-Length": total,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "Content-Security-Policy": SANDBOX_ASSET_CSP,
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    // On-demand embedded cover art extraction for linked local audio tracks
    if (rawUrl.startsWith("/__local-linked-cover/")) {
      const trackId = rawUrl.slice("/__local-linked-cover/".length);
      if (!/^[a-zA-Z0-9_-]+$/.test(trackId)) {
        res.writeHead(400, { "X-Content-Type-Options": "nosniff" });
        res.end("Bad request");
        return;
      }
      let filePath = linkedFilesMap.get(trackId);
      if (!filePath) {
        scanLinkedFoldersSync();
        filePath = linkedFilesMap.get(trackId);
      }
      if (!filePath || !fs.existsSync(filePath)) {
        // File was deleted or moved on disk: trigger immediate background rescan so UI prunes it
        scheduleLinkedFoldersRescan();
        res.writeHead(404, { "X-Content-Type-Options": "nosniff" });
        res.end("Not found");
        return;
      }
      const cover = readAudioEmbeddedCover(filePath);
      if (!cover || !cover.data || cover.data.length === 0 || !ALLOWED_COVER_MIMES.has(cover.mime)) {
        res.writeHead(404, { "X-Content-Type-Options": "nosniff" });
        res.end("Not found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": cover.mime,
        "Content-Length": cover.data.length,
        "Cache-Control": "public, max-age=86400",
        "Content-Security-Policy": SANDBOX_ASSET_CSP,
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      res.end(cover.data);
      return;
    }

    // Linked folder PDF booklets & album cover images via opaque map lookup only
    if (rawUrl.startsWith("/__local-linked-asset/")) {
      const assetId = rawUrl.slice("/__local-linked-asset/".length);
      if (!/^[a-zA-Z0-9_-]+$/.test(assetId)) {
        res.writeHead(400, { "X-Content-Type-Options": "nosniff" });
        res.end("Bad request");
        return;
      }
      let filePath = linkedAssetsMap.get(assetId);
      if (!filePath) {
        scanLinkedFoldersSync();
        filePath = linkedAssetsMap.get(assetId);
      }
      const assetExt = filePath ? path.extname(filePath).toLowerCase() : "";
      const assetMime = LINKED_ASSET_MIMES[assetExt];
      if (!filePath || !assetMime || !fs.existsSync(filePath)) {
        res.writeHead(404, { "X-Content-Type-Options": "nosniff" });
        res.end("Not found");
        return;
      }
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) {
        res.writeHead(404, { "X-Content-Type-Options": "nosniff" });
        res.end("Not found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": assetMime,
        "Content-Length": stat.size,
        "Cache-Control": assetExt === ".pdf" ? "no-store" : "public, max-age=86400",
        "Content-Security-Policy": SANDBOX_ASSET_CSP,
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    // Native filesystem offline audio streaming with HTTP Range support
    if (rawUrl.startsWith("/__offline/")) {
      let decodedSegment;
      try {
        decodedSegment = decodeURIComponent(rawUrl.slice("/__offline/".length));
      } catch {
        res.writeHead(400, { "X-Content-Type-Options": "nosniff" });
        res.end("Bad request");
        return;
      }
      const key = safeOfflineKey(decodedSegment);
      const cacheDir = getOfflineCacheDir();
      const filePath = path.join(cacheDir, `${key}.bin`);
      const metaPath = path.join(cacheDir, `${key}.json`);
      if (!filePath.startsWith(cacheDir + path.sep) || !fs.existsSync(filePath)) {
        res.writeHead(404, { "X-Content-Type-Options": "nosniff" });
        res.end("Not found");
        return;
      }
      let mimeType = "audio/mpeg";
      try {
        if (fs.existsSync(metaPath)) {
          const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
          if (typeof meta?.mimeType === "string" && /^audio\/[a-z0-9.+-]+$/i.test(meta.mimeType)) {
            mimeType = meta.mimeType;
          }
        }
      } catch {
        // ignore meta read errors
      }
      const stat = fs.statSync(filePath);
      const total = stat.size;
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (m) {
          const start = m[1] ? parseInt(m[1], 10) : 0;
          const end = m[2] ? Math.min(total - 1, parseInt(m[2], 10)) : total - 1;
          if (start <= end && start < total) {
            res.writeHead(206, {
              "Content-Type": mimeType,
              "Content-Range": `bytes ${start}-${end}/${total}`,
              "Accept-Ranges": "bytes",
              "Content-Length": end - start + 1,
              "Content-Security-Policy": SANDBOX_ASSET_CSP,
              "X-Content-Type-Options": "nosniff",
              "X-Frame-Options": "DENY",
            });
            fs.createReadStream(filePath, { start, end }).pipe(res);
            return;
          }
        }
      }
      res.writeHead(200, {
        "Content-Type": mimeType,
        "Accept-Ranges": "bytes",
        "Content-Length": total,
        "Content-Security-Policy": SANDBOX_ASSET_CSP,
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    let relPath;
    try {
      relPath = decodeURIComponent(rawUrl).replace(/^\/+/, "");
    } catch {
      res.writeHead(400, { "X-Content-Type-Options": "nosniff" });
      res.end("Bad request");
      return;
    }
    if (!relPath) relPath = "index.html";

    const candidate = path.resolve(distDir, relPath);
    const safePath =
      candidate.startsWith(distDir + path.sep) &&
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isFile()
        ? candidate
        : indexHtml;

    const ext = path.extname(safePath).toLowerCase();
    const staticHeaders = {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    };
    if (ext === ".html") {
      staticHeaders["Content-Security-Policy"] = ELECTRON_HTML_CSP;
    }
    res.writeHead(200, staticHeaders);
    fs.createReadStream(safePath).pipe(res);
  });

  // Prefer a stable localhost port so localStorage / IndexedDB persist across launches
  return new Promise((resolve, reject) => {
    server.once("error", () => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        boundPort = addr.port;
        resolve({ server, port: addr.port });
      });
    });
    server.listen(45399, "127.0.0.1", () => {
      const addr = server.address();
      boundPort = addr.port;
      resolve({ server, port: addr.port });
    });
  });
}

let mainWindow = null;
let createWindowPromise = null;
let floatingLyricWindow = null;
let floatingLyricClickThrough = false;
let isMiniPlayerMode = false;
let savedNormalBounds = null;
let savedWasMaximized = false;
let staticServer = null;
let trayHandoffInFlight = false;
let pendingTrayHandoff = null;
const discordRpc = new DiscordRpcClient();
const trayAudioController = new TrayAudioController();

function requestRendererTraySnapshot(win, timeoutMs = 450) {
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) {
    return Promise.resolve(null);
  }
  const requestId = `tray-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (snapshot) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pendingTrayHandoff && pendingTrayHandoff.requestId === requestId) {
        pendingTrayHandoff = null;
      }
      resolve(snapshot || null);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    pendingTrayHandoff = { requestId, resolve: finish };
    try {
      win.webContents.send("emify-prepare-tray-handoff", { requestId });
    } catch {
      finish(null);
    }
  });
}

function showMainWindowFromTray() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    void createWindow();
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
  rebuildTrayMenu();
}

async function createWindow() {
  if (createWindowPromise) {
    return createWindowPromise;
  }
  createWindowPromise = (async () => {
    const distDir = resolveWebDistDir();
    if (!staticServer) {
      const { server, port } = await startStaticServer(distDir);
      staticServer = server;
      activeServerPort = port;
    }
    const port = activeServerPort;

    const iconPath = path.join(__dirname, "icon.png");

    mainWindow = new BrowserWindow({
      width: 1320,
      height: 860,
      minWidth: 960,
      minHeight: 640,
      title: "Gamify Dev (2.8.2-dev)",
      icon: fs.existsSync(iconPath) ? iconPath : undefined,
      frame: false,
      backgroundColor: "#0a0b10",
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        safeOpenExternal(url);
      }
      return { action: "deny" };
    });

    mainWindow.webContents.on("will-navigate", (event, url) => {
      if (!isAppOriginUrl(url)) {
        event.preventDefault();
        if (/^https?:\/\//i.test(url)) {
          safeOpenExternal(url);
        }
      }
    });

    mainWindow.webContents.on("will-redirect", (event, url) => {
      if (!isAppOriginUrl(url)) {
        event.preventDefault();
        if (/^https?:\/\//i.test(url)) {
          safeOpenExternal(url);
        }
      }
    });

    mainWindow.webContents.on("will-attach-webview", (event) => {
      event.preventDefault();
    });

    await mainWindow.loadURL(`http://127.0.0.1:${port}/`);

    // Wayland-safe window visibility signals for Myxer-safe UI unmounting & V8/WebFrame purge.
    const sendWindowVisibility = (state) => {
      try {
        if (
          mainWindow &&
          !mainWindow.isDestroyed() &&
          mainWindow.webContents &&
          !mainWindow.webContents.isDestroyed()
        ) {
          mainWindow.webContents.send("emify-window-visibility", { state });
        }
      } catch {
        // ignore if window is tearing down
      }
    };
    mainWindow.on("minimize", () => sendWindowVisibility("minimized"));
    mainWindow.on("hide", () => {
      sendWindowVisibility("hidden");
      rebuildTrayMenu();
    });
    mainWindow.on("restore", () => sendWindowVisibility("visible"));
    mainWindow.on("show", () => {
      sendWindowVisibility("visible");
      rebuildTrayMenu();
    });
    mainWindow.on("blur", () => sendWindowVisibility("blurred"));
    mainWindow.on("focus", () => sendWindowVisibility("visible"));

    mainWindow.on("close", (event) => {
      if (desktopPrefs.closeToTray && !isQuitting && tray && mainWindow && !mainWindow.isDestroyed()) {
        event.preventDefault();
        if (trayHandoffInFlight) return;
        trayHandoffInFlight = true;
        const closingWin = mainWindow;
        void (async () => {
          try {
            const snapshot = await requestRendererTraySnapshot(closingWin, 450);
            await trayAudioController.enterTrayMode(snapshot, {
              nativeAudio,
              updateMpris: updateLinuxMprisState,
              onStateChanged: () => rebuildTrayMenu(),
            });
          } catch {
            // always proceed to destroy window cleanly even if handoff fails
          } finally {
            closeFloatingLyricWindow();
            if (closingWin && !closingWin.isDestroyed()) {
              closingWin.destroy();
            }
            if (mainWindow === closingWin) {
              mainWindow = null;
            }
            if (typeof global.gc === "function") {
              try {
                global.gc();
              } catch {
                // ignore
              }
            }
            trayHandoffInFlight = false;
            rebuildTrayMenu();
          }
        })();
      }
    });

    mainWindow.on("closed", () => {
      closeFloatingLyricWindow();
      mainWindow = null;
      rebuildTrayMenu();
    });

    rebuildTrayMenu();
  })();

  try {
    await createWindowPromise;
  } finally {
    createWindowPromise = null;
  }
}

// ============================================================================
// v2.7.1: Desktop Mini-Player Mode, Custom Global Hotkeys & Floating Lyric Bar
// ============================================================================

const DEFAULT_CUSTOM_SHORTCUTS = {
  starTrack: "CommandOrControl+Alt+S",
  toggleFloatingLyrics: "CommandOrControl+Alt+L",
};
const registeredCustomShortcuts = new Set();

function showDesktopNotification(title, body) {
  try {
    if (Notification && typeof Notification.isSupported === "function" && Notification.isSupported()) {
      const n = new Notification({
        title: String(title || "Gamify"),
        body: String(body || ""),
        silent: true,
      });
      n.show();
    }
  } catch {
    // ignore notification errors on headless/restricted desktop environments
  }
}

function setMiniPlayerWindowMode(enabled, alwaysOnTop = true) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { enabled: false, alwaysOnTop: false };
  }
  const want = Boolean(enabled);
  if (want === isMiniPlayerMode) {
    if (want) {
      mainWindow.setAlwaysOnTop(Boolean(alwaysOnTop), "floating");
    }
    return { enabled: isMiniPlayerMode, alwaysOnTop: want ? Boolean(alwaysOnTop) : false };
  }

  if (want) {
    savedWasMaximized = mainWindow.isMaximized();
    if (savedWasMaximized) {
      mainWindow.unmaximize();
    }
    savedNormalBounds = mainWindow.getBounds();
    mainWindow.setMinimumSize(320, 128);
    mainWindow.setBounds(
      {
        x: savedNormalBounds.x,
        y: savedNormalBounds.y,
        width: 380,
        height: 156,
      },
      true
    );
    mainWindow.setResizable(false);
    mainWindow.setAlwaysOnTop(Boolean(alwaysOnTop), "floating");
    isMiniPlayerMode = true;
  } else {
    mainWindow.setAlwaysOnTop(false);
    mainWindow.setResizable(true);
    mainWindow.setMinimumSize(960, 640);
    if (savedNormalBounds) {
      mainWindow.setBounds(savedNormalBounds, true);
    } else {
      mainWindow.setSize(1320, 860, true);
    }
    if (savedWasMaximized) {
      mainWindow.maximize();
    }
    isMiniPlayerMode = false;
  }

  sendMediaCommand("mini_player_changed", { enabled: isMiniPlayerMode });
  return { enabled: isMiniPlayerMode, alwaysOnTop: isMiniPlayerMode ? Boolean(alwaysOnTop) : false };
}

function buildFloatingLyricHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: transparent;
    overflow: hidden;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    user-select: none;
  }
  .bar {
    box-sizing: border-box;
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    padding: 10px 22px;
    border-radius: 22px;
    background: rgba(14, 15, 24, 0.78);
    border: 1px solid rgba(255, 255, 255, 0.14);
    backdrop-filter: blur(18px);
    -webkit-app-region: drag;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
    text-align: center;
  }
  .line {
    font-size: 21px;
    font-weight: 700;
    line-height: 1.25;
    color: #ffffff;
    max-width: 100%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    text-shadow: 0 2px 10px rgba(0, 0, 0, 0.55);
  }
  .line.v2 { color: #e0f2fe; }
  .sub {
    margin-top: 3px;
    font-size: 13px;
    font-weight: 500;
    color: rgba(196, 181, 253, 0.9);
    max-width: 100%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .word {
    white-space: pre;
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
</style>
</head>
<body>
  <div class="bar" id="bar">
    <div class="line" id="line">♪ Gamify Floating Lyrics</div>
    <div class="sub" id="sub"></div>
  </div>
  <script>
    window.__updateLyricFrame = function(frame) {
      if (!frame || typeof frame !== "object") return;
      var lineEl = document.getElementById("line");
      var subEl = document.getElementById("sub");
      if (!lineEl || !subEl) return;
      lineEl.className = frame.singer === "v2" ? "line v2" : "line";
      if (Array.isArray(frame.words) && frame.words.length > 0) {
        lineEl.textContent = "";
        var activeColor = frame.singer === "v2" ? "#e0f2fe" : "#ffffff";
        var dimColor = frame.singer === "v2" ? "rgba(56,189,248,0.45)" : "rgba(196,181,253,0.42)";
        for (var i = 0; i < frame.words.length; i++) {
          var w = frame.words[i];
          var span = document.createElement("span");
          span.className = "word";
          var pct = Math.round(Math.max(0, Math.min(1, Number(w.progress) || 0)) * 100);
          span.style.backgroundImage = "linear-gradient(90deg, " + activeColor + " " + pct + "%, " + dimColor + " " + pct + "%)";
          span.textContent = String(w.text || "");
          lineEl.appendChild(span);
        }
      } else {
        lineEl.textContent = String(frame.lineText || "♪");
      }
      var subParts = [];
      if (frame.romajiText) subParts.push(String(frame.romajiText));
      if (frame.translationText) subParts.push(String(frame.translationText));
      subEl.textContent = subParts.join(" · ");
      subEl.style.display = subParts.length > 0 ? "block" : "none";
    };
  </script>
</body>
</html>`;
}

function closeFloatingLyricWindow() {
  if (floatingLyricWindow && !floatingLyricWindow.isDestroyed()) {
    try {
      floatingLyricWindow.close();
    } catch {
      // ignore
    }
  }
  floatingLyricWindow = null;
}

function setFloatingLyricWindowOpen(open, clickThrough = false) {
  const wantOpen = Boolean(open);
  if (!wantOpen) {
    closeFloatingLyricWindow();
    floatingLyricClickThrough = false;
    return { open: false, clickThrough: false };
  }
  if (!floatingLyricWindow || floatingLyricWindow.isDestroyed()) {
    floatingLyricWindow = new BrowserWindow({
      width: 740,
      height: 88,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      hasShadow: false,
      focusable: false,
      backgroundColor: "#00000000",
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    if (!floatingLyricWindow.isDestroyed()) {
      floatingLyricWindow.setAlwaysOnTop(true, "screen-saver");
      floatingLyricWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      floatingLyricWindow.webContents.on("will-navigate", (event, url) => {
        if (!url.startsWith("data:text/html;charset=utf-8,")) {
          event.preventDefault();
        }
      });
      floatingLyricWindow.webContents.on("will-redirect", (event) => {
        event.preventDefault();
      });
      floatingLyricWindow.webContents.on("will-attach-webview", (event) => {
        event.preventDefault();
      });
      const htmlUrl = "data:text/html;charset=utf-8," + encodeURIComponent(buildFloatingLyricHtml());
      void floatingLyricWindow.loadURL(htmlUrl);
      floatingLyricWindow.on("closed", () => {
        floatingLyricWindow = null;
      });
    }
  }
  floatingLyricClickThrough = Boolean(clickThrough);
  if (floatingLyricWindow && !floatingLyricWindow.isDestroyed()) {
    floatingLyricWindow.setIgnoreMouseEvents(floatingLyricClickThrough, { forward: true });
    floatingLyricWindow.showInactive();
    return { open: true, clickThrough: floatingLyricClickThrough };
  }
  return { open: false, clickThrough: false };
}

function pushFloatingLyricFrameToWindow(frame) {
  if (
    !floatingLyricWindow ||
    floatingLyricWindow.isDestroyed() ||
    !floatingLyricWindow.webContents ||
    floatingLyricWindow.webContents.isDestroyed() ||
    !frame
  ) {
    return;
  }
  try {
    const serialized = JSON.stringify(frame);
    void floatingLyricWindow.webContents
      .executeJavaScript(`window.__updateLyricFrame && window.__updateLyricFrame(${serialized});`, false)
      .catch(() => {});
  } catch {
    // ignore serialization or closing-window errors
  }
}

function registerCustomGlobalShortcuts(bindings) {
  for (const accel of registeredCustomShortcuts) {
    try {
      globalShortcut.unregister(accel);
    } catch {
      // ignore
    }
  }
  registeredCustomShortcuts.clear();

  const merged = {
    ...DEFAULT_CUSTOM_SHORTCUTS,
    ...(bindings && typeof bindings === "object" ? bindings : {}),
  };
  const registered = {};

  const tryBind = (key, accel, handler) => {
    const clean = typeof accel === "string" ? accel.trim() : "";
    if (!clean) {
      registered[key] = false;
      return;
    }
    try {
      const ok = globalShortcut.register(clean, handler);
      registered[key] = Boolean(ok);
      if (ok) registeredCustomShortcuts.add(clean);
    } catch {
      registered[key] = false;
    }
  };

  tryBind("starTrack", merged.starTrack, () => {
    sendMediaCommand("star_current_track");
  });

  tryBind("toggleFloatingLyrics", merged.toggleFloatingLyrics, () => {
    const isOpen = Boolean(floatingLyricWindow && !floatingLyricWindow.isDestroyed());
    const next = setFloatingLyricWindowOpen(!isOpen, floatingLyricClickThrough);
    sendMediaCommand("floating_lyric_changed", next);
  });

  if (merged.toggleMiniPlayer) {
    tryBind("toggleMiniPlayer", merged.toggleMiniPlayer, () => {
      setMiniPlayerWindowMode(!isMiniPlayerMode, true);
    });
  }

  return { ok: true, registered, bindings: merged };
}

ipcMain.on("device_info_sync", (event) => {
  try {
    assertTrustedIpcSender(event);
  } catch {
    event.returnValue = null;
    return;
  }
  event.returnValue = {
    hostname: os.hostname(),
    osPlatform: process.platform,
  };
});

handleTrustedIpc("window_minimize", () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.minimize();
  }
});

handleTrustedIpc("window_toggle_maximize", () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize();
    return false;
  }
  mainWindow.maximize();
  return true;
});

handleTrustedIpc("window_close", () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.close();
  }
});

handleTrustedIpc("window_start_dragging", () => {
  // Handled natively by CSS -webkit-app-region: drag in Electron
});

handleTrustedIpc("window_set_title", (_event, args) => {
  if (mainWindow && !mainWindow.isDestroyed() && args && typeof args.title === "string") {
    mainWindow.setTitle(args.title);
  }
});

handleTrustedIpc("discord_rpc_update", (_event, args) => {
  return discordRpc.update(args?.payload || args || {});
});

handleTrustedIpc("discord_rpc_clear", () => {
  return discordRpc.clear();
});

handleTrustedIpc("discord_rpc_status", () => {
  return discordRpc.status();
});

const OFFLINE_DOWNLOAD_TIMEOUT_MS = 60_000;
const OFFLINE_DOWNLOAD_MAX_REDIRECTS = 5;

function normalizeOfflineAudioMime(headerMime, hintMime) {
  const cleanHeader = String(headerMime || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (cleanHeader === "application/ogg") return "audio/ogg";
  if (/^audio\/[a-z0-9.+-]+$/i.test(cleanHeader)) return cleanHeader;

  const cleanHint = String(hintMime || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (cleanHint === "application/ogg") return "audio/ogg";
  if (/^audio\/[a-z0-9.+-]+$/i.test(cleanHint)) return cleanHint;
  return "audio/mpeg";
}

function validateOfflineDownloadUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("Missing offline download URL");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid offline download URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported offline download URL protocol "${parsed.protocol}" (expected http: or https:)`
    );
  }
  if (!parsed.hostname) {
    throw new Error("Invalid offline download URL hostname");
  }
  if (isLoopbackUpdateHost(parsed.hostname)) {
    const portNum = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === "https:"
        ? 443
        : 80;
    if (portNum === activeServerPort && parsed.pathname.startsWith("/__offline/")) {
      throw new Error("Refusing offline download from internal /__offline/ cache route");
    }
  }
  return parsed;
}

function openOfflineHttpStream(initialUrl, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = validateOfflineDownloadUrl(initialUrl);
    } catch (err) {
      reject(err);
      return;
    }

    const client = parsed.protocol === "https:" ? https : http;
    const req = client.get(
      parsed,
      {
        timeout: OFFLINE_DOWNLOAD_TIMEOUT_MS,
        headers: {
          "User-Agent": "Gamify-Desktop/2.8.2",
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        if (
          (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
          typeof res.headers.location === "string" &&
          res.headers.location.trim()
        ) {
          res.resume();
          if (redirectCount >= OFFLINE_DOWNLOAD_MAX_REDIRECTS) {
            reject(new Error("Offline download exceeded maximum HTTP redirects"));
            return;
          }
          let nextHref;
          try {
            nextHref = new URL(res.headers.location.trim(), parsed).href;
          } catch {
            reject(new Error("Invalid redirect Location header during offline download"));
            return;
          }
          openOfflineHttpStream(nextHref, redirectCount + 1).then(resolve, reject);
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`Offline download failed with HTTP ${status}`));
          return;
        }

        resolve(res);
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error("Offline track download timed out"));
    });
    req.on("error", reject);
  });
}

async function downloadOfflineTrackToDisk(args) {
  const key = safeOfflineKey(args?.trackId);
  if (!key) throw new Error("Invalid trackId");

  const parsed = validateOfflineDownloadUrl(args?.url);
  const cacheDir = getOfflineCacheDir();
  const uniqueSuffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const tmpBinPath = path.join(cacheDir, `${key}.bin.${uniqueSuffix}.tmp`);
  const finalBinPath = path.join(cacheDir, `${key}.bin`);
  const tmpMetaPath = path.join(cacheDir, `${key}.json.${uniqueSuffix}.tmp`);
  const finalMetaPath = path.join(cacheDir, `${key}.json`);

  if (!finalBinPath.startsWith(cacheDir + path.sep) || !finalMetaPath.startsWith(cacheDir + path.sep)) {
    throw new Error("Offline cache path escaped cache directory");
  }

  let sizeBytes = 0;
  let resolvedMimeType = normalizeOfflineAudioMime(null, args?.mimeType);

  try {
    const res = await openOfflineHttpStream(parsed.href);
    const contentLengthHeader = res.headers["content-length"];
    if (typeof contentLengthHeader === "string" && contentLengthHeader.trim()) {
      const declaredLength = Number.parseInt(contentLengthHeader.trim(), 10);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_OFFLINE_SAVE_BYTES) {
        res.destroy();
        throw new Error(
          `Offline payload exceeds maximum allowed size (${MAX_OFFLINE_SAVE_BYTES} bytes)`
        );
      }
    }
    resolvedMimeType = normalizeOfflineAudioMime(res.headers["content-type"], args?.mimeType);

    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        sizeBytes += chunk.length;
        if (sizeBytes > MAX_OFFLINE_SAVE_BYTES) {
          callback(
            new Error(
              `Offline payload exceeds maximum allowed size (${MAX_OFFLINE_SAVE_BYTES} bytes)`
            )
          );
          return;
        }
        callback(null, chunk);
      },
    });

    await pipeline(res, limiter, fs.createWriteStream(tmpBinPath));
    await fs.promises.rename(tmpBinPath, finalBinPath);

    const metaIn = args?.meta && typeof args.meta === "object" ? args.meta : {};
    const title = typeof (metaIn.title ?? args?.title) === "string" ? (metaIn.title ?? args.title) : undefined;
    const artist = typeof (metaIn.artist ?? args?.artist) === "string" ? (metaIn.artist ?? args.artist) : undefined;
    const album = typeof (metaIn.album ?? args?.album) === "string" ? (metaIn.album ?? args.album) : undefined;
    const rawDuration = metaIn.durationSecs ?? args?.durationSecs;
    const durationSecs =
      typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration >= 0
        ? Math.round(rawDuration)
        : undefined;

    await fs.promises.writeFile(
      tmpMetaPath,
      JSON.stringify({
        trackId: args.trackId,
        mimeType: resolvedMimeType,
        sizeBytes,
        ...(title !== undefined ? { title } : {}),
        ...(artist !== undefined ? { artist } : {}),
        ...(album !== undefined ? { album } : {}),
        ...(durationSecs !== undefined ? { durationSecs } : {}),
      }),
      "utf8"
    );
    await fs.promises.rename(tmpMetaPath, finalMetaPath);

    return {
      nativeUrl: `http://127.0.0.1:${activeServerPort}/__offline/${encodeURIComponent(key)}`,
      sizeBytes,
      mimeType: resolvedMimeType,
    };
  } catch (err) {
    await fs.promises.unlink(tmpBinPath).catch(() => {});
    await fs.promises.unlink(tmpMetaPath).catch(() => {});
    throw err;
  }
}

handleTrustedIpc("offline_fs_download_track", (_event, args) => {
  return downloadOfflineTrackToDisk(args);
});

handleTrustedIpc("offline_fs_save", (_event, args) => {
  const key = safeOfflineKey(args?.trackId);
  if (!key) throw new Error("Invalid trackId");
  const rawBytes = args?.bytes;
  const declaredLength =
    rawBytes && typeof rawBytes.length === "number"
      ? rawBytes.length
      : rawBytes && typeof rawBytes.byteLength === "number"
        ? rawBytes.byteLength
        : 0;
  if (declaredLength > MAX_OFFLINE_SAVE_BYTES) {
    throw new Error(`Offline payload exceeds maximum allowed size (${MAX_OFFLINE_SAVE_BYTES} bytes)`);
  }
  const cacheDir = getOfflineCacheDir();
  const buf = Buffer.from(rawBytes || []);
  if (buf.length > MAX_OFFLINE_SAVE_BYTES) {
    throw new Error(`Offline payload exceeds maximum allowed size (${MAX_OFFLINE_SAVE_BYTES} bytes)`);
  }
  fs.writeFileSync(path.join(cacheDir, `${key}.bin`), buf);
  fs.writeFileSync(
    path.join(cacheDir, `${key}.json`),
    JSON.stringify({ trackId: args.trackId, mimeType: args?.mimeType || "audio/mpeg", sizeBytes: buf.length })
  );
  return `http://127.0.0.1:${activeServerPort}/__offline/${encodeURIComponent(key)}`;
});

handleTrustedIpc("offline_fs_read_url", (_event, args) => {
  const key = safeOfflineKey(args?.trackId);
  if (!key) return null;
  const cacheDir = getOfflineCacheDir();
  if (!fs.existsSync(path.join(cacheDir, `${key}.bin`))) return null;
  return `http://127.0.0.1:${activeServerPort}/__offline/${encodeURIComponent(key)}`;
});

handleTrustedIpc("offline_fs_delete", (_event, args) => {
  const key = safeOfflineKey(args?.trackId);
  if (!key) return;
  const cacheDir = getOfflineCacheDir();
  try {
    fs.unlinkSync(path.join(cacheDir, `${key}.bin`));
  } catch {
    // ignore
  }
  try {
    fs.unlinkSync(path.join(cacheDir, `${key}.json`));
  } catch {
    // ignore
  }
});

handleTrustedIpc("offline_fs_list", () => {
  const cacheDir = getOfflineCacheDir();
  const ids = [];
  for (const name of fs.readdirSync(cacheDir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(cacheDir, name), "utf8"));
      if (meta?.trackId) ids.push(meta.trackId);
    } catch {
      // ignore
    }
  }
  return ids;
});

handleTrustedIpc("offline_fs_usage", () => {
  const cacheDir = getOfflineCacheDir();
  let total = 0;
  for (const name of fs.readdirSync(cacheDir)) {
    if (!name.endsWith(".bin")) continue;
    try {
      total += fs.statSync(path.join(cacheDir, name)).size;
    } catch {
      // ignore
    }
  }
  return total;
});

// Optional Gamify Connect Integrated (GCI - Toolset) local sidecar
const COMPANION_SIDECAR_URL = "http://127.0.0.1:4534";
const COMPANION_LOG_MAX_LINES = 80;
const companionLogRing = [];
let companionProc = null;
let companionLastError = null;

function appendCompanionLogs(streamLabel, chunk) {
  const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
  const ts = new Date().toISOString().slice(11, 19);
  const rawLines = text.split(/\r?\n/);
  for (const line of rawLines) {
    const trimmed = line.trimEnd();
    if (!trimmed) continue;
    companionLogRing.push(`[${ts} ${streamLabel}] ${trimmed}`);
  }
  if (companionLogRing.length > COMPANION_LOG_MAX_LINES) {
    companionLogRing.splice(0, companionLogRing.length - COMPANION_LOG_MAX_LINES);
  }
}

function getGciAllowedDirsPath() {
  return path.join(app.getPath("userData"), "gci-allowed-dirs.json");
}

function loadGciAllowedDirs() {
  const result = { musicDirs: new Set(), updatesDirs: new Set() };
  try {
    const raw = fs.readFileSync(getGciAllowedDirsPath(), "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.musicDirs)) {
      for (const p of parsed.musicDirs) {
        if (typeof p === "string" && p.trim() && path.isAbsolute(p.trim())) {
          result.musicDirs.add(path.resolve(p.trim()));
        }
      }
    }
    if (Array.isArray(parsed?.updatesDirs)) {
      for (const p of parsed.updatesDirs) {
        if (typeof p === "string" && p.trim() && path.isAbsolute(p.trim())) {
          result.updatesDirs.add(path.resolve(p.trim()));
        }
      }
    }
  } catch {
    // not created yet
  }
  return result;
}

function saveGciAllowedDirs(dirs) {
  try {
    fs.writeFileSync(
      getGciAllowedDirsPath(),
      JSON.stringify(
        {
          musicDirs: Array.from(dirs.musicDirs),
          updatesDirs: Array.from(dirs.updatesDirs),
        },
        null,
        2
      ),
      "utf8"
    );
  } catch {
    // ignore
  }
}

let gciAllowedDirs = null;
function getGciAllowedDirs() {
  if (!gciAllowedDirs) {
    gciAllowedDirs = loadGciAllowedDirs();
  }
  return gciAllowedDirs;
}

function allowGciPickedDir(kind, dirPath) {
  if (typeof dirPath !== "string" || !dirPath.trim() || !path.isAbsolute(dirPath.trim())) return;
  const resolved = path.resolve(dirPath.trim());
  const dirs = getGciAllowedDirs();
  if (kind === "music") {
    dirs.musicDirs.add(resolved);
  } else if (kind === "updates") {
    dirs.updatesDirs.add(resolved);
  }
  saveGciAllowedDirs(dirs);
}

function resolveAllowedGciDir(rawDir, kind, defaultDir) {
  const resolvedDefault = path.resolve(defaultDir);
  if (typeof rawDir !== "string" || !rawDir.trim() || rawDir.includes("\0")) {
    return resolvedDefault;
  }
  const trimmed = rawDir.trim();
  if (!path.isAbsolute(trimmed)) return resolvedDefault;
  const resolved = path.resolve(trimmed);
  if (resolved === resolvedDefault) return resolved;

  const userDataRoot = path.resolve(app.getPath("userData"));
  if (resolved.startsWith(userDataRoot + path.sep)) {
    return resolved;
  }

  const dirs = getGciAllowedDirs();
  const allowedSet = kind === "music" ? dirs.musicDirs : dirs.updatesDirs;
  if (allowedSet.has(resolved)) {
    return resolved;
  }
  return resolvedDefault;
}

function findCompanionBinary() {
  const binName = process.platform === "win32" ? "emify-companion.exe" : "emify-companion";
  const bundled = path.join(process.resourcesPath || "", "bin", binName);
  if (app.isPackaged) {
    return bundled && fs.existsSync(bundled) ? bundled : null;
  }
  const candidates = [
    bundled,
    path.join(__dirname, "bin", binName),
    path.join(__dirname, "..", "..", "target", "release", binName),
    path.join(__dirname, "..", "..", "target", "debug", binName),
  ];
  if (process.platform !== "win32") {
    candidates.push("/usr/local/bin/emify-companion", "/usr/bin/emify-companion");
  }
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function stopCompanionSidecar() {
  if (companionProc) {
    try {
      companionProc.kill("SIGTERM");
    } catch {
      // ignore
    }
    companionProc = null;
  }
}

handleTrustedIpc("companion_sidecar_start", (_event, args) => {
  const bin = findCompanionBinary();
  if (!bin) {
    companionLastError =
      "GCI - Toolset (emify-companion) is not installed. Install the optional GCI - Toolset add-on to enable local features.";
    return {
      installed: false,
      running: false,
      url: COMPANION_SIDECAR_URL,
      error: companionLastError,
    };
  }
  if (companionProc && !companionProc.killed) {
    return { installed: true, running: true, url: COMPANION_SIDECAR_URL };
  }
  companionLastError = null;
  const defaultMusicDir = path.join(app.getPath("music"), "Gamify");
  const requestedMusicDir = resolveAllowedGciDir(args?.musicDir, "music", defaultMusicDir);
  const safeNavidromeUrl =
    typeof args?.navidromeUrl === "string" &&
    /^https?:\/\/[^\s\r\n\0]+$/i.test(args.navidromeUrl.trim())
      ? args.navidromeUrl.trim()
      : "";
  const dataDir = path.join(app.getPath("userData"), "gci-data");
  const defaultUpdatesDir = path.join(dataDir, "updates");
  const requestedUpdatesDir = resolveAllowedGciDir(args?.updatesDir, "updates", defaultUpdatesDir);
  try {
    fs.mkdirSync(requestedMusicDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(requestedUpdatesDir, { recursive: true });
  } catch {
    // ignore
  }
  try {
    const child = spawn(bin, [], {
      env: {
        ...process.env,
        EMIFY_GCI_MODE: "1",
        EMIFY_LOCAL_IPC_TOKEN: localIpcToken,
        EMIFY_BIND: "127.0.0.1:4534",
        BIND_ADDR: "127.0.0.1:4534",
        DATA_DIR: process.env.DATA_DIR || dataDir,
        UPDATES_DIR: process.env.UPDATES_DIR || requestedUpdatesDir,
        MUSIC_DIR: process.env.MUSIC_DIR || process.env.MUSIC_LIBRARY_DIR || requestedMusicDir,
        MUSIC_LIBRARY_DIR:
          process.env.MUSIC_DIR || process.env.MUSIC_LIBRARY_DIR || requestedMusicDir,
        ...(safeNavidromeUrl ? { NAVIDROME_URL: safeNavidromeUrl } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    companionProc = child;
    appendCompanionLogs("sys", `Started GCI sidecar (${path.basename(bin)}) on 127.0.0.1:4534`);
    let stderrTail = "";
    if (child.stdout) {
      child.stdout.on("data", (chunk) => {
        appendCompanionLogs("stdout", chunk);
      });
    }
    if (child.stderr) {
      child.stderr.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk.toString()).slice(-400);
        appendCompanionLogs("stderr", chunk);
      });
    }
    child.on("error", (err) => {
      companionLastError = err.message;
      appendCompanionLogs("err", `Process error: ${err.message}`);
      if (companionProc === child) companionProc = null;
    });
    child.on("exit", (code) => {
      appendCompanionLogs("sys", `GCI sidecar exited with code ${code ?? "null"}`);
      if (code && code !== 0 && !companionLastError) {
        companionLastError = stderrTail.trim() || `GCI exited with code ${code}`;
      }
      if (companionProc === child) companionProc = null;
    });
    return { installed: true, running: true, url: COMPANION_SIDECAR_URL };
  } catch (err) {
    companionLastError = err instanceof Error ? err.message : String(err);
    appendCompanionLogs("err", `Failed to spawn GCI sidecar: ${companionLastError}`);
    return { installed: true, running: false, url: COMPANION_SIDECAR_URL, error: companionLastError };
  }
});

handleTrustedIpc("companion_sidecar_stop", () => {
  stopCompanionSidecar();
  appendCompanionLogs("sys", "Stopped GCI sidecar");
  const bin = findCompanionBinary();
  return { installed: Boolean(bin), running: false, url: COMPANION_SIDECAR_URL };
});

handleTrustedIpc("companion_sidecar_status", () => {
  const bin = findCompanionBinary();
  return {
    installed: Boolean(bin),
    running: Boolean(companionProc && !companionProc.killed),
    url: COMPANION_SIDECAR_URL,
    binaryPath: bin || undefined,
    defaultMusicDir: path.join(app.getPath("music"), "Gamify"),
    defaultUpdatesDir: path.join(app.getPath("userData"), "gci-data", "updates"),
    error: companionLastError || undefined,
  };
});

handleTrustedIpc("companion_sidecar_logs", () => {
  return {
    lines: companionLogRing.slice(-COMPANION_LOG_MAX_LINES),
    running: Boolean(companionProc && !companionProc.killed),
  };
});

handleTrustedIpc("companion_sidecar_pick_updates_dir", async () => {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const defaultPath = path.join(app.getPath("userData"), "gci-data", "updates");
  const res = await dialog.showOpenDialog(win, {
    title: "Choose Gamify Local Updates Folder",
    defaultPath,
    properties: ["openDirectory", "createDirectory"],
  });
  if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
    return null;
  }
  const chosen = res.filePaths[0];
  allowGciPickedDir("updates", chosen);
  return chosen;
});

const LOCAL_UPDATE_SHA256_RE = /^[a-f0-9]{64}$/i;
const LOCAL_UPDATE_ALLOWED_EXTENSIONS = [
  ".appimage",
  ".deb",
  ".exe",
  ".msi",
  ".dmg",
  ".apk",
  ".flatpak",
  ".tar.gz",
  ".zip",
];

function isAllowedPlaintextUpdateHost(hostname) {
  const host = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const octets = m.slice(1).map((n) => Number.parseInt(n, 10));
  if (octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function parseSemverTuple(raw) {
  const m = /(\d+)\.(\d+)\.(\d+)(?:-dev-(\d+))?/i.exec(String(raw || ""));
  if (!m) return null;
  return {
    major: Number.parseInt(m[1], 10),
    minor: Number.parseInt(m[2], 10),
    patch: Number.parseInt(m[3], 10),
    dev: m[4] !== undefined ? Number.parseInt(m[4], 10) : null,
  };
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  // Release (dev === null) is newer than any -dev-N pre-release of the same X.Y.Z
  if (a.dev === null && b.dev === null) return 0;
  if (a.dev === null) return 1;
  if (b.dev === null) return -1;
  return a.dev - b.dev;
}

function isLoopbackUpdateHost(hostname) {
  const host = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.startsWith("127.");
}

function validateLocalUpdateArgs(args) {
  if (!args || typeof args !== "object") {
    return { ok: false, error: "Invalid update arguments" };
  }

  const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
  if (!rawUrl) {
    return { ok: false, error: "Missing update download URL" };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Invalid update download URL" };
  }
  if (parsedUrl.protocol === "https:") {
    if (!parsedUrl.hostname) {
      return { ok: false, error: "Invalid update download URL hostname" };
    }
  } else if (parsedUrl.protocol === "http:") {
    if (!isAllowedPlaintextUpdateHost(parsedUrl.hostname)) {
      return {
        ok: false,
        error: `Plaintext HTTP update downloads are only allowed from localhost or RFC1918 LAN hosts (got "${parsedUrl.hostname}")`,
      };
    }
  } else {
    return {
      ok: false,
      error: `Unsupported update URL protocol "${parsedUrl.protocol}" (expected https: or local/LAN http:)`,
    };
  }

  if (isLoopbackUpdateHost(parsedUrl.hostname)) {
    const portNum = parsedUrl.port
      ? Number.parseInt(parsedUrl.port, 10)
      : parsedUrl.protocol === "https:"
        ? 443
        : 80;
    if (portNum === activeServerPort) {
      return {
        ok: false,
        error: "Refusing update download from the application's own local HTTP server",
      };
    }
    if (parsedUrl.pathname.startsWith("/__offline/") || parsedUrl.pathname.startsWith("/__local-")) {
      return {
        ok: false,
        error: "Refusing update download from internal local cache/media route",
      };
    }
  }

  const sha256 = typeof args.sha256 === "string" ? args.sha256.trim().toLowerCase() : "";
  if (!LOCAL_UPDATE_SHA256_RE.test(sha256)) {
    return { ok: false, error: "Invalid update sha256: expected a 64-character hex digest" };
  }

  const filename = typeof args.filename === "string" ? args.filename.trim() : "";
  if (
    !filename ||
    filename.includes("\0") ||
    filename.includes("..") ||
    filename.includes("/") ||
    filename.includes("\\") ||
    path.basename(filename) !== filename ||
    filename === "."
  ) {
    return {
      ok: false,
      error: "Invalid update filename: must be a safe basename without path traversal",
    };
  }
  const lowerFilename = filename.toLowerCase();
  const hasAllowedExt = LOCAL_UPDATE_ALLOWED_EXTENSIONS.some(
    (ext) => lowerFilename.endsWith(ext) && lowerFilename.length > ext.length
  );
  if (!hasAllowedExt) {
    return {
      ok: false,
      error: `Unsupported update filename extension for "${filename}"`,
    };
  }

  const currentVer = parseSemverTuple(app.getVersion());
  const candidateVer = parseSemverTuple(args.version) || parseSemverTuple(filename);
  if (currentVer && candidateVer && compareSemver(candidateVer, currentVer) < 0) {
    return {
      ok: false,
      error: `Refusing update downgrade: installer version is older than installed version ${app.getVersion()}`,
    };
  }

  const signature =
    typeof args.signature === "string" && args.signature.trim()
      ? args.signature.trim()
      : undefined;
  const signaturePayload =
    typeof args.signaturePayload === "string" && args.signaturePayload.length > 0
      ? args.signaturePayload
      : undefined;

  return {
    ok: true,
    url: parsedUrl.href,
    sha256,
    filename,
    signature,
    signaturePayload,
  };
}

handleTrustedIpc("local_update_download_and_install", async (_event, args) => {
  const validated = validateLocalUpdateArgs(args);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }

  let updaterBridge;
  try {
    updaterBridge = require("./updaterBridge.cjs");
  } catch (err) {
    return {
      ok: false,
      error: `Local updater bridge is not available: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const downloadAndVerifyUpdate =
    typeof updaterBridge?.downloadAndVerifyUpdate === "function"
      ? updaterBridge.downloadAndVerifyUpdate
      : typeof updaterBridge === "function"
        ? updaterBridge
        : null;
  if (!downloadAndVerifyUpdate) {
    return {
      ok: false,
      error: "updaterBridge.cjs does not export downloadAndVerifyUpdate",
    };
  }
  return downloadAndVerifyUpdate({
    url: validated.url,
    sha256: validated.sha256,
    filename: validated.filename,
    signature: validated.signature,
    signaturePayload: validated.signaturePayload,
    userDataDir: app.getPath("userData"),
    blockedPorts: [activeServerPort],
    confirmLaunch: async ({ filename, host, sha256 }) => {
      const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const choice = await dialog.showMessageBox(win, {
        type: "question",
        buttons: ["Install Update", "Cancel"],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: "Confirm Gamify Update Installation",
        message: `Launch downloaded installer "${filename}"?`,
        detail: `Source host: ${host}\nSHA-256: ${sha256}\n\nOnly proceed if you initiated this update from a trusted server.`,
      });
      return choice.response === 0;
    },
  });
});

handleTrustedIpc("local_folders_list", () => {
  return scanLinkedFoldersSync();
});

handleTrustedIpc("local_folders_pick_and_link", async () => {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const res = await dialog.showOpenDialog(win, {
    title: "Link Music Folder (Zero-Copy)",
    defaultPath: app.getPath("music"),
    properties: ["openDirectory"],
  });
  if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
    return { canceled: true, ...scanLinkedFoldersSync() };
  }
  const chosen = res.filePaths[0];
  const folders = loadLinkedFolders();
  if (!folders.includes(chosen)) {
    folders.push(chosen);
    saveLinkedFolders(folders);
  }
  return { canceled: false, addedFolder: chosen, ...scanLinkedFoldersSync() };
});

handleTrustedIpc("local_folders_unlink", (_event, args) => {
  const target = typeof args?.folder === "string" ? args.folder : "";
  const folders = loadLinkedFolders().filter((f) => f !== target);
  saveLinkedFolders(folders);
  return scanLinkedFoldersSync();
});

handleTrustedIpc("companion_sidecar_pick_music_dir", async () => {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const res = await dialog.showOpenDialog(win, {
    title: "Choose Gamify Local Library Folder",
    defaultPath: path.join(app.getPath("music"), "Gamify"),
    properties: ["openDirectory", "createDirectory"],
  });
  if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
    return null;
  }
  const chosen = res.filePaths[0];
  allowGciPickedDir("music", chosen);
  return chosen;
});

function handleDaemonMediaCommand(data) {
  if (!data || typeof data !== "object") return;
  const rawAction = String(data.action || "").trim().toLowerCase();
  if (!rawAction) return;
  if (rawAction === "raise") {
    showMainWindowFromTray();
    return;
  }
  if (rawAction === "quit") {
    isQuitting = true;
    app.quit();
    return;
  }
  const normalized =
    rawAction === "toggle" || rawAction === "playpause" || rawAction === "play_pause"
      ? "toggle_play"
      : rawAction === "previous"
        ? "prev"
        : rawAction === "seek" && typeof data.offsetSec === "number" && typeof data.positionSec !== "number"
          ? "seek_offset"
          : rawAction;
  sendMediaCommand(normalized, data);
}

const nativeAudio = new NativeAudioDaemonClient(
  (event) => {
    if (!event || typeof event !== "object") return;
    if (event.event === "media_command") {
      handleDaemonMediaCommand(event.data || {});
      return;
    }
    if (trayAudioController.isActive()) {
      void trayAudioController.handleAudioEvent(event);
    }
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.webContents &&
      !mainWindow.webContents.isDestroyed()
    ) {
      mainWindow.webContents.send("emify-audio-event", event);
    }
  },
  {
    getCatalogDbPath: () => path.join(app.getPath("userData"), "emify_catalog.sqlite"),
    onMediaCommand: (data) => {
      handleDaemonMediaCommand(data || {});
    },
  }
);

handleTrustedIpc("native_audio_state", () => nativeAudio.call("get_state"));
handleTrustedIpc("native_audio_get_fft", () => nativeAudio.call("get_fft"));
handleTrustedIpc("native_audio_get_mir_energy", () => nativeAudio.call("get_mir_energy"));
handleTrustedIpc("native_audio_list_devices", () => nativeAudio.call("list_output_devices"));
handleTrustedIpc("cast_scan_lan", () => scanLocalLanCastTargets());
for (const catalogRpc of [
  "catalog_upsert_tracks",
  "catalog_get_counts",
  "catalog_query_page",
  "catalog_query_albums_page",
  "catalog_query_artists_page",
  "catalog_get_album_tracks",
  "catalog_get_artist_tracks",
  "catalog_get_tracks_by_ids",
  "catalog_get_working_set",
  "catalog_export_flow_corpus",
  "catalog_search_all",
  "catalog_eval_smart_playlist",
  "catalog_record_play",
  "catalog_lookback_stats",
  "catalog_upsert_myxer_analysis",
  "catalog_get_myxer_analysis",
]) {
  handleTrustedIpc(catalogRpc, (_event, args) => nativeAudio.call(catalogRpc, args || {}));
}
handleTrustedIpc("native_audio_load_and_play", (_event, args) =>
  nativeAudio.call("load_and_play", args?.request || args || {})
);
handleTrustedIpc("native_audio_preload_next", (_event, args) =>
  nativeAudio.call("preload_next", args?.request || args || {})
);
handleTrustedIpc("native_audio_play", () => nativeAudio.call("play"));
handleTrustedIpc("native_audio_pause", () => nativeAudio.call("pause"));
handleTrustedIpc("native_audio_stop", () => nativeAudio.call("stop"));
handleTrustedIpc("native_audio_seek", (_event, args) =>
  nativeAudio.call("seek", { positionSecs: Number(args?.positionSecs ?? args?.position_secs ?? 0) })
);
handleTrustedIpc("native_audio_set_volume", (_event, args) =>
  nativeAudio.call("set_volume", { volume: Number(args?.volume ?? 1) })
);
handleTrustedIpc("native_audio_set_muted", (_event, args) =>
  nativeAudio.call("set_muted", { muted: Boolean(args?.muted) })
);
handleTrustedIpc("native_audio_set_speed", (_event, args) =>
  nativeAudio.call("set_playback_speed", { speed: Number(args?.speed ?? 1) })
);
handleTrustedIpc("native_audio_set_eq", (_event, args) =>
  nativeAudio.call("set_eq", args?.config || args || {})
);
handleTrustedIpc("native_audio_set_replay_gain", (_event, args) =>
  nativeAudio.call("set_replay_gain_mode", { mode: args?.mode || "off" })
);
handleTrustedIpc("native_audio_set_karaoke", (_event, args) =>
  nativeAudio.call("set_karaoke", args?.config || args || {})
);
handleTrustedIpc("native_audio_set_transition", (_event, args) =>
  nativeAudio.call("set_transition", args?.config || args || {})
);
handleTrustedIpc("native_audio_set_myxer_plan", (_event, args) =>
  nativeAudio.call("set_myxer_plan", args?.plan || args || {})
);
handleTrustedIpc("native_audio_crossfade_to_track", (_event, args) =>
  nativeAudio.call("crossfade_to_track", args?.request || args || {})
);
handleTrustedIpc("native_audio_set_bit_perfect", (_event, args) =>
  nativeAudio.call("set_bit_perfect", { enabled: Boolean(args?.enabled) })
);
handleTrustedIpc("native_audio_set_exclusive_mode", (_event, args) =>
  nativeAudio.call("set_exclusive_mode", { enabled: Boolean(args?.enabled) })
);
handleTrustedIpc("native_audio_set_output_device", (_event, args) =>
  nativeAudio.call("set_output_device", {
    deviceId: args?.deviceId ?? args?.device_id ?? null,
  })
);

let tray = null;
let isQuitting = false;

function getDesktopPrefsPath() {
  return path.join(app.getPath("userData"), "desktop-prefs.json");
}

function loadDesktopPrefs() {
  try {
    const raw = fs.readFileSync(getDesktopPrefsPath(), "utf8");
    const parsed = JSON.parse(raw);
    return {
      closeToTray: parsed?.closeToTray === undefined ? true : Boolean(parsed.closeToTray),
      legacyGlobalMediaKeys: Boolean(parsed?.legacyGlobalMediaKeys),
      globalShortcuts:
        parsed?.globalShortcuts && typeof parsed.globalShortcuts === "object"
          ? { ...DEFAULT_CUSTOM_SHORTCUTS, ...parsed.globalShortcuts }
          : { ...DEFAULT_CUSTOM_SHORTCUTS },
    };
  } catch {
    return {
      closeToTray: true,
      legacyGlobalMediaKeys: false,
      globalShortcuts: { ...DEFAULT_CUSTOM_SHORTCUTS },
    };
  }
}

function saveDesktopPrefs(prefs) {
  try {
    fs.writeFileSync(getDesktopPrefsPath(), JSON.stringify(prefs, null, 2), "utf8");
  } catch {
    // ignore disk write errors
  }
}

let desktopPrefs = { closeToTray: true, legacyGlobalMediaKeys: false };

function sendMediaCommand(action, extra = {}) {
  if (
    mainWindow &&
    !mainWindow.isDestroyed() &&
    mainWindow.webContents &&
    !mainWindow.webContents.isDestroyed()
  ) {
    mainWindow.webContents.send("emify-media-command", { action, ...extra });
    return;
  }
  if (trayAudioController.isActive()) {
    void trayAudioController.handleMediaCommand(action, extra);
  }
}

const mprisArtCache = new Map();
let mprisArtInFlightUrl = "";

function getMprisArtCacheDir() {
  const base = process.env.FLATPAK_ID
    ? path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "gamify-mpris")
    : path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), "gamify-mpris");
  try {
    fs.mkdirSync(base, { recursive: true, mode: 0o755 });
  } catch {
    // ignore
  }
  return base;
}

function prefetchMprisCoverArt(url, payloadSnapshot) {
  if (!url || !/^https?:\/\//i.test(url)) return;
  if (mprisArtCache.has(url) || mprisArtInFlightUrl === url) return;
  mprisArtInFlightUrl = url;
  const fetcher = typeof net?.fetch === "function" ? net.fetch.bind(net) : globalThis.fetch;
  if (typeof fetcher !== "function") {
    mprisArtInFlightUrl = "";
    return;
  }
  Promise.resolve(fetcher(url))
    .then(async (resp) => {
      if (!resp || !resp.ok) return;
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length < 128 || buf.length > 5 * 1024 * 1024) return;
      let ext = "";
      if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ext = "png";
      else if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ext = "jpg";
      else if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") ext = "webp";
      else if (buf.subarray(0, 4).toString("ascii") === "GIF8") ext = "gif";
      if (!ext) return;
      const digest = crypto.createHash("sha256").update(url).digest("hex").slice(0, 16);
      const outPath = path.join(getMprisArtCacheDir(), `art-${digest}.${ext}`);
      fs.writeFileSync(outPath, buf, { mode: 0o644 });
      if (mprisArtCache.size > 60) {
        const firstKey = mprisArtCache.keys().next().value;
        if (firstKey) mprisArtCache.delete(firstKey);
      }
      mprisArtCache.set(url, outPath);
      nativeAudio.call("set_mpris_state", { ...payloadSnapshot, coverArtFile: outPath }).catch(() => {});
    })
    .catch(() => {
      // ignore cover prefetch errors
    })
    .finally(() => {
      if (mprisArtInFlightUrl === url) mprisArtInFlightUrl = "";
    });
}

function updateLinuxMprisState(payload) {
  if (process.platform !== "linux" || !payload || typeof payload !== "object") return;
  try {
    const artUrl = typeof payload?.coverArtUrl === "string" ? payload.coverArtUrl.trim() : "";
    const cachedFile = artUrl ? mprisArtCache.get(artUrl) : null;
    const enriched =
      cachedFile && fs.existsSync(cachedFile)
        ? { ...payload, coverArtFile: cachedFile }
        : payload;
    nativeAudio.call("set_mpris_state", enriched).catch(() => {});
    if (artUrl && !cachedFile && /^https?:\/\//i.test(artUrl)) {
      prefetchMprisCoverArt(artUrl, payload);
    }
  } catch {
    // ignore daemon RPC errors
  }
}

function rebuildTrayMenu() {
  if (!tray) return;
  const isWinVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  const menu = Menu.buildFromTemplate([
    {
      label: isWinVisible ? "Hide Gamify" : "Show Gamify",
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) {
          showMainWindowFromTray();
          return;
        }
        if (mainWindow.isVisible()) {
          mainWindow.hide();
          rebuildTrayMenu();
        } else {
          showMainWindowFromTray();
        }
      },
    },
    { type: "separator" },
    { label: "Play / Pause", click: () => sendMediaCommand("toggle_play") },
    { label: "Next Track", click: () => sendMediaCommand("next") },
    { label: "Previous Track", click: () => sendMediaCommand("prev") },
    { type: "separator" },
    {
      label: "Close to System Tray",
      type: "checkbox",
      checked: desktopPrefs.closeToTray,
      click: (item) => {
        desktopPrefs = { ...desktopPrefs, closeToTray: Boolean(item.checked) };
        saveDesktopPrefs(desktopPrefs);
        broadcastDesktopPrefsChanged();
      },
    },
    { type: "separator" },
    {
      label: "Quit Gamify",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function broadcastDesktopPrefsChanged() {
  try {
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.webContents &&
      !mainWindow.webContents.isDestroyed()
    ) {
      mainWindow.webContents.send("emify-desktop-prefs-changed", desktopPrefs);
    }
  } catch {
    // ignore if window is tearing down
  }
}

function loadTrayIconImage() {
  const iconCandidates = [
    "/app/share/icons/hicolor/128x128/apps/dev.emify.client.png",
    "/app/share/icons/hicolor/32x32/apps/dev.emify.client.png",
    path.join(process.resourcesPath || "", "tray-icon.png"),
    path.join(__dirname, "icon.png"),
    path.join(__dirname, "web-dist/icons/iconlogo.png"),
    path.resolve(__dirname, "../web/public/icons/iconlogo.png"),
    path.resolve(__dirname, "../desktop-mobile/src-tauri/icons/128x128.png"),
  ];
  for (const candidate of iconCandidates) {
    if (!candidate) continue;
    try {
      if (!fs.existsSync(candidate)) continue;
      // Read via Electron's ASAR-aware Node fs and decode with createFromBuffer so icons inside
      // app.asar AND unpacked Flatpak paths both yield a non-empty NativeImage for D-Bus IconPixmap.
      const buf = fs.readFileSync(candidate);
      if (buf && buf.length > 0) {
        const fromBuf = nativeImage.createFromBuffer(buf);
        if (fromBuf && !fromBuf.isEmpty()) {
          return fromBuf.resize({ width: 24, height: 24 });
        }
      }
      const fromPath = nativeImage.createFromPath(candidate);
      if (fromPath && !fromPath.isEmpty()) {
        return fromPath.resize({ width: 24, height: 24 });
      }
    } catch {
      // try next candidate
    }
  }
  return nativeImage.createEmpty();
}

function createSystemTray() {
  if (tray) return;
  try {
    const img = loadTrayIconImage();
    tray = new Tray(img);
    tray.setToolTip("Gamify Music");
    tray.on("click", () => {
      showMainWindowFromTray();
    });
    rebuildTrayMenu();
  } catch {
    tray = null;
  }
}

function registerGlobalMediaKeys() {
  // Let native OS media sessions handle hardware media keys by default:
  // - Linux: MPRIS2 / Chromium MediaSessionService (KDE/GNOME/Hyprland/playerctl)
  // - Windows: SMTC (System Media Transport Controls)
  // - macOS: Now Playing / MPRemoteCommandCenter
  // Unconditional globalShortcut registration hijacks media keys from other apps and
  // double-fires alongside OS media sessions. Only register when explicitly opted in.
  const optIn =
    process.platform !== "linux" &&
    (Boolean(desktopPrefs.legacyGlobalMediaKeys) ||
      process.env.GAMIFY_LEGACY_GLOBAL_MEDIA_KEYS === "1");
  if (!optIn) return;
  const bindings = [
    ["MediaPlayPause", "toggle_play"],
    ["MediaNextTrack", "next"],
    ["MediaPreviousTrack", "prev"],
    ["MediaStop", "stop"],
  ];
  for (const [accelerator, action] of bindings) {
    try {
      globalShortcut.register(accelerator, () => sendMediaCommand(action));
    } catch {
      // ignore unavailable global shortcut
    }
  }
}

handleTrustedIpc("desktop_get_prefs", () => desktopPrefs);
handleTrustedIpc("desktop_set_close_to_tray", (_event, args) => {
  desktopPrefs = { ...desktopPrefs, closeToTray: Boolean(args?.enabled) };
  saveDesktopPrefs(desktopPrefs);
  rebuildTrayMenu();
  broadcastDesktopPrefsChanged();
  return desktopPrefs;
});

handleTrustedIpc("desktop_mpris_state", (_event, args) => {
  if (args && typeof args === "object") {
    updateLinuxMprisState(args);
  }
  return { ok: true };
});

handleTrustedIpc("desktop_consume_tray_session", () => {
  return trayAudioController.consumeSessionForWindow();
});

handleTrustedIpc("desktop_tray_handoff_response", (_event, args) => {
  if (pendingTrayHandoff) {
    const incomingId = args?.requestId;
    if (!incomingId || incomingId === pendingTrayHandoff.requestId) {
      pendingTrayHandoff.resolve(args?.snapshot ?? args ?? null);
    }
  }
  return { ok: true };
});

handleTrustedIpc("desktop_set_mini_player", (_event, args) => {
  return setMiniPlayerWindowMode(Boolean(args?.enabled), args?.alwaysOnTop ?? true);
});

handleTrustedIpc("desktop_update_global_shortcuts", (_event, args) => {
  const incoming = args?.bindings && typeof args.bindings === "object" ? args.bindings : {};
  const result = registerCustomGlobalShortcuts(incoming);
  desktopPrefs = { ...desktopPrefs, globalShortcuts: result.bindings };
  saveDesktopPrefs(desktopPrefs);
  return { ok: result.ok, registered: result.registered };
});

handleTrustedIpc("desktop_show_notification", (_event, args) => {
  showDesktopNotification(args?.title, args?.body);
  return { ok: true };
});

handleTrustedIpc("floating_lyric_set_open", (_event, args) => {
  return setFloatingLyricWindowOpen(Boolean(args?.open), Boolean(args?.clickThrough));
});

handleTrustedIpc("floating_lyric_set_click_through", (_event, args) => {
  floatingLyricClickThrough = Boolean(args?.clickThrough);
  if (floatingLyricWindow && !floatingLyricWindow.isDestroyed()) {
    floatingLyricWindow.setIgnoreMouseEvents(floatingLyricClickThrough, { forward: true });
    return { open: true, clickThrough: floatingLyricClickThrough };
  }
  return { open: false, clickThrough: floatingLyricClickThrough };
});

handleTrustedIpc("floating_lyric_push_frame", (_event, args) => {
  pushFloatingLyricFrameToWindow(args?.frame || args);
});

app.setName("Gamify");

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showMainWindowFromTray();
  });
}

function configureSessionPermissions() {
  const defaultSess = session?.defaultSession;
  if (!defaultSess) return;
  if (typeof defaultSess.setPermissionRequestHandler === "function") {
    defaultSess.setPermissionRequestHandler((webContents, permission, callback, details) => {
      const originUrl = details?.requestingUrl || webContents?.getURL?.() || "";
      const isTrustedOrigin = isAppOriginUrl(originUrl);
      // Allow audio-only media permission so Chromium/Flatpak can enumerate speaker & USB DAC
      // labels via navigator.mediaDevices.enumerateDevices() without granting camera access.
      const isAudioOnlyMedia =
        permission === "media" &&
        Array.isArray(details?.mediaTypes) &&
        details.mediaTypes.length > 0 &&
        details.mediaTypes.every((t) => t === "audio");
      const allowed = isTrustedOrigin && (ALLOWED_PERMISSIONS.has(permission) || isAudioOnlyMedia);
      callback(allowed);
    });
  }
  if (typeof defaultSess.setPermissionCheckHandler === "function") {
    defaultSess.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
      const originUrl = requestingOrigin || webContents?.getURL?.() || "";
      if (!isAppOriginUrl(originUrl)) return false;
      if (ALLOWED_PERMISSIONS.has(permission)) return true;
      if (permission === "media" && details?.mediaType === "audio") return true;
      return false;
    });
  }
  if (typeof defaultSess.setDevicePermissionHandler === "function") {
    defaultSess.setDevicePermissionHandler(() => false);
  }
}

app.whenReady().then(() => {
  configureSessionPermissions();
  desktopPrefs = loadDesktopPrefs();
  createSystemTray();
  registerGlobalMediaKeys();
  registerCustomGlobalShortcuts(desktopPrefs.globalShortcuts);
  if (process.platform === "linux") {
    nativeAudio.ensureStarted();
  }
  void createWindow();
  app.on("activate", () => {
    showMainWindowFromTray();
  });
});

app.on("before-quit", () => {
  isQuitting = true;
  closeFloatingLyricWindow();
  try {
    session.defaultSession.flushStorageData();
  } catch {
    // ignore
  }
  try {
    globalShortcut.unregisterAll();
  } catch {
    // ignore
  }
  nativeAudio.stop();
  stopCompanionSidecar();
});

app.on("window-all-closed", () => {
  if (desktopPrefs.closeToTray && !isQuitting && tray) {
    return;
  }
  try {
    session.defaultSession.flushStorageData();
  } catch {
    // ignore
  }
  nativeAudio.stop();
  stopCompanionSidecar();
  void discordRpc.clear();
  if (staticServer) {
    staticServer.close();
    staticServer = null;
  }
  if (process.platform !== "darwin") {
    app.quit();
  }
});
