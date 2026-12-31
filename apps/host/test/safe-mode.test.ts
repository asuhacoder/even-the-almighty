import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createManualClock, type ManualClock } from '@almighty/stdlib';
import { RESCUE_TEXT } from '../src/safe-mode.ts';
import { startHost, type StartedHost } from '../src/runtime.ts';
import { connectEdge, seedUserland, tempHome, textPage, until, type FakeEdge } from './support.ts';

const LOAD_LIMIT_MS = 30_000;
const PROBATION_MS = 15_000;

interface Rig {
  readonly clock: ManualClock;
  /** While set, main.ts does not finish loading. */
  hold(on: boolean): void;
  /** While set, main.ts loads and then throws outside any handler. */
  crashAfterLoad(on: boolean): void;
  loads(): number;
  loading(n: number): Promise<void>;
  boot(): Promise<StartedHost>;
  reopen(host: StartedHost): Promise<FakeEdge>;
}

/** A host on a manual clock, so load limits and probation only pass when a test advances them. */
async function rig(t: TestContext, show = true): Promise<Rig> {
  const { home, cleanup } = tempHome({ probationSec: PROBATION_MS / 1000 });
  const clock = createManualClock(Date.now());
  const file = { loads: join(home, 'loads'), hold: join(home, 'hold'), crash: join(home, 'crash') };
  const page = show ? textPage('app') : `export default function main(): void {}\n`;
  await seedUserland(
    home,
    `import { appendFileSync, existsSync } from 'node:fs';
appendFileSync(${JSON.stringify(file.loads)}, 'x');
while (existsSync(${JSON.stringify(file.hold)})) await new Promise((r) => setTimeout(r, 5));
if (existsSync(${JSON.stringify(file.crash)})) setTimeout(() => { throw new Error('late crash'); }, 50);
${page}`,
  );
  const flag = (path: string) => (on: boolean) => (on ? writeFileSync(path, '') : rmSync(path, { force: true }));
  const open: { close(): Promise<void> }[] = [];
  t.after(async () => {
    rmSync(file.hold, { force: true });
    for (const o of open.reverse()) await o.close();
    cleanup();
  });
  const loads = (): number => (existsSync(file.loads) ? readFileSync(file.loads, 'utf8').length : 0);
  return {
    clock,
    hold: flag(file.hold),
    crashAfterLoad: flag(file.crash),
    loads,
    loading: async (n) => void (await until(() => loads() === n, 10_000, `load ${n} to start`)),
    async boot() {
      const starting = startHost({ home, clock });
      open.push({ close: async () => (await starting).close() });
      return starting;
    },
    async reopen(host) {
      const edge = await connectEdge(host.url, host.token, { launchSource: 'glassesMenu' });
      open.push(edge);
      return edge;
    },
  };
}

const info = (host: StartedHost) => host.runtime.runtimeInfo();
const shown = (host: StartedHost): string | undefined => host.runtime.currentScreen().page.textObject?.[0]?.content;

/** Boots with main.ts stuck and never proven good, which ends in Safe Mode after one load. */
async function bootIntoSafeMode(r: Rig): Promise<StartedHost> {
  r.hold(true);
  const booting = r.boot();
  await r.loading(1);
  r.clock.advance(LOAD_LIMIT_MS);
  const host = await booting;
  await until(() => info(host).safeMode, 5000, 'Safe Mode');
  return host;
}

/** Waits until only the probation timer is left, so advancing the clock cannot trip the handler watchdog. */
async function passProbation(r: Rig, host: StartedHost): Promise<void> {
  await until(() => info(host).probation && info(host).timers.host === 1, 5000, 'main() to finish');
  r.clock.advance(PROBATION_MS);
  assert.equal(info(host).lastGood, info(host).head);
}

/** Boots a healthy version, passes probation so it becomes last good, and stops the host. */
async function makeLastGood(r: Rig): Promise<void> {
  const host = await r.boot();
  await passProbation(r, host);
  await host.close();
}

test('reopening the app in Safe Mode loads Userland again and leaves Safe Mode once it runs', async (t) => {
  const r = await rig(t);
  const host = await bootIntoSafeMode(r);
  r.hold(false);

  const edge = await r.reopen(host);
  await until(() => !info(host).safeMode, 5000, 'Safe Mode to end');
  await until(() => shown(host) === 'app', 5000, 'the app on the glasses');
  assert.equal(r.loads(), 2);
  await until(() => edge.messages.some((m) => m.t === 'system.status' && !m.safeMode), 5000, 'the phone to hear Safe Mode ended');

  assert.equal(info(host).lastGood, null, 'the retried version is on probation');
  await passProbation(r, host);
});

