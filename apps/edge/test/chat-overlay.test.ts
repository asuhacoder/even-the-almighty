import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StreamKind, TtsFormat, encodeBinary } from '@almighty/wire';
import type { PageJson } from '../src/bridge-queue.ts';
import { SYSTEM_MENU_IDS, composeSystemMenu } from '@almighty/stdlib';
import { containerNames, doubleTap, lifecycle, longPress, menuClick, startWorld, swipeDown, swipeUp, tap, type World } from './harness.ts';

const C = (n: string): string => `\u2200${n}`;

const rootPage: PageJson = {
  containerTotalNum: 1,
  textObject: [{ containerID: 1, containerName: 'root', content: 'root', width: 576, height: 288, isEventCapture: 1 }],
  menuObject: composeSystemMenu(undefined, { systemMenu: 'auto', safeMode: false }),
};

async function world(): Promise<World & { step(raw: unknown): Promise<void>; talk(): Promise<void>; screen(): string[]; chat(): string }> {
  const w = await startWorld();
  await w.host.rpc([{ method: 'rebuildPageContainer', args: [rootPage] }]);
  const step = async (raw: unknown): Promise<void> => {
    w.clock.advance(500);
    await w.gesture(raw);
  };
  return Object.assign(w, {
    step,
    async talk() {
      await step(longPress());
      await step(menuClick(SYSTEM_MENU_IDS.talk));
    },
    screen: () => containerNames(w.fake.screen),
    chat: () => {
      const o = w.edge.shell.view().overlay;
      return o.kind === 'chat' ? o.phase : o.kind;
    },
  });
}

const ttsStart = async (w: World): Promise<void> => {
  w.host.send({ t: 'tts.control', action: 'start', streamId: 7, format: TtsFormat.PcmS16le, sampleRate: 16000 });
  w.host.sendBinary(encodeBinary({ kind: StreamKind.Tts, streamId: 7, seq: 0, format: TtsFormat.PcmS16le, sampleRate: 16000, final: false, payload: new Uint8Array(3200) }));
  await w.settle();
};

test('Talk to AI opens C1, turns the glasses mic on and sends chat.start', async () => {
  const w = await world();
  await w.talk();
  assert.equal(w.chat(), 'C1');
  assert.deepEqual(w.screen(), [C('c1')]);
  assert.equal(w.fake.mic, 'glasses');
  assert.deepEqual(w.host.of('chat.start'), [{ t: 'chat.start', source: 'glasses' }]);
  assert.equal(w.host.of('sdk.event').filter((m) => 'menuItemClickEvent' in m.event).length, 0, 'system menu clicks are not forwarded');
});

test('C1 tap keeps the mic 400 ms for the last syllable, then mic off, chat.stop and C2', async () => {
  const w = await world();
  await w.talk();
  await w.step(tap());
  assert.equal(w.fake.mic, 'glasses');
  assert.equal(w.host.of('chat.stop').length, 0);
  w.clock.advance(399);
  await w.settle();
  assert.equal(w.fake.mic, 'glasses');
  w.clock.advance(1);
  await w.settle();
  assert.equal(w.fake.mic, false);
  assert.equal(w.host.of('chat.stop').length, 1);
  assert.equal(w.chat(), 'C2');
  assert.deepEqual(w.screen(), [C('c2')]);
});

test('C1, C2 and C3 double-tap cancel with the mic off and go back to the page', async () => {
  for (const reach of ['C1', 'C2', 'C3'] as const) {
    const w = await world();
    await w.talk();
    if (reach !== 'C1') {
      await w.step(tap());
      w.clock.advance(400);
      await w.settle();
    }
    if (reach === 'C3') {
      w.host.send({ t: 'chat.state', phase: 'confirm', transcript: 'turn on the lights' });
      await w.settle();
      assert.deepEqual(w.screen(), [C('c3t'), C('c3')]);
    }
    assert.equal(w.chat(), reach);
    await w.step(doubleTap());
    assert.equal(w.fake.mic, false, `${reach} mic off`);
    assert.equal(w.host.of('chat.cancel').length, 1, `${reach} chat.cancel`);
    assert.equal(w.chat(), 'none');
    assert.deepEqual(w.screen(), ['root']);
  }
});

