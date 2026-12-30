import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, deriveSession, encodeControl, encodeRelayHello, generateIdentity, parsePairingCode, parseRelayHello, type RelaySession } from '@almighty/wire';
import { createRelay } from '../../relay/src/main.ts';
import { startHost } from '../src/runtime.ts';
import { tempHome, until } from './support.ts';

interface EdgeThroughRelay {
  readonly texts: string[];
  send(text: string): Promise<void>;
  close(): void;
}

async function edgeViaRelay(code: string): Promise<EdgeThroughRelay> {
  const parsed = parsePairingCode(code);
  if (!parsed.ok) throw new Error(parsed.error);
  const { relayUrl, roomId, hostPub } = parsed.pairing;
  const me = await generateIdentity();
  const ws = new WebSocket(`${relayUrl}/r/${roomId}?role=edge`);
  const texts: string[] = [];
  let session: RelaySession | null = null;
  ws.on('message', (data, isBinary) => {
    const bytes = new Uint8Array(data as Buffer);
    if (!isBinary) {
      const hello = parseRelayHello(Buffer.from(bytes).toString('utf8'), hostPub);
      if (hello.ok && !session) void deriveSession({ myPrivateKey: me.privateKey, myPublic: me.publicKey, peerPublic: hello.pub, role: 'edge' }).then((s) => (session = s));
      return;
    }
    void session?.open(bytes).then((o) => o.type === 'text' && texts.push(o.text));
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.send(encodeRelayHello('edge', me.publicKey));
  await until(() => session, 5000, 'relay session');
  return {
    texts,
    async send(text) {
      ws.send(await session!.seal(text), { binary: true });
    },
    close: () => ws.close(),
  };
}

test('relay host mode speaks the Edge protocol end to end encrypted', async () => {
  const forwarded: Uint8Array[] = [];
  const relay = await createRelay({ port: 0, keepaliveSec: 0, onForward: (b) => forwarded.push(b) });
  const { home, cleanup } = tempHome({ relay: { url: relay.url } });
  const host = await startHost({ home });
  try {
    const code = host.pairingCode();
    assert.ok(code?.startsWith('almighty://pair?'));
    assert.equal(statSync(join(home, 'pairing')).mode & 0o777, 0o600);
    await until(() => relay.stats().sockets === 1, 5000, 'host on relay');

    const edge = await edgeViaRelay(code!);
    await edge.send(encodeControl({ t: 'hello', v: PROTOCOL_VERSION, token: host.token, edgeVersion: 'test' }));
    const welcome = await until(() => edge.texts.find((t) => t.includes('"welcome"')), 5000, 'welcome over relay');
    assert.equal(JSON.parse(welcome).t, 'welcome');
    assert.equal(host.runtime.runtimeInfo().edgeConnected, true);
    assert.ok(forwarded.every((b) => !Buffer.from(b).toString('utf8').includes(host.token)), 'the relay never sees the token');

    host.runtime.toast('over the relay', 500);
    const toast = await until(() => edge.texts.find((t) => t.includes('"toast"')), 5000, 'toast');
    assert.deepEqual(JSON.parse(toast), { t: 'toast', text: 'over the relay', ms: 500 });

    const rotated = await host.rotatePairing();
    assert.notEqual(rotated, code);
    assert.equal(host.pairingCode(), rotated);
    edge.close();
  } finally {
    await host.close();
    await relay.close();
    cleanup();
  }
});
