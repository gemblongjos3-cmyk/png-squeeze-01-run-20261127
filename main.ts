// png-squeeze-01: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
// One program, one run over 8 instances, fixed work (no clock, no randomness):
//   decode the stored input PNG -> analyse the pixels -> try every colour type
//   that holds the image exactly (palette / grey / grey+alpha / RGB / RGBA,
//   plus RGB or grey with a single transparent key) -> for each, try every
//   filter shape (each row unfiltered, each row one fixed filter, each row its
//   own filter by least absolute error, each row its own filter by brute force
//   against the 32 KiB before it) -> screen the candidates with zlib level 6,
//   write the winner with zlib level 9 under the strategies that fit the data.
// Everything here is written from the PNG spec and Node's standard library.
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG writing
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOf(chunks: Uint8Array[]): Uint8Array {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  let size = sig.length;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  let at = 0;
  out.set(sig, at);
  at += sig.length;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---------------------------------------------------------------- PNG reading
function decodePng(bytes: Uint8Array): { rgba: Uint8Array; width: number; height: number } {
  if (bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) throw new Error('not a PNG');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  const idat: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.length);
      width = v.getUint32(0);
      height = v.getUint32(4);
      colourType = data[9];
      if (data[8] !== 8 || colourType !== 6) throw new Error('expected 8-bit RGBA input');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  let total = 0;
  for (const d of idat) total += d.length;
  const z = new Uint8Array(total);
  let off = 0;
  for (const d of idat) {
    z.set(d, off);
    off += d.length;
  }
  const raw = inflateSync(z);
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? rgba.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? row[x - 4] : 0;
      const up = prev ? prev[x] : 0;
      const upLeft = prev && x >= 4 ? prev[x - 4] : 0;
      let v = raw[rp + x];
      if (filter === 1) v = (v + left) & 0xff;
      else if (filter === 2) v = (v + up) & 0xff;
      else if (filter === 3) v = (v + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(left, up, upLeft)) & 0xff;
      row[x] = v;
    }
    rp += stride;
  }
  return { rgba, width, height };
}

function paeth(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

// ---------------------------------------------------------------- filtering
// Filter one row with `type` into `out`; return the sum of |signed byte|.
function filterRowInto(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): number {
  const n = cur.length;
  let sum = 0;
  if (type === 0) {
    out.set(cur);
    for (let i = 0; i < n; i++) {
      const s = cur[i] >= 128 ? cur[i] - 256 : cur[i];
      sum += s < 0 ? -s : s;
    }
    return sum;
  }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else pred = paeth(left, up, upLeft);
    const v = (cur[x] - pred) & 0xff;
    out[x] = v;
    const s = v >= 128 ? v - 256 : v;
    sum += s < 0 ? -s : s;
  }
  return sum;
}

// One fixed filter for every row.
function filterFixed(samples: Uint8Array, width: number, height: number, bpp: number, type: number): Uint8Array {
  const rowBytes = width * bpp;
  const out = new Uint8Array(height * (rowBytes + 1));
  let op = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? samples.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    out[op++] = type;
    filterRowInto(type, cur, prev, bpp, out.subarray(op, op + rowBytes));
    op += rowBytes;
  }
  return out;
}

// Each row its own filter by least absolute error.
function filterMinSum(samples: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const rowBytes = width * bpp;
  const out = new Uint8Array(height * (rowBytes + 1));
  const scratch = new Uint8Array(rowBytes);
  let op = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? samples.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    let bestType = 0;
    let bestSum = Infinity;
    let bestRow: Uint8Array | null = null;
    for (let t = 0; t < 5; t++) {
      const sum = filterRowInto(t, cur, prev, bpp, scratch);
      if (sum < bestSum) {
        bestSum = sum;
        bestType = t;
        bestRow = scratch.slice();
      }
      if (sum === 0) break;
    }
    out[op++] = bestType;
    out.set(bestRow!, op);
    op += rowBytes;
  }
  return out;
}

// Each row its own filter by brute force: every filter's row, compressed by
// zlib level 6 with the 32 KiB already written as its dictionary, smallest kept.
function filterBrute(samples: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const rowBytes = width * bpp;
  const out = new Uint8Array(height * (rowBytes + 1));
  const scratch = new Uint8Array(rowBytes);
  const trial = new Uint8Array(rowBytes + 1);
  let op = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? samples.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    const dict = out.subarray(Math.max(0, op - 32768), op);
    let bestType = 0;
    let bestLen = Infinity;
    let bestRow: Uint8Array | null = null;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, scratch);
      trial[0] = t;
      trial.set(scratch, 1);
      const len = deflateSync(trial, { level: 6, dictionary: dict }).length;
      if (len < bestLen) {
        bestLen = len;
        bestType = t;
        bestRow = scratch.slice();
      }
    }
    out[op++] = bestType;
    out.set(bestRow!, op);
    op += rowBytes;
  }
  return out;
}

// ---------------------------------------------------------------- encodings
type Cand = {
  type: number;
  samples: Uint8Array;
  bpp: number;
  plte?: Uint8Array;
  trns?: Uint8Array | null;
};

