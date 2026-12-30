import test from 'node:test';
import assert from 'node:assert/strict';
import { createHashDeduper, createManualClock, createScheduler, createWatchdog, createWearGate } from '../src/power.ts';

test('scheduler arms zero timers with no jobs and exactly one with many', () => {
  const clock = createManualClock();
  const s = createScheduler(clock);
  assert.equal(s.armedTimers, 0);
  assert.equal(clock.pending, 0);
  const cancels = Array.from({ length: 50 }, (_, i) => s.after(100 + i, () => {}));
  assert.equal(s.size, 50);
  assert.equal(s.armedTimers, 1);
  assert.equal(clock.pending, 1);
  for (const c of cancels) c();
  assert.equal(s.size, 0);
  assert.equal(s.armedTimers, 0);
  assert.equal(clock.pending, 0);
});

test('1000 jobs scheduled out of order fire in time order with one timer armed throughout', () => {
  const clock = createManualClock();
  const s = createScheduler(clock);
  const fired: number[] = [];
  const times = Array.from({ length: 1000 }, (_, i) => (i * 7919) % 1000);
  for (const t of times) s.at(t + 1, () => fired.push(t + 1));
  assert.equal(clock.pending, 1);
  let maxPending = 0;
  for (let i = 0; i < 1001; i++) {
    clock.advance(1);
    maxPending = Math.max(maxPending, clock.pending);
  }
  assert.equal(fired.length, 1000);
  assert.deepEqual(fired, [...fired].sort((a, b) => a - b));
  assert.equal(maxPending, 1);
  assert.equal(s.armedTimers, 0);
  assert.equal(clock.pending, 0);
});

test('cancelling the earliest job re-arms for the next one', () => {
  const clock = createManualClock();
  const s = createScheduler(clock);
  const fired: string[] = [];
  const cancelA = s.after(10, () => fired.push('a'));
  s.after(20, () => fired.push('b'));
  cancelA();
  clock.advance(15);
  assert.deepEqual(fired, []);
  clock.advance(5);
  assert.deepEqual(fired, ['b']);
});

test('every re-arms after each run and stops on cancel', () => {
  const clock = createManualClock();
  const s = createScheduler(clock);
  let n = 0;
  const stop = s.every(100, () => n++);
  clock.advance(350);
  assert.equal(n, 3);
  assert.equal(s.armedTimers, 1);
  stop();
  clock.advance(1000);
  assert.equal(n, 3);
  assert.equal(s.armedTimers, 0);
  assert.equal(s.size, 0);
});

test('a job scheduled from inside a running job still fires', () => {
  const clock = createManualClock();
  const s = createScheduler(clock);
  const fired: number[] = [];
  s.after(10, () => {
    fired.push(clock.now());
    s.after(5, () => fired.push(clock.now()));
  });
  clock.advance(100);
  assert.deepEqual(fired, [10, 15]);
  assert.equal(clock.pending, 0);
});

test('wear gate pauses in case or disconnected, and when unworn only if configured', () => {
  const gate = createWearGate();
  const seen: boolean[] = [];
  gate.onChange((p) => seen.push(p));
  gate.update({ connectType: 'connected', isWearing: true, isInCase: false });
  assert.equal(gate.paused, false);
  gate.update({ isWearing: false });
  assert.equal(gate.paused, false);
  gate.update({ isInCase: true });
  assert.equal(gate.paused, true);
  gate.update({ isInCase: false });
  gate.update({ connectType: 'disconnected' });
  gate.update({ connectType: 'none' });
  gate.update({ connectType: 'connected' });
  assert.deepEqual(seen, [true, false, true, false]);

  const strict = createWearGate({ pauseWhenNotWorn: true });
  strict.update({ connectType: 'connected', isWearing: false });
  assert.equal(strict.paused, true);
  strict.update({ isWearing: true });
  assert.equal(strict.paused, false);
});

test('hash deduper writes only when the content changes', () => {
  const writes: [string, unknown][] = [];
  const d = createHashDeduper<unknown>((k, v) => writes.push([k, v]));
  assert.equal(d.write('a', { n: 1 }), true);
  assert.equal(d.write('a', { n: 1 }), false);
  assert.equal(d.write('b', { n: 1 }), true);
  assert.equal(d.write('a', { n: 2 }), true);
  d.forget('a');
  assert.equal(d.write('a', { n: 2 }), true);
  assert.deepEqual(writes, [['a', { n: 1 }], ['b', { n: 1 }], ['a', { n: 2 }], ['a', { n: 2 }]]);
});

test('watchdog holds a timer only between begin and end', () => {
  const clock = createManualClock();
  let hangs = 0;
  const w = createWatchdog(clock, 1000, () => hangs++);
  assert.equal(clock.pending, 0);
  w.begin();
  assert.equal(clock.pending, 1);
  clock.advance(500);
  w.end();
  assert.equal(clock.pending, 0);
  clock.advance(5000);
  assert.equal(hangs, 0);
  w.begin();
  w.begin();
  assert.equal(clock.pending, 1);
  clock.advance(1000);
  assert.equal(hangs, 1);
  assert.equal(w.armedTimers, 0);
  assert.equal(clock.pending, 0);
});
