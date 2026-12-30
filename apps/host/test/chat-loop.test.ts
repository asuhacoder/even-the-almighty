import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import type { Clock, PromptOptions, PromptResult } from '../src/acp-client.ts';
import { createChatLoop, type ChatAgent } from '../src/chat-loop.ts';
import type { ChatStateUpdate, HostRuntime, ValidationResult } from '../src/runtime-types.ts';

type Step = (text: string, opts: PromptOptions, env: Env) => Promise<PromptResult> | PromptResult;

interface Env {
  dirty: boolean;
  validations: ValidationResult[];
  states: ChatStateUpdate[];
  calls: { method: string; args: unknown[] }[];
  prompts: string[];
  transcript: string | Promise<string>;
}

const ok: ValidationResult = { ok: true, screens: [], warnings: [] };
const bad = (error: string): ValidationResult => ({ ok: false, error, screens: [], warnings: ['text container (id 1) overflows'] });

function manualClock() {
  let now = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  const clock: Clock = {
    now: () => now,
    setTimeout(fn, ms) {
      timers.set(next, { at: now + ms, fn });
      return next++;
    },
    clearTimeout: (h) => void timers.delete(h as number),
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...timers]) if (t.at <= now && timers.delete(id)) t.fn();
  };
  return { clock, advance };
}

function setup(steps: Step[], extra: { clock?: Clock; speakReplies?: boolean } = {}) {
  const env: Env = { dirty: false, validations: [], states: [], calls: [], prompts: [], transcript: 'make the clock bigger' };
  const record = (method: string, ...args: unknown[]) => env.calls.push({ method, args });
  const runtime: HostRuntime = {
    userlandDir: '/nowhere',
    mcpEndpoint: () => null,
    async validate() {
      record('validate');
      return env.validations.shift() ?? ok;
    },
    async deploy(message) {
      record('deploy', message);
      env.dirty = false;
      return { sha: 'new' };
    },
    async discard() {
      record('discard');
      env.dirty = false;
    },
    undo: async () => ({ sha: 'x' }),
    history: async () => [],
    isDirty: async () => env.dirty,
    currentScreen: () => ({ page: {} }),
    runtimeInfo: () => {
      throw new Error('unused');
    },
    simulateInput: async () => ({ page: {} }),
    toast: (text, ms) => record('toast', text, ms),
    sendChatState: (u) => env.states.push(u),
    async transcribe(pcm) {
      record('transcribe', [...pcm]);
      return env.transcript;
    },
    async speak(text) {
      record('speak', text);
    },
  };
  const agent: ChatAgent = {
    async prompt(text, opts = {}) {
      env.prompts.push(text);
      const step = steps.shift();
      if (!step) throw new Error(`unexpected prompt: ${text}`);
      return step(text, opts, env);
    },
    cancel: () => record('agent.cancel'),
    reset: () => record('agent.reset'),
  };
  const chat = createChatLoop({ runtime, agent, ...extra });
  const phases = () => env.states.map((s) => s.phase);
  const methods = () => env.calls.map((c) => c.method);
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await tick();
    assert.ok(check(), `condition never held; states ${JSON.stringify(env.states)}`);
  };
  return { env, chat, phases, methods, until };
}

const edit = (reply: string): Step => (_t, opts, env) => {
  opts.onText?.(reply);
  env.dirty = true;
  return { stopReason: 'end_turn', text: reply };
};

const answer = (reply: string): Step => (_t, opts) => {
  opts.onText?.(reply);
  return { stopReason: 'end_turn', text: reply };
};

const untilAborted: Step = (_t, opts, env) =>
  new Promise((resolve) => {
    env.dirty = true;
    opts.signal?.addEventListener('abort', () => resolve({ stopReason: 'cancelled', text: '' }));
  });

async function toConfirm(s: ReturnType<typeof setup>) {
  s.chat.handle({ t: 'chat.start', source: 'glasses' });
  s.chat.micChunk(new Uint8Array([1, 2]));
  s.chat.handle({ t: 'chat.stop' });
  await s.until(() => s.phases().includes('confirm'));
}

test('voice path: listen, transcribe, confirm, think, validate, deploy, done, speak', async () => {
  const s = setup([edit('Made the clock bigger.')]);
  s.chat.startFromSystem('glasses');
  assert.equal(s.chat.active, true);
  s.chat.micChunk(new Uint8Array([1, 2]));
  s.chat.micChunk(new Uint8Array([3]));
  s.chat.handle({ t: 'chat.stop' });
  s.chat.micChunk(new Uint8Array([9]));
  await s.until(() => s.phases().includes('confirm'));
  assert.deepEqual(s.env.states.at(-1), { phase: 'confirm', jobId: '1', transcript: 'make the clock bigger' });
  s.chat.handle({ t: 'chat.confirm', action: 'send' });
  await s.until(() => s.phases().includes('done'));
  assert.deepEqual(s.phases(), ['listening', 'transcribing', 'confirm', 'thinking', 'done']);
  assert.deepEqual(s.env.states.at(-1), { phase: 'done', jobId: '1', text: 'Made the clock bigger.' });
  assert.deepEqual(s.env.prompts, ['make the clock bigger']);
  assert.deepEqual(s.env.calls, [
    { method: 'transcribe', args: [[1, 2, 3]] },
    { method: 'validate', args: [] },
    { method: 'deploy', args: ['AI: make the clock bigger'] },
    { method: 'speak', args: ['Made the clock bigger.'] },
  ]);
  assert.equal(s.chat.active, false);
});

