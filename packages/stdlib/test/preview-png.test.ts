import assert from 'node:assert/strict';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { decodePng } from '../src/png.ts';
import { analyzeLayout, rasterizeScreen, renderScreenPng } from '../src/preview-png.ts';
import type { Gray4Image, PageSpec } from '../src/types.ts';

const text = (o: Record<string, unknown>) => ({ containerID: 1, containerName: 'main', xPosition: 0, yPosition: 0, width: 576, height: 288, isEventCapture: 1, ...o });

function litBounds(img: Gray4Image): { x0: number; y0: number; x1: number; y1: number; count: number } {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -1;
  let y1 = -1;
  let count = 0;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      if (!img.data[y * img.width + x]) continue;
      count++;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
  }
  return { x0, y0, x1, y1, count };
}

test('renderScreenPng produces a 576x288 RGB PNG that decodes with our decoder and node:zlib', () => {
  const page: PageSpec = { textObject: [text({ content: 'Hello G2\nline two', borderWidth: 2, borderRadius: 8, paddingLength: 6 })] };
  const png = renderScreenPng({ page });
  const img = decodePng(png);
  assert.equal(img.width, 576);
  assert.equal(img.height, 288);
  const view = Buffer.from(png);
  assert.equal(view.readUInt32BE(16), 576);
  assert.equal(view.readUInt32BE(20), 288);
  assert.equal(view[25], 2);
  const idatStart = view.indexOf('IDAT') + 4;
  const raw = zlib.inflateSync(view.subarray(idatStart, idatStart + view.readUInt32BE(idatStart - 8)));
  assert.equal(raw.length, (576 * 3 + 1) * 288);
  const gray = rasterizeScreen({ page });
  for (let i = 0; i < 576 * 288; i++) {
    assert.equal(img.rgba[i * 4 + 1], gray.data[i]! * 17);
    assert.equal(img.rgba[i * 4], 0);
  }
});

test('a blank screen is all black', () => {
  const img = rasterizeScreen({ page: { textObject: [text({ content: ' ' })] } });
  assert.equal(img.width, 576);
  assert.equal(img.height, 288);
  assert.ok(img.data.every((v) => v === 0));
});

test('a text container lights pixels only inside its box, at its text colour', () => {
  const box = { xPosition: 100, yPosition: 50, width: 200, height: 60 };
  const img = rasterizeScreen({ page: { textObject: [text({ ...box, content: 'The quick brown fox jumps over the lazy dog again and again and again', textColor: 2 })] } });
  const b = litBounds(img);
  assert.ok(b.count > 100);
  assert.ok(b.x0 >= 100 && b.y0 >= 50 && b.x1 < 300 && b.y1 < 110, JSON.stringify(b));
  assert.ok(img.data.every((v) => v === 0 || v === 8));
  const dim = rasterizeScreen({ page: { textObject: [text({ ...box, content: 'x', textColor: 0 })] } });
  assert.ok(dim.data.some((v) => v === 3));
});

test('borders, lists, images and z-order are drawn', () => {
  const tile = { width: 40, height: 40, data: new Uint8Array(1600).fill(9) };
  const page: PageSpec = {
    textObject: [text({ containerID: 1, xPosition: 0, yPosition: 0, width: 100, height: 100, borderWidth: 3, borderColor: 5, content: '', zOrderIndex: 2 })],
    listObject: [{ containerID: 2, xPosition: 300, yPosition: 0, width: 200, height: 200, itemContainer: { itemCount: 3, itemName: ['One', 'Two', 'Three'], isItemSelectBorderEn: 1 } }],
    imageObject: [{ containerID: 3, xPosition: 50, yPosition: 50, width: 30, height: 30, zOrderIndex: 1 }, { containerID: 4, xPosition: 200, yPosition: 200, width: 40, height: 40 }],
  };
  const img = rasterizeScreen({ page, images: new Map([[3, tile]]) }, { selectedListIndex: { 2: 1 } });
  const at = (x: number, y: number) => img.data[y * 576 + x];
  assert.equal(at(50, 1), 5);
  assert.equal(at(60, 60), 9);
  assert.equal(at(81, 81), 0);
  assert.equal(at(97, 60), 5);
  assert.equal(at(200, 220), 4);
  assert.equal(at(220, 220), 0);
  assert.equal(at(400, 41), 15);
  assert.equal(at(400, 3), 0);
  assert.ok(img.data.slice(310 + 10 * 576, 400 + 30 * 576).some((v) => v === 15));
});

