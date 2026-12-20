const { app, BrowserWindow, ipcMain, shell, Tray, Menu, globalShortcut, nativeImage, dialog, session } = require("electron");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { DiscordRpcClient } = require("./discordRpc.cjs");
const { NativeAudioDaemonClient } = require("./audioDaemon.cjs");

// Allow renderer audio (including Native Rust MPRIS2/SMTC keepalive & remote/tray auto-advance)
// to start without requiring a fresh renderer user gesture.
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

// Enable native Wayland/X11 Ozone GPU flags + Linux MPRIS2 MediaSession strictly on Linux
if (process.platform === "linux") {
  app.commandLine.appendSwitch("ozone-platform-hint", "auto");
  app.commandLine.appendSwitch(
    "enable-features",
    "UseOzonePlatform,WaylandWindowDecorations,HardwareMediaKeyHandling,MediaSessionService"
  );
  app.commandLine.appendSwitch("enable-gpu-rasterization");
  app.commandLine.appendSwitch("enable-zero-copy");
  app.commandLine.appendSwitch("ignore-gpu-blocklist");
} else if (process.platform === "win32") {
  app.commandLine.appendSwitch("enable-gpu-rasterization");
}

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

const linkedFilesMap = new Map();
const linkedAssetsMap = new Map();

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

  const walk = (dir, rootFolder, depth, parentBooklet) => {
    if (depth > 8) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const currentBooklet = pickDirBooklet(dir, entries) || parentBooklet || null;
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, rootFolder, depth + 1, currentBooklet);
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
        const album =
          parts.length >= 2 ? parts[parts.length - 2] : path.basename(rootFolder) || "Local Library";
        let artist = parts.length >= 3 ? parts[parts.length - 3] : "Local Artist";
        let title = stem || fileName;
        if (stem.includes(" - ")) {
          const split = stem.split(" - ");
          artist = split[0].trim() || artist;
          title = split.slice(1).join(" - ").trim() || title;
        }
        const suffix = ext.slice(1);
        const trackRecord = {
          id,
          title,
          artist,
          album,
          durationSecs: 0,
          suffix,
          path: fullPath,
          source: "local_private",
          streamUrl: `http://127.0.0.1:${activeServerPort}/__local-linked/${id}`,
          palette: ["#4f46e5", "#11121c", "#7c3aed"],
        };
        if (currentBooklet) {
          trackRecord.bookletUrl = currentBooklet.url;
          trackRecord.bookletName = currentBooklet.name;
        }
        tracks.push(trackRecord);
      }
    }
  };

  for (const folder of folders) {
    walk(folder, folder, 0, null);
  }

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
  const server = http.createServer((req, res) => {
    const rawUrl = (req.url || "/").split("?")[0];

    // Never serve index.html for /api/* routes: proxy to local GCI - Toolset if running, else return JSON 503
    if (rawUrl.startsWith("/api/")) {
      if (companionProc && !companionProc.killed) {
        const proxyReq = http.request(
          {
            hostname: "127.0.0.1",
            port: 4534,
            path: req.url,
            method: req.method,
            headers: { ...req.headers, host: "127.0.0.1:4534" },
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
        "X-Content-Type-Options": "nosniff",
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    // Linked folder PDF liner-notes booklets via opaque map lookup only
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
      if (
        !filePath ||
        path.extname(filePath).toLowerCase() !== ".pdf" ||
        !fs.existsSync(filePath)
      ) {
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
        "Content-Type": "application/pdf",
        "Content-Length": stat.size,
        "Cache-Control": "no-store",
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
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    });
    fs.createReadStream(safePath).pipe(res);
  });

  // Prefer a stable localhost port so localStorage / IndexedDB persist across launches
  return new Promise((resolve, reject) => {
    server.once("error", () => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        resolve({ server, port: addr.port });
      });
    });
    server.listen(45399, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

let mainWindow = null;
let staticServer = null;
const discordRpc = new DiscordRpcClient();

async function createWindow() {
  const distDir = resolveWebDistDir();
  const { server, port } = await startStaticServer(distDir);
  staticServer = server;
  activeServerPort = port;

  const iconPath = path.join(__dirname, "icon.png");

  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: "Gamify",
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
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  await mainWindow.loadURL(`http://127.0.0.1:${port}/`);

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

ipcMain.on("device_info_sync", (event) => {
  event.returnValue = {
    hostname: os.hostname(),
    osPlatform: process.platform,
  };
});

ipcMain.handle("window_minimize", () => {
  mainWindow?.minimize();
});

ipcMain.handle("window_toggle_maximize", () => {
  if (!mainWindow) return false;
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize();
    return false;
  }
  mainWindow.maximize();
  return true;
});

ipcMain.handle("window_close", () => {
  mainWindow?.close();
});

ipcMain.handle("window_start_dragging", () => {
  // Handled natively by CSS -webkit-app-region: drag in Electron
});

ipcMain.handle("window_set_title", (_event, args) => {
  if (mainWindow && args && typeof args.title === "string") {
    mainWindow.setTitle(args.title);
  }
});

ipcMain.handle("discord_rpc_update", (_event, args) => {
  return discordRpc.update(args?.payload || args || {});
});

ipcMain.handle("discord_rpc_clear", () => {
  return discordRpc.clear();
});

ipcMain.handle("discord_rpc_status", () => {
  return discordRpc.status();
});

ipcMain.handle("offline_fs_save", (_event, args) => {
  const key = safeOfflineKey(args?.trackId);
  if (!key) throw new Error("Invalid trackId");
  const cacheDir = getOfflineCacheDir();
  const buf = Buffer.from(args?.bytes || []);
  fs.writeFileSync(path.join(cacheDir, `${key}.bin`), buf);
  fs.writeFileSync(
    path.join(cacheDir, `${key}.json`),
    JSON.stringify({ trackId: args.trackId, mimeType: args?.mimeType || "audio/mpeg", sizeBytes: buf.length })
  );
  return `http://127.0.0.1:${activeServerPort}/__offline/${encodeURIComponent(key)}`;
});

ipcMain.handle("offline_fs_read_url", (_event, args) => {
  const key = safeOfflineKey(args?.trackId);
  if (!key) return null;
  const cacheDir = getOfflineCacheDir();
  if (!fs.existsSync(path.join(cacheDir, `${key}.bin`))) return null;
  return `http://127.0.0.1:${activeServerPort}/__offline/${encodeURIComponent(key)}`;
});

ipcMain.handle("offline_fs_delete", (_event, args) => {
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

ipcMain.handle("offline_fs_list", () => {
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

ipcMain.handle("offline_fs_usage", () => {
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

function findCompanionBinary() {
  const binName = process.platform === "win32" ? "emify-companion.exe" : "emify-companion";
  const candidates = [
    path.join(process.resourcesPath || "", "bin", binName),
    path.join(app.getPath("userData"), "gci-toolset", binName),
    path.join(app.getPath("appData"), "Gamify", "gci-toolset", binName),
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

ipcMain.handle("companion_sidecar_start", (_event, args) => {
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
  const requestedMusicDir =
    typeof args?.musicDir === "string" &&
    args.musicDir.trim() &&
    !args.musicDir.includes("\0") &&
    !args.musicDir.includes("..") &&
    path.isAbsolute(args.musicDir.trim())
      ? args.musicDir.trim()
      : defaultMusicDir;
  const safeNavidromeUrl =
    typeof args?.navidromeUrl === "string" &&
    /^https?:\/\/[^\s\r\n\0]+$/i.test(args.navidromeUrl.trim())
      ? args.navidromeUrl.trim()
      : "";
  const dataDir = path.join(app.getPath("userData"), "gci-data");
  const defaultUpdatesDir = path.join(dataDir, "updates");
  const requestedUpdatesDir =
    typeof args?.updatesDir === "string" &&
    args.updatesDir.trim() &&
    !args.updatesDir.includes("\0") &&
    !args.updatesDir.includes("..") &&
    path.isAbsolute(args.updatesDir.trim())
      ? args.updatesDir.trim()
      : defaultUpdatesDir;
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

ipcMain.handle("companion_sidecar_stop", () => {
  stopCompanionSidecar();
  appendCompanionLogs("sys", "Stopped GCI sidecar");
  const bin = findCompanionBinary();
  return { installed: Boolean(bin), running: false, url: COMPANION_SIDECAR_URL };
});

ipcMain.handle("companion_sidecar_status", () => {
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

ipcMain.handle("companion_sidecar_logs", () => {
  return {
    lines: companionLogRing.slice(-COMPANION_LOG_MAX_LINES),
    running: Boolean(companionProc && !companionProc.killed),
  };
});

ipcMain.handle("companion_sidecar_pick_updates_dir", async () => {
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
  return res.filePaths[0];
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

  return {
    ok: true,
    url: parsedUrl.href,
    sha256,
    filename,
  };
}

ipcMain.handle("local_update_download_and_install", async (_event, args) => {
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
    userDataDir: app.getPath("userData"),
  });
});

ipcMain.handle("local_folders_list", () => {
  return scanLinkedFoldersSync();
});

ipcMain.handle("local_folders_pick_and_link", async () => {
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

ipcMain.handle("local_folders_unlink", (_event, args) => {
  const target = typeof args?.folder === "string" ? args.folder : "";
  const folders = loadLinkedFolders().filter((f) => f !== target);
  saveLinkedFolders(folders);
  return scanLinkedFoldersSync();
});

ipcMain.handle("companion_sidecar_pick_music_dir", async () => {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const res = await dialog.showOpenDialog(win, {
    title: "Choose Gamify Local Library & Download Folder",
    defaultPath: path.join(app.getPath("music"), "Gamify"),
    properties: ["openDirectory", "createDirectory"],
  });
  if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
    return null;
  }
  return res.filePaths[0];
});

const nativeAudio = new NativeAudioDaemonClient((event) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("emify-audio-event", event);
  }
});

ipcMain.handle("native_audio_state", () => nativeAudio.call("get_state"));
ipcMain.handle("native_audio_get_fft", () => nativeAudio.call("get_fft"));
ipcMain.handle("native_audio_list_devices", () => nativeAudio.call("list_output_devices"));
ipcMain.handle("native_audio_load_and_play", (_event, args) =>
  nativeAudio.call("load_and_play", args?.request || args || {})
);
ipcMain.handle("native_audio_preload_next", (_event, args) =>
  nativeAudio.call("preload_next", args?.request || args || {})
);
ipcMain.handle("native_audio_play", () => nativeAudio.call("play"));
ipcMain.handle("native_audio_pause", () => nativeAudio.call("pause"));
ipcMain.handle("native_audio_stop", () => nativeAudio.call("stop"));
ipcMain.handle("native_audio_seek", (_event, args) =>
  nativeAudio.call("seek", { positionSecs: Number(args?.positionSecs ?? args?.position_secs ?? 0) })
);
ipcMain.handle("native_audio_set_volume", (_event, args) =>
  nativeAudio.call("set_volume", { volume: Number(args?.volume ?? 1) })
);
ipcMain.handle("native_audio_set_muted", (_event, args) =>
  nativeAudio.call("set_muted", { muted: Boolean(args?.muted) })
);
ipcMain.handle("native_audio_set_speed", (_event, args) =>
  nativeAudio.call("set_playback_speed", { speed: Number(args?.speed ?? 1) })
);
ipcMain.handle("native_audio_set_eq", (_event, args) =>
  nativeAudio.call("set_eq", args?.config || args || {})
);
ipcMain.handle("native_audio_set_replay_gain", (_event, args) =>
  nativeAudio.call("set_replay_gain_mode", { mode: args?.mode || "off" })
);
ipcMain.handle("native_audio_set_karaoke", (_event, args) =>
  nativeAudio.call("set_karaoke", args?.config || args || {})
);
ipcMain.handle("native_audio_set_transition", (_event, args) =>
  nativeAudio.call("set_transition", args?.config || args || {})
);
ipcMain.handle("native_audio_set_bit_perfect", (_event, args) =>
  nativeAudio.call("set_bit_perfect", { enabled: Boolean(args?.enabled) })
);
ipcMain.handle("native_audio_set_exclusive_mode", (_event, args) =>
  nativeAudio.call("set_exclusive_mode", { enabled: Boolean(args?.enabled) })
);
ipcMain.handle("native_audio_set_output_device", (_event, args) =>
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
      closeToTray: Boolean(parsed?.closeToTray),
      legacyGlobalMediaKeys: Boolean(parsed?.legacyGlobalMediaKeys),
    };
  } catch {
    return { closeToTray: false, legacyGlobalMediaKeys: false };
  }
}

function saveDesktopPrefs(prefs) {
  try {
    fs.writeFileSync(getDesktopPrefsPath(), JSON.stringify(prefs, null, 2), "utf8");
  } catch {
    // ignore disk write errors
  }
}

let desktopPrefs = { closeToTray: false, legacyGlobalMediaKeys: false };

function sendMediaCommand(action, extra = {}) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("emify-media-command", { action, ...extra });
  }
}

let mprisProc = null;

function resolveMprisBridgeScript() {
  const packaged = path.join(process.resourcesPath || "", "mprisBridge.py");
  if (fs.existsSync(packaged)) return packaged;
  const local = path.join(__dirname, "mprisBridge.py");
  if (fs.existsSync(local)) return local;
  return null;
}

function startLinuxMprisBridge() {
  if (process.platform !== "linux" || mprisProc) return;
  const script = resolveMprisBridgeScript();
  if (!script) return;
  try {
    const child = spawn("python3", [script], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    mprisProc = child;
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.action === "raise") {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.show();
              mainWindow.focus();
            }
          } else if (msg.action === "quit") {
            isQuitting = true;
            app.quit();
          } else if (typeof msg.action === "string") {
            sendMediaCommand(msg.action, msg);
          }
        } catch {
          // ignore malformed bridge line
        }
      }
    });
    child.on("exit", () => {
      if (mprisProc === child) mprisProc = null;
    });
  } catch {
    mprisProc = null;
  }
}

function stopLinuxMprisBridge() {
  if (!mprisProc) return;
  try {
    mprisProc.kill();
  } catch {
    // ignore
  }
  mprisProc = null;
}

function updateLinuxMprisState(payload) {
  if (!mprisProc || !mprisProc.stdin || mprisProc.stdin.destroyed) return;
  try {
    mprisProc.stdin.write(JSON.stringify(payload) + "\n");
  } catch {
    // ignore broken pipe
  }
}

function rebuildTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    {
      label: mainWindow && mainWindow.isVisible() ? "Hide Gamify" : "Show Gamify",
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) {
          void createWindow();
          return;
        }
        if (mainWindow.isVisible()) {
          mainWindow.hide();
        } else {
          mainWindow.show();
          mainWindow.focus();
        }
        rebuildTrayMenu();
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

function createSystemTray() {
  if (tray) return;
  const iconCandidates = [
    path.join(__dirname, "build/icon.png"),
    path.join(__dirname, "web-dist/icons/icon-192.png"),
    path.resolve(__dirname, "../web/public/icons/icon-192.png"),
  ];
  const iconPath = iconCandidates.find((p) => fs.existsSync(p));
  try {
    const img = iconPath
      ? nativeImage.createFromPath(iconPath).resize({ width: 22, height: 22 })
      : nativeImage.createEmpty();
    tray = new Tray(img);
    tray.setToolTip("Gamify Music");
    tray.on("click", () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        void createWindow();
        return;
      }
      if (mainWindow.isVisible()) {
        mainWindow.focus();
      } else {
        mainWindow.show();
        mainWindow.focus();
      }
      rebuildTrayMenu();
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

ipcMain.handle("desktop_get_prefs", () => desktopPrefs);
ipcMain.handle("desktop_set_close_to_tray", (_event, args) => {
  desktopPrefs = { ...desktopPrefs, closeToTray: Boolean(args?.enabled) };
  saveDesktopPrefs(desktopPrefs);
  rebuildTrayMenu();
  return desktopPrefs;
});

ipcMain.handle("desktop_mpris_state", (_event, args) => {
  if (args && typeof args === "object") {
    updateLinuxMprisState(args);
  }
  return { ok: true };
});

app.setName("Gamify");

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

app.whenReady().then(() => {
  desktopPrefs = loadDesktopPrefs();
  createSystemTray();
  registerGlobalMediaKeys();
  startLinuxMprisBridge();
  void createWindow().then(() => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.on("close", (event) => {
        if (desktopPrefs.closeToTray && !isQuitting && tray) {
          event.preventDefault();
          mainWindow.hide();
          rebuildTrayMenu();
        }
      });
      mainWindow.on("show", rebuildTrayMenu);
      mainWindow.on("hide", rebuildTrayMenu);
    }
  });
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow();
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });
});

app.on("before-quit", () => {
  isQuitting = true;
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
  stopLinuxMprisBridge();
});

app.on("window-all-closed", () => {
  try {
    session.defaultSession.flushStorageData();
  } catch {
    // ignore
  }
  nativeAudio.stop();
  stopCompanionSidecar();
  stopLinuxMprisBridge();
  void discordRpc.clear();
  if (staticServer) {
    staticServer.close();
    staticServer = null;
  }
  if (process.platform !== "darwin") {
    app.quit();
  }
});
