import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket, type RawData } from 'ws';
import {
  PROTOCOL_VERSION,
  StreamKind,
  TtsFormat,
  decodeBinary,
  decodeControl,
  deriveSession,
  encodeBinary,
  encodeControl,
  encodeRelayHello,
  generateIdentity,
  generateRoomId,
  pairingCode,
  parsePairingCode,
  parseRelayHello,
  type RelaySession,
} from '@almighty/wire';
import { createRelay, REPLACED_CLOSE_CODE } from '../src/main.ts';

interface Inbox {
  next(): Promise<{ bytes: Uint8Array; isBinary: boolean }>;
}

function inbox(ws: WebSocket): Inbox {
  const queued: { bytes: Uint8Array; isBinary: boolean }[] = [];
  const waiting: ((m: { bytes: Uint8Array; isBinary: boolean }) => void)[] = [];
  ws.on('message', (data: RawData, isBinary) => {
    const msg = { bytes: new Uint8Array(data as Buffer), isBinary };
    const waiter = waiting.shift();
    if (waiter) waiter(msg);
    else queued.push(msg);
  });
  return { next: () => new Promise((resolve) => (queued.length > 0 ? resolve(queued.shift()!) : waiting.push(resolve))) };
}

async function connect(url: string, options?: { autoPong?: boolean }): Promise<WebSocket> {
  const ws = new WebSocket(url, options);
  await once(ws, 'open');
  return ws;
}

const contains = (haystack: Uint8Array, needle: Uint8Array): boolean => Buffer.from(haystack).includes(Buffer.from(needle));

test('encrypted control and binary frames cross the relay without plaintext exposure', async () => {
  const forwarded: Uint8Array[] = [];
  const relay = await createRelay({ port: 0, onForward: (bytes) => forwarded.push(new Uint8Array(bytes)) });
  try {
    const hostId = await generateIdentity();
    const code = pairingCode({ relayUrl: relay.url, roomId: generateRoomId(), hostPub: hostId.publicKey });

    const parsed = parsePairingCode(code);
    assert.ok(parsed.ok);
    const { relayUrl, roomId, hostPub } = parsed.pairing;
    const edgeId = await generateIdentity();

    const hostWs = await connect(`${relay.url}/r/${roomId}?role=host`);
    const edgeWs = await connect(`${relayUrl}/r/${roomId}?role=edge`);
    const hostIn = inbox(hostWs);
    const edgeIn = inbox(edgeWs);

    edgeWs.send(encodeRelayHello('edge', edgeId.publicKey));
    const edgeHello = parseRelayHello(new TextDecoder().decode((await hostIn.next()).bytes));
    assert.ok(edgeHello.ok && edgeHello.role === 'edge');
    hostWs.send(encodeRelayHello('host', hostId.publicKey));
    const hostHello = parseRelayHello(new TextDecoder().decode((await edgeIn.next()).bytes), hostPub);
    assert.ok(hostHello.ok && hostHello.role === 'host');

    const hostSession: RelaySession = await deriveSession({ myPrivateKey: hostId.privateKey, myPublic: hostId.publicKey, peerPublic: edgeHello.pub, role: 'host' });
    const edgeSession: RelaySession = await deriveSession({ myPrivateKey: edgeId.privateKey, myPublic: edgeId.publicKey, peerPublic: hostHello.pub, role: 'edge' });

    const secretToken = 'plaintext-token-7f3a9c';
    edgeWs.send(await edgeSession.seal(encodeControl({ t: 'hello', v: PROTOCOL_VERSION, token: secretToken, edgeVersion: '2.0.0' })));
    const atHost = await hostSession.open((await hostIn.next()).bytes);
    assert.equal(atHost.type, 'text');
    assert.deepEqual(decodeControl(atHost.type === 'text' ? atHost.text : ''), { ok: true, msg: { t: 'hello', v: PROTOCOL_VERSION, token: secretToken, edgeVersion: '2.0.0' } });

    const secretToast = 'plaintext-toast-41be02';
    hostWs.send(await hostSession.seal(encodeControl({ t: 'toast', text: secretToast, ms: 1000 })));
    const atEdgeText = await edgeSession.open((await edgeIn.next()).bytes);
    assert.deepEqual(atEdgeText.type === 'text' && decodeControl(atEdgeText.text), { ok: true, msg: { t: 'toast', text: secretToast, ms: 1000 } });

    const ttsPayload = new TextEncoder().encode('plaintext-audio-9d21c4');
    const tts = { kind: StreamKind.Tts, streamId: 1, seq: 0, format: TtsFormat.Mp3, sampleRate: 24000, final: true, payload: ttsPayload } as const;
    hostWs.send(await hostSession.seal(encodeBinary(tts)));
    const atEdge = await edgeSession.open((await edgeIn.next()).bytes);
    assert.equal(atEdge.type, 'binary');
    assert.deepEqual(decodeBinary(atEdge.type === 'binary' ? atEdge.bytes : new Uint8Array()), { ok: true, frame: tts });

    const micPayload = new TextEncoder().encode('plaintext-mic-55e0aa');
    edgeWs.send(await edgeSession.seal(encodeBinary({ kind: StreamKind.Mic, seq: 1, codec: 0, source: 0, speakerRole: 0, direction: null, payload: micPayload })));
    const atHostMic = await hostSession.open((await hostIn.next()).bytes);
    assert.ok(atHostMic.type === 'binary' && contains(atHostMic.bytes, micPayload));

    assert.equal(forwarded.length, 6);
    for (const secret of [secretToken, secretToast, 'plaintext-audio-9d21c4', 'plaintext-mic-55e0aa']) {
      const needle = new TextEncoder().encode(secret);
      assert.equal(forwarded.some((bytes) => contains(bytes, needle)), false, secret);
    }
    assert.equal(relay.stats().forwarded, 6);

    hostWs.close();
    edgeWs.close();
    await Promise.all([once(hostWs, 'close'), once(edgeWs, 'close')]);
  } finally {
    await relay.close();
  }
});