test('analyzeLayout reports overflow and overlap', () => {
  const page: PageSpec = {
    textObject: [
      text({ containerID: 1, containerName: 'body', width: 200, height: 60, content: 'word '.repeat(80) }),
      text({ containerID: 2, containerName: 'side', xPosition: 150, yPosition: 30, width: 200, height: 100, content: 'ok', isEventCapture: 0 }),
    ],
  };
  const r = analyzeLayout(page);
  const body = r.containers[0]!;
  assert.equal(body.kind, 'text');
  assert.equal(body.visibleLines, 2);
  assert.equal(body.overflow, true);
  assert.equal(body.lineCount, body.lines!.length);
  assert.ok(body.lineCount! > 2);
  assert.equal(body.bytes, 400);
  assert.equal(body.byteLimit, 999);
  assert.equal(r.containers[1]!.overflow, false);
  assert.ok(r.warnings.some((w) => /"body".*overflows/.test(w)));
  assert.ok(r.warnings.some((w) => /"body".*overlaps.*"side"/.test(w)));
  assert.equal(r.warnings.length, 2, r.warnings.join('\n'));
});

test('analyzeLayout checks the hardware limits', () => {
  const page: PageSpec = {
    textObject: [
      text({ containerID: 1, containerName: 'a-very-long-container-name', width: 100, height: 300, content: 'é'.repeat(600) + '\u{E000}' }),
      text({ containerID: 1, xPosition: 500, yPosition: 0, width: 100, height: 20, content: 'x', isEventCapture: 1 }),
    ],
    listObject: [{ containerID: 5, xPosition: 0, yPosition: 0, width: 10, height: 10, itemContainer: { itemName: [...Array.from({ length: 21 }, () => 'i'), 'x'.repeat(64)] } }],
    imageObject: [{ containerID: 6, xPosition: 300, yPosition: 200, width: 300, height: 10 }],
    menuObject: { menuItems: Array.from({ length: 11 }, (_, i) => ({ itemName: i ? 'm' : 'm'.repeat(33) })) },
  };
  const w = analyzeLayout(page).warnings.join('\n');
  for (const re of [/1203 bytes of text; the startup limit is 999/, /longer than 16 characters/, /outside the 576x288 screen/, /2 containers set isEventCapture/, /300x10; images must be/, /22 items; the limit is 20/, /item 21 is 64 bytes/, /menu has 11 items/, /Menu item 0 is 33 bytes/, /Container ID 1 is used by 2/, /font lacks: U\+E000/]) {
    assert.match(w, re);
  }
  assert.doesNotMatch(analyzeLayout(page, { mode: 'upgrade' }).warnings.join('\n'), /bytes of text/);
  const many: PageSpec = { textObject: Array.from({ length: 9 }, (_, i) => text({ containerID: i, xPosition: i * 60, width: 50, height: 30, content: '', isEventCapture: i ? 0 : 1 })), imageObject: Array.from({ length: 5 }, (_, i) => ({ containerID: 20 + i, xPosition: i * 100, yPosition: 100, width: 50, height: 50 })) };
  const mw = analyzeLayout(many).warnings.join('\n');
  assert.match(mw, /14 containers; the limit is 12/);
  assert.match(mw, /9 text and list containers; the limit is 8/);
  assert.match(mw, /5 image containers; the limit is 4/);
});
