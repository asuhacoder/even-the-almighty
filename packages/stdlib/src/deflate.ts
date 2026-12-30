const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array, seed = 0): number {
  let c = ~seed >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 255]! ^ (c >>> 8);
  return ~c >>> 0;
}

export function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i]!;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface Huffman {
  counts: Uint16Array;
  symbols: Uint16Array;
}

function buildHuffman(lengths: ArrayLike<number>): Huffman {
  const counts = new Uint16Array(16);
  for (let i = 0; i < lengths.length; i++) counts[lengths[i]!]!++;
  counts[0] = 0;
  const offs = new Uint16Array(16);
  for (let i = 1; i < 16; i++) offs[i] = offs[i - 1]! + counts[i - 1]!;
  const symbols = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) symbols[offs[lengths[i]!]!++] = i;
  return { counts, symbols };
}

const FIXED_LIT = buildHuffman(Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8)));
const FIXED_DIST = buildHuffman(new Array<number>(30).fill(5));

export function inflate(zlib: Uint8Array): Uint8Array {
  if (zlib.length < 6 || (zlib[0]! & 15) !== 8 || ((zlib[0]! << 8) | zlib[1]!) % 31 !== 0) throw new Error('inflate: not a zlib stream');
  if (zlib[1]! & 32) throw new Error('inflate: preset dictionary not supported');
  let pos = 2;
  let bitBuf = 0;
  let bitCnt = 0;
  let out = new Uint8Array(Math.max(1024, zlib.length * 4));
  let len = 0;
  const ensure = (n: number) => {
    if (len + n <= out.length) return;
    const next = new Uint8Array(Math.max(out.length * 2, len + n));
    next.set(out.subarray(0, len));
    out = next;
  };
  const bits = (n: number): number => {
    while (bitCnt < n) {
      if (pos >= zlib.length) throw new Error('inflate: unexpected end of data');
      bitBuf |= zlib[pos++]! << bitCnt;
      bitCnt += 8;
    }
    const v = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCnt -= n;
    return v;
  };
  const decode = (h: Huffman): number => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let l = 1; l < 16; l++) {
      code |= bits(1);
      const count = h.counts[l]!;
      if (code - count < first) return h.symbols[index + code - first]!;
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error('inflate: bad Huffman code');
  };
  let final = 0;
  while (!final) {
    final = bits(1);
    const type = bits(2);
    if (type === 0) {
      bitBuf = 0;
      bitCnt = 0;
      if (pos + 4 > zlib.length) throw new Error('inflate: unexpected end of data');
      const n = zlib[pos]! | (zlib[pos + 1]! << 8);
      if ((n ^ (zlib[pos + 2]! | (zlib[pos + 3]! << 8))) !== 0xffff) throw new Error('inflate: bad stored block length');
      pos += 4;
      if (pos + n > zlib.length) throw new Error('inflate: unexpected end of data');
      ensure(n);
      out.set(zlib.subarray(pos, pos + n), len);
      len += n;
      pos += n;
      continue;
    }
    if (type === 3) throw new Error('inflate: invalid block type');
    let lit = FIXED_LIT;
    let dist = FIXED_DIST;
    if (type === 2) {
      const hlit = bits(5) + 257;
      const hdist = bits(5) + 1;
      const hclen = bits(4) + 4;
      const clLens = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]!] = bits(3);
      const cl = buildHuffman(clLens);
      const lens = new Uint8Array(hlit + hdist);
      for (let i = 0; i < hlit + hdist; ) {
        const sym = decode(cl);
        if (sym < 16) lens[i++] = sym;
        else {
          const [rep, val] = sym === 16 ? [3 + bits(2), i ? lens[i - 1]! : -1] : sym === 17 ? [3 + bits(3), 0] : [11 + bits(7), 0];
          if (val < 0 || i + rep > hlit + hdist) throw new Error('inflate: bad code lengths');
          lens.fill(val, i, i + rep);
          i += rep;
        }
      }
      lit = buildHuffman(lens.subarray(0, hlit));
      dist = buildHuffman(lens.subarray(hlit));
    }
    for (;;) {
      const sym = decode(lit);
      if (sym < 256) {
        ensure(1);
        out[len++] = sym;
      } else if (sym === 256) break;
      else {
        const li = sym - 257;
        if (li >= 29) throw new Error('inflate: bad length symbol');
        const n = LEN_BASE[li]! + bits(LEN_EXTRA[li]!);
        const di = decode(dist);
        if (di >= 30) throw new Error('inflate: bad distance symbol');
        const d = DIST_BASE[di]! + bits(DIST_EXTRA[di]!);
        if (d > len) throw new Error('inflate: distance too far back');
        ensure(n);
        for (let k = 0; k < n; k++, len++) out[len] = out[len - d]!;
      }
    }
  }
  const result = out.slice(0, len);
  if (pos + 4 <= zlib.length) {
    const want = ((zlib[pos]! << 24) | (zlib[pos + 1]! << 16) | (zlib[pos + 2]! << 8) | zlib[pos + 3]!) >>> 0;
    if (want !== adler32(result)) throw new Error('inflate: Adler-32 mismatch');
  }
  return result;
}

