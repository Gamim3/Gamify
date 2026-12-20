import { QrCode } from "lucide-react";
import { useMemo } from "react";

export interface QrMatrix {
  version: number;
  size: number;
  modules: Int8Array;
}

export interface QrCodeSvgProps {
  value: string;
  size?: number;
  label?: string;
  className?: string;
}

interface QrVersionSpec {
  version: number;
  totalCw: number;
  ecPerBlock: number;
  g1Blocks: number;
  g1DataCw: number;
  g2Blocks: number;
  g2DataCw: number;
  alignCenters: number[];
  remainderBits: number;
}

// ISO/IEC 18004 Versions 1..12 at Error Correction Level M
const QR_V1_TO_12_M: QrVersionSpec[] = [
  { version: 1, totalCw: 26, ecPerBlock: 10, g1Blocks: 1, g1DataCw: 16, g2Blocks: 0, g2DataCw: 0, alignCenters: [], remainderBits: 0 },
  { version: 2, totalCw: 44, ecPerBlock: 16, g1Blocks: 1, g1DataCw: 28, g2Blocks: 0, g2DataCw: 0, alignCenters: [6, 18], remainderBits: 7 },
  { version: 3, totalCw: 70, ecPerBlock: 26, g1Blocks: 1, g1DataCw: 44, g2Blocks: 0, g2DataCw: 0, alignCenters: [6, 22], remainderBits: 7 },
  { version: 4, totalCw: 100, ecPerBlock: 18, g1Blocks: 2, g1DataCw: 32, g2Blocks: 0, g2DataCw: 0, alignCenters: [6, 26], remainderBits: 7 },
  { version: 5, totalCw: 134, ecPerBlock: 24, g1Blocks: 2, g1DataCw: 43, g2Blocks: 0, g2DataCw: 0, alignCenters: [6, 30], remainderBits: 7 },
  { version: 6, totalCw: 172, ecPerBlock: 16, g1Blocks: 4, g1DataCw: 27, g2Blocks: 0, g2DataCw: 0, alignCenters: [6, 34], remainderBits: 7 },
  { version: 7, totalCw: 196, ecPerBlock: 18, g1Blocks: 4, g1DataCw: 31, g2Blocks: 0, g2DataCw: 0, alignCenters: [6, 22, 38], remainderBits: 0 },
  { version: 8, totalCw: 242, ecPerBlock: 22, g1Blocks: 2, g1DataCw: 38, g2Blocks: 2, g2DataCw: 39, alignCenters: [6, 24, 42], remainderBits: 0 },
  { version: 9, totalCw: 292, ecPerBlock: 22, g1Blocks: 3, g1DataCw: 36, g2Blocks: 2, g2DataCw: 37, alignCenters: [6, 26, 46], remainderBits: 0 },
  { version: 10, totalCw: 346, ecPerBlock: 26, g1Blocks: 4, g1DataCw: 43, g2Blocks: 1, g2DataCw: 44, alignCenters: [6, 28, 50], remainderBits: 0 },
  { version: 11, totalCw: 404, ecPerBlock: 30, g1Blocks: 1, g1DataCw: 50, g2Blocks: 4, g2DataCw: 51, alignCenters: [6, 30, 54], remainderBits: 0 },
  { version: 12, totalCw: 466, ecPerBlock: 22, g1Blocks: 6, g1DataCw: 36, g2Blocks: 2, g2DataCw: 37, alignCenters: [6, 32, 58], remainderBits: 0 },
];

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const work = new Uint8Array(data.length + ecCount);
  work.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = work[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        work[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return work.slice(data.length);
}

function computeFormatBitsM(maskId: number): number {
  // EC Level M = 0b00
  const data = maskId & 0x07;
  let rem = data << 10;
  for (let bit = 14; bit >= 10; bit--) {
    if ((rem >> bit) & 1) {
      rem ^= 0x537 << (bit - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let bit = 17; bit >= 12; bit--) {
    if ((rem >> bit) & 1) {
      rem ^= 0x1f25 << (bit - 12);
    }
  }
  return (version << 12) | rem;
}

function pushBits(out: number[], value: number, bitCount: number): void {
  for (let i = bitCount - 1; i >= 0; i--) {
    out.push((value >> i) & 1);
  }
}

function maskMatches(maskId: number, r: number, c: number): boolean {
  switch (maskId) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function evaluatePenalty(modules: Int8Array, size: number): number {
  let penalty = 0;

  // N1: 5+ consecutive modules in row or column
  for (let r = 0; r < size; r++) {
    let runVal = modules[r * size];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      const v = modules[r * size + c];
      if (v === runVal) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runVal = v;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  for (let c = 0; c < size; c++) {
    let runVal = modules[c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      const v = modules[r * size + c];
      if (v === runVal) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runVal = v;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // N2: 2x2 uniform blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r * size + c];
      if (
        v === modules[r * size + (c + 1)] &&
        v === modules[(r + 1) * size + c] &&
        v === modules[(r + 1) * size + (c + 1)]
      ) {
        penalty += 3;
      }
    }
  }

  // N3: 1011101 with 4 light modules before or after
  const matchesPattern = (line: number[], idx: number): boolean => {
    const pat = [1, 0, 1, 1, 1, 0, 1];
    for (let k = 0; k < 7; k++) {
      if (line[idx + k] !== pat[k]) return false;
    }
    const leftClear =
      idx >= 4 &&
      line[idx - 1] === 0 &&
      line[idx - 2] === 0 &&
      line[idx - 3] === 0 &&
      line[idx - 4] === 0;
    const rightClear =
      idx + 10 < line.length &&
      line[idx + 7] === 0 &&
      line[idx + 8] === 0 &&
      line[idx + 9] === 0 &&
      line[idx + 10] === 0;
    return leftClear || rightClear;
  };

  const lineBuf = new Array<number>(size);
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) lineBuf[c] = modules[r * size + c];
    for (let c = 0; c <= size - 7; c++) {
      if (matchesPattern(lineBuf, c)) penalty += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) lineBuf[r] = modules[r * size + c];
    for (let r = 0; r <= size - 7; r++) {
      if (matchesPattern(lineBuf, r)) penalty += 40;
    }
  }

  // N4: balance of dark modules vs 50%
  let darkCount = 0;
  for (let i = 0; i < modules.length; i++) {
    if (modules[i] === 1) darkCount += 1;
  }
  const pct = (darkCount * 100) / (size * size);
  const prev5 = Math.floor(Math.abs(pct - 50) / 5);
  penalty += prev5 * 10;

  return penalty;
}

export function encodeQrMatrix(text: string): QrMatrix {
  if (!text) {
    throw new Error("QR payload cannot be empty");
  }
  const bytes = new TextEncoder().encode(text);

  let spec: QrVersionSpec | undefined;
  for (const candidate of QR_V1_TO_12_M) {
    const totalDataCw =
      candidate.g1Blocks * candidate.g1DataCw +
      candidate.g2Blocks * candidate.g2DataCw;
    const countBits = candidate.version <= 9 ? 8 : 16;
    const requiredBits = 4 + countBits + bytes.length * 8;
    if (requiredBits <= totalDataCw * 8) {
      spec = candidate;
      break;
    }
  }

  if (!spec) {
    throw new Error("QR payload exceeds Version 12-M capacity (287 bytes)");
  }

  const totalDataCw =
    spec.g1Blocks * spec.g1DataCw + spec.g2Blocks * spec.g2DataCw;
  const countBits = spec.version <= 9 ? 8 : 16;
  const bits: number[] = [];

  // Byte mode indicator 0100
  pushBits(bits, 0b0100, 4);
  pushBits(bits, bytes.length, countBits);
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bits, bytes[i], 8);
  }

  const maxDataBits = totalDataCw * 8;
  const terminatorLen = Math.min(4, maxDataBits - bits.length);
  for (let i = 0; i < terminatorLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (bits.length < maxDataBits) {
    pushBits(bits, padBytes[padIdx % 2], 8);
    padIdx += 1;
  }

  const dataCw = new Uint8Array(totalDataCw);
  for (let i = 0; i < totalDataCw; i++) {
    let val = 0;
    for (let b = 0; b < 8; b++) {
      val = (val << 1) | bits[i * 8 + b];
    }
    dataCw[i] = val;
  }

  // Split into RS blocks
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < spec.g1Blocks; i++) {
    const blk = dataCw.slice(offset, offset + spec.g1DataCw);
    offset += spec.g1DataCw;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEc(blk, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.g2Blocks; i++) {
    const blk = dataCw.slice(offset, offset + spec.g2DataCw);
    offset += spec.g2DataCw;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEc(blk, spec.ecPerBlock));
  }

  // Interleave codewords
  const finalBits: number[] = [];
  const maxDataLen = Math.max(spec.g1DataCw, spec.g2DataCw);
  for (let col = 0; col < maxDataLen; col++) {
    for (const blk of dataBlocks) {
      if (col < blk.length) {
        pushBits(finalBits, blk[col], 8);
      }
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (const ec of ecBlocks) {
      pushBits(finalBits, ec[col], 8);
    }
  }
  for (let i = 0; i < spec.remainderBits; i++) {
    finalBits.push(0);
  }

  const size = 17 + 4 * spec.version;
  const baseModules = new Int8Array(size * size);
  const isFunction = new Uint8Array(size * size);

  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    baseModules[r * size + c] = dark ? 1 : 0;
    isFunction[r * size + c] = 1;
  };

  // Finder patterns + 1-module white separator
  const placeFinder = (topR: number, leftC: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = topR + dr;
        const c = leftC + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onOuterRing = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFn(r, c, inOuter && (onOuterRing || inInner));
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = spec.alignCenters;
  for (const cr of centers) {
    for (const cc of centers) {
      const overlapsFinder =
        (cr <= 8 && cc <= 8) ||
        (cr <= 8 && cc >= size - 9) ||
        (cr >= size - 9 && cc <= 8);
      if (overlapsFinder) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark =
            Math.max(Math.abs(dr), Math.abs(dc)) === 2 ||
            (dr === 0 && dc === 0);
          setFn(cr + dr, cc + dc, dark);
        }
      }
    }
  }

  // Dark module
  setFn(4 * spec.version + 9, 8, true);

  // Reserve format info cells
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      isFunction[8 * size + i] = 1;
      isFunction[i * size + 8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    isFunction[8 * size + (size - 1 - i)] = 1;
  }
  for (let i = 0; i < 7; i++) {
    isFunction[(size - 1 - i) * size + 8] = 1;
  }

  // Version info (versions >= 7)
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vBits >> i) & 1);
      const a = Math.floor(i / 3);
      const b = (i % 3) + size - 11;
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  // Place data bits in 2-column zig-zag
  let bitIdx = 0;
  let upward = true;
  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol -= 1;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = rightCol - dc;
        if (isFunction[r * size + c]) continue;
        const bit = bitIdx < finalBits.length ? finalBits[bitIdx] : 0;
        bitIdx += 1;
        baseModules[r * size + c] = bit;
      }
    }
    upward = !upward;
  }

  // Evaluate all 8 mask candidates and pick lowest penalty
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules = new Int8Array(baseModules);

  for (let maskId = 0; maskId < 8; maskId++) {
    const candidate = new Int8Array(baseModules);
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunction[r * size + c] && maskMatches(maskId, r, c)) {
          candidate[r * size + c] ^= 1;
        }
      }
    }

    const fmt = computeFormatBitsM(maskId);
    // Copy 1 (around top-left)
    for (let i = 0; i <= 5; i++) {
      candidate[8 * size + i] = (fmt >> (14 - i)) & 1;
    }
    candidate[8 * size + 7] = (fmt >> 8) & 1;
    candidate[8 * size + 8] = (fmt >> 7) & 1;
    candidate[7 * size + 8] = (fmt >> 6) & 1;
    for (let i = 0; i <= 5; i++) {
      candidate[(5 - i) * size + 8] = (fmt >> (5 - i)) & 1;
    }
    // Copy 2 (bottom-left & top-right)
    for (let i = 0; i <= 6; i++) {
      candidate[(size - 1 - i) * size + 8] = (fmt >> (14 - i)) & 1;
    }
    for (let i = 0; i <= 7; i++) {
      candidate[8 * size + (size - 8 + i)] = (fmt >> (7 - i)) & 1;
    }

    const pen = evaluatePenalty(candidate, size);
    if (pen < bestPenalty) {
      bestPenalty = pen;
      bestMask = maskId;
      bestModules = candidate;
    }
  }

  void bestMask;

  return {
    version: spec.version,
    size,
    modules: bestModules,
  };
}