test('frames sent while the peer is absent are dropped and counted', async () => {
  const relay = await createRelay({ port: 0, keepaliveSec: 0 });
  try {
    const ws = await connect(`${relay.url}/r/${generateRoomId()}?role=host`);
    ws.send('nobody home');
    await sleep(50);
    assert.equal(relay.stats().dropped, 1);
    assert.equal(relay.stats().forwarded, 0);
    ws.close();
    await once(ws, 'close');
  } finally {
    await relay.close();
  }
});

test('invalid room ids and roles are refused at the handshake', async () => {
  const relay = await createRelay({ port: 0, keepaliveSec: 0 });
  try {
    for (const path of ['/r/short?role=host', `/r/${generateRoomId()}?role=admin`, `/x/${generateRoomId()}?role=host`]) {
      const ws = new WebSocket(`${relay.url}${path}`);
      ws.on('error', () => undefined);
      const [, response] = (await once(ws, 'unexpected-response')) as [unknown, { statusCode: number }];
      assert.equal(response.statusCode, 401, path);
      ws.terminate();
    }
  } finally {
    await relay.close();
  }
});

test('a new connection for an occupied role replaces the old one with 4001', async () => {
  const relay = await createRelay({ port: 0, keepaliveSec: 0 });
  try {
    const room = generateRoomId();
    const oldHost = await connect(`${relay.url}/r/${room}?role=host`);
    const closed = once(oldHost, 'close');
    const newHost = await connect(`${relay.url}/r/${room}?role=host`);
    const [code] = (await closed) as [number];
    assert.equal(code, REPLACED_CLOSE_CODE);

    const edge = await connect(`${relay.url}/r/${room}?role=edge`);
    const hostIn = inbox(newHost);
    edge.send('to the new host');
    assert.equal(new TextDecoder().decode((await hostIn.next()).bytes), 'to the new host');
    assert.equal(relay.stats().rooms, 1);
    newHost.close();
    edge.close();
    await Promise.all([once(newHost, 'close'), once(edge, 'close')]);
  } finally {
    await relay.close();
  }
});

test('keepalive terminates sockets that miss a pong and keeps responsive ones', async () => {
  const relay = await createRelay({ port: 0, keepaliveSec: 0.05 });
  try {
    assert.equal(relay.stats().timers, 0);
    const room = generateRoomId();
    const silent = await connect(`${relay.url}/r/${room}?role=host`, { autoPong: false });
    const healthy = await connect(`${relay.url}/r/${room}?role=edge`);
    assert.equal(relay.stats().timers, 1);
    const [code] = (await once(silent, 'close')) as [number];
    assert.equal(code, 1006);
    await sleep(200);
    assert.equal(healthy.readyState, WebSocket.OPEN);
    healthy.close();
    await once(healthy, 'close');
    await sleep(20);
    assert.deepEqual({ sockets: relay.stats().sockets, timers: relay.stats().timers }, { sockets: 0, timers: 0 });
  } finally {
    await relay.close();
  }
});

test('keepaliveSec 0 creates no interval', async () => {
  const relay = await createRelay({ port: 0, keepaliveSec: 0 });
  try {
    const ws = await connect(`${relay.url}/r/${generateRoomId()}?role=edge`, { autoPong: false });
    assert.equal(relay.stats().timers, 0);
    await sleep(100);
    assert.equal(ws.readyState, WebSocket.OPEN);
    assert.equal(relay.stats().timers, 0);
    ws.close();
    await once(ws, 'close');
  } finally {
    await relay.close();
  }
});

test('a peer that joins later is announced so a waiting edge can redo its handshake', async () => {
  const relay = await createRelay({ port: 0, keepaliveSec: 0 });
  try {
    const room = 'joinorder_room_0123456789';
    const edge = await connect(`${relay.url}/r/${room}?role=edge`);
    const edgeBox = inbox(edge);
    const host = await connect(`${relay.url}/r/${room}?role=host`);
    const notice = await edgeBox.next();
    assert.equal(notice.isBinary, false);
    assert.deepEqual(JSON.parse(Buffer.from(notice.bytes).toString('utf8')), { t: 'relay.peer', role: 'host' });
    assert.equal(relay.stats().forwarded, 0);
    edge.close();
    host.close();
  } finally {
    await relay.close();
  }
});