test('chat.start from the overlay does not echo listening; rerecord clears the audio', async () => {
  const s = setup([answer('Nothing to change.')]);
  await toConfirm(s);
  assert.deepEqual(s.phases(), ['transcribing', 'confirm']);
  s.chat.handle({ t: 'chat.confirm', action: 'rerecord' });
  s.chat.micChunk(new Uint8Array([7]));
  s.chat.handle({ t: 'chat.stop' });
  await s.until(() => s.phases().filter((p) => p === 'confirm').length === 2);
  assert.deepEqual(s.env.calls.filter((c) => c.method === 'transcribe').map((c) => c.args[0]), [[1, 2], [7]]);
  s.chat.handle({ t: 'chat.confirm', action: 'send' });
  await s.until(() => s.phases().includes('done'));
  assert.ok(!s.methods().includes('validate'), 'a turn without edits is not validated');
});

test('an empty transcript ends in an error', async () => {
  const s = setup([]);
  s.env.transcript = '  ';
  s.chat.handle({ t: 'chat.start', source: 'phone' });
  s.chat.handle({ t: 'chat.stop' });
  await s.until(() => s.phases().includes('error'));
  assert.equal(s.chat.active, false);
});

test('repairs a failing change: fail, fail, pass deploys', async () => {
  const s = setup([edit('Done.'), answer('Fixed the overflow.'), answer('Fixed it again.')]);
  s.env.validations = [bad('main() threw'), bad('page too big')];
  s.chat.handle({ t: 'chat.text', text: 'add a list' });
  await s.until(() => s.phases().includes('done'));
  assert.equal(s.env.prompts.length, 3);
  assert.match(s.env.prompts[1] ?? '', /main\(\) threw/);
  assert.match(s.env.prompts[1] ?? '', /overflows/);
  assert.match(s.env.prompts[2] ?? '', /page too big/);
  assert.deepEqual(s.methods(), ['validate', 'validate', 'validate', 'deploy']);
  assert.equal(s.env.states.at(-1)?.text, 'Fixed it again.');
});

test('gives up after two repairs: discards and reports the error', async () => {
  const s = setup([edit('Done.'), edit('Try 2.'), edit('Try 3.')]);
  s.env.validations = [bad('e1'), bad('e2'), bad('e3')];
  s.chat.handle({ t: 'chat.text', text: 'add a list' });
  await s.until(() => s.phases().includes('error'));
  assert.equal(s.env.prompts.length, 3);
  assert.deepEqual(s.methods(), ['validate', 'validate', 'validate', 'discard']);
  assert.match(s.env.states.at(-1)?.text ?? '', /e3/);
  assert.equal(s.env.dirty, false);
});

test('an agent failure discards edits and reports an error', async () => {
  const s = setup([
    (_t, _o, env) => {
      env.dirty = true;
      throw new Error('agent exited');
    },
  ]);
  s.chat.handle({ t: 'chat.text', text: 'x' });
  await s.until(() => s.phases().includes('error'));
  assert.deepEqual(s.methods(), ['discard']);
  assert.match(s.env.states.at(-1)?.text ?? '', /agent exited/);
});

for (const phase of ['listening', 'transcribing', 'confirm'] as const) {
  test(`cancel while ${phase} goes idle and ignores late results`, async () => {
    const s = setup([]);
    let release = (_: string) => {};
    s.env.transcript = new Promise<string>((r) => (release = r));
    s.chat.handle({ t: 'chat.start', source: 'glasses' });
    if (phase !== 'listening') s.chat.handle({ t: 'chat.stop' });
    if (phase === 'confirm') {
      release('hello');
      await s.until(() => s.phases().includes('confirm'));
    }
    s.chat.handle({ t: 'chat.cancel' });
    release('hello');
    for (let i = 0; i < 10; i++) await tick();
    assert.equal(s.env.states.at(-1)?.phase, 'idle');
    assert.equal(s.chat.active, false);
    s.chat.handle({ t: 'chat.confirm', action: 'send' });
    assert.deepEqual(s.env.prompts, []);
  });
}

