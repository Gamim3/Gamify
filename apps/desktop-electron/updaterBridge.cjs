const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const https = require("https");
const net = require("net");
const os = require("os");
const path = require("path");

const SAFE_FILENAME_RE = /^[a-zA-Z0-9._-]+$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const DOWNLOAD_TIMEOUT_MS = 120_000;

function isPrivateOrLocalHostname(hostname) {
  const host = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local")) {
    return true;
  }
  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const parts = host.split(".").map((n) => Number.parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return false;
    // 10.0.0.0/8, 127.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16, 100.64.0.0/10 (Tailscale/CGNAT)
    if (parts[0] === 10 || parts[0] === 127) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  if (ipVersion === 6) {
    return host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:");
  }
  // Allow single-label LAN hostnames (e.g. "gamify-connect", "nas") without dots
  if (!host.includes(".") && /^[a-z0-9-]+$/.test(host)) {
    return true;
  }
  return false;
}

function validateLocalUpdateUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error("Invalid update download URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported update URL protocol: ${parsed.protocol}`);
  }
  if (!isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error(
      `Refusing update download from non-local host "${parsed.hostname}"; only local Gamify Connect / GCI URLs are permitted`
    );
  }
  return parsed;
}

function sanitizeUpdateFilename(filename) {
  const raw = String(filename || "").trim();
  if (!raw || raw.includes("\0") || raw.includes("/") || raw.includes("\\") || raw.includes("..")) {
    throw new Error("Invalid update filename");
  }
  const base = path.basename(raw);
  if (base !== raw || base === "." || base === ".." || !SAFE_FILENAME_RE.test(base)) {
    throw new Error("Unsafe update filename");
  }
  return base;
}

function timingSafeHexEquals(aHex, bHex) {
  const aBuf = Buffer.from(aHex.toLowerCase(), "hex");
  const bBuf = Buffer.from(bHex.toLowerCase(), "hex");
  if (aBuf.length !== bBuf.length || aBuf.length !== 32) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function downloadStreamWithHash(parsedUrl, targetPath) {
  return new Promise((resolve, reject) => {
    const client = parsedUrl.protocol === "https:" ? https : http;
    const hash = crypto.createHash("sha256");
    let bytesWritten = 0;
    let settled = false;

    const cleanupAndReject = (err) => {
      if (settled) return;
      settled = true;
      fs.promises
        .unlink(targetPath)
        .catch(() => {})
        .finally(() => reject(err));
    };

    const req = client.get(
      parsedUrl,
      {
        timeout: DOWNLOAD_TIMEOUT_MS,
        headers: {
          "User-Agent": "Gamify-LocalUpdater/2.6",
        },
      },
      (res) => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          cleanupAndReject(new Error(`Update download failed with HTTP ${res.statusCode || 0}`));
          return;
        }

        const out = fs.createWriteStream(targetPath, { mode: 0o600 });
        out.on("error", (err) => {
          res.destroy();
          cleanupAndReject(err);
        });
        res.on("data", (chunk) => {
          bytesWritten += chunk.length;
          hash.update(chunk);
        });
        res.on("error", (err) => {
          out.destroy();
          cleanupAndReject(err);
        });
        out.on("finish", () => {
          if (settled) return;
          settled = true;
          resolve({
            sha256: hash.digest("hex"),
            bytesWritten,
          });
        });

        res.pipe(out);
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error("Update download timed out"));
    });
    req.on("error", (err) => {
      cleanupAndReject(err);
    });
  });
}

async function openVerifiedInstaller(targetPath, customOpenPath) {
  if (typeof customOpenPath === "function") {
    const errMsg = await customOpenPath(targetPath);
    if (typeof errMsg === "string" && errMsg.trim().length > 0) {
      throw new Error(`Failed to launch verified installer: ${errMsg}`);
    }
    return;
  }

  let electronShell = null;
  try {
    const electron = require("electron");
    electronShell = electron && electron.shell ? electron.shell : null;
  } catch {
    electronShell = null;
  }

  if (!electronShell || typeof electronShell.openPath !== "function") {
    throw new Error("Electron shell.openPath is unavailable in this runtime");
  }

  const errMsg = await electronShell.openPath(targetPath);
  if (typeof errMsg === "string" && errMsg.trim().length > 0) {
    throw new Error(`Failed to launch verified installer: ${errMsg}`);
  }
}

/**
 * Downloads an update installer strictly from a local Gamify Connect / GCI URL into
 * `<userDataDir>/updates-cache/<safeBasename>`, verifies its SHA-256 digest before
 * executing, deletes the file immediately on mismatch, and opens the verified
 * installer via Electron `shell.openPath`.
 *
 * @param {object} params
 * @param {string} params.url
 * @param {string} params.sha256
 * @param {string} params.filename
 * @param {string} [params.userDataDir]
 * @param {(filePath: string) => Promise<string | void>} [params.openPath]
 */
async function downloadAndVerifyUpdate({ url, sha256, filename, userDataDir, openPath } = {}) {
  const parsedUrl = validateLocalUpdateUrl(url);
  const safeBasename = sanitizeUpdateFilename(filename);

  const expectedSha256 = String(sha256 || "").trim().toLowerCase();
  if (!SHA256_HEX_RE.test(expectedSha256)) {
    throw new Error("Invalid or missing expected SHA-256 digest");
  }

  let resolvedUserDataDir = typeof userDataDir === "string" ? userDataDir.trim() : "";
  if (!resolvedUserDataDir) {
    try {
      const electron = require("electron");
      if (electron && electron.app && typeof electron.app.getPath === "function") {
        resolvedUserDataDir = electron.app.getPath("userData");
      }
    } catch {
      // fallback below
    }
  }
  if (!resolvedUserDataDir) {
    resolvedUserDataDir = os.tmpdir();
  }

  const cacheDir = path.resolve(resolvedUserDataDir, "updates-cache");
  await fs.promises.mkdir(cacheDir, { recursive: true });

  const targetPath = path.resolve(cacheDir, safeBasename);
  if (!targetPath.startsWith(cacheDir + path.sep)) {
    throw new Error("Resolved update path escaped updates-cache directory");
  }

  const { sha256: computedSha256, bytesWritten } = await downloadStreamWithHash(
    parsedUrl,
    targetPath
  );

  if (!timingSafeHexEquals(computedSha256, expectedSha256)) {
    await fs.promises.unlink(targetPath).catch(() => {});
    throw new Error(
      `SHA-256 checksum mismatch for ${safeBasename} (expected ${expectedSha256}, got ${computedSha256}); deleted unverified file`
    );
  }

  await openVerifiedInstaller(targetPath, openPath);

  return {
    ok: true,
    filePath: targetPath,
    sha256: computedSha256,
    bytesWritten,
  };
}

module.exports = {
  downloadAndVerifyUpdate,
  isPrivateOrLocalHostname,
  sanitizeUpdateFilename,
  validateLocalUpdateUrl,
};
