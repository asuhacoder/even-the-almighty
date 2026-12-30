import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESCUE_TEXT } from '../src/safe-mode.ts';
import { startHost, type StartedHost } from '../src/runtime.ts';
import { SYSTEM_MENU_IDS } from '@almighty/stdlib';
import { STARTER_MAIN } from '../src/userland-template.ts';
import { blankHash, connectEdge, fakeChat, seedUserland, tempHome, textPage, until, type FakeChat, type FakeEdge } from './support.ts';

const SYNTAX_ERROR = `export default function main(os) { const = ; }\n`;
const INFINITE_MAIN = `export default function main(): void { for (;;) {} }\n`;
const HANDLER_HANG = textPage('loop', `os.input.on(async (ev) => { if (ev.kind !== 'tap') return; await Promise.resolve(); for (;;) {} });`);
const LATE_CRASH = textPage('boom', `setTimeout(() => { throw new Error('boom in probation'); }, 100);`);
const IMMEDIATE_CRASH = `export default function main(): void { throw new Error('broken from the start'); }\n`;

const mainTs = (host: StartedHost): string => readFileSync(join(host.runtime.userlandDir, 'main.ts'), 'utf8');
const write = (host: StartedHost, code: string): void => writeFileSync(join(host.runtime.userlandDir, 'main.ts'), code);

async function settleGood(host: StartedHost): Promise<void> {
  await until(() => {
    const info = host.runtime.runtimeInfo();
    return !info.probation && info.head !== null && info.lastGood === info.head;
  }, 8000, 'probation to pass');
}

async function chatStillAlive(chat: FakeChat, edge: FakeEdge, label: string): Promise<void> {
  assert.equal(chat.active, true, `chat active after ${label}`);
  const before = chat.handled.length;
  edge.send({ t: 'chat.text', text: label });
  await until(() => chat.handled.length === before + 1, 3000, `chat message after ${label}`);
}

async function liveAppTaps(host: StartedHost, chat: FakeChat): Promise<void> {
  const before = chat.started.length;
  await host.runtime.simulateInput({ kind: 'double_tap' });
  await host.runtime.simulateInput({ kind: 'tap' });
  if (chat.started.length === before) {
    await new Promise((r) => setTimeout(r, 400));
    await host.runtime.simulateInput({ kind: 'double_tap' });
    await host.runtime.simulateInput({ kind: 'tap' });
  }
  assert.ok(chat.started.length > before, 'the starter card answers a tap');
}

