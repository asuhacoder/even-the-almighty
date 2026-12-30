import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AcpError, createAcpClient, createAskService, type AcpClientOptions, type Clock } from '../src/acp-client.ts';
import { initUserlandRepo, openUserlandRepo } from '../src/userland-git.ts';

const FAKE = [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-acp-agent.ts')];

function setup(extra: Partial<AcpClientOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-test-'));
  const logFile = join(dir, 'agent.log');
  const client = createAcpClient({
    command: FAKE,
    cwd: dir,
    permission: 'allow',
    sessionFile: join(dir, 'state', 'acp-session.json'),
    ...extra,
    env: { FAKE_ACP_LOG: logFile, ...extra.env },
  });
  const calls = () =>
    existsSync(logFile)
      ? readFileSync(logFile, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { pid: number; method: string; params: Record<string, unknown> })
      : [];
  return { dir, client, calls };
}

function manualClock() {
  let now = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  const clock: Clock = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(h) {
      timers.delete(h as number);
    },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...timers]) if (t.at <= now && timers.delete(id)) t.fn();
  };
  return { clock, advance, pending: () => timers.size };
}

async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

test('starts the agent lazily and returns the concatenated reply', async () => {
  const { client, calls } = setup();
  try {
    assert.equal(client.running, false);
    await sleep(50);
    assert.deepEqual(calls(), []);
    const chunks: string[] = [];
    const result = await client.prompt('hello', { onText: (c) => chunks.push(c) });
    assert.deepEqual(result, { stopReason: 'end_turn', text: 'you said: hello' });
    assert.deepEqual(chunks, ['you ', 'said: ', 'hello']);
    assert.equal(client.running, true);
    const init = calls().find((c) => c.method === 'initialize');
    assert.deepEqual(init?.params, { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
  } finally {
    await client.close();
  }
});

test('passes mcpServers and cwd to session/new', async () => {
  const mcp = { type: 'http' as const, name: 'almighty', url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'Authorization', value: 'Bearer t' }] };
  const { dir, client, calls } = setup({ mcpServers: [mcp] });
  try {
    await client.prompt('hi');
    assert.deepEqual(calls().find((c) => c.method === 'session/new')?.params, { cwd: dir, mcpServers: [mcp] });
  } finally {
    await client.close();
  }
});

test('persists the session and resumes it with session/load', async () => {
  const first = setup();
  const sessionId = (await first.client.prompt('session')).text;
  await first.client.close();
  assert.match(sessionId, /^sess-/);
  assert.equal(JSON.parse(readFileSync(join(first.dir, 'state', 'acp-session.json'), 'utf8')).sessionId, sessionId);

  const second = createAcpClient({ command: FAKE, cwd: first.dir, permission: 'allow', sessionFile: join(first.dir, 'state', 'acp-session.json'), env: { FAKE_ACP_LOG: join(first.dir, 'agent.log') } });
  try {
    const resumed = await second.prompt('session');
    assert.equal(resumed.text, sessionId, 'replayed history is not part of the reply');
    const loads = first.calls().filter((c) => c.method === 'session/load');
    assert.equal(loads.length, 1);
    assert.equal(loads[0]?.params['sessionId'], sessionId);
  } finally {
    await second.close();
  }
});

test('creates a new session when the agent cannot load sessions, and after reset', async () => {
  const { dir, client, calls } = setup({ env: { FAKE_ACP_LOAD: '0' } });
  try {
    const a = (await client.prompt('session')).text;
    await client.close();
    const b = (await client.prompt('session')).text;
    assert.notEqual(a, b);
    assert.equal(calls().filter((c) => c.method === 'session/load').length, 0);
    client.reset();
    assert.equal(existsSync(join(dir, 'state', 'acp-session.json')), false);
    const c = (await client.prompt('session')).text;
    assert.notEqual(c, b);
  } finally {
    await client.close();
  }
});

test('allow policy grants permission requests', async () => {
  const { dir, client } = setup({ permission: 'allow' });
  try {
    assert.equal((await client.prompt('write a.txt: hello')).text, 'wrote a.txt');
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'hello');
  } finally {
    await client.close();
  }
});

test('deny policy rejects permission requests', async () => {
  const { dir, client } = setup({ permission: 'deny' });
  try {
    assert.equal((await client.prompt('write a.txt: hello')).text, 'permission denied');
    assert.equal(existsSync(join(dir, 'a.txt')), false);
  } finally {
    await client.close();
  }
});

test('answers unknown agent requests with -32601', async () => {
  const { client } = setup();
  try {
    assert.equal((await client.prompt('probe')).text, '-32601');
  } finally {
    await client.close();
  }
});

