import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SdkCall } from '@almighty/sdk-spec';
import { BLANK_PAGE, composePage, createGray4, pageHash, SYSTEM_MENU_IDS, type MenuOptions, type PageSpec } from '@almighty/stdlib';
import type { OfflineSync } from '@almighty/wire';
import { createDisplayService } from '../src/display-service.ts';

const card = (content: string): PageSpec => ({ textObject: [{ containerID: 1, containerName: 'card', xPosition: 0, yPosition: 0, width: 576, height: 288, content, isEventCapture: 1 }] });

function harness(opts: { fail?: boolean } = {}) {
  const batches: SdkCall[][] = [];
  const offline: OfflineSync[] = [];
  let connected = false;
  let fail = opts.fail ?? false;
  let menu: MenuOptions = { systemMenu: 'auto', safeMode: false };
  const display = createDisplayService({
    menu: () => menu,
    connected: () => connected,
    rpc: async (calls) => {
      batches.push([...calls]);
      if (fail) throw new Error('ble failed');
    },
    sendOffline: (msg) => offline.push(msg),
    log: () => {},
  });
  return {
    display,
    batches,
    offline,
    connect(hash: string | undefined) {
      connected = true;
      return display.connect(hash);
    },
    setFail: (v: boolean) => (fail = v),
    setMenu: (m: MenuOptions) => (menu = m),
  };
}

const methods = (batch: SdkCall[] | undefined) => (batch ?? []).map((c) => c.method);

test('the blank startup page matches the Edge and sends nothing on connect', async () => {
  const h = harness();
  await h.connect(pageHash(composePage(BLANK_PAGE, { systemMenu: 'auto', safeMode: false })));
  assert.equal(h.batches.length, 0);
  assert.deepEqual(h.display.current().page.menuObject?.menuItems?.map((m) => m.itemID), [SYSTEM_MENU_IDS.talk, SYSTEM_MENU_IDS.undo, SYSTEM_MENU_IDS.exit]);
});

test('an unknown pageHash on connect forces a full rebuild with the menu and images', async () => {
  const h = harness();
  const image = createGray4(40, 40, 3);
  await h.display.show({ page: { ...card('hello'), imageObject: [{ containerID: 2, xPosition: 0, yPosition: 0, width: 40, height: 40 }] }, images: new Map([[2, image]]) });
  assert.equal(h.batches.length, 0);
  await h.connect('not-the-same');
  assert.deepEqual(methods(h.batches[0]), ['rebuildPageContainer', 'updateImageRawData']);
  const page = h.batches[0]![0]!.args![0] as PageSpec & { containerTotalNum: number };
  assert.equal(page.containerTotalNum, 2);
  assert.equal(page.menuObject?.menuItems?.length, 3);
});

test('the same pageHash keeps the planner, so the next change is a text upgrade', async () => {
  const h = harness();
  await h.connect('x');
  await h.display.show({ page: card('one') });
  const hash = h.display.committedHash()!;
  const again = harness();
  await again.connect('x');
  await again.display.show({ page: card('one') });
  assert.equal(again.display.committedHash(), hash);
  const before = again.batches.length;
  await again.connect(hash);
  assert.equal(again.batches.length, before);
  await again.display.show({ page: card('two') });
  assert.deepEqual(methods(again.batches.at(-1)), ['textContainerUpgrade']);
});

test('an rpc failure resets the planner so the next render rebuilds', async () => {
  const h = harness();
  await h.connect('x');
  await h.display.show({ page: card('a') });
  h.setFail(true);
  await h.display.show({ page: card('b') });
  assert.deepEqual(methods(h.batches.at(-1)), ['textContainerUpgrade']);
  h.setFail(false);
  await h.display.show({ page: card('c') });
  assert.deepEqual(methods(h.batches.at(-1)), ['rebuildPageContainer']);
});

test('upgradeText patches with contentOffset and contentLength', async () => {
  const h = harness();
  await h.connect('x');
  await h.display.show({ page: card('hello world') });
  await h.display.upgradeText(1, 'there', { contentOffset: 6, contentLength: 5 });
  assert.equal(h.display.current().page.textObject?.[0]?.content, 'hello there');
  await assert.rejects(h.display.upgradeText(9, 'x'), /no text container 9/);
});

test('a page over 1999 bytes is refused before it reaches the planner', async () => {
  const h = harness();
  await h.connect('x');
  await assert.rejects(h.display.show({ page: card('x'.repeat(3000)) }), /above 1999/);
  assert.equal(h.display.current().page.textObject?.[0]?.content, ' ');
});

test('Safe Mode composition is applied on refresh', async () => {
  const h = harness();
  h.setMenu({ systemMenu: 'manual', safeMode: false });
  await h.connect('x');
  assert.equal(h.display.current().page.menuObject, undefined);
  h.setMenu({ systemMenu: 'manual', safeMode: true });
  await h.display.refresh();
  assert.equal(h.display.current().page.menuObject?.menuItems?.length, 3);
});

test('offline.sync is sent only when its hash changes, and queued while offline', async () => {
  const h = harness();
  const snap = { screen: { page: card('cached') }, alarms: [{ id: 'a', at: 1000, text: 'wake' }] };
  h.display.publishOffline(snap);
  assert.equal(h.offline.length, 0);
  await h.connect('x');
  assert.equal(h.offline.length, 1);
  h.display.publishOffline(structuredClone(snap));
  assert.equal(h.offline.length, 1);
  h.display.publishOffline({ ...snap, alarms: [] });
  assert.equal(h.offline.length, 2);
  assert.notEqual(h.offline[0]!.hash, h.offline[1]!.hash);
  assert.deepEqual(h.offline[1]!.alarms, []);
});

test('pageHash ignores key order, undefined fields and containerTotalNum', () => {
  const a = pageHash({ textObject: [{ content: 'x', containerID: 1 }] });
  const b = pageHash({ textObject: [{ containerID: 1, content: 'x', textColor: undefined }], containerTotalNum: 1 } as PageSpec);
  assert.equal(a, b);
});
