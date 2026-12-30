import assert from 'node:assert/strict';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { adler32, crc32, deflate, inflate } from '../src/deflate.ts';
import { decodePng, encodeGray4Png, encodePng } from '../src/png.ts';

const enc = new TextEncoder();

function rng(seed: number): () => number {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

function samples(): Uint8Array[] {
  const rnd = rng(3);
  const random = Uint8Array.from({ length: 70000 }, () => Math.floor(rnd() * 256));
  const text = enc.encode('the almighty glasses render green text on black. '.repeat(3000));
  const runs = new Uint8Array(200000);
  for (let i = 0; i < runs.length; i++) runs[i] = Math.floor(i / 1000) % 3 === 0 ? 0 : i % 7;
  return [new Uint8Array(), Uint8Array.of(42), random, text, runs];
}

test('crc32 and adler32 match their check values', () => {
  assert.equal(crc32(enc.encode('123456789')), 0xcbf43926);
  assert.equal(crc32(enc.encode('123456789')), zlib.crc32(enc.encode('123456789')));
  assert.equal(adler32(enc.encode('Wikipedia')), 0x11e60398);
});

test('inflate decodes node:zlib output: stored, fixed and dynamic Huffman blocks', () => {
  for (const data of samples()) {
    for (const opts of [{ level: 0 }, { level: 1 }, { level: 9 }, { strategy: zlib.constants.Z_FIXED }, { strategy: zlib.constants.Z_HUFFMAN_ONLY }, { strategy: zlib.constants.Z_RLE }]) {
      assert.deepEqual(inflate(zlib.deflateSync(data, opts)), data, JSON.stringify(opts));
    }
  }
});

test('deflate output inflates with node:zlib and with our inflate', () => {
  for (const data of samples()) {
    const z = deflate(data);
    assert.deepEqual(new Uint8Array(zlib.inflateSync(z)), data);
    assert.deepEqual(inflate(z), data);
  }
  const text = samples()[3]!;
  assert.ok(deflate(text).length < text.length / 20);
});

test('inflate rejects corrupt streams', () => {
  const z = deflate(enc.encode('hello hello hello'));
  z[z.length - 1]! ^= 1;
  assert.throws(() => inflate(z), /Adler-32/);
  assert.throws(() => inflate(Uint8Array.of(1, 2, 3, 4, 5, 6)), /zlib/);
});

function chunk(type: string, body: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), body])));
  return Buffer.concat([head, body, crc]);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function buildPng(w: number, h: number, colorType: number, depth: number, values: number[], extra: { plte?: number[]; trns?: number[]; interlace?: number } = {}): Uint8Array {
  const ch = CHANNELS[colorType]!;
  const rowBytes = Math.ceil((w * ch * depth) / 8);
  const bpp = Math.max(1, (ch * depth) >> 3);
  const rows: number[][] = [];
  for (let y = 0; y < h; y++) {
    const row = new Array<number>(rowBytes).fill(0);
    for (let i = 0; i < w * ch; i++) {
      const v = values[y * w * ch + i]!;
      if (depth === 16) {
        row[i * 2] = v >> 8;
        row[i * 2 + 1] = v & 255;
      } else if (depth === 8) row[i] = v;
      else row[(i * depth) >> 3]! |= v << (8 - depth - ((i * depth) & 7));
    }
    rows.push(row);
  }
  const out: number[] = [];
  rows.forEach((row, y) => {
    const filter = y % 5;
    out.push(filter);
    row.forEach((v, x) => {
      const a = x >= bpp ? row[x - bpp]! : 0;
      const b = y ? rows[y - 1]![x]! : 0;
      const c = y && x >= bpp ? rows[y - 1]![x - bpp]! : 0;
      const p = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter]!;
      out.push((v - p) & 255);
    });
  });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = depth;
  ihdr[9] = colorType;
  ihdr[12] = extra.interlace ?? 0;
  const idat = zlib.deflateSync(Uint8Array.from(out));
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', ihdr),
      ...(extra.plte ? [chunk('PLTE', Uint8Array.from(extra.plte))] : []),
      ...(extra.trns ? [chunk('tRNS', Uint8Array.from(extra.trns))] : []),
      chunk('IDAT', idat.subarray(0, 10)),
      chunk('IDAT', idat.subarray(10)),
      chunk('IEND', new Uint8Array()),
    ]),
  );
}