test('the four rollback layers survive chaos while the chat stays open', async () => {
  const { home, cleanup } = tempHome({ probationSec: 1.5, handlerTimeoutMs: 300 });
  const chat = fakeChat();
  const host = await startHost({ home, extensions: { chat: () => chat } });
  try {
    await settleGood(host);
    const edge = await connectEdge(host.url, host.token, { pageHash: blankHash() });
    await edge.next('welcome');
    edge.send({ t: 'chat.start', source: 'glasses' });
    await until(() => chat.active, 3000, 'chat open');
    const goodHead = host.runtime.runtimeInfo().head!;

    write(host, SYNTAX_ERROR);
    const syntax = await host.runtime.validate();
    assert.equal(syntax.ok, false);
    assert.match(syntax.error ?? '', /^SyntaxError/);
    assert.equal(host.runtime.runtimeInfo().head, goodHead);
    await liveAppTaps(host, chat);
    await host.runtime.discard();
    await chatStillAlive(chat, edge, 'syntax error');

    write(host, INFINITE_MAIN);
    const started = Date.now();
    const infinite = await host.runtime.validate();
    assert.equal(infinite.ok, false);
    assert.match(infinite.error ?? '', /hang/);
    assert.ok(Date.now() - started < 5000);
    await host.runtime.discard();
    await chatStillAlive(chat, edge, 'infinite main');

    write(host, textPage('x'.repeat(3000)));
    const huge = await host.runtime.validate();
    assert.equal(huge.ok, false);
    assert.match(huge.error ?? '', /3000 UTF-8 bytes, above 1999/);
    await host.runtime.discard();
    assert.equal(mainTs(host), STARTER_MAIN);
    await chatStillAlive(chat, edge, 'oversized page');

    write(host, textPage('one'));
    const v1 = (await host.runtime.deploy('Version one')).sha;
    await settleGood(host);
    write(host, textPage('two'));
    const v2 = (await host.runtime.deploy('Version two')).sha;
    await settleGood(host);
    const undone = await host.runtime.undo('previous');
    assert.notEqual(undone.sha, v1, 'undo is a forward commit');
    assert.equal(mainTs(host), textPage('one'));
    const [top, parent] = await host.runtime.history(2);
    assert.equal(top?.sha, undone.sha);
    assert.equal(parent?.sha, v2);
    await until(() => host.runtime.currentScreen().page.textObject?.[0]?.content === 'one', 3000, 'v1 rendered');
    await settleGood(host);
    const redo = await host.runtime.undo(v2);
    assert.equal(mainTs(host), textPage('two'));
    assert.equal((await host.runtime.history(1))[0]?.sha, redo.sha);
    await settleGood(host);
    const lastGood = host.runtime.runtimeInfo().lastGood!;
    await chatStillAlive(chat, edge, 'undo');

    write(host, HANDLER_HANG);
    assert.equal((await host.runtime.validate()).ok, false, 'validation taps and catches the hanging handler too');
    const hangSha = (await host.runtime.deploy('Hang on tap')).sha;
    await host.runtime.simulateInput({ kind: 'tap' });
    await until(() => host.runtime.runtimeInfo().errors.some((e) => e.includes('hang')), 5000, 'watchdog kill');
    await until(() => host.runtime.runtimeInfo().head !== hangSha, 5000, 'rollback after the hang');
    await host.settled();
    assert.equal(mainTs(host), textPage('two'));
    assert.match((await host.runtime.history(1))[0]!.subject, /^Roll back to last good/);
    assert.equal(host.runtime.runtimeInfo().safeMode, false);
    await chatStillAlive(chat, edge, 'handler hang');
    await settleGood(host);

    write(host, LATE_CRASH);
    assert.equal((await host.runtime.validate()).ok, true, 'a delayed crash slips past validation');
    const boomSha = (await host.runtime.deploy('Crash after start')).sha;
    await until(() => host.runtime.runtimeInfo().errors.some((e) => e.includes('boom in probation')), 5000, 'probation crash');
    await until(() => host.runtime.runtimeInfo().head !== boomSha, 5000, 'rollback after the probation crash');
    await host.settled();
    const info = host.runtime.runtimeInfo();
    assert.notEqual(info.head, lastGood, 'the restore is a new forward commit');
    assert.equal(mainTs(host), textPage('two'));
    assert.equal(info.safeMode, false);
    await until(() => host.runtime.currentScreen().page.textObject?.[0]?.content === 'two', 3000, 'last good running again');
    await chatStillAlive(chat, edge, 'probation crash');
    assert.equal(await host.runtime.isDirty(), false);
    await edge.close();
  } finally {
    await host.close();
    cleanup();
  }
});

test('a crash with no last good enters Safe Mode with the forced rescue menu, and a fix leaves it', async () => {
  const { home, cleanup } = tempHome({ probationSec: 0.5, handlerTimeoutMs: 300 });
  await seedUserland(home, IMMEDIATE_CRASH);
  writeFileSync(join(home, 'userland', 'manifest.json'), JSON.stringify({ permissions: [], whitelist: [], systemMenu: 'manual' }) + '\n');
  const chat = fakeChat();
  chat.activate();
  const host = await startHost({ home, extensions: { chat: () => chat } });
  try {
    await until(() => host.runtime.runtimeInfo().safeMode, 5000, 'Safe Mode');
    assert.equal(host.runtime.runtimeInfo().lastGood, null);
    assert.ok(host.runtime.runtimeInfo().errors.some((e) => e.includes('broken from the start')));
    const idle = host.runtime.currentScreen().page;
    assert.equal(idle.textObject?.[0]?.content, ' ');
    assert.deepEqual(idle.menuObject?.menuItems?.map((m) => m.itemID), [SYSTEM_MENU_IDS.talk, SYSTEM_MENU_IDS.undo, SYSTEM_MENU_IDS.exit]);

    const edge = await connectEdge(host.url, host.token);
    const welcome = await edge.next('welcome');
    assert.equal(welcome.safeMode, true);
    await edge.next('rpc.call');

    const card = await host.runtime.simulateInput({ kind: 'double_tap' });
    assert.equal(card.page.textObject?.[0]?.content, RESCUE_TEXT);
    assert.equal(card.page.menuObject?.menuItems?.length, 3);
    await host.runtime.simulateInput({ kind: 'tap' });
    assert.deepEqual(chat.started, ['glasses']);
    await chatStillAlive(chat, edge, 'Safe Mode');

    write(host, STARTER_MAIN);
    await host.runtime.deploy('Fix the crash');
    await until(() => !host.runtime.runtimeInfo().safeMode, 5000, 'leave Safe Mode');
    await settleGood(host);
    assert.equal(chat.active, true);
    await edge.close();
  } finally {
    await host.close();
    cleanup();
  }
});
