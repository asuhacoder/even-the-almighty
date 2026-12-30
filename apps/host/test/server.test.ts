import { test } from 'node:test';
import assert from 'node:assert/strict';
import { systemClock } from '@almighty/stdlib';
import type { Hello } from '@almighty/wire';
import { DENIED_CODE, REPLACED_CODE, createEdgeSessions } from '../src/edge-session.ts';
import { startServer, type ServerOptions } from '../src/server.ts';
import { connectEdge, until } from './support.ts';

const TOKEN = 'edge-token';
const HOOKS = 'hooks-token';

async function boot(overrides: Partial<ServerOptions> = {}) {
  const hellos: Hello[] = [];
  const hooks: { topic: string; body: unknown }[] = [];
  const sessions = createEdgeSessions({
    token: TOKEN,
    clock: systemClock,
    welcome: () => ({ keepaliveSec: 0, systemMenu: 'auto', safeMode: false, customized: false, hostVersion: 'test' }),
    onConnect: (hello) => hellos.push(hello),
    onMessage: () => {},
    onBinary: () => {},
    onDisconnect: () => {},
    log: () => {},
  });
  const server = await startServer({
    bind: '127.0.0.1',
    port: 0,
    keepaliveSec: 0,
    hooksToken: HOOKS,
    onEdge: (link) => sessions.accept(link),
    mcp: () => null,
    health: () => ({ edge: sessions.connected }),
    async hook(topic, body) {
      hooks.push({ topic, body });
      return { status: 200, body: { echoed: body } };
    },
    ...overrides,
  });
  return { server, sessions, hellos, hooks };
}

test('GET /healthz answers ok', async () => {
  const { server } = await boot();
  try {
    const res = await fetch(`${server.url}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, edge: false });
  } finally {
    await server.close();
  }
});

test('hello with the right token gets welcome, a bad token gets denied and a close', async () => {
  const { server, sessions, hellos } = await boot();
  try {
    const good = await connectEdge(server.url, TOKEN);
    const welcome = await good.next('welcome');
    assert.equal(welcome.v, 1);
    assert.equal(hellos.length, 1);
    assert.equal(sessions.connected, true);
    const bad = await connectEdge(server.url, 'wrong');
    assert.equal((await bad.next('denied')).reason, 'bad token');
    await until(() => bad.closed, 2000, 'denied socket close');
    assert.equal(bad.closeCode, DENIED_CODE);
    assert.equal(good.closed, false);
    await good.close();
  } finally {
    await server.close();
  }
});

test('the latest connection wins', async () => {
  const { server, sessions } = await boot();
  try {
    const first = await connectEdge(server.url, TOKEN);
    await first.next('welcome');
    const second = await connectEdge(server.url, TOKEN);
    await second.next('welcome');
    await until(() => first.closed, 2000, 'first socket replaced');
    assert.equal(first.closeCode, REPLACED_CODE);
    assert.equal(sessions.connected, true);
    await second.close();
    await until(() => !sessions.connected, 2000, 'disconnect');
  } finally {
    await server.close();
  }
});

test('hooks need the bearer hooks-token', async () => {
  const { server, hooks } = await boot();
  try {
    const none = await fetch(`${server.url}/hooks/door`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    assert.equal(none.status, 401);
    const wrong = await fetch(`${server.url}/hooks/door`, { method: 'POST', body: '{}', headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(wrong.status, 401);
    assert.equal(hooks.length, 0);
    const ok = await fetch(`${server.url}/hooks/door`, {
      method: 'POST',
      body: JSON.stringify({ open: true }),
      headers: { authorization: `Bearer ${HOOKS}`, 'content-type': 'application/json' },
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { echoed: { open: true } });
    assert.deepEqual(hooks, [{ topic: 'door', body: { open: true } }]);
  } finally {
    await server.close();
  }
});

test('/mcp is 404 without a handler and delegated with one', async () => {
  const plain = await boot();
  const withMcp = await boot({
    mcp: () => (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0"}');
    },
  });
  try {
    assert.equal((await fetch(`${plain.server.url}/mcp`, { method: 'POST' })).status, 404);
    const res = await fetch(`${withMcp.server.url}/mcp`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { jsonrpc: '2.0' });
  } finally {
    await plain.server.close();
    await withMcp.server.close();
  }
});

test('keepalive runs one interval only while sockets exist, and none with keepaliveSec 0', async () => {
  const live = await boot({ keepaliveSec: 1 });
  const off = await boot({ keepaliveSec: 0 });
  try {
    assert.equal(live.server.keepaliveTimers, 0);
    const a = await connectEdge(live.server.url, TOKEN);
    const b = await connectEdge(live.server.url, 'wrong');
    await a.next('welcome');
    assert.equal(live.server.keepaliveTimers, 1);
    await until(() => b.closed, 2000, 'denied close');
    await new Promise((r) => setTimeout(r, 2300));
    assert.equal(a.closed, false, 'a socket that answers pongs survives the sweeps');
    await a.close();
    await until(() => live.server.sockets === 0, 2000, 'sockets drained');
    assert.equal(live.server.keepaliveTimers, 0);

    const c = await connectEdge(off.server.url, TOKEN);
    await c.next('welcome');
    assert.equal(off.server.keepaliveTimers, 0);
    await c.close();
  } finally {
    await live.server.close();
    await off.server.close();
  }
});
