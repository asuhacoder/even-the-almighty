import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BAD_HASHES_KEY } from '../src/edge-module.ts';
import { startWorld } from './harness.ts';

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function moduleWorld() {
  const loads: string[] = [];
  const w = await startWorld({
    loadModule: (code) => {
      loads.push(code);
      return import(`data:text/javascript,${encodeURIComponent(code)}`) as Promise<{ default?: unknown }>;
    },
  });
  const until = async (cond: () => boolean, what: string): Promise<void> => {
    for (let i = 0; i < 200; i++) {
      await w.settle();
      if (cond()) return;
      await tick();
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const bad = (): string[] => JSON.parse(w.fake.storage.get(BAD_HASHES_KEY) ?? '[]') as string[];
  return { w, loads, until, bad, health: () => w.host.of('edge.health') };
}

test('a bundle that calls ready() stays mounted past the 10 s probation and talks to the Host and the SDK', async () => {
  const { w, until, bad, health } = await moduleWorld();
  const code = `export default (api) => {
    api.on('ping', (data) => api.send('pong', data));
    api.sdk.call('getLocalStorage', 'k').then((v) => api.send('storage', v));
    api.ready();
  };`;
  w.fake.storage.set('k', 'v');
  w.host.send({ t: 'edge.bundle', hash: 'good', code });
  await until(() => health().length > 0, 'health');
  assert.deepEqual(health(), [{ t: 'edge.health', bundleHash: 'good', ok: true }]);
  w.clock.advance(20_000);
  await w.settle();
  assert.equal(w.edge.modules.current, 'good');
  assert.deepEqual(bad(), []);
  assert.equal(w.edge.armedTimers(), 0);
  w.host.send({ t: 'edge.custom', topic: 'ping', data: 42 });
  await until(() => w.host.of('edge.custom').some((m) => m.topic === 'pong'), 'pong');
  assert.deepEqual(w.host.of('edge.custom').find((m) => m.topic === 'pong')?.data, 42);
  assert.deepEqual(w.host.of('edge.custom').find((m) => m.topic === 'storage')?.data, 'v');
});

test('a bundle that throws is unmounted and blacklisted at once', async () => {
  const { w, until, bad, health } = await moduleWorld();
  w.host.send({ t: 'edge.bundle', hash: 'boom', code: 'export default () => { throw new Error("boom"); };' });
  await until(() => health().length > 0, 'health');
  assert.deepEqual(health(), [{ t: 'edge.health', bundleHash: 'boom', ok: false, error: 'boom' }]);
  assert.equal(w.edge.modules.current, null);
  assert.deepEqual(bad(), ['boom']);
});

test('a bundle that never calls ready() is unmounted after 10 s, blacklisted, and never mounted again', async () => {
  const { w, loads, until, bad, health } = await moduleWorld();
  w.host.send({ t: 'edge.bundle', hash: 'slow', code: 'export default () => () => { globalThis.__slowCleaned = true; };' });
  await until(() => loads.length === 1 && w.edge.modules.current === 'slow', 'mount');
  await until(() => true, 'load settled');
  w.clock.advance(9_999);
  await w.settle();
  assert.equal(health().length, 0);
  assert.equal(w.edge.modules.current, 'slow');
  w.clock.advance(1);
  await until(() => health().length > 0, 'health');
  assert.equal(health()[0]?.ok, false);
  assert.match(health()[0]?.error ?? '', /ready\(\) not called within 10000 ms/);
  assert.equal(w.edge.modules.current, null);
  assert.equal((globalThis as { __slowCleaned?: boolean }).__slowCleaned, true, 'its cleanup ran');
  assert.deepEqual(bad(), ['slow']);
  w.host.send({ t: 'edge.bundle', hash: 'slow', code: 'export default (api) => api.ready();' });
  await until(() => health().length > 1, 'second health');
  assert.equal(loads.length, 1, 'a listed hash is never loaded again');
  assert.deepEqual(health()[1], { t: 'edge.health', bundleHash: 'slow', ok: false, error: 'blacklisted' });
});
