import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StreamKind, TtsFormat, encodeBinary } from '@almighty/wire';
import { OFFLINE_KEY } from '../src/offline.ts';
import { containerNames, startWorld } from './harness.ts';

const HOUR_MS = 3_600_000;
const STEP_MS = 10_000;

function countRealTimers(): { setTimeout: number; setInterval: number; restore(): void } {
  const realTimeout = globalThis.setTimeout;
  const realInterval = globalThis.setInterval;
  const counts = {
    setTimeout: 0,
    setInterval: 0,
    restore() {
      globalThis.setTimeout = realTimeout;
      globalThis.setInterval = realInterval;
    },
  };
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    counts.setTimeout++;
    return realTimeout(...args);
  }) as typeof setTimeout;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    counts.setInterval++;
    return realInterval(...args);
  }) as typeof setInterval;
  return counts;
}

test('1-hour zero-idle power test: after a TTS reply the Edge holds no timer and touches nothing for an hour', async () => {
  const w = await startWorld();
  assert.equal(w.edge.link.state, 'online');
  assert.deepEqual(containerNames(w.fake.screen), ['idle']);

  w.host.send({ t: 'offline.sync', hash: 'h1', screen: { page: { textObject: [{ containerID: 1, containerName: 'cached', content: 'cached' }] } }, alarms: [] });
  w.host.send({ t: 'tts.control', action: 'start', streamId: 1, format: TtsFormat.PcmS16le, sampleRate: 16000 });
  for (let seq = 0; seq < 3; seq++) {
    w.host.sendBinary(encodeBinary({ kind: StreamKind.Tts, streamId: 1, seq, format: TtsFormat.PcmS16le, sampleRate: 16000, final: false, payload: new Uint8Array(3200) }));
  }
  w.host.send({ t: 'tts.control', action: 'end', streamId: 1 });
  await w.settle();
  const ctx = w.ctx();
  assert.ok(ctx);
  assert.equal(ctx.started, 3);
  assert.equal(w.edge.shell.view().tts, true);
  ctx.finish();
  await w.settle();
  assert.equal(w.edge.shell.view().tts, false);
  assert.equal(w.edge.sink.armedTimers, 1, 'suspend timer armed after the last sound');
  w.clock.advance(1499);
  await w.settle();
  assert.equal(ctx.state, 'running');
  w.clock.advance(1);
  await w.settle();
  assert.equal(ctx.state, 'suspended');
  assert.equal(w.fake.storage.has(OFFLINE_KEY), true);

  const bridgeCalls = w.fake.calls.length;
  const frames = w.net.clientFrames;
  const real = countRealTimers();
  let maxPending = 0;
  try {
    for (let t = 0; t < HOUR_MS; t += STEP_MS) {
      w.clock.advance(STEP_MS);
      await w.settle();
      maxPending = Math.max(maxPending, w.clock.pending, w.edge.armedTimers());
    }
  } finally {
    real.restore();
  }
  assert.equal(maxPending, 0, 'zero armed clock timers during the idle hour');
  assert.equal(real.setTimeout, 0, 'no global setTimeout during the idle hour');
  assert.equal(real.setInterval, 0, 'no global setInterval during the idle hour');
  assert.equal(w.fake.calls.length, bridgeCalls, 'zero bridge calls');
  assert.equal(w.fake.calls.filter((c) => c.method === 'setLocalStorage').length, 1, 'only the one offline.sync write before idling');
  assert.equal(w.net.clientFrames, frames, 'zero frames sent on the socket');
  assert.equal(ctx.state, 'suspended');
  assert.equal(ctx.suspends, 1);
  assert.equal(w.edge.link.state, 'online');

  w.host.send({ t: 'offline.sync', hash: 'h1', screen: { page: {} }, alarms: [] });
  await w.settle();
  assert.equal(w.fake.calls.length, bridgeCalls, 'an unchanged offline.sync hash writes nothing');
});

test('offline alarms: none means no timer; one future alarm arms a single timer only while offline', async () => {
  const w = await startWorld();
  w.host.down();
  await w.settle();
  assert.equal(w.edge.offline.armedTimers, 0, 'no alarms, no timer');
  assert.equal(w.edge.link.armedTimers, 1, 'only the reconnect backoff');

  w.host.up();
  w.events.dispatch('online');
  await w.settle();
  assert.equal(w.edge.link.state, 'online');
  const now = w.clock.now();
  w.host.send({ t: 'offline.sync', hash: 'h2', alarms: [{ id: 'a', at: now + 60_000, text: 'Stand up' }, { id: 'b', at: now + 30_000, text: 'Drink water' }] });
  await w.settle();
  assert.equal(w.edge.offline.armedTimers, 0, 'online: the Host handles alarms');
  assert.equal(w.edge.armedTimers(), 0);

  w.host.down();
  await w.settle();
  assert.equal(w.edge.offline.armedTimers, 1, 'one timer for the earliest alarm');
  w.clock.advance(30_000);
  await w.settle();
  assert.match(String(((w.fake.screen?.['textObject'] as Record<string, unknown>[])[0] ?? {})['content']), /Drink water/);
  assert.equal(w.edge.offline.armedTimers, 1, 're-armed for the next alarm');
  w.clock.advance(30_000);
  await w.settle();
  assert.equal(w.edge.offline.armedTimers, 0, 'no alarm left');
});
