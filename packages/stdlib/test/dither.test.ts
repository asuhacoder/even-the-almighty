import assert from 'node:assert/strict';
import { test } from 'node:test';
import { imageToGray4, resize, toGray4 } from '../src/dither.ts';
import { decodeJpeg } from '../src/jpeg.ts';
import { encodePng } from '../src/png.ts';

const FIXTURES: Record<string, string> = {
  s444: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAANABQDAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD4A+En7BJ/df8AEm9P+WdcGXZ3tqfHcEeLHw/vD6e+Ev7BX+qzovp/BX3eXZ3tqf2DwR4r/D+8/E+hvDf7BX/Epj/4kv8A45X2dDO37Nan9R5T4r/7DH94ew/CT9mvwF+6/d+n/LIf41/HmXZhXuj/AJhuB+Nc193X8T6e+Ev7NvgP90PL9P8AlkK+8y7MK10f2DwRxpm3ua/ifQ3hv9m3wH/ZMf7r/wAhCvsaGYV/Zo/qPKeNM2+pR1/E/9k=',
  s422: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAANABQDASEAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD4A+En7BJ/df8AEm9P+WdfT3wl/YK/1WdF9P4K7uHc721Pr/BHxX/hfvO3U+hvDf7BX/Epj/4kv/jlFfqdPO3yLU/0Owfiv/skP3nRHsPwk/Zr8Bfuv3fp/wAsh/jX098Jf2bfAf7oeX6f8shX8scO5hX0P+dzwR41zb91r26n0N4b/Zt8B/2TH+6/8hCiv1KnmFf2aP8AQ3B8aZt9Uhr0XU//2Q==',
  s420: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAANABQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD4A+En7BJ/df8AEm9P+WdfT3wl/YK/1WdF9P4K+5/hJ+zX4C/dfu/T/lkP8a+nvhL+zb4D/dDy/T/lkK8Ph3i+r7urPyPwR+k3mP7r3pdO58AeG/2Cv+JTH/xJf/HKK/YXw3+zb4D/ALJj/df+QhRX6nT4wq8i1Z/odg/pN5j9Uh70tl3P/9k=',
  gray: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/wAALCAANABQBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APgD4SfsEn91/wASb0/5Z19PfCX9gr/VZ0X0/gr6G8N/sFf8SmP/AIkv/jlew/CT9mvwF+6/d+n/ACyH+NfT3wl/Zt8B/uh5fp/yyFfQ3hv9m3wH/ZMf7r/yEK//2Q==',
  restart: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAANABQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/90ABAAB/9oADAMBAAIRAxEAPwD4A+En7BJ/df8AEm9P+WdfT3wl/YK/1WdF9P4K+5/hJ+zX4C/dfu/T/lkP8a+nvhL+zb4D/dDy/T/lkK8Ph3i+r7urPyPwR+k3mP7r3pdO5//Q6Xw3+wV/xKY/+JL/AOOUV+wvhv8AZt8B/wBkx/uv/IQor7enxhV5Fqz+ssH9JvMfqkPelsu5/9k=',
  progressive: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wgARCAANABQDASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAABwgA/8QAFgEBAQEAAAAAAAAAAAAAAAAABgQI/9oADAMBAAIQAxAAAAGf090T4SM/6w8p0P8A/8QAGRAAAwEBAQAAAAAAAAAAAAAAAAQGBRMj/9oACAEBAAEFAsmCMmCFoLyyZpAyZtAWm0OX/8QAHBEAAQQDAQAAAAAAAAAAAAAAAQAEByEDBhMi/9oACAEDAQE/AdIk1x5srDJrjkLK/8QAGBEAAwEBAAAAAAAAAAAAAAAAAAIFESH/2gAIAQIBAT8BnV24LYbD/8QAGBAAAwEBAAAAAAAAAAAAAAAAAAGhISP/2gAIAQEABj8CXGC4i4iyCyCyH//EABcQAQADAAAAAAAAAAAAAAAAAAAg4fH/2gAIAQEAAT8hYyVFhBgo/9oADAMBAAIAAwAAABDDL//EABgRAAIDAAAAAAAAAAAAAAAAAABRAWGB/9oACAEDAQE/EMcZTyGf/8QAGBEAAgMAAAAAAAAAAAAAAAAAAAERIUH/2gAIAQIBAT8Q1mQds//EABwQAAEDBQAAAAAAAAAAAAAAAABBkdEBECFRYf/aAAgBAQABPxCs2FelqLWTJgeEkAz/2Q==',
};

const W = 20;
const H = 13;
const expected = (x: number, y: number) => [Math.round((x * 255) / (W - 1)), Math.round((y * 255) / (H - 1)), Math.round(((x + y) * 255) / (W + H - 2))];
const jpeg = (name: string) => new Uint8Array(Buffer.from(FIXTURES[name]!, 'base64'));

