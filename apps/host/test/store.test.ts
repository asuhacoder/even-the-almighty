import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createKvStore, openSql } from '../src/store.ts';
import { tempHome } from './support.ts';

test('kv keeps OS and Userland keys apart and survives a reload', () => {
  const { home, cleanup } = tempHome();
  try {
    const path = join(home, 'state', 'kv.json');
    const kv = createKvStore(path);
    kv.set('os', 'lastGood', 'abc');
    kv.set('userland', 'lastGood', { mine: true });
    assert.equal(kv.get('os', 'lastGood'), 'abc');
    assert.deepEqual(kv.get('userland', 'lastGood'), { mine: true });
    assert.deepEqual(kv.keys('userland'), ['lastGood']);
    const reloaded = createKvStore(path);
    assert.equal(reloaded.get('os', 'lastGood'), 'abc');
    reloaded.delete('userland', 'lastGood');
    assert.equal(createKvStore(path).get('userland', 'lastGood'), undefined);
    assert.equal(createKvStore(path).get('os', 'lastGood'), 'abc');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.doesNotThrow(() => JSON.parse(readFileSync(path, 'utf8')));
  } finally {
    cleanup();
  }
});

test('kv returns copies, so callers cannot mutate stored values', () => {
  const kv = createKvStore(null);
  const value = { n: 1 };
  kv.set('userland', 'x', value);
  value.n = 2;
  const got = kv.get<{ n: number }>('userland', 'x')!;
  got.n = 3;
  assert.deepEqual(kv.get('userland', 'x'), { n: 1 });
});

test('sql runs on node:sqlite with FTS5', () => {
  const { home, cleanup } = tempHome();
  try {
    const sql = openSql(join(home, 'state', 'userland.sqlite'));
    sql.exec('CREATE VIRTUAL TABLE notes USING fts5(body)');
    const r = sql.run('INSERT INTO notes(body) VALUES (?)', 'buy milk and eggs');
    assert.equal(r.changes, 1);
    sql.run('INSERT INTO notes(body) VALUES (?)', 'call the office');
    assert.deepEqual(sql.all("SELECT body FROM notes WHERE notes MATCH 'milk'"), [{ body: 'buy milk and eggs' }]);
    assert.equal(sql.get('SELECT count(*) AS n FROM notes')?.['n'], 2);
    sql.close();
  } finally {
    cleanup();
  }
});
