import { HARDWARE_LIMITS, type TextContainerPropertyJson } from '@almighty/sdk-spec';
import { hashGray4, packGray4 } from './gray4.ts';
import type { PageSpec, Screen, SdkCommand } from './types.ts';

export class RenderLimitError extends Error {
  readonly containerID: number | undefined;
  readonly bytes: number;

  constructor(containerID: number | undefined, bytes: number) {
    super(`text container ${containerID ?? '?'} holds ${bytes} UTF-8 bytes, above ${HARDWARE_LIMITS.upgradeTextBytes}`);
    this.name = 'RenderLimitError';
    this.containerID = containerID;
    this.bytes = bytes;
  }
}

export interface RenderPlan {
  readonly commands: SdkCommand[];
  readonly warnings: string[];
}

export interface RenderPlanner {
  plan(next: Screen): RenderPlan;
  commit(screen: Screen): void;
  reset(): void;
  readonly current: Screen | null;
}

export interface PartialUpgrade {
  readonly contentOffset: number;
  readonly contentLength: number;
  readonly content: string;
}

const encoder = new TextEncoder();

const byteLength = (text: string): number => encoder.encode(text).byteLength;

export function utf8Prefix(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const n = byteLength(ch);
    if (bytes + n > maxBytes) break;
    bytes += n;
    end += ch.length;
  }
  return text.slice(0, end);
}

export function partialUpgrade(prev: string, next: string): PartialUpgrade | null {
  if (prev === next) return null;
  const a = [...prev];
  const b = [...next];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return { contentOffset: start, contentLength: endA - start, content: b.slice(start, endB).join('') };
}

export interface TextTarget {
  readonly containerID?: number;
  readonly containerName?: string;
  readonly textColor?: number;
}

export function upgradeTextCommand(target: TextTarget, content: string, prev?: string): SdkCommand {
  const args: Record<string, unknown> = { containerID: target.containerID, containerName: target.containerName };
  const partial = prev === undefined ? null : partialUpgrade(prev, content);
  if (partial) Object.assign(args, partial);
  else args['content'] = content;
  if (target.textColor !== undefined) args['textColor'] = target.textColor;
  return { method: 'textContainerUpgrade', args: [args] };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function structureKey(page: PageSpec): string {
  const textObject = page.textObject?.map(({ content: _c, textColor: _t, ...rest }) => rest);
  return canonical({ ...page, textObject });
}

const containerCount = (page: PageSpec): number =>
  (page.textObject?.length ?? 0) + (page.listObject?.length ?? 0) + (page.imageObject?.length ?? 0);

const textKey = (t: TextContainerPropertyJson, i: number): string => `${t.containerID ?? `#${i}`}`;

export function createRenderPlanner({ overflow = 'throw' }: { overflow?: 'throw' | 'truncate' } = {}): RenderPlanner {
  let last: Screen | null = null;
  let lastStructure = '';
  let lastImages = new Map<number, string>();

  const fitText = (t: TextContainerPropertyJson, warnings: string[]): string => {
    const content = t.content ?? '';
    const bytes = byteLength(content);
    if (bytes <= HARDWARE_LIMITS.upgradeTextBytes) return content;
    warnings.push(`text container ${t.containerID ?? '?'} is ${bytes} bytes, limit ${HARDWARE_LIMITS.upgradeTextBytes}`);
    if (overflow !== 'truncate') throw new RenderLimitError(t.containerID, bytes);
    return utf8Prefix(content, HARDWARE_LIMITS.upgradeTextBytes);
  };

  const imageCommands = (next: Screen, force: boolean): { commands: SdkCommand[]; hashes: Map<number, string> } => {
    const commands: SdkCommand[] = [];
    const hashes = new Map<number, string>();
    for (const c of next.page.imageObject ?? []) {
      if (c.containerID === undefined) continue;
      const image = next.images?.get(c.containerID);
      if (!image) continue;
      const hash = hashGray4(image);
      hashes.set(c.containerID, hash);
      if (!force && lastImages.get(c.containerID) === hash) continue;
      commands.push({
        method: 'updateImageRawData',
        args: [{ containerID: c.containerID, containerName: c.containerName, imageData: Array.from(packGray4(image)) }],
      });
    }
    return { commands, hashes };
  };

  const plan = (next: Screen): RenderPlan => {
    const warnings: string[] = [];
    const commands: SdkCommand[] = [];
    const structure = structureKey(next.page);
    const texts = (next.page.textObject ?? []).map((t) => ({ t, content: fitText(t, warnings) }));

    if (last && structure === lastStructure) {
      const prevTexts = new Map((last.page.textObject ?? []).map((t, i) => [textKey(t, i), t]));
      texts.forEach(({ t, content }, i) => {
        const prev = prevTexts.get(textKey(t, i));
        if (prev && (prev.content ?? '') === content && prev.textColor === t.textColor) return;
        commands.push(upgradeTextCommand(t, content));
      });
      const images = imageCommands(next, false);
      commands.push(...images.commands);
      lastImages = images.hashes;
    } else {
      const followUps: SdkCommand[] = [];
      const textObject = texts.map(({ t, content }) => {
        if (byteLength(content) <= HARDWARE_LIMITS.startupTextBytes) return { ...t, content };
        followUps.push(upgradeTextCommand(t, content));
        return { ...t, content: utf8Prefix(content, HARDWARE_LIMITS.startupTextBytes) };
      });
      const page: Record<string, unknown> = { containerTotalNum: containerCount(next.page), ...next.page };
      if (next.page.textObject) page['textObject'] = textObject;
      commands.push({ method: last ? 'rebuildPageContainer' : 'createStartUpPageContainer', args: [page] });
      commands.push(...followUps);
      const images = imageCommands(next, true);
      commands.push(...images.commands);
      lastImages = images.hashes;
    }

    last = {
      page: { ...next.page, ...(next.page.textObject ? { textObject: texts.map(({ t, content }) => ({ ...t, content })) } : {}) },
      ...(next.images ? { images: next.images } : {}),
    };
    lastStructure = structure;
    return { commands, warnings };
  };

  return {
    plan,
    commit(screen) {
      last = screen;
      lastStructure = structureKey(screen.page);
      lastImages = new Map();
      for (const c of screen.page.imageObject ?? []) {
        const image = c.containerID === undefined ? undefined : screen.images?.get(c.containerID);
        if (image && c.containerID !== undefined) lastImages.set(c.containerID, hashGray4(image));
      }
    },
    reset() {
      last = null;
      lastStructure = '';
      lastImages = new Map();
    },
    get current() {
      return last;
    },
  };
}
