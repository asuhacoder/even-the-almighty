import type { SdkCall } from '@almighty/sdk-spec';
import type { Clock, TimerHandle } from '@almighty/stdlib';
import type { EdgeHealth } from '@almighty/wire';
import type { StorageLike } from './offline.ts';

export const BAD_HASHES_KEY = 'almighty.badEdgeHashes';

export interface EdgeModuleApi {
  readonly root: unknown;
  send(topic: string, data: unknown): void;
  on(topic: string, callback: (data: unknown) => void): () => void;
  readonly sdk: { call(method: string, ...args: unknown[]): Promise<unknown> };
  ready(): void;
}

export interface EdgeModuleOptions {
  readonly load: (code: string) => Promise<{ default?: unknown }>;
  readonly storage: StorageLike;
  readonly clock: Clock;
  readonly root: unknown;
  readonly send: (topic: string, data: unknown) => void;
  readonly sdk: (call: SdkCall) => Promise<unknown>;
  readonly report: (health: Omit<EdgeHealth, 't'>) => void;
  readonly probationMs?: number;
}

export type MountResult = 'mounted' | 'failed' | 'blacklisted';

export interface EdgeModules {
  mount(hash: string, code: string): Promise<MountResult>;
  dispatch(topic: string, data: unknown): void;
  unmount(): void;
  badHashes(): Promise<string[]>;
  readonly current: string | null;
  readonly armedTimers: number;
}

export function blobModuleLoader(code: string): Promise<{ default?: unknown }> {
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  return (import(/* @vite-ignore */ url) as Promise<{ default?: unknown }>).finally(() => URL.revokeObjectURL(url));
}

export function createEdgeModules(opts: EdgeModuleOptions): EdgeModules {
  const { clock, probationMs = 10_000 } = opts;
  let current: string | null = null;
  let generation = 0;
  let timer: TimerHandle | null = null;
  let cleanup: (() => void) | null = null;
  let topics = new Map<string, Set<(data: unknown) => void>>();

  const disarm = (): void => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
  };

  const readBad = async (): Promise<string[]> => {
    try {
      const value: unknown = JSON.parse((await opts.storage.get(BAD_HASHES_KEY)) || '[]');
      return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  };

  const unmount = (): void => {
    generation++;
    disarm();
    const done = cleanup;
    cleanup = null;
    topics = new Map();
    current = null;
    try {
      done?.();
    } catch {
      void 0;
    }
    const root = opts.root as { replaceChildren?: () => void } | null;
    root?.replaceChildren?.();
  };

  const fail = async (hash: string, error: string): Promise<MountResult> => {
    unmount();
    const bad = await readBad();
    if (!bad.includes(hash)) await opts.storage.set(BAD_HASHES_KEY, JSON.stringify([...bad, hash]));
    opts.report({ bundleHash: hash, ok: false, error });
    return 'failed';
  };

  return {
    async mount(hash, code) {
      unmount();
      if ((await readBad()).includes(hash)) {
        opts.report({ bundleHash: hash, ok: false, error: 'blacklisted' });
        return 'blacklisted';
      }
      const gen = generation;
      current = hash;
      let isReady = false;
      let settle: (result: MountResult) => void = () => undefined;
      const outcome = new Promise<MountResult>((resolve) => (settle = resolve));
      const failOnce = (error: string): void => {
        if (gen !== generation || isReady) return;
        void fail(hash, error).then(settle);
      };
      const api: EdgeModuleApi = {
        root: opts.root,
        send: (topic, data) => gen === generation && opts.send(topic, data),
        on(topic, callback) {
          const set = topics.get(topic) ?? new Set();
          topics.set(topic, set);
          set.add(callback);
          return () => set.delete(callback);
        },
        sdk: { call: (method, ...args) => opts.sdk({ method, args }) },
        ready() {
          if (gen !== generation || isReady) return;
          isReady = true;
          disarm();
          opts.report({ bundleHash: hash, ok: true });
          settle('mounted');
        },
      };
      timer = clock.setTimeout(() => {
        timer = null;
        failOnce(`ready() not called within ${probationMs} ms`);
      }, probationMs);
      try {
        const mod = await opts.load(code);
        if (gen !== generation) return 'failed';
        if (typeof mod.default !== 'function') throw new Error('edge.ts has no default export function');
        const result: unknown = await (mod.default as (api: EdgeModuleApi) => unknown)(api);
        if (typeof result === 'function') cleanup = result as () => void;
      } catch (err) {
        failOnce(err instanceof Error ? err.message : String(err));
      }
      return outcome;
    },
    dispatch(topic, data) {
      for (const callback of [...(topics.get(topic) ?? [])]) {
        try {
          callback(data);
        } catch {
          void 0;
        }
      }
    },
    unmount,
    badHashes: readBad,
    get current() {
      return current;
    },
    get armedTimers() {
      return timer === null ? 0 : 1;
    },
  };
}
