import type { DecodedImage } from './png.ts';

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

const COS = (() => {
  const t = new Float64Array(64);
  for (let x = 0; x < 8; x++) for (let u = 0; u < 8; u++) t[x * 8 + u] = ((u ? 1 : Math.SQRT1_2) * Math.cos(((2 * x + 1) * u * Math.PI) / 16)) / 2;
  return t;
})();

interface Huffman {
  counts: Uint8Array;
  symbols: Uint8Array;
}

interface Component {
  id: number;
  h: number;
  v: number;
  tq: number;
  td: number;
  ta: number;
  pred: number;
  stride: number;
  pixels: Uint8Array;
}

function idctBlock(coef: Float64Array, out: Uint8Array, offset: number, stride: number): void {
  const tmp = new Float64Array(64);
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let u = 0; u < 8; u++) s += COS[x * 8 + u]! * coef[y * 8 + u]!;
      tmp[y * 8 + x] = s;
    }
  }
  for (let x = 0; x < 8; x++) {
    for (let y = 0; y < 8; y++) {
      let s = 0;
      for (let v = 0; v < 8; v++) s += COS[y * 8 + v]! * tmp[v * 8 + x]!;
      out[offset + y * stride + x] = Math.max(0, Math.min(255, Math.round(s + 128)));
    }
  }
}

