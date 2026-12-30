import type { Gray4Image } from './types.ts';

export function createGray4(width: number, height: number, fill = 0): Gray4Image {
  return { width, height, data: new Uint8Array(width * height).fill(fill & 15) };
}

export function packGray4(image: Gray4Image): Uint8Array {
  const rowBytes = Math.ceil(image.width / 2);
  const out = new Uint8Array(rowBytes * image.height);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const v = (image.data[y * image.width + x] ?? 0) & 15;
      const i = y * rowBytes + (x >> 1);
      out[i] = (out[i] ?? 0) | (x & 1 ? v : v << 4);
    }
  }
  return out;
}

export function unpackGray4(packed: Uint8Array, width: number, height: number): Gray4Image {
  const rowBytes = Math.ceil(width / 2);
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const b = packed[y * rowBytes + (x >> 1)] ?? 0;
      data[y * width + x] = x & 1 ? b & 15 : b >> 4;
    }
  }
  return { width, height, data };
}

export function fnv1a(bytes: Uint8Array | string): string {
  const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ data.length;
  for (let i = 0; i < data.length; i++) {
    const v = data[i]!;
    a = Math.imul(a ^ v, 0x01000193);
    b = Math.imul(b ^ v, 0x5bd1e995);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

export function hashGray4(image: Gray4Image): string {
  return `${image.width}x${image.height}:${fnv1a(image.data)}`;
}