test('decodePng handles every color type, bit depth and filter type', () => {
  const w = 13;
  const h = 11;
  const rnd = rng(11);
  const cases: [number, number[]][] = [[0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]]];
  let checked = 0;
  for (const [colorType, depths] of cases) {
    for (const depth of depths) {
      const ch = CHANNELS[colorType]!;
      const max = (1 << depth) - 1;
      const values = Array.from({ length: w * h * ch }, () => Math.floor(rnd() * (max + 1)));
      const plte = colorType === 3 ? Array.from({ length: (max + 1) * 3 }, () => Math.floor(rnd() * 256)) : undefined;
      const trns = colorType === 3 ? [0, 128] : undefined;
      const img = decodePng(buildPng(w, h, colorType, depth, values, { plte, trns }));
      assert.equal(img.width, w);
      assert.equal(img.height, h);
      const to8 = (v: number) => Math.round((v * 255) / max);
      for (let p = 0; p < w * h; p++) {
        const s = values.slice(p * ch, p * ch + ch);
        let want: number[];
        if (colorType === 0) want = [to8(s[0]!), to8(s[0]!), to8(s[0]!), 255];
        else if (colorType === 2) want = [to8(s[0]!), to8(s[1]!), to8(s[2]!), 255];
        else if (colorType === 4) want = [to8(s[0]!), to8(s[0]!), to8(s[0]!), to8(s[1]!)];
        else if (colorType === 6) want = s.map(to8);
        else want = [plte![s[0]! * 3]!, plte![s[0]! * 3 + 1]!, plte![s[0]! * 3 + 2]!, s[0]! === 0 ? 0 : s[0]! === 1 ? 128 : 255];
        assert.deepEqual([...img.rgba.subarray(p * 4, p * 4 + 4)], want, `type ${colorType} depth ${depth} pixel ${p}`);
      }
      checked++;
    }
  }
  assert.equal(checked, 15);
});

test('decodePng applies tRNS color keys and rejects interlaced images', () => {
  const grey = decodePng(buildPng(2, 1, 0, 8, [7, 9], { trns: [0, 7] }));
  assert.deepEqual([...grey.rgba], [7, 7, 7, 0, 9, 9, 9, 255]);
  const rgb = decodePng(buildPng(2, 1, 2, 8, [1, 2, 3, 1, 2, 4], { trns: [0, 1, 0, 2, 0, 3] }));
  assert.deepEqual([...rgb.rgba], [1, 2, 3, 0, 1, 2, 4, 255]);
  assert.throws(() => decodePng(buildPng(2, 2, 0, 8, [1, 2, 3, 4], { interlace: 1 })), /interlaced/);
  assert.throws(() => decodePng(enc.encode('not a png')), /not a PNG/);
});

test('encodePng writes valid PNGs for 1, 3 and 4 channels', () => {
  const rnd = rng(5);
  for (const channels of [1, 3, 4] as const) {
    const data = Uint8Array.from({ length: 37 * 23 * channels }, () => Math.floor(rnd() * 256));
    const png = encodePng({ width: 37, height: 23, channels, data });
    const img = decodePng(png);
    for (let p = 0; p < 37 * 23; p++) {
      const px = data.subarray(p * channels, p * channels + channels);
      const want = channels === 1 ? [px[0]!, px[0]!, px[0]!, 255] : channels === 3 ? [...px, 255] : [...px];
      assert.deepEqual([...img.rgba.subarray(p * 4, p * 4 + 4)], want);
    }
    const buf = Buffer.from(png);
    let pos = 8;
    while (pos < buf.length) {
      const len = buf.readUInt32BE(pos);
      assert.equal(buf.readUInt32BE(pos + 8 + len), zlib.crc32(buf.subarray(pos + 4, pos + 8 + len)));
      pos += 12 + len;
    }
  }
});

test('encodeGray4Png writes a 4-bit greyscale PNG', () => {
  const data = Uint8Array.from({ length: 5 * 3 }, (_, i) => i);
  const png = encodeGray4Png({ width: 5, height: 3, data });
  assert.equal(png[24], 4);
  assert.equal(png[25], 0);
  const img = decodePng(png);
  for (let i = 0; i < data.length; i++) assert.equal(img.rgba[i * 4 + 1], i * 17);
});