test('reopening with a still broken Userland stays in Safe Mode, keeps the rescue card and loads once per reopen', async (t) => {
  const r = await rig(t);
  const host = await bootIntoSafeMode(r);

  for (const n of [2, 3]) {
    const edge = await r.reopen(host);
    await r.loading(n);
    assert.equal(info(host).safeMode, true, 'Safe Mode stays on during the retry');
    const card = await host.runtime.simulateInput({ kind: 'double_tap' });
    assert.equal(card.page.textObject?.[0]?.content, RESCUE_TEXT);

    r.clock.advance(LOAD_LIMIT_MS);
    await host.settled();
    assert.equal(info(host).safeMode, true);
    assert.equal(r.loads(), n, 'no retry loop');
    assert.ok(edge.messages.every((m) => m.t !== 'system.status' || m.safeMode), 'the phone never hears that Safe Mode ended');
  }
});

test('a retry that loads and then crashes goes straight back to Safe Mode, even for the last good version', async (t) => {
  const r = await rig(t);
  await makeLastGood(r);
  r.hold(true);
  const booting = r.boot();
  await r.loading(2);
  r.clock.advance(LOAD_LIMIT_MS);
  const host = await booting;
  await r.loading(3);
  r.clock.advance(LOAD_LIMIT_MS);
  await until(() => info(host).safeMode, 5000, 'Safe Mode');

  r.hold(false);
  r.crashAfterLoad(true);
  await r.reopen(host);
  await until(() => info(host).errors.some((e) => e.includes('late crash')), 5000, 'the late crash');
  await host.settled();
  assert.equal(info(host).safeMode, true);
  assert.equal(r.loads(), 4, 'no restart after the crash');
});

test('a rescue card opened during the retry goes away when Userland starts blank', async (t) => {
  const r = await rig(t, false);
  const host = await bootIntoSafeMode(r);
  await r.reopen(host);
  await r.loading(2);
  await host.runtime.simulateInput({ kind: 'double_tap' });
  assert.equal(shown(host), RESCUE_TEXT);
  r.hold(false);
  await until(() => !info(host).safeMode, 5000, 'Safe Mode to end');
  assert.equal(shown(host), ' ');
});

test('a slow cold start is given 30 s to load before it counts as a hang', async (t) => {
  const r = await rig(t);
  r.hold(true);
  const booting = r.boot();
  await r.loading(1);
  r.clock.advance(LOAD_LIMIT_MS - 1);
  r.hold(false);
  const host = await booting;
  assert.equal(info(host).safeMode, false);
  assert.deepEqual(info(host).errors, []);
  assert.equal(shown(host), 'app');
  assert.equal(r.loads(), 1);
});

test('a last good version that misses the load limit at start is tried once more without anyone reopening the app', async (t) => {
  const r = await rig(t);
  await makeLastGood(r);
  r.hold(true);
  const booting = r.boot();
  await r.loading(2);
  r.clock.advance(LOAD_LIMIT_MS);
  const host = await booting;
  await r.loading(3);
  r.hold(false);
  await until(() => shown(host) === 'app', 5000, 'the app on the glasses');
  assert.equal(info(host).safeMode, false);
});

test('a last good version that never loads ends in Safe Mode after two loads, and the next host start tries again', async (t) => {
  const r = await rig(t);
  await makeLastGood(r);
  r.hold(true);
  const booting = r.boot();
  await r.loading(2);
  r.clock.advance(LOAD_LIMIT_MS);
  const host = await booting;
  await r.loading(3);
  r.clock.advance(LOAD_LIMIT_MS);
  await until(() => info(host).safeMode, 5000, 'Safe Mode');
  await host.settled();
  assert.equal(r.loads(), 3, 'two loads in this start, no loop');
  assert.equal(info(host).head, info(host).lastGood, 'no rollback commit is made');
  await host.close();

  r.hold(false);
  const next = await r.boot();
  assert.equal(info(next).safeMode, false);
  assert.equal(shown(next), 'app');
});
