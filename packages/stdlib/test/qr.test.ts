import assert from 'node:assert/strict';
import { test } from 'node:test';
import { alignmentPositions, encodeQr, formatBits, qrDataCapacity, qrToGray4, versionBits, type Ecc } from '../src/qr.ts';

const REFERENCE: { text: string; ecc: Ecc; version: number; mask: number; rows: string }[] = [
  {
    text: 'https://evenrealities.com/g2',
    ecc: 'M',
    version: 3,
    mask: 0,
    rows: 'fe34b3f8,82939208,ba6e92e8,ba2f22e8,ba927ae8,826c3a08,feaaabf8,000ee000,aa7b4090,4d830a48,b3140238,c8a17e90,ee98ee58,21458e48,776bc7d8,a976f050,3a8b5e58,342b4e68,ae544a18,64317850,83c8ef80,0085e8b8,fe3bfad8,8266c8d0,baab2f90,ba4300a0,ba8241c8,82171a10,fe869b98',
  },
  {
    text: 'almighty-'.repeat(16).slice(0, 140),
    ecc: 'L',
    version: 7,
    mask: 2,
    rows: 'fe4514464bf8,82a211b9d208,ba417999d2e8,ba8dee471ae8,ba161fc23ae8,8296a8a90208,feaaaaaaabf8,006278dcc000,fba76fe70550,fc6898471d48,3b95eba87af0,4c58c1fd92f0,134df7174418,b9560a461908,3bc84db8b260,815db1b8bff0,8ba067074408,d1bd1e570c28,c6021ce9fb70,c5ad31eae6e0,afa1efc70f98,e8aa48d7d8f8,bad65aa17ad0,68b2e8dea8e0,0fdf6f841f90,a0689a470c48,16ffea70f530,4d4ca1acb3f0,73a5e8c30b80,485a5f570418,bbf90138ec30,c4a4e5b9f2e0,2ec870c301c8,09b51b860448,0b000e2d74f0,799569dcd260,9b45bfe70f98,00ba08cf08e8,febe7aa1eab0,827358ff88f8,ba9f2fd33fd0,bae8b9c60580,badfd6bcff68,82c8ef38ac60,fe85e1875390',
  },
];

function toHexRows(modules: boolean[][]): string {
  return modules
    .map((row) => {
      const bits = row.map((b) => (b ? '1' : '0')).join('').padEnd(Math.ceil(row.length / 4) * 4, '0');
      return BigInt(`0b${bits}`).toString(16).padStart(bits.length / 4, '0');
    })
    .join(',');
}

test('encodeQr matches an independent encoder bit for bit given the same mask', () => {
  for (const ref of REFERENCE) {
    const qr = encodeQr(ref.text, { ecc: ref.ecc, mask: ref.mask });
    assert.equal(qr.version, ref.version);
    assert.equal(toHexRows(qr.modules), ref.rows);
  }
});

test('version selection follows the byte-mode capacity table', () => {
  const capacity: [number, Ecc, number][] = [[1, 'L', 17], [1, 'M', 14], [1, 'Q', 11], [1, 'H', 7], [2, 'M', 26], [10, 'M', 213], [40, 'L', 2953], [40, 'H', 1273]];
  for (const [version, ecc, bytes] of capacity) {
    assert.equal(encodeQr('a'.repeat(bytes), { ecc }).version, version, `${bytes} bytes at ${ecc}`);
    if (version < 40) assert.equal(encodeQr('a'.repeat(bytes + 1), { ecc }).version, version + 1);
    else assert.throws(() => encodeQr('a'.repeat(bytes + 1), { ecc }), /do not fit/);
  }
  assert.equal(qrDataCapacity(1, 'L'), 19);
  assert.equal(qrDataCapacity(40, 'H'), 1276);
  const url = encodeQr('https://even.dev/a/42', { ecc: 'M' });
  assert.ok(url.version >= 2 && url.version <= 3);
  assert.equal(url.size, url.version * 4 + 17);
});

test('finder, timing and alignment patterns are in place', () => {
  const qr = encodeQr('almighty-'.repeat(20), { ecc: 'Q' });
  const m = qr.modules;
  const n = qr.size;
  const finder = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];
  for (const [ox, oy] of [[0, 0], [n - 7, 0], [0, n - 7]] as const) {
    for (let y = 0; y < 7; y++) assert.equal(m[oy + y]!.slice(ox, ox + 7).map((b) => (b ? '1' : '0')).join(''), finder[y]);
    for (let i = -1; i <= 7; i++) {
      for (const [x, y] of [[ox + i, oy - 1], [ox + i, oy + 7], [ox - 1, oy + i], [ox + 7, oy + i]] as const) {
        if (x >= 0 && y >= 0 && x < n && y < n) assert.equal(m[y]![x], false, `separator at ${x},${y}`);
      }
    }
  }
  for (let i = 8; i < n - 8; i++) {
    assert.equal(m[6]![i], i % 2 === 0);
    assert.equal(m[i]![6], i % 2 === 0);
  }
  assert.equal(m[n - 8]![8], true);
  const align = alignmentPositions(qr.version);
  assert.deepEqual(alignmentPositions(7), [6, 22, 38]);
  assert.deepEqual(alignmentPositions(32), [6, 34, 60, 86, 112, 138]);
  const cx = align.at(-1)!;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) assert.equal(m[cx + dy]![cx + dx], Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
});

function bchRemainder(value: number, poly: number, polyBits: number): number {
  for (let bit = 31; bit >= polyBits - 1; bit--) if ((value >>> bit) & 1) value ^= poly << (bit - polyBits + 1);
  return value;
}

test('both format-information copies carry a valid BCH code for the chosen ECC and mask', () => {
  for (const ecc of ['L', 'M', 'Q', 'H'] as const) {
    const qr = encodeQr('format check', { ecc });
    const m = qr.modules;
    const n = qr.size;
    const read = (coords: [number, number][]) => coords.reduce((acc, [x, y], i) => acc | ((m[y]![x] ? 1 : 0) << i), 0);
    const first: [number, number][] = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
    const second: [number, number][] = [...Array.from({ length: 8 }, (_, i): [number, number] => [n - 1 - i, 8]), ...Array.from({ length: 7 }, (_, i): [number, number] => [8, n - 7 + i])];
    const a = read(first);
    const b = read(second);
    assert.equal(a, b);
    assert.equal(a, formatBits(ecc, qr.mask));
    const raw = a ^ 0x5412;
    assert.equal(bchRemainder(raw, 0x537, 11), 0);
    assert.equal(raw >> 13, { L: 1, M: 0, Q: 3, H: 2 }[ecc]);
    assert.equal((raw >> 10) & 7, qr.mask);
  }
  for (let v = 7; v <= 40; v++) {
    assert.equal(versionBits(v) >> 12, v);
    assert.equal(bchRemainder(versionBits(v), 0x1f25, 13), 0);
  }
  assert.equal(versionBits(7), 0x07c94);
});

test('qrToGray4 draws dark modules on a lit quiet zone', () => {
  const img = qrToGray4('hi', { scale: 3, margin: 2, ecc: 'L' });
  const qr = encodeQr('hi', { ecc: 'L' });
  assert.equal(img.width, (qr.size + 4) * 3);
  assert.equal(img.data[0], 15);
  assert.equal(img.data[(2 * 3) * img.width + 2 * 3], 0);
  for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) assert.equal(img.data[((y + 2) * 3 + 1) * img.width + (x + 2) * 3 + 1], qr.modules[y]![x] ? 0 : 15);
});
