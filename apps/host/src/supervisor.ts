import { join } from 'node:path';
import { BLANK_PAGE, type Clock, type InputEvent, type Screen } from '@almighty/stdlib';
import { createSafeMode, type SafeMode } from './safe-mode.ts';
import type { KvStore } from './store.ts';
import type { UserlandRepo } from './userland-git.ts';
import { spawnUserland, type HookResult, type UserlandWorker, type WorkerServices } from './userland-worker.ts';
import type { PushTopic } from './worker-protocol.ts';

export const LAST_GOOD_KEY = 'lastGood';

// Longer than the 10 s that validation allows: right after a computer boots, a version that passed validation can load many times slower than usual.
const LIVE_LOAD_TIMEOUT_MS = 30_000;

export interface SupervisorOptions {
  readonly repo: UserlandRepo;
  readonly kv: KvStore;
  readonly sqlPath: string;
  readonly secrets: Readonly<Record<string, string>>;
  readonly probationSec: number;
  readonly handlerTimeoutMs: number;
  readonly workerMemoryMb: number;
  readonly loadTimeoutMs?: number;
  readonly clock: Clock;
  readonly services: WorkerServices;
  readonly screen: () => Screen;
  readonly render: (screen: Screen) => void;
  readonly status: () => Record<string, unknown> | null;
  readonly talk: () => void;
  readonly log: (text: string) => void;
  readonly error: (text: string) => void;
  readonly onChange: () => void;
}

export interface Supervisor {
  start(): Promise<void>;
  relaunch(): Promise<void>;
  deploy(message: string): Promise<{ readonly sha: string }>;
  undo(ref: string): Promise<{ readonly sha: string }>;
  input(ev: InputEvent): Promise<void>;
  hook(topic: string, body: unknown, meta: { method: string; headers: Record<string, string> }): Promise<HookResult | null>;
  push(topic: PushTopic, data: unknown): void;
  settled(): Promise<void>;
  stop(): Promise<void>;
  readonly safeMode: boolean;
  readonly probation: boolean;
  readonly lastGood: string | null;
  readonly head: string | null;
  readonly running: boolean;
  timers(): { readonly host: number; readonly worker: number; readonly scheduled: number };
}

interface Slot {
  readonly worker: UserlandWorker;
  readonly gen: number;
  readonly withProbation: boolean;
}

const firstLine = (text: string): string => text.split('\n')[0]!.slice(0, 120);

