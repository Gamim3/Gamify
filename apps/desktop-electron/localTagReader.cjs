const fs = require("node:fs");
const path = require("node:path");

const METADATA_INITIAL_READ_BYTES = 512 * 1024;
const MAX_TAG_READ_BYTES = 8 * 1024 * 1024;
const OGG_TAIL_READ_BYTES = 64 * 1024;

function cleanString(val) {
  if (typeof val !== "string") return undefined;
  const trimmed = val.replace(/\0+$/g, "").trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseLeadingPositiveInt(val) {
  if (typeof val === "number") {
    return Number.isFinite(val) && val > 0 ? Math.floor(val) : undefined;
  }
  if (typeof val !== "string") return undefined;
  const m = /^\s*(\d+)/.exec(val);
  if (!m) return undefined;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseYear(val) {
  if (typeof val === "number") {
    return val >= 1000 && val <= 2999 ? Math.floor(val) : undefined;
  }
  if (typeof val !== "string") return undefined;
  const m = /\b(1\d{3}|2\d{3})\b/.exec(val);
  if (!m) return undefined;
  const y = parseInt(m[1], 10);
  return y >= 1000 && y <= 2999 ? y : undefined;
}

function parseBpm(val) {
  if (typeof val === "number") {
    return Number.isFinite(val) && val > 0 && val < 500 ? Math.round(val) : undefined;
  }
  if (typeof val !== "string") return undefined;
  const n = parseFloat(val.trim());
  return Number.isFinite(n) && n > 0 && n < 500 ? Math.round(n) : undefined;
}

function detectImageMime(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return "image/gif";
  return null;
}

function parseFlacPictureBlock(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) return null;
  let offset = 0;
  const picType = buf.readUInt32BE(offset);
  offset += 4;
  const mimeLen = buf.readUInt32BE(offset);
  offset += 4;
  if (offset + mimeLen + 4 > buf.length) return null;
  offset += mimeLen;
  const descLen = buf.readUInt32BE(offset);
  offset += 4;
  if (offset + descLen + 20 > buf.length) return null;
  offset += descLen;
  // width (4), height (4), color depth (4), indexed colors (4)
  offset += 16;
  const dataLen = buf.readUInt32BE(offset);
  offset += 4;
  if (dataLen <= 0 || offset + dataLen > buf.length) return null;
  const data = Buffer.from(buf.subarray(offset, offset + dataLen));
  const mime = detectImageMime(data);
  if (!mime) return null;
  return {
    picType,
    mime,
    data,
  };
}

function parseChapterTimestampSec(val) {
  if (typeof val !== "string") return undefined;
  const m = /^\s*(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)\s*$/.exec(val);
  if (!m) return undefined;
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  const sec = parseFloat(m[3]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || !Number.isFinite(sec)) return undefined;
  return Math.round((h * 3600 + min * 60 + sec) * 100) / 100;
}

function parseVorbisCommentBlock(buf, startOffset, includeCover) {
  const meta = {};
  const chapterStarts = [];
  let bestCover = null;
  if (!Buffer.isBuffer(buf) || startOffset + 8 > buf.length) {
    return { meta, cover: null };
  }
  let offset = startOffset;
  const vendorLen = buf.readUInt32LE(offset);
  offset += 4;
  if (offset + vendorLen + 4 > buf.length) {
    return { meta, cover: null };
  }
  offset += vendorLen;
  const count = buf.readUInt32LE(offset);
  offset += 4;

  for (let i = 0; i < count && offset + 4 <= buf.length; i += 1) {
    const len = buf.readUInt32LE(offset);
    offset += 4;
    if (len === 0) continue;
    if (offset + len > buf.length) break;

    // Avoid decoding huge base64 picture strings when we only need hasEmbeddedCover
    const eqIdx = buf.indexOf(0x3d, offset);
    if (eqIdx === -1 || eqIdx >= offset + len) {
      offset += len;
      continue;
    }
    const key = buf.toString("ascii", offset, eqIdx).trim().toUpperCase();
    const valStart = eqIdx + 1;
    const valEnd = offset + len;
    offset = valEnd;

    if (key === "METADATA_BLOCK_PICTURE") {
      meta.hasEmbeddedCover = true;
      if (includeCover) {
        try {
          const b64 = buf.toString("ascii", valStart, valEnd).trim();
          const decoded = Buffer.from(b64, "base64");
          const pic = parseFlacPictureBlock(decoded);
          if (pic && (!bestCover || (pic.picType === 3 && bestCover.picType !== 3))) {
            bestCover = pic;
          }
        } catch {
          // ignore malformed picture block
        }
      }
      continue;
    }

    const value = cleanString(buf.toString("utf8", valStart, valEnd));
    if (!value) continue;

    if (key === "TITLE" && !meta.title) meta.title = value;
    else if (key === "ARTIST" && !meta.artist) meta.artist = value;
    else if ((key === "ALBUMARTIST" || key === "ALBUM ARTIST") && !meta.albumArtist) meta.albumArtist = value;
    else if (key === "ALBUM" && !meta.album) meta.album = value;
    else if (key === "TRACKNUMBER" && !meta.trackNumber) meta.trackNumber = parseLeadingPositiveInt(value);
    else if (key === "DISCNUMBER" && !meta.discNumber) meta.discNumber = parseLeadingPositiveInt(value);
    else if ((key === "DATE" || key === "YEAR" || key === "ORIGINALDATE") && !meta.year) {
      meta.year = parseYear(value);
    } else if (key === "GENRE" && !meta.genre) meta.genre = value;
    else if ((key === "BPM" || key === "TBPM") && !meta.bpm) meta.bpm = parseBpm(value);
    else if (/^CHAPTER\d{2,4}$/.test(key)) {
      const ts = parseChapterTimestampSec(value);
      if (typeof ts === "number" && ts > 5) {
        chapterStarts.push(ts);
      }
    }
  }

  if (chapterStarts.length > 0) {
    chapterStarts.sort((a, b) => a - b);
    const deduped = [];
    for (const ts of chapterStarts) {
      if (deduped.length === 0 || ts - deduped[deduped.length - 1] >= 1.0) {
        deduped.push(ts);
      }
    }
    if (deduped.length > 0) {
      meta.breaksSec = deduped;
    }
  }

  return {
    meta,
    cover: bestCover ? { mime: bestCover.mime, data: bestCover.data } : null,
  };
}

function parseOggBuffer(buf, includeCover = false) {
  const packets = [];
  let currentChunks = [];
  let offset = 0;
  let incompleteCommentPacket = false;

  while (offset + 27 <= buf.length && packets.length < 2) {
    if (
      buf[offset] !== 0x4f ||
      buf[offset + 1] !== 0x67 ||
      buf[offset + 2] !== 0x67 ||
      buf[offset + 3] !== 0x53
    ) {
      const nextSync = buf.indexOf("OggS", offset + 1, "ascii");
      if (nextSync === -1) break;
      offset = nextSync;
      continue;
    }

    const headerType = buf[offset + 5];
    const pageSegments = buf[offset + 26];
    const segTableStart = offset + 27;
    const dataStart = segTableStart + pageSegments;
    if (dataStart > buf.length) {
      incompleteCommentPacket = true;
      break;
    }

    let pageDataLen = 0;
    for (let i = 0; i < pageSegments; i += 1) {
      pageDataLen += buf[segTableStart + i];
    }
    if (dataStart + pageDataLen > buf.length) {
      incompleteCommentPacket = true;
      break;
    }

    if ((headerType & 0x01) === 0 && currentChunks.length > 0) {
      packets.push(Buffer.concat(currentChunks));
      currentChunks = [];
      if (packets.length >= 2) break;
    }

    let segPos = dataStart;
    for (let i = 0; i < pageSegments; i += 1) {
      const segLen = buf[segTableStart + i];
      if (segLen > 0) {
        currentChunks.push(buf.subarray(segPos, segPos + segLen));
      }
      segPos += segLen;
      if (segLen < 255) {
        packets.push(Buffer.concat(currentChunks));
        currentChunks = [];
        if (packets.length >= 2) break;
      }
    }

    offset = dataStart + pageDataLen;
  }

  if (packets.length < 2 && currentChunks.length > 0) {
    incompleteCommentPacket = true;
  }

  let sampleRate = 0;
  let preSkip = 0;
  let codec = null;

  if (packets[0]) {
    const p0 = packets[0];
    if (p0.length >= 19 && p0.toString("ascii", 0, 8) === "OpusHead") {
      codec = "opus";
      preSkip = p0.readUInt16LE(10);
      sampleRate = 48000;
    } else if (p0.length >= 16 && p0[0] === 0x01 && p0.toString("ascii", 1, 7) === "vorbis") {
      codec = "vorbis";
      sampleRate = p0.readUInt32LE(12);
    }
  }

  let meta = {};
  let cover = null;
  if (packets[1]) {
    const p1 = packets[1];
    if (p1.length >= 16 && p1.toString("ascii", 0, 8) === "OpusTags") {
      const parsed = parseVorbisCommentBlock(p1, 8, includeCover);
      meta = parsed.meta;
      cover = parsed.cover;
    } else if (p1.length >= 15 && p1[0] === 0x03 && p1.toString("ascii", 1, 7) === "vorbis") {
      const parsed = parseVorbisCommentBlock(p1, 7, includeCover);
      meta = parsed.meta;
      cover = parsed.cover;
    }
  }

  return { meta, cover, sampleRate, preSkip, codec, incompleteCommentPacket };
}

function readOggLastGranulePos(fd, fileSize) {
  const readLen = Math.min(fileSize, OGG_TAIL_READ_BYTES);
  if (readLen < 27) return null;
  const tail = Buffer.alloc(readLen);
  const bytesRead = fs.readSync(fd, tail, 0, readLen, fileSize - readLen);
  if (bytesRead < 27) return null;

  let pos = bytesRead - 27;
  while (pos >= 0) {
    const idx = tail.lastIndexOf("OggS", pos, "ascii");
    if (idx === -1) break;
    if (idx + 27 <= bytesRead) {
      const version = tail[idx + 4];
      if (version === 0) {
        const granule = tail.readBigInt64LE(idx + 6);
        if (granule > 0n) {
          return Number(granule);
        }
      }
    }
    pos = idx - 1;
  }
  return null;
}

function parseFlacBuffer(buf, includeCover = false) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || buf.toString("ascii", 0, 4) !== "fLaC") {
    return { meta: {}, cover: null, needsMoreBytes: false };
  }

  let offset = 4;
  const meta = {};
  let bestCover = null;
  let needsMoreBytes = false;

  while (offset + 4 <= buf.length) {
    const header = buf[offset];
    const isLast = (header & 0x80) !== 0;
    const blockType = header & 0x7f;
    const blockLen = (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3];
    offset += 4;
    if (offset + blockLen > buf.length) {
      needsMoreBytes = true;
      break;
    }

    if (blockType === 0 && blockLen >= 18) {
      const sampleRate =
        (buf[offset + 10] << 12) | (buf[offset + 11] << 4) | ((buf[offset + 12] & 0xf0) >> 4);
      const totalSamplesHigh = buf[offset + 13] & 0x0f;
      const totalSamplesLow = buf.readUInt32BE(offset + 14);
      const totalSamples = totalSamplesHigh * 0x100000000 + totalSamplesLow;
      if (sampleRate > 0 && totalSamples > 0) {
        meta.durationSecs = Math.round(totalSamples / sampleRate);
      }
    } else if (blockType === 4) {
      const parsed = parseVorbisCommentBlock(buf.subarray(offset, offset + blockLen), 0, includeCover);
      Object.assign(meta, parsed.meta);
      if (parsed.cover && !bestCover) {
        bestCover = { picType: 3, mime: parsed.cover.mime, data: parsed.cover.data };
      }
    } else if (blockType === 6) {
      meta.hasEmbeddedCover = true;
      if (includeCover) {
        const pic = parseFlacPictureBlock(buf.subarray(offset, offset + blockLen));
        if (pic && (!bestCover || (pic.picType === 3 && bestCover.picType !== 3))) {
          bestCover = pic;
        }
      }
    }

    offset += blockLen;
    if (isLast) break;
  }

  return {
    meta,
    cover: bestCover ? { mime: bestCover.mime, data: bestCover.data } : null,
    needsMoreBytes,
  };
}