test('an aborted signal cancels the turn', async () => {
  const { client, calls } = setup();
  try {
    const ac = new AbortController();
    const turn = client.prompt('slow', { signal: ac.signal });
    await until(() => calls().some((c) => c.method === 'session/prompt'));
    ac.abort();
    assert.deepEqual(await turn, { stopReason: 'cancelled', text: 'working' });
    assert.equal(calls().filter((c) => c.method === 'session/cancel').length, 1);
    assert.equal(client.running, true);
    assert.equal((await client.prompt('again')).text, 'you said: again');
  } finally {
    await client.close();
  }
});

test('cancel() cancels the running turn', async () => {
  const { client, calls } = setup();
  try {
    const turn = client.prompt('slow');
    await until(() => calls().some((c) => c.method === 'session/prompt'));
    client.cancel();
    assert.equal((await turn).stopReason, 'cancelled');
  } finally {
    await client.close();
  }
});

test('an agent that ignores cancel is killed after the grace period', async () => {
  const { client, calls } = setup({ cancelGraceMs: 100 });
  try {
    const turn = client.prompt('hang');
    await until(() => calls().some((c) => c.method === 'session/prompt'));
    client.cancel();
    assert.equal((await turn).stopReason, 'cancelled');
    await until(() => !client.running);
  } finally {
    await client.close();
  }
});

test('a hung turn times out and the agent is killed', async () => {
  const { client } = setup({ turnTimeoutSec: 0.3 });
  try {
    await assert.rejects(client.prompt('hang'), (err: unknown) => err instanceof AcpError && err.kind === 'timeout');
    await until(() => !client.running);
    assert.equal((await client.prompt('after')).text, 'you said: after');
  } finally {
    await client.close();
  }
});

test('a crashed agent is restarted on the next prompt', async () => {
  const { client } = setup();
  try {
    const pid1 = (await client.prompt('pid')).text;
    await assert.rejects(client.prompt('crash'), (err: unknown) => err instanceof AcpError && err.kind === 'exited');
    assert.equal(client.running, false);
    const pid2 = (await client.prompt('pid')).text;
    assert.notEqual(pid1, pid2);
  } finally {
    await client.close();
  }
});

test('a missing agent binary fails the prompt', async () => {
  const client = createAcpClient({ command: ['almighty-no-such-agent-binary'], cwd: tmpdir(), permission: 'allow' });
  await assert.rejects(client.prompt('hi'), (err: unknown) => err instanceof AcpError && err.kind === 'exited');
  assert.equal(client.running, false);
});

test('stops the agent after the idle timeout and only while idle', async () => {
  const { clock, advance, pending } = manualClock();
  const { client, calls } = setup({ idleShutdownSec: 5, clock });
  try {
    assert.equal(pending(), 0);
    const slow = client.prompt('slow');
    await until(() => calls().some((c) => c.method === 'session/prompt'));
    advance(10_000);
    assert.equal(client.running, true, 'no idle shutdown during a turn');
    client.cancel();
    await slow;
    assert.equal(pending(), 1);
    advance(4_999);
    assert.equal(client.running, true);
    advance(1);
    await until(() => !client.running);
    assert.equal(pending(), 0);
    assert.equal((await client.prompt('back')).text, 'you said: back');
  } finally {
    await client.close();
  }
});

test('ask service runs without tools, denies permissions and discards its file changes', async () => {
  const userland = mkdtempSync(join(tmpdir(), 'ask-userland-'));
  await initUserlandRepo(userland, [{ path: 'main.ts', content: 'export default 1;\n' }]);
  writeFileSync(join(userland, 'wip.ts'), 'mine\n');
  const log = join(userland, '..', `ask-${process.pid}.log`);
  const ask = createAskService({ command: FAKE, cwd: userland, userlandDir: userland, env: { FAKE_ACP_LOG: log } });
  try {
    assert.equal(await ask.ask('write main.ts: broken'), 'permission denied');
    assert.equal(await ask.ask('force-write main.ts: changed'), 'wrote main.ts');
    assert.equal(await ask.ask('force-write extra.ts: new'), 'wrote extra.ts');
    assert.equal(readFileSync(join(userland, 'main.ts'), 'utf8'), 'export default 1;\n');
    assert.equal(existsSync(join(userland, 'extra.ts')), false);
    assert.equal(readFileSync(join(userland, 'wip.ts'), 'utf8'), 'mine\n', 'changes from before the ask are kept');
    assert.equal(await openUserlandRepo(userland).git('status', '--porcelain'), '?? wip.ts');
    const news = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.method === 'session/new');
    assert.equal(news.length, 3, 'each ask gets a fresh session');
    for (const n of news) assert.deepEqual(n.params.mcpServers, []);
  } finally {
    await ask.dispose();
  }
});
