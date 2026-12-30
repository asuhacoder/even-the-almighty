import type { Clock, TimerHandle } from '@almighty/stdlib';
import type { OfflineAlarm, OfflineSync } from '@almighty/wire';

export const OFFLINE_KEY = 'almighty.offline';

export interface OfflineRecord {
  readonly hash: string;
  readonly screen?: unknown;
  readonly alarms: readonly OfflineAlarm[];
}

export interface StorageLike {
  get(key: string): Promise<string>;
  set(key: string, value: string): Promise<unknown>;
}

export interface OfflineStore {
  load(): Promise<void>;
  sync(msg: OfflineSync): Promise<boolean>;
  setOnline(online: boolean): void;
  readonly record: OfflineRecord | null;
  readonly armedTimers: number;
}

export interface OfflineStoreOptions {
  readonly storage: StorageLike;
  readonly clock: Clock;
  readonly onAlarm: (alarm: OfflineAlarm) => void;
}

function parseRecord(text: string): OfflineRecord | null {
  try {
    const value = JSON.parse(text) as Partial<OfflineRecord> | null;
    if (!value || typeof value.hash !== 'string' || !Array.isArray(value.alarms)) return null;
    return { hash: value.hash, screen: value.screen, alarms: value.alarms };
  } catch {
    return null;
  }
}

export function createOfflineStore({ storage, clock, onAlarm }: OfflineStoreOptions): OfflineStore {
  let record: OfflineRecord | null = null;
  let online = false;
  let timer: TimerHandle | null = null;
  const fired = new Set<string>();

  const disarm = (): void => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
  };

  const arm = (): void => {
    disarm();
    if (online || !record) return;
    const now = clock.now();
    let next: OfflineAlarm | undefined;
    for (const alarm of record.alarms) {
      if (alarm.at <= now || fired.has(`${alarm.id}@${alarm.at}`)) continue;
      if (!next || alarm.at < next.at) next = alarm;
    }
    if (!next) return;
    const due = next;
    timer = clock.setTimeout(() => {
      timer = null;
      fired.add(`${due.id}@${due.at}`);
      onAlarm(due);
      arm();
    }, due.at - now);
  };

  return {
    async load() {
      record = parseRecord(await storage.get(OFFLINE_KEY).catch(() => ''));
      arm();
    },
    async sync(msg) {
      if (record?.hash === msg.hash) return false;
      record = { hash: msg.hash, ...(msg.screen === undefined ? {} : { screen: msg.screen }), alarms: msg.alarms };
      arm();
      await storage.set(OFFLINE_KEY, JSON.stringify(record));
      return true;
    },
    setOnline(next) {
      online = next;
      arm();
    },
    get record() {
      return record;
    },
    get armedTimers() {
      return timer === null ? 0 : 1;
    },
  };
}
