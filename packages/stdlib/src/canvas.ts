import { glyph5x7 } from './font5x7.ts';
import type { Box } from './text.ts';
import type { Gray4Image } from './types.ts';

export interface Stroke {
  level?: number;
  width?: number;
}

export type Point = readonly [number, number];

function insideRounded(px: number, py: number, x: number, y: number, w: number, h: number, r: number): boolean {
  const cx = px + 0.5;
  const cy = py + 0.5;
  if (cx < x || cy < y || cx > x + w || cy > y + h) return false;
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  const dx = Math.max(x + rr - cx, 0, cx - (x + w - rr));
  const dy = Math.max(y + rr - cy, 0, cy - (y + h - rr));
  return dx * dx + dy * dy <= rr * rr;
}

export class Canvas {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
  clip: Box | null = null;

  constructor(width = 576, height = 288, fill = 0) {
    this.width = width;
    this.height = height;
    this.data = new Uint8Array(width * height).fill(fill & 15);
  }

  set(x: number, y: number, level = 15): void {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const c = this.clip;
    if (c && (x < c.x || y < c.y || x >= c.x + c.width || y >= c.y + c.height)) return;
    this.data[y * this.width + x] = Math.max(0, Math.min(15, Math.round(level)));
  }

  get(x: number, y: number): number {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return 0;
    return this.data[y * this.width + x]!;
  }

  clear(level = 0): void {
    this.data.fill(level & 15);
  }

