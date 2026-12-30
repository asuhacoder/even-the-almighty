import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AudioSourceCode, MicCodec, SpeakerRoleCode, StreamKind, encodeBinary, type RpcCall } from '@almighty/wire';
import { startHost } from '../src/runtime.ts';
import { SYSTEM_MENU_IDS } from '@almighty/stdlib';
import { blankHash, connectEdge, fakeChat, tempHome, until } from './support.ts';

const HOOK_MAIN = `import type { Os } from '@almighty/host/userland';
export default function main(os: Os): void {
  os.hooks.on('ping', async (body) => {
    await os.tts.speak('hello there');
    os.kv.set('last', body);
    return { pong: body, stored: os.kv.get('last') };
  });
  os.sql.exec('CREATE TABLE IF NOT EXISTS t(x)');
  os.sql.run('INSERT INTO t(x) VALUES (?)', 7);
  void os.display.show({ textObject: [{ containerID: 1, containerName: 'hooked', xPosition: 0, yPosition: 0, width: 576, height: 288, content: 'rows ' + String(os.sql.get('SELECT count(*) AS n FROM t')?.['n']), isEventCapture: 1 }] });
}
`;

const tap = (eventType: number) => ({ t: 'sdk.event' as const, event: { sysEvent: { eventType, eventSource: 1 } } });

test('a fake Edge sees the blank page flow, the starter card and the chat path', async () => {
  const { home, cleanup } = tempHome({ probationSec: 0.3 });
  const chat = fakeChat();
  const host = await startHost({ home, extensions: { chat: () => chat } });
  try {
    const link = readlinkSync(join(home, 'userland', 'node_modules', '@almighty', 'stdlib'));
    assert.ok(existsSync(join(link, 'src', 'index.ts')));
    assert.ok(existsSync(join(home, 'userland', 'AGENTS.md')));
    assert.equal(await host.runtime.isDirty(), false);

    const edge = await connectEdge(host.url, host.token, { pageHash: blankHash() });
    const welcome = await edge.next('welcome');
    assert.equal(welcome.systemMenu, 'auto');
    assert.equal(welcome.safeMode, false);
    assert.equal(welcome.customized, false);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(edge.messages.filter((m) => m.t === 'rpc.call').length, 0, 'the Edge already shows the blank page');

    edge.send(tap(3));
    const call: RpcCall = await edge.next('rpc.call');
    assert.equal(call.calls[0]?.method, 'rebuildPageContainer');
    const page = call.calls[0]!.args![0] as { textObject: { content: string }[]; menuObject: { menuItems: { itemID: number }[] } };
    assert.match(page.textObject[0]!.content, /Almighty is running/);
    assert.deepEqual(page.menuObject.menuItems.map((m) => m.itemID), [SYSTEM_MENU_IDS.talk, SYSTEM_MENU_IDS.undo, SYSTEM_MENU_IDS.exit]);

    edge.send(tap(0));
    await until(() => chat.started.length === 1, 3000, 'startVoiceChat reaching the chat controller');
    assert.deepEqual(chat.started, ['glasses']);

    edge.send({ t: 'chat.stop' });
    edge.send({ t: 'chat.confirm', action: 'send' });
    await until(() => chat.handled.length === 2, 3000, 'chat messages');
    assert.deepEqual(chat.handled.map((m) => m.t), ['chat.stop', 'chat.confirm']);

    const pcm = new Uint8Array([1, 0, 2, 0, 3, 0]);
    edge.sendBinary(encodeBinary({ kind: StreamKind.Mic, seq: 0, codec: MicCodec.Pcm16, source: AudioSourceCode.Glasses, speakerRole: SpeakerRoleCode.Unknown, direction: null, payload: pcm }));
    await until(() => chat.mic.length === 1, 3000, 'mic frame routed to chat');
    assert.deepEqual([...chat.mic[0]!], [...pcm]);

    await host.runtime.simulateInput({ kind: 'menu', itemId: SYSTEM_MENU_IDS.talk });
    assert.equal(chat.started.length, 2);

    edge.send({ t: 'history.list' });
    const history = await edge.next('history.state');
    assert.ok(history.entries.length >= 1);

    const info = host.runtime.runtimeInfo();
    assert.ok(info.events.length >= 2);
    assert.equal(info.edgeConnected, true);
    assert.ok(info.streams.includes('chat'));
    await edge.close();
  } finally {
    await host.close();
    cleanup();
  }
});

test('hooks reach Userland handlers with a response body; tts, kv and sql work in the worker', async () => {
  const { home, cleanup } = tempHome({ probationSec: 0.3 });
  const host = await startHost({ home });
  try {
    const edge = await connectEdge(host.url, host.token, { pageHash: blankHash() });
    await edge.next('welcome');
    writeFileSync(join(host.runtime.userlandDir, 'main.ts'), HOOK_MAIN);
    assert.equal(await host.runtime.isDirty(), true);
    assert.equal((await host.runtime.validate()).ok, true);
    const { sha } = await host.runtime.deploy('Add a ping hook');
    assert.equal((await host.runtime.history(1))[0]?.sha, sha);
    await until(() => host.runtime.currentScreen().page.textObject?.[0]?.content === 'rows 1', 3000, 'sql-backed render');

    const denied = await fetch(`${host.url}/hooks/ping`, { method: 'POST', body: '{}' });
    assert.equal(denied.status, 401);
    const missing = await fetch(`${host.url}/hooks/nope`, { method: 'POST', headers: { authorization: `Bearer ${host.hooksToken}` } });
    assert.equal(missing.status, 404);
    const res = await fetch(`${host.url}/hooks/ping`, {
      method: 'POST',
      body: JSON.stringify({ n: 1 }),
      headers: { authorization: `Bearer ${host.hooksToken}`, 'content-type': 'application/json' },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { pong: { n: 1 }, stored: { n: 1 } });
    const speak = await edge.next('edge.custom');
    assert.deepEqual(speak, { t: 'edge.custom', topic: 'tts.speak', data: { text: 'hello there' } });
    await edge.close();
  } finally {
    await host.close();
    cleanup();
  }
});