test('C3 row 0 sends and goes to C4, row 1 re-records into C1 with the mic on', async () => {
  const w = await world();
  await w.talk();
  await w.step(tap());
  w.clock.advance(400);
  w.host.send({ t: 'chat.state', phase: 'confirm', transcript: 'hello' });
  await w.settle();
  await w.step(tap(1, C('c3')));
  assert.deepEqual(w.host.of('chat.confirm'), [{ t: 'chat.confirm', action: 'rerecord' }]);
  assert.equal(w.chat(), 'C1');
  assert.equal(w.fake.mic, 'glasses');
  assert.equal(w.host.of('chat.start').length, 1, 'rerecord does not send a second chat.start');
  await w.step(tap());
  w.clock.advance(400);
  w.host.send({ t: 'chat.state', phase: 'confirm', transcript: 'hello again' });
  await w.settle();
  await w.step(tap(0, C('c3')));
  assert.deepEqual(w.host.of('chat.confirm').at(-1), { t: 'chat.confirm', action: 'send' });
  assert.equal(w.chat(), 'C4');
  w.host.send({ t: 'chat.state', phase: 'thinking', text: 'partial' });
  await w.settle();
  const upgrade = w.fake.calls.at(-1);
  assert.equal(upgrade?.method, 'textContainerUpgrade');
  assert.match(String((upgrade?.args[0] as PageJson)['content']), /partial/);
});

test('a stale tap on the C3 list while another overlay is up is dropped', async () => {
  const w = await world();
  await w.talk();
  await w.step(tap(1, C('c3')));
  assert.equal(w.chat(), 'C1');
  w.clock.advance(1000);
  await w.settle();
  assert.equal(w.host.of('chat.stop').length, 0);
});

async function toC4(): Promise<Awaited<ReturnType<typeof world>>> {
  const w = await world();
  await w.talk();
  await w.step(tap());
  w.clock.advance(400);
  w.host.send({ t: 'chat.state', phase: 'confirm', transcript: 'x' });
  await w.settle();
  await w.step(tap());
  assert.equal(w.chat(), 'C4');
  return w;
}

test('C4 tap backgrounds the job, double-tap cancels it', async () => {
  const a = await toC4();
  await a.step(tap());
  assert.equal(a.host.of('chat.background').length, 1);
  assert.equal(a.chat(), 'none');
  assert.deepEqual(a.screen(), ['root']);
  a.host.send({ t: 'chat.state', phase: 'done', text: 'later', background: true });
  await a.settle();
  assert.equal(a.chat(), 'none', 'a background result does not reopen the overlay');
  const b = await toC4();
  await b.step(doubleTap());
  assert.equal(b.host.of('chat.cancel').length, 1);
  assert.deepEqual(b.screen(), ['root']);
});

test('C5 paginates with swipes and closes on tap or double-tap without cancelling', async () => {
  for (const close of [tap, doubleTap]) {
    const w = await toC4();
    w.host.send({ t: 'chat.state', phase: 'done', text: 'x'.repeat(600) });
    await w.settle();
    assert.equal(w.chat(), 'C5');
    const content = (): string => String(((w.fake.screen?.['textObject'] as PageJson[])[0] ?? {})['content']);
    assert.match(content(), /\(1\/3\)$/);
    await w.step(swipeDown());
    assert.match(content(), /\(2\/3\)$/);
    await w.step(swipeDown());
    await w.step(swipeDown());
    assert.match(content(), /\(3\/3\)$/);
    await w.step(swipeUp());
    assert.match(content(), /\(2\/3\)$/);
    await w.step(close());
    assert.equal(w.chat(), 'none');
    assert.deepEqual(w.screen(), ['root']);
    assert.equal(w.host.of('chat.cancel').length, 0);
  }
});

