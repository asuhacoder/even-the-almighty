import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { format } from 'node:util';
import { createScheduler, systemClock, type InputEvent, type PageSpec, type Screen } from '@almighty/stdlib';
import { openSql } from './store.ts';
import type { MicChunk, Os, SqlApi, Unsubscribe } from './userland-api.ts';
import { MAIN_JOB, type CallMethod, type FromWorker, type NoteName, type PushData, type ToWorker, type WorkerBoot } from './worker-protocol.ts';

const boot = workerData as WorkerBoot;
const port = parentPort!;
const validating = boot.mode === 'validate';

const post = (msg: FromWorker): void => port.postMessage(msg);

let callSeq = 0;
const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();

function call<T = unknown>(method: CallMethod, ...args: unknown[]): Promise<T> {
  const id = ++callSeq;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    post({ t: 'call', id, method, args });
  });
}

const note = (name: NoteName, ...args: unknown[]): void => post({ t: 'note', name, args });

function listeners<T>(): { add(cb: (v: T) => void): Unsubscribe; emit(v: T): unknown[]; readonly set: Set<(v: T) => void> } {
  const set = new Set<(v: T) => void>();
  return {
    add(cb) {
      set.add(cb);
      return () => set.delete(cb);
    },
    emit: (v) => [...set].map((cb) => cb(v) as unknown),
    set,
  };
}

const input = listeners<InputEvent>();
const sdkEvents = listeners<Record<string, unknown>>();
const statuses = listeners<Record<string, unknown>>();
const locations = listeners<Record<string, unknown>>();
const launches = listeners<string>();
const mic = listeners<MicChunk>();
const edgeTopics = new Map<string, Set<(data: unknown) => void>>();
const hooks = new Map<string, (body: unknown, meta: { method: string; headers: Record<string, string> }) => unknown>();

let screen: Screen = boot.screen;
let status = boot.status;
const scheduler = createScheduler(systemClock);
let jobSeq = MAIN_JOB;

const timers = () => ({ timers: scheduler.armedTimers, scheduled: scheduler.size });

const settle = (values: unknown[]): Promise<unknown[]> => Promise.all(values.filter((v) => v instanceof Promise));

async function runJob(fn: () => unknown): Promise<void> {
  const job = --jobSeq;
  post({ t: 'busy', job });
  await fn();
  post({ t: 'done', job, ok: true, ...timers() });
}

const scheduled = (fn: () => void) => () => void runJob(fn);

const toScreen = (value: Screen | PageSpec): Screen => ('page' in value ? (value as Screen) : { page: value as PageSpec });

const kvData = new Map<string, unknown>(Object.entries(boot.kv));

let sql: (SqlApi & { close(): void }) | null = null;
const sqlApi = (): SqlApi => (sql ??= openSql(boot.sqlPath));

const blockedFetch = (async () => {
  throw new Error('network is disabled during validation');
}) as typeof fetch;

if (validating) globalThis.fetch = blockedFetch;

