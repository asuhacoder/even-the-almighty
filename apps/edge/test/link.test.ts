import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createManualClock } from '@almighty/stdlib';
import {
  decodeControl,
  deriveSession,
  encodeControl,
  encodeRelayHello,
  generateIdentity,
  generateRoomId,
  pairingCode,
  parseRelayHello,
  type HostToEdge,
  type RelaySession,
} from '@almighty/wire';
import { createLink, normalizeDirectUrl, type LinkState } from '../src/link.ts';
import { createFakeNet, doubleTap, lifecycle, startWorld, type FakeNet, type ServerConn } from './harness.ts';

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function waitFor(cond: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (cond()) return;
    await tick();
  }
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
}

test('backoff starts at 1 s and doubles to the 600 s cap while disconnected', async () => {
  const w = await startWorld({ hostUp: false });
  assert.equal(w.edge.link.state, 'waiting');
  const expected = [1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 512000, 600000, 600000];
  for (const delay of expected) {
    const attempts = w.net.attempts;
    w.clock.advance(delay - 1);
    await w.settle();
    assert.equal(w.net.attempts, attempts, `no attempt before ${delay} ms`);
    w.clock.advance(1);
    await w.settle();
    assert.equal(w.net.attempts, attempts + 1, `attempt after ${delay} ms`);
    assert.equal(w.clock.pending, 1, 'exactly one timer while disconnected');
  }
});

test('foreground_enter, visibilitychange to visible, online and any touch probe at once and reset the backoff', async () => {
  const probes: [string, (w: Awaited<ReturnType<typeof startWorld>>) => Promise<void> | void][] = [
    ['foreground_enter', (w) => w.gesture(lifecycle(4))],
    ['visibilitychange', (w) => w.events.dispatch('visibilitychange')],
    ['online', (w) => w.events.dispatch('online')],
    ['pointerdown', (w) => w.events.dispatch('pointerdown')],
    ['glasses touch', (w) => w.gesture(doubleTap())],
  ];
  for (const [name, probe] of probes) {
    const w = await startWorld({ hostUp: false });
    for (const delay of [1000, 2000, 4000, 8000]) {
      w.clock.advance(delay);
      await w.settle();
    }
    assert.equal(w.edge.link.backoffMs, 32000);
    w.host.up();
    const attempts = w.net.attempts;
    await probe(w);
    await w.settle();
    assert.equal(w.net.attempts, attempts + 1, `${name} connects without waiting`);
    assert.equal(w.edge.link.state, 'online', name);
    assert.equal(w.edge.armedTimers(), 0, `${name}: zero timers once connected`);
    assert.equal(w.clock.pending, 0);
    w.host.down();
    await w.settle();
    assert.equal(w.edge.link.backoffMs, 2000, `${name}: backoff reset, next retry after 1 s`);
  }
});

test('visibilitychange to hidden does not probe', async () => {
  const w = await startWorld({ hostUp: false });
  w.host.up();
  w.events.visible = false;
  const attempts = w.net.attempts;
  w.events.dispatch('visibilitychange');
  await w.settle();
  assert.equal(w.net.attempts, attempts);
});

interface RelayHost {
  readonly states: HostToEdge[];
  readonly received: unknown[];
  send(msg: HostToEdge): Promise<void>;
}

async function relayPair(net: FakeNet, roomId: string): Promise<{ hostPub: Uint8Array; host: RelayHost }> {
  const me = await generateIdentity();
  let session: RelaySession | null = null;
  let edge: ServerConn | null = null;
  const host: RelayHost = {
    states: [],
    received: [],
    async send(msg) {
      if (!session || !edge) throw new Error('no session');
      edge.send(await session.seal(encodeControl(msg)));
    },
  };
  const fromEdge = (data: string | Uint8Array, conn: ServerConn): void => {
    if (typeof data === 'string') {
      const hello = parseRelayHello(data);
      if (!hello.ok || hello.role !== 'edge') return;
      void deriveSession({ myPrivateKey: me.privateKey, myPublic: me.publicKey, peerPublic: hello.pub, role: 'host' }).then((s) => {
        session = s;
        conn.send(encodeRelayHello('host', me.publicKey, hello.nonce));
      });
      return;
    }
    const current = session;
    if (!current) return;
    void current.open(data).then(async (opened) => {
      if (opened.type !== 'text') return;
      const decoded = decodeControl(opened.text);
      if (!decoded.ok) return;
      host.received.push(decoded.msg);
      if (decoded.msg.t === 'hello' && decoded.msg.token === 'relay-token') {
        await host.send({ t: 'welcome', v: 1, sessionId: 'r', keepaliveSec: 90, systemMenu: 'auto', safeMode: false, customized: false, hostVersion: 'test' });
      }
    });
  };
  net.handler = (conn) => {
    assert.equal(conn.url, `ws://relay.example.com/r/${roomId}?role=edge`);
    edge = conn;
    conn.onMessage = (data) => fromEdge(data, conn);
  };
  return { hostPub: me.publicKey, host };
}

