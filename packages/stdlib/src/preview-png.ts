import { HARDWARE_LIMITS as L } from '@almighty/sdk-spec';
import type { ImageContainerPropertyJson, ListContainerPropertyJson, TextContainerPropertyJson } from '@almighty/sdk-spec';
import { pxTruncate } from '@evenrealities/pretext';
import { Canvas } from './canvas.ts';
import { encodePng } from './png.ts';
import { advancePx, contentBox, sanitizeGlyphs, utf8Bytes, wrapText, type Box } from './text.ts';
import type { Gray4Image, PageSpec, Screen } from './types.ts';

export const LIST_ROW_HEIGHT = 40;

type Kind = 'text' | 'list' | 'image';
type AnyContainer = TextContainerPropertyJson | ListContainerPropertyJson | ImageContainerPropertyJson;

interface Entry {
  kind: Kind;
  c: AnyContainer;
  order: number;
}

function entries(page: PageSpec): Entry[] {
  const out: Entry[] = [];
  const add = (kind: Kind, list: readonly AnyContainer[] | undefined) => list?.forEach((c) => out.push({ kind, c, order: out.length }));
  add('text', page.textObject);
  add('list', page.listObject);
  add('image', page.imageObject);
  return out;
}

function frame(c: AnyContainer): Box {
  return { x: c.xPosition ?? 0, y: c.yPosition ?? 0, width: c.width ?? 0, height: c.height ?? 0 };
}

function intersect(a: Box, b: Box): Box {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return { x, y, width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x), height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y) };
}

function textLevel(textColor: unknown): number {
  return typeof textColor === 'number' ? Math.max(3, Math.round((textColor * 15) / 4)) : 15;
}

function drawLine(canvas: Canvas, x: number, top: number, line: string, level: number): void {
  const cps = Array.from(line, (c) => c.codePointAt(0)!);
  cps.forEach((cp, i) => {
    const adv = advancePx(cp, cps[i + 1] ?? 0);
    if (cp > 0x20 && cp < 0x7f) canvas.glyph(x + Math.max(0, Math.floor((adv - 10) / 2)), top + 6, String.fromCodePoint(cp), 2, level);
    else if (cp !== 0x20) canvas.rect(x + 1, top + 4, Math.max(2, adv - 2), 19, { level });
    x += adv;
  });
}

export function rasterizeScreen(screen: Screen, opts: { selectedListIndex?: Record<number, number> } = {}): Gray4Image {
  const canvas = new Canvas(L.displayWidth, L.displayHeight);
  const sorted = entries(screen.page).sort((a, b) => (a.c.zOrderIndex ?? 0) - (b.c.zOrderIndex ?? 0) || a.order - b.order);
  for (const { kind, c } of sorted) {
    const box = frame(c);
    canvas.clip = box;
    if (kind === 'image') {
      const img = screen.images?.get(c.containerID ?? -1);
      if (img) canvas.blit(img, box.x, box.y);
      else canvas.rect(box.x, box.y, box.width, box.height, { level: 4 });
      continue;
    }
    const t = c as TextContainerPropertyJson;
    if ((t.borderWidth ?? 0) > 0) canvas.roundRect(box.x, box.y, box.width, box.height, t.borderRadius ?? 0, { level: t.borderColor ?? 15, width: t.borderWidth ?? 0 });
    const inner = contentBox(t);
    canvas.clip = intersect(box, inner);
    if (kind === 'text') {
      const level = textLevel(t.textColor);
      wrapText(t.content ?? '', inner.width).forEach((line, i) => drawLine(canvas, inner.x, inner.y + i * L.lineHeight, line, level));
      continue;
    }
    const items = (c as ListContainerPropertyJson).itemContainer;
    const names = (items?.itemName ?? []).slice(0, items?.itemCount ?? Infinity);
    const itemW = Math.min(inner.width, items?.itemWidth || inner.width);
    const visible = Math.max(1, Math.floor(inner.height / LIST_ROW_HEIGHT));
    const selected = Math.max(0, Math.min(names.length - 1, opts.selectedListIndex?.[c.containerID ?? -1] ?? 0));
    const first = Math.max(0, selected - visible + 1);
    names.slice(first, first + visible + 1).forEach((name, r) => {
      const top = inner.y + r * LIST_ROW_HEIGHT;
      drawLine(canvas, inner.x + 8, top + (LIST_ROW_HEIGHT - L.lineHeight) / 2, pxTruncate(name, itemW - 16), 15);
      if (first + r === selected && items?.isItemSelectBorderEn) canvas.roundRect(inner.x, top + 1, itemW, LIST_ROW_HEIGHT - 2, 6, { level: 15, width: 2 });
    });
  }
  return canvas.toImage();
}

export function gray4ToRgbPng(image: Gray4Image): Uint8Array {
  const rgb = new Uint8Array(image.width * image.height * 3);
  for (let i = 0; i < image.data.length; i++) rgb[i * 3 + 1] = image.data[i]! * 17;
  return encodePng({ width: image.width, height: image.height, channels: 3, data: rgb });
}

export function renderScreenPng(screen: Screen, opts: { selectedListIndex?: Record<number, number> } = {}): Uint8Array {
  return gray4ToRgbPng(rasterizeScreen(screen, opts));
}

