import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveSession,
  encodeRelayHello,
  fromBase64Url,
  generateIdentity,
  generateRoomId,
  pairingCode,
  parsePairingCode,
  parseRelayHello,
  toBase64Url,
  type RelaySession,
} from '../src/index.ts';

async function pair(): Promise<{ host: RelaySession; edge: RelaySession }> {
  const h = await generateIdentity();
  const e = await generateIdentity();
  assert.equal(h.publicKey.byteLength, 32);
  const host = await deriveSession({ myPrivateKey: h.privateKey, myPublic: h.publicKey, peerPublic: e.publicKey, role: 'host' });
  const edge = await deriveSession({ myPrivateKey: e.privateKey, myPublic: e.publicKey, peerPublic: h.publicKey, role: 'edge' });
  return { host, edge };
}

test('text and binary roundtrip in both directions', async () => {
  const { host, edge } = await pair();
  assert.deepEqual(await edge.open(await host.seal('hello edge')), { type: 'text', text: 'hello edge' });
  assert.deepEqual(await host.open(await edge.seal(new Uint8Array([1, 2, 3]))), { type: 'binary', bytes: new Uint8Array([1, 2, 3]) });
  assert.deepEqual(await host.open(await edge.seal('')), { type: 'text', text: '' });
  const envelope = await host.seal(new Uint8Array(0));
  assert.equal(envelope[0], 0xe0);
  assert.equal(envelope[1], 1);
  assert.deepEqual(await edge.open(envelope), { type: 'binary', bytes: new Uint8Array(0) });
});

test('concurrent seals stay in counter order', async () => {
  const { host, edge } = await pair();
  const envelopes = await Promise.all(Array.from({ length: 20 }, (_, i) => host.seal(`m${i}`)));
  for (let i = 0; i < envelopes.length; i++) assert.deepEqual(await edge.open(envelopes[i]!), { type: 'text', text: `m${i}` });
});

test('tampered ciphertext, header and type are rejected', async () => {
  const { host, edge } = await pair();
  const envelope = await host.seal('secret');
  for (const index of [envelope.byteLength - 1, 12, 1, 9]) {
    const bad = envelope.slice();
    bad[index]! ^= 1;
    await assert.rejects(edge.open(bad), `byte ${index}`);
  }
  assert.deepEqual(await edge.open(envelope), { type: 'text', text: 'secret' });
});

test('replay and stale counters are rejected', async () => {
  const { host, edge } = await pair();
  const first = await host.seal('one');
  const second = await host.seal('two');
  await edge.open(second);
  await assert.rejects(edge.open(second), /replay/);
  await assert.rejects(edge.open(first), /replay/);
  const third = await host.seal('three');
  const results = await Promise.allSettled([edge.open(third), edge.open(third)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
});

test('wrong direction and wrong key are rejected', async () => {
  const { host, edge } = await pair();
  await assert.rejects(host.open(await host.seal('loop')));
  const other = await pair();
  await assert.rejects(other.edge.open(await host.seal('x')));
  await assert.rejects(edge.open(await other.host.seal('x')));
});

test('relay hello pins the host key', async () => {
  const h = await generateIdentity();
  const imposter = await generateIdentity();
  const parsed = parseRelayHello(encodeRelayHello('host', h.publicKey), h.publicKey);
  const withNonce = parseRelayHello(encodeRelayHello('edge', h.publicKey, 'n-123'));
  assert.ok(withNonce.ok && withNonce.nonce === 'n-123');
  assert.deepEqual(parsed, { ok: true, role: 'host', pub: h.publicKey });
  assert.equal(parseRelayHello(encodeRelayHello('host', imposter.publicKey), h.publicKey).ok, false);
  assert.equal(parseRelayHello('{"t":"relay.hello","role":"host","pub":"AAAA"}').ok, false);
  assert.equal(parseRelayHello('{"t":"relay.hello","role":"admin","pub":""}').ok, false);
  assert.equal(parseRelayHello('nope').ok, false);
});

test('pairing code carries relay url, room id and host key', async () => {
  const h = await generateIdentity();
  const roomId = generateRoomId();
  assert.match(roomId, /^[A-Za-z0-9_-]{22}$/);
  const code = pairingCode({ relayUrl: 'wss://relay.example.com/base', roomId, hostPub: h.publicKey });
  assert.deepEqual(parsePairingCode(code), { ok: true, pairing: { relayUrl: 'wss://relay.example.com/base', roomId, hostPub: h.publicKey } });
  assert.equal(parsePairingCode(code.replace(roomId, 'short')).ok, false);
  assert.equal(parsePairingCode(code.replace('wss%3A', 'https%3A')).ok, false);
  assert.equal(parsePairingCode('https://example.com').ok, false);
});

test('base64url roundtrips arbitrary bytes', () => {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);
  const text = toBase64Url(all);
  assert.match(text, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(fromBase64Url(text), all);
  assert.throws(() => fromBase64Url('a+b'));
});