export function createSupervisor(opts: SupervisorOptions): Supervisor {
  const { repo, kv, clock } = opts;
  let active: Slot | null = null;
  let starting: Slot | null = null;
  let generation = 0;
  let safe: SafeMode | null = null;
  let probation: unknown = null;
  let head: string | null = null;
  let stopped = false;
  let tail: Promise<unknown> = Promise.resolve();

  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task);
    tail = run.catch(() => undefined);
    return run;
  };

  const lastGood = (): string | null => kv.get<string>('os', LAST_GOOD_KEY) ?? null;

  const clearProbation = (): void => {
    if (probation !== null) clock.clearTimeout(probation);
    probation = null;
  };

  const beginProbation = (): void => {
    clearProbation();
    const sha = head;
    probation = clock.setTimeout(() => {
      probation = null;
      if (sha && !stopped) kv.set('os', LAST_GOOD_KEY, sha);
      opts.log(`probation passed, last good is ${sha?.slice(0, 12)}`);
      opts.onChange();
    }, opts.probationSec * 1000);
  };

  const tree = async (ref: string): Promise<string | null> => {
    try {
      return await repo.git('rev-parse', `${ref}^{tree}`);
    } catch {
      return null;
    }
  };

  const stopWorkers = async (): Promise<void> => {
    const slots = [starting, active];
    starting = null;
    active = null;
    await Promise.all(slots.map((s) => s?.worker.stop()));
  };

  const onCrash = (gen: number, reason: string): void => {
    if (active?.gen !== gen && starting?.gen !== gen) return;
    const inProbation = probation !== null || (starting?.gen === gen && starting.withProbation);
    clearProbation();
    opts.error(`userland crashed${inProbation ? ' during probation' : ''}: ${reason}`);
    void serial(() => recover(inProbation, reason));
  };

  const openSafeMode = (): SafeMode => createSafeMode({ render: opts.render, talk: opts.talk, clock });

  const enterSafeMode = (): void => {
    if (safe) return;
    opts.log('entering Safe Mode');
    safe = openSafeMode();
    opts.onChange();
  };

  const launch = async (withProbation: boolean): Promise<boolean> => {
    if (stopped) return false;
    const gen = ++generation;
    const worker = spawnUserland({
      boot: {
        mainPath: join(repo.dir, 'main.ts'),
        mode: 'live',
        secrets: opts.secrets,
        kv: kv.snapshot('userland'),
        sqlPath: opts.sqlPath,
        screen: opts.screen(),
        status: opts.status(),
      },
      services: opts.services,
      clock,
      handlerTimeoutMs: opts.handlerTimeoutMs,
      loadTimeoutMs: opts.loadTimeoutMs ?? LIVE_LOAD_TIMEOUT_MS,
      memoryMb: opts.workerMemoryMb,
      onCrash: (reason) => onCrash(gen, reason),
    });
    const previousStarting = starting;
    starting = { worker, gen, withProbation };
    await previousStarting?.worker.stop();
    try {
      await worker.ready;
    } catch {
      return false;
    }
    if (starting?.gen !== gen) return false;
    starting = null;
    const old = active;
    active = { worker, gen, withProbation };
    if (safe && opts.screen() === safe.screen) opts.render({ page: BLANK_PAGE });
    safe = null;
    await old?.worker.stop();
    if (withProbation) beginProbation();
    else clearProbation();
    opts.onChange();
    return true;
  };

  const recover = async (inProbation: boolean, reason: string): Promise<void> => {
    if (stopped) return;
    await stopWorkers();
    const lg = lastGood();
    const lgTree = lg ? await tree(lg) : null;
    const headTree = await tree('HEAD');
    if (lg && lgTree && lgTree !== headTree) {
      head = await repo.restore(lg, `Roll back to last good ${lg.slice(0, 12)}: ${firstLine(reason)}`);
      opts.log(`rolled back to last good ${lg.slice(0, 12)} as ${head.slice(0, 12)}`);
      await launch(true);
      return;
    }
    if (!inProbation && lgTree) {
      opts.log('restarting the last good version');
      await launch(true);
      return;
    }
    enterSafeMode();
  };

  const swapTo = async (sha: string): Promise<{ sha: string }> => {
    head = sha;
    await launch(true);
    return { sha };
  };

  const boot = async (): Promise<void> => {
    head = await repo.head();
    const lg = lastGood();
    const same = lg !== null && (await tree(lg)) === (await tree('HEAD'));
    await launch(!same);
  };

  return {
    start: () => serial(boot),
    relaunch: () =>
      serial(async () => {
        if (safe) {
          opts.log('trying Userland again from Safe Mode');
          // Safe Mode stays on, with its card closed, until the new worker runs. Probation sends a later crash straight back here.
          safe = openSafeMode();
          head = await repo.head();
          await launch(true);
          return;
        }
        await boot();
      }),
    deploy: (message) => serial(async () => swapTo((await repo.snapshot(message)) ?? (await repo.head()))),
    undo: (ref) =>
      serial(async () => {
        const target = await repo.resolve(ref);
        return swapTo(await repo.restore(target, `Undo: restore ${ref === 'previous' ? 'the previous version' : target.slice(0, 12)}`));
      }),
    async input(ev) {
      if (safe) {
        safe.handle(ev);
        return;
      }
      const worker = active?.worker;
      if (!worker) return;
      await worker.input(ev).catch(() => undefined);
    },
    async hook(topic, body, meta) {
      const worker = active?.worker;
      if (!worker || !worker.hooks.has(topic)) return null;
      return worker.hook(topic, body, meta).catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    },
    push(topic, data) {
      active?.worker.push(topic, data);
    },
    settled: () => tail.then(() => undefined),
    async stop() {
      stopped = true;
      clearProbation();
      await tail;
      await stopWorkers();
    },
    get safeMode() {
      return safe !== null;
    },
    get probation() {
      return probation !== null;
    },
    get lastGood() {
      return lastGood();
    },
    get head() {
      return head;
    },
    get running() {
      return active !== null;
    },
    timers() {
      const t = active?.worker.timers() ?? { host: 0, worker: 0, scheduled: 0 };
      return { ...t, host: t.host + (probation === null ? 0 : 1) };
    },
  };
}