function readSynchsafe32(buf, offset) {
  return (
    ((buf[offset] & 0x7f) << 21) |
    ((buf[offset + 1] & 0x7f) << 14) |
    ((buf[offset + 2] & 0x7f) << 7) |
    (buf[offset + 3] & 0x7f)
  );
}

function decodeId3Text(encoding, payload) {
  if (!payload || payload.length === 0) return undefined;
  let str = "";
  if (encoding === 0) {
    str = payload.toString("latin1");
  } else if (encoding === 3) {
    str = payload.toString("utf8");
  } else if (encoding === 1) {
    // UTF-16 with BOM
    if (payload.length >= 2 && payload[0] === 0xfe && payload[1] === 0xff) {
      const swapped = Buffer.alloc(payload.length - 2);
      for (let i = 2; i + 1 < payload.length; i += 2) {
        swapped[i - 2] = payload[i + 1];
        swapped[i - 1] = payload[i];
      }
      str = swapped.toString("utf16le");
    } else if (payload.length >= 2 && payload[0] === 0xff && payload[1] === 0xfe) {
      str = payload.subarray(2).toString("utf16le");
    } else {
      str = payload.toString("utf16le");
    }
  } else if (encoding === 2) {
    // UTF-16BE without BOM
    const swapped = Buffer.alloc(payload.length);
    for (let i = 0; i + 1 < payload.length; i += 2) {
      swapped[i] = payload[i + 1];
      swapped[i + 1] = payload[i];
    }
    str = swapped.toString("utf16le");
  } else {
    str = payload.toString("utf8");
  }
  const firstNull = str.indexOf("\0");
  if (firstNull !== -1) str = str.slice(0, firstNull);
  return cleanString(str);
}

