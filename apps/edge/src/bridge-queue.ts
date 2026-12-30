import { invokeSdk, resolveMethod, type BridgeLike, type SdkCall } from '@almighty/sdk-spec';
import { createInputGuard, fnv1a, pageHash, type Clock, type InputEvent, type InputGuard } from '@almighty/stdlib';

export type PageJson = Record<string, unknown>;

export interface ShadowPage {
  readonly page: PageJson;
  readonly images: ReadonlyMap<number, PageJson>;
}

export interface CallRecord {
  readonly method: string;
  readonly ok: boolean;
  readonly live: boolean;
  readonly at: number;
}

export interface BridgeQueue {
  call(call: SdkCall): Promise<unknown>;
  user(call: SdkCall): Promise<unknown>;
  draw(call: SdkCall): Promise<unknown>;
  restore(): Promise<void>;
  accept(ev: InputEvent): boolean;
  pageHash(): string | undefined;
  setOverlay(on: boolean): void;
  setPaused(on: boolean): void;
  invalidateSession(): void;
  idle(): Promise<void>;
  readonly shadow: ShadowPage | null;
  readonly overlay: boolean;
  readonly paused: boolean;
}

export interface BridgeQueueOptions {
  readonly bridge: BridgeLike;
  readonly clock: Clock;
  readonly guardMs?: number;
  readonly observe?: (record: CallRecord) => void;
}

type RenderMethod = 'createStartUpPageContainer' | 'rebuildPageContainer' | 'textContainerUpgrade' | 'updateImageRawData';

const RENDER_METHODS: ReadonlySet<string> = new Set<RenderMethod>(['createStartUpPageContainer', 'rebuildPageContainer', 'textContainerUpgrade', 'updateImageRawData']);

const SHADOW_RESULT: Readonly<Record<RenderMethod, unknown>> = {
  createStartUpPageContainer: 0,
  rebuildPageContainer: true,
  textContainerUpgrade: true,
  updateImageRawData: 'success',
};

const isRecord = (v: unknown): v is PageJson => typeof v === 'object' && v !== null && !Array.isArray(v);

const renderMethod = (call: SdkCall): RenderMethod | undefined => {
  const name = resolveMethod(call.method)?.name ?? call.method;
  return RENDER_METHODS.has(name) ? (name as RenderMethod) : undefined;
};

export function patchText(prev: string, text: string, offset: number | undefined, length: number | undefined): string {
  if (offset === undefined) return text;
  const chars = [...prev];
  return [...chars.slice(0, offset), text, ...chars.slice(offset + (length ?? chars.length - offset))].join('');
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function upgradeShadow(page: PageJson, args: PageJson): PageJson {
  const texts = page['textObject'];
  if (!Array.isArray(texts)) return page;
  const id = num(args['containerID']);
  const name = typeof args['containerName'] === 'string' ? args['containerName'] : undefined;
  const index = texts.findIndex((t) => isRecord(t) && (id !== undefined ? t['containerID'] === id : t['containerName'] === name));
  const target = texts[index];
  if (!isRecord(target)) return page;
  const content = typeof args['content'] === 'string' ? args['content'] : '';
  const next: PageJson = { ...target, content: patchText(typeof target['content'] === 'string' ? target['content'] : '', content, num(args['contentOffset']), num(args['contentLength'])) };
  if (args['textColor'] !== undefined) next['textColor'] = args['textColor'];
  const textObject = texts.slice();
  textObject[index] = next;
  return { ...page, textObject };
}

export function createBridgeQueue({ bridge, clock, guardMs = 400, observe }: BridgeQueueOptions): BridgeQueue {
  const guard: InputGuard = createInputGuard({ afterRebuildMs: guardMs, afterUpgradeMs: 0, clock });
  let tail: Promise<unknown> = Promise.resolve();
  let shadow: ShadowPage | null = null;
  let created = false;
  let overlay = false;
  let paused = false;

  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task);
    tail = run.catch(() => undefined);
    return run;
  };

  const applyShadow = (method: RenderMethod, args: PageJson): void => {
    if (method === 'createStartUpPageContainer' || method === 'rebuildPageContainer') {
      shadow = { page: structuredClone(args), images: new Map() };
      return;
    }
    if (!shadow) return;
    if (method === 'textContainerUpgrade') {
      shadow = { page: upgradeShadow(shadow.page, args), images: shadow.images };
      return;
    }
    const id = num(args['containerID']);
    if (id === undefined) return;
    const images = new Map(shadow.images);
    images.set(id, structuredClone(args));
    shadow = { page: shadow.page, images };
  };

  const execute = async (call: SdkCall, method: RenderMethod | undefined): Promise<unknown> => {
    let effective = call;
    if (method === 'createStartUpPageContainer' && created) effective = { method: 'rebuildPageContainer', args: call.args ?? [] };
    if (method === 'rebuildPageContainer' && !created) effective = { method: 'createStartUpPageContainer', args: call.args ?? [] };
    let ok = false;
    try {
      let value = await invokeSdk(bridge, effective);
      if (effective.method === 'createStartUpPageContainer' && typeof value === 'number' && value !== 0) {
        const rebuilt = await invokeSdk(bridge, { method: 'rebuildPageContainer', args: effective.args ?? [] });
        if (rebuilt !== false) value = 0;
      }
      ok = true;
      if (method === 'createStartUpPageContainer' || method === 'rebuildPageContainer') {
        created = true;
        guard.noteRender('rebuild');
        if (effective.method === call.method) return value;
        return method === 'createStartUpPageContainer' ? (value === false ? 1 : 0) : value === 0;
      }
      if (method === 'textContainerUpgrade') guard.noteRender('upgrade');
      return value;
    } finally {
      observe?.({ method: effective.method, ok, live: true, at: clock.now() });
    }
  };

  const firstArg = (call: SdkCall): PageJson => {
    const a = call.args?.[0];
    return isRecord(a) ? a : {};
  };

  return {
    call: (call) => serial(() => execute(call, renderMethod(call))),
    user: (call) =>
      serial(async () => {
        const method = renderMethod(call);
        if (!method) return execute(call, undefined);
        if (overlay || paused) {
          applyShadow(method, firstArg(call));
          observe?.({ method: call.method, ok: true, live: false, at: clock.now() });
          return SHADOW_RESULT[method];
        }
        const value = await execute(call, method);
        applyShadow(method, firstArg(call));
        return value;
      }),
    draw: (call) =>
      serial(async () => {
        const method = renderMethod(call);
        if (paused && method) return SHADOW_RESULT[method];
        return execute(call, method);
      }),
    restore: () =>
      serial(async () => {
        const current = shadow;
        if (!current || paused) return;
        await execute({ method: 'rebuildPageContainer', args: [current.page] }, 'rebuildPageContainer');
        for (const image of current.images.values()) await execute({ method: 'updateImageRawData', args: [image] }, 'updateImageRawData');
      }),
    accept: (ev) => guard.accept(ev),
    pageHash: () => (shadow ? pageHash(shadow.page) : undefined),
    setOverlay(on) {
      overlay = on;
    },
    setPaused(on) {
      paused = on;
    },
    invalidateSession() {
      created = false;
    },
    idle: () => serial(async () => undefined),
    get shadow() {
      return shadow;
    },
    get overlay() {
      return overlay;
    },
    get paused() {
      return paused;
    },
  };
}
