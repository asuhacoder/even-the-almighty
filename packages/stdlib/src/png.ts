import { crc32, deflate, inflate } from './deflate.ts';
import type { Gray4Image } from './types.ts';

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const ascii = new TextEncoder();

export interface RawImage {
  width: number;
  height: number;
  channels: 1 | 3 | 4;
  bitDepth?: 1 | 2 | 4 | 8;
  data: Uint8Array;
}

export interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function u32(n: number): number[] {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  out.set(u32(body.length), 0);
  out.set(ascii.encode(type), 4);
  out.set(body, 8);
  out.set(u32(crc32(out.subarray(4, 8 + body.length))), 8 + body.length);
  return out;
}

export function encodePng(image: RawImage): Uint8Array {
  const { width, height, channels, data } = image;
  const depth = image.bitDepth ?? 8;
  if (depth !== 8 && channels !== 1) throw new Error('encodePng: bit depths below 8 need 1 channel');
  if (data.length < width * height * channels) throw new Error('encodePng: data is shorter than width*height*channels');
  const rowBytes = Math.ceil((width * channels * depth) / 8);
  const raw = new Uint8Array((rowBytes + 1) * height);
  const perByte = 8 / depth;
  for (let y = 0; y < height; y++) {
    const row = y * (rowBytes + 1) + 1;
    if (depth === 8) raw.set(data.subarray(y * width * channels, (y + 1) * width * channels), row);
    else {
      const max = (1 << depth) - 1;
      for (let x = 0; x < width; x++) {
        const shift = 8 - depth * ((x % perByte) + 1);
        raw[row + Math.floor(x / perByte)]! |= (Math.min(max, data[y * width + x]!) & max) << shift;
      }
    }
  }
  const colorType = channels === 1 ? 0 : channels === 3 ? 2 : 6;
  const ihdr = new Uint8Array([...u32(width), ...u32(height), depth, colorType, 0, 0, 0]);
  const parts = [Uint8Array.from(SIGNATURE), chunk('IHDR', ihdr), chunk('IDAT', deflate(raw)), chunk('IEND', new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function encodeGray4Png(image: Gray4Image): Uint8Array {
  return encodePng({ width: image.width, height: image.height, channels: 1, bitDepth: 4, data: image.data });
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

export function decodePng(bytes: Uint8Array): DecodedImage {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('decodePng: not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = -1;
  let palette = new Uint8Array();
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  const dec = new TextDecoder();
  while (pos + 8 <= bytes.length) {
    const length = ((bytes[pos]! << 24) | (bytes[pos + 1]! << 16) | (bytes[pos + 2]! << 8) | bytes[pos + 3]!) >>> 0;
    const type = dec.decode(bytes.subarray(pos + 4, pos + 8));
    const body = bytes.subarray(pos + 8, pos + 8 + length);
    if (body.length !== length) throw new Error(`decodePng: truncated ${type} chunk`);
    pos += 12 + length;
    if (type === 'IHDR') {
      width = ((body[0]! << 24) | (body[1]! << 16) | (body[2]! << 8) | body[3]!) >>> 0;
      height = ((body[4]! << 24) | (body[5]! << 16) | (body[6]! << 8) | body[7]!) >>> 0;
      depth = body[8]!;
      colorType = body[9]!;
      if (body[12]) throw new Error('decodePng: interlaced PNGs are not supported');
      if (CHANNELS[colorType] === undefined) throw new Error(`decodePng: unknown color type ${colorType}`);
    } else if (type === 'PLTE') palette = body.slice();
    else if (type === 'tRNS') trns = body.slice();
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
  }
  if (!width || !height) throw new Error('decodePng: missing IHDR');
  const total = idat.reduce((n, c) => n + c.length, 0);
  const z = new Uint8Array(total);
  let o = 0;
  for (const c of idat) {
    z.set(c, o);
    o += c.length;
  }
  const raw = inflate(z);
  const channels = CHANNELS[colorType]!;
  const bitsPerPixel = channels * depth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  if (raw.length < (rowBytes + 1) * height) throw new Error('decodePng: image data too short');
  const pix = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)]!;
    const src = y * (rowBytes + 1) + 1;
    const row = y * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= bpp ? pix[row + x - bpp]! : 0;
      const b = y ? pix[row - rowBytes + x]! : 0;
      const c = x >= bpp && y ? pix[row - rowBytes + x - bpp]! : 0;
      const v = raw[src + x]!;
      const p = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? paeth(a, b, c) : -1;
      if (p < 0) throw new Error(`decodePng: bad filter type ${filter}`);
      pix[row + x] = (v + p) & 255;
    }
  }
  const sample = (y: number, i: number): number => {
    const row = y * rowBytes;
    if (depth === 8) return pix[row + i]!;
    if (depth === 16) return (pix[row + i * 2]! << 8) | pix[row + i * 2 + 1]!;
    const bit = i * depth;
    return (pix[row + (bit >> 3)]! >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
  };
  const max = (1 << depth) - 1;
  const to8 = (v: number) => (colorType === 3 ? v : Math.round((v * 255) / max));
  const key = (i: number) => (trns && trns.length >= i * 2 + 2 ? (trns[i * 2]! << 8) | trns[i * 2 + 1]! : -1);
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (k: number) => sample(y, x * channels + k);
      const o4 = (y * width + x) * 4;
      let r: number;
      let g: number;
      let b: number;
      let a = 255;
      if (colorType === 3) {
        const idx = s(0);
        if (idx * 3 + 2 >= palette.length) throw new Error('decodePng: palette index out of range');
        r = palette[idx * 3]!;
        g = palette[idx * 3 + 1]!;
        b = palette[idx * 3 + 2]!;
        if (trns && idx < trns.length) a = trns[idx]!;
      } else if (colorType === 0 || colorType === 4) {
        const v = s(0);
        r = g = b = to8(v);
        if (colorType === 4) a = to8(s(1));
        else if (v === key(0)) a = 0;
      } else {
        const rv = s(0);
        const gv = s(1);
        const bv = s(2);
        r = to8(rv);
        g = to8(gv);
        b = to8(bv);
        if (colorType === 6) a = to8(s(3));
        else if (rv === key(0) && gv === key(1) && bv === key(2)) a = 0;
      }
      rgba[o4] = r;
      rgba[o4 + 1] = g;
      rgba[o4 + 2] = b;
      rgba[o4 + 3] = a;
    }
  }
  return { width, height, rgba };
}
