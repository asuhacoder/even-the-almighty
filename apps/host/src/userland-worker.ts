import { Worker } from 'node:worker_threads';
import { createWatchdog, type Clock, type InputEvent } from '@almighty/stdlib';
import { CALL_METHODS, NOTE_NAMES, type CallMethod, type FromWorker, type NoteName, type PushTopic, type ToWorker, type WorkerBoot } from './worker-protocol.ts';

const ENTRY = new URL('./worker-entry.ts', import.meta.url);

export interface WorkerServices {
  call(method: CallMethod, args: unknown[]): Promise<unknown>;
  note(name: NoteName, args: unknown[]): void;
}

export interface UserlandWorkerOptions {
  readonly boot: WorkerBoot;
  readonly services: WorkerServices;
  readonly clock: Clock;
  readonly handlerTimeoutMs: number;
  readonly loadTimeoutMs: number;
  readonly memoryMb: number;
  readonly onCrash: (reason: string) => void;
}

export interface HookResult {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
}

export interface UserlandWorker {
  readonly ready: Promise<void>;
  input(event: InputEvent): Promise<void>;
  hook(topic: string, body: unknown, meta: { method: string; headers: Record<string, string> }): Promise<HookResult>;
  push(topic: PushTopic, data: unknown): void;
  stop(): Promise<void>;
  readonly hooks: ReadonlySet<string>;
  readonly alive: boolean;
  timers(): { readonly host: number; readonly worker: number; readonly scheduled: number };
}

interface Job {
  resolve(result: HookResult): void;
  reject(err: Error): void;
}

const isCall = (m: unknown): m is CallMethod => typeof m === 'string' && (CALL_METHODS as readonly string[]).includes(m);
const isNote = (m: unknown): m is NoteName => typeof m === 'string' && (NOTE_NAMES as readonly string[]).includes(m);

export function spawnUserland(opts: UserlandWorkerOptions): UserlandWorker {
  const { boot, services, clock, handlerTimeoutMs, loadTimeoutMs, memoryMb, onCrash } = opts;
  const worker = new Worker(ENTRY, { workerData: boot, resourceLimits: { maxOldGenerationSizeMb: memoryMb }, stdout: false, stderr: false });
  const jobs = new Map<number, Job>();
  const busy = new Set<number>();
  const hooks = new Set<string>();
  let jobSeq = 0;
  let alive = true;
  let stopping = false;
  let probing = false;
  let workerTimers = { timers: 0, scheduled: 0 };
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => {});

  const send = (msg: ToWorker): void => {
    if (alive) worker.postMessage(msg);
  };

  const crash = (reason: string): void => {
    if (!alive) return;
    alive = false;
    watchdog.end();
    clearLoad();
    void worker.terminate();
    const err = new Error(reason);
    rejectReady(err);
    for (const job of jobs.values()) job.reject(err);
    jobs.clear();
    busy.clear();
    if (!stopping) onCrash(reason);
  };

  const watchdog = createWatchdog(clock, handlerTimeoutMs, () => {
    if (probing) return crash(`hang: a handler blocked the worker for more than ${handlerTimeoutMs} ms`);
    probing = true;
    send({ t: 'probe' });
    watchdog.begin();
  });

  let loadTimer: unknown = clock.setTimeout(() => {
    loadTimer = null;
    crash(`hang: main.ts did not load within ${loadTimeoutMs} ms`);
  }, loadTimeoutMs);
  const clearLoad = (): void => {
    if (loadTimer !== null) clock.clearTimeout(loadTimer);
    loadTimer = null;
  };

  const begin = (job: number): void => {
    const idle = busy.size === 0;
    busy.add(job);
    if (idle) {
      probing = false;
      watchdog.begin();
    }
  };

  const end = (job: number): void => {
    busy.delete(job);
    if (busy.size === 0) {
      probing = false;
      watchdog.end();
    }
  };

  const startJob = (msg: (job: number) => ToWorker): Promise<HookResult> => {
    if (!alive) return Promise.reject(new Error('userland worker is not running'));
    const job = ++jobSeq;
    const done = new Promise<HookResult>((resolve, reject) => jobs.set(job, { resolve, reject }));
    begin(job);
    send(msg(job));
    return done;
  };

  const reply = (id: number, result: Promise<unknown>): void => {
    result.then(
      (value) => send({ t: 'reply', id, ok: true, value }),
      (err: unknown) => send({ t: 'reply', id, ok: false, error: err instanceof Error ? err.message : String(err) }),
    );
  };

  worker.on('message', (msg: FromWorker) => {
    if (!alive) return;
    switch (msg.t) {
      case 'call':
        if (isCall(msg.method)) reply(msg.id, Promise.resolve().then(() => services.call(msg.method, Array.isArray(msg.args) ? msg.args : [])));
        else send({ t: 'reply', id: msg.id, ok: false, error: `unknown method ${String(msg.method)}` });
        return;
      case 'note':
        if (!isNote(msg.name)) return;
        if (msg.name === 'hooks.on' && typeof msg.args[0] === 'string') hooks.add(msg.args[0]);
        if (msg.name === 'hooks.off' && typeof msg.args[0] === 'string') hooks.delete(msg.args[0]);
        services.note(msg.name, Array.isArray(msg.args) ? msg.args : []);
        return;
      case 'loaded':
        clearLoad();
        return;
      case 'ready':
        resolveReady();
        return;
      case 'busy':
        begin(msg.job);
        return;
      case 'done': {
        workerTimers = { timers: msg.timers, scheduled: msg.scheduled };
        const job = jobs.get(msg.job);
        jobs.delete(msg.job);
        end(msg.job);
        job?.resolve({ ok: msg.ok, value: msg.value, ...(msg.error === undefined ? {} : { error: msg.error }) });
        return;
      }
      case 'alive':
        probing = false;
        return;
    }
  });
  worker.on('error', (err) => crash(err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ''}` : String(err)));
  worker.on('exit', (code) => crash(`worker exited with code ${code}`));

  return {
    ready,
    async input(event) {
      await startJob((job) => ({ t: 'input', job, event }));
    },
    hook: (topic, body, meta) => startJob((job) => ({ t: 'hook', job, topic, body, meta })),
    push: (topic, data) => send({ t: 'push', topic, data }),
    async stop() {
      if (!alive) return;
      stopping = true;
      crash('stopped');
      await worker.terminate();
    },
    hooks,
    get alive() {
      return alive;
    },
    timers: () => ({ host: watchdog.armedTimers + (loadTimer === null ? 0 : 1), worker: workerTimers.timers, scheduled: workerTimers.scheduled }),
  };
}
