// @ts-nocheck
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  readAudioFileMetadata,
  readAudioEmbeddedCover,
  parseOggBuffer,
  parseFlacBuffer,
  parseId3v2Buffer,
  parseMp4Buffer,
} = require("../../../desktop-electron/localTagReader.cjs");

const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const FAKE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

function buildFlacPictureBlock(mime: string, imgData: Buffer, picType = 3): Buffer {
  const mimeBuf = Buffer.from(mime, "ascii");
  const descBuf = Buffer.from("Front Cover", "utf8");
  const out = Buffer.alloc(4 + 4 + mimeBuf.length + 4 + descBuf.length + 16 + 4 + imgData.length);
  let off = 0;
  out.writeUInt32BE(picType, off); off += 4;
  out.writeUInt32BE(mimeBuf.length, off); off += 4;
  mimeBuf.copy(out, off); off += mimeBuf.length;
  out.writeUInt32BE(descBuf.length, off); off += 4;
  descBuf.copy(out, off); off += descBuf.length;
  off += 16; // width/height/depth/colors
  out.writeUInt32BE(imgData.length, off); off += 4;
  imgData.copy(out, off);
  return out;
}

function buildVorbisComments(comments: string[]): Buffer {
  const vendor = Buffer.from("GamifyTest", "utf8");
  const encoded = comments.map((c) => Buffer.from(c, "utf8"));
  const totalLen = 4 + vendor.length + 4 + encoded.reduce((s, b) => s + 4 + b.length, 0);
  const out = Buffer.alloc(totalLen);
  let off = 0;
  out.writeUInt32LE(vendor.length, off); off += 4;
  vendor.copy(out, off); off += vendor.length;
  out.writeUInt32LE(encoded.length, off); off += 4;
  for (const b of encoded) {
    out.writeUInt32LE(b.length, off); off += 4;
    b.copy(out, off); off += b.length;
  }
  return out;
}

function buildOggPage(
  payload: Buffer,
  options: { headerType?: number; granulePos?: bigint; seq?: number; continuePacket?: boolean } = {}
): Buffer {
  const segs: number[] = [];
  let rem = payload.length;
  while (rem >= 255) {
    segs.push(255);
    rem -= 255;
  }
  if (!options.continuePacket) {
    segs.push(rem);
  } else if (rem > 0) {
    segs.push(rem);
  }
  const page = Buffer.alloc(27 + segs.length + payload.length);
  page.write("OggS", 0, "ascii");
  page[4] = 0;
  page[5] = options.headerType ?? 0;
  page.writeBigInt64LE(options.granulePos ?? 0n, 6);
  page.writeUInt32LE(1, 14);
  page.writeUInt32LE(options.seq ?? 0, 18);
  page.writeUInt32LE(0, 22);
  page[26] = segs.length;
  for (let i = 0; i < segs.length; i += 1) page[27 + i] = segs[i];
  payload.copy(page, 27 + segs.length);
  return page;
}

