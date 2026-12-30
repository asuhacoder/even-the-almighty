import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Canvas, splitTiles } from '../src/canvas.ts';

const lit = (c: Canvas) => {
  const out: string[] = [];
  for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) if (c.get(x, y)) out.push(`${x},${y}`);
  return out;
};

const PRINTABLE = Array.from({ length: 95 }, (_, i) => String.fromCharCode(0x20 + i));
const MARGIN = 3;

/** Draws one glyph with a margin and returns its lit pixels relative to the glyph origin. */
function drawn(ch: string, scale = 1): Set<string> {
  const c = new Canvas(5 * scale + 2 * MARGIN, 8 * scale + 2 * MARGIN);
  c.glyph(MARGIN, MARGIN, ch, scale);
  return new Set(lit(c).map((p) => p.split(',').map((v) => Number(v) - MARGIN).join(',')));
}

const columnsInRow = (ch: string, row: number) => [0, 1, 2, 3, 4].filter((x) => drawn(ch).has(`${x},${row}`));
const rowsInColumn = (ch: string, col: number) => [0, 1, 2, 3, 4, 5, 6, 7].filter((y) => drawn(ch).has(`${col},${y}`));

test('every printable ASCII character draws a distinct glyph inside its 5x8 cell', () => {
  assert.equal(drawn(' ').size, 0);
  for (const ch of PRINTABLE.slice(1)) {
    const pixels = [...drawn(ch)];
    assert.ok(pixels.length > 0, `${ch} is blank`);
    for (const p of pixels) {
      const [x, y] = p.split(',').map(Number) as [number, number];
      assert.ok(x >= 0 && x < 5 && y >= 0 && y < 8, `${ch} draws outside its cell at ${p}`);
    }
  }
  assert.equal(new Set(PRINTABLE.map((ch) => [...drawn(ch)].join(' '))).size, PRINTABLE.length);
});

test('scaled glyphs repeat the unscaled pixels as blocks', () => {
  for (const scale of [2, 3]) {
    for (const ch of PRINTABLE) {
      const expected = new Set<string>();
      for (const p of drawn(ch)) {
        const [x, y] = p.split(',').map(Number) as [number, number];
        for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) expected.add(`${x * scale + dx},${y * scale + dy}`);
      }
      assert.deepEqual(drawn(ch, scale), expected, `${ch} at scale ${scale}`);
    }
  }
});

test('characters outside printable ASCII draw as a question mark', () => {
  for (const ch of ['é', '∀', '漢', '😀', '\t', '\x7f']) assert.deepEqual(drawn(ch), drawn('?'));
});

test('glyphs are upright and not mirrored', () => {
  const all = [0, 1, 2, 3, 4];
  const upper = [0, 1, 2, 3, 4, 5, 6];
  assert.deepEqual(rowsInColumn('L', 0), upper);
  assert.deepEqual(columnsInRow('L', 6), all);
  assert.deepEqual(columnsInRow('L', 0), [0]);
  assert.deepEqual(columnsInRow('T', 0), all);
  assert.deepEqual(rowsInColumn('T', 2), upper);
  assert.deepEqual(columnsInRow('T', 6), [2]);
  for (const x of [0, 1, 2, 3]) {
    assert.ok(rowsInColumn('/', x)[0]! > rowsInColumn('/', x + 1)[0]!, '/ rises to the right');
    assert.ok(rowsInColumn('\\', x)[0]! < rowsInColumn('\\', x + 1)[0]!, '\\ falls to the right');
  }
  const leftEdge = (ch: string, row: number) => Math.min(...columnsInRow(ch, row));
  assert.ok(leftEdge('<', 3) < leftEdge('<', 0) && leftEdge('<', 3) < leftEdge('<', 6), '< points left');
  assert.ok(leftEdge('>', 3) > leftEdge('>', 0) && leftEdge('>', 3) > leftEdge('>', 6), '> points right');
});

test('descenders use the eighth row and the underscore sits on the baseline', () => {
  const descending = PRINTABLE.filter((ch) => columnsInRow(ch, 7).length > 0);
  assert.deepEqual(descending, [',', 'g', 'p', 'q', 'y']);
  assert.deepEqual([...drawn('_')].sort(), ['0,6', '1,6', '2,6', '3,6', '4,6']);
});

test('text5x7 advances 6 columns per character and 8 rows per line', () => {
  for (const scale of [1, 2]) {
    const text = new Canvas(40, 40);
    assert.equal(text.text5x7(1, 2, 'Lgy\nT', { scale }), 18 * scale);
    const glyphs = new Canvas(40, 40);
    glyphs.glyph(1, 2, 'L', scale);
    glyphs.glyph(1 + 6 * scale, 2, 'g', scale);
    glyphs.glyph(1 + 12 * scale, 2, 'y', scale);
    glyphs.glyph(1, 2 + 8 * scale, 'T', scale);
    assert.deepEqual(text.data, glyphs.data);
  }
});

