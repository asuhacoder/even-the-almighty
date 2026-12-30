import { fnv1a } from './gray4.ts';

export type TimerHandle = unknown;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

export interface ManualClock extends Clock {
  advance(ms: number): void;
  readonly pending: number;
}

interface ManualTimer {
  readonly at: number;
  readonly seq: number;
  readonly fn: () => void;
}

export function createManualClock(start = 0): ManualClock {
  let time = start;
  let seq = 0;
  const timers = new Map<number, ManualTimer>();
  return {
    now: () => time,
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { at: time + Math.max(0, ms), seq: id, fn });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    advance(ms) {
      const end = time + ms;
      for (;;) {
        let next: ManualTimer | undefined;
        for (const t of timers.values()) {
          if (t.at <= end && (!next || t.at < next.at || (t.at === next.at && t.seq < next.seq))) next = t;
        }
        if (!next) break;
        timers.delete(next.seq);
        time = Math.max(time, next.at);
        next.fn();
      }
      time = end;
    },
    get pending() {
      return timers.size;
    },
  };
}

export type Cancel = () => void;

interface Job {
  time: number;
  seq: number;
  fn: () => void;
  cancelled: boolean;
}

export interface Scheduler {
  at(time: number, fn: () => void): Cancel;
  after(ms: number, fn: () => void): Cancel;
  every(ms: number, fn: () => void): Cancel;
  readonly size: number;
  readonly armedTimers: number;
}

export function createScheduler(clock: Clock = systemClock): Scheduler {
  const heap: Job[] = [];
  let seq = 0;
  let live = 0;
  let armed: { handle: TimerHandle; time: number } | null = null;

  const less = (a: Job, b: Job): boolean => a.time < b.time || (a.time === b.time && a.seq < b.seq);

  const swap = (i: number, j: number): void => {
    const t = heap[i]!;
    heap[i] = heap[j]!;
    heap[j] = t;
  };

  const push = (job: Job): void => {
    heap.push(job);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i]!, heap[p]!)) break;
      swap(i, p);
      i = p;
    }
  };

  const pop = (): Job | undefined => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0 && last) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l]!, heap[m]!)) m = l;
        if (r < heap.length && less(heap[r]!, heap[m]!)) m = r;
        if (m === i) break;
        swap(i, m);
        i = m;
      }
    }
    return top;
  };

  const dropCancelled = (): void => {
    while (heap[0]?.cancelled) pop();
  };

  const disarm = (): void => {
    if (armed) clock.clearTimeout(armed.handle);
    armed = null;
  };

  const arm = (): void => {
    dropCancelled();
    const next = heap[0];
    if (!next) return disarm();
    if (armed && armed.time === next.time) return;
    disarm();
    const handle = clock.setTimeout(fire, Math.max(0, next.time - clock.now()));
    armed = { handle, time: next.time };
  };

  function fire(): void {
    armed = null;
    const now = clock.now();
    for (;;) {
      dropCancelled();
      const job = heap[0];
      if (!job || job.time > now) break;
      pop();
      job.cancelled = true;
      live--;
      job.fn();
    }
    arm();
  }

  const at = (time: number, fn: () => void): Cancel => {
    const job: Job = { time, seq: seq++, fn, cancelled: false };
    live++;
    push(job);
    arm();
    return () => {
      if (job.cancelled) return;
      job.cancelled = true;
      live--;
      arm();
    };
  };

  const after = (ms: number, fn: () => void): Cancel => at(clock.now() + ms, fn);

  const every = (ms: number, fn: () => void): Cancel => {
    let stopped = false;
    let cancel: Cancel = () => {};
    const run = (): void => {
      if (stopped) return;
      cancel = after(ms, run);
      fn();
    };
    cancel = after(ms, run);
    return () => {
      stopped = true;
      cancel();
    };
  };

  return {
    at,
    after,
    every,
    get size() {
      return live;
    },
    get armedTimers() {
      return armed ? 1 : 0;
    },
  };
}

export interface DeviceStatusLike {
  readonly isInCase?: boolean;
  readonly isWearing?: boolean;
  readonly connectType?: string;
}

export interface WearGate {
  update(status: DeviceStatusLike): void;
  readonly paused: boolean;
  onChange(listener: (paused: boolean) => void): Cancel;
}

export function createWearGate({ pauseWhenNotWorn = false }: { pauseWhenNotWorn?: boolean } = {}): WearGate {
  const listeners = new Set<(paused: boolean) => void>();
  const current: DeviceStatusLike = {};
  let paused = false;

  const compute = (): boolean =>
    current.isInCase === true ||
    current.connectType === 'disconnected' ||
    current.connectType === 'none' ||
    (pauseWhenNotWorn && current.isWearing === false);

  return {
    update(status) {
      const writable = current as { -readonly [K in keyof DeviceStatusLike]: DeviceStatusLike[K] };
      if (status.isInCase !== undefined) writable.isInCase = status.isInCase;
      if (status.isWearing !== undefined) writable.isWearing = status.isWearing;
      if (status.connectType !== undefined) writable.connectType = status.connectType;
      const next = compute();
      if (next === paused) return;
      paused = next;
      for (const l of [...listeners]) l(paused);
    },
    get paused() {
      return paused;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function createHashDeduper<V>(
  write: (key: string, value: V) => void,
  hash: (value: V) => string = (value) => fnv1a(typeof value === 'string' ? value : JSON.stringify(value) ?? ''),
): { write(key: string, value: V): boolean; forget(key?: string): void } {
  const last = new Map<string, string>();
  return {
    write(key, value) {
      const h = hash(value);
      if (last.get(key) === h) return false;
      write(key, value);
      last.set(key, h);
      return true;
    },
    forget(key) {
      if (key === undefined) last.clear();
      else last.delete(key);
    },
  };
}

export interface Watchdog {
  begin(): void;
  end(): void;
  readonly armedTimers: number;
}

export function createWatchdog(clock: Clock, ms: number, onHang: () => void): Watchdog {
  let handle: TimerHandle | null = null;
  const end = (): void => {
    if (handle !== null) clock.clearTimeout(handle);
    handle = null;
  };
  return {
    begin() {
      end();
      handle = clock.setTimeout(() => {
        handle = null;
        onHang();
      }, ms);
    },
    end,
    get armedTimers() {
      return handle === null ? 0 : 1;
    },
  };
}
