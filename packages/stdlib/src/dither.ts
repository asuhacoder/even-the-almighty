import { decodeJpeg } from './jpeg.ts';
import { decodePng, type DecodedImage } from './png.ts';
import type { Gray4Image } from './types.ts';

export type DitherMode = 'atkinson' | 'floyd-steinberg' | 'none';
export type Fit = 'contain' | 'cover' | 'stretch';

export interface Gray4Options {
  dither?: DitherMode;
  gamma?: number;
  invert?: boolean;
}

const KERNELS: Record<Exclude<DitherMode, 'none'>, readonly (readonly [number, number, number])[]> = {
  atkinson: [[1, 0, 1 / 8], [2, 0, 1 / 8], [-1, 1, 1 / 8], [0, 1, 1 / 8], [1, 1, 1 / 8], [0, 2, 1 / 8]],
  'floyd-steinberg': [[1, 0, 7 / 16], [-1, 1, 3 / 16], [0, 1, 5 / 16], [1, 1, 1 / 16]],
};

export function toGray4(rgba: Uint8Array, width: number, height: number, opts: Gray4Options = {}): Gray4Image {
  const gamma = opts.gamma ?? 1;
  const lum = new Float32Array(width * height);
  for (let i = 0; i < lum.length; i++) {
    const o = i * 4;
    let v = ((0.299 * rgba[o]! + 0.587 * rgba[o + 1]! + 0.114 * rgba[o + 2]!) * rgba[o + 3]!) / (255 * 255);
    if (gamma !== 1) v = v ** gamma;
    if (opts.invert) v = 1 - v;
    lum[i] = v * 15;
  }
  const data = new Uint8Array(width * height);
  const kernel = opts.dither && opts.dither !== 'none' ? KERNELS[opts.dither] : null;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const level = Math.max(0, Math.min(15, Math.round(lum[i]!)));
      data[i] = level;
      if (!kernel) continue;
      const err = lum[i]! - level;
      for (const [dx, dy, w] of kernel) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx >= 0 && nx < width && ny < height) lum[ny * width + nx]! += err * w;
      }
    }
  }
  return { width, height, data };
}

export interface ResizeOptions {
  fit?: Fit;
  filter?: 'box' | 'bilinear';
}

export function resize(src: DecodedImage, width: number, height: number, opts: ResizeOptions = {}): DecodedImage {
  const fit = opts.fit ?? 'contain';
  let sx = 0;
  let sy = 0;
  let sw = src.width;
  let sh = src.height;
  let dx = 0;
  let dy = 0;
  let dw = width;
  let dh = height;
  if (fit !== 'stretch') {
    const scale = fit === 'contain' ? Math.min(width / sw, height / sh) : Math.max(width / sw, height / sh);
    if (fit === 'contain') {
      dw = Math.max(1, Math.round(sw * scale));
      dh = Math.max(1, Math.round(sh * scale));
      dx = Math.floor((width - dw) / 2);
      dy = Math.floor((height - dh) / 2);
    } else {
      sw = width / scale;
      sh = height / scale;
      sx = (src.width - sw) / 2;
      sy = (src.height - sh) / 2;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  const px = (x: number, y: number, c: number) => src.rgba[(Math.min(src.height - 1, Math.max(0, y)) * src.width + Math.min(src.width - 1, Math.max(0, x))) * 4 + c]!;
  const fx = sw / dw;
  const fy = sh / dh;
  const box = (opts.filter ?? 'box') === 'box' && (fx > 1 || fy > 1);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const o = ((y + dy) * width + x + dx) * 4;
      if (box) {
        const x0 = Math.floor(sx + x * fx);
        const y0 = Math.floor(sy + y * fy);
        const x1 = Math.max(x0 + 1, Math.floor(sx + (x + 1) * fx));
        const y1 = Math.max(y0 + 1, Math.floor(sy + (y + 1) * fy));
        const sum = [0, 0, 0, 0];
        for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) for (let c = 0; c < 4; c++) sum[c]! += px(xx, yy, c);
        const n = (x1 - x0) * (y1 - y0);
        for (let c = 0; c < 4; c++) rgba[o + c] = Math.round(sum[c]! / n);
      } else {
        const fxp = sx + (x + 0.5) * fx - 0.5;
        const fyp = sy + (y + 0.5) * fy - 0.5;
        const x0 = Math.floor(fxp);
        const y0 = Math.floor(fyp);
        const tx = fxp - x0;
        const ty = fyp - y0;
        for (let c = 0; c < 4; c++) {
          const top = px(x0, y0, c) * (1 - tx) + px(x0 + 1, y0, c) * tx;
          const bottom = px(x0, y0 + 1, c) * (1 - tx) + px(x0 + 1, y0 + 1, c) * tx;
          rgba[o + c] = Math.round(top * (1 - ty) + bottom * ty);
        }
      }
    }
  }
  return { width, height, rgba };
}

export function decodeImage(bytes: Uint8Array): DecodedImage {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return decodePng(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return decodeJpeg(bytes);
  throw new Error('decodeImage: unsupported image format (PNG or JPEG expected)');
}

export function imageToGray4(bytes: Uint8Array, opts: Gray4Options & ResizeOptions & { width: number; height: number }): Gray4Image {
  const img = resize(decodeImage(bytes), opts.width, opts.height, opts);
  return toGray4(img.rgba, img.width, img.height, { dither: opts.dither ?? 'atkinson', gamma: opts.gamma, invert: opts.invert });
}
