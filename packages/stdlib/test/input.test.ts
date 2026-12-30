import test from 'node:test';
import assert from 'node:assert/strict';
import { bySource, classifyEvent, createHeadGestureDetector, createInputGuard, type InputEvent, type InputKind } from '../src/input.ts';
import { createManualClock } from '../src/power.ts';

test('sys events map every OS event type and source', () => {
  const expected: InputKind[] = [
    'tap',
    'swipe_up',
    'swipe_down',
    'double_tap',
    'foreground_enter',
    'foreground_exit',
    'abnormal_exit',
    'system_exit',
    'imu',
    'long_press',
    'long_press_release',
  ];
  expected.forEach((kind, eventType) => {
    assert.equal(classifyEvent({ sysEvent: { eventType, eventSource: 1 } }).kind, kind);
  });
  assert.equal(classifyEvent({ sysEvent: { eventType: 42 } }).kind, 'unknown');
  assert.equal(classifyEvent({ sysEvent: { eventType: 'DOUBLE_CLICK_EVENT' } }).kind, 'double_tap');
  assert.equal(classifyEvent({ sysEvent: { eventType: 0, eventSource: 1 } }).source, 'right');
  assert.equal(classifyEvent({ sysEvent: { eventType: 0, eventSource: 2 } }).source, 'ring');
  assert.equal(classifyEvent({ sysEvent: { eventType: 0, eventSource: 'TOUCH_EVENT_FROM_GLASSES_L' } }).source, 'left');
  assert.equal(classifyEvent({ sysEvent: { eventType: 0 } }).source, 'unknown');
});

test('missing eventType is a tap and a missing list index is 0', () => {
  const sys = classifyEvent({ sysEvent: {} });
  assert.equal(sys.kind, 'tap');
  const list = classifyEvent({ listEvent: { containerID: 3, containerName: 'menu', currentSelectItemName: 'One' } });
  assert.equal(list.kind, 'tap');
  assert.equal(list.index, 0);
  assert.equal(list.containerID, 3);
  assert.equal(list.containerName, 'menu');
  assert.equal(list.itemName, 'One');
  assert.equal(classifyEvent({ listEvent: { currentSelectItemIndex: '4', eventType: 2 } }).index, 4);
});

test('text, imu, exit, menu, audio and garbage are classified', () => {
  const text = classifyEvent({ textEvent: { containerID: 1, containerName: 'idle', eventType: 3 } });
  assert.deepEqual({ kind: text.kind, id: text.containerID }, { kind: 'double_tap', id: 1 });
  const imu = classifyEvent({ sysEvent: { eventType: 8, imuData: { x: 1, y: -2 } } });
  assert.deepEqual(imu.imu, { x: 1, y: -2, z: 0 });
  assert.equal(classifyEvent({ sysEvent: { eventType: 7, systemExitReasonCode: 3 } }).exitReason, 3);
  const menu = classifyEvent({ menuItemClickEvent: { itemID: 5 } });
  assert.deepEqual({ kind: menu.kind, id: menu.menuItemId }, { kind: 'menu', id: 5 });
  const pcm = new Uint8Array([1, 2]);
  const audio = classifyEvent({ audioEvent: { audioPcm: pcm, source: 'glasses' } });
  assert.equal(audio.kind, 'audio');
  assert.deepEqual(audio.pcm, pcm);
  for (const raw of [null, 7, 'x', {}]) {
    const ev = classifyEvent(raw);
    assert.equal(ev.kind, 'unknown');
    assert.equal(ev.raw, raw);
  }
});

const ev = (kind: InputKind, source: InputEvent['source'] = 'right'): InputEvent => ({ kind, source, raw: null });

test('guard drops taps and swipes after a rebuild but never double-tap, lifecycle, menu or long-press', () => {
  const clock = createManualClock(1000);
  const guard = createInputGuard({ clock });
  guard.noteRender('rebuild');
  for (const k of ['tap', 'swipe_up', 'swipe_down'] as const) assert.equal(guard.accept(ev(k)), false, k);
  const kept: InputKind[] = [
    'double_tap',
    'foreground_enter',
    'foreground_exit',
    'abnormal_exit',
    'system_exit',
    'menu',
    'long_press',
    'long_press_release',
  ];
  for (const k of kept) assert.equal(guard.accept(ev(k)), true, k);
  clock.advance(399);
  assert.equal(guard.accept(ev('tap')), false);
  clock.advance(1);
  assert.equal(guard.accept(ev('tap')), true);
  guard.noteRender('upgrade');
  guard.noteRender('image');
  assert.equal(guard.accept(ev('tap')), true);
  guard.noteRender('create');
  assert.equal(guard.accept(ev('tap')), false);
});

test('guard applies afterUpgradeMs and the swipe gate', () => {
  const clock = createManualClock();
  const guard = createInputGuard({ clock, afterUpgradeMs: 100, swipeGateMs: 200 });
  guard.noteRender('upgrade');
  assert.equal(guard.accept(ev('tap')), false);
  clock.advance(100);
  assert.equal(guard.accept(ev('swipe_up')), true);
  assert.equal(guard.accept(ev('swipe_down')), false);
  assert.equal(guard.accept(ev('tap')), true);
  clock.advance(200);
  assert.equal(guard.accept(ev('swipe_down')), true);
});

test('bySource keeps chosen touch sources and events without a source', () => {
  const ringOnly = bySource(['ring']);
  assert.equal(ringOnly(ev('tap', 'ring')), true);
  assert.equal(ringOnly(ev('tap', 'right')), false);
  assert.equal(ringOnly(ev('tap', 'left')), false);
  assert.equal(ringOnly(ev('tap', 'unknown')), true);
});

const imuAt = (x: number, y: number): InputEvent => ({ kind: 'imu', source: 'unknown', imu: { x, y, z: 0 }, raw: null });

test('head gesture detector reports nod and shake from opposite excursions in a window', () => {
  const clock = createManualClock();
  const d = createHeadGestureDetector({ clock, threshold: 0.5, windowMs: 800, cooldownMs: 1000 });
  const feed = (x: number, y: number): string | null => {
    clock.advance(100);
    return d.push(imuAt(x, y));
  };
  assert.equal(feed(0, 0), null);
  assert.equal(feed(0.1, 0), null);
  assert.equal(feed(0.9, 0.1), null);
  assert.equal(feed(-0.9, 0), 'nod');
  assert.equal(feed(0.9, 0), null);
  clock.advance(1000);
  assert.equal(feed(0, 0), null);
  assert.equal(feed(0, 1), null);
  assert.equal(feed(0, -1), 'shake');
  assert.equal(d.push(ev('tap')), null);
});

test('slow drift and excursions too far apart are not gestures', () => {
  const clock = createManualClock();
  const d = createHeadGestureDetector({ clock });
  d.push(imuAt(0, 0));
  for (let i = 1; i <= 100; i++) {
    clock.advance(100);
    assert.equal(d.push(imuAt(i * 0.02, 0)), null);
  }
  clock.advance(100);
  const base = 2;
  assert.equal(d.push(imuAt(base + 1, 0)), null);
  clock.advance(2000);
  assert.equal(d.push(imuAt(base - 1, 0)), null);
});