function reverseBits(code: number, n: number): number {
  let r = 0;
  for (let i = 0; i < n; i++, code >>= 1) r = (r << 1) | (code & 1);
  return r;
}

export function deflate(data: Uint8Array): Uint8Array {
  const out: number[] = [0x78, 0x01];
  let buf = 0;
  let cnt = 0;
  const put = (value: number, n: number) => {
    buf |= value << cnt;
    cnt += n;
    while (cnt >= 8) {
      out.push(buf & 255);
      buf >>>= 8;
      cnt -= 8;
    }
  };
  const putLit = (sym: number) => {
    if (sym < 144) put(reverseBits(0x30 + sym, 8), 8);
    else if (sym < 256) put(reverseBits(0x190 + sym - 144, 9), 9);
    else if (sym < 280) put(reverseBits(sym - 256, 7), 7);
    else put(reverseBits(0xc0 + sym - 280, 8), 8);
  };
  put(1, 1);
  put(1, 2);
  const WINDOW = 32768;
  const head = new Int32Array(1 << 15).fill(-1);
  const prev = new Int32Array(WINDOW);
  const hashAt = (i: number) => ((data[i]! << 10) ^ (data[i + 1]! << 5) ^ data[i + 2]!) & 0x7fff;
  const insert = (i: number) => {
    if (i + 2 >= data.length) return;
    const h = hashAt(i);
    prev[i & (WINDOW - 1)] = head[h]!;
    head[h] = i;
  };
  let i = 0;
  while (i < data.length) {
    let bestLen = 0;
    let bestDist = 0;
    if (i + 2 < data.length) {
      let cand = head[hashAt(i)]!;
      const max = Math.min(258, data.length - i);
      for (let chain = 0; cand >= 0 && i - cand <= WINDOW && chain < 64; chain++) {
        if (data[cand + bestLen] === data[i + bestLen]) {
          let l = 0;
          while (l < max && data[cand + l] === data[i + l]) l++;
          if (l > bestLen) {
            bestLen = l;
            bestDist = i - cand;
            if (l === max) break;
          }
        }
        const p = prev[cand & (WINDOW - 1)]!;
        if (p >= cand) break;
        cand = p;
      }
    }
    if (bestLen >= 3) {
      let li = 28;
      while (LEN_BASE[li]! > bestLen) li--;
      putLit(257 + li);
      put(bestLen - LEN_BASE[li]!, LEN_EXTRA[li]!);
      let di = 29;
      while (DIST_BASE[di]! > bestDist) di--;
      put(reverseBits(di, 5), 5);
      put(bestDist - DIST_BASE[di]!, DIST_EXTRA[di]!);
      for (let k = 0; k < bestLen; k++) insert(i + k);
      i += bestLen;
    } else {
      putLit(data[i]!);
      insert(i);
      i++;
    }
  }
  putLit(256);
  if (cnt > 0) out.push(buf & 255);
  const a = adler32(data);
  out.push(a >>> 24, (a >>> 16) & 255, (a >>> 8) & 255, a & 255);
  return Uint8Array.from(out);
}