  fillRect(x: number, y: number, w: number, h: number, level = 15): void {
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(this.width, Math.round(x + w));
    const y1 = Math.min(this.height, Math.round(y + h));
    for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) this.set(xx, yy, level);
  }

  line(x0: number, y0: number, x1: number, y1: number, stroke: Stroke = {}): void {
    const level = stroke.level ?? 15;
    const w = Math.max(1, Math.round(stroke.width ?? 1));
    const off = Math.floor((w - 1) / 2);
    x0 = Math.round(x0);
    y0 = Math.round(y0);
    x1 = Math.round(x1);
    y1 = Math.round(y1);
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      if (w === 1) this.set(x0, y0, level);
      else this.fillRect(x0 - off, y0 - off, w, w, level);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        x0 += sx;
      }
      if (e2 <= dx) {
        err += dx;
        y0 += sy;
      }
    }
  }

  rect(x: number, y: number, w: number, h: number, stroke: Stroke = {}): void {
    this.roundRect(x, y, w, h, 0, stroke);
  }

  roundRect(x: number, y: number, w: number, h: number, radius: number, stroke: Stroke & { fill?: boolean } = {}): void {
    const t = Math.max(1, Math.round(stroke.width ?? 1));
    const level = stroke.level ?? 15;
    for (let py = Math.floor(y); py < Math.ceil(y + h); py++) {
      for (let px = Math.floor(x); px < Math.ceil(x + w); px++) {
        if (!insideRounded(px, py, x, y, w, h, radius)) continue;
        if (stroke.fill || !insideRounded(px, py, x + t, y + t, w - 2 * t, h - 2 * t, Math.max(0, radius - t))) this.set(px, py, level);
      }
    }
  }

  circle(cx: number, cy: number, r: number, stroke: Stroke = {}): void {
    const level = stroke.level ?? 15;
    let x = Math.round(r);
    let y = 0;
    let err = 1 - x;
    while (x >= y) {
      for (const [a, b] of [[x, y], [y, x], [-y, x], [-x, y], [-x, -y], [-y, -x], [y, -x], [x, -y]] as const) this.set(cx + a, cy + b, level);
      y++;
      if (err < 0) err += 2 * y + 1;
      else {
        x--;
        err += 2 * (y - x) + 1;
      }
    }
  }

  fillCircle(cx: number, cy: number, r: number, level = 15): void {
    for (let y = Math.ceil(-r); y <= r; y++) for (let x = Math.ceil(-r); x <= r; x++) if (x * x + y * y <= r * r + r) this.set(cx + x, cy + y, level);
  }

  polyline(points: readonly Point[], stroke: Stroke = {}): void {
    for (let i = 1; i < points.length; i++) this.line(points[i - 1]![0], points[i - 1]![1], points[i]![0], points[i]![1], stroke);
    if (points.length === 1) this.line(points[0]![0], points[0]![1], points[0]![0], points[0]![1], stroke);
  }

  arrow(x0: number, y0: number, x1: number, y1: number, stroke: Stroke & { head?: number } = {}): void {
    this.line(x0, y0, x1, y1, stroke);
    const head = stroke.head ?? 8;
    const angle = Math.atan2(y1 - y0, x1 - x0);
    for (const side of [-1, 1]) {
      const a = angle + Math.PI - (side * Math.PI) / 7;
      this.line(x1, y1, x1 + head * Math.cos(a), y1 + head * Math.sin(a), stroke);
    }
  }

  barChart(values: readonly number[], box: Box, opts: { level?: number; gap?: number; min?: number; max?: number } = {}): void {
    if (!values.length) return;
    const gap = opts.gap ?? 2;
    const min = opts.min ?? Math.min(0, ...values);
    const max = opts.max ?? Math.max(...values);
    const span = max - min || 1;
    const barW = (box.width - gap * (values.length - 1)) / values.length;
    values.forEach((v, i) => {
      const h = Math.round((Math.max(0, Math.min(1, (v - min) / span))) * box.height);
      const x = Math.round(box.x + i * (barW + gap));
      this.fillRect(x, box.y + box.height - h, Math.max(1, Math.round(box.x + i * (barW + gap) + barW) - x), h, opts.level ?? 15);
    });
  }

  sparkline(values: readonly number[], box: Box, opts: Stroke & { min?: number; max?: number } = {}): void {
    if (!values.length) return;
    const min = opts.min ?? Math.min(...values);
    const max = opts.max ?? Math.max(...values);
    const span = max - min || 1;
    const step = values.length > 1 ? (box.width - 1) / (values.length - 1) : 0;
    this.polyline(values.map((v, i) => [box.x + i * step, box.y + box.height - 1 - ((v - min) / span) * (box.height - 1)] as const), opts);
  }

  progress(box: Box, ratio: number, opts: { level?: number; radius?: number } = {}): void {
    const level = opts.level ?? 15;
    const r = opts.radius ?? 0;
    this.roundRect(box.x, box.y, box.width, box.height, r, { level });
    const inner = Math.round((box.width - 4) * Math.max(0, Math.min(1, ratio)));
    if (inner > 0) this.roundRect(box.x + 2, box.y + 2, inner, box.height - 4, Math.max(0, r - 2), { level, fill: true });
  }

  text5x7(x: number, y: number, s: string, opts: { scale?: number; level?: number } = {}): number {
    const scale = Math.max(1, Math.round(opts.scale ?? 1));
    const level = opts.level ?? 15;
    let cx = x;
    let cy = y;
    let widest = 0;
    for (const ch of s) {
      if (ch === '\n') {
        cx = x;
        cy += 8 * scale;
        continue;
      }
      this.glyph(cx, cy, ch, scale, level);
      cx += 6 * scale;
      widest = Math.max(widest, cx - x);
    }
    return widest;
  }

  glyph(x: number, y: number, ch: string, scale = 1, level = 15): void {
    const cols = glyph5x7(ch);
    for (let c = 0; c < 5; c++) for (let r = 0; r < 8; r++) if ((cols[c]! >> r) & 1) this.fillRect(x + c * scale, y + r * scale, scale, scale, level);
  }

  blit(image: Gray4Image, x: number, y: number): void {
    for (let yy = 0; yy < image.height; yy++) for (let xx = 0; xx < image.width; xx++) this.set(x + xx, y + yy, image.data[yy * image.width + xx]!);
  }

  toImage(): Gray4Image {
    return { width: this.width, height: this.height, data: this.data.slice() };
  }
}

export function splitTiles(image: Gray4Image, maxW = 288, maxH = 144): { x: number; y: number; image: Gray4Image }[] {
  const tiles: { x: number; y: number; image: Gray4Image }[] = [];
  for (let y = 0; y < image.height; y += maxH) {
    for (let x = 0; x < image.width; x += maxW) {
      const w = Math.min(maxW, image.width - x);
      const h = Math.min(maxH, image.height - y);
      const data = new Uint8Array(w * h);
      for (let r = 0; r < h; r++) data.set(image.data.subarray((y + r) * image.width + x, (y + r) * image.width + x + w), r * w);
      tiles.push({ x, y, image: { width: w, height: h, data } });
    }
  }
  return tiles;
}
