import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { SqlApi } from './userland-api.ts';

export type KvNamespace = 'os' | 'userland';

export interface KvStore {
  get<T = unknown>(ns: KvNamespace, key: string): T | undefined;
  set(ns: KvNamespace, key: string, value: unknown): void;
  delete(ns: KvNamespace, key: string): void;
  keys(ns: KvNamespace): string[];
  snapshot(ns: KvNamespace): Record<string, unknown>;
}

type Data = Record<KvNamespace, Record<string, unknown>>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function readData(path: string | null): Data {
  const empty: Data = { os: {}, userland: {} };
  if (path === null || !existsSync(path)) return empty;
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isRecord(raw)) return empty;
  return { os: isRecord(raw['os']) ? { ...raw['os'] } : {}, userland: isRecord(raw['userland']) ? { ...raw['userland'] } : {} };
}

export function createKvStore(path: string | null): KvStore {
  const data = readData(path);
  const persist = (): void => {
    if (path === null) return;
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
  };
  return {
    get: <T>(ns: KvNamespace, key: string) => (Object.hasOwn(data[ns], key) ? (structuredClone(data[ns][key]) as T) : undefined),
    set(ns, key, value) {
      if (value === undefined) {
        this.delete(ns, key);
        return;
      }
      data[ns][key] = structuredClone(value);
      persist();
    },
    delete(ns, key) {
      if (!Object.hasOwn(data[ns], key)) return;
      delete data[ns][key];
      persist();
    },
    keys: (ns) => Object.keys(data[ns]),
    snapshot: (ns) => structuredClone(data[ns]),
  };
}

export function openSql(path: string): SqlApi & { close(): void } {
  const db = new DatabaseSync(path);
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  const args = (params: unknown[]) => params as SQLInputValue[];
  return {
    exec: (sql) => db.exec(sql),
    all: (sql, ...params) => db.prepare(sql).all(...args(params)).map((row) => ({ ...row })),
    get(sql, ...params) {
      const row = db.prepare(sql).get(...args(params));
      return row ? { ...row } : undefined;
    },
    run(sql, ...params) {
      const r = db.prepare(sql).run(...args(params));
      return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
    },
    close: () => db.close(),
  };
}