function toPalette(rgba: Uint8Array, order: 'first' | 'count' | 'luma'): Cand {
  const counts = new Map<number, number>();
  const n = rgba.length / 4;
  for (let i = 0; i < n; i++) {
    const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const colors = [...counts.keys()];
  const lum = (c: number) => 0.299 * ((c >>> 24) & 0xff) + 0.587 * ((c >>> 16) & 0xff) + 0.114 * ((c >>> 8) & 0xff);
  colors.sort((a, b) => {
    const ta = (a & 0xff) === 255 ? 1 : 0;
    const tb = (b & 0xff) === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && (a & 0xff) !== (b & 0xff)) return (a & 0xff) - (b & 0xff);
    if (order === 'luma') return lum(a) - lum(b) || a - b;
    if (order === 'count') return counts.get(b)! - counts.get(a)! || a - b;
    return a - b;
  });
  // 'first' order above sorts by key; restore first-appearance order instead.
  if (order === 'first') {
    const firstSeen = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
      if (!firstSeen.has(key)) firstSeen.set(key, i);
    }
    colors.sort((a, b) => firstSeen.get(a)! - firstSeen.get(b)!);
  }
  const index = new Map<number, number>();
  colors.forEach((c, i) => index.set(c, i));
  const samples = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
    samples[i] = index.get(key)!;
  }
  const plte = new Uint8Array(colors.length * 3);
  const alphas = new Uint8Array(colors.length);
  colors.forEach((c, i) => {
    plte[i * 3] = (c >>> 24) & 0xff;
    plte[i * 3 + 1] = (c >>> 16) & 0xff;
    plte[i * 3 + 2] = (c >>> 8) & 0xff;
    alphas[i] = c & 0xff;
  });
  let lastNonOpaque = -1;
  for (let i = 0; i < alphas.length; i++) if (alphas[i] !== 255) lastNonOpaque = i;
  const trns = lastNonOpaque >= 0 ? alphas.subarray(0, lastNonOpaque + 1) : null;
  return { type: 3, samples, bpp: 1, plte, trns };
}

function toGrey(rgba: Uint8Array, withAlpha: boolean): Uint8Array {
  const n = rgba.length / 4;
  const out = new Uint8Array(withAlpha ? n * 2 : n);
  for (let i = 0; i < n; i++) {
    if (withAlpha) {
      out[i * 2] = rgba[i * 4];
      out[i * 2 + 1] = rgba[i * 4 + 3];
    } else {
      out[i] = rgba[i * 4];
    }
  }
  return out;
}

function toRgb(rgba: Uint8Array): Uint8Array {
  const n = rgba.length / 4;
  const out = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    out[i * 3] = rgba[i * 4];
    out[i * 3 + 1] = rgba[i * 4 + 1];
    out[i * 3 + 2] = rgba[i * 4 + 2];
  }
  return out;
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every non-opaque pixel is alpha 0 of that exact value, and no
// opaque pixel uses it. Returns the value (grey byte, or 0xRRGGBB) or null.
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  const n = rgba.length / 4;
  let key = -1;
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[i * 4] : (rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let i = 0; i < n; i++) {
    if (rgba[i * 4 + 3] !== 255) continue;
    const v = grey ? rgba[i * 4] : (rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2];
    if (v === key) return null;
  }
  return key;
}

function trnsKeyBytes(key: number, grey: boolean): Uint8Array {
  if (grey) {
    const d = new Uint8Array(2);
    new DataView(d.buffer).setUint16(0, key);
    return d;
  }
  const d = new Uint8Array(6);
  const v = new DataView(d.buffer);
  v.setUint16(0, (key >>> 16) & 0xff);
  v.setUint16(2, (key >>> 8) & 0xff);
  v.setUint16(4, key & 0xff);
  return d;
}

// ---------------------------------------------------------------- per image
function compressOne(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const n = width * height;
  let unique = 0;
  const seen = new Set<number>();
  let allOpaque = true;
  let allGrey = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (unique <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!seen.has(key)) {
        seen.add(key);
        unique++;
      }
    }
  }

  const cands: Cand[] = [];
  if (unique <= 256) {
    cands.push(toPalette(rgba, 'first'));
    cands.push(toPalette(rgba, 'count'));
    cands.push(toPalette(rgba, 'luma'));
  }
  const key = transparentKey(rgba, allGrey);
  if (allGrey) {
    cands.push({ type: 0, samples: toGrey(rgba, false), bpp: 1, trns: key !== null ? trnsKeyBytes(key, true) : null });
    if (!allOpaque && key === null) cands.push({ type: 4, samples: toGrey(rgba, true), bpp: 2 });
  } else if (allOpaque) {
    cands.push({ type: 2, samples: toRgb(rgba), bpp: 3 });
  } else {
    if (key !== null) cands.push({ type: 2, samples: toRgb(rgba), bpp: 3, trns: trnsKeyBytes(key, false) });
    cands.push({ type: 6, samples: rgba, bpp: 4 });
  }

  let best: Uint8Array | null = null;
  for (const c of cands) {
    // Screen the filter shapes at level 6, then write the winner at level 9.
    const variants: Uint8Array[] = [];
    for (let t = 0; t < 5; t++) variants.push(filterFixed(c.samples, width, height, c.bpp, t));
    variants.push(filterMinSum(c.samples, width, height, c.bpp));
    variants.push(filterBrute(c.samples, width, height, c.bpp));
    let winner: Uint8Array | null = null;
    let winnerLen = Infinity;
    for (const v of variants) {
      const len = deflateSync(v, { level: 6 }).length;
      if (len < winnerLen) {
        winnerLen = len;
        winner = v;
      }
    }
    const strategies = c.bpp === 1 ? [0, 1, 3] : [0, 1];
    for (const strategy of strategies) {
      const comp = deflateSync(winner!, { level: 9, strategy });
      const chunks: Uint8Array[] = [chunk('IHDR', ihdr(width, height, c.type))];
      if (c.plte) chunks.push(chunk('PLTE', c.plte));
      if (c.trns) chunks.push(chunk('tRNS', c.trns));
      chunks.push(chunk('IDAT', comp));
      chunks.push(chunk('IEND', new Uint8Array(0)));
      const file = pngOf(chunks);
      if (!best || file.length < best.length) best = file;
    }
  }
  return best!;
}

// ---------------------------------------------------------------- driver
for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), compressOne(image.rgba, image.width, image.height));
}
