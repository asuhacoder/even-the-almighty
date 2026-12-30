import test from 'node:test';
import assert from 'node:assert/strict';
import { G2_INITIAL_STATE, G2_INPUTS, exploreG2, stepG2, type G2Input, type G2State } from '../src/g2-machine.ts';

const run = (s: G2State, ...inputs: G2Input[]): G2State => inputs.reduce(stepG2, s);

test('exhaustive BFS reaches 1277 states over 25540 transitions with every invariant holding', () => {
  const result = exploreG2();
  assert.equal(result.reachableStates, 1277);
  assert.equal(result.checkedTransitions, 25540);
  assert.equal(result.checkedTransitions, result.reachableStates * G2_INPUTS.length);
  assert.deepEqual(result.invariants, [
    'no_mic_leak',
    'exited_and_paused_hardware_reap',
    'zero_accidental_exit_on_tap_doubletap_swipe',
    'os_menu_overlay_nondestructive',
    'universal_explicit_app_exit_from_every_state',
    'every_visible_state_returns_to_blank_idle_within_4_double_taps',
    'stock_g2_double_tap_wake_and_hide_toggle_on_blank_idle',
  ]);
});

const mutant = (patch: (s: G2State, input: G2Input) => G2State | null) => (s: G2State, input: G2Input) =>
  patch(s, input) ?? stepG2(s, input);

test('exploreG2 names the invariant a broken reducer violates', () => {
  const cases: [string, (s: G2State, i: G2Input) => G2State | null][] = [
    ['no_mic_leak', (s, i) => (i === 'tap' && s.base === 'S1_USER_ROOT' ? { ...s, base: 'S2_USER_SUB', mic: true } : null)],
    ['exited_and_paused_hardware_reap', (s, i) => (i === 'case_in' && s.base !== 'S_PAUSED_AWAY' && s.base !== 'S_EXITED' ? { ...stepG2(s, i), tts: true } : null)],
    ['zero_accidental_exit_on_tap_doubletap_swipe', (s, i) => (i === 'swipe_up' && s.base === 'S1_USER_ROOT' ? { ...s, base: 'S_EXITED' } : null)],
    ['os_menu_overlay_nondestructive', (s, i) => (i === 'double_tap' && s.osMenuOpen ? { ...s, osMenuOpen: false, tts: !s.tts } : null)],
    ['universal_explicit_app_exit_from_every_state', (s, i) => (i === 'menu_exit_app' && s.base === 'S2_USER_SUB' ? { ...s, osMenuOpen: false } : null)],
    ['every_visible_state_returns_to_blank_idle_within_4_double_taps', (s, i) => (i === 'double_tap' && s.base === 'S2_USER_SUB' && !s.osMenuOpen && s.chat === 'NONE' ? s : null)],
    ['stock_g2_double_tap_wake_and_hide_toggle_on_blank_idle', (s, i) => (i === 'double_tap' && s.base === 'S0_BLANK_IDLE' && s.chat === 'NONE' && !s.osMenuOpen && !s.tts ? s : null)],
  ];
  for (const [name, patch] of cases) {
    assert.throws(() => exploreG2(mutant(patch)), (err: Error) => err.message.includes(name), name);
  }
});

test('double-tap from S0 wakes starter, root or offline cache and a second double-tap hides', () => {
  const starter = run(G2_INITIAL_STATE, 'double_tap');
  assert.equal(starter.base, 'S0_STARTER_CARD');
  assert.equal(run(starter, 'double_tap').base, 'S0_BLANK_IDLE');

  const custom: G2State = { ...G2_INITIAL_STATE, customized: true };
  assert.equal(run(custom, 'double_tap').base, 'S1_USER_ROOT');
  assert.equal(run(custom, 'double_tap', 'double_tap').base, 'S0_BLANK_IDLE');

  const offline: G2State = { ...G2_INITIAL_STATE, online: false };
  assert.equal(run(offline, 'double_tap').base, 'S_OFFLINE_CACHE');
  assert.equal(run(offline, 'double_tap', 'double_tap').base, 'S0_BLANK_IDLE');
});

test('single tap and swipes in S0 are no-ops', () => {
  for (const input of ['tap', 'swipe_up', 'swipe_down'] as const) {
    assert.deepEqual(stepG2(G2_INITIAL_STATE, input), G2_INITIAL_STATE);
  }
});

test('TTS speaking in S0: first double-tap only silences, the next wakes', () => {
  const speaking = run(G2_INITIAL_STATE, 'tts_start');
  assert.equal(speaking.tts, true);
  const silenced = stepG2(speaking, 'double_tap');
  assert.deepEqual(silenced, { ...speaking, tts: false });
  assert.equal(stepG2(silenced, 'double_tap').base, 'S0_STARTER_CARD');
});

test('C3 double-tap returns to returnBase in one press without reopening the mic', () => {
  const root: G2State = { ...G2_INITIAL_STATE, customized: true, base: 'S1_USER_ROOT' };
  const confirm = run(root, 'tap_long_press', 'menu_ai_chat', 'tap', 'stt_ready_confirm');
  assert.equal(confirm.chat, 'C3_CONFIRM');
  assert.equal(confirm.returnBase, 'S1_USER_ROOT');
  const back = stepG2(confirm, 'double_tap');
  assert.equal(back.chat, 'NONE');
  assert.equal(back.base, 'S1_USER_ROOT');
  assert.equal(back.mic, false);
});

test('C4 tap backgrounds the job and the swap later lands', () => {
  const root: G2State = { ...G2_INITIAL_STATE, customized: true, base: 'S1_USER_ROOT' };
  const thinking = run(root, 'tap_long_press', 'menu_ai_chat', 'tap', 'stt_ready_confirm', 'tap');
  assert.equal(thinking.chat, 'C4_THINKING');
  const backgrounded = stepG2(thinking, 'tap');
  assert.equal(backgrounded.chat, 'NONE');
  assert.equal(backgrounded.bgThinking, true);
  assert.equal(backgrounded.base, 'S1_USER_ROOT');
  const done = stepG2(backgrounded, 'acp_done_swap');
  assert.equal(done.bgThinking, false);
  assert.equal(done.hasLastGood, true);
  assert.equal(done.chat, 'NONE');
});

test('OS menu open then double-tap dismiss is non-destructive', () => {
  const states: G2State[] = [
    G2_INITIAL_STATE,
    { ...G2_INITIAL_STATE, customized: true, base: 'S2_USER_SUB', tts: true },
    run({ ...G2_INITIAL_STATE, customized: true, base: 'S1_USER_ROOT' }, 'tap_long_press', 'menu_ai_chat'),
  ];
  for (const s of states) {
    const opened = stepG2(s, 'tap_long_press');
    assert.equal(opened.osMenuOpen, true);
    assert.deepEqual(stepG2(opened, 'double_tap'), s);
  }
});
