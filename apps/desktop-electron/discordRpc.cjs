const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");

const OP_HANDSHAKE = 0;
const OP_FRAME = 1;
const OP_CLOSE = 2;
const OP_PING = 3;
const OP_PONG = 4;

class DiscordRpcClient {
  constructor() {
    this.socket = null;
    this.clientId = null;
    this.nonce = 0;
    this.lastError = null;
    this.connected = false;
  }

  _findSocketPaths() {
    if (process.platform === "win32") {
      return Array.from({ length: 10 }, (_, i) => `\\\\.\\pipe\\discord-ipc-${i}`);
    }
    const dirs = [];
    for (const key of ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"]) {
      const v = process.env[key];
      if (v && v.trim()) dirs.push(v.trim().replace(/\/+$/, ""));
    }
    dirs.push("/tmp");
    const subpaths = ["", "/app/com.discordapp.Discord", "/snap.discord", "/snap.discord-canary"];
    const out = [];
    for (const dir of dirs) {
      for (const sub of subpaths) {
        for (let i = 0; i < 10; i++) {
          const p = `${dir}${sub}/discord-ipc-${i}`;
          if (fs.existsSync(p)) out.push(p);
        }
      }
    }
    return out;
  }

  _sendFrame(opcode, payload) {
    if (!this.socket || this.socket.destroyed) {
      throw new Error("Discord IPC socket not connected");
    }
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const header = Buffer.alloc(8);
    header.writeUInt32LE(opcode, 0);
    header.writeUInt32LE(body.length, 4);
    this.socket.write(Buffer.concat([header, body]));
  }

  _disconnect() {
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        // ignore
      }
    }
    this.socket = null;
    this.connected = false;
  }

  async _ensureConnected(clientId) {
    if (this.socket && !this.socket.destroyed && this.connected && this.clientId === clientId) {
      return;
    }
    this._disconnect();
    const candidates = this._findSocketPaths();
    if (candidates.length === 0) {
      this.lastError = "Discord desktop client is not running";
      throw new Error(this.lastError);
    }

    for (const sockPath of candidates) {
      try {
        await new Promise((resolve, reject) => {
          const sock = net.createConnection(sockPath);
          let settled = false;
          let rxBuf = Buffer.alloc(0);
          const finish = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) {
              try {
                sock.destroy();
              } catch {
                // ignore
              }
              reject(err);
            } else {
              resolve();
            }
          };

          const timer = setTimeout(() => {
            finish(new Error("Discord IPC handshake timeout"));
          }, 1500);

          sock.on("data", (chunk) => {
            rxBuf = Buffer.concat([rxBuf, chunk]);
            while (rxBuf.length >= 8) {
              const op = rxBuf.readUInt32LE(0);
              const len = rxBuf.readUInt32LE(4);
              if (rxBuf.length < 8 + len) break;
              const bodyRaw = rxBuf.subarray(8, 8 + len).toString("utf8");
              rxBuf = rxBuf.subarray(8 + len);

              if (op === OP_PING) {
                try {
                  this._sendFrame(OP_PONG, JSON.parse(bodyRaw || "{}"));
                } catch {
                  // ignore
                }
              } else if (op === OP_CLOSE) {
                this.connected = false;
                finish(new Error(bodyRaw || "Discord closed IPC connection"));
              } else if (op === OP_FRAME && !settled) {
                // Wait for Discord READY handshake acknowledgement before SET_ACTIVITY
                this.connected = true;
                this.lastError = null;
                finish(null);
              }
            }
          });

          sock.once("connect", () => {
            this.socket = sock;
            this.clientId = clientId;
            sock.on("error", () => {
              this.connected = false;
            });
            sock.on("close", () => {
              this.connected = false;
              this.socket = null;
            });
            try {
              this._sendFrame(OP_HANDSHAKE, { v: 1, client_id: clientId });
            } catch (err) {
              finish(err);
            }
          });

          sock.once("error", (err) => {
            finish(err);
          });
        });
        return;
      } catch {
        // try next socket
      }
    }
    this.lastError = "Discord desktop client is not running";
    throw new Error(this.lastError);
  }

  async update(payload) {
    const clientId = String(payload?.clientId || "").trim();
    if (!clientId) {
      return this.status();
    }
    try {
      await this._ensureConnected(clientId);
      const nowSec = Math.floor(Date.now() / 1000);
      const pos = Number.isFinite(payload.positionSec) ? Math.max(0, Math.floor(payload.positionSec)) : 0;
      const dur = Number.isFinite(payload.durationSec) ? Math.max(0, Math.floor(payload.durationSec)) : 0;

      const activity = {
        type: 2, // Listening
        details: String(payload.title || "Gamify").slice(0, 128),
        state: String(payload.artist || "Unknown Artist").slice(0, 128),
        assets: {
          large_image: payload.coverUrl || "gamify",
          large_text: String(payload.album || payload.title || "Gamify").slice(0, 128),
        },
      };

      if (payload.isPlaying && dur > 0) {
        const start = nowSec - pos;
        activity.timestamps = { start, end: start + dur };
      }

      this.nonce += 1;
      this._sendFrame(OP_FRAME, {
        cmd: "SET_ACTIVITY",
        args: { pid: process.pid, activity },
        nonce: `gamify-${this.nonce}`,
      });
      this.lastError = null;
    } catch (err) {
      this._disconnect();
      this.lastError = err instanceof Error ? err.message : String(err);
    }
    return this.status();
  }

  async clear() {
    if (this.socket && !this.socket.destroyed && this.connected) {
      try {
        this.nonce += 1;
        this._sendFrame(OP_FRAME, {
          cmd: "SET_ACTIVITY",
          args: { pid: process.pid, activity: null },
          nonce: `gamify-clear-${this.nonce}`,
        });
      } catch {
        this._disconnect();
      }
    }
    return this.status();
  }

  status() {
    return {
      supported: true,
      connected: this.connected,
      clientId: this.clientId,
      error: this.lastError,
    };
  }
}

module.exports = { DiscordRpcClient };