test('the Host opening C1 with chat.state listening turns the mic on without a new chat.start', async () => {
  const w = await world();
  w.host.send({ t: 'chat.state', phase: 'listening' });
  await w.settle();
  assert.equal(w.chat(), 'C1');
  assert.equal(w.fake.mic, 'glasses');
  assert.equal(w.host.of('chat.start').length, 0);
});

test('a host disconnect during C1..C4 shows C5 with an error and turns the mic off', async () => {
  const w = await world();
  await w.talk();
  w.host.down();
  await w.settle();
  assert.equal(w.chat(), 'C5');
  assert.equal(w.fake.mic, false);
  assert.match(String(((w.fake.screen?.['textObject'] as PageJson[])[0] ?? {})['content']), /Host unreachable/);
});

test('Undo sends history.restore previous', async () => {
  const w = await world();
  await w.step(longPress());
  await w.step(menuClick(SYSTEM_MENU_IDS.undo));
  assert.deepEqual(w.host.of('history.restore'), [{ t: 'history.restore', ref: 'previous' }]);
});

test('Exit App runs LeakReaper, tells the Host, then shuts the page container down with mode 1', async () => {
  const w = await world();
  await w.host.rpc([
    { method: 'imuControl', args: [true, 1] },
    { method: 'startAppLocationUpdates', args: [] },
  ]);
  await w.talk();
  await ttsStart(w);
  assert.equal(w.ctx()?.active.size, 1);
  await w.step(longPress());
  await w.step(menuClick(SYSTEM_MENU_IDS.exit));
  assert.equal(w.fake.mic, false);
  assert.equal(w.fake.imu, false);
  assert.equal(w.fake.location, false);
  assert.equal(w.ctx()?.active.size, 0);
  assert.equal(w.ctx()?.state, 'suspended');
  assert.equal(w.fake.shutDown, 1);
  const order = w.fake.calls.map((c) => c.method);
  assert.ok(order.lastIndexOf('audioControl') < order.indexOf('shutDownPageContainer'));
  assert.deepEqual(w.host.of('system.exit'), [{ t: 'system.exit', mode: 1 }]);
  assert.equal(w.edge.shell.view().exited, true);
});

test('Userland shutDownPageContainer from an rpc batch reaps first', async () => {
  const w = await world();
  await w.talk();
  const result = await w.host.rpc([{ method: 'shutDownPageContainer', args: [0] }]);
  assert.equal(result.ok, true);
  assert.equal(w.fake.mic, false);
  assert.equal(w.fake.shutDown, 0);
});

test('FOREGROUND_EXIT and FOREGROUND_ENTER never stop the mic, TTS or the screen', async () => {
  const w = await world();
  await w.talk();
  await ttsStart(w);
  const calls = w.fake.calls.length;
  await w.step(lifecycle(5));
  await w.step(lifecycle(4));
  assert.equal(w.fake.mic, 'glasses');
  assert.equal(w.ctx()?.active.size, 1);
  assert.equal(w.fake.calls.length, calls, 'no bridge call');
  assert.equal(w.chat(), 'C1');
  assert.equal(w.host.of('sdk.event').filter((m) => m.event.sysEvent?.eventType === 4 || m.event.sysEvent?.eventType === 5).length, 2, 'both forwarded');
});

test('SYSTEM_EXIT reaps and pauses drawing until FOREGROUND_ENTER', async () => {
  const w = await world();
  await w.talk();
  await ttsStart(w);
  await w.step(lifecycle(7));
  assert.equal(w.fake.mic, false);
  assert.equal(w.fake.imu, false);
  assert.equal(w.ctx()?.active.size, 0);
  assert.equal(w.ctx()?.state, 'suspended');
  assert.equal(w.edge.shell.view().paused, 'exit');
  assert.equal(w.host.of('chat.cancel').length, 1);
  const r = await w.host.rpc([{ method: 'rebuildPageContainer', args: [{ ...rootPage, textObject: [{ containerID: 1, containerName: 'later', content: 'l' }] }] }]);
  assert.equal(r.ok, true);
  assert.deepEqual(w.screen(), [C('c1')], 'drawing paused');
  await w.step(lifecycle(4));
  assert.equal(w.edge.shell.view().paused, null);
  assert.deepEqual(w.screen(), ['later']);
});