test('decodeJpeg decodes baseline JPEGs made by libjpeg at every chroma sampling', () => {
  for (const name of ['s444', 's422', 's420', 'restart']) {
    const img = decodeJpeg(jpeg(name));
    assert.equal(img.width, W);
    assert.equal(img.height, H);
    let err = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const want = expected(x, y);
        for (let c = 0; c < 3; c++) err += Math.abs(img.rgba[(y * W + x) * 4 + c]! - want[c]!);
        assert.equal(img.rgba[(y * W + x) * 4 + 3], 255);
      }
    }
    assert.ok(err / (W * H * 3) < 6, `${name} mean error ${err / (W * H * 3)}`);
  }
});

test('decodeJpeg decodes greyscale and refuses progressive JPEGs', () => {
  const img = decodeJpeg(jpeg('gray'));
  let err = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const [r, g, b] = expected(x, y) as [number, number, number];
      const o = (y * W + x) * 4;
      assert.equal(img.rgba[o], img.rgba[o + 1]);
      err += Math.abs(img.rgba[o]! - (0.299 * r + 0.587 * g + 0.114 * b));
    }
  }
  assert.ok(err / (W * H) < 4);
  assert.throws(() => decodeJpeg(jpeg('progressive')), /progressive/);
});

function solid(w: number, h: number, rgba: number[]): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) out.set(rgba, i * 4);
  return out;
}

test('toGray4 maps luma to 16 levels and composites alpha onto black', () => {
  assert.deepEqual([...toGray4(solid(2, 1, [255, 255, 255, 255]), 2, 1).data], [15, 15]);
  assert.deepEqual([...toGray4(solid(2, 1, [255, 255, 255, 0]), 2, 1).data], [0, 0]);
  assert.deepEqual([...toGray4(solid(1, 1, [255, 255, 255, 255]), 1, 1, { invert: true }).data], [0]);
  assert.deepEqual([...toGray4(solid(1, 1, [0, 255, 0, 255]), 1, 1).data], [9]);
  assert.ok(toGray4(solid(1, 1, [128, 128, 128, 255]), 1, 1, { gamma: 2 }).data[0]! < toGray4(solid(1, 1, [128, 128, 128, 255]), 1, 1).data[0]!);
});

test('error diffusion keeps the average brightness of an in-between grey', () => {
  const grey = solid(64, 64, [94, 94, 94, 255]);
  const target = (94 / 255) * 15;
  for (const dither of ['atkinson', 'floyd-steinberg'] as const) {
    const img = toGray4(grey, 64, 64, { dither });
    const mean = img.data.reduce((a, b) => a + b, 0) / img.data.length;
    assert.ok(Math.abs(mean - target) < 0.15, `${dither} mean ${mean}`);
    assert.ok(new Set(img.data).size > 1, `${dither} should mix levels`);
  }
  assert.equal(new Set(toGray4(grey, 64, 64, { dither: 'none' }).data).size, 1);
});

test('resize fits images with contain, cover and stretch', () => {
  const src = { width: 4, height: 2, rgba: solid(4, 2, [255, 255, 255, 255]) };
  const contain = resize(src, 8, 8, { fit: 'contain' });
  const alphaAt = (img: { width: number; rgba: Uint8Array }, x: number, y: number) => img.rgba[(y * img.width + x) * 4 + 3];
  assert.equal(alphaAt(contain, 0, 0), 0);
  assert.equal(alphaAt(contain, 0, 4), 255);
  assert.equal(alphaAt(contain, 7, 7), 0);
  const cover = resize(src, 8, 8, { fit: 'cover' });
  assert.ok(cover.rgba.every((v) => v === 255));
  const stretch = resize(src, 3, 5, { fit: 'stretch', filter: 'bilinear' });
  assert.equal(stretch.width, 3);
  assert.ok(stretch.rgba.every((v) => v === 255));
  const stripes = { width: 4, height: 1, rgba: Uint8Array.of(0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255) };
  assert.deepEqual([...resize(stripes, 2, 1, { fit: 'stretch' }).rgba], [128, 128, 128, 255, 128, 128, 128, 255]);
});

test('imageToGray4 sniffs PNG and JPEG bytes', () => {
  const png = encodePng({ width: 4, height: 4, channels: 3, data: solid(4, 4, [255, 255, 255, 255]).filter((_, i) => i % 4 !== 3) });
  const fromPng = imageToGray4(png, { width: 8, height: 8, fit: 'stretch', dither: 'none' });
  assert.equal(fromPng.width, 8);
  assert.ok(fromPng.data.every((v) => v === 15));
  const fromJpeg = imageToGray4(jpeg('s420'), { width: 40, height: 26, fit: 'contain' });
  assert.equal(fromJpeg.data.length, 40 * 26);
  assert.ok(fromJpeg.data[0]! < fromJpeg.data[40 * 26 - 1]!);
  assert.throws(() => imageToGray4(Uint8Array.of(1, 2, 3), { width: 1, height: 1 }), /unsupported/);
});
