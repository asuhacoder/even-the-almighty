import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measureTextWrap } from '@evenrealities/pretext';
import { contentBox, fitUtf8, measure, paginate, sanitizeGlyphs, utf8Bytes, wrapText } from '../src/text.ts';

function rng(seed: number): () => number {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

test('utf8Bytes and fitUtf8 count and cut on code point boundaries', () => {
  assert.equal(utf8Bytes('aé日😀'), 1 + 2 + 3 + 4);
  assert.equal(fitUtf8('aé日', 3), 'aé');
  assert.equal(fitUtf8('日本', 5), '日');
  assert.equal(fitUtf8('😀x', 3), '');
  assert.equal(fitUtf8('abc', 10), 'abc');
});

test('sanitizeGlyphs keeps newlines, turns tabs into spaces and drops glyphs the font lacks', () => {
  const r = sanitizeGlyphs('a\tb\u{E000}c\n日\u{1F9FF}\u{E000}');
  assert.equal(r.text, 'a bc\n日');
  assert.deepEqual(r.dropped, ['\u{E000}', '\u{1F9FF}']);
});

test('wrapText agrees with measureTextWrap line counts on ASCII text', () => {
  const words = ['the', 'quick', 'brown', 'fox', 'jumps', 'over', 'lazy', 'dog', 'a', 'extraordinarily', 'well-known', 'x', '  ', 'Hello,', 'World!', '12345'];
  const rnd = rng(7);
  for (let k = 0; k < 3000; k++) {
    let s = '';
    const n = 1 + Math.floor(rnd() * 30);
    for (let i = 0; i < n; i++) s += words[Math.floor(rnd() * words.length)]! + (rnd() < 0.1 ? '\n' : ' ');
    const width = 20 + Math.floor(rnd() * 540);
    assert.equal(wrapText(s, width).length, measureTextWrap(s, width).lineCount, `${JSON.stringify(s)} at ${width}px`);
  }
});

test('wrapText keeps the words and drops only the spaces it breaks on', () => {
  const s = 'The quick brown fox jumps over the lazy dog';
  const lines = wrapText(s, 120);
  assert.ok(lines.length > 1);
  assert.equal(lines.join(' '), s);
  assert.deepEqual(wrapText('a\n\nb', 500), ['a', '', 'b']);
  assert.deepEqual(wrapText('', 100), []);
});

test('wrapText applies Japanese kinsoku rules', () => {
  const noStart = new Set('、。，．」』）】〕〉》！？ーゃゅょっぁぃぅぇぉャュョッァィゥェォ');
  const noEnd = new Set('「『（【〔〈《');
  const s = '今日は「とても」良い天気ですね。明日も晴れるでしょう、たぶん。ジャンプ！（大丈夫）コーヒーを飲みましょう。';
  let tested = 0;
  for (let width = 60; width <= 400; width++) {
    const lines = wrapText(s, width);
    assert.equal(lines.join(''), s);
    lines.forEach((line, i) => {
      if (i > 0) assert.ok(!noStart.has(line[0]!), `line starts with ${line[0]} at ${width}px`);
      if (i < lines.length - 1) assert.ok(!noEnd.has(line.at(-1)!), `line ends with ${line.at(-1)} at ${width}px`);
    });
    tested++;
  }
  assert.equal(tested, 341);
  assert.equal(wrapText('日本語日本語', 1000).length, measureTextWrap('日本語日本語', 1000).lineCount);
});

test('contentBox insets by border and padding', () => {
  assert.deepEqual(contentBox({ xPosition: 10, yPosition: 20, width: 200, height: 100, borderWidth: 2, paddingLength: 6 }), { x: 18, y: 28, width: 184, height: 84 });
  assert.deepEqual(contentBox({ width: 10, height: 10, paddingLength: 8 }), { x: 8, y: 8, width: 0, height: 0 });
});

test('paginate splits wrapped lines into pages that fit the height', () => {
  const s = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
  const pages = paginate(s, { width: 500, height: 100 });
  assert.equal(pages.length, 14);
  assert.deepEqual(pages[0], ['line 0', 'line 1', 'line 2']);
  assert.deepEqual(pages.at(-1), ['line 39']);
  assert.equal(paginate(s, { width: 500, height: 100, lineHeight: 50 }).length, 20);
});

test('measure passes through to pretext', () => {
  assert.deepEqual(measure('hello world', 40), measureTextWrap('hello world', 40));
});