test('relay mode: end-to-end encrypted hello and welcome through an in-memory relay with a pinned host key', async () => {
  const net = createFakeNet();
  const roomId = generateRoomId();
  const { hostPub, host } = await relayPair(net, roomId);
  const states: LinkState[] = [];
  const messages: HostToEdge[] = [];
  const clock = createManualClock();
  const link = createLink({
    WebSocket: net.WebSocket,
    clock,
    hello: () => ({ edgeVersion: 'test', pageHash: 'abc' }),
    onMessage: (m) => messages.push(m),
    onBinary: () => undefined,
    onState: (s) => states.push(s),
  });
  link.configure({ mode: 'relay', pairing: pairingCode({ relayUrl: 'ws://relay.example.com/', roomId, hostPub }), token: 'relay-token' });
  await waitFor(() => link.state === 'online', 'relay welcome');
  assert.equal(messages[0]?.t, 'welcome');
  const hellos = host.received.filter((m) => (m as { t: string }).t === 'hello');
  assert.equal(hellos.length, 1, 'the Edge derives from the Host hello it receives and does not reply to Host hellos with a second hello');
  assert.equal(clock.pending, 0, 'zero timers while connected');
  assert.equal(link.send({ t: 'history.list' }), true);
  await waitFor(() => host.received.some((m) => (m as { t: string }).t === 'history.list'), 'sealed control from the Edge');
  assert.deepEqual(states.slice(0, 3), ['connecting', 'handshake', 'online']);
});

test('relay mode: a Host hello with the wrong key is ignored', async () => {
  const net = createFakeNet();
  const roomId = generateRoomId();
  await relayPair(net, roomId);
  const other = await generateIdentity();
  const clock = createManualClock();
  const link = createLink({ WebSocket: net.WebSocket, clock, hello: () => ({ edgeVersion: 'test' }), onMessage: () => undefined, onBinary: () => undefined, onState: () => undefined });
  link.configure({ mode: 'relay', pairing: pairingCode({ relayUrl: 'ws://relay.example.com', roomId, hostPub: other.publicKey }), token: 'relay-token' });
  await waitFor(() => link.state === 'handshake', 'relay handshake');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(link.state, 'handshake');
});

test('relay mode: the Edge derives only from the Host reply to its latest hello', async () => {
  const net = createFakeNet();
  const roomId = generateRoomId();
  const { hostPub, host } = await relayPair(net, roomId);
  const messages: HostToEdge[] = [];
  const link = createLink({ WebSocket: net.WebSocket, clock: createManualClock(), hello: () => ({ edgeVersion: 'test' }), onMessage: (m) => messages.push(m), onBinary: () => undefined, onState: () => undefined });
  link.configure({ mode: 'relay', pairing: pairingCode({ relayUrl: 'ws://relay.example.com', roomId, hostPub }), token: 'relay-token' });
  await waitFor(() => link.state === 'online', 'first welcome');
  const conn = net.conns.at(-1);
  assert.ok(conn);
  conn.send(encodeRelayHello('host', hostPub, 'stale-nonce'));
  conn.send(JSON.stringify({ t: 'relay.peer', role: 'host' }));
  await waitFor(() => messages.filter((m) => m.t === 'welcome').length === 2, 'second welcome after the host rejoined');
  assert.equal(host.received.filter((m) => (m as { t: string }).t === 'hello').length, 2);
});

test('normalizeDirectUrl turns bare host:port and http/https origins into ws/wss /edge URLs', () => {
  assert.equal(normalizeDirectUrl('192.0.2.10:8765'), 'ws://192.0.2.10:8765/edge');
  assert.equal(normalizeDirectUrl('http://192.0.2.10:8765'), 'ws://192.0.2.10:8765/edge');
  assert.equal(normalizeDirectUrl('https://host.example.com'), 'wss://host.example.com/edge');
  assert.equal(normalizeDirectUrl('ws://192.0.2.10:8765/edge'), 'ws://192.0.2.10:8765/edge');
});