describe("Electron localTagReader.cjs", () => {
  it("parses multi-page Ogg Opus tags, embedded METADATA_BLOCK_PICTURE, and duration", () => {
    const opusHead = Buffer.alloc(19);
    opusHead.write("OpusHead", 0, "ascii");
    opusHead[8] = 1;
    opusHead[9] = 2;
    opusHead.writeUInt16LE(312, 10);
    opusHead.writeUInt32LE(48000, 12);

    // Pad JPEG so OpusTags spans multiple Ogg pages
    const bigJpeg = Buffer.concat([FAKE_JPEG, Buffer.alloc(4096, 0xaa)]);
    const picB64 = buildFlacPictureBlock("image/jpeg", bigJpeg).toString("base64");
    const vc = buildVorbisComments([
      "TITLE=1 mei 2010 - Veronica's Disco Inferno",
      "ARTIST=Sven van Veen (DJ Sven)",
      "ALBUM=Disco Inferno",
      "TRACKNUMBER=1/12",
      "DATE=2010-05-01",
      "GENRE=Disco",
      "BPM=122.4",
      `METADATA_BLOCK_PICTURE=${picB64}`,
    ]);
    const opusTags = Buffer.concat([Buffer.from("OpusTags", "ascii"), vc]);

    // Split OpusTags across 2 Ogg pages (first page ends with 255-byte segments, second has continuation flag 0x01)
    const splitAt = 255 * 10;
    const part1 = opusTags.subarray(0, splitAt);
    const part2 = opusTags.subarray(splitAt);

    const page0 = buildOggPage(opusHead, { headerType: 0x02, granulePos: 0n, seq: 0 });
    const page1 = buildOggPage(part1, { headerType: 0x00, granulePos: 0n, seq: 1, continuePacket: true });
    const page2 = buildOggPage(part2, { headerType: 0x01, granulePos: 0n, seq: 2 });
    const lastGranule = BigInt(312 + 48000 * 185); // 185s duration
    const page3 = buildOggPage(Buffer.from([0x01, 0x02, 0x03]), {
      headerType: 0x04,
      granulePos: lastGranule,
      seq: 3,
    });

    const fullOgg = Buffer.concat([page0, page1, page2, page3]);

    const parsed = parseOggBuffer(fullOgg, true);
    expect(parsed.meta.album).toBe("Disco Inferno");
    expect(parsed.meta.artist).toBe("Sven van Veen (DJ Sven)");
    expect(parsed.meta.title).toBe("1 mei 2010 - Veronica's Disco Inferno");
    expect(parsed.meta.trackNumber).toBe(1);
    expect(parsed.meta.year).toBe(2010);
    expect(parsed.meta.genre).toBe("Disco");
    expect(parsed.meta.bpm).toBe(122);
    expect(parsed.meta.hasEmbeddedCover).toBe(true);
    expect(parsed.cover?.mime).toBe("image/jpeg");
    expect(parsed.cover?.data.equals(bigJpeg)).toBe(true);

    // Also test disk reader including Ogg tail duration calculation
    const tmpFile = path.join(os.tmpdir(), `gamify-test-${Date.now()}.opus`);
    fs.writeFileSync(tmpFile, fullOgg);
    try {
      const fileMeta = readAudioFileMetadata(tmpFile);
      expect(fileMeta.album).toBe("Disco Inferno");
      expect(fileMeta.durationSecs).toBe(185);
      expect(fileMeta.hasEmbeddedCover).toBe(true);

      const fileCover = readAudioEmbeddedCover(tmpFile);
      expect(fileCover?.mime).toBe("image/jpeg");
      expect(fileCover?.data.length).toBe(bigJpeg.length);
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  it("parses FLAC STREAMINFO duration, VORBIS_COMMENT, and PICTURE blocks", () => {
    const streamInfo = Buffer.alloc(34);
    // sampleRate = 44100 (0xAC44), totalSamples = 44100 * 240 = 10584000
    const sr = 44100;
    const totalSamples = 44100 * 240;
    streamInfo[10] = (sr >> 12) & 0xff;
    streamInfo[11] = (sr >> 4) & 0xff;
    streamInfo[12] = ((sr & 0x0f) << 4) | 0x02;
    streamInfo[13] = 0x70; // bps bits + high 4 bits of totalSamples = 0
    streamInfo.writeUInt32BE(totalSamples, 14);

    const vc = buildVorbisComments(["TITLE=Nightcall", "ARTIST=Kavinsky", "ALBUM=OutRun", "TRACKNUMBER=1"]);
    const pic = buildFlacPictureBlock("image/png", FAKE_PNG);

    const makeBlock = (type: number, isLast: boolean, body: Buffer) => {
      const h = Buffer.alloc(4);
      h[0] = (isLast ? 0x80 : 0) | (type & 0x7f);
      h[1] = (body.length >> 16) & 0xff;
      h[2] = (body.length >> 8) & 0xff;
      h[3] = body.length & 0xff;
      return Buffer.concat([h, body]);
    };

    const flac = Buffer.concat([
      Buffer.from("fLaC", "ascii"),
      makeBlock(0, false, streamInfo),
      makeBlock(4, false, vc),
      makeBlock(6, true, pic),
    ]);

    const parsed = parseFlacBuffer(flac, true);
    expect(parsed.meta.title).toBe("Nightcall");
    expect(parsed.meta.artist).toBe("Kavinsky");
    expect(parsed.meta.album).toBe("OutRun");
    expect(parsed.meta.durationSecs).toBe(240);
    expect(parsed.meta.hasEmbeddedCover).toBe(true);
    expect(parsed.cover?.mime).toBe("image/png");
    expect(parsed.cover?.data.equals(FAKE_PNG)).toBe(true);
  });

  it("parses ID3v2.3 text frames and APIC embedded artwork", () => {
    const makeFrame = (id: string, body: Buffer) => {
      const h = Buffer.alloc(10);
      h.write(id, 0, "ascii");
      h.writeUInt32BE(body.length, 4);
      return Buffer.concat([h, body]);
    };
    const utf8Text = (s: string) => Buffer.concat([Buffer.from([3]), Buffer.from(s, "utf8")]);
    const apicBody = Buffer.concat([
      Buffer.from([0]),
      Buffer.from("image/jpeg\0", "ascii"),
      Buffer.from([3]),
      Buffer.from("cover\0", "ascii"),
      FAKE_JPEG,
    ]);

    const frames = Buffer.concat([
      makeFrame("TIT2", utf8Text("Boogie Wonderland")),
      makeFrame("TPE1", utf8Text("Earth, Wind & Fire")),
      makeFrame("TALB", utf8Text("I Am")),
      makeFrame("TRCK", utf8Text("5/9")),
      makeFrame("TYER", utf8Text("1979")),
      makeFrame("APIC", apicBody),
    ]);

    const header = Buffer.alloc(10);
    header.write("ID3", 0, "ascii");
    header[3] = 3; // v2.3
    header[4] = 0;
    header[5] = 0;
    const sz = frames.length;
    header[6] = (sz >> 21) & 0x7f;
    header[7] = (sz >> 14) & 0x7f;
    header[8] = (sz >> 7) & 0x7f;
    header[9] = sz & 0x7f;

    const parsed = parseId3v2Buffer(Buffer.concat([header, frames]), true);
    expect(parsed.meta.title).toBe("Boogie Wonderland");
    expect(parsed.meta.artist).toBe("Earth, Wind & Fire");
    expect(parsed.meta.album).toBe("I Am");
    expect(parsed.meta.trackNumber).toBe(5);
    expect(parsed.meta.year).toBe(1979);
    expect(parsed.meta.hasEmbeddedCover).toBe(true);
    expect(parsed.cover?.mime).toBe("image/jpeg");
    expect(parsed.cover?.data.equals(FAKE_JPEG)).toBe(true);
  });

  it("parses MP4/M4A ilst metadata atoms and covr artwork", () => {
    const atom = (type: string, body: Buffer) => {
      const h = Buffer.alloc(8);
      h.writeUInt32BE(8 + body.length, 0);
      h.write(type, 4, "latin1");
      return Buffer.concat([h, body]);
    };
    const dataAtom = (typeFlag: number, payload: Buffer) => {
      const h = Buffer.alloc(8);
      h.writeUInt32BE(typeFlag, 0);
      h.writeUInt32BE(0, 4);
      return atom("data", Buffer.concat([h, payload]));
    };

    const mvhd = Buffer.alloc(20);
    mvhd[0] = 0;
    mvhd.writeUInt32BE(1000, 12);
    mvhd.writeUInt32BE(215000, 16); // 215s

    const ilst = atom(
      "ilst",
      Buffer.concat([
        atom("\xa9nam", dataAtom(1, Buffer.from("Digital Love", "utf8"))),
        atom("\xa9ART", dataAtom(1, Buffer.from("Daft Punk", "utf8"))),
        atom("\xa9alb", dataAtom(1, Buffer.from("Discovery", "utf8"))),
        atom("\xa9day", dataAtom(1, Buffer.from("2001", "utf8"))),
        atom("covr", dataAtom(13, FAKE_JPEG)),
      ])
    );
    const meta = atom("meta", Buffer.concat([Buffer.alloc(4), ilst]));
    const udta = atom("udta", meta);
    const moov = atom("moov", Buffer.concat([atom("mvhd", mvhd), udta]));
    const mp4 = Buffer.concat([atom("ftyp", Buffer.from("M4A \x00\x00\x00\x00", "latin1")), moov]);

    const parsed = parseMp4Buffer(mp4, true);
    expect(parsed.meta.title).toBe("Digital Love");
    expect(parsed.meta.artist).toBe("Daft Punk");
    expect(parsed.meta.album).toBe("Discovery");
    expect(parsed.meta.year).toBe(2001);
    expect(parsed.meta.durationSecs).toBe(215);
    expect(parsed.meta.hasEmbeddedCover).toBe(true);
    expect(parsed.cover?.mime).toBe("image/jpeg");
    expect(parsed.cover?.data.equals(FAKE_JPEG)).toBe(true);
  });
});