function parseId3v2Buffer(buf, includeCover = false) {
  if (!Buffer.isBuffer(buf) || buf.length < 10 || buf.toString("ascii", 0, 3) !== "ID3") {
    return { meta: {}, cover: null, totalTagBytes: 0, needsMoreBytes: false };
  }
  const major = buf[3];
  const flags = buf[5];
  const tagSize = readSynchsafe32(buf, 6);
  const totalTagBytes = 10 + tagSize;
  const needsMoreBytes = totalTagBytes > buf.length;
  const end = Math.min(buf.length, totalTagBytes);

  let offset = 10;
  // Skip extended header if present
  if ((flags & 0x40) !== 0 && offset + 4 <= end) {
    const extSize = major === 4 ? readSynchsafe32(buf, offset) : buf.readUInt32BE(offset);
    offset += major === 4 ? extSize : extSize + 4;
  }

  const meta = {};
  let bestCover = null;

  while (offset + 10 <= end) {
    if (buf[offset] === 0) break;
    const frameId = buf.toString("ascii", offset, offset + 4);
    if (!/^[A-Z0-9]{4}$/.test(frameId)) break;

    const frameSize = major === 4 ? readSynchsafe32(buf, offset + 4) : buf.readUInt32BE(offset + 4);
    offset += 10;
    if (frameSize <= 0 || offset + frameSize > end) break;

    const payload = buf.subarray(offset, offset + frameSize);
    offset += frameSize;

    if (frameId === "APIC") {
      meta.hasEmbeddedCover = true;
      if (includeCover && payload.length > 4) {
        const encoding = payload[0];
        const mimeEnd = payload.indexOf(0x00, 1);
        if (mimeEnd !== -1 && mimeEnd + 2 < payload.length) {
          const rawMime = payload.toString("ascii", 1, mimeEnd);
          const picType = payload[mimeEnd + 1];
          let descStart = mimeEnd + 2;
          let imgStart = -1;
          if (encoding === 1 || encoding === 2) {
            for (let p = descStart; p + 1 < payload.length; p += 2) {
              if (payload[p] === 0 && payload[p + 1] === 0) {
                imgStart = p + 2;
                break;
              }
            }
          } else {
            const nul = payload.indexOf(0x00, descStart);
            if (nul !== -1) imgStart = nul + 1;
          }
          if (imgStart !== -1 && imgStart < payload.length) {
            const data = Buffer.from(payload.subarray(imgStart));
            const mime = detectImageMime(data);
            if (mime) {
              const pic = { picType, mime, data };
              if (!bestCover || (pic.picType === 3 && bestCover.picType !== 3)) {
                bestCover = pic;
              }
            }
          }
        }
      }
      continue;
    }

    if (frameId.startsWith("T") && frameId !== "TXXX" && payload.length > 1) {
      const text = decodeId3Text(payload[0], payload.subarray(1));
      if (!text) continue;
      if (frameId === "TIT2" && !meta.title) meta.title = text;
      else if (frameId === "TPE1" && !meta.artist) meta.artist = text;
      else if (frameId === "TPE2" && !meta.albumArtist) meta.albumArtist = text;
      else if (frameId === "TALB" && !meta.album) meta.album = text;
      else if (frameId === "TRCK" && !meta.trackNumber) meta.trackNumber = parseLeadingPositiveInt(text);
      else if (frameId === "TPOS" && !meta.discNumber) meta.discNumber = parseLeadingPositiveInt(text);
      else if ((frameId === "TYER" || frameId === "TDRC") && !meta.year) meta.year = parseYear(text);
      else if (frameId === "TCON" && !meta.genre) {
        meta.genre = text.replace(/^\(\d+\)\s*/, "").trim() || text;
      } else if (frameId === "TBPM" && !meta.bpm) meta.bpm = parseBpm(text);
    }
  }

  return {
    meta,
    cover: bestCover ? { mime: bestCover.mime, data: bestCover.data } : null,
    totalTagBytes,
    needsMoreBytes,
  };
}

