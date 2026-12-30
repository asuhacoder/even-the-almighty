import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROTOCOL_VERSION, decodeControl, encodeControl, isEdgeToHost, isHostToEdge, type ControlMessage, type EdgeToHost, type HostToEdge } from '../src/index.ts';

const edgeMessages: EdgeToHost[] = [
  { t: 'hello', v: PROTOCOL_VERSION, token: 'tok', edgeVersion: '2.0.0', launchSource: 'glassesMenu', deviceStatus: { sn: 'SN0', connectType: 'connected' as never }, bundleHash: 'abc' },
  { t: 'hello', v: PROTOCOL_VERSION, token: 'tok', edgeVersion: '2.0.0' },
  { t: 'sdk.event', event: { listEvent: { eventType: 0, currentSelectItemIndex: 2 } } },
  { t: 'sdk.status', status: { sn: 'SN0', connectType: 'connected' as never, batteryLevel: 80 } },
  { t: 'sdk.location', location: { latitude: 1.5, longitude: 2.5 } },
  { t: 'sdk.launch', source: 'appMenu' },
  { t: 'rpc.result', id: 7, ok: true, value: { a: [1, 2] } },
  { t: 'rpc.result', id: 8, ok: false, error: 'boom' },
  { t: 'chat.start', source: 'phone' },
  { t: 'chat.stop' },
  { t: 'chat.cancel' },
  { t: 'chat.confirm', action: 'rerecord' },
  { t: 'chat.text', text: 'hi' },
  { t: 'chat.background' },
  { t: 'history.list' },
  { t: 'history.restore', ref: 'abc123' },
  { t: 'agent.reset' },
  { t: 'input.menu', itemId: 'settings' },
  { t: 'system.exit', mode: 1 },
  { t: 'edge.custom', topic: 'x', data: null },
  { t: 'edge.health', bundleHash: 'abc', ok: false, error: 'crash' },
];

const hostMessages: HostToEdge[] = [
  { t: 'welcome', v: PROTOCOL_VERSION, sessionId: 's1', keepaliveSec: 30, systemMenu: 'auto', safeMode: false, customized: true, hostVersion: '2.0.0' },
  { t: 'denied', reason: 'bad token' },
  { t: 'rpc.call', id: 3, calls: [{ method: 'textContainerUpgrade', args: [{ containerID: 1, content: 'x' }] }, { method: 'audioControl' }], expectReply: true },
  { t: 'chat.state', phase: 'thinking', text: 'a', transcript: 'b', background: true, jobId: 'j1' },
  { t: 'chat.state', phase: 'idle' },
  { t: 'history.state', entries: [{ sha: 'abc', subject: 'init', at: '2026-01-01T00:00:00Z', current: true }] },
  { t: 'system.status', safeMode: true, customized: false, probation: true, lastGood: 'abc', agent: 'codex' },
  { t: 'offline.sync', hash: 'h', screen: { lines: ['a'] }, alarms: [{ id: 'a1', at: 1700000000000, text: 'wake' }] },
  { t: 'tts.control', action: 'start', streamId: 1, format: 0, sampleRate: 16000 },
  { t: 'edge.bundle', hash: 'h', code: 'export {}' },
  { t: 'edge.custom', topic: 'y', data: { deep: [1] } },
  { t: 'toast', text: 'saved', ms: 1500 },
];

test('every control message kind roundtrips', () => {
  for (const msg of [...edgeMessages, ...hostMessages]) {
    const decoded = decodeControl(encodeControl(msg));
    assert.deepEqual(decoded, { ok: true, msg }, msg.t);
  }
});

test('direction guards classify every kind', () => {
  for (const msg of edgeMessages) assert.equal(isEdgeToHost(msg), true, msg.t);
  for (const msg of hostMessages) assert.equal(isHostToEdge(msg), true, msg.t);
  assert.equal(isHostToEdge(edgeMessages[0]!), false);
  assert.equal(isEdgeToHost(hostMessages[0]!), false);
  const custom: ControlMessage = { t: 'edge.custom', topic: 't', data: 1 };
  assert.equal(isEdgeToHost(custom) && isHostToEdge(custom), true);
});

test('unknown extra fields are kept', () => {
  const decoded = decodeControl(JSON.stringify({ t: 'toast', text: 'x', ms: 1, future: { a: 1 } }));
  assert.deepEqual(decoded, { ok: true, msg: { t: 'toast', text: 'x', ms: 1, future: { a: 1 } } });
});

test('malformed input is rejected', () => {
  const bad = [
    'not json',
    '[]',
    'null',
    '{}',
    '{"t":"nope"}',
    '{"t":"toString"}',
    '{"t":"hello","v":1,"token":"x"}',
    '{"t":"hello","v":"1","token":"x","edgeVersion":"1"}',
    '{"t":"hello","v":1,"token":"x","edgeVersion":"1","launchSource":"elsewhere"}',
    '{"t":"chat.start","source":"watch"}',
    '{"t":"rpc.result","id":1}',
    '{"t":"rpc.call","id":1,"calls":{},"expectReply":true}',
    '{"t":"rpc.call","id":1,"calls":[{"args":[]}],"expectReply":true}',
    '{"t":"history.state","entries":[{"sha":"a","subject":"s","at":"t","current":"yes"}]}',
    '{"t":"offline.sync","hash":"h","alarms":[null]}',
    '{"t":"edge.custom","topic":"x"}',
    '{"t":"toast","text":"x","ms":"1"}',
    '{"t":"toast","text":"x","ms":1e999}',
    '{"t":"sdk.event","event":[]}',
  ];
  for (const text of bad) {
    const decoded = decodeControl(text);
    assert.equal(decoded.ok, false, text);
    assert.equal(typeof (decoded as { error: string }).error, 'string');
  }
});
