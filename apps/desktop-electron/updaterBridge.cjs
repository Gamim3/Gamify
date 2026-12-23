const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const https = require("https");
const net = require("net");
const os = require("os");
const path = require("path");

const SAFE_FILENAME_RE = /^[a-zA-Z0-9._-]+$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const ED25519_SIG_HEX_RE = /^[a-f0-9]{128}$/i;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_UPDATE_BYTES = 512 * 1024 * 1024; // 512 MiB cap

// Optional embedded Ed25519 SPKI PEM public key for detached release signature verification.
// Populated at release build time or overridden via process.env.EMIFY_UPDATE_SIGNING_PUBKEY_PEM.
const EMBEDDED_UPDATE_PUBKEY_PEM = "";

function resolveUpdateSigningPubKey(overridePem) {
  if (typeof overridePem === "string" && overridePem.trim().length > 0) {
    return overridePem.trim();
  }
  const envPem = process.env.EMIFY_UPDATE_SIGNING_PUBKEY_PEM;
  if (typeof envPem === "string" && envPem.trim().length > 0) {
    return envPem.trim();
  }
  return EMBEDDED_UPDATE_PUBKEY_PEM.trim();
}

function decodeEd25519Signature(signature) {
  if (Buffer.isBuffer(signature)) {
    return signature.length === 64 ? signature : null;
  }
  if (typeof signature !== "string") return null;
  const trimmed = signature.trim();
  if (!trimmed) return null;
  if (ED25519_SIG_HEX_RE.test(trimmed)) {
    const buf = Buffer.from(trimmed, "hex");
    return buf.length === 64 ? buf : null;
  }
  // Base64-encoded 64-byte detached signature
  const b64 = trimmed.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const buf = Buffer.from(b64, "base64");
  return buf.length === 64 ? buf : null;
}

function verifyEd25519Signature({ payload, signature, publicKeyPem }) {
  const pem = resolveUpdateSigningPubKey(publicKeyPem);
  if (!pem) {
    return { verified: false, error: "No Ed25519 public key configured" };
  }
  const sigBuf = decodeEd25519Signature(signature);
  if (!sigBuf) {
    return { verified: false, error: "Missing or malformed Ed25519 signature (expected 64-byte hex or base64)" };
  }
  let pubKeyObj;
  try {
    pubKeyObj = crypto.createPublicKey(pem);
  } catch (err) {
    return {
      verified: false,
      error: `Invalid Ed25519 public key PEM: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (pubKeyObj.asymmetricKeyType !== "ed25519") {
    return {
      verified: false,
      error: `Unsupported update signing key type "${pubKeyObj.asymmetricKeyType || "unknown"}"; expected ed25519`,
    };
  }
  const dataBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ""), "utf8");
  try {
    const ok = crypto.verify(null, dataBuf, pubKeyObj, sigBuf);
    return ok
      ? { verified: true }
      : { verified: false, error: "Ed25519 signature verification failed" };
  } catch (err) {
    return {
      verified: false,
      error: `Ed25519 verification error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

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

function isLoopbackHost(hostname) {
  const host = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.startsWith("127.");
}

function validateLocalUpdateUrl(rawUrl, { blockedPorts = [] } = {}) {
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
  if (isLoopbackHost(parsed.hostname)) {
    const portNum = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === "https:"
        ? 443
        : 80;
    if (Array.isArray(blockedPorts) && blockedPorts.includes(portNum)) {
      throw new Error("Refusing update download from the application's own local HTTP server");
    }
    if (parsed.pathname.startsWith("/__offline/") || parsed.pathname.startsWith("/__local-")) {
      throw new Error("Refusing update download from internal local cache/media route");
    }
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
          if (bytesWritten > MAX_UPDATE_BYTES) {
            res.destroy();
            out.destroy();
            cleanupAndReject(new Error("Update file exceeds maximum allowed size (512 MiB)"));
            return;
          }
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
async function downloadAndVerifyUpdate({
  url,
  sha256,
  filename,
  signature,
  signaturePayload,
  publicKeyPem,
  userDataDir,
  openPath,
  blockedPorts,
  confirmLaunch,
} = {}) {
  const parsedUrl = validateLocalUpdateUrl(url, { blockedPorts });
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

  const effectivePubKeyPem = resolveUpdateSigningPubKey(publicKeyPem);
  let signatureVerified = false;
  if (effectivePubKeyPem) {
    let signedPayload;
    if (signaturePayload !== undefined && signaturePayload !== null) {
      const payloadStr = Buffer.isBuffer(signaturePayload)
        ? signaturePayload.toString("utf8")
        : String(signaturePayload);
      // Ensure the signed manifest/payload actually binds the verified SHA-256 digest of this file
      if (!payloadStr.toLowerCase().includes(computedSha256.toLowerCase())) {
        await fs.promises.unlink(targetPath).catch(() => {});
        throw new Error(
          `Signed update manifest payload does not contain verified SHA-256 for ${safeBasename}; deleted unverified file`
        );
      }
      signedPayload = Buffer.isBuffer(signaturePayload) ? signaturePayload : Buffer.from(payloadStr, "utf8");
    } else {
      signedPayload = Buffer.from(computedSha256.toLowerCase(), "utf8");
    }

    const sigCheck = verifyEd25519Signature({
      payload: signedPayload,
      signature,
      publicKeyPem: effectivePubKeyPem,
    });
    if (!sigCheck.verified) {
      await fs.promises.unlink(targetPath).catch(() => {});
      throw new Error(
        `Update signature verification failed for ${safeBasename}: ${sigCheck.error}; deleted unverified file`
      );
    }
    signatureVerified = true;
  }

  if (typeof confirmLaunch === "function") {
    const confirmed = await confirmLaunch({
      filename: safeBasename,
      host: parsedUrl.host,
      origin: parsedUrl.origin,
      sha256: computedSha256,
      bytesWritten,
      filePath: targetPath,
    });
    if (!confirmed) {
      await fs.promises.unlink(targetPath).catch(() => {});
      return {
        ok: false,
        canceled: true,
        error: "Update installation was canceled by the user",
      };
    }
  }

  await openVerifiedInstaller(targetPath, openPath);

  return {
    ok: true,
    filePath: targetPath,
    sha256: computedSha256,
    bytesWritten,
    signatureVerified,
  };
}

module.exports = {
  EMBEDDED_UPDATE_PUBKEY_PEM,
  downloadAndVerifyUpdate,
  isPrivateOrLocalHostname,
  resolveUpdateSigningPubKey,
  sanitizeUpdateFilename,
  validateLocalUpdateUrl,
  verifyEd25519Signature,
};