function parseMp4Buffer(buf, includeCover = false) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    return { meta: {}, cover: null };
  }
  const meta = {};
  let cover = null;

  const walkAtoms = (start, end, depth) => {
    if (depth > 8) return;
    let offset = start;
    while (offset + 8 <= end) {
      let size = buf.readUInt32BE(offset);
      const type = buf.toString("latin1", offset + 4, offset + 8);
      let headerSize = 8;
      if (size === 1) {
        if (offset + 16 > end) break;
        const bigSize = Number(buf.readBigUInt64BE(offset + 8));
        size = bigSize;
        headerSize = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < headerSize || offset + size > end) break;

      const bodyStart = offset + headerSize;
      const bodyEnd = offset + size;

      if (type === "moov" || type === "udta" || type === "ilst") {
        walkAtoms(bodyStart, bodyEnd, depth + 1);
      } else if (type === "meta") {
        // FullBox: 4 bytes version+flags before child atoms
        if (bodyStart + 4 < bodyEnd) {
          walkAtoms(bodyStart + 4, bodyEnd, depth + 1);
        }
      } else if (type === "mvhd" && !meta.durationSecs) {
        if (bodyStart + 20 <= bodyEnd) {
          const version = buf[bodyStart];
          if (version === 0 && bodyStart + 20 <= bodyEnd) {
            const timescale = buf.readUInt32BE(bodyStart + 12);
            const duration = buf.readUInt32BE(bodyStart + 16);
            if (timescale > 0 && duration > 0) meta.durationSecs = Math.round(duration / timescale);
          } else if (version === 1 && bodyStart + 32 <= bodyEnd) {
            const timescale = buf.readUInt32BE(bodyStart + 20);
            const duration = Number(buf.readBigUInt64BE(bodyStart + 24));
            if (timescale > 0 && duration > 0) meta.durationSecs = Math.round(duration / timescale);
          }
        }
      } else if (
        type === "\xa9nam" ||
        type === "\xa9ART" ||
        type === "aART" ||
        type === "\xa9alb" ||
        type === "\xa9day" ||
        type === "\xa9gen" ||
        type === "trkn" ||
        type === "disk" ||
        type === "tmpo" ||
        type === "covr"
      ) {
        // Find nested 'data' atom
        let dPos = bodyStart;
        while (dPos + 16 <= bodyEnd) {
          const dSize = buf.readUInt32BE(dPos);
          const dType = buf.toString("latin1", dPos + 4, dPos + 8);
          if (dSize < 16 || dPos + dSize > bodyEnd) break;
          if (dType === "data") {
            const dataType = buf.readUInt32BE(dPos + 8) & 0x00ffffff;
            const payload = buf.subarray(dPos + 16, dPos + dSize);
            if (type === "covr") {
              meta.hasEmbeddedCover = true;
              if (includeCover && !cover && payload.length > 0) {
                const data = Buffer.from(payload);
                const mime = detectImageMime(data);
                if (mime) {
                  cover = { mime, data };
                }
              }
            } else if (type === "trkn" && payload.length >= 4 && !meta.trackNumber) {
              meta.trackNumber = parseLeadingPositiveInt(payload.readUInt16BE(2));
            } else if (type === "disk" && payload.length >= 4 && !meta.discNumber) {
              meta.discNumber = parseLeadingPositiveInt(payload.readUInt16BE(2));
            } else if (type === "tmpo" && payload.length >= 2 && !meta.bpm) {
              meta.bpm = parseBpm(payload.readUInt16BE(0));
            } else {
              const text = cleanString(payload.toString("utf8"));
              if (text) {
                if (type === "\xa9nam" && !meta.title) meta.title = text;
                else if (type === "\xa9ART" && !meta.artist) meta.artist = text;
                else if (type === "aART" && !meta.albumArtist) meta.albumArtist = text;
                else if (type === "\xa9alb" && !meta.album) meta.album = text;
                else if (type === "\xa9day" && !meta.year) meta.year = parseYear(text);
                else if (type === "\xa9gen" && !meta.genre) meta.genre = text;
              }
            }
            break;
          }
          dPos += dSize;
        }
      }

      offset += size;
    }
  };

  walkAtoms(0, buf.length, 0);
  return { meta, cover };
}

