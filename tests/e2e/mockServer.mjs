import http from "node:http";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WS_MAX_MESSAGE_BYTES = 64 * 1024;
const AUDIO_EXTENSIONS = new Set([".flac", ".opus", ".mp3", ".m4a", ".ogg", ".wav", ".aac"]);

function md5Hex(input) {
  return crypto.createHash("md5").update(input, "utf8").digest("hex");
}

function sha1Base64(input) {
  return crypto.createHash("sha1").update(input, "utf8").digest("base64");
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

// CRC32 for valid minimal PNG generation
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createSolidPng(r, g, b) {
  const width = 4;
  const height = 4;
  const rawRows = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 3);
    rawRows[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 3;
      rawRows[px] = r;
      rawRows[px + 1] = g;
      rawRows[px + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(rawRows);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function createCoverSvg(id) {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  const hues = [258, 224, 198, 278, 240, 210];
  const h1 = hues[hash % hues.length];
  const h2 = (h1 + 36) % 360;
  const label = id.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 8).toUpperCase() || "EMIFY";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="hsl(${h1},72%,45%)"/><stop offset="100%" stop-color="hsl(${h2},68%,18%)"/></linearGradient></defs><rect width="300" height="300" rx="24" fill="url(#g)"/><circle cx="150" cy="135" r="54" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="6"/><text x="150" y="245" text-anchor="middle" fill="rgba(255,255,255,0.85)" font-family="sans-serif" font-size="22" font-weight="700">${label}</text></svg>`;
}

const wavCache = new Map();
function getWavBuffer(id, durationSec = 4) {
  const key = `${id}:${durationSec}`;
  if (wavCache.has(key)) return wavCache.get(key);
  const sampleRate = 44100;
  const numChannels = 1;
  const bitsPerSample = 16;
  const numSamples = Math.max(4410, Math.round(sampleRate * durationSec));
  const dataSize = numSamples * numChannels * (bitsPerSample / 8);
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buffer.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataSize, 40);

  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  const freq = 220 + (hash % 12) * 28;
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const envelope = Math.min(1, t * 20) * Math.min(1, (durationSec - t) * 20);
    const sample = Math.sin(2 * Math.PI * freq * t) * 0.2 * envelope;
    buffer.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
  }
  if (wavCache.size > 64) wavCache.clear();
  wavCache.set(key, buffer);
  return buffer;
}

function buildSeedCatalog(stressTracks = 0) {
  const genres = ["Synthwave", "Electronic", "Ambient", "Indie Rock", "Dream Pop", "Lo-Fi"];
  const codecs = [
    { suffix: "flac", bitDepth: 24, samplingRate: 96000, bitRate: 2800 },
    { suffix: "flac", bitDepth: 16, samplingRate: 44100, bitRate: 980 },
    { suffix: "opus", bitDepth: undefined, samplingRate: 48000, bitRate: 320 },
    { suffix: "mp3", bitDepth: undefined, samplingRate: 44100, bitRate: 320 },
    { suffix: "m4a", bitDepth: undefined, samplingRate: 44100, bitRate: 256 },
  ];

  const baseArtists = [
    { id: "art-01", name: "Aurora Pulse" },
    { id: "art-02", name: "Midnight Circuit" },
    { id: "art-03", name: "Velvet Horizon" },
    { id: "art-04", name: "Kairo Static" },
  ];

  const baseAlbums = [
    { id: "alb-01", name: "Neon Skyline", artistId: "art-01", artist: "Aurora Pulse", year: 2025, genre: "Synthwave" },
    { id: "alb-02", name: "Midnight Drive", artistId: "art-02", artist: "Midnight Circuit", year: 2024, genre: "Electronic" },
    { id: "alb-03", name: "Glass Cathedral", artistId: "art-03", artist: "Velvet Horizon", year: 2023, genre: "Dream Pop" },
    { id: "alb-04", name: "Subzero Echo", artistId: "art-04", artist: "Kairo Static", year: 2022, genre: "Ambient" },
    { id: "alb-05", name: "Aurora Nocturne", artistId: "art-01", artist: "Aurora Pulse", year: 2026, genre: "Electronic" },
    { id: "alb-06", name: "Analog Memories", artistId: "art-02", artist: "Midnight Circuit", year: 2019, genre: "Indie Rock" },
  ];

  const baseTrackTitles = [
    "Neon Overdrive",
    "Midnight Aurora",
    "Violet Rain",
    "Starlight Telemetry",
    "Subwoofer Drift",
    "Glass Horizon",
    "Velvet Frequencies",
    "Echoes in Orbit",
    "Cobalt Mirage",
    "Nightfall Signal",
    "Solaris Static",
    "Chrome Reverie",
    "Parallel Pulse",
    "Dreamstate Relay",
    "Afterhours Vector",
    "Deepwater Glow",
    "Prism Phase",
    "Dawnbreaker Finale",
  ];

  if (stressTracks >= 1000) {
    const artists = [];
    for (let a = 1; a <= 25; a++) {
      const id = `art-${String(a).padStart(2, "0")}`;
      const baseName = baseArtists[(a - 1) % baseArtists.length].name;
      artists.push({
        id,
        name: a <= 4 ? baseName : `${baseName} Vol ${a}`,
        coverArt: `cov-${id}`,
      });
    }
    const albums = [];
    for (let al = 1; al <= 100; al++) {
      const id = `alb-${String(al).padStart(3, "0")}`;
      const art = artists[(al - 1) % artists.length];
      albums.push({
        id,
        name: al <= 6 ? baseAlbums[al - 1].name : `Stress Album ${al} (${art.name.split(" ")[0]})`,
        artist: art.name,
        artistId: art.id,
        year: 2016 + (al % 11),
        genre: genres[al % genres.length],
        coverArt: `cov-${id}`,
        songCount: 0,
      });
    }
    const tracks = [];
    for (let i = 1; i <= stressTracks; i++) {
      const id = `trk-${String(i).padStart(4, "0")}`;
      const alb = albums[(i - 1) % albums.length];
      alb.songCount += 1;
      const codec = codecs[i % codecs.length];
      const bpm = 86 + ((i * 7) % 56);
      tracks.push({
        id,
        title: i <= baseTrackTitles.length ? baseTrackTitles[i - 1] : `Track ${String(i).padStart(4, "0")} ${alb.genre}`,
        artist: alb.artist,
        artistId: alb.artistId,
        album: alb.name,
        albumId: alb.id,
        albumArtist: alb.artist,
        duration: 180 + (i % 140),
        track: ((i - 1) % 12) + 1,
        discNumber: 1,
        year: alb.year,
        genre: alb.genre,
        bitRate: codec.bitRate,
        bitDepth: codec.bitDepth,
        samplingRate: codec.samplingRate,
        channelCount: 2,
        size: 12_000_000 + (i % 40) * 500_000,
        path: `/music/${alb.artist}/${alb.year} - ${alb.name}/${id}.${codec.suffix}`,
        created: new Date(Date.UTC(2025, i % 12, 1 + (i % 28))).toISOString(),
        playCount: (i * 3) % 48,
        userRating: i % 6,
        suffix: codec.suffix,
        coverArt: alb.coverArt,
        starred: i % 5 === 0 ? "2026-01-15T10:00:00Z" : undefined,
        bpm,
        replayGain: {
          trackGain: Number((-7.5 + (i % 6) * 0.6).toFixed(1)),
          albumGain: -6.1,
          trackPeak: 0.95,
          albumPeak: 0.98,
        },
      });
    }
    const playlists = [
      { id: "pl-01", name: "Night Drive", songIds: tracks.slice(0, 8).map((t) => t.id), coverArt: "cov-alb-001" },
      { id: "pl-02", name: "Lossless Reference", songIds: tracks.filter((t) => t.suffix === "flac").slice(0, 10).map((t) => t.id), coverArt: "cov-alb-002" },
      { id: "pl-03", name: "Karaoke Favorites", songIds: tracks.slice(2, 7).map((t) => t.id), coverArt: "cov-alb-003" },
    ];
    return { artists, albums, tracks, playlists };
  }

  const artists = baseArtists.map((a) => ({ ...a, coverArt: `cov-${a.id}` }));
  const albums = baseAlbums.map((al) => ({ ...al, coverArt: `cov-${al.id}`, songCount: 3 }));
  const tracks = baseTrackTitles.map((title, idx) => {
    const i = idx + 1;
    const alb = albums[idx % albums.length];
    const codec = codecs[idx % codecs.length];
    const id = `trk-${String(i).padStart(4, "0")}`;
    const bpm = 88 + ((idx * 11) % 52);
    return {
      id,
      title,
      artist: alb.artist,
      artistId: alb.artistId,
      album: alb.name,
      albumId: alb.id,
      albumArtist: alb.artist,
      duration: 4 + (idx % 3) * 0, // realistic metadata duration in Subsonic song object, WAV stream is 4s
      track: Math.floor(idx / albums.length) + 1,
      discNumber: 1,
      year: alb.year,
      genre: alb.genre,
      bitRate: codec.bitRate,
      bitDepth: codec.bitDepth,
      samplingRate: codec.samplingRate,
      channelCount: 2,
      size: 8_400_000 + idx * 420_000,
      path: `/music/${alb.artist}/${alb.year} - ${alb.name}/${id}.${codec.suffix}`,
      created: new Date(Date.UTC(2025, idx % 12, 1 + idx)).toISOString(),
      playCount: (idx * 5) % 43,
      userRating: idx % 6,
      suffix: codec.suffix,
      coverArt: alb.coverArt,
      starred: idx % 3 === 0 ? "2026-01-15T10:00:00Z" : undefined,
      bpm: idx === 17 ? undefined : bpm, // 18th track intentionally omits bpm for T2-F11-02 / T2-F1-05
      replayGain:
        idx === 16
          ? undefined
          : {
              trackGain: -6.4,
              albumGain: -5.9,
              trackPeak: 0.94,
              albumPeak: 0.98,
            },
    };
  });
  // Set human-readable durations (180..260s) on tracks 1..16 while keeping stream fast
  for (let i = 0; i < tracks.length; i++) {
    tracks[i].duration = i === 15 ? 20 : 185 + i * 7;
  }

  const playlists = [
    { id: "pl-01", name: "Night Drive", songIds: ["trk-0001", "trk-0002", "trk-0003", "trk-0004"], coverArt: "cov-alb-01" },
    { id: "pl-02", name: "Lossless Club", songIds: ["trk-0001", "trk-0006", "trk-0011"], coverArt: "cov-alb-02" },
    { id: "pl-03", name: "Karaoke Set", songIds: ["trk-0001", "trk-0002", "trk-0007"], coverArt: "cov-alb-03" },
  ];

  return { artists, albums, tracks, playlists };
}

function buildLyricsForTrack(track) {
  if (track.id === "trk-0018") return []; // intentionally no synced lyrics
  return [
    { start: 0, value: `Intro pulse for ${track.title}` },
    { start: 1200, value: `${track.artist} in the neon glow` },
    { start: 2400, value: `Catch the chorus of ${track.album}` },
    { start: 3500, value: `Outro fading into starlight` },
  ];
}

// RFC 6455 Frame encoder/decoder
function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function sendWsText(socket, objOrText) {
  if (socket.destroyed || !socket.writable) return;
  const text = typeof objOrText === "string" ? objOrText : JSON.stringify(objOrText);
  socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf8")));
}

function sendWsClose(socket, code = 1000, reason = "") {
  if (socket.destroyed || !socket.writable) return;
  const reasonBuf = Buffer.from(reason, "utf8");
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  socket.write(encodeWsFrame(0x8, payload));
  socket.end();
}

function tryReadWsFrame(buffer) {
  if (buffer.length < 2) return null;
  const b0 = buffer[0];
  const b1 = buffer[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let offset = 2;

  if (len === 126) {
    if (buffer.length < offset + 2) return null;
    len = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (len === 127) {
    if (buffer.length < offset + 8) return null;
    const bigLen = buffer.readBigUInt64BE(offset);
    if (bigLen > BigInt(10 * 1024 * 1024)) {
      return { oversized: true };
    }
    len = Number(bigLen);
    offset += 8;
  }

  if (len > WS_MAX_MESSAGE_BYTES) {
    return { oversized: true };
  }

  const maskLen = masked ? 4 : 0;
  if (buffer.length < offset + maskLen + len) return null;

  let payload = buffer.subarray(offset + maskLen, offset + maskLen + len);
  if (masked) {
    const maskKey = buffer.subarray(offset, offset + 4);
    const unmasked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) {
      unmasked[i] = payload[i] ^ maskKey[i & 3];
    }
    payload = unmasked;
  }

  return {
    fin,
    opcode,
    payload,
    bytesConsumed: offset + maskLen + len,
  };
}

function setCorsHeaders(res, noCors = false) {
  if (noCors) return;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length");
}

function sendJson(res, status, data, noCors = false) {
  setCorsHeaders(res, noCors);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(data));
}

function sendSubsonicOk(res, extra = {}, noCors = false) {
  sendJson(
    res,
    200,
    {
      "subsonic-response": {
        status: "ok",
        version: "1.16.1",
        type: "navidrome",
        serverVersion: "0.54.0-mock",
        openSubsonic: true,
        ...extra,
      },
    },
    noCors
  );
}

function sendSubsonicError(res, code, message, noCors = false) {
  sendJson(
    res,
    200,
    {
      "subsonic-response": {
        status: "failed",
        version: "1.16.1",
        error: { code, message },
      },
    },
    noCors
  );
}

function readBodyBuffer(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseMultipartFilename(contentType, bodyBuf) {
  const match = /boundary=([^;\s]+)/i.exec(contentType || "");
  if (!match) return null;
  const rawStr = bodyBuf.toString("latin1");
  const cdMatch = /Content-Disposition:[^\r\n]*filename="([^"]*)"/i.exec(rawStr);
  if (cdMatch) return cdMatch[1];
  const cdMatchUnquoted = /Content-Disposition:[^\r\n]*filename=([^;\r\n]+)/i.exec(rawStr);
  return cdMatchUnquoted ? cdMatchUnquoted[1].trim() : null;
}

function isUnsafeUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "169.254.169.254" ||
      host === "metadata.google.internal" ||
      host.startsWith("169.254.")
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

function serveRangeBuffer(req, res, buffer, contentType, noCors = false) {
  setCorsHeaders(res, noCors);
  res.setHeader("Content-Type", contentType);
  res.setHeader("Accept-Ranges", "bytes");
  const total = buffer.length;
  const rangeHeader = req.headers.range;

  if (!rangeHeader) {
    res.statusCode = 200;
    res.setHeader("Content-Length", total);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(buffer);
    return;
  }

  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
  if (!m) {
    res.statusCode = 416;
    res.setHeader("Content-Range", `bytes */${total}`);
    res.end();
    return;
  }

  let start = m[1] === "" ? 0 : Number.parseInt(m[1], 10);
  let end = m[2] === "" ? total - 1 : Number.parseInt(m[2], 10);
  if (m[1] === "" && m[2] !== "") {
    const suffixLen = Number.parseInt(m[2], 10);
    start = Math.max(0, total - suffixLen);
    end = total - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= total || end < start) {
    res.statusCode = 416;
    res.setHeader("Content-Range", `bytes */${total}`);
    res.end();
    return;
  }

  end = Math.min(end, total - 1);
  const slice = buffer.subarray(start, end + 1);
  res.statusCode = 206;
  res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
  res.setHeader("Content-Length", slice.length);
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  res.end(slice);
}

export async function startMockServer(options = {}) {
  const host = options.host ?? "127.0.0.1";
  const requestedNavPort = options.navidromePort ?? 0;
  const requestedCompPort = options.companionPort ?? 0;
  const splitPorts = options.splitPorts ?? true;
  const audioDurationSec = options.audioDurationSec ?? 4;
  const ingestStepMs = options.ingestStepMs ?? 40;
  const initialUsers = options.users ?? {
    admin: "emify-pass",
    alice: "secret",
    demo: "demo",
  };
  const allowedUploadUsers = options.allowedUploadUsers ?? null;

  const state = {
    stressTracks: options.stressTracks ?? 0,
    users: { ...initialUsers },
    artists: [],
    albums: [],
    tracks: [],
    playlists: [],
    scrobbles: [],
    requests: [],
    ingestJobs: [],
    subscriptions: [],
    castTargets: [],
    castDiagnostics: {
      multicastAvailable: false,
      dockerBridgeSuspected: true,
      mdnsEnabled: true,
      ssdpEnabled: true,
      lastScanAt: undefined,
      message: "Multicast discovery restricted in loopback/bridge mode; use manual IP fallback.",
    },
    castMediaTokens: new Map(),
    jamRooms: new Map(),
    wsClients: new Set(),
    httpSockets: new Set(),
    userDevices: new Map(), // user -> Map<deviceId, ConnectDevice>
    userPlayback: new Map(), // user -> PlaybackSnapshot
    faultRules: [],
    wsIpConnections: new Map(),
    timers: new Set(),
  };

  function resetCatalog(stressTracks = state.stressTracks) {
    state.stressTracks = stressTracks;
    const seed = buildSeedCatalog(stressTracks);
    state.artists = seed.artists;
    state.albums = seed.albums;
    state.tracks = seed.tracks;
    state.playlists = seed.playlists;
  }

  function resetAll() {
    for (const timer of state.timers) clearTimeout(timer);
    state.timers.clear();
    state.users = { ...initialUsers };
    resetCatalog(options.stressTracks ?? 0);
    state.scrobbles = [];
    state.requests = [];
    state.ingestJobs = [];
    state.subscriptions = [];
    state.castTargets = [];
    state.castMediaTokens.clear();
    state.jamRooms.clear();
    state.userDevices.clear();
    state.userPlayback.clear();
    state.faultRules = [];
    state.wsIpConnections.clear();
    state.castDiagnostics = {
      multicastAvailable: false,
      dockerBridgeSuspected: true,
      mdnsEnabled: true,
      ssdpEnabled: true,
      lastScanAt: undefined,
      message: "Multicast discovery restricted in loopback/bridge mode; use manual IP fallback.",
    };
  }

  resetAll();

  let navidromeUrl = "";
  let companionUrl = "";

  function findFault(urlPath, urlObj, req) {
    const qFault = urlObj.searchParams.get("fault");
    const hFault = req.headers["x-mock-fault"];
    const direct = qFault || (typeof hFault === "string" ? hFault : null);
    if (direct) return direct;

    for (let i = 0; i < state.faultRules.length; i++) {
      const rule = state.faultRules[i];
      const matched =
        typeof rule.match === "string"
          ? urlPath.includes(rule.match) || urlObj.pathname.includes(rule.match)
          : rule.match.test(urlPath);
      if (matched) {
        if (Number.isFinite(rule.remainingUses)) {
          rule.remainingUses -= 1;
          if (rule.remainingUses <= 0) {
            state.faultRules.splice(i, 1);
          }
        }
        return rule.fault;
      }
    }
    return null;
  }

  async function applyFault(fault, req, res) {
    if (!fault) return false;
    const spec = typeof fault === "string" ? parseFaultString(fault) : fault;
    if (spec.delayMs && spec.delayMs > 0) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, spec.delayMs);
        state.timers.add(t);
      });
    }
    if (spec.drop) {
      req.socket.destroy();
      return true;
    }
    if (spec.malformed) {
      setCorsHeaders(res);
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end('{"subsonic-response":{"status":');
      return true;
    }
    if (spec.subsonicError) {
      sendSubsonicError(res, spec.subsonicError.code ?? 40, spec.subsonicError.message ?? "Fault injected error");
      return true;
    }
    if (spec.status) {
      setCorsHeaders(res);
      res.statusCode = spec.status;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(spec.body ?? `Fault injected HTTP ${spec.status}`);
      return true;
    }
    return false;
  }

  function parseFaultString(str) {
    if (str === "malformed") return { malformed: true };
    if (str === "drop") return { drop: true };
    if (str === "auth_error" || str === "subsonic_error") {
      return { subsonicError: { code: 40, message: "Wrong username or password" } };
    }
    if (str.startsWith("delay_ms=")) {
      return { delayMs: Number.parseInt(str.slice("delay_ms=".length), 10) || 12000 };
    }
    const code = Number.parseInt(str, 10);
    if (Number.isFinite(code) && code >= 400 && code < 600) {
      return { status: code };
    }
    return {};
  }

  function verifySubsonicAuth(params) {
    const u = params.get("u") || "";
    const password = state.users[u];
    if (!password) return null;
    const t = params.get("t") || "";
    const s = params.get("s") || "";
    if (t && s && t.toLowerCase() === md5Hex(`${password}${s}`).toLowerCase()) {
      return u;
    }
    const p = params.get("p") || "";
    if (p) {
      const decoded = p.startsWith("enc:")
        ? Buffer.from(p.slice(4), "hex").toString("utf8")
        : p;
      if (decoded === password) return u;
    }
    return null;
  }

  function verifyCompanionUserAuth(req) {
    const hUser = req.headers["x-emify-user"];
    const hPass = req.headers["x-emify-pass"];
    if (typeof hUser === "string" && typeof hPass === "string") {
      if (state.users[hUser] && state.users[hUser] === hPass) {
        return hUser;
      }
      return null;
    }
    const auth = req.headers.authorization;
    if (typeof auth === "string" && auth.startsWith("Basic ")) {
      try {
        const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
        const idx = decoded.indexOf(":");
        if (idx > 0) {
          const u = decoded.slice(0, idx);
          const p = decoded.slice(idx + 1);
          if (state.users[u] && state.users[u] === p) return u;
        }
      } catch {
        return null;
      }
    }
    return null;
  }

  function mapTrackToJamRef(track, room) {
    const code = room.session.roomCode;
    return {
      trackId: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      durationSec: track.duration,
      coverUrl: `/api/v1/jam/${encodeURIComponent(code)}/media/${encodeURIComponent(track.id)}?kind=cover`,
      streamUrl: room.session.partyRemoteOnly
        ? undefined
        : `/api/v1/jam/${encodeURIComponent(code)}/media/${encodeURIComponent(track.id)}?kind=stream`,
    };
  }

  function broadcastToUser(username, msg) {
    for (const client of state.wsClients) {
      if (client.authed && !client.isGuest && client.username === username) {
        sendWsText(client.socket, msg);
      }
    }
  }

  function broadcastDeviceList(username) {
    const map = state.userDevices.get(username);
    const devices = map ? Array.from(map.values()) : [];
    broadcastToUser(username, { type: "device_list", devices });
  }

  function broadcastJamState(room) {
    const msg = {
      type: "jam_state_sync",
      session: room.session,
      serverTsMs: Date.now(),
    };
    for (const client of state.wsClients) {
      if (client.authed && client.roomCode === room.session.roomCode) {
        sendWsText(client.socket, msg);
      }
    }
  }

  function scheduleIngestProgression(job) {
    const steps = [
      { status: "downloading", progressPct: 35 },
      { status: "tagging", progressPct: 70 },
      { status: "scanning_navidrome", progressPct: 90 },
      { status: "completed", progressPct: 100 },
    ];
    steps.forEach((step, idx) => {
      const t = setTimeout(() => {
        job.status = step.status;
        job.progressPct = step.progressPct;
      }, ingestStepMs * (idx + 1));
      state.timers.add(t);
    });
  }

  async function handleMockControl(req, res, urlObj) {
    if (req.method === "OPTIONS") {
      setCorsHeaders(res);
      res.statusCode = 204;
      res.end();
      return;
    }
    if (urlObj.pathname === "/__mock/reset" && req.method === "POST") {
      resetAll();
      sendJson(res, 200, { ok: true });
      return;
    }
    if (urlObj.pathname === "/__mock/inspect" && req.method === "GET") {
      sendJson(res, 200, getInspectSnapshot());
      return;
    }
    if (urlObj.pathname === "/__mock/catalog" && req.method === "POST") {
      const body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}");
      resetCatalog(Number(body.stressTracks ?? 0));
      sendJson(res, 200, { ok: true, trackCount: state.tracks.length });
      return;
    }
    if (urlObj.pathname === "/__mock/faults" && req.method === "POST") {
      const body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}");
      state.faultRules.push({
        match: body.match ?? "/",
        fault: body.fault ?? { status: 500 },
        remainingUses: body.count === undefined ? Infinity : Number(body.count),
      });
      sendJson(res, 200, { ok: true, rulesCount: state.faultRules.length });
      return;
    }
    if (urlObj.pathname === "/__mock/faults" && req.method === "DELETE") {
      state.faultRules = [];
      sendJson(res, 200, { ok: true });
      return;
    }
    if (urlObj.pathname === "/__mock/ws-storm" && req.method === "POST") {
      const body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}");
      await triggerWsDisconnectStorm(body);
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 404, { error: "Unknown __mock endpoint" });
  }

  async function handleNavidromeRequest(req, res, urlObj) {
    if (req.method === "OPTIONS") {
      const noCors = urlObj.searchParams.get("noCors") === "1";
      setCorsHeaders(res, noCors);
      res.statusCode = 204;
      res.end();
      return;
    }

    if (urlObj.pathname.startsWith("/__mock/")) {
      await handleMockControl(req, res, urlObj);
      return;
    }

    state.requests.push({
      server: "navidrome",
      method: req.method,
      path: urlObj.pathname,
      query: urlObj.search,
      ts: Date.now(),
    });

    const fault = findFault(req.url || urlObj.pathname, urlObj, req);
    if (await applyFault(fault, req, res)) return;

    if (!urlObj.pathname.startsWith("/rest/")) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    const endpoint = urlObj.pathname.slice("/rest/".length);
    let params = new URLSearchParams(urlObj.searchParams);
    if (req.method === "POST") {
      const raw = (await readBodyBuffer(req)).toString("utf8");
      const contentType = String(req.headers["content-type"] || "");
      if (contentType.includes("application/x-www-form-urlencoded")) {
        const postParams = new URLSearchParams(raw);
        for (const [k, v] of postParams.entries()) {
          params.append(k, v);
        }
      }
    }

    const noCors = params.get("noCors") === "1";
    const user = verifySubsonicAuth(params);
    if (!user) {
      sendSubsonicError(res, 40, "Wrong username or password", noCors);
      return;
    }

    switch (endpoint) {
      case "ping.view": {
        sendSubsonicOk(res, {}, noCors);
        return;
      }
      case "getAlbumList2.view": {
        const type = params.get("type") || "newest";
        const size = clamp(Number.parseInt(params.get("size") || "20", 10) || 20, 0, 500);
        const offset = Math.max(0, Number.parseInt(params.get("offset") || "0", 10) || 0);
        let list = [...state.albums];
        if (type === "alphabeticalByName") {
          list.sort((a, b) => a.name.localeCompare(b.name));
        } else if (type === "alphabeticalByArtist") {
          list.sort((a, b) => a.artist.localeCompare(b.artist));
        } else if (type === "byYear") {
          list.sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
        } else if (type === "frequent") {
          list.reverse();
        }
        sendSubsonicOk(res, { albumList2: { album: list.slice(offset, offset + size) } }, noCors);
        return;
      }
      case "getRandomSongs.view": {
        const sizeParam = Number.parseInt(params.get("size") || "40", 10) || 40;
        const size =
          params.get("stress") === "1" || state.tracks.length >= 1000
            ? Math.min(state.tracks.length, Math.max(sizeParam, state.tracks.length))
            : Math.min(state.tracks.length, sizeParam);
        const genre = params.get("genre")?.toLowerCase();
        const fromYear = Number.parseInt(params.get("fromYear") || "0", 10) || 0;
        const toYear = Number.parseInt(params.get("toYear") || "9999", 10) || 9999;
        const list = state.tracks.filter((t) => {
          if (genre && (t.genre || "").toLowerCase() !== genre) return false;
          if (t.year && (t.year < fromYear || t.year > toYear)) return false;
          return true;
        });
        sendSubsonicOk(res, { randomSongs: { song: list.slice(0, size) } }, noCors);
        return;
      }
      case "getAlbum.view": {
        const id = params.get("id") || "";
        const album = state.albums.find((a) => a.id === id);
        if (!album) {
          sendSubsonicError(res, 70, "Album not found", noCors);
          return;
        }
        const song = state.tracks.filter((t) => t.albumId === id);
        sendSubsonicOk(res, { album: { ...album, song } }, noCors);
        return;
      }
      case "getSong.view": {
        const id = params.get("id") || "";
        const song = state.tracks.find((t) => t.id === id);
        if (!song) {
          sendSubsonicError(res, 70, "Song not found", noCors);
          return;
        }
        sendSubsonicOk(res, { song }, noCors);
        return;
      }
      case "getArtists.view": {
        const groups = new Map();
        for (const art of state.artists) {
          const letter = (art.name[0] || "#").toUpperCase();
          if (!groups.has(letter)) groups.set(letter, []);
          const albumCount = state.albums.filter((a) => a.artistId === art.id).length;
          groups.get(letter).push({ ...art, albumCount });
        }
        const index = Array.from(groups.entries())
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([name, artist]) => ({ name, artist }));
        sendSubsonicOk(res, { artists: { ignoredArticles: "The El La Los Las Le Les", index } }, noCors);
        return;
      }
      case "getArtist.view": {
        const id = params.get("id") || "";
        const artist = state.artists.find((a) => a.id === id);
        if (!artist) {
          sendSubsonicError(res, 70, "Artist not found", noCors);
          return;
        }
        const album = state.albums.filter((a) => a.artistId === id);
        sendSubsonicOk(res, { artist: { ...artist, album } }, noCors);
        return;
      }
      case "getPlaylists.view": {
        const list = state.playlists.map((pl) => {
          const songs = pl.songIds.map((id) => state.tracks.find((t) => t.id === id)).filter(Boolean);
          const duration = songs.reduce((acc, s) => acc + (s.duration || 0), 0);
          return {
            id: pl.id,
            name: pl.name,
            songCount: songs.length,
            duration,
            coverArt: pl.coverArt || songs[0]?.coverArt || "cov-alb-01",
          };
        });
        sendSubsonicOk(res, { playlists: { playlist: list } }, noCors);
        return;
      }
      case "getPlaylist.view": {
        const id = params.get("id") || "";
        const pl = state.playlists.find((p) => p.id === id);
        if (!pl) {
          sendSubsonicError(res, 70, "Playlist not found", noCors);
          return;
        }
        const entry = pl.songIds.map((tid) => state.tracks.find((t) => t.id === tid)).filter(Boolean);
        const duration = entry.reduce((acc, s) => acc + (s.duration || 0), 0);
        sendSubsonicOk(
          res,
          {
            playlist: {
              id: pl.id,
              name: pl.name,
              songCount: entry.length,
              duration,
              coverArt: pl.coverArt || entry[0]?.coverArt || "cov-alb-01",
              entry,
            },
          },
          noCors
        );
        return;
      }
      case "createPlaylist.view": {
        const playlistId = params.get("playlistId");
        const name = (params.get("name") || "").trim() || "Untitled Playlist";
        const songIds = params.getAll("songId").filter((id) => state.tracks.some((t) => t.id === id));
        let pl;
        if (playlistId) {
          pl = state.playlists.find((p) => p.id === playlistId);
          if (pl) {
            pl.name = name;
            pl.songIds = songIds;
          }
        }
        if (!pl) {
          pl = {
            id: `pl-${String(state.playlists.length + 1).padStart(2, "0")}-${Date.now().toString(36)}`,
            name,
            songIds,
            coverArt: "cov-alb-01",
          };
          state.playlists.push(pl);
        }
        sendSubsonicOk(
          res,
          {
            playlist: {
              id: pl.id,
              name: pl.name,
              songCount: pl.songIds.length,
              duration: pl.songIds.length * 180,
              coverArt: pl.coverArt,
            },
          },
          noCors
        );
        return;
      }
      case "updatePlaylist.view": {
        const playlistId = params.get("playlistId") || "";
        const pl = state.playlists.find((p) => p.id === playlistId);
        if (!pl) {
          sendSubsonicError(res, 70, "Playlist not found", noCors);
          return;
        }
        const name = params.get("name");
        if (name && name.trim()) pl.name = name.trim();
        const removeIndices = params
          .getAll("songIndexToRemove")
          .map((x) => Number.parseInt(x, 10))
          .filter((n) => Number.isInteger(n) && n >= 0 && n < pl.songIds.length)
          .sort((a, b) => b - a);
        for (const idx of removeIndices) {
          pl.songIds.splice(idx, 1);
        }
        for (const addId of params.getAll("songIdToAdd")) {
          if (state.tracks.some((t) => t.id === addId)) {
            pl.songIds.push(addId);
          }
        }
        sendSubsonicOk(res, {}, noCors);
        return;
      }
      case "deletePlaylist.view": {
        const id = params.get("id") || "";
        const idx = state.playlists.findIndex((p) => p.id === id);
        if (idx === -1) {
          sendSubsonicError(res, 70, "Playlist not found", noCors);
          return;
        }
        state.playlists.splice(idx, 1);
        sendSubsonicOk(res, {}, noCors);
        return;
      }
      case "search3.view": {
        const q = (params.get("query") || "").trim().toLowerCase();
        const songCount = Math.max(0, Number.parseInt(params.get("songCount") || "20", 10) || 20);
        const songOffset = Math.max(0, Number.parseInt(params.get("songOffset") || "0", 10) || 0);
        const albumCount = Math.max(0, Number.parseInt(params.get("albumCount") || "20", 10) || 20);
        const albumOffset = Math.max(0, Number.parseInt(params.get("albumOffset") || "0", 10) || 0);
        const artistCount = Math.max(0, Number.parseInt(params.get("artistCount") || "20", 10) || 20);
        const artistOffset = Math.max(0, Number.parseInt(params.get("artistOffset") || "0", 10) || 0);

        const matchStr = (s) => !q || String(s || "").toLowerCase().includes(q);
        const song = state.tracks
          .filter((t) => matchStr(t.title) || matchStr(t.artist) || matchStr(t.album) || matchStr(t.genre))
          .slice(songOffset, songOffset + songCount);
        const album = state.albums
          .filter((a) => matchStr(a.name) || matchStr(a.artist) || matchStr(a.genre))
          .slice(albumOffset, albumOffset + albumCount);
        const artist = state.artists
          .filter((a) => matchStr(a.name))
          .slice(artistOffset, artistOffset + artistCount);

        sendSubsonicOk(res, { searchResult3: { song, album, artist } }, noCors);
        return;
      }
      case "getSimilarSongs2.view": {
        const id = params.get("id") || "";
        const count = Math.max(1, Number.parseInt(params.get("count") || "15", 10) || 15);
        const seed = state.tracks.find((t) => t.id === id) || state.tracks[0];
        const song = state.tracks
          .filter((t) => t.id !== seed?.id)
          .sort((a, b) => {
            const aSame = a.genre === seed?.genre ? 0 : 1;
            const bSame = b.genre === seed?.genre ? 0 : 1;
            if (aSame !== bSame) return aSame - bSame;
            return Math.abs((a.bpm ?? 115) - (seed?.bpm ?? 115)) - Math.abs((b.bpm ?? 115) - (seed?.bpm ?? 115));
          })
          .slice(0, count);
        sendSubsonicOk(res, { similarSongs2: { song } }, noCors);
        return;
      }
      case "getLyricsBySongId.view": {
        const id = params.get("id") || "";
        const track = state.tracks.find((t) => t.id === id);
        if (!track) {
          sendSubsonicOk(res, { lyricsList: { structuredLyrics: [] } }, noCors);
          return;
        }
        const line = buildLyricsForTrack(track);
        sendSubsonicOk(
          res,
          {
            lyricsList: {
              structuredLyrics:
                line.length === 0
                  ? []
                  : [
                      {
                        displayArtist: track.artist,
                        displayTitle: track.title,
                        lang: "eng",
                        synced: true,
                        line,
                      },
                    ],
            },
          },
          noCors
        );
        return;
      }
      case "star.view":
      case "unstar.view": {
        const starred = endpoint === "star.view" ? new Date().toISOString() : undefined;
        const ids = new Set(params.getAll("id"));
        const albumIds = new Set(params.getAll("albumId"));
        const artistIds = new Set(params.getAll("artistId"));
        for (const t of state.tracks) {
          if (ids.has(t.id) || albumIds.has(t.albumId) || artistIds.has(t.artistId)) {
            t.starred = starred;
          }
        }
        sendSubsonicOk(res, {}, noCors);
        return;
      }
      case "setRating.view": {
        const id = params.get("id") || "";
        const rating = clamp(Number.parseInt(params.get("rating") || "0", 10) || 0, 0, 5);
        const t = state.tracks.find((item) => item.id === id);
        if (t) t.userRating = rating;
        sendSubsonicOk(res, {}, noCors);
        return;
      }
      case "scrobble.view": {
        const id = params.get("id") || "";
        const submission = params.get("submission") !== "false";
        const time = params.get("time") ? Number(params.get("time")) : Date.now();
        state.scrobbles.push({ id, submission, time, user });
        if (submission) {
          const t = state.tracks.find((item) => item.id === id);
          if (t) t.playCount = (t.playCount ?? 0) + 1;
        }
        sendSubsonicOk(res, {}, noCors);
        return;
      }
      case "startScan.view": {
        sendSubsonicOk(res, { scanStatus: { scanning: false, count: state.tracks.length } }, noCors);
        return;
      }
      case "getCoverArt.view": {
        const id = params.get("id") || "cov-default";
        const format = (params.get("format") || params.get("coverFormat") || "svg").toLowerCase();
        setCorsHeaders(res, noCors);
        if (format === "png") {
          const png = createSolidPng(99, 102, 241);
          res.statusCode = 200;
          res.setHeader("Content-Type", "image/png");
          res.setHeader("Content-Length", png.length);
          res.end(req.method === "HEAD" ? undefined : png);
          return;
        }
        const svg = Buffer.from(createCoverSvg(id), "utf8");
        res.statusCode = 200;
        res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
        res.setHeader("Content-Length", svg.length);
        res.end(req.method === "HEAD" ? undefined : svg);
        return;
      }
      case "stream.view": {
        const id = params.get("id") || "trk-0001";
        const wav = getWavBuffer(id, audioDurationSec);
        serveRangeBuffer(req, res, wav, "audio/wav", noCors);
        return;
      }
      default: {
        sendSubsonicError(res, 0, `Unknown endpoint: ${endpoint}`, noCors);
      }
    }
  }

  async function handleCompanionRequest(req, res, urlObj) {
    if (req.method === "OPTIONS") {
      setCorsHeaders(res);
      res.statusCode = 204;
      res.end();
      return;
    }

    if (urlObj.pathname.startsWith("/__mock/")) {
      await handleMockControl(req, res, urlObj);
      return;
    }

    state.requests.push({
      server: "companion",
      method: req.method,
      path: urlObj.pathname,
      query: urlObj.search,
      ts: Date.now(),
    });

    const fault = findFault(req.url || urlObj.pathname, urlObj, req);
    if (await applyFault(fault, req, res)) return;

    const p = urlObj.pathname;

    if (p === "/health" && req.method === "GET") {
      sendJson(res, 200, {
        status: "ok",
        service: "emify-companion",
        version: "0.1.0-mock",
        navidromeUrl,
        audiomuseUrl: "http://127.0.0.1:8000",
        musicDir: "/music",
      });
      return;
    }

    if (p === "/api/v1/ingest/jobs" && req.method === "GET") {
      sendJson(res, 200, state.ingestJobs);
      return;
    }

    if (p === "/api/v1/ingest/youtube" && req.method === "POST") {
      const user = verifyCompanionUserAuth(req);
      if (!user) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      let body;
      try {
        body = JSON.parse((await readBodyBuffer(req)).toString("utf8"));
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      if (!body || typeof body.url !== "string" || isUnsafeUrl(body.url)) {
        sendJson(res, 400, { error: "Invalid or unsafe URL" });
        return;
      }
      const autoSync = Boolean(body.autoSync);
      const format = typeof body.format === "string" ? body.format : "opus";
      const job = {
        id: `job-${Date.now()}-${state.ingestJobs.length + 1}`,
        sourceLabel: body.url,
        kind: { youtube_url: { url: body.url, auto_sync: autoSync } },
        status: "queued",
        progressPct: 10,
        createdAt: new Date().toISOString(),
      };
      state.ingestJobs.unshift(job);
      if (autoSync) {
        state.subscriptions.unshift({
          id: `sub-${Date.now()}-${state.subscriptions.length + 1}`,
          url: body.url,
          format,
          intervalMins: 360,
          createdAt: new Date().toISOString(),
        });
      }
      scheduleIngestProgression(job);
      sendJson(res, 202, job);
      return;
    }

    if (p === "/api/v1/ingest/upload" && req.method === "POST") {
      const user = verifyCompanionUserAuth(req);
      if (!user) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      if (allowedUploadUsers && !allowedUploadUsers.includes(user)) {
        sendJson(res, 403, { error: "Forbidden for user" });
        return;
      }
      const bodyBuf = await readBodyBuffer(req);
      const filename = parseMultipartFilename(req.headers["content-type"], bodyBuf);
      if (!filename || filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
        sendJson(res, 400, { error: "Unsafe or missing filename" });
        return;
      }
      const dotIdx = filename.lastIndexOf(".");
      const ext = dotIdx >= 0 ? filename.slice(dotIdx).toLowerCase() : "";
      if (!AUDIO_EXTENSIONS.has(ext)) {
        sendJson(res, 400, { error: `Unsupported audio extension: ${ext || "none"}` });
        return;
      }
      const job = {
        id: `job-${Date.now()}-${state.ingestJobs.length + 1}`,
        sourceLabel: filename,
        kind: { direct_upload: { filename } },
        status: "queued",
        progressPct: 15,
        createdAt: new Date().toISOString(),
      };
      state.ingestJobs.unshift(job);
      scheduleIngestProgression(job);
      sendJson(res, 202, job);
      return;
    }

    if (p === "/api/v1/subscriptions" && req.method === "GET") {
      sendJson(res, 200, state.subscriptions);
      return;
    }

    if (p.startsWith("/api/v1/subscriptions/") && req.method === "DELETE") {
      const user = verifyCompanionUserAuth(req);
      if (!user) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      const id = decodeURIComponent(p.slice("/api/v1/subscriptions/".length));
      const idx = state.subscriptions.findIndex((s) => s.id === id);
      if (idx === -1) {
        sendJson(res, 404, { error: "Subscription not found" });
        return;
      }
      state.subscriptions.splice(idx, 1);
      setCorsHeaders(res);
      res.statusCode = 204;
      res.end();
      return;
    }

    if (p === "/api/v1/radio/generate" && req.method === "POST") {
      let body;
      try {
        body = JSON.parse((await readBodyBuffer(req)).toString("utf8"));
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      const seedTrackId = body.seedTrackId || state.tracks[0]?.id;
      const seed = state.tracks.find((t) => t.id === seedTrackId) || state.tracks[0];
      const tuning = body.tuning || "Blend";
      const candidates = state.tracks
        .filter((t) => t.id !== seed?.id)
        .slice(0, 12)
        .map((t, i) => ({
          id: t.id,
          trackId: t.id,
          title: t.title,
          artist: t.artist,
          album: t.album,
          bpm: t.bpm,
          similarity: Number((0.96 - i * 0.04).toFixed(2)),
          reason: `${tuning} sonic match`,
        }));
      sendJson(res, 200, {
        seedTrackId,
        tuning,
        source: "audiomuse_ai",
        tracks: candidates,
      });
      return;
    }

    if (p === "/api/v1/radio/song-path" && req.method === "POST") {
      let body;
      try {
        body = JSON.parse((await readBodyBuffer(req)).toString("utf8"));
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      const startId = body.startTrackId || state.tracks[0]?.id;
      const endId = body.endTrackId || state.tracks[state.tracks.length - 1]?.id;
      const steps = clamp(Number(body.steps ?? 5), 2, 12);
      const start = state.tracks.find((t) => t.id === startId) || state.tracks[0];
      const end = state.tracks.find((t) => t.id === endId) || state.tracks[state.tracks.length - 1];
      const mids = state.tracks
        .filter((t) => t.id !== start?.id && t.id !== end?.id)
        .slice(0, Math.max(0, steps - 2));
      const pathList = [start, ...mids, end].filter(Boolean).map((t, i) => ({
        id: t.id,
        trackId: t.id,
        title: t.title,
        artist: t.artist,
        album: t.album,
        bpm: t.bpm,
        similarity: Number((0.95 - i * 0.03).toFixed(2)),
        reason: "AudioMuse-AI vector bridge",
      }));
      sendJson(res, 200, {
        startTrackId: startId,
        endTrackId: endId,
        source: "audiomuse_ai",
        path: pathList,
      });
      return;
    }

    if (p === "/api/v1/playlists/smart" && req.method === "GET") {
      sendJson(res, 200, {
        audiomuseConnected: true,
        playlists: [
          { id: "smart-weekly-1", title: "Weekly Discovery", category: "weekly", trackIds: state.tracks.slice(0, 5).map((t) => t.id) },
          { id: "smart-weekly-2", title: "High Rotation", category: "weekly", trackIds: state.tracks.slice(2, 7).map((t) => t.id) },
          { id: "smart-mood-1", title: "Late Night Synth", category: "mood", trackIds: state.tracks.slice(1, 6).map((t) => t.id) },
          { id: "smart-mood-2", title: "Upbeat Velocity", category: "mood", trackIds: state.tracks.slice(4, 9).map((t) => t.id) },
        ],
      });
      return;
    }

    if (p === "/api/v1/cast/targets" && req.method === "GET") {
      if (!verifyCompanionUserAuth(req)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      sendJson(res, 200, {
        targets: state.castTargets,
        diagnostics: state.castDiagnostics,
      });
      return;
    }

    if (p === "/api/v1/cast/scan" && req.method === "POST") {
      if (!verifyCompanionUserAuth(req)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      const defaults = [
        {
          targetId: "cast-chromecast-living",
          name: "Living Room Speaker",
          protocol: "chromecast",
          host: "192.168.1.40",
          port: 8009,
          model: "Nest Audio",
          isManual: false,
          status: "available",
        },
        {
          targetId: "cast-dlna-studio",
          name: "Studio AVR DLNA",
          protocol: "dlna",
          host: "192.168.1.55",
          port: 49152,
          model: "OpenHome Renderer",
          isManual: false,
          status: "available",
        },
      ];
      for (const def of defaults) {
        if (!state.castTargets.some((t) => t.targetId === def.targetId)) {
          state.castTargets.push(def);
        }
      }
      state.castDiagnostics.lastScanAt = Date.now();
      sendJson(res, 200, {
        targets: state.castTargets,
        diagnostics: state.castDiagnostics,
      });
      return;
    }

    if (p === "/api/v1/cast/targets/manual" && req.method === "POST") {
      if (!verifyCompanionUserAuth(req)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      let body;
      try {
        body = JSON.parse((await readBodyBuffer(req)).toString("utf8"));
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      const targetHost = typeof body.host === "string" ? body.host.trim() : "";
      const port = Number(body.port);
      const protocol = body.protocol === "chromecast" || body.protocol === "dlna" ? body.protocol : null;
      if (!targetHost || /\s/.test(targetHost) || !protocol || !Number.isInteger(port) || port < 1 || port > 65535) {
        sendJson(res, 400, { error: "Invalid manual cast host, port, or protocol" });
        return;
      }
      const target = {
        targetId: `manual-${protocol}-${targetHost}-${port}`,
        name: (typeof body.name === "string" && body.name.trim()) || `${protocol.toUpperCase()} (${targetHost})`,
        protocol,
        host: targetHost,
        port,
        model: "Manual Renderer",
        isManual: true,
        status: "available",
      };
      const existingIdx = state.castTargets.findIndex((t) => t.targetId === target.targetId);
      if (existingIdx >= 0) state.castTargets[existingIdx] = target;
      else state.castTargets.push(target);
      sendJson(res, 201, target);
      return;
    }

    if (p === "/api/v1/cast/control" && req.method === "POST") {
      if (!verifyCompanionUserAuth(req)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      let body;
      try {
        body = JSON.parse((await readBodyBuffer(req)).toString("utf8"));
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      const target = state.castTargets.find((t) => t.targetId === body.targetId);
      if (!target) {
        sendJson(res, 404, { error: "Cast target not found" });
        return;
      }
      // Unreachable simulated closed port for T2-F7-02
      if (target.port === 59997) {
        target.status = "error";
        target.errorMessage = "Connection refused by renderer";
        sendJson(res, 502, { error: target.errorMessage, target });
        return;
      }
      const action = body.action || "load";
      let mediaToken;
      let mediaUrl;
      let coverUrl;
      if (action === "load" || action === "play") {
        target.status = "playing";
        target.errorMessage = undefined;
        const trackId = body.trackId || state.tracks[0]?.id || "trk-0001";
        mediaToken = `cast-${crypto.randomBytes(8).toString("hex")}`;
        state.castMediaTokens.set(mediaToken, { trackId, createdAt: Date.now() });
        mediaUrl = `${companionUrl}/api/v1/cast/media/${mediaToken}`;
        coverUrl = `${companionUrl}/api/v1/cast/media/${mediaToken}?kind=cover`;
      } else if (action === "pause") {
        target.status = "paused";
      } else if (action === "stop") {
        target.status = "available";
      } else if (action === "seek" || action === "set_volume") {
        // keep current play/pause status
      }
      sendJson(res, 200, { ok: true, target, mediaToken, mediaUrl, coverUrl });
      return;
    }

    if (p.startsWith("/api/v1/cast/media/")) {
      const token = decodeURIComponent(p.slice("/api/v1/cast/media/".length));
      const entry = state.castMediaTokens.get(token);
      if (!entry) {
        sendJson(res, 404, { error: "Invalid or expired media token" });
        return;
      }
      if (urlObj.searchParams.get("kind") === "cover") {
        const svg = Buffer.from(createCoverSvg(entry.trackId), "utf8");
        setCorsHeaders(res);
        res.statusCode = 200;
        res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
        res.end(req.method === "HEAD" ? undefined : svg);
        return;
      }
      const wav = getWavBuffer(entry.trackId, audioDurationSec);
      serveRangeBuffer(req, res, wav, "audio/wav");
      return;
    }

    // Jam Sessions REST
    if (p === "/api/v1/jam/sessions" && req.method === "POST") {
      const user = verifyCompanionUserAuth(req) || "demo";
      let body;
      try {
        body = JSON.parse((await readBodyBuffer(req)).toString("utf8"));
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      const roomCode = `EMIFY-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
      const hostDeviceId = body.hostDeviceId || `host-${crypto.randomBytes(3).toString("hex")}`;
      const partyRemoteOnly = Boolean(body.partyRemoteOnly);
      const hostToken = `host-${crypto.randomBytes(8).toString("hex")}`;
      const guestToken = `guest-${crypto.randomBytes(8).toString("hex")}`;
      const hostParticipant = {
        participantId: hostDeviceId,
        displayName: user,
        isGuest: false,
        isHost: true,
        joinedAt: Date.now(),
      };
      const session = {
        roomCode,
        hostDeviceId,
        hostUser: user,
        partyRemoteOnly,
        queueLocked: false,
        permissions: {
          guestCanAdd: true,
          guestCanVote: true,
          guestCanReorder: false,
          guestCanControlPlayback: !partyRemoteOnly,
        },
        participants: [hostParticipant],
        queue: [],
        currentTrack: undefined,
        positionMs: 0,
        isPlaying: false,
        anchorServerTsMs: Date.now(),
      };
      const room = {
        session,
        hostToken,
        guestToken,
        kickedIds: new Set(),
        allowedTrackIds: new Set(),
      };
      state.jamRooms.set(roomCode, room);
      const invitePath = `/jam/${roomCode}?token=${guestToken}`;
      sendJson(res, 201, {
        session,
        hostToken,
        guestToken,
        invitePath,
        qrPayload: invitePath,
      });
      return;
    }

    const jamMatch = /^\/api\/v1\/jam\/([^/]+)(?:\/(join|invite|search|media\/([^/]+)))?$/.exec(p);
    if (jamMatch) {
      const roomCode = decodeURIComponent(jamMatch[1]);
      const subAction = jamMatch[2];
      const mediaTrackId = jamMatch[3] ? decodeURIComponent(jamMatch[3]) : null;
      const room = state.jamRooms.get(roomCode);
      if (!room) {
        sendJson(res, 404, { error: "Jam session not found or ended" });
        return;
      }

      if (!subAction && req.method === "GET") {
        sendJson(res, 200, {
          roomCode: room.session.roomCode,
          hostUser: room.session.hostUser,
          partyRemoteOnly: room.session.partyRemoteOnly,
          queueLocked: room.session.queueLocked,
          participantCount: room.session.participants.length,
          permissions: room.session.permissions,
        });
        return;
      }

      if (!subAction && req.method === "DELETE") {
        const authHeader = req.headers["x-jam-host-token"];
        const user = verifyCompanionUserAuth(req);
        if (authHeader !== room.hostToken && user !== room.session.hostUser) {
          sendJson(res, 403, { error: "Only host can delete Jam room" });
          return;
        }
        state.jamRooms.delete(roomCode);
        for (const client of state.wsClients) {
          if (client.roomCode === roomCode) {
            sendWsText(client.socket, { type: "error", code: "jam_ended", message: "Jam session ended by host" });
            sendWsClose(client.socket, 1000, "Jam ended");
          }
        }
        setCorsHeaders(res);
        res.statusCode = 204;
        res.end();
        return;
      }

      if (subAction === "join" && req.method === "POST") {
        let body;
        try {
          body = JSON.parse((await readBodyBuffer(req)).toString("utf8"));
        } catch {
          sendJson(res, 400, { error: "Invalid JSON body" });
          return;
        }
        const user = verifyCompanionUserAuth(req);
        const tokenValid = body.guestToken && body.guestToken === room.guestToken;
        if (!user && !tokenValid) {
          sendJson(res, 401, { error: "Invalid guest token" });
          return;
        }
        const participantId = body.deviceId || `guest-${crypto.randomBytes(4).toString("hex")}`;
        if (room.kickedIds.has(participantId)) {
          sendJson(res, 403, { error: "Participant was removed from this Jam" });
          return;
        }
        const displayName = (typeof body.displayName === "string" && body.displayName.trim()) || user || "Guest";
        const isGuest = !user;
        let existing = room.session.participants.find((pt) => pt.participantId === participantId);
        if (!existing) {
          existing = {
            participantId,
            displayName,
            isGuest,
            isHost: user === room.session.hostUser && participantId === room.session.hostDeviceId,
            joinedAt: Date.now(),
          };
          room.session.participants.push(existing);
        } else {
          existing.displayName = displayName;
        }
        broadcastJamState(room);
        sendJson(res, 200, {
          session: room.session,
          participantId,
          participantToken: room.guestToken,
          isGuest,
        });
        return;
      }

      if (subAction === "invite" && req.method === "POST") {
        const user = verifyCompanionUserAuth(req);
        const authHeader = req.headers["x-jam-host-token"];
        if (authHeader !== room.hostToken && user !== room.session.hostUser) {
          sendJson(res, 403, { error: "Only host can rotate invite token" });
          return;
        }
        room.guestToken = `guest-${crypto.randomBytes(8).toString("hex")}`;
        const invitePath = `/jam/${roomCode}?token=${room.guestToken}`;
        sendJson(res, 200, {
          roomCode,
          guestToken: room.guestToken,
          invitePath,
          qrPayload: invitePath,
        });
        return;
      }

      if (subAction === "search" && req.method === "GET") {
        const user = verifyCompanionUserAuth(req);
        const token = urlObj.searchParams.get("token") || req.headers["x-jam-token"];
        if (!user && token !== room.guestToken) {
          sendJson(res, 401, { error: "Unauthorized Jam search" });
          return;
        }
        const q = (urlObj.searchParams.get("q") || "").trim().toLowerCase();
        const matches = state.tracks
          .filter(
            (t) =>
              !q ||
              t.title.toLowerCase().includes(q) ||
              t.artist.toLowerCase().includes(q) ||
              t.album.toLowerCase().includes(q)
          )
          .slice(0, 25);
        for (const t of matches) room.allowedTrackIds.add(t.id);
        sendJson(res, 200, {
          roomCode,
          tracks: matches.map((t) => mapTrackToJamRef(t, room)),
        });
        return;
      }

      if (mediaTrackId && (req.method === "GET" || req.method === "HEAD")) {
        const user = verifyCompanionUserAuth(req);
        const token = urlObj.searchParams.get("token") || req.headers["x-jam-token"];
        if (!user && token !== room.guestToken) {
          sendJson(res, 401, { error: "Unauthorized Jam media request" });
          return;
        }
        const kind = urlObj.searchParams.get("kind") || "stream";
        const inQueue = room.session.queue.some((q) => q.trackId === mediaTrackId) || room.session.currentTrack?.trackId === mediaTrackId;
        if (!user && !inQueue && !room.allowedTrackIds.has(mediaTrackId)) {
          sendJson(res, 403, { error: "Track not permitted in Jam room" });
          return;
        }
        if (kind === "cover") {
          const svg = Buffer.from(createCoverSvg(mediaTrackId), "utf8");
          setCorsHeaders(res);
          res.statusCode = 200;
          res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
          res.end(req.method === "HEAD" ? undefined : svg);
          return;
        }
        if (!user && room.session.partyRemoteOnly) {
          sendJson(res, 403, { error: "Stream blocked in Party Remote mode" });
          return;
        }
        const wav = getWavBuffer(mediaTrackId, audioDurationSec);
        serveRangeBuffer(req, res, wav, "audio/wav");
        return;
      }
    }

    sendJson(res, 404, { error: `Unknown Companion route: ${p}` });
  }

  function handleWsMessage(client, rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      sendWsText(client.socket, {
        type: "error",
        code: "invalid_json",
        message: "Malformed JSON WebSocket frame",
      });
      return;
    }

    if (!msg || typeof msg.type !== "string") {
      sendWsText(client.socket, {
        type: "error",
        code: "invalid_message",
        message: "Missing message type",
      });
      return;
    }

    if (!client.authed && msg.type !== "auth_hello") {
      sendWsText(client.socket, {
        type: "error",
        code: "unauthenticated",
        message: "Must send auth_hello first",
      });
      sendWsClose(client.socket, 4001, "Unauthenticated");
      return;
    }

    switch (msg.type) {
      case "auth_hello": {
        const deviceId = String(msg.deviceId || `dev-${crypto.randomBytes(3).toString("hex")}`);
        const deviceName = String(msg.deviceName || "Emify Client");
        const platform = String(msg.platform || "Web");
        const username = typeof msg.user === "string" ? msg.user : "";
        const password = typeof msg.password === "string" ? msg.password : "";
        const roomCode = typeof msg.roomCode === "string" ? msg.roomCode : "";
        const guestToken = typeof msg.guestToken === "string" ? msg.guestToken : "";

        if (username && state.users[username] === password) {
          // Prune duplicate dead/old socket for same user + deviceId
          for (const other of state.wsClients) {
            if (other !== client && other.username === username && other.deviceId === deviceId) {
              sendWsClose(other.socket, 4002, "Replaced by newer connection");
              state.wsClients.delete(other);
            }
          }
          client.authed = true;
          client.isGuest = false;
          client.username = username;
          client.deviceId = deviceId;
          client.roomCode = roomCode || null;

          if (!state.userDevices.has(username)) state.userDevices.set(username, new Map());
          const devMap = state.userDevices.get(username);
          const hasActive = Array.from(devMap.values()).some((d) => d.isActive && d.deviceId !== deviceId);
          devMap.set(deviceId, {
            deviceId,
            name: deviceName,
            platform,
            isActive: !hasActive,
            volume: 85,
            lastSeen: Date.now(),
            capabilities: ["playback", "volume", "queue", "transfer"],
            ownerUser: username,
          });

          sendWsText(client.socket, {
            type: "auth_ack",
            ok: true,
            deviceId,
            role: "user",
            serverTsMs: Date.now(),
          });
          broadcastDeviceList(username);
          const snap = state.userPlayback.get(username);
          if (snap) sendWsText(client.socket, snap);
          sendWsText(client.socket, {
            type: "cast_targets",
            targets: state.castTargets,
            diagnostics: state.castDiagnostics,
          });
          if (roomCode && state.jamRooms.has(roomCode)) {
            sendWsText(client.socket, {
              type: "jam_state_sync",
              session: state.jamRooms.get(roomCode).session,
              serverTsMs: Date.now(),
            });
          }
          return;
        }

        if (roomCode && guestToken) {
          const room = state.jamRooms.get(roomCode);
          if (!room || room.guestToken !== guestToken || room.kickedIds.has(deviceId)) {
            sendWsText(client.socket, {
              type: "auth_ack",
              ok: false,
              deviceId,
              role: "none",
              serverTsMs: Date.now(),
              error: "Invalid Jam room or guest token",
            });
            sendWsClose(client.socket, 4003, "Unauthorized Jam guest");
            return;
          }
          client.authed = true;
          client.isGuest = true;
          client.deviceId = deviceId;
          client.roomCode = roomCode;
          sendWsText(client.socket, {
            type: "auth_ack",
            ok: true,
            deviceId,
            role: "guest",
            serverTsMs: Date.now(),
          });
          sendWsText(client.socket, {
            type: "jam_state_sync",
            session: room.session,
            serverTsMs: Date.now(),
          });
          return;
        }

        sendWsText(client.socket, {
          type: "auth_ack",
          ok: false,
          deviceId,
          role: "none",
          serverTsMs: Date.now(),
          error: "Invalid credentials",
        });
        sendWsClose(client.socket, 4003, "Auth failed");
        return;
      }

      case "ping": {
        sendWsText(client.socket, {
          type: "pong",
          clientTsMs: Number(msg.clientTsMs ?? 0),
          serverTsMs: Date.now(),
        });
        return;
      }

      case "device_announce": {
        if (client.isGuest || !msg.device) return;
        const devMap = state.userDevices.get(client.username) ?? new Map();
        state.userDevices.set(client.username, devMap);
        const dev = { ...msg.device, lastSeen: Date.now(), ownerUser: client.username };
        devMap.set(dev.deviceId, dev);
        broadcastDeviceList(client.username);
        return;
      }

      case "playback_state": {
        if (client.isGuest) return;
        const rawVol = Number(msg.volume ?? 80);
        const normVol = rawVol > 0 && rawVol <= 1 ? Math.round(rawVol * 100) : clamp(Math.round(rawVol), 0, 100);
        const snap = {
          ...msg,
          type: "playback_state",
          sourceDeviceId: msg.sourceDeviceId || client.deviceId,
          volume: normVol,
          positionMs: Math.max(0, Number(msg.positionMs ?? 0)),
          serverTsMs: Date.now(),
        };
        state.userPlayback.set(client.username, snap);
        for (const peer of state.wsClients) {
          if (peer !== client && peer.authed && !peer.isGuest && peer.username === client.username) {
            sendWsText(peer.socket, snap);
          }
        }
        return;
      }

      case "remote_command": {
        if (client.isGuest) return;
        const devMap = state.userDevices.get(client.username);
        const target = devMap?.get(msg.targetDeviceId);
        if (!target) {
          sendWsText(client.socket, {
            type: "error",
            code: "device_not_found",
            message: `Target device ${msg.targetDeviceId} not found`,
          });
          return;
        }
        const normalizedVol =
          msg.volume !== undefined
            ? (() => {
                const v = Number(msg.volume);
                return v > 0 && v <= 1 ? Math.round(v * 100) : clamp(Math.round(v), 0, 100);
              })()
            : undefined;
        const normalized = {
          ...msg,
          positionMs: msg.positionMs !== undefined ? Math.max(0, Number(msg.positionMs)) : undefined,
          volume: normalizedVol,
        };
        if (normalized.command === "set_volume" && normalized.volume !== undefined) {
          target.volume = normalized.volume;
        }
        for (const peer of state.wsClients) {
          if (peer.authed && !peer.isGuest && peer.username === client.username && peer.deviceId === msg.targetDeviceId) {
            sendWsText(peer.socket, normalized);
          }
        }
        return;
      }

      case "playback_transfer": {
        if (client.isGuest) return;
        const devMap = state.userDevices.get(client.username);
        const target = devMap?.get(msg.targetDeviceId);
        if (!target) {
          sendWsText(client.socket, {
            type: "error",
            code: "device_not_found",
            message: `Target device ${msg.targetDeviceId} not found`,
          });
          return;
        }
        for (const [id, d] of devMap.entries()) {
          d.isActive = id === msg.targetDeviceId;
        }
        const positionMs = Math.max(0, Number(msg.positionMs ?? 0));
        for (const peer of state.wsClients) {
          if (peer.authed && !peer.isGuest && peer.username === client.username) {
            if (peer.deviceId === msg.fromDeviceId && msg.fromDeviceId !== msg.targetDeviceId) {
              sendWsText(peer.socket, {
                type: "remote_command",
                targetDeviceId: peer.deviceId,
                command: "pause",
              });
            }
            if (peer.deviceId === msg.targetDeviceId) {
              sendWsText(peer.socket, {
                type: "playback_transfer",
                fromDeviceId: msg.fromDeviceId || client.deviceId,
                targetDeviceId: msg.targetDeviceId,
                trackId: msg.trackId,
                positionMs,
                isPlaying: Boolean(msg.isPlaying),
                queueTrackIds: Array.isArray(msg.queueTrackIds) ? msg.queueTrackIds : [],
              });
            }
          }
        }
        broadcastDeviceList(client.username);
        return;
      }

      case "cast_command": {
        if (client.isGuest) return;
        const target = state.castTargets.find((t) => t.targetId === msg.targetId);
        if (target) {
          if (msg.action === "pause") target.status = "paused";
          else if (msg.action === "stop") target.status = "available";
          else if (msg.action === "load" || msg.action === "play") target.status = "playing";
        }
        sendWsText(client.socket, {
          type: "cast_targets",
          targets: state.castTargets,
          diagnostics: state.castDiagnostics,
        });
        return;
      }

      case "jam_command": {
        const room = state.jamRooms.get(msg.roomCode);
        if (!room) {
          sendWsText(client.socket, {
            type: "error",
            code: "jam_not_found",
            message: "Jam room not found",
          });
          return;
        }
        const s = room.session;
        const isHost = !client.isGuest && client.username === s.hostUser;
        const action = msg.action;

        if (action === "end") {
          if (!isHost) {
            sendWsText(client.socket, { type: "error", code: "forbidden", message: "Only host can end Jam" });
            return;
          }
          state.jamRooms.delete(s.roomCode);
          for (const peer of state.wsClients) {
            if (peer.roomCode === s.roomCode) {
              sendWsText(peer.socket, { type: "error", code: "jam_ended", message: "Jam ended by host" });
              sendWsClose(peer.socket, 1000, "Jam ended");
            }
          }
          return;
        }

        if (action === "lock_queue") {
          if (!isHost) {
            sendWsText(client.socket, { type: "error", code: "forbidden", message: "Only host can lock queue" });
            return;
          }
          s.queueLocked = Boolean(msg.queueLocked ?? msg.locked ?? !s.queueLocked);
          broadcastJamState(room);
          return;
        }

        if (action === "set_permissions") {
          if (!isHost) {
            sendWsText(client.socket, { type: "error", code: "forbidden", message: "Only host can set permissions" });
            return;
          }
          s.permissions = { ...s.permissions, ...(msg.permissions || {}) };
          broadcastJamState(room);
          return;
        }

        if (action === "kick") {
          if (!isHost) {
            sendWsText(client.socket, { type: "error", code: "forbidden", message: "Only host can kick participants" });
            return;
          }
          const targetId = msg.participantId || msg.targetParticipantId;
          if (targetId) {
            room.kickedIds.add(targetId);
            s.participants = s.participants.filter((pt) => pt.participantId !== targetId);
            for (const peer of state.wsClients) {
              if (peer.roomCode === s.roomCode && peer.deviceId === targetId) {
                sendWsText(peer.socket, { type: "error", code: "kicked", message: "Removed by host" });
                sendWsClose(peer.socket, 4004, "Kicked");
              }
            }
            broadcastJamState(room);
          }
          return;
        }

        if (action === "add") {
          if (!isHost && (s.queueLocked || !s.permissions.guestCanAdd)) {
            sendWsText(client.socket, { type: "error", code: "queue_locked", message: "Queue is locked or guest add disabled" });
            return;
          }
          const trackInput = msg.track || (msg.trackId ? state.tracks.find((t) => t.id === msg.trackId) : null);
          if (!trackInput) {
            sendWsText(client.socket, { type: "error", code: "invalid_track", message: "Track not found" });
            return;
          }
          const ref = trackInput.trackId ? trackInput : mapTrackToJamRef(trackInput, room);
          room.allowedTrackIds.add(ref.trackId);
          const pt = s.participants.find((item) => item.participantId === client.deviceId);
          s.queue.push({
            itemId: `jam-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            trackId: ref.trackId,
            title: ref.title,
            artist: ref.artist,
            album: ref.album,
            durationSec: ref.durationSec,
            coverUrl: ref.coverUrl,
            addedBy: pt?.displayName || client.username || "Guest",
            votes: 0,
            voterIds: [],
          });
          if (!s.currentTrack) s.currentTrack = ref;
          s.anchorServerTsMs = Date.now();
          broadcastJamState(room);
          return;
        }

        if (action === "vote") {
          if (!isHost && !s.permissions.guestCanVote) {
            sendWsText(client.socket, { type: "error", code: "forbidden", message: "Guest voting disabled" });
            return;
          }
          const item = s.queue.find((q) => q.itemId === msg.itemId);
          if (item) {
            const idx = item.voterIds.indexOf(client.deviceId);
            if (idx >= 0) item.voterIds.splice(idx, 1);
            else item.voterIds.push(client.deviceId);
            item.votes = item.voterIds.length;
            s.queue.sort((a, b) => b.votes - a.votes);
          }
          broadcastJamState(room);
          return;
        }

        if (action === "reorder") {
          if (!isHost && (s.queueLocked || !s.permissions.guestCanReorder)) {
            sendWsText(client.socket, { type: "error", code: "forbidden", message: "Reorder not permitted" });
            return;
          }
          const from = Number(msg.fromIndex);
          const to = Number(msg.toIndex);
          if (from >= 0 && from < s.queue.length && to >= 0 && to < s.queue.length && from !== to) {
            const [moved] = s.queue.splice(from, 1);
            s.queue.splice(to, 0, moved);
          }
          broadcastJamState(room);
          return;
        }

        if (action === "remove") {
          if (!isHost && s.queueLocked) {
            sendWsText(client.socket, { type: "error", code: "forbidden", message: "Queue is locked" });
            return;
          }
          s.queue = s.queue.filter((q) => q.itemId !== msg.itemId);
          broadcastJamState(room);
          return;
        }

        if (action === "play" || action === "pause" || action === "seek" || action === "next") {
          if (!isHost && (s.partyRemoteOnly || !s.permissions.guestCanControlPlayback)) {
            sendWsText(client.socket, { type: "error", code: "forbidden", message: "Playback control restricted to host" });
            return;
          }
          if (action === "play") s.isPlaying = true;
          if (action === "pause") s.isPlaying = false;
          if (action === "seek" && msg.positionMs !== undefined) s.positionMs = Math.max(0, Number(msg.positionMs));
          if (action === "next" && s.queue.length > 0) {
            const nextItem = s.queue.shift();
            s.currentTrack = {
              trackId: nextItem.trackId,
              title: nextItem.title,
              artist: nextItem.artist,
              album: nextItem.album,
              durationSec: nextItem.durationSec,
              coverUrl: nextItem.coverUrl,
            };
            s.positionMs = 0;
          }
          s.anchorServerTsMs = Date.now();
          broadcastJamState(room);
          return;
        }

        sendWsText(client.socket, { type: "error", code: "unknown_jam_action", message: `Unknown jam action: ${action}` });
        return;
      }

      default: {
        sendWsText(client.socket, {
          type: "error",
          code: "unknown_message_type",
          message: `Unknown message type: ${msg.type}`,
        });
      }
    }
  }

  function handleWsUpgrade(req, socket, head) {
    const urlObj = new URL(req.url || "/", `http://${req.headers.host || host}`);
    if (urlObj.pathname !== "/ws/realtime") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    // Simple burst rate limiter for T2-F6-04 (50 upgrades per 2s window per IP)
    const ip = req.socket.remoteAddress || "127.0.0.1";
    const now = Date.now();
    const history = (state.wsIpConnections.get(ip) || []).filter((ts) => now - ts < 2000);
    history.push(now);
    state.wsIpConnections.set(ip, history);
    if (history.length > 50) {
      socket.write("HTTP/1.1 429 Too Many Requests\r\nRetry-After: 1\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || !key) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = sha1Base64(`${key}${WS_GUID}`);
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n")
    );

    const client = {
      socket,
      authed: false,
      isGuest: false,
      username: "",
      deviceId: "",
      roomCode: null,
      buffer: head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0),
      fragments: [],
    };
    state.wsClients.add(client);

    function processBuffer() {
      while (client.buffer.length > 0) {
        const frame = tryReadWsFrame(client.buffer);
        if (!frame) break;
        if (frame.oversized) {
          sendWsText(socket, { type: "error", code: "payload_too_large", message: "WS frame exceeds 64KB" });
          sendWsClose(socket, 1009, "Message too big");
          return;
        }
        client.buffer = client.buffer.subarray(frame.bytesConsumed);

        if (frame.opcode === 0x8) {
          sendWsClose(socket, 1000, "Bye");
          return;
        }
        if (frame.opcode === 0x9) {
          socket.write(encodeWsFrame(0xA, frame.payload));
          continue;
        }
        if (frame.opcode === 0xA) continue;
        if (frame.opcode === 0x1 || frame.opcode === 0x0) {
          client.fragments.push(frame.payload);
          const totalLen = client.fragments.reduce((acc, b) => acc + b.length, 0);
          if (totalLen > WS_MAX_MESSAGE_BYTES) {
            sendWsText(socket, { type: "error", code: "payload_too_large", message: "WS message exceeds 64KB" });
            sendWsClose(socket, 1009, "Message too big");
            return;
          }
          if (frame.fin) {
            const full = Buffer.concat(client.fragments);
            client.fragments = [];
            handleWsMessage(client, full.toString("utf8"));
          }
        }
      }
    }

    processBuffer();

    socket.on("data", (chunk) => {
      client.buffer = Buffer.concat([client.buffer, chunk]);
      processBuffer();
    });

    const cleanup = () => {
      if (!state.wsClients.delete(client)) return;
      if (client.authed && !client.isGuest && client.username) {
        const stillConnected = Array.from(state.wsClients).some(
          (c) => c.authed && !c.isGuest && c.username === client.username && c.deviceId === client.deviceId
        );
        if (!stillConnected) {
          const devMap = state.userDevices.get(client.username);
          devMap?.delete(client.deviceId);
          broadcastDeviceList(client.username);
        }
      }
    };

    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }

  const navidromeServer = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", `http://${req.headers.host || host}`);
    if (!splitPorts && !urlObj.pathname.startsWith("/rest/")) {
      await handleCompanionRequest(req, res, urlObj);
      return;
    }
    await handleNavidromeRequest(req, res, urlObj);
  });

  const companionServer = splitPorts
    ? http.createServer(async (req, res) => {
        const urlObj = new URL(req.url || "/", `http://${req.headers.host || host}`);
        await handleCompanionRequest(req, res, urlObj);
      })
    : navidromeServer;

  const trackSocket = (socket) => {
    state.httpSockets.add(socket);
    socket.once("close", () => {
      state.httpSockets.delete(socket);
    });
  };
  navidromeServer.on("connection", trackSocket);
  if (splitPorts) {
    companionServer.on("connection", trackSocket);
  }

  companionServer.on("upgrade", handleWsUpgrade);

  await new Promise((resolve) => navidromeServer.listen(requestedNavPort, host, resolve));
  const navAddr = navidromeServer.address();
  navidromeUrl = `http://${host}:${navAddr.port}`;

  if (splitPorts) {
    await new Promise((resolve) => companionServer.listen(requestedCompPort, host, resolve));
    const compAddr = companionServer.address();
    companionUrl = `http://${host}:${compAddr.port}`;
  } else {
    companionUrl = navidromeUrl;
  }

  async function triggerWsDisconnectStorm({ rounds = 1, intervalMs = 50, mode = "destroy", code = 1012 } = {}) {
    for (let r = 0; r < rounds; r++) {
      for (const client of Array.from(state.wsClients)) {
        if (mode === "malformed") {
          sendWsText(client.socket, "{{bad_ws_frame");
        } else if (mode === "close") {
          sendWsClose(client.socket, code, "Storm restart");
        } else {
          client.socket.destroy();
        }
      }
      if (r < rounds - 1 && intervalMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
  }

  function getInspectSnapshot() {
    return {
      trackCount: state.tracks.length,
      albumCount: state.albums.length,
      artistCount: state.artists.length,
      playlistCount: state.playlists.length,
      scrobbles: [...state.scrobbles],
      requests: [...state.requests],
      wsClientCount: state.wsClients.size,
      jamRooms: Array.from(state.jamRooms.keys()),
      castTargets: [...state.castTargets],
      ingestJobs: [...state.ingestJobs],
      subscriptions: [...state.subscriptions],
    };
  }

  async function closeServerCleanly(server) {
    if (!server || !server.listening) return;
    try {
      server.closeIdleConnections?.();
    } catch {
      // ignore
    }
    try {
      server.closeAllConnections?.();
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      const safety = setTimeout(resolve, 1000);
      safety.unref?.();
      server.close(() => {
        clearTimeout(safety);
        resolve();
      });
    });
  }

  async function close() {
    for (const timer of state.timers) clearTimeout(timer);
    state.timers.clear();
    for (const client of Array.from(state.wsClients)) {
      try {
        client.socket.destroy();
      } catch {
        // ignore
      }
    }
    state.wsClients.clear();
    for (const sock of Array.from(state.httpSockets)) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    state.httpSockets.clear();
    await closeServerCleanly(navidromeServer);
    if (splitPorts) {
      await closeServerCleanly(companionServer);
    }
  }

  return {
    navidromeUrl,
    companionUrl,
    setCatalogMode({ stressTracks = 0 } = {}) {
      resetCatalog(stressTracks);
    },
    setFault(match, faultSpec) {
      if (!faultSpec) {
        state.faultRules = state.faultRules.filter((r) => String(r.match) !== String(match));
        return;
      }
      state.faultRules.push({
        match,
        fault: faultSpec,
        remainingUses: faultSpec.count === undefined ? Infinity : Number(faultSpec.count),
      });
    },
    clearFaults() {
      state.faultRules = [];
    },
    triggerWsDisconnectStorm,
    reset() {
      resetAll();
    },
    inspect: getInspectSnapshot,
    close,
    stop: close,
  };
}

// Standalone CLI execution
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const getArg = (name, def = 0) => {
    const prefix = `--${name}=`;
    const found = args.find((a) => a.startsWith(prefix));
    return found ? Number.parseInt(found.slice(prefix.length), 10) : def;
  };
  const srv = await startMockServer({
    navidromePort: getArg("navidrome-port", 0),
    companionPort: getArg("companion-port", 0),
    stressTracks: getArg("stress-tracks", 0),
  });
  console.log(JSON.stringify({ navidromeUrl: srv.navidromeUrl, companionUrl: srv.companionUrl }));
  const shutdown = async () => {
    await srv.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