export interface LayoutContainer {
  kind: Kind;
  id: number | undefined;
  name: string | undefined;
  x: number;
  y: number;
  width: number;
  height: number;
  bytes?: number;
  byteLimit?: number;
  lines?: string[];
  lineCount?: number;
  visibleLines?: number;
  overflow: boolean;
}

export function analyzeLayout(page: PageSpec, opts: { mode?: 'startup' | 'upgrade' } = {}): { containers: LayoutContainer[]; warnings: string[] } {
  const mode = opts.mode ?? 'startup';
  const byteLimit = mode === 'startup' ? L.startupTextBytes : L.upgradeTextBytes;
  const warnings: string[] = [];
  const all = entries(page);
  const label = ({ kind, c }: Entry) => `${kind} container ${c.containerName ? `"${c.containerName}" ` : ''}(id ${c.containerID ?? '?'})`;
  const containers = all.map((e): LayoutContainer => {
    const { kind, c } = e;
    const base = { kind, id: c.containerID, name: c.containerName, ...frame(c), overflow: false };
    const who = label(e);
    if ((c.containerName?.length ?? 0) > L.containerNameChars) warnings.push(`${who} has a name longer than ${L.containerNameChars} characters.`);
    if (kind === 'image') {
      if (base.width < L.imageMinWidth || base.width > L.imageMaxWidth || base.height < L.imageMinHeight || base.height > L.imageMaxHeight)
        warnings.push(`${who} is ${base.width}x${base.height}; images must be ${L.imageMinWidth}..${L.imageMaxWidth} x ${L.imageMinHeight}..${L.imageMaxHeight}.`);
      return base;
    }
    const inner = contentBox(c as TextContainerPropertyJson);
    if (kind === 'list') {
      const items = (c as ListContainerPropertyJson).itemContainer;
      const lines = items?.itemName ?? [];
      const visibleLines = Math.floor(inner.height / LIST_ROW_HEIGHT);
      if (lines.length > L.listItemsMax) warnings.push(`${who} has ${lines.length} items; the limit is ${L.listItemsMax}.`);
      lines.forEach((n, i) => utf8Bytes(n) > L.listItemBytes && warnings.push(`${who} item ${i} is ${utf8Bytes(n)} bytes; the limit is ${L.listItemBytes}.`));
      return { ...base, lines, lineCount: lines.length, visibleLines, overflow: lines.length > visibleLines };
    }
    const content = (c as TextContainerPropertyJson).content ?? '';
    const bytes = utf8Bytes(content);
    const lines = wrapText(content, inner.width);
    const visibleLines = Math.floor(inner.height / L.lineHeight);
    const overflow = lines.length > visibleLines;
    if (bytes > byteLimit) warnings.push(`${who} has ${bytes} bytes of text; the ${mode} limit is ${byteLimit}.`);
    if (overflow) warnings.push(`${who} overflows: ${lines.length} lines of text but only ${visibleLines} fit, so ${lines.length - visibleLines} are hidden.`);
    const { dropped } = sanitizeGlyphs(content);
    if (dropped.length) warnings.push(`${who} uses characters the glasses font lacks: ${dropped.map((d) => `U+${d.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`).join(' ')}.`);
    return { ...base, bytes, byteLimit, lines, lineCount: lines.length, visibleLines, overflow };
  });
  const screen = { x: 0, y: 0, width: L.displayWidth, height: L.displayHeight };
  all.forEach((e, i) => {
    const a = frame(e.c);
    const inside = intersect(a, screen);
    if (inside.width !== a.width || inside.height !== a.height) warnings.push(`${label(e)} extends outside the ${L.displayWidth}x${L.displayHeight} screen.`);
    for (const other of all.slice(i + 1)) {
      const o = intersect(a, frame(other.c));
      if (o.width > 0 && o.height > 0) warnings.push(`${label(e)} overlaps ${label(other)}.`);
    }
  });
  const textList = (page.textObject?.length ?? 0) + (page.listObject?.length ?? 0);
  const images = page.imageObject?.length ?? 0;
  if (all.length > L.containersMax) warnings.push(`The page has ${all.length} containers; the limit is ${L.containersMax}.`);
  if (textList > L.textContainersMax) warnings.push(`The page has ${textList} text and list containers; the limit is ${L.textContainersMax}.`);
  if (images > L.imageContainersMax) warnings.push(`The page has ${images} image containers; the limit is ${L.imageContainersMax}.`);
  const capture = all.filter((e) => e.c.isEventCapture === 1).length;
  if (capture !== 1) warnings.push(`${capture} containers set isEventCapture: 1; exactly one must.`);
  const ids = new Map<number, Entry[]>();
  for (const e of all) if (e.c.containerID !== undefined) ids.set(e.c.containerID, [...(ids.get(e.c.containerID) ?? []), e]);
  for (const [id, list] of ids) if (list.length > 1) warnings.push(`Container ID ${id} is used by ${list.length} containers: ${list.map(label).join(', ')}.`);
  const menu = page.menuObject?.menuItems ?? [];
  if (menu.length > L.menuItemsMax) warnings.push(`The menu has ${menu.length} items; the limit is ${L.menuItemsMax}.`);
  menu.forEach((m, i) => utf8Bytes(m.itemName ?? '') > L.menuItemNameBytes && warnings.push(`Menu item ${i} is ${utf8Bytes(m.itemName ?? '')} bytes; the limit is ${L.menuItemNameBytes}.`));
  return { containers, warnings };
}