function readPrefix(fd, byteCount) {
  const buf = Buffer.alloc(byteCount);
  const bytesRead = fs.readSync(fd, buf, 0, byteCount, 0);
  return buf.subarray(0, bytesRead);
}

function readAudioFile(filePath, includeCover) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 16) {
      return { meta: {}, cover: null };
    }

    const ext = path.extname(filePath).toLowerCase();
    const initialLen = Math.min(stat.size, METADATA_INITIAL_READ_BYTES);
    let buf = readPrefix(fd, initialLen);

    // Ogg Opus / Ogg Vorbis
    if (
      ext === ".opus" ||
      ext === ".ogg" ||
      (buf.length >= 4 && buf.toString("ascii", 0, 4) === "OggS")
    ) {
      let parsed = parseOggBuffer(buf, includeCover);
      if (parsed.incompleteCommentPacket && stat.size > buf.length) {
        const expandedLen = Math.min(stat.size, MAX_TAG_READ_BYTES);
        buf = readPrefix(fd, expandedLen);
        parsed = parseOggBuffer(buf, includeCover);
      }
      if (!includeCover && parsed.sampleRate > 0) {
        const lastGranule = readOggLastGranulePos(fd, stat.size);
        if (lastGranule !== null && lastGranule > parsed.preSkip) {
          parsed.meta.durationSecs = Math.round((lastGranule - parsed.preSkip) / parsed.sampleRate);
        }
      }
      return { meta: parsed.meta, cover: parsed.cover };
    }

    // FLAC
    if (ext === ".flac" || (buf.length >= 4 && buf.toString("ascii", 0, 4) === "fLaC")) {
      let parsed = parseFlacBuffer(buf, includeCover);
      if (parsed.needsMoreBytes && stat.size > buf.length) {
        const expandedLen = Math.min(stat.size, MAX_TAG_READ_BYTES);
        buf = readPrefix(fd, expandedLen);
        parsed = parseFlacBuffer(buf, includeCover);
      }
      return { meta: parsed.meta, cover: parsed.cover };
    }

    // MP3 / ID3v2
    if (ext === ".mp3" || (buf.length >= 3 && buf.toString("ascii", 0, 3) === "ID3")) {
      let parsed = parseId3v2Buffer(buf, includeCover);
      if (parsed.needsMoreBytes && stat.size > buf.length) {
        const expandedLen = Math.min(stat.size, Math.min(parsed.totalTagBytes, MAX_TAG_READ_BYTES));
        if (expandedLen > buf.length) {
          buf = readPrefix(fd, expandedLen);
          parsed = parseId3v2Buffer(buf, includeCover);
        }
      }
      return { meta: parsed.meta, cover: parsed.cover };
    }

    // MP4 / M4A
    if (
      ext === ".m4a" ||
      ext === ".mp4" ||
      ext === ".aac" ||
      (buf.length >= 8 && buf.toString("ascii", 4, 8) === "ftyp")
    ) {
      let parsed = parseMp4Buffer(buf, includeCover);
      // Some M4A files place the 'moov' atom at the end of the file
      if (
        !parsed.meta.title &&
        !parsed.meta.album &&
        !parsed.meta.hasEmbeddedCover &&
        stat.size > buf.length &&
        stat.size <= MAX_TAG_READ_BYTES
      ) {
        buf = readPrefix(fd, stat.size);
        parsed = parseMp4Buffer(buf, includeCover);
      }
      return { meta: parsed.meta, cover: parsed.cover };
    }

    return { meta: {}, cover: null };
  } catch {
    return { meta: {}, cover: null };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function readAudioFileMetadata(filePath) {
  return readAudioFile(filePath, false).meta;
}

function readAudioEmbeddedCover(filePath) {
  return readAudioFile(filePath, true).cover;
}

module.exports = {
  readAudioFileMetadata,
  readAudioEmbeddedCover,
  parseOggBuffer,
  parseFlacBuffer,
  parseId3v2Buffer,
  parseMp4Buffer,
};