test('set, get, clear and clipping', () => {
  const c = new Canvas(8, 4);
  c.set(1, 1, 9);
  c.set(-1, 0);
  c.set(8, 0);
  assert.equal(c.get(1, 1), 9);
  assert.equal(c.get(99, 99), 0);
  c.set(2, 2, 40);
  assert.equal(c.get(2, 2), 15);
  c.clip = { x: 4, y: 0, width: 4, height: 4 };
  c.fillRect(0, 0, 8, 4, 3);
  assert.equal(c.get(3, 0), 0);
  assert.equal(c.get(4, 0), 3);
  c.clip = null;
  c.clear(2);
  assert.ok(c.toImage().data.every((v) => v === 2));
});

test('line draws Bresenham segments, with width', () => {
  const c = new Canvas(10, 10);
  c.line(0, 0, 9, 9);
  assert.deepEqual(lit(c), Array.from({ length: 10 }, (_, i) => `${i},${i}`));
  c.clear();
  c.line(1, 5, 8, 5, { width: 3, level: 7 });
  assert.equal(lit(c).length, 10 * 3);
  assert.equal(c.get(4, 4), 7);
  assert.equal(c.get(4, 6), 7);
  assert.equal(c.get(4, 7), 0);
});

test('rect, fillRect, roundRect and circles', () => {
  const c = new Canvas(20, 20);
  c.rect(2, 2, 6, 4);
  assert.equal(lit(c).length, 2 * 6 + 2 * 2);
  c.clear();
  c.fillRect(2, 2, 6, 4, 5);
  assert.equal(lit(c).length, 24);
  c.clear();
  c.roundRect(0, 0, 20, 20, 6, { width: 2 });
  assert.equal(c.get(0, 0), 0);
  assert.equal(c.get(10, 0), 15);
  assert.equal(c.get(10, 1), 15);
  assert.equal(c.get(10, 2), 0);
  assert.equal(c.get(10, 10), 0);
  c.clear();
  c.roundRect(0, 0, 20, 20, 6, { fill: true });
  assert.equal(c.get(10, 10), 15);
  assert.equal(c.get(0, 0), 0);
  c.clear();
  c.circle(10, 10, 5);
  assert.equal(c.get(15, 10), 15);
  assert.equal(c.get(10, 5), 15);
  assert.equal(c.get(10, 10), 0);
  c.clear();
  c.fillCircle(10, 10, 5, 4);
  assert.equal(c.get(10, 10), 4);
  assert.equal(c.get(14, 10), 4);
  assert.equal(c.get(15, 15), 0);
});

test('polyline, arrow, sparkline, barChart and progress', () => {
  const c = new Canvas(40, 20);
  c.polyline([[0, 0], [10, 0], [10, 10]]);
  assert.equal(lit(c).length, 21);
  c.clear();
  c.arrow(0, 10, 30, 10, { head: 6 });
  assert.equal(c.get(15, 10), 15);
  assert.ok(c.get(26, 8) || c.get(26, 7) || c.get(25, 8));
  assert.ok(c.get(26, 12) || c.get(26, 13) || c.get(25, 12));
  c.clear();
  c.barChart([1, 2, 4], { x: 0, y: 0, width: 32, height: 16 }, { gap: 1 });
  assert.equal(c.get(5, 15), 15);
  assert.equal(c.get(5, 11), 0);
  assert.equal(c.get(5, 12), 15);
  assert.equal(c.get(30, 0), 15);
  c.clear();
  c.sparkline([0, 10], { x: 0, y: 0, width: 11, height: 11 });
  assert.equal(c.get(0, 10), 15);
  assert.equal(c.get(10, 0), 15);
  c.clear();
  c.progress({ x: 0, y: 0, width: 24, height: 8 }, 0.5);
  assert.equal(c.get(0, 4), 15);
  assert.equal(c.get(5, 4), 15);
  assert.equal(c.get(16, 4), 0);
  assert.equal(c.get(23, 4), 15);
});

test('text5x7 draws scaled glyphs and blit copies images', () => {
  const c = new Canvas(30, 20);
  const w = c.text5x7(0, 0, 'I', { scale: 2, level: 6 });
  assert.equal(w, 12);
  assert.equal(c.get(4, 0), 6);
  assert.equal(c.get(5, 13), 6);
  assert.equal(c.get(0, 0), 0);
  c.clear();
  c.blit({ width: 2, height: 2, data: Uint8Array.of(1, 2, 3, 4) }, 29, 19);
  assert.equal(c.get(29, 19), 1);
  assert.equal(lit(c).length, 1);
});

test('splitTiles cuts a full screen into four 288x144 tiles that reassemble', () => {
  const c = new Canvas(576, 288);
  for (let y = 0; y < 288; y++) for (let x = 0; x < 576; x++) c.set(x, y, (x * 7 + y * 3) % 16);
  const img = c.toImage();
  const tiles = splitTiles(img);
  assert.equal(tiles.length, 4);
  assert.deepEqual(tiles.map((t) => [t.x, t.y, t.image.width, t.image.height]), [[0, 0, 288, 144], [288, 0, 288, 144], [0, 144, 288, 144], [288, 144, 288, 144]]);
  const back = new Canvas(576, 288);
  for (const t of tiles) back.blit(t.image, t.x, t.y);
  assert.deepEqual(back.toImage().data, img.data);
  assert.equal(splitTiles({ width: 300, height: 100, data: new Uint8Array(30000) }).length, 2);
});
