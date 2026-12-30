import { getAdvW, getTextWidth, measureTextWrap } from '@evenrealities/pretext';
import { HARDWARE_LIMITS } from '@almighty/sdk-spec';

const encoder = new TextEncoder();

export function utf8Bytes(s: string): number {
  return encoder.encode(s).length;
}

export function fitUtf8(s: string, maxBytes: number): string {
  let used = 0;
  let out = '';
  for (const ch of s) {
    const n = utf8Bytes(ch);
    if (used + n > maxBytes) break;
    used += n;
    out += ch;
  }
  return out;
}

export function sanitizeGlyphs(s: string): { text: string; dropped: string[] } {
  let text = '';
  const dropped = new Set<string>();
  for (const ch of s) {
    if (ch === '\n' || ch === ' ') text += ch;
    else if (ch === '\t') text += ' ';
    else if (getAdvW(ch.codePointAt(0)!) === 0) dropped.add(ch);
    else text += ch;
  }
  return { text, dropped: [...dropped] };
}

export function advancePx(cp: number, next = 0): number {
  if (getAdvW(cp) === 0) return cp >= 32 ? 4 : 0;
  if (next <= 0) return (getAdvW(cp) + 8) >> 4;
  const nextCh = String.fromCodePoint(next);
  return getTextWidth(String.fromCodePoint(cp) + nextCh) - getTextWidth(nextCh);
}

const NO_START = new Set(Array.from('、。，．」』）】〕〉》！？ーゃゅょっぁぃぅぇぉャュョッァィゥェォ', (c) => c.codePointAt(0)!));
const NO_END = new Set(Array.from('「『（【〔〈《', (c) => c.codePointAt(0)!));

function isBreakable(cp: number): boolean {
  if (cp === 32 || cp === 45) return true;
  return (cp >= 0x2e80 && cp <= 0x318f) || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xffef);
}

export function wrapText(s: string, maxWidthPx: number): string[] {
  if (!s) return [];
  const cps = Array.from(s, (c) => c.codePointAt(0)!);
  const lines: string[] = [];
  const emit = (from: number, to: number) => lines.push(String.fromCodePoint(...cps.slice(from, to)));
  let start = 0;
  let width = 0;
  let lastBreak = -1;
  let i = 0;
  while (i < cps.length) {
    const cp = cps[i]!;
    if (cp === 10) {
      emit(start, i);
      start = ++i;
      width = 0;
      lastBreak = -1;
      continue;
    }
    if (width === 0 && cp === 32 && i === start) {
      start = ++i;
      continue;
    }
    const adv = advancePx(cp, cps[i + 1] ?? 0);
    if (width + adv <= maxWidthPx || i === start) {
      width += adv;
      if (isBreakable(cp)) lastBreak = i;
      i++;
      continue;
    }
    if (cp === 32) {
      emit(start, i);
      start = ++i;
    } else {
      let next = lastBreak !== -1 ? lastBreak + 1 : i;
      while (next > start + 1 && (NO_START.has(cps[next]!) || NO_END.has(cps[next - 1]!))) next--;
      emit(start, cps[next - 1] === 32 ? next - 1 : next);
      const hard = next === i;
      start = i = next;
      lastBreak = -1;
      width = hard ? adv : 0;
      if (hard) i++;
      continue;
    }
    width = 0;
    lastBreak = -1;
  }
  emit(start, cps.length);
  return lines;
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function contentBox(c: { xPosition?: number; yPosition?: number; width?: number; height?: number; borderWidth?: number; paddingLength?: number }): Box {
  const inset = (c.borderWidth ?? 0) + (c.paddingLength ?? 0);
  return {
    x: (c.xPosition ?? 0) + inset,
    y: (c.yPosition ?? 0) + inset,
    width: Math.max(0, (c.width ?? 0) - 2 * inset),
    height: Math.max(0, (c.height ?? 0) - 2 * inset),
  };
}

export function paginate(s: string, opts: { width: number; height: number; lineHeight?: number }): string[][] {
  const perPage = Math.max(1, Math.floor(opts.height / (opts.lineHeight ?? HARDWARE_LIMITS.lineHeight)));
  const lines = wrapText(s, opts.width);
  const pages: string[][] = [];
  for (let i = 0; i < lines.length; i += perPage) pages.push(lines.slice(i, i + perPage));
  return pages;
}

export function measure(s: string, maxWidthPx: number): { lineCount: number; height: number; lineWidths: number[] } {
  return measureTextWrap(s, maxWidthPx);
}