function buildQrSvgPath(matrix: QrMatrix, quietZone: number): string {
  const parts: string[] = [];
  const { size, modules } = matrix;
  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (modules[r * size + c] === 1) {
        const start = c;
        while (c < size && modules[r * size + c] === 1) {
          c += 1;
        }
        const width = c - start;
        parts.push(`M${start + quietZone} ${r + quietZone}h${width}v1h-${width}z`);
      } else {
        c += 1;
      }
    }
  }
  return parts.join("");
}

export function QrCodeSvg({
  value,
  size = 168,
  label = "Jam invite QR code",
  className = "",
}: QrCodeSvgProps) {
  const sizePx = Math.max(96, Math.round(size));
  const quietZone = 4;

  const encoded = useMemo(() => {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      const matrix = encodeQrMatrix(trimmed);
      const total = matrix.size + quietZone * 2;
      const pathD = buildQrSvgPath(matrix, quietZone);
      return { matrix, total, pathD };
    } catch {
      return null;
    }
  }, [value]);

  if (!encoded) {
    return (
      <div
        role="img"
        aria-label="QR payload unavailable"
        style={{ width: sizePx, height: sizePx }}
        className={`glass-card flex flex-col items-center justify-center gap-2 rounded-2xl border border-amber-400/25 bg-amber-500/[0.08] p-3 text-center text-amber-200 ${className}`}
      >
        <QrCode className="h-8 w-8 text-amber-300" />
        <span className="text-[11px] font-medium leading-tight">
          QR payload unavailable
        </span>
      </div>
    );
  }

  return (
    <div
      className={`inline-flex flex-col items-center rounded-2xl border border-violet-400/25 bg-white/[0.04] p-2.5 shadow-lg shadow-black/30 ${className}`}
    >
      <svg
        width={sizePx}
        height={sizePx}
        viewBox={`0 0 ${encoded.total} ${encoded.total}`}
        role="img"
        aria-label={label}
        data-qr-version={encoded.matrix.version}
        data-qr-modules={encoded.matrix.size}
        className="block rounded-lg bg-[#f8fafc]"
      >
        <rect
          width={encoded.total}
          height={encoded.total}
          fill="#f8fafc"
        />
        <path
          d={encoded.pathD}
          fill="#0e0f15"
          shapeRendering="crispEdges"
        />
      </svg>
    </div>
  );
}
