import test from 'node:test';
import assert from 'node:assert/strict';
import { G2_INITIAL_STATE, stepG2, type G2State } from '../src/g2-machine.ts';
import type { InputEvent, InputKind } from '../src/input.ts';
import { createManualClock } from '../src/power.ts';
import { BLANK_PAGE, createStackRouter, type Route, type RouterState } from '../src/router.ts';
import type { Screen } from '../src/types.ts';

const ev = (kind: InputKind): InputEvent => ({ kind, source: 'right', raw: null });

const label = (screen: Screen): string => String(screen.page.textObject?.[0]?.content);

const page = (content: string) => ({ textObject: [{ containerID: 1, containerName: 'main', content, isEventCapture: 1 }] });

function setup(extra: { starter?: Route; customized?: boolean; onBlankTap?: () => void } = {}) {
  const clock = createManualClock();
  const rendered: string[] = [];
  const log: string[] = [];
  const sub: Route = {
    id: 'sub',
    render: (ctx) => page(`sub${ctx.depth}`),
    onTap: (_e, nav) => nav.push(sub),
    onSwipe: (dir) => log.push(`sub:${dir}`),
    onEnter: () => log.push('enter:sub'),
    onLeave: () => log.push('leave:sub'),
  };
  const root: Route = { id: 'root', render: () => page('root'), onTap: (_e, nav) => nav.push(sub), onSwipe: (dir) => log.push(`root:${dir}`) };
  const router = createStackRouter({
    root,
    clock,
    render: (s) => rendered.push(label(s)),
    ...(extra.starter ? { starter: extra.starter } : {}),
    ...(extra.customized !== undefined ? { customized: extra.customized } : {}),
    ...(extra.onBlankTap ? { onBlankTap: extra.onBlankTap } : {}),
  });
  const press = (kind: InputKind): boolean => {
    clock.advance(1000);
    return router.handle(ev(kind));
  };
  return { clock, router, rendered, log, press };
}

test('blank page is one full-screen capture container', () => {
  assert.deepEqual(BLANK_PAGE, {
    textObject: [
      { xPosition: 0, yPosition: 0, width: 576, height: 288, containerID: 1, containerName: 'idle', content: ' ', isEventCapture: 1 },
    ],
  });
  const { router, rendered } = setup();
  router.rerender();
  assert.deepEqual(rendered, [' ']);
  assert.equal(router.state, 'blank');
});

test('double-tap wakes root, double-tap hides, deeper double-taps pop one level', () => {
  const { router, rendered, press, log } = setup();
  assert.equal(press('double_tap'), true);
  assert.equal(router.state, 'root');
  press('tap');
  press('tap');
  assert.equal(router.state, 'sub');
  assert.equal(router.nav.depth, 3);
  press('double_tap');
  assert.equal(router.nav.depth, 2);
  press('double_tap');
  assert.equal(router.state, 'root');
  press('double_tap');
  assert.equal(router.state, 'blank');
  assert.deepEqual(rendered, ['root', 'sub2', 'sub3', 'sub2', 'root', ' ']);
  assert.deepEqual(log, ['enter:sub', 'enter:sub', 'leave:sub', 'leave:sub']);
});

test('S0 single tap and swipes are no-ops unless the app opts in', () => {
  const { router, rendered, press } = setup();
  router.rerender();
  assert.equal(press('tap'), false);
  assert.equal(press('swipe_up'), false);
  assert.equal(router.state, 'blank');
  assert.deepEqual(rendered, [' ']);

  let blankTaps = 0;
  const opted = setup({ onBlankTap: () => blankTaps++ });
  assert.equal(opted.press('tap'), true);
  assert.equal(blankTaps, 1);
});

test('swipes and taps go to the current route; lifecycle events are not consumed', () => {
  const { press, log } = setup();
  press('double_tap');
  assert.equal(press('swipe_down'), true);
  press('tap');
  press('swipe_up');
  assert.equal(press('foreground_enter'), false);
  assert.deepEqual(log, ['root:down', 'enter:sub', 'sub:up']);
});

test('a second S0/S1 toggle inside the debounce window is ignored, pops are not', () => {
  const { router, clock } = setup();
  router.handle(ev('double_tap'));
  clock.advance(100);
  assert.equal(router.handle(ev('double_tap')), true);
  assert.equal(router.state, 'root');
  clock.advance(300);
  router.handle(ev('double_tap'));
  assert.equal(router.state, 'blank');

  const deep = setup();
  deep.press('double_tap');
  deep.press('tap');
  deep.press('tap');
  deep.router.handle(ev('double_tap'));
  deep.router.handle(ev('double_tap'));
  assert.equal(deep.router.state, 'root');
  deep.router.handle(ev('double_tap'));
  assert.equal(deep.router.state, 'blank');
  deep.router.handle(ev('double_tap'));
  assert.equal(deep.router.state, 'blank');
});

test('starter route shows until the app is customized', () => {
  const starter: Route = { id: 'starter', render: () => page('starter') };
  const fresh = setup({ starter });
  fresh.press('double_tap');
  assert.equal(fresh.router.nav.current?.id, 'starter');
  const custom = setup({ starter, customized: true });
  custom.press('double_tap');
  assert.equal(custom.router.nav.current?.id, 'root');
});

test('render runs only when the visible screen changes', () => {
  let n = 0;
  const clock = createManualClock();
  const root: Route = { id: 'root', render: () => page(`n${Math.min(n, 1)}`) };
  const calls: string[] = [];
  const router = createStackRouter({ root, clock, render: (s) => calls.push(label(s)) });
  router.handle(ev('double_tap'));
  router.rerender();
  n = 5;
  router.rerender();
  router.rerender();
  router.nav.replace(root);
  router.rerender(true);
  assert.deepEqual(calls, ['n0', 'n1', 'n1']);
});

const toState = (s: G2State): RouterState =>
  s.base === 'S0_BLANK_IDLE' ? 'blank' : s.base === 'S1_USER_ROOT' ? 'root' : s.base === 'S2_USER_SUB' ? 'sub' : (() => {
    throw new Error(`unexpected base ${s.base}`);
  })();

test('router and stepG2 agree on blank/root/sub over random tap, double-tap and swipe sequences', () => {
  let seed = 0x2545f491;
  const rand = (n: number): number => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % n;
  };
  const kinds = ['tap', 'double_tap', 'swipe_up', 'swipe_down'] as const;
  for (let run = 0; run < 200; run++) {
    const clock = createManualClock();
    const leaf: Route = { id: 'leaf', render: () => page('leaf') };
    const root: Route = { id: 'root', render: () => page('root'), onTap: (_e, nav) => nav.push(leaf) };
    const router = createStackRouter({ root, clock, customized: true, render: () => {} });
    let machine: G2State = { ...G2_INITIAL_STATE, customized: true };
    const trace: string[] = [];
    for (let i = 0; i < 60; i++) {
      const kind = kinds[rand(kinds.length)]!;
      trace.push(kind);
      clock.advance(400);
      router.handle(ev(kind));
      machine = stepG2(machine, kind);
      assert.equal(router.state, toState(machine), trace.join(' '));
    }
  }
});
