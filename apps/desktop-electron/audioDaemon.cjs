const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

class NativeAudioDaemonClient {
  constructor(onEvent) {
    this.onEvent = typeof onEvent === "function" ? onEvent : () => {};
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutBuf = "";
    this.available = false;
    this.disabled = false;
    this.startedAt = 0;
    this.lastError = null;
  }

  findBinary() {
    const binName =
      process.platform === "win32" ? "emify-audio-daemon.exe" : "emify-audio-daemon";
    let isPackaged = false;
    try {
      const electron = require("electron");
      isPackaged = Boolean(electron?.app?.isPackaged);
    } catch {
      isPackaged = false;
    }
    const bundled = path.join(process.resourcesPath || "", "bin", binName);
    if (isPackaged) {
      return bundled && fs.existsSync(bundled) ? bundled : null;
    }
    const candidates = [
      bundled,
      path.join(__dirname, "bin", binName),
      path.join(__dirname, "..", "..", "target", "release", binName),
      path.join(__dirname, "..", "..", "target", "debug", binName),
    ];
    for (const p of candidates) {
      if (p && fs.existsSync(p)) return p;
    }
    return null;
  }

  ensureStarted() {
    if (this.disabled) {
      return false;
    }
    if (this.proc && !this.proc.killed && this.proc.stdin && !this.proc.stdin.destroyed && this.proc.stdin.writable) {
      return true;
    }
    const bin = this.findBinary();
    if (!bin) {
      this.available = false;
      this.lastError = "emify-audio-daemon binary not found";
      return false;
    }

    try {
      const child = spawn(bin, [], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.proc = child;
      this.startedAt = Date.now();
      this.available = true;
      this.lastError = null;
      this.stdoutBuf = "";
      let stderrSnippet = "";

      if (child.stderr) {
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk) => {
          if (stderrSnippet.length < 512) stderrSnippet += chunk;
        });
        child.stderr.on("error", () => {});
      }

      if (child.stdin) {
        child.stdin.on("error", (err) => {
          this.lastError = err.message || "emify-audio-daemon stdin error";
          this.available = false;
          this.rejectAllPending(err);
          if (this.proc === child) this.proc = null;
        });
      }

      child.stdout.setEncoding("utf8");
      child.stdout.on("error", () => {});
      child.stdout.on("data", (chunk) => {
        this.stdoutBuf += chunk;
        let idx;
        while ((idx = this.stdoutBuf.indexOf("\n")) !== -1) {
          const line = this.stdoutBuf.slice(0, idx).trim();
          this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (typeof msg.id === "number" && this.pending.has(msg.id)) {
              const { resolve, reject, timer } = this.pending.get(msg.id);
              this.pending.delete(msg.id);
              clearTimeout(timer);
              if (msg.ok) {
                resolve(msg.result);
              } else {
                reject(new Error(msg.error || "emify-audio-daemon RPC error"));
              }
            } else if (typeof msg.event === "string") {
              this.onEvent(msg);
            }
          } catch {
            // ignore malformed daemon line
          }
        }
      });

      child.on("error", (err) => {
        this.lastError = err.message;
        this.available = false;
        this.rejectAllPending(err);
        if (this.proc === child) this.proc = null;
      });

      child.on("exit", (code) => {
        const ranMs = Date.now() - this.startedAt;
        this.available = false;
        const reason = stderrSnippet.trim()
          ? `emify-audio-daemon exited (${code}): ${stderrSnippet.trim().slice(0, 200)}`
          : `emify-audio-daemon exited (${code})`;
        this.lastError = reason;
        if (ranMs < 1500 && code !== 0) {
          // Rapid startup failure (e.g., missing shared library / glibc mismatch in sandbox) — fall back cleanly to Web Audio
          this.disabled = true;
        }
        this.rejectAllPending(new Error(reason));
        if (this.proc === child) this.proc = null;
      });

      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.available = false;
      return false;
    }
  }

  rejectAllPending(err) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  call(method, params = {}) {
    if (!this.ensureStarted() || !this.proc || !this.proc.stdin) {
      if (method === "get_state") {
        return Promise.resolve({ available: false, error: this.lastError });
      }
      if (method === "list_output_devices") {
        return Promise.resolve([]);
      }
      return Promise.reject(new Error(this.lastError || "Native audio daemon unavailable"));
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Native audio RPC timeout: ${method}`));
        }
      }, 15_000);

      this.pending.set(id, { resolve, reject, timer });
      try {
        if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed || !this.proc.stdin.writable) {
          throw new Error(this.lastError || "emify-audio-daemon stdin closed");
        }
        const line = JSON.stringify({ id, method, params }) + "\n";
        this.proc.stdin.write(line, (err) => {
          if (err && this.pending.has(id)) {
            clearTimeout(timer);
            this.pending.delete(id);
            reject(err);
          }
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  stop() {
    this.rejectAllPending(new Error("Native audio daemon stopped"));
    if (this.proc) {
      try {
        this.proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.proc = null;
    }
    this.available = false;
  }
}

module.exports = { NativeAudioDaemonClient };