test('cancel while thinking aborts the agent turn and discards its edits', async () => {
  const s = setup([untilAborted]);
  await toConfirm(s);
  s.chat.handle({ t: 'chat.confirm', action: 'send' });
  await s.until(() => s.env.dirty);
  s.chat.handle({ t: 'chat.cancel' });
  assert.equal(s.env.states.at(-1)?.phase, 'idle');
  await s.until(() => s.methods().includes('discard'));
  assert.ok(!s.methods().includes('validate'));
  assert.ok(!s.phases().includes('done'));
  assert.equal(s.env.dirty, false);
});

test('background: no more chat states, a toast on completion, new starts refused meanwhile', async () => {
  let finish = () => {};
  const s = setup([
    (_t, opts, env) =>
      new Promise((resolve) => {
        finish = () => {
          opts.onText?.('late text');
          env.dirty = true;
          resolve({ stopReason: 'end_turn', text: 'Added a weather card.' });
        };
      }),
    answer('ok'),
  ]);
  await toConfirm(s);
  s.chat.handle({ t: 'chat.confirm', action: 'send' });
  await s.until(() => s.env.prompts.length === 1);
  s.chat.handle({ t: 'chat.background' });
  const before = s.env.states.length;
  s.chat.handle({ t: 'chat.start', source: 'glasses' });
  s.chat.startFromSystem('glasses');
  s.chat.handle({ t: 'chat.text', text: 'another' });
  assert.deepEqual(s.env.states.slice(before).map((x) => x.phase), ['error', 'error', 'error']);
  finish();
  await s.until(() => s.methods().includes('toast'));
  assert.deepEqual(s.env.states.slice(before + 3), []);
  assert.deepEqual(s.env.calls.at(-1), { method: 'toast', args: ['Added a weather card.', undefined] });
  assert.ok(s.methods().includes('deploy'));
  assert.ok(!s.methods().includes('speak'));
  s.chat.handle({ t: 'chat.text', text: 'next' });
  await s.until(() => s.phases().includes('done'));
});

test('text path skips STT and confirm and is never spoken', async () => {
  const s = setup([answer('Hi.')]);
  s.chat.handle({ t: 'chat.text', text: '  hello  ' });
  await s.until(() => s.phases().includes('done'));
  assert.deepEqual(s.phases(), ['thinking', 'done']);
  assert.deepEqual(s.env.prompts, ['hello']);
  assert.deepEqual(s.methods(), []);
});

test('long replies and phone voice replies are not spoken; speaking can be turned off', async () => {
  const long = setup([answer('x'.repeat(200))]);
  await toConfirm(long);
  long.chat.handle({ t: 'chat.confirm', action: 'send' });
  await long.until(() => long.phases().includes('done'));
  assert.ok(!long.methods().includes('speak'));

  const off = setup([answer('Short.')], { speakReplies: false });
  await toConfirm(off);
  off.chat.handle({ t: 'chat.confirm', action: 'send' });
  await off.until(() => off.phases().includes('done'));
  assert.ok(!off.methods().includes('speak'));

  const phone = setup([answer('Short.')]);
  phone.chat.handle({ t: 'chat.start', source: 'phone' });
  phone.chat.handle({ t: 'chat.stop' });
  await phone.until(() => phone.phases().includes('confirm'));
  phone.chat.handle({ t: 'chat.confirm', action: 'send' });
  await phone.until(() => phone.phases().includes('done'));
  assert.ok(!phone.methods().includes('speak'));
});

test('streams partial text at most once per 250 ms', async () => {
  const { clock, advance } = manualClock();
  let emit = (_: string) => {};
  let end = () => {};
  const s = setup(
    [
      (_t, opts) =>
        new Promise((resolve) => {
          emit = (c) => opts.onText?.(c);
          end = () => resolve({ stopReason: 'end_turn', text: 'abcd' });
        }),
    ],
    { clock },
  );
  s.chat.handle({ t: 'chat.text', text: 'go' });
  await s.until(() => s.env.prompts.length === 1);
  const partials = () => s.env.states.filter((x) => x.phase === 'thinking' && x.text !== undefined).map((x) => x.text);
  emit('a');
  advance(100);
  emit('b');
  assert.deepEqual(partials(), []);
  advance(150);
  assert.deepEqual(partials(), ['ab']);
  emit('c');
  advance(249);
  assert.deepEqual(partials(), ['ab']);
  advance(1);
  assert.deepEqual(partials(), ['ab', 'abc']);
  advance(300);
  emit('d');
  assert.deepEqual(partials(), ['ab', 'abc', 'abcd']);
  end();
  await s.until(() => s.phases().includes('done'));
});

test('agent.reset forwards to the agent', () => {
  const s = setup([]);
  s.chat.handle({ t: 'agent.reset' });
  assert.deepEqual(s.methods(), ['agent.reset']);
});

test('dispose cancels a running turn and waits for its cleanup', async () => {
  const s = setup([untilAborted]);
  s.chat.handle({ t: 'chat.text', text: 'go' });
  await s.until(() => s.env.dirty);
  await s.chat.dispose();
  assert.deepEqual(s.methods(), ['discard']);
});