test('isInCase reaps and pauses; isInCase false resumes; touches do not resume a case pause', async () => {
  const w = await world();
  await w.talk();
  w.fake.status({ sn: 'x', connectType: 'connected', isInCase: true });
  await w.settle();
  assert.equal(w.fake.mic, false);
  assert.equal(w.edge.shell.view().paused, 'case');
  await w.step(doubleTap());
  await w.step(lifecycle(4));
  assert.equal(w.edge.shell.view().paused, 'case');
  w.fake.status({ sn: 'x', connectType: 'connected', isInCase: false });
  await w.settle();
  assert.equal(w.edge.shell.view().paused, null);
  assert.deepEqual(w.screen(), ['root']);
});

test('double-tap while TTS speaks stops it and tells the Host; consumed on blank, forwarded elsewhere', async () => {
  const w = await startWorld();
  await ttsStart(w);
  w.clock.advance(500);
  const events = w.host.of('sdk.event').length;
  await w.gesture(doubleTap());
  assert.equal(w.ctx()?.active.size, 0);
  assert.deepEqual(w.host.of('edge.custom').at(-1), { t: 'edge.custom', topic: 'tts.stopped', data: null });
  assert.equal(w.host.of('sdk.event').length, events, 'consumed on the blank page');
  const v = await world();
  await ttsStart(v);
  const before = v.host.of('sdk.event').length;
  await v.step(doubleTap());
  assert.equal(v.host.of('sdk.event').length, before + 1, 'forwarded on a Userland page');
});

test('web-speech chunks are spoken with speechSynthesis', async () => {
  const w = await world();
  w.host.send({ t: 'edge.custom', topic: 'tts.speak', data: { text: 'hi there' } });
  await w.settle();
  assert.deepEqual(w.speech.spoken, ['hi there']);
  assert.equal(w.edge.shell.view().tts, true);
  w.speech.end();
  assert.equal(w.edge.shell.view().tts, false);
});

test('toast shows one container for ms and then restores the page', async () => {
  const w = await world();
  w.host.send({ t: 'toast', text: 'Saved', ms: 2000 });
  await w.settle();
  assert.deepEqual(w.screen(), [C('toast')]);
  w.clock.advance(1999);
  await w.settle();
  assert.deepEqual(w.screen(), [C('toast')]);
  w.clock.advance(1);
  await w.settle();
  assert.deepEqual(w.screen(), ['root']);
});

test('offline: double-tap on blank shows the offline card, again hides it; Talk shows Host unreachable', async () => {
  const w = await startWorld({ hostUp: false });
  assert.equal(w.edge.shell.view().online, false);
  w.clock.advance(500);
  await w.gesture(doubleTap());
  assert.deepEqual(containerNames(w.fake.screen), [C('offline')]);
  w.clock.advance(500);
  await w.gesture(doubleTap());
  assert.deepEqual(containerNames(w.fake.screen), ['idle']);
  w.clock.advance(500);
  await w.gesture(longPress());
  await w.gesture(menuClick(SYSTEM_MENU_IDS.talk));
  assert.equal(w.fake.mic, false);
  assert.match(String(((w.fake.screen?.['textObject'] as PageJson[])[0] ?? {})['content']), /Host unreachable/);
});

test('mic audio while the chat owns the mic goes out as 0x01 frames', async () => {
  const w = await world();
  await w.talk();
  w.fake.event({ audioEvent: { audioPcm: new Uint8Array(640), source: 'glasses' } });
  await w.settle();
  const frame = w.host.binaries.at(-1);
  assert.equal(frame?.[0], StreamKind.Mic);
  assert.equal(frame?.byteLength, 1 + 9 + 640);
});