export function decodeJpeg(bytes: Uint8Array): DecodedImage {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('decodeJpeg: not a JPEG');
  const qt: Uint16Array[] = [];
  const dc: Huffman[] = [];
  const ac: Huffman[] = [];
  let comps: Component[] = [];
  let width = 0;
  let height = 0;
  let hmax = 1;
  let vmax = 1;
  let restart = 0;
  let pos = 2;
  const u16 = (p: number) => (bytes[p]! << 8) | bytes[p + 1]!;

  const decodeScan = (scan: Component[]): void => {
    let bitBuf = 0;
    let bitCnt = 0;
    const bit = (): number => {
      if (bitCnt === 0) {
        let b = bytes[pos] ?? 0;
        if (b === 0xff) {
          const next = bytes[pos + 1] ?? 0;
          if (next === 0) pos += 2;
          else b = 0;
        } else pos++;
        bitBuf = b;
        bitCnt = 8;
      }
      bitCnt--;
      return (bitBuf >> bitCnt) & 1;
    };
    const receive = (n: number): number => {
      let v = 0;
      for (let i = 0; i < n; i++) v = (v << 1) | bit();
      return v;
    };
    const extend = (v: number, n: number) => (n && v < 1 << (n - 1) ? v - (1 << n) + 1 : v);
    const decode = (h: Huffman | undefined): number => {
      if (!h) throw new Error('decodeJpeg: missing Huffman table');
      let code = 0;
      let first = 0;
      let index = 0;
      for (let l = 1; l <= 16; l++) {
        code |= bit();
        const count = h.counts[l]!;
        if (code - count < first) return h.symbols[index + code - first]!;
        index += count;
        first = (first + count) << 1;
        code <<= 1;
      }
      throw new Error('decodeJpeg: bad Huffman code');
    };
    const coef = new Float64Array(64);
    const block = (c: Component, bx: number, by: number): void => {
      const q = qt[c.tq];
      if (!q) throw new Error('decodeJpeg: missing quantization table');
      coef.fill(0);
      const t = decode(dc[c.td]);
      c.pred += t ? extend(receive(t), t) : 0;
      coef[0] = c.pred * q[0]!;
      for (let k = 1; k < 64; ) {
        const rs = decode(ac[c.ta]);
        const s = rs & 15;
        const r = rs >> 4;
        if (!s) {
          if (r !== 15) break;
          k += 16;
          continue;
        }
        k += r;
        if (k > 63) break;
        coef[ZIGZAG[k]!] = extend(receive(s), s) * q[k]!;
        k++;
      }
      idctBlock(coef, c.pixels, by * 8 * c.stride + bx * 8, c.stride);
    };
    const single = scan.length === 1;
    const first = scan[0]!;
    const mcusX = single ? Math.ceil(Math.ceil((width * first.h) / hmax) / 8) : Math.ceil(width / (8 * hmax));
    const mcusY = single ? Math.ceil(Math.ceil((height * first.v) / vmax) / 8) : Math.ceil(height / (8 * vmax));
    let todo = restart || mcusX * mcusY;
    for (let m = 0; m < mcusX * mcusY; m++) {
      if (todo === 0) {
        bitCnt = 0;
        while (pos + 1 < bytes.length && !(bytes[pos] === 0xff && bytes[pos + 1]! >= 0xd0 && bytes[pos + 1]! <= 0xd7)) pos++;
        pos += 2;
        for (const c of scan) c.pred = 0;
        todo = restart;
      }
      todo--;
      const mx = m % mcusX;
      const my = Math.floor(m / mcusX);
      if (single) block(first, mx, my);
      else for (const c of scan) for (let v = 0; v < c.v; v++) for (let h = 0; h < c.h; h++) block(c, mx * c.h + h, my * c.v + v);
    }
    while (pos + 1 < bytes.length && !(bytes[pos] === 0xff && bytes[pos + 1] !== 0 && !(bytes[pos + 1]! >= 0xd0 && bytes[pos + 1]! <= 0xd7))) pos++;
  };

  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) {
      pos++;
      continue;
    }
    const marker = bytes[pos + 1]!;
    pos += 2;
    if (marker === 0xd8 || marker === 0xff || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      if (marker === 0xff) pos--;
      continue;
    }
    if (marker === 0xd9) break;
    const len = u16(pos);
    const end = pos + len;
    let p = pos + 2;
    if (marker === 0xdb) {
      while (p < end) {
        const pq = bytes[p]! >> 4;
        const tq = bytes[p]! & 15;
        p++;
        const table = new Uint16Array(64);
        for (let i = 0; i < 64; i++, p += pq ? 2 : 1) table[i] = pq ? u16(p) : bytes[p]!;
        qt[tq] = table;
      }
    } else if (marker === 0xc4) {
      while (p < end) {
        const tc = bytes[p]! >> 4;
        const th = bytes[p]! & 15;
        const counts = new Uint8Array(17);
        let n = 0;
        for (let i = 1; i <= 16; i++) n += counts[i] = bytes[p + i]!;
        const table = { counts, symbols: bytes.slice(p + 17, p + 17 + n) };
        (tc ? ac : dc)[th] = table;
        p += 17 + n;
      }
    } else if (marker === 0xc0 || marker === 0xc1) {
      if (bytes[p] !== 8) throw new Error('decodeJpeg: only 8-bit precision is supported');
      height = u16(p + 1);
      width = u16(p + 3);
      const n = bytes[p + 5]!;
      if (n !== 1 && n !== 3) throw new Error(`decodeJpeg: ${n} components not supported`);
      comps = [];
      for (let i = 0; i < n; i++) {
        const b = p + 6 + i * 3;
        comps.push({ id: bytes[b]!, h: bytes[b + 1]! >> 4, v: bytes[b + 1]! & 15, tq: bytes[b + 2]!, td: 0, ta: 0, pred: 0, stride: 0, pixels: new Uint8Array() });
      }
      hmax = Math.max(...comps.map((c) => c.h));
      vmax = Math.max(...comps.map((c) => c.v));
      for (const c of comps) {
        c.stride = Math.ceil(width / (8 * hmax)) * c.h * 8;
        c.pixels = new Uint8Array(c.stride * Math.ceil(height / (8 * vmax)) * c.v * 8);
      }
    } else if (marker === 0xc2 || marker === 0xc6 || marker === 0xca) throw new Error('decodeJpeg: progressive JPEG is not supported');
    else if (marker >= 0xc3 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) throw new Error('decodeJpeg: only baseline JPEG is supported');
    else if (marker === 0xdd) restart = u16(p);
    else if (marker === 0xda) {
      if (!comps.length) throw new Error('decodeJpeg: scan before frame header');
      const ns = bytes[p]!;
      const scan: Component[] = [];
      for (let i = 0; i < ns; i++) {
        const c = comps.find((k) => k.id === bytes[p + 1 + i * 2]);
        if (!c) throw new Error('decodeJpeg: scan references unknown component');
        c.td = bytes[p + 2 + i * 2]! >> 4;
        c.ta = bytes[p + 2 + i * 2]! & 15;
        c.pred = 0;
        scan.push(c);
      }
      pos = end;
      decodeScan(scan);
      continue;
    }
    pos = end;
  }
  if (!width || !height || !comps.length) throw new Error('decodeJpeg: missing frame');
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (c: Component) => c.pixels[Math.floor((y * c.v) / vmax) * c.stride + Math.floor((x * c.h) / hmax)]!;
      const o = (y * width + x) * 4;
      const Y = at(comps[0]!);
      if (comps.length === 1) rgba[o] = rgba[o + 1] = rgba[o + 2] = Y;
      else {
        const cb = at(comps[1]!) - 128;
        const cr = at(comps[2]!) - 128;
        rgba[o] = Math.max(0, Math.min(255, Math.round(Y + 1.402 * cr)));
        rgba[o + 1] = Math.max(0, Math.min(255, Math.round(Y - 0.344136 * cb - 0.714136 * cr)));
        rgba[o + 2] = Math.max(0, Math.min(255, Math.round(Y + 1.772 * cb)));
      }
      rgba[o + 3] = 255;
    }
  }
  return { width, height, rgba };
}