const os: Os = {
  display: {
    show(value) {
      screen = toScreen(value);
      return call('display.show', screen);
    },
    blank() {
      return call('display.blank');
    },
    upgradeText(containerID, text, opts) {
      return call('display.upgradeText', containerID, text, opts ?? {});
    },
    current: () => screen,
  },
  sdk: {
    call: (method, ...args) => call('sdk.call', method, args),
    onEvent: (cb) => sdkEvents.add(cb),
    onStatus: (cb) => statuses.add(cb),
    onLocation: (cb) => locations.add(cb),
    onLaunch: (cb) => launches.add(cb),
    status: () => status,
  },
  input: { on: (cb) => input.add(cb) },
  system: {
    startVoiceChat: () => call('system.startVoiceChat'),
    undo: (ref) => call('system.undo', ref ?? 'previous'),
    exit: (mode) => call('system.exit', mode ?? 1),
    toast: (text, ms) => call('system.toast', text, ms ?? 2000),
    safeMode: false,
  },
  tts: {
    speak: (text, opts) => call('tts.speak', text, opts ?? {}),
    stop: () => call('tts.stop'),
  },
  mic: {
    start: (source) => call('mic.start', source ?? 'glasses'),
    stop: () => call('mic.stop'),
    on: (cb) => mic.add(cb),
  },
  stt: { transcribe: (pcm, opts) => call('stt.transcribe', pcm, opts ?? {}) },
  ai: { ask: (prompt) => call('ai.ask', prompt) },
  kv: {
    get: <T>(key: string) => (kvData.has(key) ? (structuredClone(kvData.get(key)) as T) : undefined),
    set(key, value) {
      if (value === undefined) return this.delete(key);
      kvData.set(key, structuredClone(value));
      note('kv.set', key, value);
    },
    delete(key) {
      if (!kvData.delete(key)) return;
      note('kv.delete', key);
    },
    keys: () => [...kvData.keys()],
  },
  sql: {
    exec: (q) => sqlApi().exec(q),
    all: (q, ...p) => sqlApi().all(q, ...p),
    get: (q, ...p) => sqlApi().get(q, ...p),
    run: (q, ...p) => sqlApi().run(q, ...p),
  },
  schedule: {
    at: (time, fn) => scheduler.at(time, scheduled(fn)),
    after: (ms, fn) => scheduler.after(ms, scheduled(fn)),
    every: (ms, fn) => scheduler.every(ms, scheduled(fn)),
  },
  hooks: {
    on(topic, handler) {
      if (validating) return () => {};
      hooks.set(topic, handler);
      note('hooks.on', topic);
      return () => {
        if (hooks.get(topic) !== handler) return;
        hooks.delete(topic);
        note('hooks.off', topic);
      };
    },
  },
  edge: {
    send: (topic, data) => note('edge.send', topic, data),
    on(topic, cb) {
      const set = edgeTopics.get(topic) ?? new Set();
      edgeTopics.set(topic, set);
      set.add(cb);
      return () => set.delete(cb);
    },
  },
  offline: { publish: (snapshot) => note('offline.publish', snapshot) },
  secrets: Object.freeze({ ...boot.secrets }),
  clock: systemClock,
  log: (...args) => note('log', format(...args)),
  fetch: validating ? blockedFetch : globalThis.fetch.bind(globalThis),
};

function push<K extends keyof PushData>(topic: K, data: PushData[K]): unknown[] {
  switch (topic) {
    case 'sdk.event':
      return sdkEvents.emit(data as PushData['sdk.event']);
    case 'sdk.status':
      status = data as PushData['sdk.status'];
      return statuses.emit(status);
    case 'sdk.location':
      return locations.emit(data as PushData['sdk.location']);
    case 'sdk.launch':
      return launches.emit(data as string);
    case 'mic':
      return mic.emit(data as MicChunk);
    case 'edge': {
      const { topic: name, data: payload } = data as PushData['edge'];
      return [...(edgeTopics.get(name) ?? [])].map((cb) => cb(payload) as unknown);
    }
    case 'screen':
      screen = data as Screen;
      return [];
  }
  return [];
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

port.on('message', async (msg: ToWorker) => {
  switch (msg.t) {
    case 'reply': {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.value);
      else p.reject(new Error(msg.error ?? 'call failed'));
      return;
    }
    case 'probe':
      post({ t: 'alive' });
      return;
    case 'push':
      await settle(push(msg.topic, msg.data as never));
      return;
    case 'input':
      await settle(input.emit(msg.event));
      post({ t: 'done', job: msg.job, ok: true, ...timers() });
      return;
    case 'hook': {
      const handler = hooks.get(msg.topic);
      if (!handler) {
        post({ t: 'done', job: msg.job, ok: false, error: `no handler for ${msg.topic}`, ...timers() });
        return;
      }
      try {
        const value = await handler(msg.body, msg.meta);
        post({ t: 'done', job: msg.job, ok: true, value, ...timers() });
      } catch (err) {
        post({ t: 'done', job: msg.job, ok: false, error: errorText(err), ...timers() });
      }
      return;
    }
  }
});

const mod = (await import(pathToFileURL(boot.mainPath).href)) as { default?: unknown; main?: unknown };
post({ t: 'loaded' });
const main = typeof mod.default === 'function' ? mod.default : mod.main;
if (typeof main !== 'function') throw new Error('main.ts must export default function main(os)');
post({ t: 'busy', job: MAIN_JOB });
await (main as (os: Os) => unknown)(os);
post({ t: 'ready' });
post({ t: 'done', job: MAIN_JOB, ok: true, ...timers() });
